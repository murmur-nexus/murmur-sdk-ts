import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import {
  buildInstalledRunArgs,
  buildRunArgs,
  spawnCapsule,
  spawnInstalledCapsule,
  type AchievedContainment,
  type InstalledCapsule,
  type LaunchOptions,
  type LaunchResult,
} from "./launcher.js";
import { MurCommandNotServedError, resetMurCommandsCache } from "./murBinary.js";
import { murStub, servedWithout, type MurStub, type MurStubOptions } from "./murStub.testsupport.js";
import { CapsuleHandle, launch } from "../index.js";

const MANIFEST = "/nonexistent/manifest.yaml";
const CAPSULE: InstalledCapsule = { name: "local/w", version: "0.1.0" };
const CAPSULE_WORDS = ["run", "--json", "--capsule=local/w", "--capsule-version=0.1.0"];
const SESSION = "ses_unc";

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

/** A stub that launches session `SESSION` and whose `ps --json` lists `capsules`, non-object entries included. */
function listingStub(capsules: unknown[], opts: MurStubOptions = {}): MurStub {
  const s = stub({ run: { sessionId: SESSION }, ...opts });
  s.setRunning(capsules as object[]);
  return s;
}

/** The calls whose first word is `run`. */
function runCalls(s: MurStub): string[][] {
  return s.calls().filter((argv) => argv[0] === "run");
}

/** The containment a `launch()` handle carries, the handle killed afterwards. */
async function launchedContainment(s: MurStub, options: LaunchOptions = {}): Promise<AchievedContainment | undefined> {
  const handle = await launch(MANIFEST, { murBinary: s.bin, ...options });
  try {
    return handle.containment;
  } finally {
    await handle.kill();
  }
}

/** The containment of a launch that reported none, narrowed. */
function notReported(c: AchievedContainment | undefined): Extract<AchievedContainment, { reported: false }> {
  assert.ok(c !== undefined, "containment is undefined");
  assert.equal(c.reported, false, JSON.stringify(c));
  return c as Extract<AchievedContainment, { reported: false }>;
}

// ---- argv (pure) ----

test("buildRunArgs appends --unconfined when unconfined is true", () => {
  assert.deepEqual(buildRunArgs("./m.yaml", { unconfined: true }), ["run", "--json", "--manifest=./m.yaml", "--unconfined"]);
});

test("buildRunArgs emits no --unconfined when unconfined is false or absent", () => {
  assert.deepEqual(buildRunArgs("./m.yaml", { unconfined: false }), ["run", "--json", "--manifest=./m.yaml"]);
  assert.deepEqual(buildRunArgs("./m.yaml", {}), ["run", "--json", "--manifest=./m.yaml"]);
});

test("buildRunArgs places --unconfined last, after --task", () => {
  assert.deepEqual(buildRunArgs("./m.yaml", { workdir: "/w", context: "ctx", deadline: 30, task: "t", unconfined: true }), [
    "run",
    "--json",
    "--manifest=./m.yaml",
    "--workdir=/w",
    "--context=ctx",
    "--deadline=30",
    "--task=t",
    "--unconfined",
  ]);
});

test("buildInstalledRunArgs appends --unconfined when unconfined is true", () => {
  assert.deepEqual(buildInstalledRunArgs(CAPSULE, { unconfined: true }), [...CAPSULE_WORDS, "--unconfined"]);
});

// ---- argv on a fake mur ----

test("spawnCapsule passes --unconfined to mur run when unconfined is true", async () => {
  const s = stub({ run: { sessionId: SESSION } });
  let result: LaunchResult | undefined;
  try {
    result = await spawnCapsule(MANIFEST, { murBinary: s.bin, unconfined: true });
    assert.deepEqual(runCalls(s), [["run", "--json", `--manifest=${MANIFEST}`, "--unconfined"]]);
  } finally {
    result?.process.kill("SIGKILL");
  }
});

test("spawnCapsule passes no --unconfined when unconfined is absent or false", async () => {
  const s = stub({ run: { sessionId: SESSION } });
  for (const options of [{}, { unconfined: false }] as LaunchOptions[]) {
    let result: LaunchResult | undefined;
    try {
      result = await spawnCapsule(MANIFEST, { murBinary: s.bin, ...options });
    } finally {
      result?.process.kill("SIGKILL");
    }
  }
  const runs = runCalls(s);
  assert.equal(runs.length, 2, JSON.stringify(runs));
  assert.ok(runs.every((argv) => !argv.includes("--unconfined")), JSON.stringify(runs));
});

