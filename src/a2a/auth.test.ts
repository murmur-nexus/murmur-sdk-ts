import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { cancelTask, getExtendedAgentCard, getTask, respond, sendTask, stopSession } from "./client.js";
import { streamTask, watchSession } from "./stream.js";
import { watchSessionReconnecting } from "./reconnect.js";
import { A2AError, A2ARefusedError, A2ATransportError, A2AUnauthorizedError } from "./errors.js";
import type { A2AEvent } from "./types.js";
import { startFakeDoor, type FakeDoor, type FakeDoorOptions } from "../capsule/fakeDoor.testsupport.js";

const TOKEN = "tok_9f3aSECRETc41e";
const WRONG = "tok_WRONGd00d7e57";
const SESSION = "ses_door";

async function withDoor(options: Omit<FakeDoorOptions, "sessionId">, body: (door: FakeDoor) => Promise<void>): Promise<void> {
  const door = await startFakeDoor({ sessionId: SESSION, ...options });
  try {
    await body(door);
  } finally {
    await door.close();
  }
}

async function drain<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const event of it) out.push(event);
  return out;
}

/** The error `fn` rejects with; fails the test when it resolves. */
async function rejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  assert.fail("expected a rejection");
}

function posts(door: FakeDoor) {
  return door.requests.filter((r) => r.httpMethod === "POST");
}

function assertNoSecret(text: string, secret: string, what: string): void {
  assert.equal(text.includes(secret), false, `${what} holds the token`);
}

/** Every call that uses a JSON-RPC `POST`, keyed by the wire method it posts. */
function jsonRpcCalls(url: string, token: string | undefined): Array<[string, () => Promise<unknown>]> {
  const options = token === undefined ? undefined : { token };
  return [
    ["SendMessage", () => sendTask(url, "x", options)],
    ["GetTask", () => getTask(url, "tsk_1", options)],
    ["SendMessage", () => respond(url, "tsk_1", "y", options)],
    ["CancelTask", () => cancelTask(url, "tsk_1", options)],
    ["murmur.StopSession", () => stopSession(url, options)],
    ["GetExtendedAgentCard", () => getExtendedAgentCard(url, options)],
  ];
}

function assertUnauthorized(
  err: unknown,
  expected: { method?: string; status: 401 | 403; reason: string; tokenPresented: boolean; scope?: string },
): asserts err is A2AUnauthorizedError {
  assert.ok(err instanceof A2AUnauthorizedError, `expected A2AUnauthorizedError, got ${(err as Error)?.name}`);
  assert.equal(err.kind, "refused");
  assert.equal(err.status, expected.status);
  assert.equal(err.reason, expected.reason);
  assert.equal(err.tokenPresented, expected.tokenPresented);
  assert.equal(err.scope, expected.scope);
  if (expected.method !== undefined) assert.equal(err.method, expected.method);
  assert.ok(err instanceof A2AError);
  assert.equal(err instanceof A2ATransportError, false);
  assert.equal(err instanceof A2ARefusedError, false);
}

test("a request without a token carries no Authorization header", async () => {
  await withDoor({ token: undefined }, async (door) => {
    await sendTask(door.url, "x");
    await getTask(door.url, "tsk_1");
    await stopSession(door.url);
    await drain(streamTask(door.url, "x"));
    await drain(watchSession(door.url));
    assert.ok(door.requests.length >= 5);
    for (const r of door.requests) assert.equal(r.authorization, undefined);
  });
});

test("an empty-string token sends no Authorization header", async () => {
  await withDoor({ token: undefined }, async (door) => {
    await sendTask(door.url, "x", { token: "" });
    assert.equal(door.requests.length, 1);
    assert.equal(door.requests[0].authorization, undefined);
  });
});

test("every JSON-RPC call presents the token as a Bearer header", async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    for (const [, call] of jsonRpcCalls(door.url, TOKEN)) await call();
    const recorded = posts(door);
    assert.equal(recorded.length, 6);
    for (const r of recorded) {
      assert.equal(r.authorization === "Bearer " + TOKEN, true, `${r.rpcMethod} did not carry the bearer token`);
    }
  });
});

