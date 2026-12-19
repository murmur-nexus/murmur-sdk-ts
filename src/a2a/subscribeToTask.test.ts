import { test } from "node:test";
import assert from "node:assert/strict";
import { streamTask, subscribeToTask } from "./stream.js";
import { getTask } from "./client.js";
import { A2ARefusedError, A2ATaskNotFoundError } from "./errors.js";
import { createTaskDoor, type TaskDoorRequest } from "./taskDoor.testsupport.js";
import type { A2AEvent, TaskStatusUpdateEvent } from "./types.js";

const BASE = "http://door.test";
const URI = "https://docs.murmur.nexus/reference/streaming-protocol/#murmur-stream-v1";

const WORKING = "TASK_STATE_WORKING";
const INPUT_REQUIRED = "TASK_STATE_INPUT_REQUIRED";
const COMPLETED = "TASK_STATE_COMPLETED";
const CANCELED = "TASK_STATE_CANCELED";

/** One SSE event: an optional id line and one data line holding a JSON-RPC response whose result is `result`. */
function sse(result: unknown, id?: number): string {
  return `${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`;
}

/** A v1.0 status, with a ROLE_AGENT message when `text` is given. */
function wireStatus(taskId: string, state: string, text?: string): Record<string, unknown> {
  if (text === undefined) return { state };
  return { state, message: { messageId: `msg_${taskId}`, taskId, role: "ROLE_AGENT", parts: [{ mediaType: "text/plain", text }] } };
}

const task = (taskId: string, state: string) => ({ task: { id: taskId, contextId: "ctx_1", status: wireStatus(taskId, state) } });
const statusUpdate = (taskId: string, state: string, text?: string) => ({
  statusUpdate: { taskId, contextId: "ctx_1", status: wireStatus(taskId, state, text) },
});
const frame = (taskId: string, payload: Record<string, unknown>) => ({
  statusUpdate: { taskId, contextId: "ctx_1", status: { state: WORKING }, metadata: { [URI]: payload } },
});
const answer = (taskId: string, text: string) => ({
  artifactUpdate: {
    taskId,
    contextId: "ctx_1",
    artifact: { artifactId: "response", name: "response", parts: [{ mediaType: "text/plain", text }] },
    lastChunk: true,
  },
});

async function collect(iterable: AsyncIterable<A2AEvent>, into: A2AEvent[] = []): Promise<A2AEvent[]> {
  for await (const event of iterable) into.push(event);
  return into;
}

/** The (type, state, id) of each event, for comparing a sequence at a glance. */
function shape(events: A2AEvent[]): Array<[string, string | undefined, string | undefined]> {
  return events.map((e) => [
    e.type,
    e.type === "TaskStatusUpdateEvent" ? e.status.state : undefined,
    "id" in e ? e.id : undefined,
  ]);
}

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A fetch that answers each request with what `respond` builds for its JSON-RPC method, recording it in `seen`. */
function scriptedFetch(respond: (method: string) => Response, seen: TaskDoorRequest[] = []): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    seen.push({ method: body.method, params: body.params, headers: new Headers(init?.headers) });
    return respond(body.method);
  }) as typeof fetch;
}

function rpcJson(body: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...(body as object) }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("subscribeToTask posts SubscribeToTask with the id, A2A-Version, A2A-Extensions and the token", async () => {
  const door = createTaskDoor({ tokens: { "tok-a": "a" } });
  const { id } = door.addTask({ owner: "a" });
  door.streams.set(id, [sse(task(id, WORKING)), sse(statusUpdate(id, COMPLETED), 2)]);

  await collect(subscribeToTask(BASE, id, { fetch: door.fetch, token: "tok-a" }));

  assert.equal(door.requests.length, 1);
  const [request] = door.requests;
  assert.equal(request.method, "SubscribeToTask");
  assert.deepEqual(request.params, { id });
  assert.equal(request.headers.get("a2a-version"), "1.0");
  assert.equal(request.headers.get("a2a-extensions"), URI);
  assert.equal(request.headers.get("authorization"), "Bearer tok-a");
  assert.equal(request.headers.get("last-event-id"), null);
});

