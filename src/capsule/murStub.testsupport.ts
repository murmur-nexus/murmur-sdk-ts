// A stand-in `mur` for tests, answering `version --json` (its `commands` map included),
// `--version`, `trace list --json`, `ps --json` (its `formations` included, through
// `setRunningFormations`), `token`, `conversation show --json`, `trace rm --json`,
// `run --explain-scope --json` (a schema-4 document: the recorded mur main scope with its
// `state_stores` replaced, through `setStateStores`, or any document, through `setScope`),
// `run --explain-scope --json --capsule …` (the same, through `setInstalledStateStores` and
// `setInstalledScope`) and
// `run --json` and `run --capsule … --json` (with the `run` option) the way mur does.
// Imported by test files only; nothing in index.ts exports it. It touches no file but
// its own state files beside it.

import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { MUR_COMMAND_SCHEMAS, murCommandKey, type MurCommand } from "./murBinary.js";
import { MUR_MAIN_EXPLAIN_SCOPE } from "./murMainFixtures.testsupport.js";

export type StubCommand = "trace list" | "ps" | "conversation show" | "trace rm" | "token" | "run --explain-scope";

/** A canned answer: with `exit`, write `stdout` (if any) and `stderr`, then exit with it; with only `stdout`, print it and exit 0. */
export interface StubAnswer {
  exit?: number;
  stderr?: string;
  stdout?: string;
}

export interface MurStubOptions {
  /** The report's `mur_version`, and what `--version` prints after `murmur-cli `. Default `"0.8.0-dev"`. */
  murVersion?: string;
  /** The report's `commands`; `null` prints no `commands`. Default `fullCommandsMap()`. */
  servedCommands?: Record<string, unknown> | null;
  /** When set, `version --json` gives this canned answer instead of the report. */
  versionJson?: StubAnswer;
  /** When set, every served command (not `version --json` or `--version`) writes `stderr` and exits with this status. */
  exit?: number;
  stderr?: string;
  /** When set, every served command (not `version --json` or `--version`) prints this raw instead of its answer. */
  stdout?: string;
  /** When set, `version --json` writes this to stderr before it prints the report. */
  versionStderr?: string;
  /**
   * When set, `run … --json` (not `run --help`) prints mur's readiness line for this session,
   * `{ url, pid, session_id, name, version, workdir }`, and stays up until killed. Unset, `run`
   * answers clap's exit 2 like any command the stub does not know.
   *
   * With `--capsule`, it first refuses as mur does: clap's exit 2 when `--capsule-version` is
   * missing or `--manifest` is also given; `E-REG-007` when the name has no `/`; and `E-RUN-008`
   * when `installed` is set and does not list `<name>@<version>`. It then prints the readiness line
   * with `name` set to the part of the name after its `/` and `version` set to `--capsule-version`.
   * Unset `installed` means every coordinate is installed.
   */
  run?: { sessionId: string; installed?: string[] };
  /** Per-command answers; each wins over the top-level fields. None applies to `version --json`. */
  commands?: Partial<Record<StubCommand, StubAnswer>>;
}

/** One formation's not-listed members and session roots, for `setRunningFormations`. */
export interface StubFormationMissing {
  /** `not_listed` entries exactly as mur prints them (snake_case keys). The stub sorts them by `session_id` descending. Default `[]`. */
  notListed?: object[];
  /** Default 1. */
  searchedRoots?: number;
  /** Default 0. */
  unreadableRoots?: number;
  /** `entry_member` exactly as printed, `null` included. Default: derived from `capsules` as mur derives it. */
  entryMember?: string | null;
}

