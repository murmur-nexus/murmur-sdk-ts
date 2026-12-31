import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { parseFrame, streamTask, toEvent, watchSession } from "./stream.js";
import {
  A2AAbortError,
  A2AProtocolError,
  A2ARefusedError,
  A2ATaskNotFoundError,
  A2AVersionNotSupportedError,
} from "./errors.js";
import type {
  A2AEvent,
  TaskArtifactUpdateEvent,
  TaskMessageEvent,
  TaskPromptEvent,
  TaskQuotaEvent,
  TaskStatusUpdateEvent,
  TaskTextOutputEvent,
  TaskThinkingOutputEvent,
  TaskToolCallProgressEvent,
  TaskToolCallStartedEvent,
  TaskUnknownEvent,
} from "./types.js";

const URI = "https://docs.murmur.nexus/reference/streaming-protocol/#murmur-stream-v1";

const SUBMITTED = "TASK_STATE_SUBMITTED";
const WORKING = "TASK_STATE_WORKING";
const INPUT_REQUIRED = "TASK_STATE_INPUT_REQUIRED";
const COMPLETED = "TASK_STATE_COMPLETED";
const FAILED = "TASK_STATE_FAILED";
const CANCELED = "TASK_STATE_CANCELED";
const REJECTED = "TASK_STATE_REJECTED";

/** The JSON-RPC response one `data:` line holds, whose result is `result`. */
const rpcResult = (result: unknown) => ({ jsonrpc: "2.0", id: 1, result });

/** One SSE event: an optional id line and one data line holding a JSON-RPC response whose result is `result`. */
function sse(result: unknown, id?: number): string {
  return `${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(rpcResult(result))}\n\n`;
}

let messageSeq = 0;

/** A v1.0 status, with a ROLE_AGENT message when `text` is given. */
function wireStatus(taskId: string, state: string, text?: string): Record<string, unknown> {
  if (text === undefined) return { state };
  return {
    state,
    message: {
      messageId: `msg_${++messageSeq}`,
      contextId: "ctx_1",
      taskId,
      role: "ROLE_AGENT",
      parts: [{ mediaType: "text/plain", text }],
    },
  };
}

const task = (taskId: string, state: string, text?: string) => ({
  task: { id: taskId, contextId: "ctx_1", status: wireStatus(taskId, state, text) },
});
const statusUpdate = (taskId: string, state: string, text?: string, annotation?: Record<string, unknown>) => ({
  statusUpdate: {
    taskId,
    contextId: "ctx_1",
    status: wireStatus(taskId, state, text),
    ...(annotation ? { metadata: { [URI]: annotation } } : {}),
  },
});
const frame = (taskId: string, payload: Record<string, unknown>) => ({
  statusUpdate: { taskId, contextId: "ctx_1", status: { state: WORKING }, metadata: { [URI]: payload } },
});
const sessionFrame = (payload: Record<string, unknown>) => ({
  message: {
    messageId: `msg_${++messageSeq}`,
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

/** A JSON-RPC answer where a stream was asked for, as the capsule refuses before a stream opens. */
function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

interface Seen {
  method: string;
  params: Record<string, unknown>;
  headers: Headers;
}

/** A fetch that hands back the next of `responses` per call and records each call in `seen`. */
function scriptedFetch(responses: unknown[], seen: Seen[]): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    seen.push({ method: body.method, params: body.params, headers: new Headers(init?.headers) });
    const next = responses[seen.length - 1];
    if (next === undefined) throw new Error(`unexpected request #${seen.length}: ${body.method}`);
    return next as Response;
  }) as typeof fetch;
}

async function collect(chunks: string[]) {
  const fakeFetch = (async () => fakeResponse(chunks) as unknown as Response) as typeof fetch;
  const events: A2AEvent[] = [];
  for await (const event of streamTask("http://localhost:9999", "hi", { fetch: fakeFetch })) {
    events.push(event);
  }
  return events;
}

async function collectWatch(chunks: string[]) {
  const fakeFetch = (async () => fakeResponse(chunks) as unknown as Response) as typeof fetch;
  const events: A2AEvent[] = [];
  for await (const event of watchSession("http://localhost:9999", { fetch: fakeFetch })) events.push(event);
  return events;
}

/** Decodes one SSE event through the public `toEvent`. */
const decodeOne = (block: string) => toEvent(parseFrame(block));

const DONE = sse(statusUpdate("task-1", COMPLETED, "session ended"));

test("a statusUpdate yields a TaskStatusUpdateEvent", async () => {
  const events = await collect([sse(statusUpdate("task-1", WORKING), 1) + sse(statusUpdate("task-1", COMPLETED), 2)]);

  assert.equal(events.length, 2);
  const first = events[0] as TaskStatusUpdateEvent;
  assert.equal(first.type, "TaskStatusUpdateEvent");
  assert.equal(first.taskId, "task-1");
  assert.deepEqual(first.status, { state: "working" });
});

test("an artifact frame yields a TaskArtifactUpdateEvent", async () => {
  const events = await collect([sse(frame("task-1", { frame: "artifact", toolName: "search", content: "result text" })) + DONE]);

  const artifact = events[0] as TaskArtifactUpdateEvent;
  assert.equal(artifact.type, "TaskArtifactUpdateEvent");
  assert.equal(artifact.taskId, "task-1");
  assert.equal(artifact.artifact.tool_name, "search");
  assert.equal(artifact.artifact.content, "result text");
});

test("artifact frame with object-valued content reaches the consumer as an object", async () => {
  const events = await collect([sse(frame("task-1", { frame: "artifact", toolName: "editor", content: { count: 3, ok: true } })) + DONE]);

  const artifact = events[0] as TaskArtifactUpdateEvent;
  assert.deepEqual(artifact.artifact.content, { count: 3, ok: true });
});

test("artifact frame fields beyond tool_name/content survive in artifact.raw", async () => {
  const payload = { frame: "artifact", toolName: "shell", content: "$ ls\n", callId: "call-42", durationMs: 118 };
  const events = await collect([sse(frame("task-1", payload)) + DONE]);

  const artifact = events[0] as TaskArtifactUpdateEvent;
  assert.deepEqual(artifact.artifact.raw, payload);
  assert.equal(artifact.artifact.raw.frame, "artifact");
  assert.equal(artifact.artifact.raw.callId, "call-42");
});

test("an artifact frame's event always has final: false", async () => {
  const events = await collect([
    sse(frame("task-1", { frame: "artifact", toolName: "search", content: "result text" })) +
      sse(frame("task-1", { frame: "artifact", toolName: "search", content: "x", final: true })) +
      DONE,
  ]);

  assert.equal((events[0] as TaskArtifactUpdateEvent).final, false);
  assert.equal((events[1] as TaskArtifactUpdateEvent).final, false);
});

test("a successful tool call parses all eight artifact fields", async () => {
  const content = "<untrusted-content source=tool:bash>\n$ echo hello\nExit code: 0\nStdout:\nhello\n\nStderr:\n\n</untrusted-content>";
  const events = await collect([
    sse(
      frame("task-1", {
        frame: "artifact",
        toolName: "bash",
        content,
        fenceSource: "tool:bash",
        toolCallId: "toolu_01",
        isError: false,
        durationMs: 12,
        exitCode: 0,
        truncated: false,
      }),
    ) + DONE,
  ]);

  const artifact = (events[0] as TaskArtifactUpdateEvent).artifact;
  assert.equal(artifact.tool_name, "bash");
  assert.equal(artifact.fence_source, "tool:bash");
  assert.equal(artifact.tool_call_id, "toolu_01");
  assert.equal(artifact.is_error, false);
  assert.equal(artifact.duration_ms, 12);
  assert.equal(artifact.exit_code, 0);
  assert.equal(artifact.truncated, false);
  assert.equal(artifact.content, content);
});

test("a failed tool call parses all eight artifact fields", async () => {
  const events = await collect([
    sse(
      frame("task-1", {
        frame: "artifact",
        toolName: "jsonl-line-count",
        content:
          "<untrusted-content source=tool:jsonl-line-count>\nfailed to read '{\"data\":\"missing.jsonl\"}': No such file or directory (os error 44)\n</untrusted-content>",
        fenceSource: "tool:jsonl-line-count",
        toolCallId: "toolu_02",
        isError: true,
        durationMs: 5,
        exitCode: null,
        truncated: false,
      }),
    ) + DONE,
  ]);

  const artifact = (events[0] as TaskArtifactUpdateEvent).artifact;
  assert.equal(artifact.is_error, true);
  assert.equal(artifact.exit_code, null);
  assert.equal(artifact.duration_ms, 5);
  assert.equal(artifact.fence_source, "tool:jsonl-line-count");
  assert.equal(artifact.tool_call_id, "toolu_02");
});

