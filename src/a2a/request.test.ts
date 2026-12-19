import { test } from "node:test";
import assert from "node:assert/strict";
import { redactToken } from "./request.js";

test("redactToken replaces every occurrence of the token", () => {
  // A RegExp built from ".t" would also match "at" and "bt"; split/join matches only the text.
  assert.equal(redactToken("a.t.b.t", ".t"), "a[redacted].b[redacted]");
});

test("redactToken returns the text unchanged for an undefined or empty token", () => {
  assert.equal(redactToken("a.t.b.t", undefined), "a.t.b.t");
  assert.equal(redactToken("a.t.b.t", ""), "a.t.b.t");
});