export interface MurStub {
  /** The stub's `mur`, mode 0o755. */
  bin: string;
  /** The scratch directory holding it, for putting on $PATH and removing. */
  dir: string;
  /** Rewrites the listing `trace list --workdir=<workdir>` prints. */
  setListing(workdir: string, sessions: object[], extra?: object): void;
  /** What `ps --json` prints: `{ capsules, ...extra }`. Default `{ capsules: [] }`. */
  setRunning(capsules: object[], extra?: object): void;
  /**
   * What `ps --json` prints as mur prints it: `{ capsules, formations }`, `formations`
   * derived from `capsules` — one entry per `formation_id` a capsule carries, in order of first
   * appearance, with `listed`, `ended` and `gone_without_ending` counted, and `entry_member` the
   * `formation_member` of the first capsule carrying it whose `formation_entry` is true, else
   * `null`. `missing` gives a formation's `not_listed`, roots and `entry_member`; an entry for a
   * formation no capsule carries is dropped, as mur drops a formation known only from gone
   * records.
   */
  setRunningFormations(capsules: object[], missing?: Record<string, StubFormationMissing>): void;
  /** What `token <sessionId>` prints; undefined removes it. */
  setToken(sessionId: string, token: string | undefined): void;
  /** What `conversation show … -- <contextId> --json` prints, verbatim. */
  setConversation(contextId: string, shown: object): void;
  /**
   * What `run --explain-scope --json --manifest=<manifestPath>` prints: the recorded mur main scope
   * document (`MUR_MAIN_EXPLAIN_SCOPE`, schema 4) with its `state_stores` replaced by `stateStores`
   * (rows as mur prints them, snake_case). For a manifest never set, mur's E-IO-001 refusal.
   */
  setStateStores(manifestPath: string, stateStores: object[]): void;
  /** What `run --explain-scope --json --manifest=<manifestPath>` prints: `scope`, verbatim. */
  setScope(manifestPath: string, scope: object): void;
  /**
   * What `run --explain-scope --json --capsule=<name> --capsule-version=<version>` prints: the scope
   * document `setStateStores` prints, with these rows. With `projectDir`, only when `--workdir=<projectDir>`
   * is passed as well; otherwise, and for a coordinate never set, mur's E-RUN-008 refusal.
   */
  setInstalledStateStores(capsule: { name: string; version: string }, stateStores: object[], projectDir?: string): void;
  /** As setInstalledStateStores, but prints `scope` verbatim. */
  setInstalledScope(capsule: { name: string; version: string }, scope: object, projectDir?: string): void;
  /** Every argv the stub was run with, oldest first. */
  calls(): string[][];
}

const UNRECOGNIZED = "error: unrecognized subcommand\n\nUsage: mur <COMMAND>\n";

/** Every command the SDK reads, keyed as mur keys it, at the schema the SDK reads. */
export function fullCommandsMap(): Record<string, number> {
  const map: Record<string, number> = {};
  for (const [command, schema] of Object.entries(MUR_COMMAND_SCHEMAS)) map[murCommandKey(command as MurCommand)] = schema;
  return map;
}

/** fullCommandsMap() without the keys of `commands`. */
export function servedWithout(...commands: MurCommand[]): Record<string, number> {
  const map = fullCommandsMap();
  for (const command of commands) delete map[murCommandKey(command)];
  return map;
}

/**
 * The text `mur version --json` prints: `{ mur_version, commit: null, wit_level: 1, packages: [], commands }`
 * pretty-printed with a trailing newline. With `servedCommands: null`, prints
 * `{ mur_version, wit_level: 1, packages: [] }`, as mur 0.7.0 does.
 * Defaults: murVersion "0.8.0-dev", servedCommands fullCommandsMap().
 */
export function versionReportJson(opts: { murVersion?: string; servedCommands?: Record<string, unknown> | null } = {}): string {
  const murVersion = opts.murVersion ?? "0.8.0-dev";
  const commands = opts.servedCommands === undefined ? fullCommandsMap() : opts.servedCommands;
  const report =
    commands === null
      ? { mur_version: murVersion, wit_level: 1, packages: [] }
      : { mur_version: murVersion, commit: null, wit_level: 1, packages: [], commands };
  return JSON.stringify(report, null, 2) + "\n";
}

/** A mur with no `version` subcommand, as every release up to 0.6.0: `version --json` and every other command answer clap's exit 2. */
export const NO_VERSION_REPORT_MUR: MurStubOptions = {
  versionJson: { exit: 2, stderr: "error: unrecognized subcommand 'version'\n\nUsage: mur <COMMAND>\n" },
  exit: 2,
  stderr: "error: unrecognized subcommand 'list'\n\nUsage: mur trace <COMMAND>\n",
};