test("both streams present the token", async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    const streamed = await drain(streamTask(door.url, "x", { token: TOKEN }));
    const last = streamed.at(-1);
    assert.equal(last?.type === "TaskStatusUpdateEvent" && last.status.state, "completed");
    const watched = await drain(watchSession(door.url, { token: TOKEN }));
    assert.equal(watched.at(-1)?.type, "CapsuleClosedEvent");
    const recorded = posts(door);
    assert.deepEqual(
      recorded.map((r) => r.rpcMethod),
      ["SendStreamingMessage", "murmur.WatchSession"],
    );
    for (const r of recorded) {
      assert.equal(r.authorization === "Bearer " + TOKEN, true, `${r.rpcMethod} did not carry the bearer token`);
    }
  });
});

test("every JSON-RPC call without a token is refused with A2AUnauthorizedError", async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    for (const [method, call] of jsonRpcCalls(door.url, undefined)) {
      const err = await rejection(call);
      assertUnauthorized(err, { method, status: 401, reason: "unauthenticated", tokenPresented: false });
    }
  });
});

test("both streams without a token are refused with A2AUnauthorizedError", async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    const streamErr = await rejection(() => drain(streamTask(door.url, "x")));
    assertUnauthorized(streamErr, { method: "SendStreamingMessage", status: 401, reason: "unauthenticated", tokenPresented: false });
    const watchErr = await rejection(() => drain(watchSession(door.url)));
    assertUnauthorized(watchErr, { method: "murmur.WatchSession", status: 401, reason: "unauthenticated", tokenPresented: false });
  });
});

test("a wrong token is refused as invalid_token with tokenPresented", async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    const err = await rejection(() => sendTask(door.url, "x", { token: WRONG }));
    assertUnauthorized(err, { method: "SendMessage", status: 401, reason: "invalid_token", tokenPresented: true });
  });
});

test("a token lacking the scope is refused 403 with the scope named", async () => {
  await withDoor({ token: TOKEN, scopeDenied: ["SendMessage"] }, async (door) => {
    const err = await rejection(() => sendTask(door.url, "x", { token: TOKEN }));
    assertUnauthorized(err, {
      method: "SendMessage",
      status: 403,
      reason: "insufficient_scope",
      tokenPresented: true,
      scope: "SendMessage",
    });
  });
});

test("watchSessionReconnecting stops on a refused token instead of retrying", async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    const seen: string[] = [];
    const err = await rejection(async () => {
      for await (const event of watchSessionReconnecting(door.url, { token: WRONG, reconnectDelayMs: 0 })) {
        seen.push(event.type);
      }
    });
    assertUnauthorized(err, { method: "murmur.WatchSession", status: 401, reason: "invalid_token", tokenPresented: true });
    assert.equal(seen.includes("ConnectionLostEvent"), false);
    assert.equal(door.requests.filter((r) => r.rpcMethod === "murmur.WatchSession").length, 1);
  });
});

test("an echoed token is scrubbed from every error message and stack", async () => {
  await withDoor({ token: TOKEN, echoAuthorization: true }, async (door) => {
    const cases: Array<[string, () => Promise<unknown>, new (...args: never[]) => Error]> = [
      ["sendTask", () => sendTask(door.url, "x", { token: TOKEN }), A2ATransportError],
      ["getTask", () => getTask(door.url, "tsk_1", { token: TOKEN }), A2ARefusedError],
      ["streamTask", () => drain<A2AEvent>(streamTask(door.url, "x", { token: TOKEN })), A2ATransportError],
      ["watchSession", () => drain<A2AEvent>(watchSession(door.url, { token: TOKEN })), A2ARefusedError],
    ];
    for (const [name, call, type] of cases) {
      const err = await rejection(call);
      assert.ok(err instanceof type, `${name} rejected with the wrong class`);
      assertNoSecret(err.message, TOKEN, `${name}'s error message`);
      assertNoSecret(String(err.stack), TOKEN, `${name}'s error stack`);
      assert.ok(err.message.includes("[redacted]"), `${name}'s error message shows no redaction`);
      assert.ok(String(err.stack).includes("[redacted]"), `${name}'s error stack shows no redaction`);
    }
  });
});

