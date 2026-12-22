import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import type { CapsuleStderr } from "./stderr.js";
import { followFile } from "./logFollow.js";
import { parseJsonLine, spawnLogged } from "./spawnLogged.js";
import { checkFlagCapability, MurCapabilityError } from "./capabilities.js";
import { resolveMur, type MurCommand } from "./murBinary.js";
import type { AgentCardCapabilities, AgentCardServes } from "./agent-card.js";
import { readAchievedContainment } from "./registry.js";

export { MurCapabilityError };
export { MurBinaryNotFoundError } from "./murBinary.js";

/** An installed capsule's coordinate: what `mur run --capsule` and `--capsule-version` take. */
export interface InstalledCapsule {
  /** The full artifact name, `<scope>/<name>` (for example `local/demo-worker`). mur judges it. */
  name: string;
  /** The exact installed version. No range. mur judges it. */
  version: string;
}

export interface LaunchOptions {
  /**
   * Working directory to mount as the capsule workspace, passed as `--workdir` to
   * `mur run`, and the workdir root whose sessions `mur trace list --workdir` lists.
   *
   * For a manifest launch without it, no `--workdir` is passed, and `mur` uses
   * `<manifest-dir>/workdir/<session-id>`, with `<manifest-dir>/workdir` as the
   * workdir root.
   *
   * For an installed capsule ({@link spawnInstalledCapsule}) it is also the project
   * directory whose `.murmur/artifacts` mur searches for the capsule before the global
   * store `~/.murmur/artifacts`. Without it, the process cwd plays that role and
   * `<cwd>/workdir` is the workdir root.
   */
  workdir?: string;
  /**
   * Conversation context id, passed as `--context` to `mur run`.
   *
   * Reaches only the `task.md` task a capsule runs from its workdir. A task that
   * arrives over A2A takes its context id from the message (`SendOptions.contextId`)
   * and mints a fresh one when the message carries none, so this flag does not put a
   * client's messages into a named conversation.
   */
  context?: string;
  /**
   * Session address to resume, passed as --resume to mur run. Accepts the
   * same forms mur does: a full ses_ id, a 4+ character suffix, an @N
   * ordinal, or a path to a session's records directory or its `trace.jsonl`
   * (the `records_dir` that `mur trace list --json` prints). An `@N` ordinal, a suffix or a full id is
   * resolved by `mur` against the records group of this launch's own `workdir`.
   * The launched capsule's conversation is seeded from that session's record.
   * Cannot be combined with `context` — mur run rejects that combination.
   */
  resume?: string;
  /**
   * Seconds after `mur run` starts at which mur ends the session, passed as
   * `--deadline=<seconds>`. When it is reached, mur cancels the running task, which ends
   * `canceled`, ends the session `deadline_reached`, and exits 1 with
   * `error[E-RUN-053]` on stderr.
   *
   * mur judges the value and the manifest. Only an agent capsule takes a deadline: on a
   * manifest with no `inference:` block, mur refuses the run with `error[E-IO-003]` before
   * anything is staged, and so it does for an installed capsule whose manifest, read from
   * inside the artifact, has no `inference:` block. That refusal, a value mur does not accept, or a `mur` whose
   * `mur run` has no `--deadline` rejects the launch, and the rejection carries mur's own
   * words in its captured stderr.
   */
  deadline?: number;
  /**
   * This launch's task, passed as `--task=<value>` whenever it is not undefined. mur copies an
   * existing file path, and otherwise writes the value as the task text, as `task.md` in the
   * session's runtime directory. mur judges it.
   */
  task?: string;
  /**
   * Run the capsule unconfined: `true` passes `--unconfined` to `mur run`; `false` or absent passes
   * nothing. Unconfined, the capsule's shell commands, native tools and process harness run as the
   * operator, with the real `HOME`, the whole environment (credentials included), the host
   * filesystem and network, and `sudo` wherever the operator's sudoers allows it. mur refuses it
   * for a capsule with a declared containment floor (`error[E-RUN-059]`), and a `mur` without the
   * flag refuses it as an unknown argument. Either refusal rejects the launch with mur's words in
   * its captured stderr. Whether the session did run unconfined is what
   * {@link LaunchResult.containment} reports, read from mur, not this option.
   */
  unconfined?: boolean;
  /**
   * Put the capsule in its own process group and let it outlive this process.
   *
   * A capsule spawned this way is not killed by a signal sent to this process's
   * group, and survives this process exiting — but only if nothing kills it on the
   * way out: see {@link CapsuleHandle.detach}, which releases the handle's hold on
   * it, and {@link CapsuleHandle.kill}, which still stops it. Whoever detaches one
   * owns finding it again — `mur ps --json` lists it, and so does
   * {@link listRunningCapsules}.
   */
  detached?: boolean;
  /**
   * Path to the `mur` executable to run. Without it, the first `mur` on $PATH.
   * Never passed to `mur run` itself.
   */
  murBinary?: string;
}

