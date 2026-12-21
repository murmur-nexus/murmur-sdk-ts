import { execFile, type ChildProcess } from "node:child_process";
import type { CapsuleStderr } from "./stderr.js";
import { followFile } from "./logFollow.js";
import { parseJsonLine, spawnLogged } from "./spawnLogged.js";
import { normalizeUrl } from "./launcher.js";
import { MurBinaryNotFoundError, resolveMur } from "./murBinary.js";
import { checkRosterFlagCapability } from "./capabilities.js";

// Launching a formation, and stopping one.
//
// A formation is every member a project's `roster.yaml` declares. `mur run --roster --json`
// launches it and prints two lines on stdout: the formation line (schema 1 of
// `run --roster --json` in mur's `commands` map), once every peer's door answers, and then
// the entry member's own readiness line. Both lines are mur's; this module reads them and
// nothing else, and parses none of mur's stderr beyond its first `error[E-…]` code.
// `mur stop <frm_id>` ends a formation.
//
// No door token passes through here. Neither line carries one, and launching runs no
// `mur token`: a caller that needs the entry member's token reads it from the formation's
// running record (see launchFormation).

/** A containment class `mur run --containment` accepts. mur judges the value. */
export type FormationContainment = "advisory" | "scoped" | "sealed";

/**
 * How to launch a formation. `workdir` and `context` go to the entry member only; every other
 * member works in a directory of its own under `~/.murmur/formations/<frm_id>/` and starts
 * fresh. `mur run --roster` refuses `--resume` and `--manifest`, so there is no option for
 * either: a second launch continues the entry member's conversation through `context`.
 */
export interface FormationLaunchOptions {
  /**
   * The entry member's work folder, passed as `--workdir=<value>` when it is a non-empty string.
   * The entry member works in it and records under its records group, `~/.murmur/records/<folder>/`,
   * so `entry.workdir` and `entry.recordsDir` name it and `listGroupedSessions(workdir)` finds the
   * entry member's sessions, as for a capsule launched alone with that workdir. It still resolves
   * its artifact, lock and `.env` from the roster's project, so `resolveReportStore` for the entry
   * member takes the roster's directory as `projectDir`, not this folder. mur makes a relative
   * path absolute against this process's cwd, and refuses one that is not an existing directory
   * with `error[E-IO-003]` (a `refused` FormationLaunchError) before any member starts. Without
   * it the entry member works in the roster's project directory.
   *
   * A mur whose `mur run --roster` does not take `--workdir` is refused with MurCapabilityError
   * (`roster-workdir`) before anything is spawned.
   */
  workdir?: string;
  /**
   * The entry member's conversation context id, passed as `--context=<value>` when it is a
   * non-empty string. It reaches only the `task` task: a task that arrives at the entry member's
   * door carries its own context id. An entry member whose manifest declares
   * `lifecycle.conversation: threaded` continues that conversation, so launching again with the
   * same `workdir` and `context` resumes it. Every other member starts fresh. mur refuses a value
   * that is not one path segment with `error[E-CAP-011]` before any member starts.
   *
   * A mur whose `mur run --roster` does not take `--context` is refused with MurCapabilityError
   * (`roster-context`) before anything is spawned.
   */
  context?: string;
  /** Passed to the entry member as `--task=<value>`. mur copies an existing file path, and otherwise writes the value as the task text. Passed whenever it is not undefined; mur judges it. */
  task?: string;
  /** `--deadline=<seconds>`: the formation's one deadline, counted from the launcher's start, shared by every member. mur judges the value. */
  deadline?: number;
  /** `--containment=<class>`, passed to every member. */
  containment?: FormationContainment;
  /** Put the launcher in its own process group, as LaunchOptions.detached does for one capsule. The entry member stays in the launcher's group. */
  detached?: boolean;
  /** Path to the `mur` executable. Without it, the first `mur` on $PATH. Never passed to `mur run`. */
  murBinary?: string;
}

/** The formation line's `deadline`. */
export interface FormationDeadline {
  /** RFC 3339, UTC, verbatim: the moment every member ends. */
  at: string;
  /** The `--deadline` value. */
  secs: number;
}