test("an A2AUnauthorizedError never holds the token it refused", async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    const err = await rejection(() => sendTask(door.url, "x", { token: WRONG }));
    assertUnauthorized(err, { status: 401, reason: "invalid_token", tokenPresented: true });
    assertNoSecret(err.message, WRONG, "message");
    assertNoSecret(String(err.stack), WRONG, "stack");
    assertNoSecret(String(err), WRONG, "String(err)");
    assertNoSecret(JSON.stringify(err), WRONG, "JSON.stringify(err)");
  });
});

/** A `fetch` answering every request with a fresh `respond()`: a body can be read only once. */
function answering(respond: () => Response): typeof fetch {
  return async () => respond();
}

/** A 401 whose JSON body's `error` holds TOKEN. */
const echoingReason = () => new Response(JSON.stringify({ error: "bad " + TOKEN + " here" }), { status: 401 });

test("a 401 whose body's error holds the presented token keeps it as [redacted] in reason", async () => {
  const fetch = answering(echoingReason);
  const calls: Array<[string, () => Promise<unknown>]> = [
    ["sendTask", () => sendTask("http://door.test", "x", { token: TOKEN, fetch })],
    ["streamTask", () => drain<A2AEvent>(streamTask("http://door.test", "x", { token: TOKEN, fetch }))],
  ];
  for (const [name, call] of calls) {
    const err = await rejection(call);
    assert.ok(err instanceof A2AUnauthorizedError, `${name} rejected with ${(err as Error)?.name}`);
    assert.equal(err.reason, "bad [redacted] here", name);
    assert.equal(err.tokenPresented, true, name);
    assert.equal(err.status, 401, name);
  }
});

test("a 403 whose www-authenticate scope holds the presented token keeps it as [redacted] in scope", async () => {
  const fetch = answering(
    () =>
      new Response("{}", {
        status: 403,
        headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="' + TOKEN + '"' },
      }),
  );
  const calls: Array<[string, () => Promise<unknown>]> = [
    ["getTask", () => getTask("http://door.test", "tsk_1", { token: TOKEN, fetch })],
    ["watchSession", () => drain<A2AEvent>(watchSession("http://door.test", { token: TOKEN, fetch }))],
  ];
  for (const [name, call] of calls) {
    const err = await rejection(call);
    assert.ok(err instanceof A2AUnauthorizedError, `${name} rejected with ${(err as Error)?.name}`);
    assert.equal(err.scope, "[redacted]", name);
    assert.equal(err.status, 403, name);
  }
});

test("a scrubbed A2AUnauthorizedError holds no token when inspected or serialised", async () => {
  const err = await rejection(() => sendTask("http://door.test", "x", { token: TOKEN, fetch: answering(echoingReason) }));
  assert.ok(err instanceof A2AUnauthorizedError);
  assertNoSecret(inspect(err), TOKEN, "util.inspect(err)");
  assertNoSecret(JSON.stringify(err), TOKEN, "JSON.stringify(err)");
  assertNoSecret(String(err), TOKEN, "String(err)");
  assertNoSecret(err.message, TOKEN, "err.message");
  assertNoSecret(String(err.stack), TOKEN, "err.stack");
});

test("reason and scope without the presented token are kept verbatim", async () => {
  const fetch = answering(
    () =>
      new Response(JSON.stringify({ error: "insufficient_scope" }), {
        status: 403,
        headers: { "www-authenticate": 'Bearer scope="SendMessage"' },
      }),
  );
  const err = await rejection(() => sendTask("http://door.test", "x", { token: TOKEN, fetch }));
  assert.ok(err instanceof A2AUnauthorizedError);
  assert.equal(err.reason, "insufficient_scope");
  assert.equal(err.scope, "SendMessage");
});

test("with no token presented, reason and scope are kept verbatim", async () => {
  const err = await rejection(() => sendTask("http://door.test", "x", { fetch: answering(echoingReason) }));
  assert.ok(err instanceof A2AUnauthorizedError);
  assert.equal(err.reason, "bad " + TOKEN + " here");
  assert.equal(err.tokenPresented, false);
});
