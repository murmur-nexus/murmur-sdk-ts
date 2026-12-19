import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  buildInstalledRunArgs,
  buildRunArgs,
  formatLaunchFailure,
  MurResumeError,
  spawnCapsule,
  spawnInstalledCapsule,
  type InstalledCapsule,
  type LaunchOptions,
  type LaunchResult,
} from "./launcher.js";
import { resetFlagCapabilityCache } from "./capabilities.js";
import { MurCommandNotServedError, resetMurCommandsCache } from "./murBinary.js";
import { murStub, servedWithout, type MurStub, type MurStubOptions } from "./murStub.testsupport.js";
import { CapsuleHandle, launchInstalledCapsule } from "../index.js";

const CAPSULE: InstalledCapsule = { name: "local/tm-team-worker", version: "0.1.0" };
const CAPSULE_WORDS = ["run", "--json", "--capsule=local/tm-team-worker", "--capsule-version=0.1.0"];

let scratch: string[] = [];

beforeEach(resetMurCommandsCache);

afterEach(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
});

function stub(opts: MurStubOptions): MurStub {
  const s = murStub(opts);
  scratch.push(s.dir);
  return s;
}

/** The calls whose first word is `run`. */
function runCalls(s: MurStub): string[][] {
  return s.calls().filter((argv) => argv[0] === "run");
}

/** The message `fn` throws. */
function thrown(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof Error, String(err));
    return err;
  }
  assert.fail("expected a throw");
}

// ---- argv (pure) ----

test("buildInstalledRunArgs emits run --json --capsule= --capsule-version= and no --manifest", () => {
  assert.deepEqual(buildInstalledRunArgs(CAPSULE, {}), CAPSULE_WORDS);
});

test("buildInstalledRunArgs appends workdir, context, deadline and task in order", () => {
  assert.deepEqual(buildInstalledRunArgs(CAPSULE, { workdir: "/w", context: "ctx_a", deadline: 60, task: "Reply with ok." }), [
    ...CAPSULE_WORDS,
    "--workdir=/w",
    "--context=ctx_a",
    "--deadline=60",
    "--task=Reply with ok.",
  ]);
});

test("buildInstalledRunArgs passes resume", () => {
  assert.equal(buildInstalledRunArgs(CAPSULE, { resume: "@1" }).at(-1), "--resume=@1");
});

test("buildInstalledRunArgs throws the same context+resume error as buildRunArgs", () => {
  const options = { context: "c", resume: "r" };
  const installed = thrown(() => buildInstalledRunArgs(CAPSULE, options));
  const manifest = thrown(() => buildRunArgs("/m.yaml", options));
  assert.equal(installed.message, manifest.message);
});

test("buildInstalledRunArgs keeps a dash-led name, version and task as one = argument each", () => {
  const args = buildInstalledRunArgs({ name: "-x/y", version: "-1" }, { task: "--help" });
  assert.ok(args.includes("--capsule=-x/y"), JSON.stringify(args));
  assert.ok(args.includes("--capsule-version=-1"), JSON.stringify(args));
  assert.ok(args.includes("--task=--help"), JSON.stringify(args));
  assert.equal(args.length, 5);
});

test("buildInstalledRunArgs emits nothing for murBinary, detached or an untyped caller's manifest and registry", () => {
  const options = { murBinary: "/m", detached: true, manifest: "/x", registry: "r" } as unknown as LaunchOptions;
  assert.deepEqual(buildInstalledRunArgs(CAPSULE, options), CAPSULE_WORDS);
});

test("buildRunArgs and buildInstalledRunArgs emit identical option tails", () => {
  const cases: LaunchOptions[] = [
    {},
    { workdir: "/w" },
    { workdir: "/w", resume: "ses_a", deadline: 5, task: "t", unconfined: true },
    { context: "c", task: "" },
  ];
  for (const o of cases) {
    assert.deepEqual(buildRunArgs("/m.yaml", o).slice(3), buildInstalledRunArgs(CAPSULE, o).slice(4), JSON.stringify(o));
  }
});

test("buildRunArgs appends --task=<value> when task is set, and an empty task as --task=", () => {
  assert.equal(buildRunArgs("/m.yaml", { task: "Reply with ok." }).at(-1), "--task=Reply with ok.");
  assert.equal(buildRunArgs("/m.yaml", { task: "" }).at(-1), "--task=");
  assert.ok(buildRunArgs("/m.yaml", {}).every((a) => !a.startsWith("--task")));
});

