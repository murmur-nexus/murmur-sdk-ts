import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  FormationLaunchError,
  buildRosterRunArgs,
  firstErrorCode,
  launchFormation,
  stopFormation,
  type FormationLaunchOptions,
  type LaunchedFormation,
} from "./formation.js";
import { MurBinaryNotFoundError, MurCommandNotServedError, resetMurCommandsCache } from "./murBinary.js";
import { MurCapabilityError, resetFlagCapabilityCache } from "./capabilities.js";
import {
  RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT,
  RUN_HELP_ROSTER_TAKES_WORKDIR_AND_CONTEXT,
  fullCommandsMap,
  servedWithout,
  versionReportJson,
} from "./murStub.testsupport.js";

beforeEach(() => {
  resetMurCommandsCache();
  resetFlagCapabilityCache();
});

const UNRECOGNIZED = "error: unrecognized subcommand\n\nUsage: mur <COMMAND>\n";

interface RosterMurOptions {
  /** Passed to versionReportJson; default fullCommandsMap(). */
  servedCommands?: Record<string, unknown> | null;
  /** Written to stdout, one per line, by `run --roster…`. */
  stdoutLines?: string[];
  /** Written to stderr before stdout. */
  stderrLines?: string[];
  /** Pause between stdout lines (default 0). */
  gapMs?: number;
  /** Written to stderr gapMs after the last stdout line. */
  lateStderrLines?: string[];
  /** Exit with this status after writing; omitted = stay up until signalled. */
  exit?: number;
  /** Printed with exit 0 by `run --help`; omitted, `run --help` falls through to the unrecognized-subcommand answer, exit 2. */
  runHelp?: string;
  /** Answer to `stop <id>`; default exit 0, a one-line report. */
  stop?: { exit: number; stdout?: string; stderr?: string };
}

interface RosterMur {
  bin: string;
  dir: string;
  /** Every argv the stub was run with, oldest first. */
  calls(): string[][];
  /** The pid of the last `run --roster` the stub served. */
  lastRunPid(): number;
  /** Whether that run received SIGTERM. The stub re-raises it, so it still dies of the signal. */
  gotSigterm(): boolean;
}

/**
 * A stand-in `mur run --roster` launcher, modelled on murStub: a `#!/bin/sh` that execs
 * node on a generated script. Besides calls.jsonl, each `run` records its pid, and a
 * SIGTERM it receives, beside it: a FormationLaunchError carries no process handle, so a
 * test observes the launcher it stopped through them.
 */
function rosterMur(opts: RosterMurOptions = {}): RosterMur {
  const dir = mkdtempSync(path.join(tmpdir(), "sdk-roster-mur-"));
  const bin = path.join(dir, "mur");
  const script = path.join(dir, "stub.mjs");
  const callsFile = path.join(dir, "calls.jsonl");
  const pidsFile = path.join(dir, "pids");
  const sigtermFile = path.join(dir, "sigterm");
  const versionReport = versionReportJson({ servedCommands: opts.servedCommands });
  const stop = opts.stop ?? { exit: 0, stdout: "Stopped formation (2 members).\n" };

  writeFileSync(
    script,
    `import fs from "node:fs";
const opts = ${JSON.stringify(opts)};
const stop = ${JSON.stringify(stop)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (args[0] === "version" && args[1] === "--json") {
  process.stdout.write(${JSON.stringify(versionReport)});
} else if (args[0] === "run" && args[1] === "--help" && opts.runHelp !== undefined) {
  process.stdout.write(opts.runHelp);
} else if (args[0] === "run" && args.some((a) => a.startsWith("--roster"))) {
  fs.appendFileSync(${JSON.stringify(pidsFile)}, process.pid + "\\n");
  process.on("SIGTERM", () => {
    fs.writeFileSync(${JSON.stringify(sigtermFile)}, String(process.pid));
    process.removeAllListeners("SIGTERM");
    process.kill(process.pid, "SIGTERM");
  });
  const gap = opts.gapMs ?? 0;
  for (const line of opts.stderrLines ?? []) fs.writeSync(2, line + "\\n");
  const out = opts.stdoutLines ?? [];
  for (let i = 0; i < out.length; i++) {
    if (i > 0 && gap > 0) await sleep(gap);
    fs.writeSync(1, out[i] + "\\n");
  }
  if (opts.lateStderrLines !== undefined) {
    await sleep(gap);
    for (const line of opts.lateStderrLines) fs.writeSync(2, line + "\\n");
  }
  if (opts.exit !== undefined) process.exit(opts.exit);
  setInterval(() => {}, 1000);
} else if (args[0] === "stop") {
  if (stop.stdout !== undefined) process.stdout.write(stop.stdout);
  if (stop.stderr !== undefined) process.stderr.write(stop.stderr);
  process.exitCode = stop.exit;
} else {
  process.stderr.write(${JSON.stringify(UNRECOGNIZED)});
  process.exitCode = 2;
}
`,
  );
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(bin, 0o755);

  const readLines = (file: string): string[] => {
    try {
      return readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "");
    } catch {
      return [];
    }
  };
  return {
    bin,
    dir,
    calls: () => readLines(callsFile).map((line) => JSON.parse(line) as string[]),
    lastRunPid: () => Number(readLines(pidsFile).at(-1)),
    gotSigterm: () => readLines(sigtermFile).length > 0,
  };
}

