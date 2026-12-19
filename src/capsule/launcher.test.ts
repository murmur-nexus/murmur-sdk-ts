import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
  formatLaunchFailure,
  buildRunArgs,
  MurResumeError,
  MurCapabilityError,
  spawnCapsule,
  type LaunchOptions,
} from "./launcher.js";
import { checkFlagCapability, resetFlagCapabilityCache } from "./capabilities.js";
import { MurCommandNotServedError, checkMurCommands, resetMurCommandsCache } from "./murBinary.js";
import { NO_COMMANDS_MAP_MUR, murStub, servedWithout, versionReportJson } from "./murStub.testsupport.js";
import { launch } from "../index.js";

beforeEach(resetMurCommandsCache);

/** The `if` branch of a fake `mur` that answers `version --json` with a report serving every command. */
const VERSION_JSON_CASE =
  `if [ "$1" = "version" ] && [ "$2" = "--json" ]; then\n` +
  `  echo "${Buffer.from(versionReportJson(), "utf8").toString("base64")}" | base64 -d\n`;

function fakeMurBinary(runHelp?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mur-fake-"));
  const path = join(dir, "mur");
  if (runHelp === undefined) {
    writeFileSync(path, `#!/bin/sh\n` + VERSION_JSON_CASE + `else\n` + `  echo "not help"\n` + `fi\n`);
  } else {
    const helpB64 = Buffer.from(runHelp, "utf8").toString("base64");
    writeFileSync(
      path,
      `#!/bin/sh\n` +
        VERSION_JSON_CASE +
        `elif [ "$1" = "run" ] && [ "$2" = "--help" ]; then\n` +
        `  echo "${helpB64}" | base64 -d\n` +
        `else\n` +
        `  echo "unknown args" >&2\n` +
        `  exit 1\n` +
        `fi\n`,
    );
  }
  chmodSync(path, 0o755);
  return path;
}

/**
 * Like {@link fakeMurBinary}, but its `run` case (other than `run --help`, when
 * `runHelp` is given) writes a distinctive line to stderr and exits non-zero
 * instead of succeeding — simulating a real `mur` process that fails fast, before
 * `readline` has necessarily delivered the write to this process's `'line'` event.
 */