test("a call that never reached a tool parses all eight artifact fields", async () => {
  const events = await collect([
    sse(
      frame("task-1", {
        frame: "artifact",
        toolName: "no-such-tool",
        content: "tool 'no-such-tool' is not declared in manifest allowlist",
        fenceSource: null,
        toolCallId: "toolu_03",
        isError: true,
        durationMs: 0,
        exitCode: null,
        truncated: false,
      }),
    ) + DONE,
  ]);

  const artifact = (events[0] as TaskArtifactUpdateEvent).artifact;
  assert.equal(artifact.fence_source, null);
  assert.equal(artifact.is_error, true);
  assert.equal(artifact.exit_code, null);
  assert.equal(artifact.duration_ms, 0);
  assert.equal(artifact.tool_call_id, "toolu_03");
});

test("a hook artifact parses all eight artifact fields", async () => {
  const events = await collect([
    sse(
      frame("task-1", {
        frame: "artifact",
        toolName: "my-hook",
        content: '{"reviewed":true}',
        fenceSource: null,
        toolCallId: null,
        isError: false,
        durationMs: null,
        exitCode: null,
        truncated: false,
      }),
    ) + DONE,
  ]);

  const artifact = (events[0] as TaskArtifactUpdateEvent).artifact;
  assert.equal(artifact.tool_call_id, null);
  assert.equal(artifact.duration_ms, null);
  assert.equal(artifact.exit_code, null);
  assert.equal(artifact.is_error, false);
  assert.equal(artifact.fence_source, null);
});

test("artifact with no fence_source key leaves it undefined, distinct from an explicit null", async () => {
  const rest = { toolCallId: null, isError: false, durationMs: null, exitCode: null, truncated: false };
  const events = await collect([
    sse(frame("task-1", { frame: "artifact", toolName: "search", content: "x", ...rest })) +
      sse(frame("task-1", { frame: "artifact", toolName: "search", content: "x", fenceSource: null, ...rest })) +
      DONE,
  ]);

  const withoutKey = (events[0] as TaskArtifactUpdateEvent).artifact.fence_source;
  const withNull = (events[1] as TaskArtifactUpdateEvent).artifact.fence_source;
  assert.equal(withoutKey, undefined);
  assert.equal(withNull, null);
  assert.notEqual(withoutKey, withNull);
});

test("artifact with no is_error or truncated keys leaves both undefined", async () => {
  const events = await collect([sse(frame("task-1", { frame: "artifact", toolName: "search", content: "x" })) + DONE]);

  const artifact = (events[0] as TaskArtifactUpdateEvent).artifact;
  assert.equal(artifact.is_error, undefined);
  assert.equal(artifact.truncated, undefined);
});

test("is_error and truncated distinguish an absent key from an explicit false", async () => {
  const events = await collect([
    sse(frame("task-1", { frame: "artifact", toolName: "search", content: "x" })) +
      sse(frame("task-1", { frame: "artifact", toolName: "search", content: "x", isError: false, truncated: false })) +
      DONE,
  ]);

  const withoutKeys = (events[0] as TaskArtifactUpdateEvent).artifact;
  const withFalse = (events[1] as TaskArtifactUpdateEvent).artifact;
  assert.equal(withoutKeys.is_error, undefined);
  assert.equal(withoutKeys.truncated, undefined);
  assert.equal(withFalse.is_error, false);
  assert.equal(withFalse.truncated, false);
  assert.notEqual(withoutKeys.is_error, withFalse.is_error);
  assert.notEqual(withoutKeys.truncated, withFalse.truncated);
});

test("unknown extra field on an artifact reaches raw but not the typed fields", async () => {
  const events = await collect([
    sse(
      frame("task-1", {
        frame: "artifact",
        toolName: "bash",
        content: "<untrusted-content source=tool:bash>\n$ echo hello\n</untrusted-content>",
        fenceSource: "tool:bash",
        toolCallId: "toolu_01",
        isError: false,
        durationMs: 12,
        exitCode: 0,
        truncated: false,
        costUsd: 0.002,
      }),
    ) + DONE,
  ]);

  const artifact = (events[0] as TaskArtifactUpdateEvent).artifact;
  assert.equal(artifact.raw.costUsd, 0.002);
  assert.equal("costUsd" in artifact, false);
  assert.equal("cost_usd" in artifact, false);
});

test("a data line that is not JSON yields a TaskUnknownEvent with raw and no data", async () => {
  const events = await collect(["id: 3\ndata: not valid json\n\n" + DONE]);

  assert.equal(events.length, 2);
  const unknown = events[0] as TaskUnknownEvent;
  assert.equal(unknown.type, "TaskUnknownEvent");
  assert.equal(unknown.eventName, undefined);
  assert.equal(unknown.id, "3");
  assert.equal(unknown.raw, "not valid json");
  assert.equal(unknown.data, undefined);
  assert.equal((events[1] as TaskStatusUpdateEvent).status.state, "completed");
});

test("a JSON-RPC error on a data line rejects with the typed refusal carrying its code", async () => {
  const line = `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "capsule crashed" } })}\n\n`;

  await assert.rejects(
    () => collect([sse(statusUpdate("task-1", WORKING), 1) + line]),
    (err: unknown) => {
      assert.ok(err instanceof A2ARefusedError);
      assert.equal(err.code, -32603);
      assert.match(err.message, /^SendStreamingMessage failed: JSON-RPC error -32603: capsule crashed/);
      return true;
    },
  );
});

test("unrecognized status state degrades to {state: 'unknown', raw} instead of throwing", async () => {
  const events = await collect([sse(statusUpdate("task-1", "TASK_STATE_AUTH_REQUIRED")) + DONE]);

  const first = events[0] as TaskStatusUpdateEvent;
  assert.deepEqual(first.status, { state: "unknown", raw: "TASK_STATE_AUTH_REQUIRED" });
  assert.equal(first.final, false);
});

test("a canceled terminal status event ends the stream cleanly instead of erroring", async () => {
  const events = await collect([sse(statusUpdate("task-1", WORKING), 1) + sse(statusUpdate("task-1", CANCELED, "task canceled"), 2)]);

  assert.equal(events.length, 2);
  const last = events[events.length - 1] as TaskStatusUpdateEvent;
  assert.deepEqual(last.status, { state: "canceled" });
  assert.equal(last.final, true);
});

test("a frame split across two chunks at the boundary is still parsed correctly", async () => {
  const full = sse(statusUpdate("task-1", WORKING), 1) + sse(statusUpdate("task-1", COMPLETED), 2);
  const splitPoint = full.indexOf("TASK_STATE_WORKING") + 5;
  const events = await collect([full.slice(0, splitPoint), full.slice(splitPoint)]);

  assert.equal(events.length, 2);
  const first = events[0] as TaskStatusUpdateEvent;
  assert.deepEqual(first.status, { state: "working" });
});

test("an unknown murmur frame yields a TaskUnknownEvent named by its frame", async () => {
  const response = rpcResult(frame("task-1", { frame: "capsule-log", level: "info", msg: "hi" }));
  const events = await collect([`id: 4\ndata: ${JSON.stringify(response)}\n\n` + DONE]);

  assert.equal(events.length, 2);
  const unknown = events[0] as TaskUnknownEvent;
  assert.equal(unknown.type, "TaskUnknownEvent");
  assert.equal(unknown.eventName, "capsule-log");
  assert.equal(unknown.id, "4");
  assert.equal(unknown.raw, JSON.stringify(response));
  assert.deepEqual(unknown.data, response);
});

test("a StreamResponse member this SDK does not read yields a TaskUnknownEvent", async () => {
  const response = rpcResult({
    artifactUpdate: { taskId: "task-1", contextId: "ctx_1", artifact: { artifactId: "other", parts: [{ text: "x" }] } },
  });
  const events = await collect([`data: ${JSON.stringify(response)}\n\n` + DONE]);

  const unknown = events[0] as TaskUnknownEvent;
  assert.equal(unknown.type, "TaskUnknownEvent");
  assert.equal(unknown.eventName, undefined);
  assert.equal(unknown.raw, JSON.stringify(response));
  assert.deepEqual(unknown.data, response);
});

const agentMessage = (taskId: string, text: string) => ({
  message: { messageId: "msg_m", contextId: "ctx_1", taskId, role: "ROLE_AGENT", parts: [{ mediaType: "text/plain", text }] },
});

test("toEvent strips the untrusted fence from a message event's text", async () => {
  const events = await collect([sse(agentMessage("task-1", "<untrusted-content source=task:event>\nhello\n</untrusted-content>")) + DONE]);

  const message = events[0] as TaskMessageEvent;
  assert.equal(message.type, "TaskMessageEvent");
  assert.equal(message.taskId, "task-1");
  assert.equal(message.text, "hello");
});

test("toEvent leaves an unfenced message event's text unchanged", async () => {
  const events = await collect([sse(agentMessage("task-1", "hello")) + DONE]);

  const message = events[0] as TaskMessageEvent;
  assert.equal(message.type, "TaskMessageEvent");
  assert.equal(message.text, "hello");
});

test("a statusUpdate's id: line is carried onto the event as id", async () => {
  const events = await collect([sse(statusUpdate("task-1", WORKING), 9) + DONE]);

  const first = events[0] as TaskStatusUpdateEvent;
  assert.equal(first.id, "9");
});