test("spawnInstalledCapsule passes --unconfined to mur run when unconfined is true", async () => {
  const s = stub({ run: { sessionId: SESSION } });
  let result: LaunchResult | undefined;
  try {
    result = await spawnInstalledCapsule(CAPSULE, { murBinary: s.bin, unconfined: true });
    assert.deepEqual(runCalls(s), [[...CAPSULE_WORDS, "--unconfined"]]);
  } finally {
    result?.process.kill("SIGKILL");
  }
});

// ---- containment read back ----

test("a launch reads unconfined: true back from mur ps --json", async () => {
  const s = listingStub([{ session_id: SESSION, unconfined: true }]);
  assert.deepEqual(await launchedContainment(s, { unconfined: true }), { reported: true, unconfined: true });
});

test("the handle reports what mur says, not what was asked: unconfined requested, mur says false", async () => {
  const s = listingStub([{ session_id: SESSION, unconfined: false }]);
  assert.deepEqual(await launchedContainment(s, { unconfined: true }), { reported: true, unconfined: false });
});

test("the handle reports what mur says, not what was asked: nothing requested, mur says true", async () => {
  const s = listingStub([{ session_id: SESSION, unconfined: true }]);
  assert.deepEqual(await launchedContainment(s), { reported: true, unconfined: true });
});

test("spawnInstalledCapsule's result carries the containment mur reports", async () => {
  const s = listingStub([{ session_id: SESSION, unconfined: true }]);
  let result: LaunchResult | undefined;
  try {
    result = await spawnInstalledCapsule(CAPSULE, { murBinary: s.bin });
    assert.deepEqual(result.containment, { reported: true, unconfined: true });
  } finally {
    result?.process.kill("SIGKILL");
  }
});

test("a launch runs mur ps --json after mur run", async () => {
  const s = listingStub([{ session_id: SESSION, unconfined: false }]);
  await launchedContainment(s);
  const calls = s.calls();
  const isPs = (argv: string[]) => argv.length === 2 && argv[0] === "ps" && argv[1] === "--json";
  const runAt = calls.findIndex((argv) => argv[0] === "run" && argv[1] === "--json");
  const psAt = calls.findIndex(isPs);
  assert.notEqual(runAt, -1, JSON.stringify(calls));
  assert.ok(psAt > runAt, JSON.stringify(calls));
  assert.equal(calls.filter(isPs).length, 1, JSON.stringify(calls));
});

test("a session mur ps --json does not list reports not-listed", async () => {
  const s = listingStub([{ session_id: "ses_other", unconfined: true }]);
  const c = notReported(await launchedContainment(s));
  assert.equal(c.reason, "not-listed");
  assert.ok(c.detail.includes(SESSION), c.detail);
});

test("an entry with no unconfined key reports no-unconfined-key", async () => {
  const s = listingStub([{ session_id: SESSION }]);
  assert.equal(notReported(await launchedContainment(s)).reason, "no-unconfined-key");
});

test("a refusing mur ps --json reports listing-failed with mur's words", async () => {
  const s = listingStub([], { commands: { ps: { exit: 1, stderr: "error[E-RUN-028]: cannot read ~/.murmur/running\n" } } });
  const c = notReported(await launchedContainment(s));
  assert.equal(c.reason, "listing-failed");
  assert.ok(c.detail.includes("E-RUN-028"), c.detail);
});

test("a non-boolean unconfined reports listing-failed naming the key", async () => {
  const s = listingStub([{ session_id: SESSION, unconfined: "yes" }]);
  const c = notReported(await launchedContainment(s));
  assert.equal(c.reason, "listing-failed");
  assert.ok(c.detail.includes("capsules[0].unconfined"), c.detail);
});

test("another capsule's row does not keep a launch from reading its own", async () => {
  const s = listingStub([{ session_id: "ses_other", url: null }, 7, { session_id: SESSION, unconfined: true }]);
  assert.deepEqual(await launchedContainment(s), { reported: true, unconfined: true });
});

test("a launch refuses a mur whose map lacks ps --json before mur run runs", async () => {
  const s = stub({ servedCommands: servedWithout("mur ps --json"), run: { sessionId: SESSION } });
  await assert.rejects(
    () => launch(MANIFEST, { murBinary: s.bin }),
    (err: unknown) => {
      assert.ok(err instanceof MurCommandNotServedError, String(err));
      assert.equal(err.command, "mur ps --json");
      return true;
    },
  );
  assert.deepEqual(s.calls(), [["version", "--json"]]);
});

test("a remote handle has no containment", () => {
  assert.equal(CapsuleHandle.forRemote("http://127.0.0.1:1", "n", "0.1.0", "ses_r").containment, undefined);
});