/** A mur whose `version --json` has no `commands` map, as mur 0.7.0 as released: answers `trace list` and `token`, exits 2 for `ps --json`, `conversation show` and `trace rm`. */
export const NO_COMMANDS_MAP_MUR: MurStubOptions = {
  murVersion: "0.7.0",
  servedCommands: null,
  commands: {
    ps: { exit: 2, stderr: "error: unexpected argument '--json' found\n\nUsage: mur ps [OPTIONS]\n" },
    "conversation show": { exit: 2, stderr: "error: unrecognized subcommand 'show'\n\nUsage: mur conversation <COMMAND>\n" },
    "trace rm": { exit: 2, stderr: "error: unrecognized subcommand 'rm'\n\nUsage: mur trace <COMMAND>\n" },
  },
};

export function murStub(opts: MurStubOptions = {}): MurStub {
  const dir = mkdtempSync(path.join(tmpdir(), "sdk-mur-stub-"));
  const bin = path.join(dir, "mur");
  const script = path.join(dir, "stub.mjs");
  const callsFile = path.join(dir, "calls.jsonl");
  const stateFile = path.join(dir, "state.json");
  const murVersion = opts.murVersion ?? "0.8.0-dev";
  const versionReport = versionReportJson({ murVersion, servedCommands: opts.servedCommands });

  writeFileSync(
    script,
    `import fs from "node:fs";
import path from "node:path";
const opts = ${JSON.stringify(opts)};
const murVersion = ${JSON.stringify(murVersion)};
const versionReport = ${JSON.stringify(versionReport)};
const stateFile = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
}
function writeState(state) {
  fs.writeFileSync(stateFile, JSON.stringify(state));
}
// A flag's value, as --name=value or --name value.
function flag(name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") break;
    if (args[i].startsWith(name + "=")) return args[i].slice(name.length + 1);
    if (args[i] === name) return args[i + 1];
  }
  return undefined;
}
function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\\n");
}
function fail(code, message) {
  process.stderr.write("error[" + code + "]: " + message + "\\n");
  process.exitCode = 1;
}
function answer(canned) {
  if (canned.exit !== undefined) {
    if (canned.stdout !== undefined) process.stdout.write(canned.stdout);
    process.stderr.write(canned.stderr ?? "");
    process.exitCode = canned.exit;
    return true;
  }
  if (canned.stdout !== undefined) {
    process.stdout.write(canned.stdout);
    return true;
  }
  return false;
}

let command;
if (args[0] === "run" && args.includes("--explain-scope") && args.includes("--json")) command = "run --explain-scope";
else if (args[0] === "trace" && args[1] === "list" && args.includes("--json")) command = "trace list";
else if (args[0] === "ps" && args.includes("--json")) command = "ps";
else if (args[0] === "token") command = "token";
else if (args[0] === "conversation" && args[1] === "show" && args.includes("--json")) command = "conversation show";
else if (args[0] === "trace" && args[1] === "rm" && args.includes("--json")) command = "trace rm";

if (args[0] === "version" && args.includes("--json")) {
  if (opts.versionStderr !== undefined) process.stderr.write(opts.versionStderr);
  if (!answer(opts.versionJson ?? {})) process.stdout.write(versionReport);
} else if (args[0] === "--version") {
  process.stdout.write("murmur-cli " + murVersion + "\\n");
} else if (command === undefined && args[0] === "run" && args.includes("--json") && !args.includes("--help") && opts.run !== undefined) {
  const capsule = flag("--capsule");
  const capsuleVersion = flag("--capsule-version");
  // A refusal leaves this false, so the process exits instead of staying up.
  let ready = false;
  if (capsule === undefined) {
    ready = true;
  } else if (capsuleVersion === undefined) {
    process.stderr.write("error: the following required arguments were not provided:\\n  --capsule-version <VERSION>\\n\\nUsage: mur run --capsule <NAME> --capsule-version <VERSION> --json\\n");
    process.exitCode = 2;
  } else if (args.some((a) => a === "--manifest" || a.startsWith("--manifest="))) {
    process.stderr.write("error: the argument '--capsule <NAME>' cannot be used with '--manifest <MANIFEST>'\\n");
    process.exitCode = 2;
  } else if (!capsule.includes("/")) {
    fail("E-REG-007", "'" + capsule + "' is not a full artifact name: an artifact is named <scope>/<name>");
  } else if (opts.run.installed !== undefined && !opts.run.installed.includes(capsule + "@" + capsuleVersion)) {
    const coordinate = capsule + "@" + capsuleVersion;
    process.stderr.write(
      "error[E-RUN-008]: capsule '" + coordinate + "' is not installed: artifact " + coordinate + " is not in the store\\n" +
        "  hint: publish or install it first — \`mur install <artifact>.mur.zip\` — then run \`mur list\` to confirm the coordinate\\n",
    );
    process.exitCode = 1;
  } else {
    ready = true;
  }
  if (ready) {
    process.stdout.write(JSON.stringify({
      url: "127.0.0.1:1",
      pid: process.pid,
      session_id: opts.run.sessionId,
      name: capsule === undefined ? "stub-capsule" : capsule.slice(capsule.indexOf("/") + 1),
      version: capsule === undefined ? "0.1.0" : capsuleVersion,
      workdir: process.cwd(),
    }) + "\\n");
    setInterval(() => {}, 1 << 30);
  }
} else if (command === undefined) {
  process.stderr.write(${JSON.stringify(UNRECOGNIZED)});
  process.exitCode = 2;
} else if (args.includes("--workdir") && (flag("--workdir") ?? "").startsWith("-")) {
  // clap reads a dash-led value after a separate --workdir as a flag of its own.
  process.stderr.write("error: unexpected argument '" + flag("--workdir").slice(0, 2) + "' found\\n\\nUsage: mur " + command + " [OPTIONS]\\n");
  process.exitCode = 2;
} else if (answer(opts.commands?.[command] ?? {})) {
  // A per-command answer.
} else if (answer({ exit: opts.exit, stderr: opts.stderr, stdout: opts.stdout })) {
  // A top-level answer.
} else {
  const state = readState();
  if (command === "trace list") {
    const workdir = flag("--workdir");
    const listing = (state.listings ?? {})[workdir] ?? { workdir_root: workdir, records_group: "/nowhere", sessions: [] };
    print(listing);
  } else if (command === "ps") {
    print(state.running ?? { capsules: [] });
  } else if (command === "token") {
    const id = args[1];
    const token = (state.tokens ?? {})[id];
    const listed = (state.running?.capsules ?? []).some((c) => c.session_id === id);
    if (token !== undefined) process.stdout.write(token + "\\n");
    else if (listed) fail("E-RUN-048", "session " + id + " has a public door");
    else fail("E-RUN-022", "no running session matches " + id);
  } else if (command === "conversation show") {
    const dash = args.indexOf("--");
    const id = dash !== -1 ? args[dash + 1] : args.slice(2).find((a) => !a.startsWith("--"));
    const shown = (state.conversations ?? {})[id];
    const record = flag("--record");
    if (shown !== undefined && (record === undefined || record === shown.record)) print(shown);
    else fail("E-CNV-001", "no context '" + id + "' in any record store");
  } else if (command === "run --explain-scope" && flag("--capsule") !== undefined) {
    const name = flag("--capsule");
    const coordinate = name + "@" + flag("--capsule-version");
    const entry = (state.installedScopes ?? {})[coordinate];
    if (!name.includes("/")) {
      fail("E-REG-007", "'" + name + "' is not a full artifact name: an artifact is named <scope>/<name>");
    } else if (entry !== undefined && (entry.projectDir === undefined || entry.projectDir === flag("--workdir"))) {
      print(entry.scope);
    } else {
      fail("E-RUN-008", "capsule '" + coordinate + "' is not installed: artifact " + coordinate + " is not in the store");
    }
  } else if (command === "run --explain-scope") {
    const manifest = flag("--manifest");
    const scope = (state.scopes ?? {})[manifest];
    if (scope !== undefined) print(scope);
    else fail("E-IO-001", "murmur.yaml not found at " + manifest);
  } else if (command === "trace rm") {
    const id = args[2];
    const workdir = flag("--workdir");
    const listing = (state.listings ?? {})[workdir];
    const at = (listing?.sessions ?? []).findIndex((s) => s.session_id === id);
    if (at === -1) {
      fail("E-TRC-002", "session " + id + " not found");
    } else if (listing.sessions[at].running === true) {
      fail("E-RUN-024", "session " + id + " is still running (pid 1); nothing was removed");
    } else {
      const [entry] = listing.sessions.splice(at, 1);
      writeState(state);
      print({
        session_id: id,
        records_dir: entry.records_dir,
        session_dir: path.join(workdir, "sessions", id),
        running_record: null,
      });
    }
  }
}
`,
  );
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(bin, 0o755);

  interface State {
    listings?: Record<string, unknown>;
    running?: unknown;
    tokens?: Record<string, string>;
    conversations?: Record<string, unknown>;
    scopes?: Record<string, object>;
    installedScopes?: Record<string, { scope: object; projectDir?: string }>;
  }
  const readState = (): State => {
    try {
      return JSON.parse(readFileSync(stateFile, "utf8")) as State;
    } catch {
      // Nothing written yet.
      return {};
    }
  };
  const update = (change: (state: State) => void): void => {
    const state = readState();
    change(state);
    writeFileSync(stateFile, JSON.stringify(state));
  };

  const setScope: MurStub["setScope"] = (manifestPath, scope) => {
    update((state) => {
      state.scopes = { ...state.scopes, [manifestPath]: scope };
    });
  };
  const setInstalledScope: MurStub["setInstalledScope"] = (capsule, scope, projectDir) => {
    update((state) => {
      state.installedScopes = { ...state.installedScopes, [`${capsule.name}@${capsule.version}`]: { scope, projectDir } };
    });
  };

  return {
    bin,
    dir,
    setListing(workdir, sessions, extra = {}) {
      update((state) => {
        state.listings = { ...state.listings, [workdir]: { workdir_root: workdir, records_group: "/nowhere", sessions, ...extra } };
      });
    },
    setRunning(capsules, extra = {}) {
      update((state) => {
        state.running = { capsules, ...extra };
      });
    },
    setRunningFormations(capsules, missing = {}) {
      const ids: string[] = [];
      const listed = new Map<string, number>();
      for (const capsule of capsules as Array<Record<string, unknown>>) {
        const id = capsule.formation_id;
        if (typeof id !== "string" || id === "") continue;
        if (!listed.has(id)) ids.push(id);
        listed.set(id, (listed.get(id) ?? 0) + 1);
      }
      const formations = ids.map((id) => {
        const given = missing[id] ?? {};
        const { notListed = [], searchedRoots = 1, unreadableRoots = 0 } = given;
        const entry = (capsules as Array<Record<string, unknown>>).find(
          (capsule) => capsule.formation_id === id && capsule.formation_entry === true,
        );
        const derived = typeof entry?.formation_member === "string" ? entry.formation_member : null;
        // `in`, so an explicit null is printed rather than derived.
        const entryMember = "entryMember" in given ? given.entryMember : derived;
        // Plain string comparison, never locale-aware, as mur orders session ids.
        const sessionId = (entry: object) => String((entry as Record<string, unknown>).session_id);
        const sorted = [...notListed].sort((a, b) => {
          const [x, y] = [sessionId(a), sessionId(b)];
          return x < y ? 1 : x > y ? -1 : 0;
        });
        const reasons = (reason: string) => sorted.filter((entry) => (entry as Record<string, unknown>).reason === reason).length;
        return {
          formation_id: id,
          entry_member: entryMember,
          listed: listed.get(id),
          ended: reasons("ended"),
          gone_without_ending: reasons("gone_without_ending"),
          not_listed: sorted,
          searched_roots: searchedRoots,
          unreadable_roots: unreadableRoots,
        };
      });
      update((state) => {
        state.running = { capsules, formations };
      });
    },
    setToken(sessionId, token) {
      update((state) => {
        const tokens = { ...state.tokens };
        if (token === undefined) delete tokens[sessionId];
        else tokens[sessionId] = token;
        state.tokens = tokens;
      });
    },
    setConversation(contextId, shown) {
      update((state) => {
        state.conversations = { ...state.conversations, [contextId]: shown };
      });
    },
    setStateStores(manifestPath, stateStores) {
      setScope(manifestPath, { ...MUR_MAIN_EXPLAIN_SCOPE, state_stores: stateStores });
    },
    setScope,
    setInstalledStateStores(capsule, stateStores, projectDir) {
      setInstalledScope(capsule, { ...MUR_MAIN_EXPLAIN_SCOPE, state_stores: stateStores }, projectDir);
    },
    setInstalledScope,
    calls() {
      let text: string;
      try {
        text = readFileSync(callsFile, "utf8");
      } catch {
        return [];
      }
      return text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as string[]);
    },
  };
}