test("a completely empty frame (no name, no data) yields nothing", async () => {
  const events = await collect([":heartbeat\n\n" + DONE]);

  assert.equal(events.length, 1);
  assert.equal((events[0] as TaskStatusUpdateEvent).status.state, "completed");
});

// ── v1.0 requests ─────────────────────────────────────────────────────────────

test("streamTask posts SendStreamingMessage with A2A-Version, A2A-Extensions and a v1.0 user message", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch([fakeResponse([DONE])], seen);
  for await (const _ of streamTask("http://localhost:9999", "hello", { fetch: fetchImpl })) void _;

  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "SendStreamingMessage");
  assert.equal(seen[0].headers.get("a2a-version"), "1.0");
  assert.equal(seen[0].headers.get("a2a-extensions"), URI);
  assert.equal(seen[0].headers.get("accept"), "text/event-stream");
  const message = seen[0].params.message as Record<string, unknown>;
  assert.equal(typeof message.messageId, "string");
  assert.equal(message.role, "ROLE_USER");
  assert.deepEqual(message.parts, [{ text: "hello", mediaType: "text/plain" }]);
  assert.equal("contextId" in message, false);
});

test("streamTask puts contextId on the message when given", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch([fakeResponse([DONE])], seen);
  for await (const _ of streamTask("http://localhost:9999", "hello", { fetch: fetchImpl, contextId: "ctx_7" })) void _;

  assert.equal((seen[0].params.message as Record<string, unknown>).contextId, "ctx_7");
});

test("watchSession sends A2A-Version and A2A-Extensions", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch([fakeResponse([])], seen);
  for await (const _ of watchSession("http://localhost:9999", { fetch: fetchImpl })) void _;

  assert.equal(seen[0].headers.get("a2a-version"), "1.0");
  assert.equal(seen[0].headers.get("a2a-extensions"), URI);
  assert.equal(seen[0].headers.get("accept"), "text/event-stream");
});

// ── v1.0 standard events ──────────────────────────────────────────────────────

test("a plain stream without the extension yields the task's statuses and its answer", async () => {
  const events = await collect([
    sse(task("tsk_1", SUBMITTED)) +
      sse(statusUpdate("tsk_1", WORKING, "inference turn 1"), 1) +
      sse(answer("tsk_1", "pong"), 2) +
      sse(statusUpdate("tsk_1", COMPLETED, "session ended"), 3),
  ]);

  assert.equal(events.length, 3);
  assert.ok(!events.some((e) => e.type === "TaskUnknownEvent"));
  const [submitted, working, completed] = events as TaskStatusUpdateEvent[];
  assert.deepEqual(submitted.status, { state: "submitted" });
  assert.equal(submitted.final, false);
  assert.equal(submitted.id, undefined);
  assert.deepEqual(working.status, { state: "working" });
  assert.equal(working.id, "1");
  assert.deepEqual(completed.status, { state: "completed", response: "pong" });
  assert.equal(completed.final, true);
  assert.equal(completed.id, "3");
});

test("the opening task event yields a submitted status with no id", async () => {
  const events = await collect([sse(task("tsk_1", SUBMITTED)) + sse(statusUpdate("tsk_1", COMPLETED), 1)]);

  const first = events[0] as TaskStatusUpdateEvent;
  assert.equal(first.type, "TaskStatusUpdateEvent");
  assert.equal(first.taskId, "tsk_1");
  assert.deepEqual(first.status, { state: "submitted" });
  assert.equal(first.final, false);
  assert.equal(first.id, undefined);
});

test("the response artifact is attached to the completed status and not yielded on its own", async () => {
  const events = await collect([
    sse(statusUpdate("tsk_1", WORKING), 1) + sse(answer("tsk_1", "the answer"), 2) + sse(statusUpdate("tsk_1", COMPLETED, "session ended"), 3),
  ]);

  assert.deepEqual(
    events.map((e) => e.type),
    ["TaskStatusUpdateEvent", "TaskStatusUpdateEvent"],
  );
  assert.deepEqual((events[1] as TaskStatusUpdateEvent).status, { state: "completed", response: "the answer" });
});

test("a completed status with no response artifact before it has no response key", async () => {
  const events = await collect([sse(statusUpdate("tsk_1", COMPLETED, "session ended"), 1)]);

  assert.deepEqual((events[0] as TaskStatusUpdateEvent).status, { state: "completed" });
});

test("an empty response artifact attaches nothing", async () => {
  const events = await collect([sse(answer("tsk_1", ""), 1) + sse(statusUpdate("tsk_1", COMPLETED), 2)]);

  assert.equal(events.length, 1);
  assert.deepEqual((events[0] as TaskStatusUpdateEvent).status, { state: "completed" });
});

test("toEvent returns null for the response artifact", () => {
  assert.equal(decodeOne(sse(answer("tsk_1", "pong"), 2)), null);
});

test("an input-required status carries its prompt from status.message and sends no GetTask", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch(
    [fakeResponse([sse(statusUpdate("t1", INPUT_REQUIRED, "Which environment?"), 1) + sse(statusUpdate("t1", COMPLETED), 2)])],
    seen,
  );
  const events: A2AEvent[] = [];
  for await (const event of watchSession("http://localhost:9999", { fetch: fetchImpl })) events.push(event);

  assert.deepEqual((events[0] as TaskStatusUpdateEvent).status, { state: "input-required", prompt: "Which environment?" });
  assert.equal(seen.length, 1);
});

test("a failed status carries its reason from status.message", async () => {
  const events = await collect([sse(statusUpdate("tsk_1", FAILED, "turn budget spent"), 1)]);

  const only = events[0] as TaskStatusUpdateEvent;
  assert.deepEqual(only.status, { state: "failed", reason: "turn budget spent" });
  assert.equal(only.final, true);
});

test("final is true exactly on completed, failed, canceled and rejected", () => {
  const expected: Record<string, boolean> = {
    [SUBMITTED]: false,
    [WORKING]: false,
    [INPUT_REQUIRED]: false,
    [COMPLETED]: true,
    [FAILED]: true,
    [CANCELED]: true,
    [REJECTED]: true,
    TASK_STATE_AUTH_REQUIRED: false,
  };
  for (const [state, final] of Object.entries(expected)) {
    const event = decodeOne(sse(statusUpdate("tsk_1", state, "x"), 1)) as TaskStatusUpdateEvent;
    assert.equal(event.type, "TaskStatusUpdateEvent");
    assert.equal(event.final, final, `${state} final`);
  }
});

test("a busy rejection is one rejected task event and ends the stream", async () => {
  const events = await collect([sse(task("tsk_1", REJECTED, "task rejected: capsule is busy"))]);

  assert.equal(events.length, 1);
  const only = events[0] as TaskStatusUpdateEvent;
  assert.deepEqual(only.status, { state: "rejected", reason: "task rejected: capsule is busy" });
  assert.equal(only.final, true);
});

// ── murmur frames ─────────────────────────────────────────────────────────────

test("text and thinking frames take taskId from their carrier and final from the frame", () => {
  const text = decodeOne(sse(frame("tsk_1", { frame: "text", text: "Writing it. ", final: false }), 4)) as TaskTextOutputEvent;
  const thinking = decodeOne(sse(frame("tsk_1", { frame: "thinking", text: "Hmm.", final: true }), 5)) as TaskThinkingOutputEvent;

  assert.deepEqual(text, { type: "TaskTextOutputEvent", taskId: "tsk_1", text: "Writing it. ", final: false, id: "4" });
  assert.deepEqual(thinking, { type: "TaskThinkingOutputEvent", taskId: "tsk_1", text: "Hmm.", final: true, id: "5" });
});

test("a gap frame in a statusUpdate carrier yields SessionGapEvent", () => {
  assert.deepEqual(decodeOne(sse(frame("tsk_1", { frame: "gap", firstAvailableId: 9 }))), {
    type: "SessionGapEvent",
    firstAvailableId: 9,
  });
});

// ── streamTask past an input-required pause ───────────────────────────────────

const PAUSED_STREAM = () =>
  fakeResponse([
    sse(task("tsk_1", SUBMITTED)) +
      sse(statusUpdate("tsk_1", WORKING, "inference turn 1"), 4) +
      sse(statusUpdate("tsk_1", INPUT_REQUIRED, "Which environment?"), 5),
  ]);

const states = (events: A2AEvent[]) =>
  events.filter((e): e is TaskStatusUpdateEvent => e.type === "TaskStatusUpdateEvent").map((e) => e.status.state);

