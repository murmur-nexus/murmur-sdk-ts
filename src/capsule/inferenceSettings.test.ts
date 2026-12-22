import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readManifestInference, spawnCapsule, spawnInstalledCapsule, type LaunchResult } from "./launcher.js";
import { MurCommandNotServedError, resetMurCommandsCache } from "./murBinary.js";
import { fullCommandsMap, murStub, servedWithout, type MurStub, type MurStubOptions } from "./murStub.testsupport.js";
import { CapsuleHandle, launch } from "../index.js";

// The manifest behind MUR_MAIN_EXPLAIN_SCOPE (murMainFixtures.testsupport.ts), as written there.
const FIXTURE_MANIFEST = `name: scope-fixture
version: "0.1.0"

inference:
  driver:
    artifact: murmur/driver-openai
  model: gpt-5
  effort: high
  thinking: enabled
  compaction:
    model: gpt-5-mini
    effort: low

artifacts:
  - name: murmur/driver-openai
    runtime: driver
    version: "0.19.0"
    gateway:
      endpoint: https://api.openai.com/v1
      api_key: \${OPENAI_API_KEY}
  - name: murmur/tool-report
    runtime: tool
    version: "0.7.0"
    capabilities:
      state: {}

capabilities:
  shell:
    allow: ["git"]
`;

/** A manifest with an `inference:` block made of `lines`, each written two spaces in. */
function inferenceManifest(...lines: string[]): string {
  return ["name: inference-test", 'version: "0.1.0"', "", "inference:", ...lines.map((l) => `  ${l}`), ""].join("\n");
}

const PRIMARY = ["driver:", "  artifact: murmur/driver-openai", "model: gpt-5"];

let scratch: string[] = [];

beforeEach(resetMurCommandsCache);

afterEach(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
});

/** Writes `text` as murmur.yaml in a fresh temporary directory and returns its path. */
function manifest(text: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sdk-inference-"));
  scratch.push(dir);
  const file = path.join(dir, "murmur.yaml");
  writeFileSync(file, text);
  return file;
}

function stub(opts: MurStubOptions): MurStub {
  const s = murStub(opts);
  scratch.push(s.dir);
  return s;
}

/** Asserts `promise` rejects with MurCommandNotServedError for explain-scope with `reason`, and returns it. */
async function refusedForExplainScope(promise: Promise<unknown>, reason: string): Promise<MurCommandNotServedError> {
  let caught: MurCommandNotServedError | undefined;
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof MurCommandNotServedError, String(err));
    assert.equal(err.reason, reason);
    assert.equal(err.command, "mur run --explain-scope --json");
    caught = err;
    return true;
  });
  return caught!;
}

// ---- the manifest reader ----

test("readManifestInference reads the primary's driver, model, effort and thinking", () => {
  assert.deepEqual(readManifestInference(manifest(FIXTURE_MANIFEST)), {
    inferenceDriverArtifact: "murmur/driver-openai",
    inferenceModel: "gpt-5",
    inferenceEffort: "high",
    inferenceThinking: "enabled",
  });
});

test("a compaction block after the primary does not override its model or effort", () => {
  const read = readManifestInference(
    manifest(inferenceManifest(...PRIMARY, "effort: high", "compaction:", "  model: gpt-5-mini", "  effort: low")),
  );
  assert.equal(read.inferenceModel, "gpt-5");
  assert.equal(read.inferenceEffort, "high");
  assert.equal(read.inferenceDriverArtifact, "murmur/driver-openai");
});

test("a block-style alternates entry does not override the primary", () => {
  const read = readManifestInference(
    manifest(
      inferenceManifest(
        ...PRIMARY,
        "effort: high",
        "thinking: enabled",
        "alternates:",
        "  - name: cheap",
        "    model: m-cheap",
        "    effort: low",
        "    thinking: disabled",
      ),
    ),
  );
  assert.deepEqual(read, {
    inferenceDriverArtifact: "murmur/driver-openai",
    inferenceModel: "gpt-5",
    inferenceEffort: "high",
    inferenceThinking: "enabled",
  });
});