const FORMATION_ID = "frm_01a106501a1d78328710ed56d19a10a6";

const PEER = {
  name: "worker",
  pid: 1979177,
  session_id: "ses_01a1065027fe7a5295b53597e7671a53",
  url: "http://localhost:36061",
  workdir: `/home/me/.murmur/formations/${FORMATION_ID}/worker`,
};

function formationLine(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({ deadline: null, entry: "lead", formation_id: FORMATION_ID, peers: [PEER], ...fields });
}

function entryReady(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    formation_id: FORMATION_ID,
    name: "demo-lead",
    pid: 48213,
    session_id: "ses_01a10650300000000000000000000001",
    records_dir: "/home/me/.murmur/records/demo/ses_01a10650300000000000000000000001",
    url: "localhost:41873",
    version: "0.1.0",
    workdir: "/home/me/demo",
    auth: "bearer",
    ...fields,
  });
}

const FORMATION_LINE = formationLine();
const ENTRY_READY = entryReady();

/** Removes a stub's scratch directory. */
function remove(stub: RosterMur): void {
  rmSync(stub.dir, { recursive: true, force: true });
}

/** Kills a launched launcher with SIGKILL, unless it has already exited, and waits for its `close`. */
async function killLauncher(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.kill("SIGKILL");
  await closed;
}

/** The launcher's `close`, or its exit status when it has already exited. */
function closeOf(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode as NodeJS.Signals | null });
  }
  return new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits, at most 5 s, for the stub's last `run` to be gone; fails the test if it is not. */