test("streamTask follows the task with SubscribeToTask after the capsule closes the stream at input-required", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch(
    [
      PAUSED_STREAM(),
      fakeResponse([
        sse(task("tsk_1", WORKING)) +
          sse(statusUpdate("tsk_1", WORKING, "resumed"), 6) +
          sse(answer("tsk_1", "staging"), 7) +
          sse(statusUpdate("tsk_1", COMPLETED, "session ended"), 8),
      ]),
    ],
    seen,
  );
  const events: A2AEvent[] = [];
  for await (const event of streamTask("http://localhost:9999", "deploy", { fetch: fetchImpl })) events.push(event);

  assert.equal(seen.length, 2);
  assert.equal(seen[1].method, "SubscribeToTask");
  assert.deepEqual(seen[1].params, { id: "tsk_1" });
  assert.equal(seen[1].headers.get("last-event-id"), "5");
  assert.equal(seen[1].headers.get("a2a-version"), "1.0");
  assert.equal(seen[1].headers.get("a2a-extensions"), URI);

  assert.deepEqual(states(events), ["submitted", "working", "input-required", "working", "completed"]);
  const paused = events[2] as TaskStatusUpdateEvent;
  assert.deepEqual(paused.status, { state: "input-required", prompt: "Which environment?" });
  const resumed = events[3] as TaskStatusUpdateEvent;
  assert.equal(resumed.id, "6", "the subscription's opening task event is not yielded");
  const completed = events.at(-1) as TaskStatusUpdateEvent;
  assert.deepEqual(completed.status, { state: "completed", response: "staging" });
  assert.equal(completed.final, true);
});

test("a further input-required on the subscription does not end streamTask", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch(
    [
      PAUSED_STREAM(),
      fakeResponse([
        sse(task("tsk_1", INPUT_REQUIRED, "Which environment?")) +
          sse(statusUpdate("tsk_1", WORKING, "resumed"), 6) +
          sse(statusUpdate("tsk_1", INPUT_REQUIRED, "Which region?"), 7) +
          sse(statusUpdate("tsk_1", WORKING, "resumed"), 8) +
          sse(statusUpdate("tsk_1", COMPLETED, "session ended"), 9),
      ]),
    ],
    seen,
  );
  const events: A2AEvent[] = [];
  for await (const event of streamTask("http://localhost:9999", "deploy", { fetch: fetchImpl })) events.push(event);

  assert.equal(seen.length, 2);
  assert.deepEqual(states(events), ["submitted", "working", "input-required", "working", "input-required", "working", "completed"]);
});

test("streamTask opens no subscription when the caller stops at input-required", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch([PAUSED_STREAM(), fakeResponse([DONE])], seen);
  for await (const event of streamTask("http://localhost:9999", "deploy", { fetch: fetchImpl })) {
    if (event.type === "TaskStatusUpdateEvent" && event.status.state === "input-required") break;
  }

  assert.equal(seen.length, 1);
});

test("streamTask reads the task from GetTask when the subscription is refused because the task ended", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch(
    [
      PAUSED_STREAM(),
      jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32004,
          message: "task has ended",
          data: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "UNSUPPORTED_OPERATION",
              domain: "a2a-protocol.org",
              metadata: { taskId: "tsk_1", state: "TASK_STATE_COMPLETED" },
            },
          ],
        },
      }),
      jsonResponse({
        jsonrpc: "2.0",
        id: 2,
        result: {
          id: "tsk_1",
          contextId: "ctx_1",
          status: { state: "TASK_STATE_COMPLETED" },
          artifacts: [{ artifactId: "response", name: "response", parts: [{ text: "done" }] }],
        },
      }),
    ],
    seen,
  );
  const events: A2AEvent[] = [];
  for await (const event of streamTask("http://localhost:9999", "deploy", { fetch: fetchImpl })) events.push(event);

  assert.equal(seen.length, 3);
  assert.equal(seen[1].method, "SubscribeToTask");
  assert.equal(seen[2].method, "GetTask");
  assert.deepEqual(seen[2].params, { id: "tsk_1" });
  assert.deepEqual(events.at(-1), {
    type: "TaskStatusUpdateEvent",
    taskId: "tsk_1",
    status: { state: "completed", response: "done" },
    final: true,
  });
});

test("streamTask rejects with the typed error when the subscription is refused for another reason", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch(
    [PAUSED_STREAM(), jsonResponse({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "task not found" } })],
    seen,
  );
  const events: A2AEvent[] = [];
  await assert.rejects(
    async () => {
      for await (const event of streamTask("http://localhost:9999", "deploy", { fetch: fetchImpl })) events.push(event);
    },
    (err: unknown) => {
      assert.ok(err instanceof A2ATaskNotFoundError);
      assert.match(err.message, /^SubscribeToTask failed: JSON-RPC error -32001/);
      return true;
    },
  );
  assert.equal(seen.length, 2);
  assert.equal(events.length, 3);
});

test("a stream that ends without a terminal status or a pause ends streamTask without a subscription", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch(
    [fakeResponse([sse(task("tsk_1", SUBMITTED)) + sse(statusUpdate("tsk_1", WORKING), 1)]), fakeResponse([DONE])],
    seen,
  );
  const events: A2AEvent[] = [];
  for await (const event of streamTask("http://localhost:9999", "deploy", { fetch: fetchImpl })) events.push(event);

  assert.equal(seen.length, 1);
  assert.deepEqual(states(events), ["submitted", "working"]);
});

// ── streamTask after a lag-ended pause ────────────────────────────────────────

const LAG_ENDED_STREAM = () =>
  fakeResponse([
    sse(task("tsk_1", SUBMITTED)) +
      sse(statusUpdate("tsk_1", WORKING, "inference turn 1"), 4) +
      sse(frame("tsk_1", { frame: "text", text: "Checking. ", final: false }), 5) +
      sse(sessionFrame({ frame: "lagged", missed: 3 })) +
      sse(statusUpdate("tsk_1", INPUT_REQUIRED, "Which environment?")),
  ]);

/** A replay holding the lost text, a turn, the numbered original of the pause, then the rest of the task. */
const LAG_REPLAY = () =>
  fakeResponse([
    sse(task("tsk_1", INPUT_REQUIRED, "Which environment?")) +
      sse(frame("tsk_1", { frame: "text", text: "Lost text. ", final: false }), 6) +
      sse(statusUpdate("tsk_1", WORKING, "inference turn 2"), 7) +
      sse(statusUpdate("tsk_1", INPUT_REQUIRED, "Which environment?"), 8) +
      sse(statusUpdate("tsk_1", WORKING, "resumed"), 9) +
      sse(answer("tsk_1", "staging"), 10) +
      sse(statusUpdate("tsk_1", COMPLETED, "session ended"), 11),
  ]);

async function streamAll(responses: unknown[], seen: Seen[]): Promise<A2AEvent[]> {
  const events: A2AEvent[] = [];
  for await (const event of streamTask("http://localhost:9999", "deploy", { fetch: scriptedFetch(responses, seen) })) {
    events.push(event);
  }
  return events;
}

const pauses = (events: A2AEvent[]) =>
  events.filter(
    (e): e is TaskStatusUpdateEvent => e.type === "TaskStatusUpdateEvent" && e.status.state === "input-required",
  );

const idOf = (e: A2AEvent) => ("id" in e ? e.id : undefined);

test("a lag-ended pause is yielded once when the subscription replays its numbered original", async () => {
  const seen: Seen[] = [];
  const events = await streamAll([LAG_ENDED_STREAM(), LAG_REPLAY()], seen);

  assert.equal(seen[1].method, "SubscribeToTask");
  assert.equal(seen[1].headers.get("last-event-id"), "5");
  assert.deepEqual(states(events), ["submitted", "working", "input-required", "working", "completed"]);

  const paused = pauses(events);
  assert.equal(paused.length, 1);
  assert.equal(paused[0].id, undefined);
  assert.deepEqual(paused[0].status, { state: "input-required", prompt: "Which environment?" });

  for (const id of ["6", "7", "8"]) assert.ok(!events.some((e) => idOf(e) === id), `event ${id} is not yielded`);

  assert.deepEqual(
    events.map((e) => [e.type, idOf(e)]),
    [
      ["TaskStatusUpdateEvent", undefined],
      ["TaskStatusUpdateEvent", "4"],
      ["TaskTextOutputEvent", "5"],
      ["SessionLaggedEvent", undefined],
      ["TaskStatusUpdateEvent", undefined],
      ["TaskStatusUpdateEvent", "9"],
      ["TaskStatusUpdateEvent", "11"],
    ],
  );
  const completed = events.at(-1) as TaskStatusUpdateEvent;
  assert.equal(completed.final, true);
  assert.deepEqual(completed.status, { state: "completed", response: "staging" });
});

test("a caller that responds at every input-required responds once across a lag-ended pause", async () => {
  const seen: Seen[] = [];
  let responses = 0;
  for await (const event of streamTask("http://localhost:9999", "deploy", {
    fetch: scriptedFetch([LAG_ENDED_STREAM(), LAG_REPLAY()], seen),
  })) {
    if (event.type === "TaskStatusUpdateEvent" && event.status.state === "input-required") responses++;
  }

  assert.equal(responses, 1);
});

