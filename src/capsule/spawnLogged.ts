import { spawn, type ChildProcess } from "node:child_process";
import { closeSync } from "node:fs";
import { createCapsuleLogFiles } from "./logFollow.js";
import { followCapsuleStderr, type CapsuleStderr } from "./stderr.js";

/** A `mur run` child and where its output goes. */
export interface LoggedChild {
  child: ChildProcess;
  stderr: CapsuleStderr;
  stdoutPath: string;
  stderrPath: string;
}

/**
 * Spawns `binary` with stdout and stderr going to log files, and follows its stderr.
 *
 * Files, not pipes: a pipe's only reader is this process, and a capsule outliving it dies on
 * its next write. logFollow.ts has the full reasoning.
 *
 * The child inherits this process's cwd, which mur resolves a relative manifest, roster or
 * `--workdir` against. Setting it to a launch's workdir would resolve `--workdir` against
 * itself, and fail with a misleading `spawn <mur> ENOENT` when that directory does not exist.
 *
 * `detached` gives the child its own process group, so a Ctrl-C or a kill aimed at this
 * process's group does not take the capsule with it.
 */
export function spawnLogged(binary: string, args: string[], detached: boolean): LoggedChild {
  // Opened before the spawn so the child has somewhere to write from its first line.
  const logs = createCapsuleLogFiles();
  const child = spawn(binary, args, { detached, stdio: ["ignore", logs.stdoutFd, logs.stderrFd] });

  // This process's copies of the descriptors, closed exactly once: when the child holds its
  // own, or when the spawn has failed and it never will.
  let closed = false;
  const closeFds = (): void => {
    if (closed) return;
    closed = true;
    closeSync(logs.stdoutFd);
    closeSync(logs.stderrFd);
  };
  child.once("spawn", closeFds);
  child.once("error", closeFds);

  // Registered before any caller's `close` listener, and that order is load-bearing: Node runs
  // listeners in registration order, so `stderr.buffered` holds the last of what a failing
  // child wrote before the caller formats the failure from it.
  const stderr = followCapsuleStderr(child, logs.stderrPath);
  return { child, stderr, stdoutPath: logs.stdoutPath, stderrPath: logs.stderrPath };
}

/** The JSON value a stdout line holds, or undefined for a blank line or one that is not JSON. */
export function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line.trim());
  } catch {
    return undefined;
  }
}