function fakeMurBinaryWithFailingRun(stderrLine: string, runHelp?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mur-fake-"));
  const path = join(dir, "mur");
  const helpCase =
    runHelp !== undefined
      ? `elif [ "$1" = "run" ] && [ "$2" = "--help" ]; then\n` +
        `  echo "${Buffer.from(runHelp, "utf8").toString("base64")}" | base64 -d\n`
      : "";
  writeFileSync(
    path,
    `#!/bin/sh\n` +
      VERSION_JSON_CASE +
      helpCase +
      `elif [ "$1" = "run" ]; then\n` +
      `  echo "${stderrLine}" >&2\n` +
      `  exit 1\n` +
      `else\n` +
      `  echo "unknown args" >&2\n` +
      `  exit 1\n` +
      `fi\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

const RESUME_AND_CONTEXT_HELP =
  "Usage: mur run [OPTIONS] --manifest <MANIFEST>\n\n" +
  "Options:\n" +
  "      --context <ID>\n          Context id for this run's task.\n" +
  "      --resume [<SESSION>]\n          Continue a previous session.\n";

const NEITHER_HELP =
  "Usage: mur run [OPTIONS] --manifest <MANIFEST>\n\nOptions:\n      --manifest <MANIFEST>\n";

test("formatLaunchFailure includes the exit summary and captured stderr lines", () => {
  const message = formatLaunchFailure(1, null, [
    "fatal: missing manifest key `inference.model`",
  ]);

  assert.match(message, /code 1/);
  assert.match(message, /signal null/);
  assert.ok(message.includes("fatal: missing manifest key `inference.model`"));
});

test("buildRunArgs omits --resume when options.resume is not set", () => {
  const args = buildRunArgs("./manifest.yaml", {});
  assert.deepEqual(args, ["run", "--json", "--manifest=./manifest.yaml"]);
  assert.ok(!args.some((a) => a.startsWith("--resume")));
});

test("buildRunArgs appends --resume=<value> when options.resume is set", () => {
  const args = buildRunArgs("./manifest.yaml", { resume: "ses_abc123" });
  assert.equal(args.find((a) => a.startsWith("--resume=")), "--resume=ses_abc123");
});

test("buildRunArgs passes a records-directory path to --resume verbatim", () => {
  const resume = "/home/x/listed/ses_0abc";
  const args = buildRunArgs("./manifest.yaml", { resume });
  assert.equal(args.find((a) => a.startsWith("--resume=")), `--resume=${resume}`);
});

test("buildRunArgs never passes murBinary to mur run", () => {
  assert.deepEqual(buildRunArgs("m.yaml", { murBinary: "/x/mur", workdir: "w" }), [
    "run",
    "--json",
    "--manifest=m.yaml",
    "--workdir=w",
  ]);
});

test("buildRunArgs passes an @N ordinal to --resume verbatim", () => {
  const args = buildRunArgs("./manifest.yaml", { resume: "@2" });
  assert.equal(args.find((a) => a.startsWith("--resume=")), "--resume=@2");
});

test("buildRunArgs appends --context=<value> when options.context is set", () => {
  const args = buildRunArgs("./manifest.yaml", { context: "ctx1" });
  assert.equal(args.find((a) => a.startsWith("--context=")), "--context=ctx1");
  assert.ok(!args.some((a) => a.startsWith("--resume")));
});

test("buildRunArgs throws when both context and resume are set", () => {
  assert.throws(
    () => buildRunArgs("./manifest.yaml", { context: "ctx1", resume: "ses_abc123" }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /context/);
      assert.match(err.message, /resume/);
      return true;
    },
  );
});

test("buildRunArgs combines resume with workdir", () => {
  const args = buildRunArgs("./manifest.yaml", { workdir: "/tmp/x", resume: "ses_abc123" });
  assert.deepEqual(args, [
    "run",
    "--json",
    "--manifest=./manifest.yaml",
    "--workdir=/tmp/x",
    "--resume=ses_abc123",
  ]);
});

test("buildRunArgs never emits --registry, even for an untyped caller that still passes one", () => {
  const options = { workdir: "/tmp/x", registry: "https://example.test" } as unknown as LaunchOptions;
  const args = buildRunArgs("./manifest.yaml", options);
  assert.deepEqual(args, ["run", "--json", "--manifest=./manifest.yaml", "--workdir=/tmp/x"]);
  assert.ok(!args.some((a) => a.startsWith("--registry")));
  assert.ok(!args.includes("https://example.test"));
});

test("buildRunArgs passes a workdir that starts with a dash as one --workdir= argument", () => {
  assert.deepEqual(buildRunArgs("m.yaml", { workdir: "-rel" }), ["run", "--json", "--manifest=m.yaml", "--workdir=-rel"]);
});

test("buildRunArgs passes a context that starts with a dash as one --context= argument", () => {
  assert.deepEqual(buildRunArgs("m.yaml", { context: "- fix the bug\n- add a test" }), [
    "run",
    "--json",
    "--manifest=m.yaml",
    "--context=- fix the bug\n- add a test",
  ]);
});

test("buildRunArgs passes a manifest path that starts with a dash as one --manifest= argument", () => {
  assert.deepEqual(buildRunArgs("-m.yaml", {}), ["run", "--json", "--manifest=-m.yaml"]);
});

test("buildRunArgs appends --deadline=<seconds> when options.deadline is set", () => {
  assert.deepEqual(buildRunArgs("/m/murmur.yaml", { deadline: 600 }), [
    "run",
    "--json",
    "--manifest=/m/murmur.yaml",
    "--deadline=600",
  ]);
});

test("buildRunArgs passes a deadline of 0 to mur, which judges it", () => {
  assert.equal(buildRunArgs("/m/murmur.yaml", { deadline: 0 }).at(-1), "--deadline=0");
});

test("buildRunArgs omits --deadline when options.deadline is not set", () => {
  const args = buildRunArgs("/m/murmur.yaml", { workdir: "/w", resume: "@1" });
  assert.equal(args.some((a) => a.startsWith("--deadline")), false);
});

test("buildRunArgs places --deadline after --workdir and --resume", () => {
  assert.deepEqual(buildRunArgs("/m/murmur.yaml", { workdir: "/w", resume: "@1", deadline: 30 }), [
    "run",
    "--json",
    "--manifest=/m/murmur.yaml",
    "--workdir=/w",
    "--resume=@1",
    "--deadline=30",
  ]);
});

test("LaunchOptions has no registry field", () => {
  const options: LaunchOptions = {
    workdir: "/tmp/x",
    // @ts-expect-error -- mur run has no --registry flag; the option was removed
    registry: "https://example.test",
  };
  assert.equal(options.workdir, "/tmp/x");
});

test("MurResumeError carries the session id and includes it in the message", () => {
  const err = new MurResumeError("ses_abc123", ["some stderr line"]);
  assert.equal(err.sessionId, "ses_abc123");
  assert.equal(err.name, "MurResumeError");
  assert.ok(err.message.includes("ses_abc123"));
  assert.ok(err.message.includes("some stderr line"));
});

test("MurResumeError with no captured stderr still names the session id", () => {
  const err = new MurResumeError("ses_abc123", []);
  assert.ok(err.message.includes("ses_abc123"));
});

// The following tests exercise checkFlagCapability exactly as spawnCapsule invokes it
// (immediately after resolveMur, before buildRunArgs/spawn), since driving
// spawnCapsule end-to-end would require a fake binary that also emits the JSON
// readiness line on stdout — checkFlagCapability is the unit spawnCapsule delegates to
// for this decision, so testing it directly with the same call shape is equivalent.

test("resume launch path: checkFlagCapability rejects a binary whose run --help lacks --resume, even though its map serves run --json", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(NEITHER_HELP);
  assert.doesNotThrow(() => checkMurCommands(["mur run --json"], bin));
  try {
    checkFlagCapability("resume", bin, "$PATH");
    assert.fail("expected checkFlagCapability to throw");
  } catch (err) {
    assert.ok(err instanceof MurCapabilityError);
    assert.equal(err.capability, "resume");
  }
});

test("context launch path: checkFlagCapability rejects a binary whose run --help lacks --context, even though its map serves run --json", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(NEITHER_HELP);
  assert.doesNotThrow(() => checkMurCommands(["mur run --json"], bin));
  try {
    checkFlagCapability("context", bin, "$PATH");
    assert.fail("expected checkFlagCapability to throw");
  } catch (err) {
    assert.ok(err instanceof MurCapabilityError);
    assert.equal(err.capability, "context");
  }
});

test("resume and context launch paths: checkFlagCapability permits a binary serving run --json whose run --help genuinely lists both flags", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(RESUME_AND_CONTEXT_HELP);
  assert.doesNotThrow(() => checkMurCommands(["mur run --json"], bin));
  assert.doesNotThrow(() => checkFlagCapability("resume", bin, "$PATH"));
});

/**
 * A fake `mur` whose `run` announces readiness and then keeps writing to both streams,
 * the way a capsule serving a session does. `marker` is written to stderr a second after
 * the readiness line, which is long after this process has stopped holding any pipe open.
 */
function fakeMurBinaryThatServes(sessionId: string, marker: string, callsLog?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mur-fake-"));
  const path = join(dir, "mur");
  const ready = JSON.stringify({
    url: "localhost:39999",
    pid: 4242,
    session_id: sessionId,
    name: "fake-capsule",
    version: "1.0.0",
    workdir: "/tmp",
  });
  writeFileSync(
    path,
    `#!/bin/sh\n` +
      (callsLog === undefined ? "" : `echo "$*" >> '${callsLog}'\n`) +
      VERSION_JSON_CASE +
      `elif [ "$1" = "run" ]; then\n` +
      `  echo 'startup warning' >&2\n` +
      `  echo '${ready}'\n` +
      `  sleep 1\n` +
      `  echo "${marker}" >&2\n` +
      `  sleep 30\n` +
      `else\n` +
      `  echo "unknown args" >&2\n` +
      `  exit 1\n` +
      `fi\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

/**
 * A fake `mur` that, like the real one, refuses `--registry` on `run` with clap's
 * unknown-argument error and exit code 2, and otherwise writes a readiness line and
 * stays up.
 */
function fakeMurBinaryThatRefusesRegistry(sessionId: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mur-fake-"));
  const path = join(dir, "mur");
  const ready = JSON.stringify({
    url: "localhost:39999",
    pid: 4242,
    session_id: sessionId,
    name: "fake-capsule",
    version: "1.0.0",
    workdir: "/tmp",
  });
  writeFileSync(
    path,
    `#!/bin/sh\n` +
      VERSION_JSON_CASE +
      `elif [ "$1" = "run" ]; then\n` +
      `  for arg in "$@"; do\n` +
      `    case "$arg" in\n` +
      `      --registry|--registry=*)\n` +
      `        echo "error: unexpected argument '--registry' found" >&2\n` +
      `        exit 2\n` +
      `        ;;\n` +
      `    esac\n` +
      `  done\n` +
      `  echo '${ready}'\n` +
      `  sleep 30\n` +
      `else\n` +
      `  echo "unknown args" >&2\n` +
      `  exit 1\n` +
      `fi\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

/** Runs `fn` with a fake `mur` first on $PATH, restoring it afterwards. */
async function withMurOnPath<T>(bin: string, fn: () => Promise<T>): Promise<T> {
  const originalPath = process.env.PATH;
  process.env.PATH = `${dirname(bin)}:${originalPath ?? ""}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = originalPath;
  }
}