test("a later pause after a lag-ended pause is still yielded", async () => {
  const seen: Seen[] = [];
  const events = await streamAll(
    [
      LAG_ENDED_STREAM(),
      fakeResponse([
        sse(task("tsk_1", INPUT_REQUIRED, "Which environment?")) +
          sse(frame("tsk_1", { frame: "text", text: "Lost text. ", final: false }), 6) +
          sse(statusUpdate("tsk_1", INPUT_REQUIRED, "Which environment?"), 7) +
          sse(statusUpdate("tsk_1", WORKING, "resumed"), 8) +
          sse(statusUpdate("tsk_1", INPUT_REQUIRED, "Which region?"), 9) +
          sse(statusUpdate("tsk_1", WORKING, "resumed"), 10) +
          sse(statusUpdate("tsk_1", COMPLETED, "session ended"), 11),
      ]),
    ],
    seen,
  );

  assert.deepEqual(states(events), ["submitted", "working", "input-required", "working", "input-required", "working", "completed"]);
  assert.deepEqual(
    pauses(events).map((e) => (e.status.state === "input-required" ? e.status.prompt : undefined)),
    ["Which environment?", "Which region?"],
  );
});

test("a gap on the subscription stops the skip, so nothing after it is dropped", async () => {
  const seen: Seen[] = [];
  const events = await streamAll(
    [
      LAG_ENDED_STREAM(),
      fakeResponse([
        sse(task("tsk_1", INPUT_REQUIRED, "Which environment?")) +
          sse(frame("tsk_1", { frame: "gap", firstAvailableId: 7 })) +
          sse(statusUpdate("tsk_1", WORKING, "inference turn 2"), 7) +
          sse(statusUpdate("tsk_1", INPUT_REQUIRED, "Which environment?"), 8) +
          sse(statusUpdate("tsk_1", WORKING, "resumed"), 9) +
          sse(statusUpdate("tsk_1", COMPLETED, "session ended"), 10),
      ]),
    ],
    seen,
  );

  assert.ok(events.some((e) => e.type === "SessionGapEvent" && e.firstAvailableId === 7));
  assert.deepEqual(states(events), ["submitted", "working", "input-required", "working", "input-required", "working", "completed"]);
});

test("a terminal status in the replay after a lag-ended pause is yielded, not skipped", async () => {
  const seen: Seen[] = [];
  const events = await streamAll(
    [
      LAG_ENDED_STREAM(),
      fakeResponse([
        sse(task("tsk_1", COMPLETED, "session ended")) +
          sse(frame("tsk_1", { frame: "text", text: "Lost text. ", final: false }), 6) +
          sse(statusUpdate("tsk_1", COMPLETED, "session ended"), 7),
      ]),
    ],
    seen,
  );

  assert.ok(!events.some((e) => idOf(e) === "6"), "the lost text frame is not yielded");
  const last = events.at(-1) as TaskStatusUpdateEvent;
  assert.equal(last.type, "TaskStatusUpdateEvent");
  assert.equal(last.status.state, "completed");
  assert.equal(last.id, "7");
  assert.equal(last.final, true);
  assert.deepEqual(states(events), ["submitted", "working", "input-required", "completed"]);
});

test("a lag-ended pause with no numbered event before it sends no last-event-id and drops nothing", async () => {
  const seen: Seen[] = [];
  const events = await streamAll(
    [
      fakeResponse([
        sse(task("tsk_1", SUBMITTED)) +
          sse(sessionFrame({ frame: "lagged", missed: 40 })) +
          sse(statusUpdate("tsk_1", INPUT_REQUIRED, "Which environment?")),
      ]),
      fakeResponse([
        sse(task("tsk_1", INPUT_REQUIRED, "Which environment?")) +
          sse(statusUpdate("tsk_1", WORKING, "resumed"), 9) +
          sse(statusUpdate("tsk_1", COMPLETED, "session ended"), 10),
      ]),
    ],
    seen,
  );

  assert.equal(seen[1].headers.get("last-event-id"), null);
  assert.deepEqual(states(events), ["submitted", "input-required", "working", "completed"]);
});

test("a numbered pause drops nothing from the subscription", async () => {
  const seen: Seen[] = [];
  const events = await streamAll(
    [
      PAUSED_STREAM(),
      fakeResponse([
        sse(task("tsk_1", INPUT_REQUIRED, "Which environment?")) +
          sse(frame("tsk_1", { frame: "text", text: "Next. ", final: false }), 6) +
          sse(statusUpdate("tsk_1", WORKING, "resumed"), 7) +
          sse(statusUpdate("tsk_1", COMPLETED, "session ended"), 8),
      ]),
    ],
    seen,
  );

  assert.ok(events.some((e) => e.type === "TaskTextOutputEvent" && e.id === "6"));
  assert.equal(seen[1].headers.get("last-event-id"), "5");
});

test("streamTask sends no configuration on SendStreamingMessage", async () => {
  const seen: Seen[] = [];
  await streamAll([PAUSED_STREAM(), fakeResponse([DONE])], seen);

  assert.equal(seen[0].method, "SendStreamingMessage");
  assert.equal("configuration" in seen[0].params, false);
});

// ── refusals before a stream opens ────────────────────────────────────────────

test("a JSON-RPC refusal before the stream opens rejects with the typed refusal", async () => {
  const fetchImpl = (async () =>
    jsonResponse({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32009,
        message: "unsupported A2A version",
        data: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "VERSION_NOT_SUPPORTED",
            domain: "a2a-protocol.org",
            metadata: { supportedVersions: "1.0" },
          },
        ],
      },
    })) as typeof fetch;

  await assert.rejects(
    async () => {
      for await (const _ of streamTask("http://localhost:9999", "hi", { fetch: fetchImpl })) void _;
    },
    (err: unknown) => {
      assert.ok(err instanceof A2AVersionNotSupportedError);
      assert.equal(err.code, -32009);
      assert.deepEqual(err.supportedVersions, ["1.0"]);
      assert.match(err.message, /^SendStreamingMessage failed: JSON-RPC error -32009/);
      return true;
    },
  );
});

