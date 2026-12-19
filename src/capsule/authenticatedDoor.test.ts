import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { inspect } from "node:util";

import { listRunningCapsules, processStartToken, capsuleReachable, capsuleUrl } from "./registry.js";
import type { CapsuleRecord } from "./registry.js";
import { startFakeDoor } from "./fakeDoor.testsupport.js";
import { murStub, type MurStub } from "./murStub.testsupport.js";
import { connect } from "./connector.js";
import type { CapsuleHandle } from "./handle.js";
import { cancelTask, getExtendedAgentCard, getTask, respond, sendTask, stopSession } from "../a2a/client.js";
import { streamTask, watchSession } from "../a2a/stream.js";
import { A2AUnauthorizedError } from "../a2a/errors.js";

const TOKEN = "tok_9f3aSECRETc41e";
const SESSION = "ses_auth";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function stub(): MurStub {
  const s = murStub();
  dirs.push(s.dir);
  return s;
}

/** The fake door's session as `mur ps --json` lists it. */
function listedAuth(hostPort: string): Record<string, unknown> {
  return {
    session_id: SESSION,
    status: "running",
    url: hostPort,
    pid: process.pid,
    process_start: processStartToken(process.pid) ?? "1",
    capsule_name: "fake",
    capsule_version: "0.1.0",
    workdir: "/tmp/fake",
    records_dir: "/tmp/fake-records/ses_auth",
    outlives_launcher: true,
    started_at: "2026-01-01T00:00:00Z",
    formation_id: null,
    formation_member: null,
    formation_entry: false,
  };
}

test("an authenticated door whose public card names no session reads reachable with the token mur token gives", async () => {
  const door = await startFakeDoor({ token: TOKEN, sessionId: SESSION });
  try {
    const mur = stub();
    mur.setRunning([listedAuth(door.hostPort)]);
    mur.setToken(SESSION, TOKEN);
    const { capsules } = await listRunningCapsules({ murBinary: mur.bin });
    const record = capsules.get(SESSION);
    assert.ok(record, "the record was kept");
    assert.equal(await capsuleReachable(record), true);
  } finally {
    await door.close();
  }
});

// Everything below uses the door token API; the test above is the positive control,
// written against only what existed before it.

const WRONG = "tok_WRONGd00d7e57";

async function drain<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const event of it) out.push(event);
  return out;
}

/** The error `fn` rejects with, or undefined when it resolves. */
async function caught(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

/** A record whose capsule has a door. */
type DooredRecord = CapsuleRecord & { url: string };

/** The record `listRunningCapsules` finds for a door, with `doorToken` as what `mur token` prints. */
async function foundRecord(hostPort: string, doorToken: string): Promise<DooredRecord> {
  const mur = stub();
  mur.setRunning([listedAuth(hostPort)]);
  mur.setToken(SESSION, doorToken);
  const { capsules } = await listRunningCapsules({ murBinary: mur.bin });
  const record = capsules.get(SESSION);
  assert.ok(record, "the record was kept");
  assert.ok(record.url !== null, "the record has a door");
  return record as DooredRecord;
}

/** Every session operation through a handle from `connect`, recording each error instead of failing on it. */
async function sessionThroughHandle(record: DooredRecord, errors: unknown[]): Promise<CapsuleHandle | undefined> {
  let handle: CapsuleHandle;
  try {
    handle = await connect(capsuleUrl(record.url), { token: record.doorToken });
  } catch (err) {
    errors.push(err);
    return undefined;
  }
  for (const op of [
    () => handle.sendTask("hi"),
    () => drain(handle.streamTask("hi")),
    () => drain(handle.watchSession()),
    () => handle.stopSession(),
  ]) {
    const err = await caught(op);
    if (err !== undefined) errors.push(err);
  }
  return handle;
}

/** Every standalone JSON-RPC and stream call, with `token`, as [wire method, call]. */
function standaloneCalls(url: string, token: string | undefined): Array<[string, () => Promise<unknown>]> {
  const options = token === undefined ? undefined : { token };
  return [
    ["SendMessage", () => sendTask(url, "hi", options)],
    ["GetTask", () => getTask(url, "tsk_1", options)],
    ["SendMessage", () => respond(url, "tsk_1", "yes", options)],
    ["CancelTask", () => cancelTask(url, "tsk_1", options)],
    ["murmur.StopSession", () => stopSession(url, options)],
    ["GetExtendedAgentCard", () => getExtendedAgentCard(url, options)],
    ["SendStreamingMessage", () => drain(streamTask(url, "hi", options))],
    ["murmur.WatchSession", () => drain(watchSession(url, options))],
  ];
}

test("with the record's token, connect, send, stream, watch and stop all succeed", async () => {
  const door = await startFakeDoor({ token: TOKEN, sessionId: SESSION });
  try {
    const record = await foundRecord(door.hostPort, TOKEN);
    const handle = await connect(capsuleUrl(record.url), { token: record.doorToken });
    assert.equal(handle.sessionId, SESSION);
    assert.equal(await handle.sendTask("hi"), "tsk_1");
    const streamed = await drain(handle.streamTask("hi"));
    const last = streamed.at(-1);
    assert.equal(last?.type === "TaskStatusUpdateEvent" && last.status.state, "completed");
    const watched = await drain(handle.watchSession());
    assert.equal(watched.at(-1)?.type, "CapsuleClosedEvent");
    const stopped = await handle.stopSession();
    assert.equal(stopped.sessionId, SESSION);
  } finally {
    await door.close();
  }
});

test("without a token every JSON-RPC call is refused", async () => {
  const door = await startFakeDoor({ token: TOKEN, sessionId: SESSION });
  try {
    for (const [method, call] of standaloneCalls(door.url, undefined)) {
      const err = await caught(call);
      assert.ok(err instanceof A2AUnauthorizedError, `${method} was not refused with A2AUnauthorizedError`);
      assert.equal(err.status, 401);
      assert.equal(err.method, method);
    }
  } finally {
    await door.close();
  }
});

test("nothing in this file's errors or values holds the token", async () => {
  const door = await startFakeDoor({ token: TOKEN, sessionId: SESSION });
  try {
    const errors: unknown[] = [];
    const good = await foundRecord(door.hostPort, TOKEN);
    const handle = await sessionThroughHandle(good, errors);
    const bad = await foundRecord(door.hostPort, WRONG);
    await sessionThroughHandle(bad, errors);
    for (const token of [undefined, WRONG]) {
      for (const [, call] of standaloneCalls(door.url, token)) {
        const err = await caught(call);
        if (err !== undefined) errors.push(err);
      }
    }

    // The wrong token is refused on its first request, and the unauthenticated run eight times.
    assert.ok(errors.length >= 1 + 8 + 8, "fewer errors were captured than calls were refused");
    for (const err of errors) {
      assert.ok(err instanceof Error, "a non-Error was thrown");
      for (const secret of [TOKEN, WRONG]) {
        assert.equal(err.message.includes(secret), false, "an error message holds a token");
        assert.equal(String(err.stack).includes(secret), false, "an error stack holds a token");
      }
    }

    assert.ok(handle, "connect with the record's token failed");
    for (const [what, value] of [
      ["the good record", good],
      ["the bad record", bad],
      ["the handle", handle],
    ] as const) {
      for (const secret of [TOKEN, WRONG]) {
        assert.equal(inspect(value, { depth: 10 }).includes(secret), false, `util.inspect of ${what} holds a token`);
        assert.equal(JSON.stringify(value).includes(secret), false, `JSON.stringify of ${what} holds a token`);
      }
    }
  } finally {
    await door.close();
  }
});
