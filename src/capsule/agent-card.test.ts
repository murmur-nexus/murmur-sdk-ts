import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAgentCard } from "./agent-card.js";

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

test("parseAgentCard reads all six documented keys from a full card", () => {
  const result = parseAgentCard(FULL_CARD);
  assert.equal(result.name, FULL_CARD.name);
  assert.equal(result.version, FULL_CARD.version);
  assert.equal(result.sessionId, FULL_CARD.session_id);
  assert.deepEqual(result.capabilities, FULL_CARD.capabilities);
  assert.deepEqual(result.serves, FULL_CARD.serves);
});

test("parseAgentCard falls back to defaults and never throws for a non-object input", () => {
  for (const input of [undefined, null, "not json"]) {
    const result = parseAgentCard(input);
    assert.equal(result.name, "remote-capsule");
    assert.equal(result.version, "0.0.0");
    assert.equal(result.sessionId, undefined);
    assert.equal(result.capabilities, undefined);
    assert.equal(result.serves, undefined);
  }
});

test("parseAgentCard treats a missing session_id as undefined, not a fabricated value", () => {
  const { session_id: _omit, ...card } = FULL_CARD;
  const result = parseAgentCard(card);
  assert.equal(result.sessionId, undefined);
  assert.equal(result.name, FULL_CARD.name);
  assert.equal(result.version, FULL_CARD.version);
  assert.deepEqual(result.capabilities, FULL_CARD.capabilities);
  assert.deepEqual(result.serves, FULL_CARD.serves);
});

test("parseAgentCard treats a missing serves key as undefined without throwing", () => {
  const { serves: _omit, ...card } = FULL_CARD;
  assert.doesNotThrow(() => parseAgentCard(card));
  const result = parseAgentCard(card);
  assert.equal(result.serves, undefined);
  assert.equal(result.name, FULL_CARD.name);
  assert.equal(result.version, FULL_CARD.version);
  assert.equal(result.sessionId, FULL_CARD.session_id);
  assert.deepEqual(result.capabilities, FULL_CARD.capabilities);
});

test("parseAgentCard treats a malformed capabilities block as undefined, not a partial object", () => {
  const card = {
    ...FULL_CARD,
    capabilities: { tools: "bash", shell: true, network: true, streaming: true },
  };
  const result = parseAgentCard(card);
  assert.equal(result.capabilities, undefined);
});

test("parseAgentCard does not derive capabilities.streaming from serves.methods for a task_acceptance: none card", () => {
  const card = {
    name: "my-agent",
    version: "0.1.0",
    capabilities: { tools: [], shell: true, network: true, streaming: false },
    serves: {
      methods: ["stream/watch", "tasks/get", "tasks/cancel", "session/stop"],
      planes: [],
    },
  };
  const result = parseAgentCard(card);
  assert.equal(result.capabilities?.streaming, false);
  assert.equal(result.serves?.methods.includes("stream/watch"), true);
  assert.equal(result.serves?.methods.includes("message/send"), false);
  assert.equal(result.serves?.methods.includes("message/stream"), false);
});

const V1_EXPECTED = {
  sessionId: "ses_abc",
  capabilities: { tools: ["bash"], shell: true, network: true, streaming: true },
  serves: {
    methods: ["message/send", "message/stream", "stream/watch", "tasks/get", "tasks/cancel", "session/stop"],
    planes: ["files"],
  },
};

function pick(card: unknown) {
  const r = parseAgentCard(card);
  return { sessionId: r.sessionId, capabilities: r.capabilities, serves: r.serves };
}

test("parseAgentCard reads session id, capabilities and serves from an A2A v1.0 card", () => {
  assert.deepEqual(pick(V1_CARD), V1_EXPECTED);
});

test("parseAgentCard finds extensions by uri, not by position", () => {
  const card = {
    ...V1_CARD,
    capabilities: {
      ...V1_CARD.capabilities,
      extensions: [{ uri: "https://example.test/other#x-v1", params: { sessionId: "nope" } }, ...[...V1_CARD.capabilities.extensions].reverse()],
    },
  };
  assert.deepEqual(pick(card), V1_EXPECTED);
});

test("parseAgentCard prefers the v1.0 session id over a legacy session_id on the same card", () => {
  assert.equal(parseAgentCard({ ...V1_CARD, session_id: "ses_legacy" }).sessionId, "ses_abc");
});

