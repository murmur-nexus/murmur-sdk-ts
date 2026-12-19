import fs from "node:fs";
import { parseAgentCard } from "./agent-card.js";
import { getExtendedAgentCard } from "../a2a/client.js";
import { A2AUnauthorizedError } from "../a2a/errors.js";
import { resolveMur } from "./murBinary.js";
import { isObject, malformedOutput, MurListingError, murJsonObject, runMur } from "./murListing.js";
import type { AchievedContainment } from "./launcher.js";

// The capsules running on this machine, as `mur ps --json` lists them.
//
// The listing is mur's. mur keeps a record for every running session — where, and in
// what shape, is mur's own business: this module does not read `~/.murmur/running` —
// and `mur ps --json` verifies each record and says whether it is `running` or
// `unreachable`. It prunes nothing; plain `mur ps` is what removes records whose
// process is gone, and this module never does. A door token is asked of
// `mur token <session_id>`, per capsule.
//
// A record is a hint, never a truth: nothing guarantees it was removed, since a
// SIGKILLed capsule writes no farewell. Three layers stand between a record and the
// claim that a session is live:
//
//   1. the pid is alive (and not a zombie — a zombie still answers `kill(pid, 0)`)
//   2. the process holding that pid started when the record says it did
//   3. its door answers `/.well-known/agent-card.json` naming the same session — or, for
//      a record holding a `doorToken` (an authenticated door, whose public card names no
//      session), `GetExtendedAgentCard` with that token does, exactly as `mur` checks it
//
// For the listing, mur applies all three and its verdict is the record's `status`. This
// module applies them only where it acts on one record itself: `capsuleReachable` asks
// the door, and `stopCapsule` re-reads layers 1 and 2 immediately before each signal,
// falling through to the door when layer 2 cannot be read. Those read `/proc/<pid>/stat`
// and the door, not anything mur keeps.

/** Whether mur's three layers confirmed a listed capsule, door included. */
export type CapsuleStatus = "running" | "unreachable";

/** One running capsule, as `mur ps --json` lists it. */
export interface CapsuleRecord {
  /** The session this door answers for. */
  sessionId: string;
  /**
   * `host:port` the A2A door is bound to — no scheme. `null` for a capsule with no door: a script
   * capsule, which mur 0.9.0 and later list with `"url": null`.
   */
  url: string | null;
  /** The process holding the door. */
  pid: number;
  /** That process's start time, as an opaque platform-local token. */
  processStart: string;
  capsuleName: string;
  capsuleVersion: string;
  /** The session directory. */
  workdir: string;
  outlivesLauncher: boolean;
  /** RFC 3339, in UTC. */
  startedAt: string;
  /** mur's verdict from its three layers, door probe and door token included. */
  status: CapsuleStatus;
  /** The session's records directory, as mur names it. */
  recordsDir: string;
  /** The formation this session is a member of. Absent for a session in no formation. */
  formationId?: string;
  /** The member's roster name. Absent when mur prints none: unknown, never the capsule name. */
  formationMember?: string;
  /**
   * `true` for its formation's entry member, whose door is the formation's door; `false` for
   * every other session, a standalone one included.
   */
  formationEntry: boolean;
  /**
   * `true` when mur says this session runs unconfined (its commands run as the operator), `false`
   * when mur says it runs contained. Absent when this `mur` prints no `unconfined` key (v0.8.0 and
   * earlier): unknown, never `false`.
   */
  unconfined?: boolean;
  /**
   * The operator door token, from `mur token <session_id>`: present only when the capsule declares
   * `network.authentication`, absent for a public door. Pass it as `RequestOptions.token`.
   * `capsuleReachable` and `stopCapsule` present it themselves.
   *
   * A secret. Defined as a non-enumerable property, so `JSON.stringify`, `util.inspect` and
   * `Object.keys` never show it — and so spreading or cloning a record drops it: copy it explicitly.
   */
  doorToken?: string;
}