/** One non-entry member, from the formation line. */
export interface FormationPeer {
  /** Roster name. */
  name: string;
  pid: number;
  sessionId: string;
  /** The door, through normalizeUrl. */
  url: string;
  /** The peer's own directory, `~/.murmur/formations/<frm_id>/<member>`. */
  workdir: string;
}

/** The entry member, from the formation line's `entry` and its own readiness line. */
export interface FormationEntry {
  /** Roster name: the formation line's `entry`. */
  name: string;
  sessionId: string;
  /** The door, through normalizeUrl. */
  url: string;
  /** The entry member's own `mur run` process, not the launcher. */
  pid: number;
  /** The readiness line's `name`. */
  capsuleName: string;
  /** The readiness line's `version`. */
  capsuleVersion: string;
  /** The readiness line's `workdir`: the `workdir` option made absolute by mur when it was given, the roster's project directory otherwise. */
  workdir: string;
  /** The readiness line's `records_dir`: the entry member's session directory under the records group of `workdir`. */
  recordsDir: string;
  /** The readiness line's `auth`: `"bearer"` for an authenticated door, undefined for a public one. */
  auth: string | undefined;
}

/** A launched formation. */
export interface LaunchedFormation {
  formationId: string;
  entry: FormationEntry;
  /** In roster order, as the formation line lists them. */
  peers: FormationPeer[];
  deadline: FormationDeadline | null;
  /** The `mur run --roster` launcher. Its exit code is the entry member's (see the JSDoc). */
  process: ChildProcess;
  /** The launcher's stderr: its own `[mur run] ` lines, each peer's lines behind `[<member>] `, and the entry member's lines unprefixed. */
  stderr: CapsuleStderr;
  stdoutPath: string;
  stderrPath: string;
}

/**
 * Why a formation launch failed:
 *
 * - `refused`: the launcher exited before printing the formation line. mur's admission
 *   refusals (`E-ROS-*`, `E-REG-005`, `E-RUN-045`, …) land here, with exit status 1.
 * - `entry-not-ready`: the launcher printed the formation line and exited before the entry
 *   member's readiness line.
 * - `malformed-output`: stdout carried a JSON line that is not the line expected at that
 *   point. The launcher was sent SIGTERM.
 * - `spawn-failed`: the launcher could not be spawned.
 */
export type FormationLaunchFailureReason = "refused" | "entry-not-ready" | "malformed-output" | "spawn-failed";

/** A formation launch that did not reach the entry member's readiness line, with mur's stderr. */
export class FormationLaunchError extends Error {
  readonly reason: FormationLaunchFailureReason;
  readonly rosterPath: string;
  /** Set once the formation line was read. */
  readonly formationId: string | undefined;
  /** The launcher's exit status; null when it had not exited (malformed-output, spawn-failed) or was killed by a signal. */
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  /** The code of the first captured stderr line that begins `error[E-`. */
  readonly code: string | undefined;
  /** The launcher's captured stderr lines, oldest first. */
  readonly stderr: readonly string[];

  constructor(
    reason: FormationLaunchFailureReason,
    rosterPath: string,
    summary: string,
    details: {
      formationId?: string;
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      stderr?: readonly string[];
    } = {},
  ) {
    const stderr = details.stderr ?? [];
    const captured = stderr.length > 0 ? `\nCaptured stderr:\n${stderr.join("\n")}` : "";
    super(`launchFormation: ${summary}${captured}`);
    this.name = "FormationLaunchError";
    this.reason = reason;
    this.rosterPath = rosterPath;
    this.formationId = details.formationId;
    this.exitCode = details.exitCode ?? null;
    this.signal = details.signal ?? null;
    this.code = firstErrorCode(stderr);
    this.stderr = stderr;
  }
}

/**
 * The argument list for `mur run --roster=<rosterPath> --json`, then `--workdir=` and
 * `--context=` for each that is a non-empty string (as a single capsule launch emits them),
 * then `--task=`, `--deadline=` and `--containment=` for each option that is not undefined.
 * Every value uses the `=` form, so a value that starts with a dash stays one argument. Emits
 * nothing for any other key, `resume` and `manifest` included, even one an untyped caller
 * passes. Throws nothing.
 *
 * For tests, not re-exported from index.ts.
 */