async function launcherGone(stub: RosterMur): Promise<void> {
  const pid = stub.lastRunPid();
  assert.ok(Number.isSafeInteger(pid) && pid > 0, "the stub recorded no launcher pid");
  const until = Date.now() + 5000;
  while (pidAlive(pid)) {
    if (Date.now() > until) {
      process.kill(pid, "SIGKILL");
      assert.fail(`the launcher (pid ${pid}) did not close within 5 s`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function launchRejection(rosterPath: string, options: FormationLaunchOptions): Promise<FormationLaunchError> {
  try {
    const f = await launchFormation(rosterPath, options);
    await killLauncher(f.process);
  } catch (err) {
    assert.ok(err instanceof FormationLaunchError, `expected FormationLaunchError, got ${String(err)}`);
    return err;
  }
  assert.fail("launchFormation resolved");
}

/** Launches against `stub`, then kills the launcher; the result with its process already gone. */
async function launchAndKill(stub: RosterMur, options: FormationLaunchOptions = {}): Promise<LaunchedFormation> {
  const f = await launchFormation("/nonexistent/demo", { ...options, murBinary: stub.bin });
  await killLauncher(f.process);
  return f;
}

// --- Argument building ------------------------------------------------------------------

test("buildRosterRunArgs passes the roster path as one --roster= argument followed by --json", () => {
  assert.deepEqual(buildRosterRunArgs("./demo", {}), ["run", "--roster=./demo", "--json"]);
});

test("buildRosterRunArgs appends --task=, --deadline= and --containment= in that order when given", () => {
  assert.deepEqual(buildRosterRunArgs("./demo", { containment: "scoped", deadline: 600, task: "do it" }), [
    "run",
    "--roster=./demo",
    "--json",
    "--task=do it",
    "--deadline=600",
    "--containment=scoped",
  ]);
});

test("buildRosterRunArgs passes a task that starts with a dash, or holds a newline, as one --task= argument", () => {
  assert.deepEqual(buildRosterRunArgs("./demo", { task: "--help" }), ["run", "--roster=./demo", "--json", "--task=--help"]);
  assert.deepEqual(buildRosterRunArgs("./demo", { task: "line one\nline two" }), [
    "run",
    "--roster=./demo",
    "--json",
    "--task=line one\nline two",
  ]);
});

test("buildRosterRunArgs passes a deadline of 0 to mur, which judges it", () => {
  assert.deepEqual(buildRosterRunArgs("./demo", { deadline: 0 }), ["run", "--roster=./demo", "--json", "--deadline=0"]);
});

test("buildRosterRunArgs never emits --resume, --manifest or --registry, even for an untyped caller that passes them", () => {
  const untyped = {
    resume: "ses_1234",
    manifest: "/m/capsule.yaml",
    registry: "/r",
    unconfined: true,
    murBinary: "/opt/stub/mur-binary-path",
    detached: true,
  } as unknown as FormationLaunchOptions;
  const args = buildRosterRunArgs("./demo", untyped);
  assert.deepEqual(args, ["run", "--roster=./demo", "--json"]);
  for (const flag of ["--resume", "--manifest", "--registry", "--unconfined"]) {
    assert.ok(!args.some((a) => a.startsWith(flag)), flag);
  }
  assert.ok(!args.some((a) => a.includes("/opt/stub/mur-binary-path")));
  assert.ok(!args.some((a) => a.includes("detached") || a === "true"));
});

test("FormationLaunchOptions takes workdir and context, and has no resume or manifest field", () => {
  const ok: FormationLaunchOptions = { workdir: "/w", context: "ctx" };
  // @ts-expect-error mur run --roster refuses --resume
  const resume: FormationLaunchOptions = { resume: "ses_1234" };
  // @ts-expect-error mur run --roster refuses --manifest
  const manifest: FormationLaunchOptions = { manifest: "/m/capsule.yaml" };
  assert.equal([ok, resume, manifest].length, 3);
});

test("buildRosterRunArgs puts --workdir= and --context= after --json and before --task=, --deadline= and --containment=", () => {
  assert.deepEqual(
    buildRosterRunArgs("./demo", { containment: "scoped", deadline: 60, task: "t", context: "ctx-1", workdir: "/w" }),
    [
      "run",
      "--roster=./demo",
      "--json",
      "--workdir=/w",
      "--context=ctx-1",
      "--task=t",
      "--deadline=60",
      "--containment=scoped",
    ],
  );
});

test("buildRosterRunArgs passes a workdir or context that starts with a dash as one = argument", () => {
  const args = buildRosterRunArgs("./demo", { workdir: "-w", context: "-c" });
  assert.deepEqual(args, ["run", "--roster=./demo", "--json", "--workdir=-w", "--context=-c"]);
  assert.equal(args.length, 5);
});

test("buildRosterRunArgs emits no --workdir or --context for an empty string, as a single capsule launch does", () => {
  assert.deepEqual(buildRosterRunArgs("./demo", { workdir: "", context: "" }), ["run", "--roster=./demo", "--json"]);
});

test("firstErrorCode reads only an unprefixed error line", () => {
  const lines = [
    "[mur run] warning[W-ROS-001]: the roster names a member twice",
    "[worker] error[E-RUN-008]: missing artifacts",
    "error[E-RUN-045]: the formation could not be launched",
    "      error[E-RUN-008]: missing artifacts",
  ];
  assert.equal(firstErrorCode(lines), "E-RUN-045");
  assert.equal(firstErrorCode(lines.slice(0, 2)), undefined);
});

// --- launchFormation ---------------------------------------------------------------------

test("launchFormation resolves a two-line success with the formation id, the entry member and each peer", async () => {
  const stub = rosterMur({ stdoutLines: [FORMATION_LINE, ENTRY_READY] });
  try {
    const f = await launchFormation("/nonexistent/demo", { task: "hello", murBinary: stub.bin });
    try {
      assert.equal(f.formationId, FORMATION_ID);
      assert.equal(f.entry.name, "lead");
      assert.equal(f.entry.url, "http://127.0.0.1:41873");
      assert.equal(f.entry.auth, "bearer");
      assert.equal(f.entry.pid, 48213);
      assert.equal(f.entry.sessionId, "ses_01a10650300000000000000000000001");
      assert.equal(f.entry.capsuleName, "demo-lead");
      assert.equal(f.entry.capsuleVersion, "0.1.0");
      assert.equal(f.entry.workdir, "/home/me/demo");
      assert.equal(f.entry.recordsDir, "/home/me/.murmur/records/demo/ses_01a10650300000000000000000000001");
      assert.deepEqual(f.peers, [
        { name: "worker", pid: PEER.pid, sessionId: PEER.session_id, url: "http://127.0.0.1:36061", workdir: PEER.workdir },
      ]);
      assert.equal(f.deadline, null);
      assert.equal(f.process.exitCode, null);
      const runs = stub.calls().filter((argv) => argv[0] === "run");
      assert.deepEqual(runs, [["run", "--roster=/nonexistent/demo", "--json", "--task=hello"]]);
    } finally {
      await killLauncher(f.process);
    }
  } finally {
    remove(stub);
  }
});

test("launchFormation reads a deadline object from the formation line", async () => {
  const deadline = { at: "2026-10-24T12:00:00Z", secs: 60 };
  const stub = rosterMur({ stdoutLines: [formationLine({ deadline }), ENTRY_READY] });
  try {
    const f = await launchAndKill(stub, { deadline: 60 });
    assert.deepEqual(f.deadline, deadline);
  } finally {
    remove(stub);
  }
});

test("launchFormation keeps a readiness line without auth as auth undefined", async () => {
  const stub = rosterMur({ stdoutLines: [FORMATION_LINE, entryReady({ auth: undefined })] });
  try {
    const f = await launchAndKill(stub);
    assert.equal(f.entry.auth, undefined);
  } finally {
    remove(stub);
  }
});

test("launchFormation rejects a refusal before start with mur's own words, never a timeout", async () => {
  const admission = "error[E-ROS-003]: member 'worker' names capsule 'demo-worker', which is not installed";
  const hint = "  hint: run `mur install -g demo/worker/demo-worker-0.1.0.mur.zip`";
  const stub = rosterMur({
    stderrLines: ["[mur run] warning[W-ROS-001]: the roster declares no description", admission, hint],
    exit: 1,
  });
  const control = rosterMur({
    stderrLines: ["[mur run] warning[W-ROS-001]: the roster declares no description"],
    stdoutLines: [FORMATION_LINE, ENTRY_READY],
  });
  try {
    const started = Date.now();
    const err = await launchRejection("/nonexistent/demo", { murBinary: stub.bin });
    const took = Date.now() - started;
    assert.equal(err.reason, "refused");
    assert.equal(err.exitCode, 1);
    assert.equal(err.signal, null);
    assert.equal(err.code, "E-ROS-003");
    assert.equal(err.formationId, undefined);
    assert.equal(err.rosterPath, "/nonexistent/demo");
    assert.ok(err.stderr.includes(admission));
    assert.ok(err.stderr.includes(hint));
    assert.ok(err.message.startsWith("launchFormation: `mur run --roster` exited before printing the formation line"));
    assert.ok(err.message.includes("member 'worker' names capsule 'demo-worker', which is not installed"));
    assert.ok(err.message.includes(hint));
    assert.ok(took < 2500, `took ${took} ms`);

    // Positive control: the same launcher, with both lines and no exit, resolves.
    const f = await launchAndKill(control);
    assert.equal(f.formationId, FORMATION_ID);
  } finally {
    remove(stub);
    remove(control);
  }
});

test("launchFormation rejects E-RUN-045 with its code, not a peer's", async () => {
  const stub = rosterMur({
    stderrLines: [
      "[worker] error[E-RUN-008]: missing artifacts",
      "error[E-RUN-045]: the formation could not be launched: 1 member failed",
      "  worker:",
      "      error[E-RUN-008]: missing artifacts",
    ],
    exit: 1,
  });
  try {
    const err = await launchRejection("/nonexistent/demo", { murBinary: stub.bin });
    assert.equal(err.reason, "refused");
    assert.equal(err.code, "E-RUN-045");
  } finally {
    remove(stub);
  }
});

test("launchFormation rejects entry-not-ready with the formation id when the launcher exits after the formation line", async () => {
  const stub = rosterMur({
    stdoutLines: [FORMATION_LINE],
    lateStderrLines: ["error[E-RUN-053]: the formation's deadline fell before the entry member started"],
    exit: 1,
  });
  try {
    const err = await launchRejection("/nonexistent/demo", { murBinary: stub.bin });
    assert.equal(err.reason, "entry-not-ready");
    assert.equal(err.formationId, FORMATION_ID);
    assert.equal(err.code, "E-RUN-053");
    assert.equal(err.exitCode, 1);
    assert.ok(err.message.includes(`printed formation ${FORMATION_ID} and exited before the entry member's readiness line`));
  } finally {
    remove(stub);
  }
});

test("launchFormation still resolves when the launcher prints both lines and exits at once", async () => {
  const stub = rosterMur({ stdoutLines: [FORMATION_LINE, ENTRY_READY], exit: 0 });
  try {
    const f = await launchFormation("/nonexistent/demo", { murBinary: stub.bin });
    try {
      assert.equal(f.formationId, FORMATION_ID);
      assert.deepEqual(await closeOf(f.process), { code: 0, signal: null });
    } finally {
      await killLauncher(f.process);
    }
  } finally {
    remove(stub);
  }
});

test("launchFormation rejects a missing formation line as malformed output and stops the launcher", async () => {
  const stub = rosterMur({ stdoutLines: [ENTRY_READY] });
  const control = rosterMur({ stdoutLines: [FORMATION_LINE, ENTRY_READY] });
  try {
    const err = await launchRejection("/nonexistent/demo", { murBinary: stub.bin });
    assert.equal(err.reason, "malformed-output");
    assert.equal(err.exitCode, null);
    assert.equal(err.formationId, undefined);
    assert.ok(err.message.includes("readiness line with no formation line before it"), err.message);
    assert.ok(err.message.includes("the launcher was sent SIGTERM"), err.message);
    await launcherGone(stub);
    assert.ok(stub.gotSigterm(), "the launcher was not sent SIGTERM");

    // Positive control: the same readiness line, preceded by the formation line, resolves.
    const f = await launchAndKill(control);
    assert.equal(f.entry.sessionId, "ses_01a10650300000000000000000000001");
  } finally {
    remove(stub);
    remove(control);
  }
});

test("launchFormation rejects a readiness line from another formation as malformed output", async () => {
  const other = "frm_ffffffffffffffffffffffffffffffff";
  const stub = rosterMur({ stdoutLines: [FORMATION_LINE, entryReady({ formation_id: other })] });
  try {
    const err = await launchRejection("/nonexistent/demo", { murBinary: stub.bin });
    assert.equal(err.reason, "malformed-output");
    assert.equal(err.formationId, FORMATION_ID);
    assert.ok(!err.message.includes(other), "the message names a value other than the formation id");
    await launcherGone(stub);
  } finally {
    remove(stub);
  }
});

test("launchFormation rejects a formation line with no deadline key as malformed output", async () => {
  const noDeadline = JSON.stringify({ entry: "lead", formation_id: FORMATION_ID, peers: [PEER] });
  const stub = rosterMur({ stdoutLines: [noDeadline, ENTRY_READY] });
  try {
    const err = await launchRejection("/nonexistent/demo", { murBinary: stub.bin });
    assert.equal(err.reason, "malformed-output");
    assert.equal(err.formationId, undefined);
    assert.ok(err.message.includes("is not a formation line: it has no `deadline` key"), err.message);
    await launcherGone(stub);
  } finally {
    remove(stub);
  }
});

test("launchFormation ignores blank and non-JSON stdout lines", async () => {
  const stub = rosterMur({ stdoutLines: ["", "not json", FORMATION_LINE, "", "not json", ENTRY_READY] });
  try {
    const f = await launchAndKill(stub);
    assert.equal(f.formationId, FORMATION_ID);
  } finally {
    remove(stub);
  }
});

test("launchFormation refuses a mur whose map lacks run --roster --json before running anything but version --json", async () => {
  const stub = rosterMur({
    servedCommands: servedWithout("mur run --roster --json"),
    stdoutLines: [FORMATION_LINE, ENTRY_READY],
  });
  const control = rosterMur({ stdoutLines: [FORMATION_LINE, ENTRY_READY] });
  try {
    await assert.rejects(launchFormation("/nonexistent/demo", { murBinary: stub.bin }), (err: unknown) => {
      assert.ok(err instanceof MurCommandNotServedError);
      assert.equal(err.command, "mur run --roster --json");
      assert.equal(err.reason, "not-in-map");
      return true;
    });
    assert.deepEqual(stub.calls(), [["version", "--json"]]);

    // Positive control: the same stub, built with the full map, launches.
    resetMurCommandsCache();
    const f = await launchAndKill(control);
    assert.equal(f.formationId, FORMATION_ID);
  } finally {
    remove(stub);
    remove(control);
  }
});

test("launchFormation refuses a mur with no commands map", async () => {
  const stub = rosterMur({ servedCommands: null, stdoutLines: [FORMATION_LINE, ENTRY_READY] });
  try {
    await assert.rejects(launchFormation("/nonexistent/demo", { murBinary: stub.bin }), (err: unknown) => {
      assert.ok(err instanceof MurCommandNotServedError);
      assert.equal(err.reason, "no-commands-map");
      return true;
    });
    assert.deepEqual(stub.calls(), [["version", "--json"]]);
  } finally {
    remove(stub);
  }
});

test("launchFormation refuses a mur that serves run --roster --json at another schema", async () => {
  const stub = rosterMur({
    servedCommands: { ...fullCommandsMap(), "run --roster --json": 2 },
    stdoutLines: [FORMATION_LINE, ENTRY_READY],
  });
  try {
    await assert.rejects(launchFormation("/nonexistent/demo", { murBinary: stub.bin }), (err: unknown) => {
      assert.ok(err instanceof MurCommandNotServedError);
      assert.equal(err.reason, "other-schema");
      assert.equal(err.served, 2);
      return true;
    });
    assert.deepEqual(stub.calls(), [["version", "--json"]]);
  } finally {
    remove(stub);
  }
});

test("launchFormation rejects MurBinaryNotFoundError for a murBinary that is not executable", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sdk-roster-plain-"));
  try {
    const plain = path.join(dir, "mur");
    writeFileSync(plain, "#!/bin/sh\nexit 0\n");
    chmodSync(plain, 0o644);
    await assert.rejects(launchFormation("/nonexistent/demo", { murBinary: plain }), (err: unknown) => {
      assert.ok(err instanceof MurBinaryNotFoundError);
      assert.equal(err.binary, plain);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launchFormation's stderr keeps capturing peer lines after it resolves", async () => {
  const late = "[worker] [capsule-runtime] hello";
  const stub = rosterMur({ stdoutLines: [FORMATION_LINE, ENTRY_READY], gapMs: 300, lateStderrLines: [late] });
  try {
    const f = await launchFormation("/nonexistent/demo", { murBinary: stub.bin });
    try {
      assert.ok(!f.stderr.buffered.includes(late), "the late line arrived before the launch resolved");
      let timer: NodeJS.Timeout | undefined;
      const seen = (async () => {
        for await (const line of f.stderr) if (line === late) return line;
        return undefined;
      })();
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), 5000);
      });
      const got = await Promise.race([seen, timeout]);
      clearTimeout(timer);
      assert.equal(got, late);
    } finally {
      await killLauncher(f.process);
    }
  } finally {
    remove(stub);
  }
});

test("launchFormation never passes murBinary to mur run", async () => {
  const stub = rosterMur({ stdoutLines: [FORMATION_LINE, ENTRY_READY] });
  try {
    await launchAndKill(stub, { detached: true, deadline: 30, containment: "sealed" });
    const runs = stub.calls().filter((argv) => argv[0] === "run");
    assert.deepEqual(runs, [["run", "--roster=/nonexistent/demo", "--json", "--deadline=30", "--containment=sealed"]]);
    assert.ok(!runs[0].some((a) => a.includes(stub.bin) || a.includes("murBinary")));
  } finally {
    remove(stub);
  }
});

// --- launchFormation: the entry member's work folder and conversation ----------------------

const WORK_FOLDER = "/tmp/work-591739c8";
const WORK_RECORDS = "/home/me/.murmur/records/tmp/work-591739c8/ses_01a10650300000000000000000000001";

/** A stub whose `run --help` says `--roster` takes `--workdir` and `--context`, launching a one-member formation in WORK_FOLDER. */
function workFolderMur(): RosterMur {
  return rosterMur({
    runHelp: RUN_HELP_ROSTER_TAKES_WORKDIR_AND_CONTEXT,
    stdoutLines: [formationLine({ peers: [] }), entryReady({ workdir: WORK_FOLDER, records_dir: WORK_RECORDS })],
  });
}

/** Asserts that launching against `stub` with `options` rejects MurCapabilityError for `capability`, having run only `version --json` and `run --help`. */
async function assertRosterCapabilityRefused(
  stub: RosterMur,
  options: FormationLaunchOptions,
  capability: "roster-workdir" | "roster-context",
): Promise<void> {
  await assert.rejects(launchFormation("/nonexistent/demo", { ...options, murBinary: stub.bin }), (err: unknown) => {
    assert.ok(err instanceof MurCapabilityError, `expected MurCapabilityError, got ${String(err)}`);
    assert.equal(err.capability, capability);
    assert.ok(err.message.includes(stub.bin), err.message);
    assert.ok(err.message.includes("passed by the caller"), err.message);
    assert.ok(err.message.includes(`MURMUR_ASSERT_CAPABILITIES=${capability}`), err.message);
    return true;
  });
  assert.deepEqual(stub.calls(), [
    ["version", "--json"],
    ["run", "--help"],
  ]);
}

test("launchFormation passes workdir and context to mur run --roster and reads the entry member's folder and records from its readiness line", async () => {
  const stub = workFolderMur();
  try {
    const f = await launchAndKill(stub, { workdir: WORK_FOLDER, context: "ctx-1", task: "first" });
    assert.deepEqual(stub.calls(), [
      ["version", "--json"],
      ["run", "--help"],
      ["run", "--roster=/nonexistent/demo", "--json", `--workdir=${WORK_FOLDER}`, "--context=ctx-1", "--task=first"],
    ]);
    assert.deepEqual(f.peers, []);
    assert.equal(f.entry.workdir, WORK_FOLDER);
    assert.equal(f.entry.recordsDir, WORK_RECORDS);
  } finally {
    remove(stub);
  }
});

test("launchFormation launched again with the same workdir and context passes them again, which is how the entry member's conversation continues", async () => {
  const stub = workFolderMur();
  try {
    await launchAndKill(stub, { workdir: WORK_FOLDER, context: "ctx-1", task: "first" });
    await launchAndKill(stub, { workdir: WORK_FOLDER, context: "ctx-1", task: "second" });
    const runs = stub.calls().filter((argv) => argv[0] === "run" && argv[1] !== "--help");
    assert.equal(runs.length, 2);
    const [first, second] = runs;
    assert.deepEqual(first.slice(0, -1), second.slice(0, -1));
    assert.equal(first.at(-1), "--task=first");
    assert.equal(second.at(-1), "--task=second");
    for (const argv of runs) {
      assert.ok(argv.includes(`--workdir=${WORK_FOLDER}`), JSON.stringify(argv));
      assert.ok(argv.includes("--context=ctx-1"), JSON.stringify(argv));
    }
    const helps = stub.calls().filter((argv) => argv[0] === "run" && argv[1] === "--help");
    assert.equal(helps.length, 1);
  } finally {
    remove(stub);
  }
});

test("launchFormation refuses workdir with MurCapabilityError roster-workdir before running mur run --roster", async () => {
  const stub = rosterMur({
    runHelp: RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT,
    stdoutLines: [FORMATION_LINE, ENTRY_READY],
  });
  try {
    await assertRosterCapabilityRefused(stub, { workdir: "/w" }, "roster-workdir");
  } finally {
    remove(stub);
  }
});

test("launchFormation refuses context with MurCapabilityError roster-context before running mur run --roster", async () => {
  const stub = rosterMur({
    runHelp: RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT,
    stdoutLines: [FORMATION_LINE, ENTRY_READY],
  });
  try {
    await assertRosterCapabilityRefused(stub, { context: "ctx-1" }, "roster-context");
  } finally {
    remove(stub);
  }
});

test("launchFormation with workdir and context against a mur that takes neither is refused on roster-workdir first", async () => {
  const stub = rosterMur({
    runHelp: RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT,
    stdoutLines: [FORMATION_LINE, ENTRY_READY],
  });
  try {
    await assertRosterCapabilityRefused(stub, { workdir: "/w", context: "ctx-1" }, "roster-workdir");
  } finally {
    remove(stub);
  }
});

test("launchFormation without workdir or context runs no mur run --help", async () => {
  const stub = rosterMur({
    runHelp: RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT,
    stdoutLines: [FORMATION_LINE, ENTRY_READY],
  });
  try {
    const f = await launchAndKill(stub, { task: "t" });
    assert.equal(f.formationId, FORMATION_ID);
    assert.deepEqual(stub.calls(), [
      ["version", "--json"],
      ["run", "--roster=/nonexistent/demo", "--json", "--task=t"],
    ]);
  } finally {
    remove(stub);
  }
});

test("launchFormation launches with workdir and context when mur run --help cannot be read", async () => {
  const stub = rosterMur({ stdoutLines: [FORMATION_LINE, ENTRY_READY] });
  try {
    const f = await launchAndKill(stub, { workdir: "/w", context: "c" });
    assert.equal(f.formationId, FORMATION_ID);
    assert.deepEqual(stub.calls().at(-1), ["run", "--roster=/nonexistent/demo", "--json", "--workdir=/w", "--context=c"]);
  } finally {
    remove(stub);
  }
});

test("launchFormation with MURMUR_ASSERT_CAPABILITIES=roster-workdir,roster-context launches against a mur whose help refuses them, without running run --help", async () => {
  const previous = process.env.MURMUR_ASSERT_CAPABILITIES;
  process.env.MURMUR_ASSERT_CAPABILITIES = "roster-workdir,roster-context";
  const stub = rosterMur({
    runHelp: RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT,
    stdoutLines: [FORMATION_LINE, ENTRY_READY],
  });
  try {
    const f = await launchAndKill(stub, { workdir: "/w", context: "c" });
    assert.equal(f.formationId, FORMATION_ID);
    assert.ok(
      !stub.calls().some((argv) => argv.length === 2 && argv[0] === "run" && argv[1] === "--help"),
      JSON.stringify(stub.calls()),
    );
    assert.deepEqual(stub.calls().at(-1), ["run", "--roster=/nonexistent/demo", "--json", "--workdir=/w", "--context=c"]);
  } finally {
    if (previous === undefined) delete process.env.MURMUR_ASSERT_CAPABILITIES;
    else process.env.MURMUR_ASSERT_CAPABILITIES = previous;
    remove(stub);
  }
});

test("launchFormation passes mur's own refusal of a work folder through as a refused FormationLaunchError", async () => {
  const stub = rosterMur({
    runHelp: RUN_HELP_ROSTER_TAKES_WORKDIR_AND_CONTEXT,
    stderrLines: ["error[E-IO-003]: workdir '/nope' does not exist or is not a directory"],
    exit: 1,
  });
  try {
    const err = await launchRejection("/nonexistent/demo", { workdir: "/nope", murBinary: stub.bin });
    assert.equal(err.reason, "refused");
    assert.equal(err.code, "E-IO-003");
    assert.equal(err.exitCode, 1);
  } finally {
    remove(stub);
  }
});

// --- stopFormation ------------------------------------------------------------------------

test("stopFormation runs mur stop <id> and reports exit 0 as stopped", async () => {
  const report = "Stopped formation frm_01a1 (2 members): lead, worker.\n  lead    pid 48213  ended\n";
  const stub = rosterMur({ stop: { exit: 0, stdout: report } });
  try {
    const result = await stopFormation(FORMATION_ID, { murBinary: stub.bin });
    assert.deepEqual(stub.calls(), [["stop", FORMATION_ID]]);
    assert.deepEqual(result, {
      formationId: FORMATION_ID,
      stopped: true,
      exitCode: 0,
      signal: null,
      code: undefined,
      stdout: report,
      stderr: "",
    });
  } finally {
    remove(stub);
  }
});

test("stopFormation resolves a refusal with mur's exit code and E-code instead of rejecting", async () => {
  const stderr = `error[E-RUN-022]: no member of formation ${FORMATION_ID} is running on this machine\n`;
  const stub = rosterMur({ stop: { exit: 1, stderr } });
  try {
    const result = await stopFormation(FORMATION_ID, { murBinary: stub.bin });
    assert.equal(result.stopped, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.signal, null);
    assert.equal(result.code, "E-RUN-022");
    assert.equal(result.stderr, stderr);
  } finally {
    remove(stub);
  }
});

test("stopFormation refuses an id that does not start with frm_ before running anything", async () => {
  const stub = rosterMur();
  try {
    await assert.rejects(stopFormation("ses_0123", { murBinary: stub.bin }), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('"ses_0123"'), err.message);
      assert.ok(err.message.includes("Nothing was run."), err.message);
      return true;
    });
    assert.deepEqual(stub.calls(), []);

    // Positive control: a frm_ id runs `stop`.
    const result = await stopFormation(FORMATION_ID, { murBinary: stub.bin });
    assert.equal(result.stopped, true);
    assert.deepEqual(stub.calls(), [["stop", FORMATION_ID]]);
  } finally {
    remove(stub);
  }
});

test("stopFormation rejects MurBinaryNotFoundError for a murBinary that is not executable", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sdk-roster-plain-"));
  try {
    const plain = path.join(dir, "mur");
    writeFileSync(plain, "#!/bin/sh\nexit 0\n");
    chmodSync(plain, 0o644);
    await assert.rejects(stopFormation(FORMATION_ID, { murBinary: plain }), (err: unknown) => {
      assert.ok(err instanceof MurBinaryNotFoundError);
      assert.equal(err.binary, plain);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