// The capsule is allowed to outlive whoever launched it, so its stdout and stderr must
// not be pipes back to this process: a pipe loses its only reader when this process
// exits, and `mur` — Rust, panic = "abort" — aborts on the next write that fails.
test("spawnCapsule gives the capsule files for stdout and stderr, never pipes", async () => {
  const bin = fakeMurBinaryThatServes("ses_files", "after-readiness");
  await withMurOnPath(bin, async () => {
    const result = await spawnCapsule("/nonexistent/manifest.yaml", {});
    try {
      assert.equal(result.process.stdout, null, "stdout must not be a pipe");
      assert.equal(result.process.stderr, null, "stderr must not be a pipe");
      assert.ok(result.stdoutPath.length > 0);
      assert.ok(result.stderrPath.length > 0);
      // The readiness line came out of the file, so the file is really where it went.
      assert.equal(result.sessionId, "ses_files");
      assert.match(readFileSync(result.stdoutPath, "utf8"), /ses_files/);
    } finally {
      result.process.kill("SIGKILL");
    }
  });
});

test("spawnCapsule keeps following the capsule's stderr after the readiness line", async () => {
  const bin = fakeMurBinaryThatServes("ses_follow", "much-later-line");
  await withMurOnPath(bin, async () => {
    const result = await spawnCapsule("/nonexistent/manifest.yaml", {});
    try {
      assert.deepEqual(result.stderr.buffered, ["startup warning"]);
      const deadline = Date.now() + 5000;
      while (!result.stderr.buffered.includes("much-later-line") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.deepEqual(result.stderr.buffered, ["startup warning", "much-later-line"]);
    } finally {
      result.process.kill("SIGKILL");
    }
  });
});

test("spawnCapsule reaches readiness against a mur that refuses --registry, even when an untyped caller passes registry", async () => {
  const bin = fakeMurBinaryThatRefusesRegistry("ses_noregistry");
  await withMurOnPath(bin, async () => {
    const result = await spawnCapsule(
      "/nonexistent/manifest.yaml",
      { registry: "https://example.test" } as unknown as LaunchOptions,
    );
    try {
      assert.equal(result.sessionId, "ses_noregistry");
      assert.match(result.url, /^http:\/\//);
    } finally {
      result.process.kill("SIGKILL");
    }
  });
});

test("spawnCapsule rejects with captured stderr when mur exits immediately after writing to it", async () => {
  const stderrLine = "boom: something failed";
  const bin = fakeMurBinaryWithFailingRun(stderrLine);
  const originalPath = process.env.PATH;
  process.env.PATH = `${dirname(bin)}:${originalPath ?? ""}`;
  try {
    await assert.rejects(
      () => spawnCapsule("/nonexistent/manifest.yaml", {}),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes(stderrLine));
        return true;
      },
    );
  } finally {
    process.env.PATH = originalPath;
  }
});