/**
 * Why a launch could not read its session's containment from `mur ps --json`:
 *
 * - `"listing-failed"`: `mur ps --json` could not be run, exited non-zero, printed no JSON object
 *   or no `capsules` array, or the session's entry has an `unconfined` that is not a boolean.
 * - `"not-listed"`: no `capsules` entry carries the launched session's id: its running record
 *   could not be written (`W-SEC-023`), or the session ended before the listing.
 * - `"no-unconfined-key"`: the session's entry has no `unconfined` key: a `mur` that predates it,
 *   such as v0.8.0.
 */
export type ContainmentNotReportedReason = "listing-failed" | "not-listed" | "no-unconfined-key";

/**
 * What `mur ps --json` said about a launched session's containment, read once right after its
 * readiness line. `reported: true` carries mur's `unconfined` for that session, `false` meaning mur
 * says it runs contained. `reported: false` means mur did not say, and why. It is never filled in
 * from {@link LaunchOptions.unconfined}.
 */
export type AchievedContainment =
  | { reported: true; unconfined: boolean }
  | { reported: false; reason: ContainmentNotReportedReason; detail: string };

export interface LaunchResult {
  url: string;
  pid: number;
  sessionId: string;
  name: string;
  version: string;
  process: ChildProcess;
  /** Captured stderr output from the capsule process, most recent lines retained. */
  stderr: CapsuleStderr;
  /**
   * The files this capsule's stdout and stderr are written to.
   *
   * They outlive this process, so a later window that reattaches to a capsule left running
   * can read what it has said since — including, if it dies, whatever it said on the way
   * out. Nothing removes them; a caller that wants them gone owns that.
   */
  stdoutPath: string;
  stderrPath: string;
  /**
   * Value of `inference.driver.artifact` from the capsule manifest, if present. Always
   * `undefined` for a launch by {@link spawnInstalledCapsule}, which reads no manifest file.
   */
  inferenceDriverArtifact: string | undefined;
  /**
   * Value of `inference.model` from the capsule manifest, if present. Always `undefined` for
   * a launch by {@link spawnInstalledCapsule}, which reads no manifest file.
   */
  inferenceModel: string | undefined;
  /**
   * Value of `inference.effort` from the capsule manifest, if present. Always `undefined` for a
   * launch by {@link spawnInstalledCapsule}, which reads no manifest file.
   */
  inferenceEffort: string | undefined;
  /**
   * Value of `inference.thinking` from the capsule manifest, if present: "enabled" or "disabled"
   * as written, not checked. Always `undefined` for a launch by {@link spawnInstalledCapsule}.
   */
  inferenceThinking: string | undefined;
  /** Always `false` for a locally-launched handle — its session id always comes from `mur run`'s own readiness line, never fabricated. */
  sessionIdIsSynthetic: boolean;
  /** Always `undefined` for a locally-launched handle — `mur run --json`'s readiness line does not carry the agent card's capabilities. */
  capabilities: AgentCardCapabilities | undefined;
  /** Always `undefined` for a locally-launched handle — `mur run --json`'s readiness line does not carry the agent card's serves data. */
  serves: AgentCardServes | undefined;
  /** What `mur ps --json` said about this session's containment, read once right after the readiness line. See {@link AchievedContainment}. */
  containment: AchievedContainment;
}

/** What the SDK reads from a manifest's `inference:` block. Not re-exported from index.ts. */
interface ManifestInference {
  inferenceDriverArtifact: string | undefined;
  inferenceModel: string | undefined;
  inferenceEffort: string | undefined;
  inferenceThinking: string | undefined;
}

/**
 * A manifest value as written after `key:`: a quoted value is the text up to its closing quote
 * (the rest of the line without a closing quote), an unquoted one ends before the first `#`
 * preceded by whitespace and is trimmed. Empty is undefined.
 */
