import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

import type { MurBinarySource } from "./capabilities.js";

// Which `mur` the SDK runs, and whether it serves what the SDK reads.
//
// A mur says what it serves in `mur version --json`: its `commands` map keys each
// machine-readable command as typed after `mur`, and gives it a positive schema number
// that moves only when that output breaks for an existing consumer. The SDK looks up each
// command a call runs, refuses a command the map lacks or gives another number, and never
// compares `mur_version`.

/** Every mur command whose output the SDK reads, named as it is typed, with the `mur ` prefix. */
export type MurCommand =
  | "mur run --json"
  | "mur run --roster --json"
  | "mur ps --json"
  | "mur token"
  | "mur trace list --json"
  | "mur trace rm --json"
  | "mur conversation show --json"
  | "mur run --explain-scope --json";

/** The schema number of each command's output that the SDK reads. */
export const MUR_COMMAND_SCHEMAS: Readonly<Record<MurCommand, number>> = {
  "mur run --json": 1,
  "mur run --roster --json": 1,
  "mur ps --json": 1,
  "mur token": 1,
  "mur trace list --json": 1,
  "mur trace rm --json": 1,
  "mur conversation show --json": 1,
  "mur run --explain-scope --json": 3,
};

/** `command`'s key in `mur version --json`'s `commands` map: the command without `mur `. */
export function murCommandKey(command: MurCommand): string {
  return command.slice("mur ".length);
}

const INSTALL_HINT =
  "Install a mur that serves it from https://github.com/murmur-nexus/murmur/releases and put it on $PATH, or pass its path as murBinary.";

export class MurBinaryNotFoundError extends Error {
  /** The path the caller passed, or undefined when $PATH was searched. */
  readonly binary: string | undefined;

  constructor(binary?: string) {
    super(
      binary !== undefined
        ? `mur not found at ${binary}, passed as murBinary: it is not an executable file.`
        : "mur not found on $PATH. Install one from https://github.com/murmur-nexus/murmur/releases and put it on $PATH, " +
            "or pass its path as murBinary.",
    );
    this.name = "MurBinaryNotFoundError";
    this.binary = binary;
  }
}

/**
 * Why a mur cannot run a command for the SDK:
 *
 * - `no-version-report`: `mur version --json` failed, or printed no JSON object.
 * - `no-commands-map`: its report has no `commands` map.
 * - `not-in-map`: the map has no key for the command, or no positive integer under it.
 * - `other-schema`: the map serves the command at a schema number the SDK does not read.
 */
export type MurCommandNotServedReason = "no-version-report" | "no-commands-map" | "not-in-map" | "other-schema";

/**
 * A mur whose `mur version --json` does not say it serves a command the call runs, at
 * the schema the SDK reads. Thrown before any command of that call runs.
 */
export class MurCommandNotServedError extends Error {
  /** The mur that was asked. */
  readonly binary: string;
  /** Where `binary` came from. */
  readonly source: MurBinarySource;
  /** The command the call needed. */
  readonly command: MurCommand;
  readonly reason: MurCommandNotServedReason;
  /** The schema number of `command` that the SDK reads: MUR_COMMAND_SCHEMAS[command]. */
  readonly needed: number;
  /** The number this mur's `commands` map gives `command`; set only when reason is "other-schema". */
  readonly served: number | undefined;
  /** `mur_version` from this mur's `mur version --json`, when the report has a string one. Never compared. */
  readonly murVersion: string | undefined;

  constructor(
    binary: string,
    source: MurBinarySource,
    command: MurCommand,
    reason: MurCommandNotServedReason,
    found?: { served?: number; murVersion?: string; detail?: string },
  ) {
    const needed = MUR_COMMAND_SCHEMAS[command];
    const served = reason === "other-schema" ? found?.served : undefined;
    const murVersion = found?.murVersion;
    const who =
      murVersion === undefined
        ? `${binary} (source: ${source})`
        : `${binary} (source: ${source}, mur_version ${JSON.stringify(murVersion)})`;
    const key = murCommandKey(command);
    let message: string;
    switch (reason) {
      case "no-version-report":
        message =
          `${who} cannot run \`${command}\` for the SDK: \`mur version --json\` gave no report ` +
          `(${found?.detail ?? "unknown"}), so it does not say which commands it serves. ` +
          `The SDK needs \`${command}\` at schema ${needed}.`;
        break;
      case "no-commands-map":
        message =
          `${who} cannot run \`${command}\` for the SDK: its \`mur version --json\` has no \`commands\` map, ` +
          `so it does not say which commands it serves. The SDK needs \`${command}\` at schema ${needed}.`;
        break;
      case "not-in-map":
        message =
          `${who} does not serve \`${command}\`: the \`commands\` map of its \`mur version --json\` has no ` +
          `${JSON.stringify(key)}. The SDK needs \`${command}\` at schema ${needed}.`;
        break;
      case "other-schema":
        message = `${who} serves \`${command}\` at schema ${served}, and the SDK reads schema ${needed}.`;
        break;
    }
    super(`${message}\n${INSTALL_HINT}`);
    this.name = "MurCommandNotServedError";
    this.binary = binary;
    this.source = source;
    this.command = command;
    this.reason = reason;
    this.needed = needed;
    this.served = served;
    this.murVersion = murVersion;
  }
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The `mur` to run: `murBinary` when given, else the first `mur` on $PATH.
 *
 * $PATH is read at each call, and nothing is cached, so a caller that changes it sees
 * the change on the next launch or listing.
 */
export function resolveMurBinary(murBinary?: string): { binary: string; source: MurBinarySource } {
  if (murBinary !== undefined) {
    if (isExecutableFile(murBinary)) return { binary: murBinary, source: "passed by the caller" };
    throw new MurBinaryNotFoundError(murBinary);
  }

  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, "mur");
    if (isExecutableFile(candidate)) return { binary: candidate, source: "$PATH" };
  }
  throw new MurBinaryNotFoundError();
}