test("subscribing to an own task yields its opening state, its remaining events, and ends with its final status", async () => {
  const door = createTaskDoor({ tokens: { "tok-a": "a" } });
  const { id } = door.addTask({ owner: "a" });
  door.streams.set(id, [
    sse(task(id, WORKING)),
    sse(frame(id, { frame: "text", text: "looking", final: false }), 11),
    sse(frame(id, { frame: "artifact", toolName: "bash", content: "ls", toolCallId: "call_1" }), 12),
    sse(statusUpdate(id, INPUT_REQUIRED, "Which branch?"), 13),
    sse(statusUpdate(id, WORKING, "resumed"), 14),
    sse(answer(id, "done"), 15),
    sse(statusUpdate(id, COMPLETED), 16),
    sse(statusUpdate(id, WORKING), 17),
  ]);

  const events = await collect(subscribeToTask(BASE, id, { fetch: door.fetch, token: "tok-a" }));

  assert.deepEqual(shape(events), [
    ["TaskStatusUpdateEvent", "working", undefined],
    ["TaskTextOutputEvent", undefined, "11"],
    ["TaskArtifactUpdateEvent", undefined, "12"],
    ["TaskStatusUpdateEvent", "input-required", "13"],
    ["TaskStatusUpdateEvent", "working", "14"],
    ["TaskStatusUpdateEvent", "completed", "16"],
  ]);
  const last = events[events.length - 1] as TaskStatusUpdateEvent;
  assert.deepEqual(last.status, { state: "completed", response: "done" });
  assert.equal(last.final, true);
});

test("a task the session's deadline cancels ends the subscription with a final canceled status, and getTask reads canceled", async () => {
  const door = createTaskDoor();
  const { id } = door.addTask({ state: WORKING });
  door.streams.set(id, [
    sse(task(id, WORKING)),
    sse(frame(id, { frame: "text", text: "still going", final: false }), 21),
    sse(statusUpdate(id, CANCELED), 22),
  ]);

  const events = await collect(subscribeToTask(BASE, id, { fetch: door.fetch }));

  const last = events[events.length - 1];
  assert.equal(last.type, "TaskStatusUpdateEvent");
  assert.deepEqual((last as TaskStatusUpdateEvent).status, { state: "canceled" });
  assert.equal((last as TaskStatusUpdateEvent).final, true);

  door.changeTask(id, CANCELED);
  assert.deepEqual(await getTask(BASE, id, { fetch: door.fetch }), { state: "canceled" });
});

test("subscribing to another caller's task rejects with A2ATaskNotFoundError before yielding anything", async () => {
  const door = createTaskDoor({ tokens: { "tok-a": "a", "tok-b": "b" } });
  const { id } = door.addTask({ owner: "a" });
  door.streams.set(id, [sse(task(id, WORKING))]);

  const events: A2AEvent[] = [];
  await assert.rejects(
    () => collect(subscribeToTask(BASE, id, { fetch: door.fetch, token: "tok-b" }), events),
    (err: unknown) => err instanceof A2ATaskNotFoundError && err.taskId === id,
  );
  assert.deepEqual(events, []);
});

test("subscribing to an id the session never held rejects the same way", async () => {
  const door = createTaskDoor({ tokens: { "tok-a": "a" } });

  const events: A2AEvent[] = [];
  await assert.rejects(
    () => collect(subscribeToTask(BASE, "tsk_never", { fetch: door.fetch, token: "tok-a" }), events),
    (err: unknown) => err instanceof A2ATaskNotFoundError && err.taskId === "tsk_never",
  );
  assert.deepEqual(events, []);
});

test("an input-required status does not end the subscription", async () => {
  const door = createTaskDoor();
  const { id } = door.addTask();
  door.streams.set(id, [
    sse(task(id, WORKING)),
    sse(statusUpdate(id, INPUT_REQUIRED, "Which branch?"), 2),
    sse(statusUpdate(id, WORKING), 3),
    sse(statusUpdate(id, COMPLETED), 4),
  ]);

  const events = await collect(subscribeToTask(BASE, id, { fetch: door.fetch }));

  assert.deepEqual(shape(events), [
    ["TaskStatusUpdateEvent", "working", undefined],
    ["TaskStatusUpdateEvent", "input-required", "2"],
    ["TaskStatusUpdateEvent", "working", "3"],
    ["TaskStatusUpdateEvent", "completed", "4"],
  ]);
});