test("spawnCapsule rejects with a MurResumeError carrying captured stderr when mur exits immediately after writing to it in resume mode", async () => {
  resetFlagCapabilityCache();
  const stderrLine = "boom: resume failed";
  const bin = fakeMurBinaryWithFailingRun(stderrLine, RESUME_AND_CONTEXT_HELP);
  const originalPath = process.env.PATH;
  process.env.PATH = `${dirname(bin)}:${originalPath ?? ""}`;
  try {
    await assert.rejects(
      () => spawnCapsule("/nonexistent/manifest.yaml", { resume: "ses_test" }),
      (err: unknown) => {
        assert.ok(err instanceof MurResumeError);
        assert.ok(err.message.includes(stderrLine));
        return true;
      },
    );
  } finally {
    process.env.PATH = originalPath;
  }
});

/** A `mur` that answers everything by failing, standing in for the wrong `mur` on $PATH. */
function failingMurOnPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "mur-fake-"));
  const path = join(dir, "mur");
  writeFileSync(path, `#!/bin/sh\necho "wrong mur" >&2\nexit 1\n`);
  chmodSync(path, 0o755);
  return path;
}

test("spawnCapsule runs the murBinary it is passed, not the mur on PATH", async () => {
  const passed = fakeMurBinaryThatServes("ses_passed", "after-readiness");
  await withMurOnPath(failingMurOnPath(), async () => {
    const result = await spawnCapsule("/nonexistent/manifest.yaml", { murBinary: passed });
    try {
      assert.equal(result.sessionId, "ses_passed");
    } finally {
      result.process.kill("SIGKILL");
    }
  });
});