/** `mur run --help` as a mur whose `--roster` takes `--workdir` and `--context` prints it (murmur abadd570 and later), trimmed. */
export const RUN_HELP_ROSTER_TAKES_WORKDIR_AND_CONTEXT = `Usage: mur run [OPTIONS]

Options:
      --manifest <MANIFEST>
          Path to murmur.yaml [default: ./murmur.yaml]
      --roster [<PATH>]
          Launch the formation a roster declares. --task, --json, --verbose, --no-env-file and --containment are passed through. --workdir and --context are passed to the entry member only. --deadline bounds the whole formation: counted from this launcher's start, every member ends at it
      --deadline <SECONDS>
          End the session this many seconds after \`mur run\` started, whatever it is doing. With --roster, the formation's one deadline
      --parent-pid <PID>
          End the session when the process with this pid ends. Not with --roster
      --context <ID>
          Context id for this run's task, making its conversation record reachable by name. Must be a single path segment. Defaults to a fresh id per task. With --roster, the entry member's task runs under it, so an entry member declaring lifecycle.conversation: threaded continues that conversation inside the new formation; every other member starts fresh
      --resume [<SESSION>]
          Continue the conversation a previous session ran. Cannot be combined with --context, which names the same thing directly
      --workdir <WORKDIR>
          Mount a directory as the capsule's accessible workspace. Session records are kept under ~/.murmur/records/, not inside it. With --roster, the entry member's folder: it works there and records under its records group, while it resolves its artifact, lock and .env from the roster's project. Every other member keeps a directory of its own
      --json
          Emit launch info as a single JSON line instead of human-readable output
      --containment <CLASS>
          Require at least this containment class (advisory|scoped|sealed). \`mur run\` refuses to launch when the host's kernel cannot provide the resulting class. Overrides \`containment: unconfined\` in ~/.murmur/config.yaml for this run
      --unconfined
          Run the capsule on the host as you: its shell commands, plan shell steps and process harness get your HOME, your whole environment, the host filesystem and network. Never spreads: a delegated child or plan capsule step runs contained. With --roster, every member is passed --unconfined
  -v, --verbose
          Print extended startup info
`;

