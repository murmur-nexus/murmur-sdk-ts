import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { watchSessionReconnecting } from "./reconnect.js";
import type { ReconnectEvent } from "./reconnect.js";
import type { TaskStatusUpdateEvent } from "./types.js";

const URI = "https://docs.murmur.nexus/reference/streaming-protocol/#murmur-stream-v1";

/** One SSE event: an optional id line and one data line holding a JSON-RPC response whose result is `result`. */
function sse(result: unknown, id?: number): string {
  return `${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`;
}

/** A v1.0 status, with a ROLE_AGENT message when `text` is given. */
function wireStatus(taskId: string, state: string, text?: string): Record<string, unknown> {
  if (text === undefined) return { state };
  return {
    state,
    message: { messageId: "msg_1", contextId: "ctx_1", taskId, role: "ROLE_AGENT", parts: [{ mediaType: "text/plain", text }] },
  };
}

const statusUpdate = (taskId: string, state: string, text?: string, annotation?: Record<string, unknown>) => ({
  statusUpdate: {
    taskId,
    contextId: "ctx_1",
    status: wireStatus(taskId, state, text),
    ...(annotation ? { metadata: { [URI]: annotation } } : {}),
  },
});
const frame = (taskId: string, payload: Record<string, unknown>) => ({
  statusUpdate: { taskId, contextId: "ctx_1", status: { state: "TASK_STATE_WORKING" }, metadata: { [URI]: payload } },
});
const sessionFrame = (payload: Record<string, unknown>) => ({
  message: {
    messageId: "msg_s",
    role: "ROLE_AGENT",
    parts: [{ mediaType: "text/plain", text: String(payload.frame) }],
    metadata: { [URI]: payload },
  },
});
const answer = (taskId: string, text: string) => ({
  artifactUpdate: {
    taskId,
    contextId: "ctx_1",
    artifact: { artifactId: "response", name: "response", parts: [{ mediaType: "text/plain", text }] },
    lastChunk: true,
  },
});

const WORKING = "TASK_STATE_WORKING";
const COMPLETED = "TASK_STATE_COMPLETED";
const CLOSED = sse(sessionFrame({ frame: "capsule-closed" }));
const ACK = sse(sessionFrame({ frame: "connection-ack", role: "observer", conversationMode: "interactive" }));

/** Builds a fetch Response-like object whose body streams the given chunks. */
function fakeResponse(chunks: string[]): { ok: true; body: ReadableStream<Uint8Array>; headers: Headers } {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return { ok: true, body, headers: new Headers({ "content-type": "text/event-stream" }) };
}

test("reconnecting after a drop delivers every frame across a task boundary exactly once", async () => {
  // Session-wide monotonic ids, not reset per task. The fake behaves like a
  // real capsule: it only hands back frames whose id is greater than the
  // `last-event-id` header it was sent.
  const frames = [
    { id: 1, result: statusUpdate("t1", WORKING) },
    { id: 2, result: statusUpdate("t1", WORKING) },
    { id: 3, result: statusUpdate("t1", WORKING) },
    { id: 4, result: statusUpdate("t2", WORKING) },
    { id: 5, result: statusUpdate("t2", COMPLETED, "session ended") },
  ];
  const firstConnFrameCount = 3;

  let calls = 0;
  const headersSeen: (string | undefined)[] = [];
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    calls++;
    const lastEventId = (init.headers as Record<string, string>)["last-event-id"];
    headersSeen.push(lastEventId);
    const since = Number(lastEventId);
    const available = calls === 1 ? frames.slice(0, firstConnFrameCount) : frames;
    const toSend = available.filter((f) => f.id > since);
    let body = "";
    for (const f of toSend) body += sse(f.result, f.id);
    if (calls > 1) body += CLOSED;
    return fakeResponse([body]) as unknown as Response;
  }) as unknown as typeof fetch;

  const events: ReconnectEvent[] = [];
  for await (const event of watchSessionReconnecting("http://localhost:9999", { fetch: fakeFetch, reconnectDelayMs: 0 })) {
    events.push(event);
  }

  const pairs = events
    .filter((e): e is TaskStatusUpdateEvent => e.type === "TaskStatusUpdateEvent")
    .map((e) => `${e.taskId}:${e.id}`);
  assert.equal(pairs.length, new Set(pairs).size, "no duplicate (taskId,id) pairs delivered");
  assert.deepEqual(new Set(pairs), new Set(["t1:1", "t1:2", "t1:3", "t2:4", "t2:5"]));
  assert.equal(headersSeen[0], "0");
  assert.equal(headersSeen[1], String(firstConnFrameCount), "reconnect resumes from the last id this driver saw");
});