export type ProcessState =
  | { kind: "alive" }
  | { kind: "unverified"; reason: string }
  | { kind: "gone"; reason: string };

export interface ListRunningCapsulesOptions {
  /** Path to the `mur` executable to ask. Without it, the first `mur` on $PATH. */
  murBinary?: string;
}

export interface ListRunningCapsulesResult {
  /** Every capsule mur lists — running or unreachable — keyed by session id, in mur's order. */
  capsules: Map<string, CapsuleRecord>;
}

/**
 * `entry.unconfined` of `capsules[i]`: the boolean when mur printed one, `undefined` when it printed
 * no key (a mur before the key existed). Any other value throws the MurListingError
 * `malformedOutput(binary, "mur ps --json", `capsules[${i}].unconfined is not a boolean`, stderr)`.
 */
function listedUnconfined(binary: string, entry: Record<string, unknown>, i: number, stderr: string): boolean | undefined {
  if (!("unconfined" in entry)) return undefined;
  const value = entry.unconfined;
  if (typeof value !== "boolean") throw malformedOutput(binary, "mur ps --json", `capsules[${i}].unconfined is not a boolean`, stderr);
  return value;
}

/** One `capsules[i]` of `mur ps --json` as a record, or the error naming the key that is wrong. */
function parseListedCapsule(binary: string, entry: unknown, i: number, stderr: string): CapsuleRecord {
  const wrong = (what: string) => malformedOutput(binary, "mur ps --json", `capsules[${i}]${what}`, stderr);
  if (!isObject(entry)) throw wrong(" is not an object");
  const str = (key: string): string => {
    const value = entry[key];
    if (typeof value !== "string") throw wrong(`.${key} is not a string`);
    return value;
  };
  const strOrNull = (key: string): string | null => {
    const value = entry[key];
    if (typeof value !== "string" && value !== null) throw wrong(`.${key} is neither a string nor null`);
    return value;
  };
  const num = (key: string): number => {
    const value = entry[key];
    if (typeof value !== "number") throw wrong(`.${key} is not a number`);
    return value;
  };
  const bool = (key: string): boolean => {
    const value = entry[key];
    if (typeof value !== "boolean") throw wrong(`.${key} is not a boolean`);
    return value;
  };
  const status = (key: string): CapsuleStatus => {
    const value = entry[key];
    if (value !== "running" && value !== "unreachable") {
      throw wrong(`.${key} is ${JSON.stringify(value)}, not "running" or "unreachable"`);
    }
    return value;
  };

  const record: CapsuleRecord = {
    sessionId: str("session_id"),
    url: strOrNull("url"),
    pid: num("pid"),
    processStart: str("process_start"),
    capsuleName: str("capsule_name"),
    capsuleVersion: str("capsule_version"),
    workdir: str("workdir"),
    outlivesLauncher: bool("outlives_launcher"),
    startedAt: str("started_at"),
    status: status("status"),
    recordsDir: str("records_dir"),
    formationEntry: bool("formation_entry"),
  };
  const formationId = strOrNull("formation_id");
  const formationMember = strOrNull("formation_member");
  // Keys that do not exist rather than keys holding undefined, so a session in no
  // formation reads the same through `in`, `Object.keys` and a deep comparison.
  if (formationId !== null && formationId !== "") record.formationId = formationId;
  if (formationMember !== null && formationMember !== "") record.formationMember = formationMember;
  if (record.formationEntry && record.formationId === undefined) throw wrong(".formation_entry is true for a capsule in no formation");
  // Absent, not undefined, when mur printed no key: unknown is not `false`.
  const unconfined = listedUnconfined(binary, entry, i, stderr);
  if (unconfined !== undefined) record.unconfined = unconfined;
  return record;
}

/**
 * Gives `record` the door token `mur token` prints for it, or leaves it without one for
 * a public door (`E-RUN-048`) or a session that ended since the listing (`E-RUN-022`).
 * Any other failure is thrown, and no error names a token.
 */
