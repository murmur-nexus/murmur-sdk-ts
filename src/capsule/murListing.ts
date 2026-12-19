import { execFile, execFileSync } from "node:child_process";

import { MurBinaryNotFoundError } from "./murBinary.js";
import type { MurCommand } from "./murBinary.js";

// Asking `mur`, and classifying what it answered.
//
// Everything the SDK knows about where mur keeps things — a project's sessions, the
// capsules running on this machine, a conversation, what removing a session takes — is
// an answer from one of the commands below, so nothing here or in its callers knows a
// path under mur's layout. Both runners take one shape of outcome to `classify`, so a
// synchronous caller and an asynchronous one see the same errors for every command.
//
// Whether this mur serves a command is settled before the command runs, by `resolveMur`
// checking it against `mur version --json`'s `commands` map, and nowhere else. A command
// the map lists which still exits non-zero is a `MurListingError` carrying mur's stderr,
// like any other refusal.

export class MurListingError extends Error {
  readonly binary: string;
  readonly command: MurCommand;
  /** The exit status, or null when mur was killed by a signal or exited 0 with output that is not the documented JSON. */
  readonly exitCode: number | null;
  /** The first `E-…` code in an `error[E-…]` on stderr, if any. */
  readonly code: string | undefined;
  /** mur's stderr, trimmed. */
  readonly stderr: string;

  constructor(binary: string, command: MurCommand, detail: string, exitCode: number | null, stderr: string) {
    const trimmed = stderr.trim();
    super(
      `\`${command}\` failed (binary: ${binary}, exit ${exitCode ?? "none"}): ${detail}` +
        (trimmed === "" ? "" : `\n${trimmed}`),
    );
    this.name = "MurListingError";
    this.binary = binary;
    this.command = command;
    this.exitCode = exitCode;
    this.code = /error\[(E-[A-Z0-9-]+)\]/.exec(trimmed)?.[1];
    this.stderr = trimmed;
  }
}

/** What a mur that exited 0 printed. */
export interface MurOutput {
  stdout: string;
  stderr: string;
}

/** One entry of the listing, with the four keys this SDK reads. Not exported from index.ts. */
export interface ListedSession {
  sessionId: string;
  recordsDir: string;
  startedAt: Date | undefined;
  contextId: string | undefined;
}

/** How one run of a mur command ended, whichever runner ran it. */
interface ListingOutcome {
  /** The spawn's error code (`ENOENT`, `EACCES`, …) when `mur` did not run to an exit. */
  spawnCode: string | undefined;
  /** The exit status, or null when there was none. */
  status: number | null;
  stdout: string;
  stderr: string;
}

const EXEC_OPTIONS = {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
} as const;

function listingArgs(workdir: string): string[] {
  return ["trace", "list", `--workdir=${workdir}`, "--json"];
}

/** The error for an exit 0 whose stdout is not what `command` documents. */
export function malformedOutput(binary: string, command: MurCommand, what: string, stderr: string): MurListingError {
  return new MurListingError(binary, command, `printed no ${command} output: ${what}`, null, stderr);
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The output, or the error its outcome means: {@link MurBinaryNotFoundError} when
 * `binary` could not be run at all, {@link MurListingError} carrying mur's stderr for
 * any other failure to exit 0, and the output for exit 0.
 *
 * An exit status never means a mur lacks a command: whether this mur serves the command
 * was settled before it ran, by `resolveMur` checking it against `mur version --json`'s
 * `commands` map. A command the map lists which still exits non-zero is a
 * {@link MurListingError} carrying mur's stderr, like any refusal, for every command.
 */
function classify(binary: string, command: MurCommand, outcome: ListingOutcome): MurOutput {
  const { spawnCode, status, stdout, stderr } = outcome;
  if (spawnCode === "ENOENT" || spawnCode === "EACCES") throw new MurBinaryNotFoundError(binary);
  if (status !== 0) {
    const detail = spawnCode === undefined ? "mur refused" : `mur could not be run (${spawnCode})`;
    throw new MurListingError(binary, command, detail, status, stderr);
  }
  return { stdout, stderr };
}

/**
 * Runs `binary args`, resolving its output on exit 0; rejects with the error the outcome means.
 *
 * {@link MurBinaryNotFoundError} when `binary` cannot be run, and {@link MurListingError}
 * carrying mur's stderr for any other failure, exit 2 included. Whether this mur serves
 * `command` was settled before it ran: every SDK path calls `resolveMur` first, which
 * checks it against `mur version --json`'s `commands` map.
 */
export function runMur(binary: string, command: MurCommand, args: readonly string[]): Promise<MurOutput> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, EXEC_OPTIONS, (error, stdout, stderr) => {
      const code = (error as { code?: unknown } | null)?.code;
      const outcome: ListingOutcome = {
        spawnCode: typeof code === "string" ? code : undefined,
        status: error === null ? 0 : typeof code === "number" ? code : null,
        stdout,
        stderr,
      };
      try {
        resolve(classify(binary, command, outcome));
      } catch (err) {
        reject(err);
      }
    });
  });
}