test("a gap event reaches the consumer of the reconnecting driver unfiltered", async () => {
  const gap = sse(sessionFrame({ frame: "gap", firstAvailableId: 42 }));
  const fakeFetch = (async () => fakeResponse([gap]) as unknown as Response) as typeof fetch;

  const events: ReconnectEvent[] = [];
  for await (const event of watchSessionReconnecting("http://localhost:9999", { fetch: fakeFetch })) {
    events.push(event);
    if (events.length === 1) break;
  }

  assert.equal(events[0].type, "SessionGapEvent");
});

test("a lagged event is never suppressed by the dedupe set", async () => {
  const lagged = sse(sessionFrame({ frame: "lagged", missed: 3 }));
  const fakeFetch = (async () => fakeResponse([lagged + lagged]) as unknown as Response) as typeof fetch;

  const events: ReconnectEvent[] = [];
  for await (const event of watchSessionReconnecting("http://localhost:9999", { fetch: fakeFetch })) {
    events.push(event);
    if (events.length === 2) break;
  }

  assert.equal(events.length, 2);
  assert.deepEqual(events, [
    { type: "SessionLaggedEvent", missed: 3 },
    { type: "SessionLaggedEvent", missed: 3 },
  ]);
});

test("capsule-closed ends the reconnecting driver without a further connection attempt", async () => {
  let calls = 0;
  const fakeFetch = (async () => {
    calls++;
    return fakeResponse([CLOSED]) as unknown as Response;
  }) as typeof fetch;

  const events: ReconnectEvent[] = [];
  for await (const event of watchSessionReconnecting("http://localhost:9999", { fetch: fakeFetch })) {
    events.push(event);
  }

  assert.equal(calls, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "CapsuleClosedEvent");
  assert.ok(!events.some((e) => e.type === "ConnectionLostEvent"), "capsule-closed does not yield ConnectionLostEvent");
});

test("a connection that ends without capsule-closed is treated as lost and triggers exactly one reconnect", async () => {
  let calls = 0;
  const fakeFetch = (async () => {
    calls++;
    if (calls === 1) {
      return fakeResponse([
        sse(statusUpdate("t1", WORKING), 0),
      ]) as unknown as Response;
    }
    return fakeResponse([CLOSED]) as unknown as Response;
  }) as typeof fetch;

  const events: ReconnectEvent[] = [];
  for await (const event of watchSessionReconnecting("http://localhost:9999", { fetch: fakeFetch, reconnectDelayMs: 0 })) {
    events.push(event);
  }

  assert.equal(calls, 2);
  assert.equal((events[0] as TaskStatusUpdateEvent).taskId, "t1");
  assert.equal(events.at(-1)?.type, "CapsuleClosedEvent");

  const lostIdx = events.findIndex((e) => e.type === "ConnectionLostEvent");
  assert.notEqual(lostIdx, -1, "a ConnectionLostEvent is yielded");
  const lost = events[lostIdx] as { type: "ConnectionLostEvent"; reason: string };
  assert.equal(typeof lost.reason, "string");
  assert.ok(lost.reason.length > 0);
  assert.ok(lostIdx > 0, "ConnectionLostEvent comes after the t1 status event");
  assert.ok(lostIdx < events.length - 1, "ConnectionLostEvent comes before the final CapsuleClosedEvent");
});