async function attachDoorToken(binary: string, record: CapsuleRecord): Promise<void> {
  let stdout: string;
  let stderr: string;
  try {
    ({ stdout, stderr } = await runMur(binary, "mur token", ["token", record.sessionId]));
  } catch (err) {
    if (err instanceof MurListingError && (err.code === "E-RUN-048" || err.code === "E-RUN-022")) return;
    throw err;
  }
  const value = stdout.trim();
  if (value === "") throw new MurListingError(binary, "mur token", "printed no token", null, stderr);
  Object.defineProperty(record, "doorToken", { value, enumerable: false, writable: false, configurable: false });
}

/** What one `mur ps --json` printed: the parsed object, its stderr, and every `capsules` entry as a record without a door token. */
interface PsListing {
  binary: string;
  listing: Record<string, unknown>;
  stderr: string;
  records: CapsuleRecord[];
}

/** One `mur ps --json`, its `capsules` parsed. No `mur token` yet. */
async function readPsListing(options: ListRunningCapsulesOptions | undefined): Promise<PsListing> {
  const { binary } = resolveMur(options?.murBinary, ["mur ps --json", "mur token"]);
  const output = await runMur(binary, "mur ps --json", ["ps", "--json"]);
  const listing = murJsonObject(binary, "mur ps --json", output);
  if (!Array.isArray(listing.capsules)) {
    throw malformedOutput(binary, "mur ps --json", "`capsules` is not an array", output.stderr);
  }
  const records = listing.capsules.map((entry: unknown, i: number) => parseListedCapsule(binary, entry, i, output.stderr));
  return { binary, listing, stderr: output.stderr, records };
}

/**
 * What `mur ps --json` says about session `sessionId`'s containment. For the launcher; not
 * re-exported from index.ts. Runs `ps --json` once with `binary`, which the caller has already
 * checked serves it, and reads only the first `capsules` entry that is an object whose
 * `session_id` equals `sessionId`. No other entry is parsed, so a row the record parser would
 * refuse costs this read nothing. Never rejects.
 */
export async function readAchievedContainment(binary: string, sessionId: string): Promise<AchievedContainment> {
  try {
    const output = await runMur(binary, "mur ps --json", ["ps", "--json"]);
    const listing = murJsonObject(binary, "mur ps --json", output);
    const capsules = listing.capsules;
    if (!Array.isArray(capsules)) {
      throw malformedOutput(binary, "mur ps --json", "`capsules` is not an array", output.stderr);
    }
    const i = capsules.findIndex((entry: unknown) => isObject(entry) && entry.session_id === sessionId);
    if (i === -1) {
      return { reported: false, reason: "not-listed", detail: `mur ps --json lists no capsule with session_id ${sessionId}` };
    }
    const unconfined = listedUnconfined(binary, capsules[i] as Record<string, unknown>, i, output.stderr);
    if (unconfined === undefined) {
      return {
        reported: false,
        reason: "no-unconfined-key",
        detail: `mur ps --json prints no unconfined key for session ${sessionId}; this mur predates it`,
      };
    }
    return { reported: true, unconfined };
  } catch (err) {
    return { reported: false, reason: "listing-failed", detail: err instanceof Error ? err.message : String(err) };
  }
}

/** One `mur token` per record, concurrently. */
async function attachDoorTokens(binary: string, records: CapsuleRecord[]): Promise<void> {
  await Promise.all(records.map((record) => attachDoorToken(binary, record)));
}

/**
 * Every capsule `mur ps --json` lists on this machine — running and unreachable alike —
 * keyed by session id in mur's order (session id descending), each with the door token
 * `mur token` gives for it.
 *
 * `status` is mur's verdict; this function probes no door and removes nothing. Rejects
 * with {@link MurBinaryNotFoundError} when there is no `mur` to run,
 * {@link MurCommandNotServedError} before anything runs when its `mur version --json` does
 * not say it serves `ps --json` and `token` at the schema the SDK reads, and
 * {@link MurListingError} when it refuses (`E-RUN-028`, or exit 2, clap's usage error) or
 * prints something that is not the documented object — in which case nothing is returned.
 */
