import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "./connector.js";
import { A2AUnauthorizedError } from "../a2a/errors.js";
import { startFakeDoor, type FakeDoor, type FakeDoorOptions } from "./fakeDoor.testsupport.js";

function fakeAgentCardFetch(card: unknown): typeof fetch {
  return (async () =>
    ({ ok: true, json: async () => card }) as unknown as Response) as typeof fetch;
}

test("connect() uses the supplied fetch instead of the global one", async () => {
  let called = false;
  const fakeFetch = (async (...args: Parameters<typeof fetch>) => {
    called = true;
    return fakeAgentCardFetch({ name: "test-capsule", version: "1.2.3" })(...args);
  }) as typeof fetch;

  const handle = await connect("http://localhost:1234", { fetch: fakeFetch });

  assert.equal(called, true);
  assert.equal(handle.name, "test-capsule");
  assert.equal(handle.version, "1.2.3");
});

test("the CapsuleHandle returned by connect() reuses the same fetch for isAlive()", async () => {
  let calls = 0;
  const fakeFetch = (async (...args: Parameters<typeof fetch>) => {
    calls++;
    return fakeAgentCardFetch({ name: "test-capsule", version: "1.0.0" })(...args);
  }) as typeof fetch;

  const handle = await connect("http://localhost:1234", { fetch: fakeFetch });
  assert.equal(calls, 1);

  const alive = await handle.isAlive();

  assert.equal(alive, true);
  assert.equal(calls, 2);
});

const V1_CARD = {
  name: "my-agent",
  version: "0.1.0",
  supportedInterfaces: [{ url: "http://localhost:41873", protocolBinding: "JSONRPC" }],
  capabilities: {
    streaming: true,
    extensions: [
      {
        uri: "https://murmur.dev/ext/a2a/v1#murmur-door-v1",
        params: { methods: ["message/send", "message/stream", "stream/watch", "tasks/get", "tasks/cancel", "session/stop"] },
      },
      {
        uri: "https://murmur.dev/ext/a2a/v1#murmur-capsule-v1",
        params: { sessionId: "ses_abc", tools: ["bash"], shell: true, network: true, planes: ["files"] },
      },
    ],
  },
};

const FULL_CARD = {
  name: "my-agent",
  version: "0.1.0",
  url: "localhost:41873",
  session_id: "ses_019f01a940ce7761854e768ecbe3d399",
  capabilities: { tools: ["bash"], shell: true, network: true, streaming: true },
  serves: {
    methods: [
      "message/send",
      "message/stream",
      "stream/watch",
      "tasks/get",
      "tasks/cancel",
      "session/stop",
    ],
    planes: ["files"],
  },
};

test("connect() uses the capsule's own session_id as CapsuleHandle.sessionId", async () => {
  const handle = await connect("http://localhost:1234", { fetch: fakeAgentCardFetch(FULL_CARD) });

  assert.equal(handle.sessionId, "ses_019f01a940ce7761854e768ecbe3d399");
  assert.equal(handle.sessionIdIsSynthetic, false);
});

test("connect() falls back to a synthetic session id when the card has no session_id, and marks it as such", async () => {
  const { session_id: _omit, ...card } = FULL_CARD;
  const handle = await connect("http://localhost:1234", { fetch: fakeAgentCardFetch(card) });

  assert.equal(handle.sessionIdIsSynthetic, true);
  assert.equal(typeof handle.sessionId, "string");
  assert.ok(handle.sessionId.length > 0);
});

test("connect() exposes capabilities and serves from the agent card on the handle", async () => {
  const handle = await connect("http://localhost:1234", { fetch: fakeAgentCardFetch(FULL_CARD) });

  assert.deepEqual(handle.capabilities, FULL_CARD.capabilities);
  assert.deepEqual(handle.serves, FULL_CARD.serves);
});

test("connect() handles a card with no serves key without throwing", async () => {
  const { serves: _omit, ...card } = FULL_CARD;

  const handle = await connect("http://localhost:1234", { fetch: fakeAgentCardFetch(card) });

  assert.equal(handle.serves, undefined);
});

test("connect() represents a task_acceptance: none capsule correctly rather than as not streaming", async () => {
  const card = {
    name: "my-agent",
    version: "0.1.0",
    capabilities: { tools: [], shell: true, network: true, streaming: false },
    serves: {
      methods: ["stream/watch", "tasks/get", "tasks/cancel", "session/stop"],
      planes: [],
    },
  };

  const handle = await connect("http://localhost:1234", { fetch: fakeAgentCardFetch(card) });

  assert.equal(handle.capabilities?.streaming, false);
  assert.equal(handle.serves?.methods.includes("stream/watch"), true);
  assert.equal(handle.serves?.methods.includes("message/send"), false);
});

test("connect() reads the session id, capabilities and serves from an A2A v1.0 card", async () => {
  const handle = await connect("http://localhost:1234", { fetch: fakeAgentCardFetch(V1_CARD) });

  assert.equal(handle.sessionId, "ses_abc");
  assert.equal(handle.sessionIdIsSynthetic, false);
  assert.deepEqual(handle.capabilities, { tools: ["bash"], shell: true, network: true, streaming: true });
  assert.deepEqual(handle.serves, {
    methods: ["message/send", "message/stream", "stream/watch", "tasks/get", "tasks/cancel", "session/stop"],
    planes: ["files"],
  });
});