test("lastEventId is sent as last-event-id and the opening event is still yielded first", async () => {
  const door = createTaskDoor();
  const { id } = door.addTask();
  door.streams.set(id, [sse(task(id, WORKING)), sse(statusUpdate(id, WORKING), 1), sse(statusUpdate(id, COMPLETED), 2)]);

  const events = await collect(subscribeToTask(BASE, id, { fetch: door.fetch, lastEventId: "0" }));

  assert.equal(door.requests[0].headers.get("last-event-id"), "0");
  assert.deepEqual(shape(events)[0], ["TaskStatusUpdateEvent", "working", undefined]);
});

test("a task that has ended yields its final status from GetTask", async () => {
  const door = createTaskDoor();
  const { id } = door.addTask({
    state: COMPLETED,
    artifacts: [{ artifactId: "response", parts: [{ text: "four" }] }],
  });

  const events = await collect(subscribeToTask(BASE, id, { fetch: door.fetch }));

  assert.deepEqual(door.requests.map((r) => r.method), ["SubscribeToTask", "GetTask"]);
  assert.deepEqual(events, [
    { type: "TaskStatusUpdateEvent", taskId: id, status: { state: "completed", response: "four" }, final: true },
  ]);
});

test("a -32004 refusal of a task GetTask still shows live is rethrown", async () => {
  const fetchImpl = scriptedFetch((method) =>
    method === "SubscribeToTask"
      ? rpcJson({
          error: {
            code: -32004,
            message: "Unsupported operation",
            data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", metadata: {} }],
          },
        })
      : rpcJson({ result: { id: "tsk_1", contextId: "ctx_1", status: { state: WORKING } } }),
  );

  await assert.rejects(
    () => collect(subscribeToTask(BASE, "tsk_1", { fetch: fetchImpl })),
    (err: unknown) => err instanceof A2ARefusedError && err.code === -32004 && !(err instanceof A2ATaskNotFoundError),
  );
});

test("an empty taskId throws TypeError and sends nothing", async () => {
  const door = createTaskDoor();

  await assert.rejects(() => collect(subscribeToTask(BASE, "", { fetch: door.fetch })), TypeError);
  assert.equal(door.requests.length, 0);
});

test("a connection that ends without a terminal status ends the iteration without an error", async () => {
  const door = createTaskDoor();
  const { id } = door.addTask();
  door.streams.set(id, [sse(task(id, WORKING)), sse(statusUpdate(id, WORKING, "still going"), 2)]);

  const events = await collect(subscribeToTask(BASE, id, { fetch: door.fetch }));

  assert.deepEqual(shape(events), [
    ["TaskStatusUpdateEvent", "working", undefined],
    ["TaskStatusUpdateEvent", "working", "2"],
  ]);
});

test("subscribeToTask and streamTask decode an identical body into identical events", async () => {
  const id = "tsk_same";
  const chunks = [
    sse(task(id, WORKING)),
    sse(frame(id, { frame: "text", text: "hi", final: true }), 1),
    sse(frame(id, { frame: "thinking", text: "hmm", final: false }), 2),
    sse(frame(id, { frame: "tool-call-started", toolCallId: "call_1", toolName: "bash" }), 3),
    sse(frame(id, { frame: "artifact", toolName: "bash", content: "ok", toolCallId: "call_1", isError: false }), 4),
    sse(answer(id, "the answer"), 5),
    sse(statusUpdate(id, COMPLETED), 6),
  ];

  const streamed = await collect(streamTask(BASE, "hello", { fetch: scriptedFetch(() => streamResponse(chunks)) }));
  const subscribed = await collect(subscribeToTask(BASE, id, { fetch: scriptedFetch(() => streamResponse(chunks)) }));

  assert.equal(subscribed.length, 6);
  assert.deepEqual(subscribed, streamed);
});
