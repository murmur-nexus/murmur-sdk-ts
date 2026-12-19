import { test } from "node:test";
import assert from "node:assert/strict";

test("@murmur-nexus/murmur-sdk-ts/a2a/stream resolves and exposes parseFrame, toEvent, streamTask", async () => {
  const mod = (await import("@murmur-nexus/murmur-sdk-ts/a2a/stream")) as Record<string, unknown>;

  assert.equal(typeof mod.parseFrame, "function");
  assert.equal(typeof mod.toEvent, "function");
  assert.equal(typeof mod.streamTask, "function");
});