function manifestValue(raw: string): string | undefined {
  const text = raw.trim();
  let value: string;
  const quote = text[0];
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, 1);
    value = close === -1 ? text.slice(1) : text.slice(1, close);
  } else {
    // The text follows `key:` and its whitespace, so a leading `#` is preceded by whitespace too.
    const comment = text.startsWith("#") ? 0 : text.search(/\s#/);
    value = (comment === -1 ? text : text.slice(0, comment)).trim();
  }
  return value === "" ? undefined : value;
}

/**
 * Reads `inference.driver.artifact`, `inference.model`, `inference.effort` and
 * `inference.thinking` from a capsule manifest. All four are undefined when the file cannot be
 * read, and each is undefined when absent or empty.
 *
 * An indentation-aware line reader, no YAML library. Only direct children of the block-style
 * `inference:` mapping are read, so a `model` or `effort` under `compaction:`, under an
 * `alternates:` entry or under any other nested key is not. A flow mapping
 * (`inference: { model: x }`) is not read.
 *
 * For tests, not re-exported from index.ts.
 */
export function readManifestInference(manifestPath: string): ManifestInference {
  const result: ManifestInference = {
    inferenceDriverArtifact: undefined,
    inferenceModel: undefined,
    inferenceEffort: undefined,
    inferenceThinking: undefined,
  };
  let text: string;
  try {
    text = readFileSync(manifestPath, "utf8");
  } catch {
    return result;
  }

  let inInference = false;
  let inferenceIndent = -1;
  // The indent of `inference:`'s direct children, set by the block's first line.
  let childIndent = -1;
  let inDriver = false;
  let driverIndent = -1;
  // The indent of `driver:`'s direct children, set by the driver block's first line.
  let driverChildIndent = -1;

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    const indent = line.search(/\S/);

    if (!inInference) {
      if (trimmed === "inference:") {
        inInference = true;
        inferenceIndent = indent;
      }
      continue;
    }

    // Exited the inference block
    if (indent <= inferenceIndent) break;
    if (childIndent === -1) childIndent = indent;

    if (inDriver) {
      if (indent <= driverIndent) {
        inDriver = false;
        // Fall through to read the line as a direct child of inference
      } else {
        if (driverChildIndent === -1) driverChildIndent = indent;
        if (indent === driverChildIndent) {
          const kv = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*):\s*(.*)$/);
          if (kv && kv[1] === "artifact") {
            const value = manifestValue(kv[2]);
            if (value !== undefined) result.inferenceDriverArtifact = value;
          }
        }
        continue;
      }
    }

    if (indent !== childIndent) continue;
    const kv = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_]*):\s*(.*)$/);
    if (!kv) continue;
    const [, key, raw] = kv;
    if (key === "driver" && manifestValue(raw) === undefined) {
      inDriver = true;
      driverIndent = indent;
      driverChildIndent = -1;
      continue;
    }
    const value = manifestValue(raw);
    if (value === undefined) continue;
    if (key === "model") result.inferenceModel = value;
    else if (key === "effort") result.inferenceEffort = value;
    else if (key === "thinking") result.inferenceThinking = value;
  }

  return result;
}

interface MurRunJson {
  url: string;
  pid: number;
  session_id: string;
  name: string;
  version: string;
}

function isMurRunJson(value: unknown): value is MurRunJson {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.url === "string" &&
    typeof v.pid === "number" &&
    typeof v.session_id === "string" &&
    typeof v.name === "string" &&
    typeof v.version === "string"
  );
}

/**
 * `mur run --json` emits the url as a bare `host:port` (e.g. `localhost:8080`)
 * with no scheme, which `fetch()` rejects. Normalize it into a usable base URL:
 * prepend `http://` when absent, and rewrite `localhost` to `127.0.0.1` — the
 * capsule binds IPv4 only, but `localhost` resolves to IPv6 (`::1`) first on many
 * systems, wasting a failed connection attempt on every request.
 */
export function normalizeUrl(url: string): string {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.hostname === "localhost") parsed.hostname = "127.0.0.1";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return withScheme;
  }
}

/**
 * Formats the rejection message for a capsule that exited before emitting the
 * `mur run --json` readiness line, folding in any captured stderr so the
 * failure reason is never silently dropped.
 */
export function formatLaunchFailure(
  code: number | null,
  signal: NodeJS.Signals | null,
  stderrLines: readonly string[],
  caller: "spawnCapsule" | "spawnInstalledCapsule" = "spawnCapsule",
): string {
  const summary =
    `${caller}: \`mur run\` exited before emitting the JSON readiness line ` +
    `(code ${code}, signal ${signal})`;
  if (stderrLines.length === 0) return summary;
  return `${summary}\nCaptured stderr:\n${stderrLines.join("\n")}`;
}