/** A `commands` map read from a binary's `mur version --json`, with the report's `mur_version`. */
interface CommandsMap {
  commands: ReadonlyMap<string, number>;
  murVersion: string | undefined;
}

/** What one run of `mur version --json` said. */
type VersionReport =
  | { kind: "map"; map: CommandsMap }
  | { kind: "no-map"; murVersion: string | undefined }
  | { kind: "missing"; detail: string };

/**
 * The maps read so far, by binary path. Only a found map is kept: a binary that gave no
 * report, or a report without a map, is asked again on the next call.
 */
const maps = new Map<string, CommandsMap>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Why `mur version --json` did not run to exit 0, from what execFileSync threw. */
function failureDetail(err: unknown): string {
  const failure = err as { status?: unknown; signal?: unknown; code?: unknown; stderr?: unknown };
  if (typeof failure.status === "number") {
    const stderr = typeof failure.stderr === "string" ? failure.stderr : "";
    const line = stderr
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "");
    return line === undefined ? `exit ${failure.status}` : `exit ${failure.status}: ${line}`;
  }
  if (typeof failure.signal === "string") return `killed by ${failure.signal}`;
  return `could not be run (${String(failure.code)})`;
}

function readVersionReport(binary: string): VersionReport {
  let stdout: string;
  try {
    // Piped, so whatever mur writes on stderr stays off this process's own.
    stdout = execFileSync(binary, ["version", "--json"], { encoding: "utf8", timeout: 5000, stdio: "pipe" });
  } catch (err) {
    return { kind: "missing", detail: failureDetail(err) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { kind: "missing", detail: "stdout is not JSON" };
  }
  if (!isPlainObject(parsed)) return { kind: "missing", detail: "stdout is not a JSON object" };

  const murVersion = typeof parsed.mur_version === "string" ? parsed.mur_version : undefined;
  if (!isPlainObject(parsed.commands)) return { kind: "no-map", murVersion };

  const commands = new Map<string, number>();
  for (const [key, value] of Object.entries(parsed.commands)) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) commands.set(key, value);
  }
  return { kind: "map", map: { commands, murVersion } };
}

/**
 * resolveMurBinary, then the check of every command in `commands` against the binary's
 * `mur version --json` `commands` map. What every SDK path that runs `mur` calls first.
 */
export function resolveMur(
  murBinary: string | undefined,
  commands: readonly MurCommand[],
): { binary: string; source: MurBinarySource } {
  const { binary, source } = resolveMurBinary(murBinary);
  if (commands.length === 0) return { binary, source };

  let map = maps.get(binary);
  if (map === undefined) {
    const report = readVersionReport(binary);
    if (report.kind === "missing") {
      throw new MurCommandNotServedError(binary, source, commands[0], "no-version-report", { detail: report.detail });
    }
    if (report.kind === "no-map") {
      throw new MurCommandNotServedError(binary, source, commands[0], "no-commands-map", {
        murVersion: report.murVersion,
      });
    }
    map = report.map;
    maps.set(binary, map);
  }

  const { murVersion } = map;
  for (const command of commands) {
    const served = map.commands.get(murCommandKey(command));
    if (served === undefined) {
      throw new MurCommandNotServedError(binary, source, command, "not-in-map", { murVersion });
    }
    if (served !== MUR_COMMAND_SCHEMAS[command]) {
      throw new MurCommandNotServedError(binary, source, command, "other-schema", { served, murVersion });
    }
  }
  return { binary, source };
}

/**
 * The mur the SDK runs (`murBinary` when given, else the first `mur` on $PATH) once its
 * `mur version --json` says it serves every command in `commands` at the schema the SDK
 * reads. Returns its path. With no commands, it only resolves the binary and runs nothing.
 *
 * Throws MurBinaryNotFoundError when there is no such executable, and
 * MurCommandNotServedError for the first command in `commands` it does not serve.
 */
export function checkMurCommands(commands: readonly MurCommand[], murBinary?: string): string {
  return resolveMur(murBinary, commands).binary;
}

/** Forgets every map read. Test-only — never call this from library code. */
export function resetMurCommandsCache(): void {
  maps.clear();
}