test("a retired 0.3 method answered -32601 rejects watchSession with A2ARefusedError", async () => {
  const fetchImpl = (async () =>
    jsonResponse({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not found" } })) as typeof fetch;

  await assert.rejects(
    async () => {
      for await (const _ of watchSession("http://localhost:9999", { fetch: fetchImpl })) void _;
    },
    (err: unknown) => {
      assert.ok(err instanceof A2ARefusedError);
      assert.equal(Object.getPrototypeOf(err), A2ARefusedError.prototype, "a plain A2ARefusedError, not a subclass");
      assert.equal(err.code, -32601);
      assert.match(err.message, /^murmur\.WatchSession failed: JSON-RPC error -32601/);
      return true;
    },
  );
});

test("a JSON body with no error where a stream was expected is A2AProtocolError", async () => {
  const fetchImpl = (async () => jsonResponse({ jsonrpc: "2.0", id: 1, result: {} })) as typeof fetch;

  await assert.rejects(
    async () => {
      for await (const _ of streamTask("http://localhost:9999", "hi", { fetch: fetchImpl })) void _;
    },
    (err: unknown) => {
      assert.ok(err instanceof A2AProtocolError);
      assert.match(err.message, /^streamTask: expected an event stream, got a JSON body/);
      return true;
    },
  );
});

test("a 0.3-era event: status frame decodes as a TaskUnknownEvent", () => {
  const data = '{"id":"task-1","status":{"state":"working","message":""},"final":false}';
  const event = decodeOne(`event: status\ndata: ${data}\n\n`) as TaskUnknownEvent;

  assert.equal(event.type, "TaskUnknownEvent");
  assert.equal(event.eventName, "status");
  assert.equal(event.raw, data);
  assert.deepEqual(event.data, JSON.parse(data));
});

// The tests below need a real socket rather than a fake `fetch`: the bug they
// guard against is that the signal handed to `fetch` tears down the response
// body, which only a real fetch/undici stream reproduces.

/** Runs `handler` as an SSE endpoint on a loopback port and passes its URL to `body`. */
async function withSseServer(
  handler: (write: (chunk: string) => void, end: () => void) => () => void,
  body: (url: string) => Promise<void>,
): Promise<void> {
  let stop = () => {};
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders();
    stop = handler(
      (chunk) => res.write(chunk),
      () => res.end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");
  try {
    await body(`http://127.0.0.1:${address.port}/`);
  } finally {
    stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Emits `text` frames every `everyMs`, then a final `completed` status after `count` of them. */
function textThenComplete(count: number, everyMs: number) {
  return (write: (chunk: string) => void, end: () => void) => {
    let n = 0;
    const timer = setInterval(() => {
      if (++n <= count) {
        write(sse(frame("task-1", { frame: "text", text: `chunk ${n}`, final: false }), n));
        return;
      }
      clearInterval(timer);
      write(DONE);
      end();
    }, everyMs);
    return () => clearInterval(timer);
  };
}

test("a stream still producing events past timeoutMs runs to completion", async () => {
  // timeoutMs bounds only the wait for headers. Before that was true, this task
  // — like any agent turn longer than the default 30s — died mid-stream.
  await withSseServer(textThenComplete(100, 30), async (url) => {
    const events = [];
    for await (const event of streamTask(url, "hi", { timeoutMs: 2000 })) events.push(event);
    assert.equal(events.length, 101);
    assert.equal((events.at(-1) as TaskStatusUpdateEvent).status.state, "completed");
  });
});

test("heartbeat comments keep an otherwise silent stream alive past idleTimeoutMs", async () => {
  const heartbeatsThenComplete = (write: (chunk: string) => void, end: () => void) => {
    let n = 0;
    const timer = setInterval(() => {
      if (++n <= 8) {
        write(":heartbeat\n\n");
        return;
      }
      clearInterval(timer);
      write(DONE);
      end();
    }, 30);
    return () => clearInterval(timer);
  };

  await withSseServer(heartbeatsThenComplete, async (url) => {
    const events = [];
    for await (const event of streamTask(url, "hi", { idleTimeoutMs: 150 })) events.push(event);
    assert.equal(events.length, 1);
    assert.equal((events[0] as TaskStatusUpdateEvent).status.state, "completed");
  });
});

test("silence longer than idleTimeoutMs aborts an open stream with A2AAbortError", async () => {
  const oneEventThenSilence = (write: (chunk: string) => void) => {
    write(sse(frame("task-1", { frame: "text", text: "hello", final: false }), 1));
    return () => {};
  };

  await withSseServer(oneEventThenSilence, async (url) => {
    const events = [];
    await assert.rejects(
      async () => {
        for await (const event of streamTask(url, "hi", { idleTimeoutMs: 100 })) events.push(event);
      },
      (err: unknown) => {
        assert.ok(err instanceof A2AAbortError);
        assert.match(err.message, /no data received for 100ms/);
        return true;
      },
    );
    assert.equal(events.length, 1);
  });
});

test("a caller signal aborted mid-stream ends it with A2AAbortError", async () => {
  await withSseServer(textThenComplete(100, 20), async (url) => {
    const controller = new AbortController();
    const events = [];
    await assert.rejects(
      async () => {
        for await (const event of streamTask(url, "hi", { signal: controller.signal })) {
          events.push(event);
          if (events.length === 2) controller.abort();
        }
      },
      (err: unknown) => {
        assert.ok(err instanceof A2AAbortError);
        assert.match(err.message, /cancelled by caller/);
        return true;
      },
    );
  });
});

// ── watchSession ──────────────────────────────────────────────────────────────
//
// The capsule's event feed is session-wide. `SendStreamingMessage` follows only
// the task it creates, so following more than one task means using the
// observer endpoint instead.

const ACK = sse(sessionFrame({ frame: "connection-ack", role: "observer", conversationMode: "interactive" }));

test("a watch stays open across a task's final event", async () => {
  const events = await collectWatch([
    ACK + sse(statusUpdate("t1", COMPLETED, "session ended"), 1) + sse(statusUpdate("t2", WORKING), 2),
  ]);

  // streamTask would have stopped at the first final and never seen t2.
  assert.equal(events.length, 3);
  assert.equal(events[0].type, "SessionAckEvent");
  assert.equal((events[2] as TaskStatusUpdateEvent).taskId, "t2");
});

test("connection-ack carries the capsule's conversation mode", async () => {
  const events = await collectWatch([ACK]);
  assert.deepEqual(events[0], { type: "SessionAckEvent", role: "observer", conversationMode: "interactive" });
});

test("a gap event reports what the capsule could no longer replay", async () => {
  const events = await collectWatch([sse(sessionFrame({ frame: "gap", firstAvailableId: 42 }))]);
  assert.deepEqual(events[0], { type: "SessionGapEvent", firstAvailableId: 42 });
});

test("a lagged event reports the connection's own missed-frame count", async () => {
  const events = await collectWatch([sse(sessionFrame({ frame: "lagged", missed: 7 }))]);
  assert.deepEqual(events[0], { type: "SessionLaggedEvent", missed: 7 });
});

test("lagged and gap carry different facts and are never confused", async () => {
  const events = await collectWatch([
    sse(sessionFrame({ frame: "lagged", missed: 3 })),
    sse(sessionFrame({ frame: "gap", firstAvailableId: 42 })),
  ]);
  assert.deepEqual(events, [
    { type: "SessionLaggedEvent", missed: 3 },
    { type: "SessionGapEvent", firstAvailableId: 42 },
  ]);
});

test("a lagged frame is no longer reported as an unknown event", async () => {
  const events = await collectWatch([sse(sessionFrame({ frame: "lagged", missed: 1 }))]);
  assert.notEqual(events[0].type, "TaskUnknownEvent");
  assert.deepEqual(events[0], { type: "SessionLaggedEvent", missed: 1 });
});

test("a capsule-closed frame surfaces as CapsuleClosedEvent", async () => {
  const events = await collectWatch([sse(sessionFrame({ frame: "capsule-closed" }))]);
  assert.deepEqual(events[0], { type: "CapsuleClosedEvent" });
});

test("lastEventId is sent as the Last-Event-ID header so a resumed watch replays", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch([fakeResponse([])], seen);

  for await (const _ of watchSession("http://localhost:9999", { fetch: fetchImpl, lastEventId: "17" })) { /* drain */ }
  assert.equal(seen[0].headers.get("last-event-id"), "17");
});

test("watchSession posts murmur.WatchSession and submits no task", async () => {
  const seen: Seen[] = [];
  const fetchImpl = scriptedFetch([fakeResponse([])], seen);

  for await (const _ of watchSession("http://localhost:9999", { fetch: fetchImpl })) { /* drain */ }
  assert.equal(seen[0].method, "murmur.WatchSession");
  assert.deepEqual(seen[0].params, {});
});

test("a watch has no idle timeout by default", async () => {
  // A stream that opens and then stays silent must not be torn down: silence
  // means an idle capsule, not a dead connection.
  await withSseServer(
    (write) => {
      write(ACK);
      return () => {};
    },
    async (url) => {
      const events: unknown[] = [];
      const controller = new AbortController();
      const done = (async () => {
        for await (const event of watchSession(url, { signal: controller.signal })) events.push(event);
      })().catch(() => {});
      try {
        // Wait for the first event, then for longer than any idle bound would take.
        for (let i = 0; i < 100 && events.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
        await new Promise((r) => setTimeout(r, 250));
        assert.equal(events.length, 1, "still open, holding the one event it got");
      } finally {
        // Aborting even on failure: server.close() waits for this connection.
        controller.abort();
        await done;
      }
    },
  );
});

// ── tool-call-started / tool-call-progress ────────────────────────────────────

const STARTED_FRAME = sse(frame("task_1", { frame: "tool-call-started", toolCallId: "call_1", toolName: "write_file" }), 7);
const PROGRESS_FRAME = sse(frame("task_1", { frame: "tool-call-progress", toolCallId: "call_1", inputBytes: 3172 }), 8);
const FINAL_STATUS = sse(statusUpdate("task_1", COMPLETED, "session ended"), 9);

test("a tool-call-started frame yields a TaskToolCallStartedEvent", async () => {
  const events = await collect([STARTED_FRAME]);
  const e = events[0] as TaskToolCallStartedEvent;
  assert.equal(e.type, "TaskToolCallStartedEvent");
  assert.equal(e.taskId, "task_1");
  assert.equal(e.toolCallId, "call_1");
  assert.equal(e.toolName, "write_file");
  assert.equal(e.id, "7");
});

test("a tool-call-progress frame yields a TaskToolCallProgressEvent", async () => {
  const events = await collect([PROGRESS_FRAME]);
  const e = events[0] as TaskToolCallProgressEvent;
  assert.equal(e.type, "TaskToolCallProgressEvent");
  assert.equal(e.taskId, "task_1");
  assert.equal(e.toolCallId, "call_1");
  assert.equal(e.inputBytes, 3172);
  assert.equal(typeof e.inputBytes, "number");
  assert.equal(e.id, "8");
});

test("a replayed tool-call frame keeps its id: line", async () => {
  const events = await collect([STARTED_FRAME + PROGRESS_FRAME + FINAL_STATUS]);
  assert.equal(events.length, 3);
  assert.equal((events[0] as TaskToolCallStartedEvent).id, "7");
  assert.equal((events[1] as TaskToolCallProgressEvent).id, "8");
  assert.ok(!events.some((e) => e.type === "TaskUnknownEvent"));

  const noId = await collect([sse(frame("task_1", { frame: "tool-call-started", toolCallId: "call_1", toolName: "write_file" }))]);
  assert.equal(noId[0].type, "TaskToolCallStartedEvent");
  assert.equal((noId[0] as TaskToolCallStartedEvent).id, undefined);
});

test("a tool-call-progress frame with input_bytes 0 is accepted", async () => {
  const events = await collect([sse(frame("task_1", { frame: "tool-call-progress", toolCallId: "call_1", inputBytes: 0 }), 9)]);
  assert.equal(events[0].type, "TaskToolCallProgressEvent");
  assert.equal((events[0] as TaskToolCallProgressEvent).inputBytes, 0);
});

test("tool-call frames are not reported as unknown events", async () => {
  const events = await collect([STARTED_FRAME + PROGRESS_FRAME]);
  assert.deepEqual(
    events.map((e) => e.type),
    ["TaskToolCallStartedEvent", "TaskToolCallProgressEvent"],
  );
});

/** Asserts that a frame carrying `payload` decodes as a TaskUnknownEvent named by its frame. */
async function assertMalformed(payload: Record<string, unknown>) {
  const response = rpcResult(frame("task_1", payload));
  const events = await collect([sse(frame("task_1", payload), 3)]);
  assert.equal(events.length, 1);
  const e = events[0] as TaskUnknownEvent;
  assert.equal(e.type, "TaskUnknownEvent");
  assert.equal(e.eventName, payload.frame);
  assert.equal(e.id, "3");
  assert.equal(e.raw, JSON.stringify(response));
  assert.deepEqual(e.data, response);
}

test("a tool-call-started frame with no tool_call_id is a TaskUnknownEvent", async () => {
  await assertMalformed({ frame: "tool-call-started", toolName: "write_file" });
});

test("a tool-call-started frame with no tool_name is a TaskUnknownEvent", async () => {
  await assertMalformed({ frame: "tool-call-started", toolCallId: "call_1" });
});

test("a tool-call-started frame with an empty tool_call_id is a TaskUnknownEvent", async () => {
  await assertMalformed({ frame: "tool-call-started", toolCallId: "", toolName: "write_file" });
});

test("a tool-call-started frame with a numeric tool_call_id is a TaskUnknownEvent", async () => {
  await assertMalformed({ frame: "tool-call-started", toolCallId: 5, toolName: "write_file" });
});

test("a tool-call-progress frame with no tool_call_id is a TaskUnknownEvent", async () => {
  await assertMalformed({ frame: "tool-call-progress", inputBytes: 10 });
});

test("a tool-call-progress frame with no input_bytes is a TaskUnknownEvent", async () => {
  await assertMalformed({ frame: "tool-call-progress", toolCallId: "call_1" });
});

test("a tool-call-progress frame with a non-integer or negative input_bytes is a TaskUnknownEvent", async () => {
  for (const bad of [-1, 1.5, "12"]) {
    await assertMalformed({ frame: "tool-call-progress", toolCallId: "call_1", inputBytes: bad });
  }
});

test("a tool-call-started frame whose data is JSON null is a TaskUnknownEvent", async () => {
  await assertMalformed({ frame: "tool-call-started" });
});

test("a tool-call-started frame with no progress frames is a complete call report", async () => {
  const artifact = sse(frame("task_1", { frame: "artifact", toolName: "write_file", content: "ok", toolCallId: "call_1" }), 8);
  const events = await collect([STARTED_FRAME + artifact + FINAL_STATUS]);
  assert.deepEqual(
    events.map((e) => e.type),
    ["TaskToolCallStartedEvent", "TaskArtifactUpdateEvent", "TaskStatusUpdateEvent"],
  );
  assert.equal((events[1] as TaskArtifactUpdateEvent).artifact.tool_call_id, (events[0] as TaskToolCallStartedEvent).toolCallId);
});

test("a tool-call-progress frame on watchSession yields its event", async () => {
  const events = await collectWatch([PROGRESS_FRAME, sse(sessionFrame({ frame: "capsule-closed" }))]);
  assert.equal(events[0].type, "TaskToolCallProgressEvent");
  assert.equal((events[0] as TaskToolCallProgressEvent).inputBytes, 3172);
});

// ── quota / suggested-prompt ──────────────────────────────────────────────────

const QUOTA_PAYLOAD = {
  frame: "quota",
  windows: [
    { name: "five-hour", used: 0.42, resetsAtMs: 1793491200000, windowMinutes: 300, state: "ok" },
    { name: "seven-day", used: 0.1 },
  ],
};
const QUOTA_FRAME = sse(frame("task_1", QUOTA_PAYLOAD), 11);
const SUGGESTED_FRAME = sse(frame("task_1", { frame: "suggested-prompt", text: "Run the test suite" }), 12);

/** The windows of the one TaskQuotaEvent a quota frame carrying `windows` decodes to. */
async function quotaWindows(windows: unknown[]) {
  const events = await collect([sse(frame("task_1", { frame: "quota", windows }), 4)]);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "TaskQuotaEvent");
  return (events[0] as TaskQuotaEvent).windows;
}

test("the documented quota frame yields a TaskQuotaEvent with both windows", async () => {
  const events = await collect([QUOTA_FRAME]);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    type: "TaskQuotaEvent",
    taskId: "task_1",
    windows: [
      { name: "five-hour", used: 0.42, resetsAtMs: 1793491200000, windowMinutes: 300, state: "ok" },
      { name: "seven-day", used: 0.1 },
    ],
    id: "11",
  });
});

test("a quota window missing optional keys keeps only the keys it was sent", async () => {
  const windows = await quotaWindows([{ name: "seven-day" }, { name: "five-hour", state: "warning" }]);
  assert.deepEqual(windows, [{ name: "seven-day" }, { name: "five-hour", state: "warning" }]);
  assert.deepEqual(Object.keys(windows[0]), ["name"]);
});

test("a quota window's wrong-typed used is dropped and the window kept", async () => {
  for (const bad of ["0.4", null, true]) {
    const windows = await quotaWindows([{ name: "five-hour", used: bad, windowMinutes: 300 }]);
    assert.deepEqual(windows, [{ name: "five-hour", windowMinutes: 300 }], `used ${JSON.stringify(bad)} should be dropped`);
  }

  const block = `id: 4\ndata: {"jsonrpc":"2.0","id":1,"result":{"statusUpdate":{"taskId":"task_1","contextId":"ctx_1","status":{"state":"TASK_STATE_WORKING"},"metadata":{"${URI}":{"frame":"quota","windows":[{"name":"five-hour","used":1e400}]}}}}}\n\n`;
  const events = await collect([block]);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "TaskQuotaEvent");
  assert.deepEqual((events[0] as TaskQuotaEvent).windows, [{ name: "five-hour" }]);
});

test("a quota window's wrong-typed resetsAtMs, windowMinutes and state are dropped and the window kept", async () => {
  for (const key of ["resetsAtMs", "windowMinutes"]) {
    for (const bad of [-1, 1.5, "300"]) {
      const [w] = await quotaWindows([{ name: "five-hour", used: 0.42, [key]: bad }]);
      assert.deepEqual(w, { name: "five-hour", used: 0.42 });
      assert.equal(key in w, false, `${key} ${JSON.stringify(bad)} should be dropped`);
    }
  }
  for (const bad of [3, null]) {
    const [w] = await quotaWindows([{ name: "five-hour", used: 0.42, state: bad }]);
    assert.deepEqual(w, { name: "five-hour", used: 0.42 });
    assert.equal("state" in w, false, `state ${JSON.stringify(bad)} should be dropped`);
  }
});

test("a quota frame with empty, non-array or missing windows is a TaskUnknownEvent", async () => {
  await assertMalformed({ frame: "quota", windows: [] });
  await assertMalformed({ frame: "quota", windows: {} });
  await assertMalformed({ frame: "quota", windows: "five-hour" });
  await assertMalformed({ frame: "quota" });
});

test("a quota frame with a window lacking a non-empty string name is a TaskUnknownEvent", async () => {
  const bad: unknown[][] = [
    [{ used: 0.1 }],
    [{ name: "", used: 0.1 }],
    [{ name: 5 }],
    [{ name: "five-hour" }, { used: 0.1 }],
    [null],
    ["five-hour"],
    [["five-hour"]],
  ];
  for (const windows of bad) await assertMalformed({ frame: "quota", windows });
});

test("the documented suggested-prompt frame yields a TaskSuggestedPromptEvent", async () => {
  const events = await collect([SUGGESTED_FRAME]);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "TaskSuggestedPromptEvent", taskId: "task_1", text: "Run the test suite", id: "12" });
});