export function buildRosterRunArgs(rosterPath: string, options: FormationLaunchOptions): string[] {
  const args = ["run", `--roster=${rosterPath}`, "--json"];
  if (options.workdir) args.push(`--workdir=${options.workdir}`);
  if (options.context) args.push(`--context=${options.context}`);
  if (options.task !== undefined) args.push(`--task=${options.task}`);
  if (options.deadline !== undefined) args.push(`--deadline=${options.deadline}`);
  if (options.containment !== undefined) args.push(`--containment=${options.containment}`);
  return args;
}

/**
 * The code of the first line that begins `error[E-…]`, or undefined. Anchored at the
 * line's start, so a peer's `[worker] error[E-…]` and the indented nested lines of an
 * `E-RUN-045` report do not count: only the launcher's own unprefixed error does.
 *
 * For tests, not re-exported from index.ts.
 */
export function firstErrorCode(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const match = /^error\[(E-[A-Z0-9-]+)\]/.exec(line);
    if (match) return match[1];
  }
  return undefined;
}

interface FormationLineJson {
  formation_id: string;
  entry: string;
  peers: PeerJson[];
  deadline: FormationDeadline | null;
}

interface PeerJson {
  name: string;
  pid: number;
  session_id: string;
  url: string;
  workdir: string;
}

interface EntryReadyJson {
  url: string;
  pid: number;
  session_id: string;
  name: string;
  version: string;
  workdir: string;
  records_dir: string;
  formation_id: string;
  auth?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPeerJson(value: unknown): value is PeerJson {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.name === "string" &&
    typeof value.pid === "number" &&
    typeof value.session_id === "string" &&
    typeof value.url === "string" &&
    typeof value.workdir === "string"
  );
}

function isDeadlineJson(value: unknown): value is FormationDeadline | null {
  if (value === null) return true;
  return isPlainObject(value) && typeof value.at === "string" && typeof value.secs === "number";
}

/** What keeps `value` from being a formation line, or undefined when it is one. Names keys only. */
function formationLineProblem(value: unknown): string | undefined {
  if (!isPlainObject(value)) return "it is not a JSON object";
  if (typeof value.formation_id !== "string") return "it has no string `formation_id`";
  if (typeof value.entry !== "string") return "it has no string `entry`";
  if (!Array.isArray(value.peers)) return "it has no `peers` array";
  const bad = value.peers.findIndex((peer) => !isPeerJson(peer));
  if (bad !== -1) {
    return `\`peers[${bad}]\` lacks a string \`name\`, \`session_id\`, \`url\` or \`workdir\`, or a number \`pid\``;
  }
  if (!("deadline" in value)) return "it has no `deadline` key";
  if (!isDeadlineJson(value.deadline)) {
    return "its `deadline` is neither null nor an object with a string `at` and a number `secs`";
  }
  return undefined;
}

function isFormationLine(value: unknown): value is FormationLineJson {
  return formationLineProblem(value) === undefined;
}

/** What keeps `value` from being the entry member's readiness line, or undefined when it is one. Names keys only. */
function entryReadyProblem(value: unknown): string | undefined {
  if (!isPlainObject(value)) return "it is not a JSON object";
  for (const key of ["url", "session_id", "name", "version", "workdir", "records_dir", "formation_id"]) {
    if (typeof value[key] !== "string") return `it has no string \`${key}\``;
  }
  if (typeof value.pid !== "number") return "it has no number `pid`";
  return undefined;
}

function isEntryReady(value: unknown): value is EntryReadyJson {
  return entryReadyProblem(value) === undefined;
}

/** Whether a line looks like a readiness line at all: a string `session_id` and a string `url`. */
function looksLikeReadiness(value: unknown): boolean {
  return isPlainObject(value) && typeof value.session_id === "string" && typeof value.url === "string";
}

function toLaunchedFormation(
  formation: FormationLineJson,
  ready: EntryReadyJson,
  rest: Pick<LaunchedFormation, "process" | "stderr" | "stdoutPath" | "stderrPath">,
): LaunchedFormation {
  return {
    formationId: formation.formation_id,
    entry: {
      name: formation.entry,
      sessionId: ready.session_id,
      url: normalizeUrl(ready.url),
      pid: ready.pid,
      capsuleName: ready.name,
      capsuleVersion: ready.version,
      workdir: ready.workdir,
      recordsDir: ready.records_dir,
      auth: typeof ready.auth === "string" ? ready.auth : undefined,
    },
    peers: formation.peers.map((peer) => ({
      name: peer.name,
      pid: peer.pid,
      sessionId: peer.session_id,
      url: normalizeUrl(peer.url),
      workdir: peer.workdir,
    })),
    deadline: formation.deadline === null ? null : { at: formation.deadline.at, secs: formation.deadline.secs },
    ...rest,
  };
}