test("the first connection sends Last-Event-ID: 0; a reconnect sends the last id this driver actually saw", async () => {
  let calls = 0;
  const headersSeen: (string | undefined)[] = [];
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    calls++;
    headersSeen.push((init.headers as Record<string, string>)["last-event-id"]);
    if (calls === 1) {
      return fakeResponse([
        sse(statusUpdate("t1", WORKING), 5),
      ]) as unknown as Response;
    }
    return fakeResponse([CLOSED]) as unknown as Response;
  }) as unknown as typeof fetch;

  for await (const _ of watchSessionReconnecting("http://localhost:9999", { fetch: fakeFetch, reconnectDelayMs: 0 })) {
    /* drain */
  }

  assert.deepEqual(headersSeen, ["0", "5"]);
});

test("a reconnect resumes from the id of a tool-call frame", async () => {
  let calls = 0;
  const headersSeen: (string | undefined)[] = [];
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    calls++;
    headersSeen.push((init.headers as Record<string, string>)["last-event-id"]);
    if (calls === 1) {
      return fakeResponse([
        sse(statusUpdate("t1", WORKING), 5),
        sse(frame("t1", { frame: "tool-call-started", toolCallId: "call_1", toolName: "write_file" }), 7),
        sse(frame("t1", { frame: "tool-call-progress", toolCallId: "call_1", inputBytes: 3172 }), 8),
      ]) as unknown as Response;
    }
    return fakeResponse([CLOSED]) as unknown as Response;
  }) as unknown as typeof fetch;

  for await (const _ of watchSessionReconnecting("http://localhost:9999", { fetch: fakeFetch, reconnectDelayMs: 0 })) {
    /* drain */
  }

  assert.deepEqual(headersSeen, ["0", "8"]);
});

/** The Last-Event-ID header of each connection when the first one yields `firstChunks` and ends. */
async function headersAfter(firstChunks: string[]): Promise<(string | undefined)[]> {
  let calls = 0;
  const headersSeen: (string | undefined)[] = [];
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    calls++;
    headersSeen.push((init.headers as Record<string, string>)["last-event-id"]);
    return fakeResponse(calls === 1 ? firstChunks : [CLOSED]) as unknown as Response;
  }) as unknown as typeof fetch;

  for await (const _ of watchSessionReconnecting("http://localhost:9999", { fetch: fakeFetch, reconnectDelayMs: 0 })) {
    /* drain */
  }
  return headersSeen;
}

const QUOTA = sse(frame("t1", { frame: "quota", windows: [{ name: "five-hour", used: 0.42 }] }), 7);
const SUGGESTED = sse(frame("t1", { frame: "suggested-prompt", text: "Run the test suite" }), 8);

test("a reconnect resumes from the id of a quota or suggested-prompt frame", async () => {
  assert.deepEqual(await headersAfter([sse(statusUpdate("t1", WORKING), 5), QUOTA, SUGGESTED]), ["0", "8"]);
});

test("a reconnect resumes from the id of a quota frame", async () => {
  assert.deepEqual(await headersAfter([sse(statusUpdate("t1", WORKING), 5), QUOTA]), ["0", "7"]);
});

test("watchSessionReconnecting yields a task-prompt frame and resumes from its id", async () => {
  const payload = { kind: "task", text: "Summarise README.md", images: 0, origin: "event", caller: "public", callerName: null };
  const prompt = sse(frame("t1", { frame: "task-prompt", ...payload }), 9);
  assert.deepEqual(await headersAfter([sse(statusUpdate("t1", WORKING), 5), prompt]), ["0", "9"]);

  const fakeFetch = (async () => fakeResponse([prompt, CLOSED]) as unknown as Response) as unknown as typeof fetch;
  const events: ReconnectEvent[] = [];
  for await (const event of watchSessionReconnecting("http://localhost:9999", { fetch: fakeFetch, reconnectDelayMs: 0 })) {
    events.push(event);
  }
  assert.deepEqual(events[0], { type: "TaskPromptEvent", taskId: "t1", contextId: "ctx_1", ...payload, id: "9" });
});

test("each connection posts murmur.WatchSession with A2A-Version and A2A-Extensions", async () => {
  let calls = 0;
  const seen: Array<{ method: string; headers: Headers }> = [];
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    calls++;
    seen.push({ method: JSON.parse(String(init.body)).method, headers: new Headers(init.headers) });
    return fakeResponse(calls === 1 ? [sse(statusUpdate("t1", WORKING), 1)] : [CLOSED]) as unknown as Response;
  }) as unknown as typeof fetch;

  for await (const _ of watchSessionReconnecting("http://localhost:9999", { fetch: fakeFetch, reconnectDelayMs: 0 })) {
    /* drain */
  }

  assert.equal(seen.length, 2);
  for (const request of seen) {
    assert.equal(request.method, "murmur.WatchSession");
    assert.equal(request.headers.get("a2a-version"), "1.0");
    assert.equal(request.headers.get("a2a-extensions"), URI);
  }
});