export async function listRunningCapsules(options?: ListRunningCapsulesOptions): Promise<ListRunningCapsulesResult> {
  const { binary, records } = await readPsListing(options);
  await attachDoorTokens(binary, records);
  const capsules = new Map<string, CapsuleRecord>();
  for (const record of records) capsules.set(record.sessionId, record);
  return { capsules };
}

/** Why a formation member is not listed, as `mur ps --json` says: its trace holds a `session_end`, or none was found. */
export type NotListedReason = "ended" | "gone_without_ending";

/** One member of a formation that `mur ps --json` does not list. */
export interface NotListedMember {
  sessionId: string;
  /** The roster name. Absent when mur prints none: unknown, never the capsule name. */
  formationMember?: string;
  reason: NotListedReason;
  /** Whether the member's record is still on disk with its process gone — the record plain `mur ps` removes. */
  recordKept: boolean;
}

/**
 * What `mur ps --json`'s `formations` entry says about a formation's members that are not listed.
 * Zero counts with `unreadableRoots` 0 mean mur found no missing member in the roots it searched,
 * not that the formation is whole: mur does not consult the roster.
 */
export interface FormationNotListed {
  /** Members whose trace holds a `session_end`. */
  ended: number;
  /** Members gone with no `session_end` found: killed outright, unreadable, or never recorded. */
  goneWithoutEnding: number;
  /** Every not-listed member, in mur's order (session id descending). */
  members: NotListedMember[];
  /** Session roots mur listed. */
  searchedRoots: number;
  /** Session roots that exist and mur could not list. */
  unreadableRoots: number;
}

export interface RunningFormation {
  /** `frm_…`. */
  formationId: string;
  /** Every member mur lists — running or unreachable — in mur's order (session id descending). */
  members: CapsuleRecord[];
  /**
   * The entry member's roster name, from `mur ps --json`'s `formations` entry. It can name a
   * member that is not listed. Absent when mur names none, or when this mur prints no
   * `formations`: unknown, never a guess.
   */
  entryMember?: string;
  /**
   * The members mur does not list, and why. Absent when this mur prints no `formations` in
   * `mur ps --json` — unknown, never none; a mur whose `ps --json` predates `formations`
   * prints none.
   */
  notListed?: FormationNotListed;
}

export interface ListRunningFormationsResult {
  /** Every formation with a listed member, the one whose newest member has the highest session id first. */
  formations: RunningFormation[];
  /** Every listed capsule in no formation, in mur's order. */
  standalone: CapsuleRecord[];
}

/** The keys of a `formations` entry that are counts, in the order they are checked. */
const CENSUS_COUNTS = ["listed", "ended", "gone_without_ending", "searched_roots", "unreadable_roots"] as const;

/** What one `formations` entry says: its not-listed members, and its entry member when mur names one. */
interface FormationEntry {
  notListed: FormationNotListed;
  entryMember?: string;
}

/**
 * `mur ps --json`'s `formations`, keyed by formation id, each with its not-listed members and its
 * entry member when mur names one, or `undefined` when this mur prints no such key. Rejects —
 * throws `malformedOutput(binary, "mur ps --json", what, stderr)` — when the key is present and
 * is not the documented shape, or disagrees with `capsules`.
 */