test("spawnCapsule's result carries no pathWarning", async () => {
  const bin = fakeMurBinaryThatServes("ses_nowarning", "after-readiness");
  await withMurOnPath(bin, async () => {
    const result = await spawnCapsule("/nonexistent/manifest.yaml", {});
    try {
      assert.equal("pathWarning" in result, false);
    } finally {
      result.process.kill("SIGKILL");
    }
  });
});

test("spawnCapsule refuses a mur with no commands map before running mur run or mur run --help", async () => {
  const s = murStub(NO_COMMANDS_MAP_MUR);
  try {
    await assert.rejects(
      () => spawnCapsule("/nonexistent/manifest.yaml", { murBinary: s.bin, resume: "ses_x" }),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.command, "mur run --json");
        assert.equal(err.reason, "no-commands-map");
        return true;
      },
    );
    assert.deepEqual(s.calls(), [["version", "--json"]]);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("spawnCapsule refuses a mur whose map lacks run --json before running mur run --help", async () => {
  resetFlagCapabilityCache();
  const s = murStub({ servedCommands: servedWithout("mur run --json") });
  try {
    await assert.rejects(
      () => spawnCapsule("/nonexistent/manifest.yaml", { murBinary: s.bin, context: "ctx_x" }),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.command, "mur run --json");
        assert.equal(err.reason, "not-in-map");
        return true;
      },
    );
    assert.deepEqual(s.calls(), [["version", "--json"]]);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("spawnCapsule reads version --json once per binary across launches", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "mur-calls-")), "calls.log");
  const bin = fakeMurBinaryThatServes("ses_once", "after-readiness", log);
  const first = await spawnCapsule("/nonexistent/manifest.yaml", { murBinary: bin });
  first.process.kill("SIGKILL");
  const second = await spawnCapsule("/nonexistent/manifest.yaml", { murBinary: bin });
  second.process.kill("SIGKILL");
  try {
    const calls = readFileSync(log, "utf8").split("\n").filter((line) => line !== "");
    assert.equal(calls.filter((line) => line === "version --json").length, 1);
    assert.equal(calls.filter((line) => line === "--version").length, 0);
    assert.equal(calls.filter((line) => line.startsWith("run ")).length, 2);
  } finally {
    rmSync(dirname(log), { recursive: true, force: true });
  }
});

const DEADLINE_LINE =
  "error[E-RUN-053]: the session reached its --deadline of 1 seconds; the runtime cancelled the running task and ended the session";

/**
 * A fake `mur` whose `run` stands for a session that reaches its `--deadline`: with
 * `announce`, it writes the readiness line first and the deadline comes a moment later;
 * without, the deadline falls before readiness. Either way it ends as mur does, with
 * `error[E-RUN-053]` on stderr and exit 1.
 */