/** {@link runMur}, blocking until mur exits. Throws what `runMur` would reject with. */
export function runMurSync(binary: string, command: MurCommand, args: readonly string[]): MurOutput {
  let outcome: ListingOutcome;
  try {
    // Piped rather than the default, which also copies the child's stderr to this
    // process's own: a refusal is reported through the error, not onto a terminal.
    const stdout = execFileSync(binary, args, { ...EXEC_OPTIONS, stdio: "pipe" });
    outcome = { spawnCode: undefined, status: 0, stdout, stderr: "" };
  } catch (err) {
    const failure = err as { code?: unknown; status?: number | null; stdout?: string; stderr?: string };
    outcome = {
      spawnCode: typeof failure.code === "string" ? failure.code : undefined,
      status: typeof failure.status === "number" ? failure.status : null,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
  return classify(binary, command, outcome);
}

/** stdout as a JSON object, or a {@link MurListingError} with exit code null naming what was wrong. */
export function murJsonObject(binary: string, command: MurCommand, output: MurOutput): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.stdout);
  } catch (err) {
    throw malformedOutput(binary, command, `stdout is not JSON (${(err as Error).message})`, output.stderr);
  }
  if (!isObject(parsed)) throw malformedOutput(binary, command, "stdout is not a JSON object", output.stderr);
  return parsed;
}

function parseListing(binary: string, output: MurOutput): ListedSession[] {
  const parsed = murJsonObject(binary, "mur trace list --json", output);
  const notListing = (what: string) => malformedOutput(binary, "mur trace list --json", what, output.stderr);
  if (!Array.isArray(parsed.sessions)) throw notListing("`sessions` is not an array");

  return parsed.sessions.map((entry: unknown, i: number): ListedSession => {
    if (!isObject(entry)) throw notListing(`sessions[${i}] is not an object`);
    const { session_id, records_dir, started_at, context_id } = entry;
    if (typeof session_id !== "string") {
      throw notListing(`sessions[${i}].session_id is not a string`);
    }
    if (typeof records_dir !== "string") {
      throw notListing(`sessions[${i}].records_dir is not a string`);
    }
    if (typeof started_at !== "string" && started_at !== null) {
      throw notListing(`sessions[${i}].started_at is neither a string nor null`);
    }
    if (typeof context_id !== "string" && context_id !== null) {
      throw notListing(`sessions[${i}].context_id is neither a string nor null`);
    }

    const startedAt = started_at === null ? undefined : new Date(started_at);
    return {
      sessionId: session_id,
      recordsDir: records_dir,
      startedAt: startedAt !== undefined && !Number.isNaN(startedAt.getTime()) ? startedAt : undefined,
      contextId: context_id === null || context_id === "" ? undefined : context_id,
    };
  });
}

/**
 * The sessions `binary` lists for `workdir`, newest first, as `mur` orders them, from
 * `mur trace list --workdir=<workdir> --json`.
 *
 * `workdir` goes to `mur` as given, and `mur` resolves it against this process's current
 * directory, which it inherits along with the environment and so `HOME`.
 *
 * Rejects with {@link MurBinaryNotFoundError} when `binary` cannot be run, and
 * {@link MurListingError} carrying mur's stderr when it refuses or prints something that
 * is not the listing. Whether this mur serves `mur trace list --json` was settled before
 * it ran: the session catalog calls `resolveMur` first, which checks it against
 * `mur version --json`'s `commands` map.
 */
export async function listMurSessions(binary: string, workdir: string): Promise<ListedSession[]> {
  const output = await runMur(binary, "mur trace list --json", listingArgs(workdir));
  return parseListing(binary, output);
}