test("a suggested-prompt frame without non-empty string text is a TaskUnknownEvent", async () => {
  await assertMalformed({ frame: "suggested-prompt" });
  await assertMalformed({ frame: "suggested-prompt", text: 7 });
  await assertMalformed({ frame: "suggested-prompt", text: null });
  await assertMalformed({ frame: "suggested-prompt", text: "" });
});

test("quota and suggested-prompt frames take taskId from their carrier and do not end streamTask", async () => {
  const events = await collect([QUOTA_FRAME + SUGGESTED_FRAME + sse(statusUpdate("task_1", COMPLETED), 13)]);
  assert.deepEqual(
    events.map((e) => e.type),
    ["TaskQuotaEvent", "TaskSuggestedPromptEvent", "TaskStatusUpdateEvent"],
  );
  assert.deepEqual(
    events.map((e) => "final" in e && e.final === true),
    [false, false, true],
  );

  const other = decodeOne(sse(frame("other_task", QUOTA_PAYLOAD))) as TaskQuotaEvent;
  assert.equal(other.type, "TaskQuotaEvent");
  assert.equal(other.taskId, "other_task");
  assert.equal(other.id, undefined);
});

test("quota and suggested-prompt frames decode on watchSession", async () => {
  const events = await collectWatch([QUOTA_FRAME, SUGGESTED_FRAME, sse(sessionFrame({ frame: "capsule-closed" }))]);
  assert.deepEqual(
    events.map((e) => e.type),
    ["TaskQuotaEvent", "TaskSuggestedPromptEvent", "CapsuleClosedEvent"],
  );
});