function fakeMurBinaryThatReachesDeadline(sessionId: string, announce: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "mur-fake-"));
  const path = join(dir, "mur");
  const ready = JSON.stringify({
    url: "localhost:39999",
    pid: 4242,
    session_id: sessionId,
    name: "fake-capsule",
    version: "1.0.0",
    workdir: "/tmp",
  });
  writeFileSync(
    path,
    `#!/bin/sh\n` +
      VERSION_JSON_CASE +
      `elif [ "$1" = "run" ]; then\n` +
      (announce ? `  echo '${ready}'\n  sleep 0.3\n` : "") +
      `  echo "${DEADLINE_LINE}" >&2\n` +
      `  exit 1\n` +
      `else\n` +
      `  echo "unknown args" >&2\n` +
      `  exit 1\n` +
      `fi\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

/**
 * A fake `mur` whose `run` has no `--deadline`: like the real one, it answers the flag with
 * clap's unknown-argument error and exit 2. Every invocation is appended to `callsLog`.
 */
function fakeMurBinaryWithoutDeadline(sessionId: string, callsLog: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mur-fake-"));
  const path = join(dir, "mur");
  const ready = JSON.stringify({
    url: "localhost:39999",
    pid: 4242,
    session_id: sessionId,
    name: "fake-capsule",
    version: "1.0.0",
    workdir: "/tmp",
  });
  writeFileSync(
    path,
    `#!/bin/sh\n` +
      `echo "$*" >> '${callsLog}'\n` +
      VERSION_JSON_CASE +
      `elif [ "$1" = "run" ]; then\n` +
      `  for arg in "$@"; do\n` +
      `    case "$arg" in\n` +
      `      --deadline|--deadline=*)\n` +
      `        echo "error: unexpected argument '--deadline' found" >&2\n` +
      `        exit 2\n` +
      `        ;;\n` +
      `    esac\n` +
      `  done\n` +
      `  echo '${ready}'\n` +
      `  sleep 30\n` +
      `else\n` +
      `  echo "unknown args" >&2\n` +
      `  exit 1\n` +
      `fi\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

test("spawnCapsule passes deadline to mur run as --deadline=<seconds>", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "mur-calls-")), "calls.log");
  const bin = fakeMurBinaryThatServes("ses_deadline", "marker", log);
  const result = await spawnCapsule("/nonexistent/manifest.yaml", { murBinary: bin, deadline: 600 });
  try {
    const runs = readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("run "));
    assert.equal(runs.length, 1);
    assert.ok(runs[0].includes("--deadline=600"), runs[0]);
  } finally {
    result.process.kill("SIGKILL");
    rmSync(dirname(log), { recursive: true, force: true });
  }
});

test("a capsule that reaches its deadline exits 1 and keeps E-RUN-053 in its captured stderr", async () => {
  const bin = fakeMurBinaryThatReachesDeadline("ses_deadline_reached", true);
  const handle = await launch("/nonexistent/manifest.yaml", { murBinary: bin, deadline: 1 });
  const stderr = handle.stderr;
  assert.ok(stderr !== undefined);
  // The capture ends on the child's `close`, having read the last of what it wrote.
  for await (const _line of stderr) {
    // drain
  }
  assert.equal(handle.exitCode, 1);
  assert.equal(await handle.isAlive(), false);
  assert.equal(
    stderr.buffered.some((l) => l.includes("E-RUN-053")),
    true,
    stderr.buffered.join("\n"),
  );
});

test("spawnCapsule rejects with E-RUN-053 when the deadline falls before the readiness line", async () => {
  const bin = fakeMurBinaryThatReachesDeadline("ses_deadline_early", false);
  await assert.rejects(
    () => spawnCapsule("/nonexistent/manifest.yaml", { murBinary: bin, deadline: 1 }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes("E-RUN-053"), err.message);
      return true;
    },
  );
});

test("spawnCapsule surfaces the usage error of a mur whose run has no --deadline", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "mur-calls-")), "calls.log");
  const bin = fakeMurBinaryWithoutDeadline("ses_nodeadline", log);
  try {
    await assert.rejects(
      () => spawnCapsule("/nonexistent/manifest.yaml", { murBinary: bin, deadline: 1 }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!(err instanceof MurCapabilityError));
        assert.ok(err.message.includes("unexpected argument '--deadline' found"), err.message);
        return true;
      },
    );
    const calls = readFileSync(log, "utf8").split("\n").filter((line) => line !== "");
    assert.equal(calls.some((line) => line.startsWith("run --help")), false, calls.join("\n"));
  } finally {
    rmSync(dirname(log), { recursive: true, force: true });
  }
});