function parseFormationCensus(
  binary: string,
  listing: Record<string, unknown>,
  records: CapsuleRecord[],
  stderr: string,
): Map<string, FormationEntry> | undefined {
  const formations = listing.formations;
  if (formations === undefined) return undefined;
  // Messages name keys and formation ids only, never a record's other contents.
  const wrong = (what: string) => malformedOutput(binary, "mur ps --json", what, stderr);
  if (!Array.isArray(formations)) throw wrong("`formations` is not an array");

  const carried = (id: string): number => records.filter((record) => record.formationId === id).length;
  const census = new Map<string, FormationEntry>();
  formations.forEach((entry: unknown, i: number) => {
    const at = `formations[${i}]`;
    if (!isObject(entry)) throw wrong(`${at} is not an object`);
    const id = entry.formation_id;
    if (typeof id !== "string") throw wrong(`${at}.formation_id is not a string`);
    if (census.has(id)) throw wrong(`${at}.formation_id repeats ${id}`);
    const listed = carried(id);
    if (listed === 0) throw wrong(`${at}.formation_id is ${id}, which no entry of capsules carries`);

    const counts = {} as Record<(typeof CENSUS_COUNTS)[number], number>;
    for (const key of CENSUS_COUNTS) {
      const value = entry[key];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw wrong(`${at}.${key} is not a non-negative integer`);
      }
      counts[key] = value;
    }

    if (!Array.isArray(entry.not_listed)) throw wrong(`${at}.not_listed is not an array`);
    const members = entry.not_listed.map((gone: unknown, j: number): NotListedMember => {
      const goneAt = `${at}.not_listed[${j}]`;
      if (!isObject(gone)) throw wrong(`${goneAt} is not an object`);
      const sessionId = gone.session_id;
      if (typeof sessionId !== "string") throw wrong(`${goneAt}.session_id is not a string`);
      const formationMember = gone.formation_member;
      if (typeof formationMember !== "string" && formationMember !== null) {
        throw wrong(`${goneAt}.formation_member is neither a string nor null`);
      }
      const reason = gone.reason;
      if (reason !== "ended" && reason !== "gone_without_ending") {
        throw wrong(`${goneAt}.reason is ${JSON.stringify(reason)}, not "ended" or "gone_without_ending"`);
      }
      const recordKept = gone.record_kept;
      if (typeof recordKept !== "boolean") throw wrong(`${goneAt}.record_kept is not a boolean`);
      const member: NotListedMember = { sessionId, reason, recordKept };
      // A key that does not exist rather than one holding undefined, as in parseListedCapsule.
      if (formationMember !== null && formationMember !== "") member.formationMember = formationMember;
      return member;
    });

    // Each count is named after the reason it counts.
    for (const reason of ["ended", "gone_without_ending"] as const) {
      const count = members.filter((member) => member.reason === reason).length;
      if (counts[reason] !== count) {
        throw wrong(`${at}.${reason} is ${counts[reason]}, but not_listed has ${count} with reason "${reason}"`);
      }
    }
    if (counts.listed !== listed) {
      throw wrong(`${at}.listed is ${counts.listed}, but ${listed} entries of capsules carry ${id}`);
    }

    const printed = entry.entry_member;
    if (typeof printed !== "string" && printed !== null) throw wrong(`${at}.entry_member is neither a string nor null`);
    // The same rule as formationMember: null and "" name no one.
    const entryMember = printed !== null && printed !== "" ? printed : undefined;
    const doors = records.filter((record) => record.formationId === id && record.formationEntry);
    if (doors.length > 1) throw wrong(`${at}: ${doors.length} entries of capsules carrying ${id} say they are its entry member`);
    // With no listed entry member there is nothing to compare: entry_member may name a gone member whose record mur kept.
    if (doors.length === 1 && doors[0].formationMember !== entryMember) {
      throw wrong(`${at}.entry_member disagrees with the entry of capsules that is ${id}'s entry member`);
    }

    const formationEntry: FormationEntry = {
      notListed: {
        ended: counts.ended,
        goneWithoutEnding: counts.gone_without_ending,
        members,
        searchedRoots: counts.searched_roots,
        unreadableRoots: counts.unreadable_roots,
      },
    };
    if (entryMember !== undefined) formationEntry.entryMember = entryMember;
    census.set(id, formationEntry);
  });

  for (const record of records) {
    if (record.formationId !== undefined && !census.has(record.formationId)) {
      throw wrong(`\`formations\` has no entry for ${record.formationId}, which capsules carries`);
    }
  }
  return census;
}