// ---- stub-mur launches ----

test("spawnInstalledCapsule launches an installed capsule by name and version", async () => {
  const s = stub({ run: { sessionId: "ses_inst", installed: ["local/tm-team-worker@0.1.0"] } });
  const w = mkdtempSync(path.join(tmpdir(), "sdk-installed-"));
  scratch.push(w);
  const result = await spawnInstalledCapsule(CAPSULE, { murBinary: s.bin, workdir: w, task: "Reply with ok." });
  try {
    assert.equal(result.sessionId, "ses_inst");
    assert.equal(result.url, "http://127.0.0.1:1");
    assert.equal(result.name, "tm-team-worker");
    assert.equal(result.version, "0.1.0");
    assert.equal(result.inferenceDriverArtifact, undefined);
    assert.equal(result.inferenceModel, undefined);
    assert.equal(result.inferenceEffort, undefined);
    assert.equal(result.inferenceThinking, undefined);
    assert.equal(result.sessionIdIsSynthetic, false);
    assert.ok(statSync(result.stdoutPath).isFile());
    assert.ok(statSync(result.stderrPath).isFile());
    const calls = s.calls();
    assert.deepEqual(calls[0], ["version", "--json"]);
    assert.deepEqual(runCalls(s), [[...CAPSULE_WORDS, `--workdir=${w}`, "--task=Reply with ok."]]);
    assert.ok(!calls.some((argv) => argv.length === 2 && argv[0] === "run" && argv[1] === "--help"), JSON.stringify(calls));
  } finally {
    result.process.kill("SIGKILL");
  }
});

test("spawnInstalledCapsule rejects a capsule that is not installed with mur's E-RUN-008 words", async () => {
  const s = stub({ run: { sessionId: "ses_no", installed: ["local/other@0.1.0"] } });
  await assert.rejects(
    () => spawnInstalledCapsule(CAPSULE, { murBinary: s.bin }),
    (err: unknown) => {
      assert.ok(err instanceof Error, String(err));
      assert.ok(!(err instanceof MurCommandNotServedError), String(err));
      assert.ok(!(err instanceof MurResumeError), String(err));
      assert.ok(
        err.message.startsWith(
          "spawnInstalledCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)",
        ),
        err.message,
      );
      assert.ok(err.message.includes("error[E-RUN-008]: capsule 'local/tm-team-worker@0.1.0' is not installed"), err.message);
      assert.ok(err.message.includes("hint: publish or install it first"), err.message);
      return true;
    },
  );
});

test("positive control: the same stub launches the coordinate it lists as installed", async () => {
  const s = stub({ run: { sessionId: "ses_no", installed: ["local/other@0.1.0"] } });
  const result = await spawnInstalledCapsule({ name: "local/other", version: "0.1.0" }, { murBinary: s.bin });
  try {
    assert.equal(result.sessionId, "ses_no");
  } finally {
    result.process.kill("SIGKILL");
  }
});

test("spawnInstalledCapsule rejects with MurResumeError carrying E-RUN-008 when resume is set", async () => {
  resetFlagCapabilityCache();
  const s = stub({ run: { sessionId: "ses_no", installed: ["local/other@0.1.0"] } });
  await assert.rejects(
    () => spawnInstalledCapsule(CAPSULE, { murBinary: s.bin, resume: "ses_prev" }),
    (err: unknown) => {
      assert.ok(err instanceof MurResumeError, String(err));
      assert.equal(err.sessionId, "ses_prev");
      assert.ok(err.message.includes("E-RUN-008"), err.message);
      return true;
    },
  );

  const result = await spawnInstalledCapsule({ name: "local/other", version: "0.1.0" }, { murBinary: s.bin, resume: "ses_prev" });
  try {
    assert.equal(result.sessionId, "ses_no");
    assert.equal(runCalls(s).filter((argv) => argv.includes("--json")).at(-1)?.at(-1), "--resume=ses_prev");
  } finally {
    result.process.kill("SIGKILL");
  }
});