test("a manifest without effort or thinking reads them as undefined, and model as before", () => {
  assert.deepEqual(readManifestInference(manifest(inferenceManifest(...PRIMARY))), {
    inferenceDriverArtifact: "murmur/driver-openai",
    inferenceModel: "gpt-5",
    inferenceEffort: undefined,
    inferenceThinking: undefined,
  });
});

test("quoted values lose their quotes, and a trailing comment is cut", () => {
  const read = readManifestInference(
    manifest(inferenceManifest('effort: "xhigh"', "thinking: 'enabled'", "model: gpt-5   # the default")),
  );
  assert.equal(read.inferenceEffort, "xhigh");
  assert.equal(read.inferenceThinking, "enabled");
  assert.equal(read.inferenceModel, "gpt-5");

  assert.equal(readManifestInference(manifest(inferenceManifest('effort: "a # b"'))).inferenceEffort, "a # b");
});

test("an empty value reads as undefined", () => {
  const read = readManifestInference(manifest(inferenceManifest(...PRIMARY, "effort:", 'thinking: ""')));
  assert.equal(read.inferenceEffort, undefined);
  assert.equal(read.inferenceThinking, undefined);
  assert.equal(read.inferenceModel, "gpt-5");
});

test("a missing manifest reads all four as undefined", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sdk-inference-"));
  scratch.push(dir);
  assert.deepEqual(readManifestInference(path.join(dir, "absent.yaml")), {
    inferenceDriverArtifact: undefined,
    inferenceModel: undefined,
    inferenceEffort: undefined,
    inferenceThinking: undefined,
  });
});

test("keys outside the inference block are not read", () => {
  const text = [
    "name: outside",
    "effort: high",
    "artifacts:",
    "  - name: murmur/driver-openai",
    "    model: not-this",
    "inference:",
    "  model: gpt-5",
    "artifacts_after:",
    "  model: nor-this",
    "  thinking: enabled",
    "",
  ].join("\n");
  assert.deepEqual(readManifestInference(manifest(text)), {
    inferenceDriverArtifact: undefined,
    inferenceModel: "gpt-5",
    inferenceEffort: undefined,
    inferenceThinking: undefined,
  });
});

// ---- launches against the stub ----

test("spawnCapsule carries the manifest's effort and thinking into the LaunchResult", async () => {
  const s = stub({ run: { sessionId: "ses_effort" } });
  const result = await spawnCapsule(manifest(FIXTURE_MANIFEST), { murBinary: s.bin });
  try {
    assert.equal(result.inferenceEffort, "high");
    assert.equal(result.inferenceThinking, "enabled");
    assert.equal(result.inferenceModel, "gpt-5");
    assert.equal(result.inferenceDriverArtifact, "murmur/driver-openai");
  } finally {
    result.process.kill("SIGKILL");
  }
});

test("launch's CapsuleHandle carries inferenceEffort and inferenceThinking", async () => {
  const s = stub({ run: { sessionId: "ses_handle" } });
  const handle = await launch(manifest(FIXTURE_MANIFEST), { murBinary: s.bin });
  try {
    assert.ok(handle instanceof CapsuleHandle);
    assert.equal(handle.inferenceEffort, "high");
    assert.equal(handle.inferenceThinking, "enabled");
    assert.equal(handle.inferenceModel, "gpt-5");
  } finally {
    await handle.kill();
  }
});

test("CapsuleHandle.forRemote has inferenceEffort and inferenceThinking undefined", () => {
  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "n", "0.1.0", "ses_r");
  assert.equal(handle.inferenceEffort, undefined);
  assert.equal(handle.inferenceThinking, undefined);
});

test("a launch whose manifest sets effort is refused by a mur serving explain-scope at 2, before mur run", async () => {
  const s = stub({
    run: { sessionId: "ses_old" },
    servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 2 },
  });
  const err = await refusedForExplainScope(
    spawnCapsule(manifest(inferenceManifest(...PRIMARY, "effort: high")), { murBinary: s.bin }),
    "other-schema",
  );
  assert.equal(err.needed, 4);
  assert.equal(err.served, 2);
  assert.deepEqual(s.calls(), [["version", "--json"]]);
});

