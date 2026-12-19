import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapsuleLogFiles, followFile } from "./logFollow.js";

function tempLog(): string {
  return join(mkdtempSync(join(tmpdir(), "sdk-follow-")), "out.log");
}

/** Polls until `predicate` holds or the deadline passes, so a test never races the follower. */
async function until(predicate: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("followFile reports lines already in the file and every line appended after", async () => {
  const path = tempLog();
  writeFileSync(path, "first\nsecond\n");

  const lines: string[] = [];
  const stop = followFile(path, (line) => lines.push(line));
  try {
    await until(() => lines.length === 2);
    assert.deepEqual(lines, ["first", "second"]);

    appendFileSync(path, "third\n");
    await until(() => lines.length === 3);
    assert.deepEqual(lines, ["first", "second", "third"]);
  } finally {
    stop();
  }
});

test("a line split across two appends is reported once, whole", async () => {
  const path = tempLog();
  writeFileSync(path, "");

  const lines: string[] = [];
  const stop = followFile(path, (line) => lines.push(line));
  try {
    appendFileSync(path, "half a ");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(lines, [], "a fragment with no newline is not a line yet");

    appendFileSync(path, "line\n");
    await until(() => lines.length === 1);
    assert.deepEqual(lines, ["half a line"]);
  } finally {
    stop();
  }
});

// What a capsule wrote on its way down is the most worth having, and it may well have no
// trailing newline — a caller that stops following on the child's exit must still get it.
test("stopping reads what was appended since the last poll, including an unterminated last line", () => {
  const path = tempLog();
  writeFileSync(path, "");

  const lines: string[] = [];
  const stop = followFile(path, (line) => lines.push(line));
  appendFileSync(path, "panicked at 'boom'\nno trailing newline");
  stop();

  assert.deepEqual(lines, ["panicked at 'boom'", "no trailing newline"]);
});

test("stopping twice does not report the same line again", () => {
  const path = tempLog();
  writeFileSync(path, "only\n");

  const lines: string[] = [];
  const stop = followFile(path, (line) => lines.push(line));
  stop();
  stop();

  assert.deepEqual(lines, ["only"]);
});

test("a file that does not exist yet is followed once it appears", async () => {
  const path = tempLog();

  const lines: string[] = [];
  const stop = followFile(path, (line) => lines.push(line));
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    writeFileSync(path, "late\n");
    await until(() => lines.length === 1);
    assert.deepEqual(lines, ["late"]);
  } finally {
    stop();
  }
});

test("createCapsuleLogFiles opens two writable files in a directory of their own", () => {
  const a = createCapsuleLogFiles();
  const b = createCapsuleLogFiles();

  assert.notEqual(a.dir, b.dir, "each launch gets its own directory");
  assert.ok(existsSync(a.stdoutPath));
  assert.ok(existsSync(a.stderrPath));
  assert.notEqual(a.stdoutFd, a.stderrFd);
});