test("spawnInstalledCapsule hands a name without a scope to mur, which refuses it with E-REG-007", async () => {
  const s = stub({ run: { sessionId: "ses_bare" } });
  await assert.rejects(
    () => spawnInstalledCapsule({ name: "tm-team-worker", version: "0.1.0" }, { murBinary: s.bin }),
    (err: unknown) => {
      assert.ok(err instanceof Error, String(err));
      assert.ok(err.message.includes("error[E-REG-007]: 'tm-team-worker' is not a full artifact name"), err.message);
      return true;
    },
  );
  assert.ok(
    s.calls().some((argv) => argv[0] === "run" && argv[1] === "--json" && argv[2] === "--capsule=tm-team-worker"),
    JSON.stringify(s.calls()),
  );

  const result = await spawnInstalledCapsule(CAPSULE, { murBinary: s.bin });
  try {
    assert.equal(result.sessionId, "ses_bare");
  } finally {
    result.process.kill("SIGKILL");
  }
});

test("spawnInstalledCapsule refuses context with resume before mur run --json runs", async () => {
  resetFlagCapabilityCache();
  const s = stub({ run: { sessionId: "ses_cr" } });
  const options = { context: "c", resume: "r" };
  const expected = thrown(() => buildRunArgs("/m.yaml", options)).message;
  await assert.rejects(
    () => spawnInstalledCapsule(CAPSULE, { murBinary: s.bin, ...options }),
    (err: unknown) => {
      assert.ok(err instanceof Error, String(err));
      assert.equal(err.message, expected);
      return true;
    },
  );
  assert.ok(!s.calls().some((argv) => argv[0] === "run" && argv[1] === "--json"), JSON.stringify(s.calls()));

  const result = await spawnInstalledCapsule(CAPSULE, { murBinary: s.bin, context: "c" });
  try {
    assert.equal(result.sessionId, "ses_cr");
    const launches = runCalls(s).filter((argv) => argv[1] === "--json");
    assert.equal(launches.length, 1);
    assert.ok(launches[0].includes("--context=c"), JSON.stringify(launches));
  } finally {
    result.process.kill("SIGKILL");
  }
});

test("spawnInstalledCapsule refuses a mur whose map lacks run --json before mur run runs", async () => {
  const s = stub({ servedCommands: servedWithout("mur run --json"), run: { sessionId: "ses_x" } });
  await assert.rejects(
    () => spawnInstalledCapsule(CAPSULE, { murBinary: s.bin }),
    (err: unknown) => {
      assert.ok(err instanceof MurCommandNotServedError, String(err));
      assert.equal(err.command, "mur run --json");
      assert.equal(err.reason, "not-in-map");
      return true;
    },
  );
  assert.deepEqual(s.calls(), [["version", "--json"]]);

  const full = stub({ run: { sessionId: "ses_x" } });
  const result = await spawnInstalledCapsule(CAPSULE, { murBinary: full.bin });
  try {
    assert.equal(result.sessionId, "ses_x");
  } finally {
    result.process.kill("SIGKILL");
  }
});

test("launchInstalledCapsule wraps the launch in a CapsuleHandle", async () => {
  const s = stub({ run: { sessionId: "ses_inst", installed: ["local/tm-team-worker@0.1.0"] } });
  const handle = await launchInstalledCapsule(CAPSULE, { murBinary: s.bin });
  try {
    assert.ok(handle instanceof CapsuleHandle);
    assert.equal(handle.sessionId, "ses_inst");
    assert.equal(handle.name, "tm-team-worker");
    assert.notEqual(handle.stderr, undefined);
    assert.equal(handle.inferenceModel, undefined);
    assert.equal(handle.inferenceEffort, undefined);
    assert.equal(handle.inferenceThinking, undefined);
  } finally {
    await handle.kill();
  }
});

test("spawnCapsule passes task to mur run as --task=<value>", async () => {
  const s = stub({ run: { sessionId: "ses_task" } });
  let result: LaunchResult | undefined;
  try {
    result = await spawnCapsule("/nonexistent/manifest.yaml", { murBinary: s.bin, task: "Reply with ok." });
    assert.equal(result.name, "stub-capsule");
    assert.deepEqual(runCalls(s), [["run", "--json", "--manifest=/nonexistent/manifest.yaml", "--task=Reply with ok."]]);
  } finally {
    result?.process.kill("SIGKILL");
  }
});

test("a manifest launch's failure message keeps the spawnCapsule prefix", () => {
  const manifest = formatLaunchFailure(1, null, ["x"]);
  const installed = formatLaunchFailure(1, null, ["x"], "spawnInstalledCapsule");
  assert.ok(manifest.startsWith("spawnCapsule: "), manifest);
  assert.ok(installed.startsWith("spawnInstalledCapsule: "), installed);
  assert.equal(installed.slice("spawnInstalledCapsule: ".length), manifest.slice("spawnCapsule: ".length));
});