test("a launch whose manifest sets only thinking is refused the same way", async () => {
  const s = stub({
    run: { sessionId: "ses_old" },
    servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 2 },
  });
  const err = await refusedForExplainScope(
    spawnCapsule(manifest(inferenceManifest(...PRIMARY, "thinking: enabled")), { murBinary: s.bin }),
    "other-schema",
  );
  assert.equal(err.needed, 4);
  assert.equal(err.served, 2);
  assert.deepEqual(s.calls(), [["version", "--json"]]);
});

test("a launch whose manifest sets neither launches on a mur serving explain-scope at 2", async () => {
  const s = stub({
    run: { sessionId: "ses_plain" },
    servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 2 },
  });
  const result: LaunchResult = await spawnCapsule(manifest(inferenceManifest(...PRIMARY)), { murBinary: s.bin });
  try {
    assert.equal(result.sessionId, "ses_plain");
    assert.equal(result.inferenceEffort, undefined);
    assert.equal(result.inferenceThinking, undefined);
    assert.equal(result.inferenceModel, "gpt-5");
  } finally {
    result.process.kill("SIGKILL");
  }
});

test("a launch whose manifest sets effort is refused by a mur serving explain-scope at 3, before mur run", async () => {
  const s = stub({
    run: { sessionId: "ses_three" },
    servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 3 },
  });
  const err = await refusedForExplainScope(
    spawnCapsule(manifest(inferenceManifest(...PRIMARY, "effort: high")), { murBinary: s.bin }),
    "other-schema",
  );
  assert.equal(err.needed, 4);
  assert.equal(err.served, 3);
  assert.deepEqual(s.calls(), [["version", "--json"]]);
});

test("a launch whose manifest sets neither launches on a mur serving explain-scope at 3", async () => {
  const s = stub({
    run: { sessionId: "ses_plain3" },
    servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 3 },
  });
  const result: LaunchResult = await spawnCapsule(manifest(inferenceManifest(...PRIMARY)), { murBinary: s.bin });
  try {
    assert.equal(result.sessionId, "ses_plain3");
    assert.equal(result.inferenceEffort, undefined);
    assert.equal(result.inferenceThinking, undefined);
    assert.equal(result.inferenceModel, "gpt-5");
  } finally {
    result.process.kill("SIGKILL");
  }
});

test("a launch whose manifest sets effort, on a mur serving explain-scope at 4, never runs explain-scope", async () => {
  const s = stub({ run: { sessionId: "ses_new" } });
  const result = await spawnCapsule(manifest(inferenceManifest(...PRIMARY, "effort: high")), { murBinary: s.bin });
  try {
    assert.equal(result.inferenceEffort, "high");
    const calls = s.calls();
    assert.ok(!calls.some((argv) => argv.includes("--explain-scope")), JSON.stringify(calls));
  } finally {
    result.process.kill("SIGKILL");
  }
});

test("a mur whose map lacks explain-scope refuses an effort launch as not-in-map", async () => {
  const s = stub({ run: { sessionId: "ses_none" }, servedCommands: servedWithout("mur run --explain-scope --json") });
  await refusedForExplainScope(
    spawnCapsule(manifest(inferenceManifest(...PRIMARY, "effort: high")), { murBinary: s.bin }),
    "not-in-map",
  );
  assert.deepEqual(s.calls(), [["version", "--json"]]);
});

test("spawnInstalledCapsule adds no explain-scope requirement", async () => {
  const s = stub({
    run: { sessionId: "ses_inst" },
    servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 2 },
  });
  const result = await spawnInstalledCapsule({ name: "local/worker", version: "0.1.0" }, { murBinary: s.bin });
  try {
    assert.equal(result.sessionId, "ses_inst");
    assert.equal(result.inferenceEffort, undefined);
    assert.equal(result.inferenceThinking, undefined);
  } finally {
    result.process.kill("SIGKILL");
  }
});
