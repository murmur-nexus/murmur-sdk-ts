import type { ChildProcess } from "node:child_process";
import { followFile } from "./logFollow.js";

const DEFAULT_STDERR_BUFFER_LINES = 500;

/**
 * Captures a child process's stderr as a bounded, replayable line stream.
 *
 * Every consumer that iterates this object sees the full backlog captured so
 * far (oldest first, up to the retention bound), followed by any lines
 * pushed afterward, ending once the underlying process has exited.
 */
export class CapsuleStderr implements AsyncIterable<string> {
  private readonly limit: number;
  private readonly lines: string[] = [];
  private ended = false;
  private readonly waiters: Array<() => void> = [];

  constructor(bufferLimit: number = DEFAULT_STDERR_BUFFER_LINES) {
    this.limit = bufferLimit;
  }

  get buffered(): readonly string[] {
    return this.lines.slice();
  }

  /** @internal */
  push(line: string): void {
    this.lines.push(line);
    if (this.lines.length > this.limit) {
      this.lines.splice(0, this.lines.length - this.limit);
    }
    this.wake();
  }

  /** @internal */
  end(): void {
    this.ended = true;
    this.wake();
  }

  private wake(): void {
    const pending = this.waiters.splice(0);
    for (const resolve of pending) resolve();
  }

  private waitForActivity(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    let index = 0;
    return {
      next: async (): Promise<IteratorResult<string>> => {
        for (;;) {
          if (index < this.lines.length) {
            return { done: false, value: this.lines[index++] };
          }
          if (this.ended) {
            return { done: true, value: undefined };
          }
          await this.waitForActivity();
        }
      },
    };
  }
}

/**
 * Wires the file a capsule writes its stderr to into a {@link CapsuleStderr}, reading it
 * line-by-line and ending capture once the process exits or errors.
 *
 * The file, rather than a pipe from the child: a capsule is allowed to outlive whoever
 * launched it, and a pipe stops having a reader the moment that process leaves — see
 * logFollow.ts. Following stops when the capsule exits, having first read whatever it
 * wrote on the way out; the file itself is left in place for a later reader.
 */
export function followCapsuleStderr(
  child: ChildProcess,
  path: string,
  bufferLimit: number = DEFAULT_STDERR_BUFFER_LINES,
): CapsuleStderr {
  const stderr = new CapsuleStderr(bufferLimit);
  const stop = followFile(path, (line) => stderr.push(line));

  const finish = (): void => {
    stop();
    stderr.end();
  };
  child.on("close", finish);
  child.on("error", finish);

  return stderr;
}