/**
 * The option flags both launches append after their own leading words: `--workdir`,
 * `--context`, `--resume`, `--deadline`, `--task` and `--unconfined`, in that order. Throws synchronously
 * if `context` and `resume` are both set, since `mur run` rejects that combination.
 */
function buildLaunchFlags(options: LaunchOptions): string[] {
  if (options.context && options.resume) {
    throw new Error(
      "LaunchOptions.context and LaunchOptions.resume cannot both be set — " +
        "`mur run` rejects --context combined with --resume.",
    );
  }
  const args: string[] = [];
  if (options.workdir) args.push(`--workdir=${options.workdir}`);
  if (options.context) args.push(`--context=${options.context}`);
  if (options.resume) args.push(`--resume=${options.resume}`);
  if (options.deadline !== undefined) args.push(`--deadline=${options.deadline}`);
  if (options.task !== undefined) args.push(`--task=${options.task}`);
  if (options.unconfined === true) args.push("--unconfined");
  return args;
}

/**
 * Builds the argument list for `mur run --json --manifest=<manifestPath>`
 * from a set of LaunchOptions, `task` included. Throws synchronously — before any
 * process is spawned — if `context` and `resume` are both set, since `mur run`
 * rejects that combination.
 */
export function buildRunArgs(manifestPath: string, options: LaunchOptions): string[] {
  return ["run", "--json", `--manifest=${manifestPath}`, ...buildLaunchFlags(options)];
}

/**
 * The argument list for `mur run --json --capsule=<name> --capsule-version=<version>`, then the
 * same option flags buildRunArgs emits, from the same builder. Every value uses the `=` form, so
 * one that starts with a dash stays one argument. Never emits `--manifest`. Throws, before
 * anything is spawned, when `context` and `resume` are both set.
 *
 * For tests, not re-exported from index.ts.
 */
export function buildInstalledRunArgs(capsule: InstalledCapsule, options: LaunchOptions): string[] {
  return ["run", "--json", `--capsule=${capsule.name}`, `--capsule-version=${capsule.version}`, ...buildLaunchFlags(options)];
}

export class MurResumeError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string, stderrLines: readonly string[]) {
    const detail = stderrLines.length > 0 ? `\nCaptured stderr:\n${stderrLines.join("\n")}` : "";
    super(`mur run --resume "${sessionId}" failed before the capsule started${detail}`);
    this.name = "MurResumeError";
    this.sessionId = sessionId;
  }
}

/**
 * Spawns `mur run --json --manifest=<manifestPath>` and waits for the JSON line on stdout, then
 * runs `mur ps --json` once to read the session's `containment`.
 *
 * A mur whose `commands` map does not serve `run --json` or `ps --json` at schema 1 is refused.
 * When the manifest sets `inference.effort` or `inference.thinking`, a mur whose map does not
 * serve `run --explain-scope --json` at schema 4, the one schema the SDK reads, is refused too.
 * A mur below schema 3 ignores those keys with `W-SEC-019` and runs without them. In both cases
 * the refusal is
 * MurCommandNotServedError, before `mur run` runs. explain-scope is only looked up in the map,
 * never run.
 */
export async function spawnCapsule(manifestPath: string, options: LaunchOptions = {}): Promise<LaunchResult> {
  return runMurRun("spawnCapsule", options, () => buildRunArgs(manifestPath, options), () => readManifestInference(manifestPath));
}

/**
 * Spawns `mur run --json --capsule=<name> --capsule-version=<version>` for an installed capsule
 * and waits for the JSON readiness line on stdout, then runs `mur ps --json` once to read the
 * session's `containment`. Takes the same options as spawnCapsule.
 *
 * mur resolves the capsule from `<workdir>/.murmur/artifacts` (the process cwd's when `workdir` is
 * not set), then from the global store `~/.murmur/artifacts`. It reads no `murmur.yaml` and no
 * `murmur.lock`. The result's `name` and `version` are the readiness line's: the name the
 * artifact's manifest declares, which need not equal `capsule.name`. `inferenceDriverArtifact`,
 * `inferenceModel`, `inferenceEffort` and `inferenceThinking` are always undefined, and the
 * launch adds no `run --explain-scope --json` requirement.
 *
 * Rejects as spawnCapsule does: MurBinaryNotFoundError; MurCommandNotServedError for a mur whose
 * `commands` map does not serve `run --json` or `ps --json` at schema 1, before `mur run` runs;
 * MurCapabilityError; a plain Error when `context` and `resume` are both set, before `mur run`
 * runs. When mur exits before the readiness line, it rejects with MurResumeError when `resume` is
 * set, otherwise a plain Error. Either carries mur's captured stderr. A capsule that is not
 * installed is mur's `error[E-RUN-008]`, and a name without a scope is its `error[E-REG-007]`.
 */