test("connect() marks the session id synthetic for a v1.0 card without the capsule extension", async () => {
  const card = { ...V1_CARD, capabilities: { streaming: true, extensions: [V1_CARD.capabilities.extensions[0]] } };
  const handle = await connect("http://localhost:1234", { fetch: fakeAgentCardFetch(card) });

  assert.equal(handle.sessionIdIsSynthetic, true);
  assert.equal(handle.capabilities, undefined);
  assert.equal(handle.serves, undefined);
});

const TOKEN = "tok_9f3aSECRETc41e";
const WRONG = "tok_WRONGd00d7e57";
const DOOR_SESSION = "ses_door";

async function withDoor(options: Omit<FakeDoorOptions, "sessionId">, body: (door: FakeDoor) => Promise<void>): Promise<void> {
  const door = await startFakeDoor({ sessionId: DOOR_SESSION, ...options });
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

async function rejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  assert.fail("expected a rejection");
}

test("connect() with a token reads the extended card of an authenticated door", async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    const handle = await connect(door.url, { token: TOKEN });
    assert.equal(handle.sessionId, DOOR_SESSION);
    assert.equal(handle.sessionIdIsSynthetic, false);
    assert.ok(handle.capabilities);
    assert.ok(handle.serves);
    assert.equal(handle.serves.methods.includes("murmur.StopSession"), true);

    const card = door.requests.filter((r) => r.httpMethod === "GET");
    assert.equal(card.length, 1);
    assert.equal(card[0].authorization, undefined);
    const extended = door.requests.filter((r) => r.rpcMethod === "GetExtendedAgentCard");
    assert.equal(extended.length, 1);
    assert.equal(extended[0].authorization === "Bearer " + TOKEN, true, "GetExtendedAgentCard did not carry the bearer token");
  });
});

test("connect() without a token to an authenticated door is unchanged", async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    const handle = await connect(door.url);
    assert.equal(handle.sessionIdIsSynthetic, true);
    assert.match(handle.sessionId, /^fake-\d+$/);
    assert.equal(handle.capabilities, undefined);
    assert.equal(handle.serves, undefined);
    assert.equal(door.requests.filter((r) => r.httpMethod === "POST").length, 0);
  });
});

test("connect() with a wrong token rejects with A2AUnauthorizedError", async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    const err = await rejection(() => connect(door.url, { token: WRONG }));
    assert.ok(err instanceof A2AUnauthorizedError, "expected A2AUnauthorizedError");
    assert.equal(err.tokenPresented, true);
    assert.equal(err.message.includes(WRONG), false, "error message holds the token");
  });
});

test("connect() to a public door never asks for the extended card", async () => {
  await withDoor({ token: undefined }, async (door) => {
    const withToken = await connect(door.url, { token: TOKEN });
    const without = await connect(door.url);
    for (const handle of [withToken, without]) {
      assert.equal(handle.sessionId, DOOR_SESSION);
      assert.equal(handle.sessionIdIsSynthetic, false);
    }
    assert.equal(door.requests.filter((r) => r.rpcMethod === "GetExtendedAgentCard").length, 0);
    assert.equal(door.requests.filter((r) => r.httpMethod === "POST").length, 0);
  });
});

test("a handle from connect() presents its token on every call", async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    const handle = await connect(door.url, { token: TOKEN });
    await handle.sendTask("x");
    await handle.getTask("tsk_1");
    await handle.respond("tsk_1", "y");
    await handle.cancelTask("tsk_1");
    await handle.stopSession();
    await drain(handle.streamTask("x"));
    await drain(handle.watchSession());
    const posts = door.requests.filter((r) => r.httpMethod === "POST");
    assert.deepEqual(
      posts.map((r) => r.rpcMethod),
      [
        "GetExtendedAgentCard",
        "SendMessage",
        "GetTask",
        "SendMessage",
        "CancelTask",
        "murmur.StopSession",
        "SendStreamingMessage",
        "murmur.WatchSession",
      ],
    );
    for (const r of posts) {
      assert.equal(r.authorization === "Bearer " + TOKEN, true, `${r.rpcMethod} did not carry the bearer token`);
    }
  });
});

test('a per-call token overrides the handle\'s, and "" sends none', async () => {
  await withDoor({ token: TOKEN }, async (door) => {
    const handle = await connect(door.url, { token: TOKEN });
    const wrong = await rejection(() => handle.getTask("tsk_1", { token: WRONG }));
    assert.ok(wrong instanceof A2AUnauthorizedError, "expected A2AUnauthorizedError");
    assert.equal(wrong.tokenPresented, true);
    const none = await rejection(() => handle.getTask("tsk_1", { token: "" }));
    assert.ok(none instanceof A2AUnauthorizedError, "expected A2AUnauthorizedError");
    assert.equal(none.tokenPresented, false);
  });
});