test("parseAgentCard returns undefined session id, capabilities and serves for a v1.0 card without the capsule extension", () => {
  const card = {
    ...V1_CARD,
    capabilities: { streaming: true, extensions: [V1_CARD.capabilities.extensions[0]] },
  };
  let result: ReturnType<typeof parseAgentCard> | undefined;
  assert.doesNotThrow(() => (result = parseAgentCard(card)));
  assert.equal(result?.sessionId, undefined);
  assert.equal(result?.capabilities, undefined);
  assert.equal(result?.serves, undefined);
});

test("parseAgentCard tolerates malformed extensions", () => {
  const variants: unknown[] = [
    { capabilities: { streaming: true, extensions: "nope" } },
    { capabilities: { streaming: true, extensions: [null, "str", 3] } },
    { capabilities: { streaming: true, extensions: [{ uri: 5, params: { sessionId: "x" } }] } },
    { capabilities: { streaming: true, extensions: [{ uri: "a#murmur-capsule-v1", params: null }, { uri: "b#murmur-door-v1", params: null }] } },
  ];
  for (const card of variants) {
    const r = parseAgentCard(card);
    assert.equal(r.sessionId, undefined);
    assert.equal(r.capabilities, undefined);
    assert.equal(r.serves, undefined);
  }
});

test("parseAgentCard keeps streaming false and stream/watch served for a v1.0 task_acceptance: none card", () => {
  const card = {
    ...V1_CARD,
    capabilities: {
      streaming: false,
      extensions: [
        { uri: "https://murmur.dev/ext/a2a/v1#murmur-door-v1", params: { methods: ["stream/watch", "tasks/get", "tasks/cancel", "session/stop"] } },
        V1_CARD.capabilities.extensions[1],
      ],
    },
  };
  const result = parseAgentCard(card);
  assert.equal(result.capabilities?.streaming, false);
  assert.equal(result.serves?.methods.includes("stream/watch"), true);
  assert.equal(result.serves?.methods.includes("message/send"), false);
  assert.equal(result.serves?.methods.includes("message/stream"), false);
});

test("extendedAgentCard is true only when the card says so", () => {
  const withFlag = (flag: unknown) => ({ ...V1_CARD, capabilities: { ...V1_CARD.capabilities, extendedAgentCard: flag } });
  assert.equal(parseAgentCard(withFlag(true)).extendedAgentCard, true);
  assert.equal(parseAgentCard(withFlag(false)).extendedAgentCard, false);
  assert.equal(parseAgentCard(V1_CARD).extendedAgentCard, false);
  assert.equal(parseAgentCard(withFlag("true")).extendedAgentCard, false);
  assert.equal(parseAgentCard(undefined).extendedAgentCard, false);
});

test("an extended card yields the session id its public card lacks", () => {
  const door = {
    uri: "https://docs.murmur.nexus/reference/agent-card/#murmur-door-v1",
    params: {
      methods: [
        "SendMessage",
        "SendStreamingMessage",
        "murmur.WatchSession",
        "GetTask",
        "ListTasks",
        "CancelTask",
        "SubscribeToTask",
        "murmur.StopSession",
        "GetExtendedAgentCard",
      ],
    },
  };
  const stream = { uri: "https://docs.murmur.nexus/reference/streaming-protocol/#murmur-stream-v1" };
  const capsule = {
    uri: "https://docs.murmur.nexus/reference/agent-card/#murmur-capsule-v1",
    params: { sessionId: "ses_auth", tools: [], shell: true, network: true, planes: [] },
  };
  const publicCard = {
    name: "fake",
    version: "0.1.0",
    capabilities: { streaming: true, extendedAgentCard: true, extensions: [door, stream] },
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
  };
  const extended = { ...publicCard, capabilities: { ...publicCard.capabilities, extensions: [door, stream, capsule] } };

  const pub = parseAgentCard(publicCard);
  assert.equal(pub.sessionId, undefined);
  assert.equal(pub.capabilities, undefined);
  assert.equal(pub.serves, undefined);
  assert.equal(pub.extendedAgentCard, true);

  const ext = parseAgentCard(extended);
  assert.equal(ext.sessionId, "ses_auth");
  assert.deepEqual(ext.capabilities, { tools: [], shell: true, network: true, streaming: true });
  assert.deepEqual(ext.serves, { methods: door.params.methods, planes: [] });
});