/** The same help as a mur from before murmur abadd570 prints it: `--workdir` and `--context` do not name --roster, while `--deadline` and `--unconfined` already do. */
export const RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT = `Usage: mur run [OPTIONS]

Options:
      --manifest <MANIFEST>
          Path to murmur.yaml [default: ./murmur.yaml]
      --roster [<PATH>]
          Launch the formation a roster declares. --task, --json, --verbose, --no-env-file and --containment are passed through. --deadline bounds the whole formation: counted from this launcher's start, every member ends at it
      --deadline <SECONDS>
          End the session this many seconds after \`mur run\` started, whatever it is doing. With --roster, the formation's one deadline
      --parent-pid <PID>
          End the session when the process with this pid ends. Not with --roster
      --context <ID>
          Context id for this run's task, making its conversation record reachable by name. Must be a single path segment. Defaults to a fresh id per task
      --resume [<SESSION>]
          Continue the conversation a previous session ran. Cannot be combined with --context, which names the same thing directly
      --workdir <WORKDIR>
          Mount a directory as the capsule's accessible workspace. The agent can read and write all files within this directory. Session artifacts (.murmur/) are created inside it. Defaults to a temporary directory if not specified
      --json
          Emit launch info as a single JSON line instead of human-readable output
      --containment <CLASS>
          Require at least this containment class (advisory|scoped|sealed). \`mur run\` refuses to launch when the host's kernel cannot provide the resulting class. Overrides \`containment: unconfined\` in ~/.murmur/config.yaml for this run
      --unconfined
          Run the capsule on the host as you: its shell commands, plan shell steps and process harness get your HOME, your whole environment, the host filesystem and network. Never spreads: a delegated child or plan capsule step runs contained. With --roster, every member is passed --unconfined
  -v, --verbose
          Print extended startup info
`;