/**
 * The capsules {@link listRunningCapsules} lists, grouped by `formationId` — the same one
 * `mur ps --json` and the same `mur token` calls, and the same rejections.
 *
 * A member's roster name is `formationMember`; absent means unknown, and nothing stands
 * in for it. A capsule names its formation by `formationId` alone: one without it is
 * standalone. `members` holds only the members mur lists; `notListed` says what mur
 * found missing, from `mur ps --json`'s `formations`. On a mur that prints no
 * `formations`, `notListed` is absent: unknown, never none. Zero counts are not a claim
 * that a formation is complete, since mur does not consult the roster. `entryMember` is the
 * entry member's roster name, absent when unknown, and the member with `formationEntry` true
 * is the formation's door. A `formations` that is not the documented shape, or disagrees with
 * `capsules`, rejects with {@link MurListingError} before any `mur token` runs.
 */
export async function listRunningFormations(options?: ListRunningCapsulesOptions): Promise<ListRunningFormationsResult> {
  const { binary, listing, stderr, records } = await readPsListing(options);
  const census = parseFormationCensus(binary, listing, records, stderr);
  await attachDoorTokens(binary, records);
  const byId = new Map<string, RunningFormation>();
  const standalone: CapsuleRecord[] = [];
  for (const record of records) {
    if (record.formationId === undefined) {
      standalone.push(record);
      continue;
    }
    let formation = byId.get(record.formationId);
    if (formation === undefined) {
      formation = { formationId: record.formationId, members: [] };
      byId.set(record.formationId, formation);
    }
    formation.members.push(record);
  }
  // A key that does not exist on a mur without `formations`, rather than one holding undefined.
  // parseFormationCensus has checked that every formation `capsules` names has an entry.
  if (census !== undefined) {
    for (const formation of byId.values()) {
      const entry = census.get(formation.formationId);
      if (entry === undefined) continue;
      if (entry.entryMember !== undefined) formation.entryMember = entry.entryMember;
      formation.notListed = entry.notListed;
    }
  }
  const newest = (formation: RunningFormation): string =>
    formation.members.reduce((max, m) => (m.sessionId > max ? m.sessionId : max), "");
  // Plain string comparison, never locale-aware, as mur orders session ids.
  const formations = [...byId.values()].sort((a, b) => {
    const [x, y] = [newest(a), newest(b)];
    return x < y ? 1 : x > y ? -1 : 0;
  });
  return { formations, standalone };
}

/** The fields of a `/proc/<pid>/stat` line from field 3 on, or `undefined` when it has no `)`. */
function statFieldsAfterComm(pid: number): string[] | undefined {
  if (process.platform !== "linux") return undefined;
  let stat: string;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  const close = stat.lastIndexOf(")");
  if (close === -1) return undefined;
  return stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
}

/**
 * Field 3 of `/proc/<pid>/stat` — the state character — is `Z` for a process that has
 * exited and not yet been reaped. It still holds its pid and still answers
 * `kill(pid, 0)`, so layer 1 needs this to keep a reaped-but-not-yet-waited-on capsule
 * from reading as alive. A `stat` that cannot be read is not reported as a zombie: the
 * reading failed, which says nothing about the process either way.
 */
function isZombie(pid: number): boolean {
  const fields = statFieldsAfterComm(pid);
  return fields?.[0] === "Z";
}

/**
 * An opaque, platform-local token for when `pid` started. `undefined` when it could
 * not be read. Compared only by string equality against a token read fresh, never
 * parsed.
 *
 * Field 22 of `/proc/<pid>/stat`, counted from the field after the executable name's
 * closing paren (field 3) — so offset 19 into the fields this reads.
 */
export function processStartToken(pid: number): string | undefined {
  return statFieldsAfterComm(pid)?.[19];
}

/**
 * Layer 1: whether the pid is held by *some* process, zombies excluded.
 *
 * `kill(pid, 0)` throws `ESRCH` for a pid nothing holds, and `EPERM` for one this user
 * may not signal — which still means a process exists, so a recycled pid this user
 * cannot touch reads as alive here and is settled by layer 2.
 */
