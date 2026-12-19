import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapsuleStderr, followCapsuleStderr } from "./stderr.js";

/** A child whose stderr is the file a capsule's would be, and that file's path. */
function childWritingStderrToFile(script: string): { child: ReturnType<typeof spawn>; path: string } {
  const path = join(mkdtempSync(join(tmpdir(), "sdk-stderr-")), "stderr.log");
  const fd = openSync(path, "a");
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", fd] });
  child.once("spawn", () => closeSync(fd));
  return { child, path };
}

test("buffered lines pushed before iteration are yielded in order", async () => {
  const stderr = new CapsuleStderr();
  stderr.push("one");
  stderr.push("two");
  stderr.push("three");
  stderr.end();

  const collected: string[] = [];
  for await (const line of stderr) collected.push(line);

  assert.deepEqual(collected, ["one", "two", "three"]);
});

test("retains only the most recent 500 lines, dropping oldest first", () => {
  const stderr = new CapsuleStderr();
  for (let i = 1; i <= 600; i++) stderr.push(`line-${i}`);

  assert.equal(stderr.buffered.length, 500);
  assert.equal(stderr.buffered[0], "line-101");
  assert.equal(stderr.buffered[499], "line-600");
});

test("an iterator created before any push receives a line pushed afterward", async () => {
  const stderr = new CapsuleStderr();
  const iterator = stderr[Symbol.asyncIterator]();
  const pending = iterator.next();

  stderr.push("late line");

  const result = await pending;
  assert.equal(result.done, false);
  assert.equal(result.value, "late line");

  stderr.end();
});

test("after end(), a for-await loop drains buffered lines then terminates", async () => {
  const stderr = new CapsuleStderr();
  stderr.push("a");
  stderr.push("b");
  stderr.end();

  const collected: string[] = [];
  for await (const line of stderr) collected.push(line);

  assert.deepEqual(collected, ["a", "b"]);
});

test("two independent iterators each see the full backlog independently", async () => {
  const stderr = new CapsuleStderr();
  stderr.push("x");
  stderr.push("y");
  stderr.end();

  const first: string[] = [];
  const second: string[] = [];
  for await (const line of stderr) first.push(line);
  for await (const line of stderr) second.push(line);

  assert.deepEqual(first, ["x", "y"]);
  assert.deepEqual(second, ["x", "y"]);
});

test("followCapsuleStderr captures a real child process's stderr without touching the parent's", async () => {
  const originalWrite = process.stderr.write;
  let wasCalled = false;
  process.stderr.write = ((...args: unknown[]) => {
    wasCalled = true;
    return (originalWrite as (...a: unknown[]) => boolean).apply(process.stderr, args as any);
  }) as typeof process.stderr.write;

  try {
    const { child, path } = childWritingStderrToFile("console.error('line1'); console.error('line2');");
    const capture = followCapsuleStderr(child, path);

    await new Promise<void>((resolve) => child.once("close", () => resolve()));

    const drained: string[] = [];
    for await (const line of capture) drained.push(line);

    assert.deepEqual(drained, ["line1", "line2"]);
    assert.equal(wasCalled, false);
  } finally {
    process.stderr.write = originalWrite;
  }
});

test("followCapsuleStderr ends the buffer on close, having read what the child wrote last", async () => {
  const { child, path } = childWritingStderrToFile("console.error('boom'); process.exit(1)");
  const capture = followCapsuleStderr(child, path);

  await new Promise<void>((resolve) => child.once("close", () => resolve()));

  const drained: string[] = [];
  for await (const line of capture) drained.push(line);

  assert.deepEqual(drained, ["boom"]);
});