test("an http capsule stream without task-prompt, quota or suggested-prompt frames decodes as before", async () => {
  const events = await collect([
    sse(task("task_1", SUBMITTED), 1) +
      sse(statusUpdate("task_1", WORKING, "inference turn 1"), 2) +
      sse(frame("task_1", { frame: "text", text: "Writing the file.", final: false }), 3) +
      STARTED_FRAME +
      sse(frame("task_1", { frame: "artifact", toolName: "write_file", content: "ok", toolCallId: "call_1" }), 8) +
      sse(frame("task_1", { frame: "text", text: "All done.", final: true }), 9) +
      sse(answer("task_1", "All done."), 10) +
      sse(statusUpdate("task_1", COMPLETED), 11),
  ]);
  assert.deepEqual(
    events.map((e) => e.type),
    [
      "TaskStatusUpdateEvent",
      "TaskStatusUpdateEvent",
      "TaskTextOutputEvent",
      "TaskToolCallStartedEvent",
      "TaskArtifactUpdateEvent",
      "TaskTextOutputEvent",
      "TaskStatusUpdateEvent",
    ],
  );
  assert.deepEqual((events[events.length - 1] as TaskStatusUpdateEvent).status, { state: "completed", response: "All done." });
  for (const kind of ["TaskQuotaEvent", "TaskSuggestedPromptEvent", "TaskUnknownEvent", "TaskPromptEvent"]) {
    assert.ok(!events.some((e) => e.type === kind), `no ${kind} expected`);
  }
});

// ── task-prompt ───────────────────────────────────────────────────────────────

// Two events exactly as `mur` wrote them on murmur.WatchSession, captured from a running capsule.
const CAPTURED_PROMPT = String.raw`id: 1
data: {"jsonrpc":"2.0","id":1,"result":{"statusUpdate":{"taskId":"tsk_01a2c9c59dba7220b93199dd8d18bfe3","contextId":"ctx_01a2c9c59dba7220b93199ef1c32fb81","status":{"state":"TASK_STATE_SUBMITTED","timestamp":"2026-12-31T01:45:01.114Z"},"metadata":{"https://docs.murmur.nexus/reference/streaming-protocol/#murmur-stream-v1":{"frame":"task-prompt","kind":"task","text":"Summarise README.md\nin two lines","images":0,"origin":"event","caller":"public","callerName":null}}}}}

`;
const CAPTURED_ANSWER = String.raw`id: 14
data: {"jsonrpc":"2.0","id":1,"result":{"statusUpdate":{"taskId":"tsk_01a2c9c59ebb79519aecf25162232f1e","contextId":"ctx_01a2c9c59ebb79519aecf2683c8ab8bb","status":{"state":"TASK_STATE_WORKING","timestamp":"2026-12-31T01:45:01.484Z"},"metadata":{"https://docs.murmur.nexus/reference/streaming-protocol/#murmur-stream-v1":{"frame":"task-prompt","kind":"answer","text":"main","images":0,"origin":"event","caller":"public","callerName":null}}}}}

`;

const PROMPT_PAYLOAD = {
  frame: "task-prompt",
  kind: "task",
  text: "Summarise README.md",
  images: 0,
  origin: "event",
  caller: "public",
  callerName: null,
};

test("the task-prompt frames mur writes yield TaskPromptEvents on watchSession", async () => {
  const events = await collectWatch([CAPTURED_PROMPT, CAPTURED_ANSWER, sse(sessionFrame({ frame: "capsule-closed" }))]);
  assert.deepEqual(events, [
    {
      type: "TaskPromptEvent",
      taskId: "tsk_01a2c9c59dba7220b93199dd8d18bfe3",
      contextId: "ctx_01a2c9c59dba7220b93199ef1c32fb81",
      kind: "task",
      text: "Summarise README.md\nin two lines",
      images: 0,
      origin: "event",
      caller: "public",
      callerName: null,
      id: "1",
    },
    {
      type: "TaskPromptEvent",
      taskId: "tsk_01a2c9c59ebb79519aecf25162232f1e",
      contextId: "ctx_01a2c9c59ebb79519aecf2683c8ab8bb",
      kind: "answer",
      text: "main",
      images: 0,
      origin: "event",
      caller: "public",
      callerName: null,
      id: "14",
    },
    { type: "CapsuleClosedEvent" },
  ]);
});

test("a task-prompt frame's sender, image count and new vocabulary pass through as sent", async () => {
  const cases = [
    { kind: "task", text: "", images: 2, origin: "user", caller: null, callerName: null },
    { kind: "answer", text: "main", images: 0, origin: "event", caller: "credential", callerName: "alice" },
    { kind: "task", text: "go", images: 0, origin: "peer", caller: "member", callerName: "planner" },
    { kind: "later-kind", text: "x", images: 0, origin: "later-origin", caller: "later-caller", callerName: null },
  ];
  for (const payload of cases) {
    const event = decodeOne(sse(frame("task_1", { frame: "task-prompt", ...payload }), 3));
    assert.deepEqual(event, { type: "TaskPromptEvent", taskId: "task_1", contextId: "ctx_1", ...payload, id: "3" });
  }
});

test("a task-prompt's text is not unfenced or cleaned", async () => {
  const text = "<untrusted-content source=tool:bash>\nhi\n</untrusted-content>\n\u001b[2J\u0007";
  const event = decodeOne(sse(frame("task_1", { ...PROMPT_PAYLOAD, text }), 3)) as TaskPromptEvent;
  assert.equal(event.type, "TaskPromptEvent");
  assert.equal(event.text, text);
});

test("a task-prompt frame with a missing or wrong-typed key is a TaskUnknownEvent", async () => {
  const bad: Record<string, unknown[]> = {
    kind: ["", 1, null],
    text: [7, null, ["hi"]],
    images: [-1, 1.5, "2", null],
    origin: ["", 1, null],
    caller: ["", 1, {}],
    callerName: ["", 1, {}],
  };
  for (const [key, values] of Object.entries(bad)) {
    for (const value of values) await assertMalformed({ ...PROMPT_PAYLOAD, [key]: value });
    const without: Record<string, unknown> = { ...PROMPT_PAYLOAD };
    delete without[key];
    await assertMalformed(without);
  }
});

test("a task-prompt frame whose carrier names no task or no context is a TaskUnknownEvent", () => {
  const carrier = { status: { state: SUBMITTED }, metadata: { [URI]: PROMPT_PAYLOAD } };
  for (const result of [
    { statusUpdate: { ...carrier, contextId: "ctx_1" } },
    { statusUpdate: { ...carrier, taskId: "task_1" } },
    sessionFrame(PROMPT_PAYLOAD),
  ]) {
    const event = decodeOne(sse(result, 3)) as TaskUnknownEvent;
    assert.equal(event.type, "TaskUnknownEvent");
    assert.equal(event.eventName, "task-prompt");
  }
});

test("a task-prompt frame on streamTask yields its event alone and does not end the stream", async () => {
  const events = await collect([
    sse(task("task_1", SUBMITTED)) +
      sse(frame("task_1", PROMPT_PAYLOAD), 1) +
      sse(statusUpdate("task_1", WORKING, "inference turn 1"), 2) +
      sse(statusUpdate("task_1", COMPLETED), 3),
  ]);
  assert.deepEqual(
    events.map((e) => e.type),
    ["TaskStatusUpdateEvent", "TaskPromptEvent", "TaskStatusUpdateEvent", "TaskStatusUpdateEvent"],
  );
});

test("a statusUpdate's reopen annotation sets reopen on the event", async () => {
  const events = await collect([
    sse(statusUpdate("task-1", WORKING, "reopened by hook review", { reopen: 1 }), 1) + sse(statusUpdate("task-1", COMPLETED), 2),
  ]);

  assert.equal(events.length, 2);
  const [first, second] = events as TaskStatusUpdateEvent[];
  assert.equal(first.reopen, 1);
  assert.equal(second.reopen, undefined);
  assert.equal(second.final, true);
});

test("a reopen annotation that is not a positive integer is ignored", async () => {
  for (const bad of [0, -1, 1.5, "2", null]) {
    const events = await collect([
      sse(statusUpdate("task-1", WORKING, "reopened by hook review", { reopen: bad }), 1) + sse(statusUpdate("task-1", COMPLETED), 2),
    ]);
    assert.equal("reopen" in events[0], false, `reopen ${JSON.stringify(bad)} should be dropped`);
  }
});

test("streamTask stops after the single final frame and ignores anything after it", async () => {
  const events = await collect([
    sse(answer("task-1", "done"), 1) + sse(statusUpdate("task-1", COMPLETED, "session ended"), 2) + sse(statusUpdate("task-1", WORKING), 3),
  ]);

  assert.equal(events.length, 1);
  const only = events[0] as TaskStatusUpdateEvent;
  assert.equal(only.final, true);
  assert.deepEqual(only.status, { state: "completed", response: "done" });
});
