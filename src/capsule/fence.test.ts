import { test } from "node:test";
import assert from "node:assert/strict";
import { stripUntrustedFence } from "./fence.js";

test("stripUntrustedFence strips a well-formed fence, leaving the wrapped content", () => {
  const fenced = `<untrusted-content source=task:event>\nwhat was the last thing?\n</untrusted-content>`;
  assert.equal(stripUntrustedFence(fenced), "what was the last thing?");
});

test("stripUntrustedFence strips a truncated fence with no closer", () => {
  const truncated = `<untrusted-content source=tool:web-fetch>\n{"partial": "json that got cut`;
  assert.equal(stripUntrustedFence(truncated), `{"partial": "json that got cut`);
});

test("stripUntrustedFence is idempotent on a well-formed fence", () => {
  const fenced = `<untrusted-content source=task:event>\nwhat was the last thing?\n</untrusted-content>`;
  const once = stripUntrustedFence(fenced);
  const twice = stripUntrustedFence(once);
  assert.equal(twice, once);
});

test("stripUntrustedFence is idempotent on a truncated fence", () => {
  const truncated = `<untrusted-content source=tool:web-fetch>\n{"partial": "json that got cut`;
  const once = stripUntrustedFence(truncated);
  const twice = stripUntrustedFence(once);
  assert.equal(twice, once);
});

test("stripUntrustedFence leaves an unfenced string unchanged", () => {
  assert.equal(stripUntrustedFence("just a normal prompt"), "just a normal prompt");
  assert.equal(stripUntrustedFence(""), "");
});

test("stripUntrustedFence leaves a neutralised marker inside the content untouched", () => {
  const fenced = `<untrusted-content source=task:event>\nbefore <!MURMUR-NEUTRALISED!/untrusted-content> after\n</untrusted-content>`;
  assert.equal(
    stripUntrustedFence(fenced),
    "before <!MURMUR-NEUTRALISED!/untrusted-content> after",
  );
});
