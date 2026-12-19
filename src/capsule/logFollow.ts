import { closeSync, mkdtempSync, openSync, readSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Why a capsule's output goes to files rather than to pipes.
//
// A pipe has exactly one reader: the process that spawned the capsule. When that process
// exits — which is the whole point of `LaunchOptions.detached`, and what
// `CapsuleHandle.detach()` prepares for — the read end closes and every later write the
// capsule makes returns EPIPE. A Rust binary ignores SIGPIPE, so the failed write reaches
// `println!`/`eprintln!`, which panic; `mur` is built with `panic = "abort"`, so the
// capsule dies on SIGABRT the next time it has anything to say. Nothing about that is
// visible from here: the panic message goes to the same broken pipe.
//
// A regular file has no reader to lose. The descriptor stays valid for as long as the
// capsule holds it, whoever launched it and whenever they leave, and the output survives
// for a later window to read.

const POLL_INTERVAL_MS = 50;

/** The files one launch's stdout and stderr are written to, and the descriptors to hand `spawn`. */
interface CapsuleLogFiles {
  readonly dir: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  /** Owned by the caller: passed to `spawn`, then closed once the child has duplicated them. */
  readonly stdoutFd: number;
  readonly stderrFd: number;
}

/**
 * A private directory holding this launch's `stdout.log` and `stderr.log`, both open for
 * append.
 *
 * In the system temp directory because the session directory these would otherwise belong
 * to is named after a session id that does not exist until the capsule announces it — by
 * which time it has already written the line announcing it.
 */
export function createCapsuleLogFiles(): CapsuleLogFiles {
  const dir = mkdtempSync(join(tmpdir(), "murmur-capsule-"));
  const stdoutPath = join(dir, "stdout.log");
  const stderrPath = join(dir, "stderr.log");
  return {
    dir,
    stdoutPath,
    stderrPath,
    stdoutFd: openSync(stdoutPath, "a"),
    stderrFd: openSync(stderrPath, "a"),
  };
}

/** Stops following a file. Calling it more than once does nothing. */
type StopFollowing = () => void;

/**
 * Calls `onLine` for each complete line appended to `path`, starting from the beginning.
 *
 * Polls rather than watching: `fs.watch` reports differently on every platform and misses
 * writes on some network filesystems, while a `stat` every {@link POLL_INTERVAL_MS} costs
 * one syscall and behaves the same everywhere. The timer is unreffed, so following a file
 * never by itself keeps this process alive.
 *
 * A trailing fragment with no newline is held until the rest of the line arrives, so a
 * consumer never sees half a line. {@link StopFollowing} reads whatever has been appended
 * since the last poll before it returns, so a caller that stops on the child's exit still
 * gets the last thing the child wrote.
 */
export function followFile(path: string, onLine: (line: string) => void): StopFollowing {
  let offset = 0;
  let partial = "";
  let stopped = false;

  const drain = (): void => {
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      // The file is gone or unreadable; nothing to read now and nothing worth throwing
      // from a timer. A later poll picks it up if it comes back.
      return;
    }
    if (size <= offset) return;

    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return;
    }
    try {
      const buffer = Buffer.allocUnsafe(size - offset);
      const read = readSync(fd, buffer, 0, buffer.length, offset);
      offset += read;
      partial += buffer.subarray(0, read).toString("utf8");
    } catch {
      return;
    } finally {
      closeSync(fd);
    }

    const lines = partial.split("\n");
    // The last element is what follows the final newline: empty when the chunk ended on
    // one, otherwise the start of a line still being written.
    partial = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  };

  const timer = setInterval(drain, POLL_INTERVAL_MS);
  timer.unref?.();

  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    drain();
    // A final line the capsule left without a trailing newline is still a line it wrote.
    if (partial !== "") {
      const last = partial;
      partial = "";
      onLine(last);
    }
  };
}