test("an answer dropped before its completed status is replayed on reconnect and attached", async () => {
  // The answer is not yielded, so the cursor stays on the status before it and
  // the reconnect replays it ahead of the completed status it belongs to.
  const frames = [
    { id: 1, result: statusUpdate("t1", WORKING) },
    { id: 2, result: answer("t1", "pong") },
    { id: 3, result: statusUpdate("t1", COMPLETED, "session ended") },
  ];
  let calls = 0;
  const headersSeen: (string | undefined)[] = [];
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    calls++;
    const lastEventId = (init.headers as Record<string, string>)["last-event-id"];
    headersSeen.push(lastEventId);
    const available = calls === 1 ? frames.slice(0, 2) : frames;
    let body = "";
    for (const f of available.filter((f) => f.id > Number(lastEventId))) body += sse(f.result, f.id);
    if (calls > 1) body += CLOSED;
    return fakeResponse([body]) as unknown as Response;
  }) as unknown as typeof fetch;

  const events: ReconnectEvent[] = [];
  for await (const event of watchSessionReconnecting("http://localhost:9999", { fetch: fakeFetch, reconnectDelayMs: 0 })) {
    events.push(event);
  }

  assert.deepEqual(headersSeen, ["0", "1"]);
  const completed = events.filter(
    (e): e is TaskStatusUpdateEvent => e.type === "TaskStatusUpdateEvent" && e.status.state === "completed",
  );
  assert.equal(completed.length, 1);
  assert.deepEqual(completed[0].status, { state: "completed", response: "pong" });
});

// The tests below need a real socket rather than a fake `fetch`: the bug they
// guard against is that the signal handed to `fetch` tears down the response
// body, which only a real fetch/undici stream reproduces.

/** Runs a real loopback SSE server, dispatching each new connection to the next handler in the list (repeating the last one). */
async function withSseServer(
  handlers: Array<(write: (chunk: string) => void, end: () => void) => () => void>,
  body: (url: string, connectionCount: () => number) => Promise<void>,
): Promise<void> {
  let count = 0;
  let stop = () => {};
  const server = createServer((_req, res) => {
    const idx = Math.min(count, handlers.length - 1);
    count++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    stop = handlers[idx](
      (chunk) => res.write(chunk),
      () => res.end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");
  try {
    await body(`http://127.0.0.1:${address.port}/`, () => count);
  } finally {
    stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("an idle timeout, overridden to a short value, triggers a reconnect on a silent connection", async () => {
  const firstConn = (write: (chunk: string) => void) => {
    write(ACK);
    return () => {};
  };
  const secondConn = (write: (chunk: string) => void, end: () => void) => {
    write(CLOSED);
    end();
    return () => {};
  };

  await withSseServer([firstConn, secondConn], async (url, connectionCount) => {
    const events: ReconnectEvent[] = [];
    for await (const event of watchSessionReconnecting(url, { idleTimeoutMs: 100, reconnectDelayMs: 0 })) {
      events.push(event);
    }
    assert.equal(connectionCount(), 2);
    assert.equal(events.at(-1)?.type, "CapsuleClosedEvent");
  });
});

test("a caller-aborted signal ends the driver without a further reconnect attempt", async () => {
  const handler = (write: (chunk: string) => void) => {
    write(ACK);
    return () => {};
  };

  await withSseServer([handler], async (url, connectionCount) => {
    const controller = new AbortController();
    const events: ReconnectEvent[] = [];
    await assert.rejects(async () => {
      for await (const event of watchSessionReconnecting(url, { signal: controller.signal, idleTimeoutMs: 5000 })) {
        events.push(event);
        if (events.length === 1) controller.abort();
      }
    });
    assert.equal(connectionCount(), 1);
  });
});