/**
 * Launches the formation a roster declares, through `mur run --roster=<rosterPath> --json`.
 * `rosterPath` is the project directory or the `roster.yaml` inside it; mur judges it.
 *
 * Resolves once the formation line and the entry member's readiness line are both read:
 * every peer's door answers by then, and the entry member's door is up.
 *
 * Rejects with MurBinaryNotFoundError, or MurCommandNotServedError for a mur whose
 * `commands` map does not serve `run --roster --json` at schema 1, before spawning
 * anything. Rejects with MurCapabilityError (`roster-workdir` / `roster-context`) for a mur
 * whose `mur run --roster` does not take a `workdir` or `context` the call sets, also before
 * spawning anything; `MURMUR_ASSERT_CAPABILITIES` overrides that detection. Rejects with FormationLaunchError carrying mur's stderr when the launcher
 * exits first: `refused` before the formation line, `entry-not-ready` after it. It never
 * rejects on a timer; `deadline` is what bounds a launch.
 *
 * `process.exitCode` is the launcher's exit status: the entry member's exit code (or 128
 * plus its signal), 143 after `mur stop`, or 1 for a refusal.
 *
 * With `workdir`, the entry member's sessions are in that folder's records group, not the
 * project's.
 *
 * The handle carries no door token, and this call runs no `mur token`. When `entry.auth`
 * is set, take the token from the running record: `listRunningFormations()` → the
 * formation whose `formationId` matches → the member whose `sessionId` is
 * `entry.sessionId` → its `doorToken`. Pass it to `connect(entry.url, { token })` or as
 * `RequestOptions.token`.
 *
 * To stop the formation, call `stopFormation(formationId)`. Sending `SIGTERM` to
 * `process` also ends it, as `mur stop` does at its core.
 *
 * The launcher's stderr is not split by member. Peers' lines arrive behind `[<member>] `,
 * but the entry member's lines are unprefixed, so a prefix cannot reliably say who wrote
 * a line.
 */
export async function launchFormation(
  rosterPath: string,
  options: FormationLaunchOptions = {},
): Promise<LaunchedFormation> {
  const { binary, source } = resolveMur(options.murBinary, ["mur run --roster --json"]);
  if (options.workdir) checkRosterFlagCapability("workdir", binary, source);
  if (options.context) checkRosterFlagCapability("context", binary, source);
  const args = buildRosterRunArgs(rosterPath, options);

  const { child, stderr, stdoutPath, stderrPath } = spawnLogged(binary, args, options.detached ?? false);

  return new Promise<LaunchedFormation>((resolve, reject) => {
    let settled = false;
    let formation: FormationLineJson | undefined;
    const stopFollowingStdout = followFile(stdoutPath, (line) => onLine(line));

    const cleanup = () => {
      stopFollowingStdout();
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
    };

    // The launcher stops every member it started on SIGTERM. Not waiting for it to close:
    // the output is already wrong, and a caller holds nothing to wait on.
    const failMalformed = (summary: string) => {
      settled = true;
      cleanup();
      child.kill("SIGTERM");
      reject(
        new FormationLaunchError("malformed-output", rosterPath, `${summary}; the launcher was sent SIGTERM`, {
          formationId: formation?.formation_id,
          stderr: stderr.buffered,
        }),
      );
    };

    const onLine = (line: string) => {
      if (settled) return;
      const parsed = parseJsonLine(line);
      if (parsed === undefined) return; // Not one of the two JSON lines; keep reading.

      if (formation === undefined) {
        if (isFormationLine(parsed)) {
          formation = parsed;
          return;
        }
        if (looksLikeReadiness(parsed)) {
          failMalformed(
            "mur run --roster --json printed the entry member's readiness line with no formation line before it",
          );
        } else {
          failMalformed(
            `the first line \`mur run --roster --json\` printed is not a formation line: ${formationLineProblem(parsed)}`,
          );
        }
        return;
      }

      if (!isEntryReady(parsed)) {
        failMalformed(
          `the line after formation ${formation.formation_id} is not the entry member's readiness line: ` +
            `${entryReadyProblem(parsed)}`,
        );
        return;
      }
      if (parsed.formation_id !== formation.formation_id) {
        failMalformed(
          `the entry member's readiness line names another formation than ${formation.formation_id} in \`formation_id\``,
        );
        return;
      }
      settled = true;
      cleanup();
      resolve(
        toLaunchedFormation(formation, parsed, {
          process: child,
          stderr,
          stdoutPath,
          stderrPath,
        }),
      );
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new FormationLaunchError("spawn-failed", rosterPath, `failed to spawn \`mur run --roster\` — ${err.message}`, {
          stderr: stderr.buffered,
        }),
      );
    };

    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      // Drained before `settled` is read: the final drain can deliver the readiness line
      // the launcher wrote just before it exited, and that line still resolves the launch.
      stopFollowingStdout();
      if (settled) return;
      settled = true;
      cleanup();
      const details = { exitCode: code, signal, stderr: stderr.buffered };
      if (formation === undefined) {
        reject(
          new FormationLaunchError(
            "refused",
            rosterPath,
            `\`mur run --roster\` exited before printing the formation line (code ${code}, signal ${signal})`,
            details,
          ),
        );
      } else {
        const id = formation.formation_id;
        reject(
          new FormationLaunchError(
            "entry-not-ready",
            rosterPath,
            `\`mur run --roster\` printed formation ${id} and exited before the entry member's readiness line ` +
              `(code ${code}, signal ${signal})`,
            { ...details, formationId: id },
          ),
        );
      }
    };

    child.on("error", onError);
    child.on("close", onClose);
  });
}