export function pidAlive(pid: number): boolean {
  if (pid <= 0) return false;
  let held: boolean;
  try {
    process.kill(pid, 0);
    held = true;
  } catch (err) {
    held = (err as NodeJS.ErrnoException).code === "EPERM";
  }
  return held && !isZombie(pid);
}

/**
 * Layers 1 and 2 over readings already taken, with no I/O of its own — the pure step a
 * test can drive directly, feeding it a live pid and a token that disagrees, without
 * forcing a real pid-reuse race. It is also consumed as public API: a classification
 * step a consumer can feed its own pid/token readings into, outside this package's own
 * tests.
 */
export function classifyProcessState(
  pid: number,
  recordedProcessStart: string,
  alive: boolean,
  freshToken: string | undefined,
): ProcessState {
  if (!alive) return { kind: "gone", reason: `no process holds pid ${pid}` };
  if (freshToken === undefined) {
    return { kind: "unverified", reason: `pid ${pid}'s start time could not be read` };
  }
  if (freshToken === recordedProcessStart) return { kind: "alive" };
  return { kind: "gone", reason: `pid ${pid} is held by a process that started at another time` };
}

/** Layers 1 and 2, freshly read for `record`. */
function processState(record: Pick<CapsuleRecord, "pid" | "processStart">): ProcessState {
  const alive = pidAlive(record.pid);
  const fresh = alive ? processStartToken(record.pid) : undefined;
  return classifyProcessState(record.pid, record.processStart, alive, fresh);
}

/**
 * A record's bare `host:port` as an address anything that takes a URL will accept.
 *
 * `fetch()` rejects a schemeless address outright, and `new URL("localhost:33363")`
 * parses it as the scheme `localhost:` rather than failing — so every consumer of a
 * record's `url`, here and in a caller reattaching to it, goes through this.
 */
export function capsuleUrl(url: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`;
}

/** What layer 3 heard from a door. */
type DoorAnswer =
  | { kind: "session"; sessionId: string | undefined }
  | { kind: "silent" }
  | { kind: "token-refused"; status: 401 | 403 };

/**
 * Layer 3: the session id the door at `url` claims. Without a token, from its public agent
 * card; with one, from `GetExtendedAgentCard` alone — an authenticated door's public card
 * names no session — exactly as `mur` reads a record holding a `door_token`.
 */
async function probeDoor(
  url: string,
  token: string | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<DoorAnswer> {
  if (typeof token === "string" && token !== "") {
    try {
      const card = await getExtendedAgentCard(capsuleUrl(url), { fetch: fetchImpl, timeoutMs, token });
      return { kind: "session", sessionId: card.sessionId };
    } catch (err) {
      if (err instanceof A2AUnauthorizedError) return { kind: "token-refused", status: err.status };
      // A quiet door, or a public door at that address answering -32004.
      return { kind: "silent" };
    }
  }
  try {
    const res = await fetchImpl(`${capsuleUrl(url)}/.well-known/agent-card.json`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { kind: "silent" };
    const body: unknown = await res.json();
    return { kind: "session", sessionId: parseAgentCard(body).sessionId };
  } catch {
    return { kind: "silent" };
  }
}

/** Why a door's answer did not confirm `url`'s session. Names a refused token's status, never the token. */
function doorReason(url: string, answer: DoorAnswer): string {
  if (answer.kind === "token-refused") return `the capsule at ${url} refused the record's door token (HTTP ${answer.status})`;
  if (answer.kind === "silent" || answer.sessionId === undefined) return `the capsule at ${url} did not answer`;
  return `the capsule at ${url} answers for session ${answer.sessionId}`;
}