export async function spawnInstalledCapsule(
  capsule: InstalledCapsule,
  options: LaunchOptions = {},
): Promise<LaunchResult> {
  return runMurRun(
    "spawnInstalledCapsule",
    options,
    () => buildInstalledRunArgs(capsule, options),
    () => ({
      inferenceDriverArtifact: undefined,
      inferenceModel: undefined,
      inferenceEffort: undefined,
      inferenceThinking: undefined,
    }),
  );
}

/**
 * The one `mur run --json` launch behind spawnCapsule and spawnInstalledCapsule: reads the
 * inference fields, resolves mur and checks its commands map for `run --json` and `ps --json`,
 * and for `run --explain-scope --json` too when `inferenceEffort` or `inferenceThinking` is set
 * (looked up in the map, never run), checks the `--context`/`--resume` capabilities, builds the
 * argv, spawns, and waits for the JSON readiness line on stdout.
 * After the readiness line it runs `mur ps --json` once to read the session's `containment`, and
 * resolves whatever that listing says. `resolveMur` refuses a mur not serving `ps --json` with
 * MurCommandNotServedError before `mur run` runs. `caller` names the public call in its rejection
 * messages.
 */
async function runMurRun(
  caller: "spawnCapsule" | "spawnInstalledCapsule",
  options: LaunchOptions,
  buildArgs: () => string[],
  readInference: () => ManifestInference,
): Promise<LaunchResult> {
  const { inferenceDriverArtifact, inferenceModel, inferenceEffort, inferenceThinking } = readInference();
  const commands: MurCommand[] = ["mur run --json", "mur ps --json"];
  // A mur below explain-scope schema 3 ignores effort and thinking with W-SEC-019 and runs
  // without them, so a manifest that sets either needs a mur that serves explain-scope at the
  // schema the SDK reads (MUR_COMMAND_SCHEMAS).
  if (inferenceEffort !== undefined || inferenceThinking !== undefined) commands.push("mur run --explain-scope --json");
  const { binary: murBin, source } = resolveMur(options.murBinary, commands);
  if (options.context) checkFlagCapability("context", murBin, source);
  if (options.resume) checkFlagCapability("resume", murBin, source);
  const args = buildArgs();

  const { child, stderr, stdoutPath, stderrPath } = spawnLogged(murBin, args, options.detached ?? false);

  return new Promise<LaunchResult>((resolve, reject) => {
    let settled = false;
    const stopFollowingStdout = followFile(stdoutPath, (line) => onLine(line));

    const cleanup = () => {
      stopFollowingStdout();
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
    };

    const onLine = (line: string) => {
      if (settled) return;
      const ready = parseJsonLine(line);
      // Anything but the JSON readiness line is ignored; keep reading.
      if (!isMurRunJson(ready)) return;
      settled = true;
      cleanup();
      const resolveWith = (containment: AchievedContainment): void =>
        resolve({
          url: normalizeUrl(ready.url),
          pid: ready.pid,
          sessionId: ready.session_id,
          name: ready.name,
          version: ready.version,
          process: child,
          stderr,
          stdoutPath,
          stderrPath,
          inferenceDriverArtifact,
          inferenceModel,
          inferenceEffort,
          inferenceThinking,
          sessionIdIsSynthetic: false,
          capabilities: undefined,
          serves: undefined,
          containment,
        });
      // The readiness line is mur's word that the running record is written, so this one
      // listing finds the session if it is still up. readAchievedContainment never rejects;
      // the rejection handler only keeps an unexpected throw from leaving the launch pending.
      readAchievedContainment(murBin, ready.session_id).then(resolveWith, (err: unknown) =>
        resolveWith({ reported: false, reason: "listing-failed", detail: String(err instanceof Error ? err.message : err) }),
      );
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${caller}: failed to spawn \`mur run\` — ${err.message}`));
    };

    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (options.resume) {
        reject(new MurResumeError(options.resume, stderr.buffered));
      } else {
        reject(new Error(formatLaunchFailure(code, signal, stderr.buffered, caller)));
      }
    };

    child.on("error", onError);
    child.on("close", onClose);
  });
}