export interface StopFormationOptions {
  /** Path to the `mur` executable. Without it, the first `mur` on $PATH. */
  murBinary?: string;
}

/** What `mur stop <formationId>` did. */
export interface FormationStopResult {
  formationId: string;
  /** True only when `mur stop` exited 0: every member's process is gone. */
  stopped: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** The code of the first `error[E-…]` anywhere on stderr. */
  code: string | undefined;
  /** mur's report, verbatim. It is text for people; the SDK does not parse it. */
  stdout: string;
  stderr: string;
}

/**
 * Ends a formation through `mur stop <formationId>`.
 *
 * Rejects, running nothing, when `formationId` does not start with `frm_`: mur reads any
 * other argument as a session address and would stop one capsule instead. Rejects with
 * MurBinaryNotFoundError when there is no mur to run. No command is checked against mur's
 * `commands` map: `mur stop` prints text for people, and the map has no key for it.
 *
 * Never rejects for a non-zero exit. It resolves with `stopped: true` only when mur exited
 * 0, meaning every member's process is gone; otherwise with mur's exit code and its first
 * `error[E-…]` code (`E-RUN-022` for a formation that is not running, `E-RUN-024` for one
 * that could not be ended, `E-RUN-028`). There is no timeout.
 */
export async function stopFormation(
  formationId: string,
  options: StopFormationOptions = {},
): Promise<FormationStopResult> {
  if (!formationId.startsWith("frm_")) {
    throw new Error(
      `stopFormation: ${JSON.stringify(formationId)} is not a formation id: a formation id starts with frm_. Nothing was run.`,
    );
  }
  const { binary } = resolveMur(options.murBinary, []);

  return new Promise<FormationStopResult>((resolve, reject) => {
    // No timeout: a stop cut off half-way would leave the formation half-ended.
    execFile(
      binary,
      ["stop", formationId],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const failure = error as (Error & { code?: unknown; signal?: NodeJS.Signals | null }) | null;
        if (failure !== null && (failure.code === "ENOENT" || failure.code === "EACCES")) {
          reject(new MurBinaryNotFoundError(binary));
          return;
        }
        const exitCode = failure === null ? 0 : typeof failure.code === "number" ? failure.code : null;
        resolve({
          formationId,
          stopped: exitCode === 0,
          exitCode,
          signal: failure?.signal ?? null,
          code: /error\[(E-[A-Z0-9-]+)\]/.exec(stderr)?.[1],
          stdout,
          stderr,
        });
      },
    );
  });
}