/**
 * Whether a recorded capsule is actually serving, not merely running.
 *
 * The pid check alone cannot tell a capsule from whatever else inherited its number,
 * and says nothing about a process too wedged to answer. One request to the agent
 * card, checked against the session it claims to be, settles both. A record holding a
 * `doorToken` asks for the extended card with it instead; a refused token reads `false`.
 * A record with `url: null` has no door to ask, so it reads `false` without a request.
 */
export async function capsuleReachable(
  record: CapsuleRecord,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 2000,
): Promise<boolean> {
  if (record.url === null) return false;
  const answer = await probeDoor(record.url, record.doorToken, fetchImpl, timeoutMs);
  return answer.kind === "session" && answer.sessionId === record.sessionId;
}

/** The outcome of one {@link stopCapsule} call. */
export type StopOutcome =
  | { kind: "signalled" }
  | { kind: "already-gone" }
  | { kind: "refused"; reason: string };

type SignalDecision = { shouldSignal: true } | { shouldSignal: false; outcome: StopOutcome };

/**
 * Whether one signal attempt should go ahead, given layers 1 and 2 freshly read plus,
 * when they cannot settle it, a door probe — the same fallthrough mur's listing
 * uses, so an unreadable start-time token never silently blocks a signal that a
 * confirming door would justify.
 */
async function resolveSignalDecision(
  record: Pick<CapsuleRecord, "pid" | "processStart"> & Partial<Pick<CapsuleRecord, "sessionId" | "url" | "doorToken">>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<SignalDecision> {
  const state = processState(record);
  if (state.kind === "gone") return { shouldSignal: false, outcome: { kind: "already-gone" } };
  if (state.kind === "alive") return { shouldSignal: true };

  // Unverified: no address to ask, refuse with the unverified reason alone.
  if (record.sessionId === undefined || record.url === undefined || record.url === null) {
    return { shouldSignal: false, outcome: { kind: "refused", reason: state.reason } };
  }

  const answer = await probeDoor(record.url, record.doorToken, fetchImpl, timeoutMs);
  if (answer.kind === "session" && answer.sessionId === record.sessionId) return { shouldSignal: true };

  return {
    shouldSignal: false,
    outcome: { kind: "refused", reason: `${state.reason}, and ${doorReason(record.url, answer)}` },
  };
}

/**
 * Stops a capsule by the pid its record names, re-verifying immediately before each
 * signal.
 *
 * A record is a hint: a pid whose recorded start time no longer matches names a
 * process that inherited the number, and signalling it would end something nobody
 * asked to stop. The check cannot be made once ahead of time — narrowing the race to
 * the two adjacent operations here is all that can be done about it. SIGTERM first so
 * the capsule can shut down its own way, SIGKILL only for one that will not.
 *
 * When layer 2 cannot read a start-time token, `sessionId` and `url` — both optional,
 * for callers that only ever had `pid` and `processStart` — let a door probe settle
 * the same way mur's listing does, presenting `doorToken` (also optional) to the door's
 * extended card when given; without them, or with `url: null` (a capsule with no door), there is
 * no address to ask, and the attempt is refused rather than silently skipped, so the caller can tell "stopped" from
 * "did nothing" from the returned {@link StopOutcome}.
 */
export async function stopCapsule(
  record: Pick<CapsuleRecord, "pid" | "processStart"> & Partial<Pick<CapsuleRecord, "sessionId" | "url" | "doorToken">>,
  graceMs = 5000,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 2000,
): Promise<StopOutcome> {
  const first = await resolveSignalDecision(record, fetchImpl, timeoutMs);
  if (!first.shouldSignal) return first.outcome;

  try {
    process.kill(record.pid, "SIGTERM");
  } catch {
    // Gone between the check and the call, which still counts as signalled.
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (processState(record).kind === "gone") return { kind: "already-gone" };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const second = await resolveSignalDecision(record, fetchImpl, timeoutMs);
  if (!second.shouldSignal) return second.outcome;

  try {
    process.kill(record.pid, "SIGKILL");
  } catch {
    // Gone between the check and the call, which still counts as signalled.
  }
  return { kind: "signalled" };
}
