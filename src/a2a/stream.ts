import { randomUUID } from "node:crypto";
import { getTask, mapTaskStatus, partsText, refusal, type A2aPart, type A2aTask, type SendOptions } from "./client.js";
import type { A2AEvent, QuotaWindow, TaskId, TaskStatus, TaskStatusUpdateEvent } from "./types.js";
import {
  A2AAbortError,
  A2AProtocolError,
  A2ARefusedError,
  A2ATransportError,
  UNSUPPORTED_OPERATION_CODE,
  unauthorizedFrom,
} from "./errors.js";
import {
  A2A_EXTENSIONS_HEADER,
  A2A_PROTOCOL_VERSION,
  A2A_VERSION_HEADER,
  STREAM_EXTENSION_URI,
  authorizationHeader,
  resolveFetch,
  scrubToken,
  type RequestOptions,
} from "./request.js";
import { stripUntrustedFence } from "../capsule/fence.js";

// Murmur streams A2A v1.0 over SSE on `POST /`. Each event is an optional `id:`
// line and one `data:` line holding a JSON-RPC response whose `result` is a
// `StreamResponse` with exactly one member: `task`, `statusUpdate`,
// `artifactUpdate` or `message`. A connection that activates the stream
// extension (`A2A-Extensions: STREAM_EXTENSION_URI`) also receives murmur frames
// — task prompts, text, thinking, tool calls, tool results, quota and suggested prompts —
// under `metadata[STREAM_EXTENSION_URI]` of a `statusUpdate` (task-bound frames)
// or a `message` (task-less frames), each named by its `frame` key.

export interface SSEFrame {
  id?: string;
  event?: string;
  data: string;
}

/** Parses one SSE frame (text between blank lines) into its fields. */
export function parseFrame(block: string): SSEFrame {
  let id: string | undefined;
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "" || line.startsWith(":")) continue; // blank or comment (e.g. :heartbeat)
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "id") id = value;
    else if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
  }
  return { id, event, data: dataLines.join("\n") };
}

/** What one SSE event says, before it becomes a public event. */
type Decoded =
  | { kind: "event"; event: A2AEvent; opening: boolean } // opening: true only for a `result.task` event
  | { kind: "answer"; taskId: string; text: string } // the `response` artifactUpdate
  | { kind: "skip" };

const TERMINAL_STATES: ReadonlySet<string> = new Set(["completed", "failed", "canceled", "rejected"]);

/** Whether `status` is one a task ends in; murmur writes exactly one per task, as its last event. */
function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATES.has(status.state);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/**
 * One element of a `quota` frame's `windows`, or `undefined` when it is not a window (not an
 * object, or no non-empty string `name`). A key of the wrong type is left off, never coerced.
 */
function quotaWindow(value: unknown): QuotaWindow | undefined {
  if (!isObject(value) || Array.isArray(value) || !isNonEmptyString(value.name)) return undefined;
  const window: QuotaWindow = { name: value.name };
  const { used, resetsAtMs, windowMinutes, state } = value;
  if (typeof used === "number" && Number.isFinite(used)) window.used = used;
  if (typeof resetsAtMs === "number" && Number.isInteger(resetsAtMs) && resetsAtMs >= 0) window.resetsAtMs = resetsAtMs;
  if (typeof windowMinutes === "number" && Number.isInteger(windowMinutes) && windowMinutes >= 0) window.windowMinutes = windowMinutes;
  if (typeof state === "string") window.state = state;
  return window;
}

function isNullOrNonEmptyString(value: unknown): value is string | null {
  return value === null || isNonEmptyString(value);
}

/** A statusUpdate's status: mapTaskStatus for the state, the prompt from status.message. */
function streamStatus(status: unknown): TaskStatus {
  const s = (isObject(status) ? status : {}) as NonNullable<A2aTask["status"]>;
  const mapped = mapTaskStatus({ status: s });
  if (mapped.state === "input-required") return { state: "input-required", prompt: partsText(s.message?.parts) };
  return mapped;
}

function unknownEvent(fields: SSEFrame, eventName: string | undefined, data?: unknown): Decoded {
  const event: A2AEvent = { type: "TaskUnknownEvent", eventName, id: fields.id, raw: fields.data };
  if (data !== undefined) event.data = data;
  return eventOf(event);
}

/** A decoded public event that is not a stream's opening `task`. */
function eventOf(event: A2AEvent): Decoded {
  return { kind: "event", event, opening: false };
}

/**
 * Decodes one murmur frame: `meta` is the object under `metadata[STREAM_EXTENSION_URI]`, and
 * `taskId` and `contextId` are its carrier's, `""` when the carrier names none.
 */
function decodeFrame(
  fields: SSEFrame,
  data: unknown,
  meta: Record<string, unknown>,
  taskId: string,
  contextId: string,
): Decoded {
  const frame = meta.frame as string;
  switch (frame) {
    case "task-prompt": {
      const { kind, text, images, origin, caller, callerName } = meta;
      if (
        taskId === "" ||
        contextId === "" ||
        !isNonEmptyString(kind) ||
        typeof text !== "string" ||
        typeof images !== "number" ||
        !Number.isInteger(images) ||
        images < 0 ||
        !isNonEmptyString(origin) ||
        !isNullOrNonEmptyString(caller) ||
        !isNullOrNonEmptyString(callerName)
      ) {
        return unknownEvent(fields, frame, data);
      }
      return eventOf({ type: "TaskPromptEvent", taskId, contextId, kind, text, images, origin, caller, callerName, id: fields.id });
    }
    case "text":
    case "thinking":
      return eventOf({
        type: frame === "text" ? "TaskTextOutputEvent" : "TaskThinkingOutputEvent",
        taskId,
        text: String(meta.text ?? ""),
        final: meta.final === true,
        id: fields.id,
      });
    case "tool-call-started":
      if (!isNonEmptyString(meta.toolCallId) || !isNonEmptyString(meta.toolName)) return unknownEvent(fields, frame, data);
      return eventOf({ type: "TaskToolCallStartedEvent", taskId, toolCallId: meta.toolCallId, toolName: meta.toolName, id: fields.id });
    case "tool-call-progress": {
      const inputBytes = meta.inputBytes;
      if (!isNonEmptyString(meta.toolCallId) || typeof inputBytes !== "number" || !Number.isInteger(inputBytes) || inputBytes < 0) {
        return unknownEvent(fields, frame, data);
      }
      return eventOf({ type: "TaskToolCallProgressEvent", taskId, toolCallId: meta.toolCallId, inputBytes, id: fields.id });
    }
    case "quota": {
      if (!Array.isArray(meta.windows) || meta.windows.length === 0) return unknownEvent(fields, frame, data);
      const windows: QuotaWindow[] = [];
      for (const element of meta.windows) {
        const window = quotaWindow(element);
        if (window === undefined) return unknownEvent(fields, frame, data);
        windows.push(window);
      }
      return eventOf({ type: "TaskQuotaEvent", taskId, windows, id: fields.id });
    }
    case "suggested-prompt":
      if (!isNonEmptyString(meta.text)) return unknownEvent(fields, frame, data);
      return eventOf({ type: "TaskSuggestedPromptEvent", taskId, text: meta.text, id: fields.id });
    case "artifact":
      return eventOf({
        type: "TaskArtifactUpdateEvent",
        taskId,
        artifact: {
          tool_name: String(meta.toolName ?? ""),
          content: meta.content,
          fence_source: !("fenceSource" in meta) ? undefined : meta.fenceSource === null ? null : String(meta.fenceSource),
          tool_call_id: meta.toolCallId == null ? null : String(meta.toolCallId),
          is_error: !("isError" in meta) ? undefined : meta.isError === true,
          duration_ms: typeof meta.durationMs === "number" ? meta.durationMs : null,
          exit_code: typeof meta.exitCode === "number" ? meta.exitCode : null,
          truncated: !("truncated" in meta) ? undefined : meta.truncated === true,
          raw: meta,
        },
        final: false,
        id: fields.id,
      });
    case "connection-ack":
      return eventOf({ type: "SessionAckEvent", role: String(meta.role ?? ""), conversationMode: String(meta.conversationMode ?? "") });
    case "gap":
      return eventOf({ type: "SessionGapEvent", firstAvailableId: Number(meta.firstAvailableId ?? 0) });
    case "lagged":
      return eventOf({ type: "SessionLaggedEvent", missed: Number(meta.missed ?? 0) });
    case "capsule-closed":
      return eventOf({ type: "CapsuleClosedEvent" });
    default:
      return unknownEvent(fields, frame, data);
  }
}

/** Decodes one SSE event. A JSON-RPC `error` on its `data:` line throws the typed refusal for `method`. */
function decode(fields: SSEFrame, method: string): Decoded {
  if (fields.data === "") return { kind: "skip" }; // `:heartbeat` or an empty block
  let data: unknown;
  try {
    data = JSON.parse(fields.data);
  } catch {
    return unknownEvent(fields, fields.event);
  }
  if (!isObject(data)) return unknownEvent(fields, fields.event, data);
  if (isObject(data.error)) {
    const error = data.error;
    throw refusal(method, { code: Number(error.code), message: String(error.message), data: error.data });
  }
  const result = data.result;
  if (!isObject(result)) return unknownEvent(fields, fields.event, data);

  const carrier = isObject(result.statusUpdate) ? result.statusUpdate : isObject(result.message) ? result.message : undefined;
  const meta = isObject(carrier?.metadata) ? carrier.metadata[STREAM_EXTENSION_URI] : undefined;
  if (isObject(meta) && typeof meta.frame === "string") {
    const taskId = typeof carrier?.taskId === "string" ? carrier.taskId : "";
    const contextId = typeof carrier?.contextId === "string" ? carrier.contextId : "";
    return decodeFrame(fields, data, meta, taskId, contextId);
  }

  if (isObject(result.task)) {
    const task = result.task as A2aTask;
    const status = mapTaskStatus(task);
    return {
      kind: "event",
      event: { type: "TaskStatusUpdateEvent", taskId: String(task.id ?? ""), status, final: isTerminal(status), id: fields.id },
      opening: true,
    };
  }
  if (isObject(result.statusUpdate)) {
    const su = result.statusUpdate;
    const status = streamStatus(su.status);
    const event: TaskStatusUpdateEvent = {
      type: "TaskStatusUpdateEvent",
      taskId: String(su.taskId ?? ""),
      status,
      final: isTerminal(status),
      id: fields.id,
    };
    const reopen = isObject(meta) ? meta.reopen : undefined;
    if (typeof reopen === "number" && Number.isInteger(reopen) && reopen > 0) event.reopen = reopen;
    return eventOf(event);
  }
  if (isObject(result.artifactUpdate)) {
    const au = result.artifactUpdate as { taskId?: unknown; artifact?: { artifactId?: unknown; parts?: A2aPart[] } };
    if (au.artifact?.artifactId === "response") {
      return { kind: "answer", taskId: String(au.taskId ?? ""), text: partsText(au.artifact.parts) };
    }
  }
  if (isObject(result.message)) {
    const msg = result.message as { taskId?: unknown; parts?: A2aPart[] };
    return eventOf({
      type: "TaskMessageEvent",
      taskId: typeof msg.taskId === "string" ? msg.taskId : "",
      text: stripUntrustedFence(partsText(msg.parts)),
      id: fields.id,
    });
  }
  return unknownEvent(fields, fields.event, data);
}

/**
 * Converts one parsed SSE event into an {@link A2AEvent}, or null for one with
 * nothing to surface: a heartbeat, an empty block, or the `response` artifact
 * (whose text `streamTask` and `watchSession` attach to the `completed` status;
 * read it with `getTask` when decoding by hand). A JSON-RPC error throws the
 * typed refusal.
 */
export function toEvent(fields: SSEFrame): A2AEvent | null {
  const decoded = decode(fields, "stream");
  return decoded.kind === "event" ? decoded.event : null;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

// A capsule sends a `:heartbeat` comment every 15s for the life of a stream, so
// silence this long means the connection is gone rather than merely quiet. An
// absolute deadline cannot be used here: a task legitimately runs for as long as
// the agent needs, and a fetch signal governs the response body as well as the
// headers, so any wall-clock bound would tear down a healthy stream mid-task.
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;

/** Why {@link streamTask}'s internal controller fired, so the abort can be described accurately. */
type StreamAbortCause = "connect-timeout" | "idle-timeout" | "caller";

/**
 * Send a message to a capsule and stream the resulting task's events.
 *
 * Sends the message with `SendStreamingMessage`, activating murmur's stream
 * extension so text, thinking and tool events arrive alongside the task's
 * statuses. Yields {@link A2AEvent}s until the task's terminal status
 * (`completed`, `failed`, `canceled` or `rejected`), signalled by
 * `final: true`; murmur writes exactly one, after the hooks decide, and the
 * answer is `status.response` on the `completed` event.
 *
 * The capsule closes a `SendStreamingMessage` stream at an `input-required`
 * pause. `streamTask` then follows the same task with `SubscribeToTask` from
 * the last event id it saw, so a caller that `respond`s mid-loop keeps
 * receiving events until the task ends. A caller that stops iterating at the
 * pause opens nothing further. A connection that drops for any other reason
 * ends the iteration without an error and is not reconnected: re-sending would
 * create a second task, so read the outcome with `getTask`.
 *
 * A connection that fell behind the capsule can end at the pause with an
 * unnumbered copy of it, so the subscription replays the events that
 * connection lost and then the numbered pause. `streamTask` drops those, so
 * each pause is yielded once and the subscription continues from just after
 * it. The lost events stay lost, as the `SessionLaggedEvent` reported. If the
 * subscription reports a `SessionGapEvent`, nothing after it is dropped, so in
 * that case the pause can be yielded twice.
 *
 * `timeoutMs` bounds only the wait for response headers. Once the stream is open
 * it is bounded by `idleTimeoutMs` — time since the last byte arrived — because
 * a task's total duration is the agent's to decide, not the client's.
 *
 * `CapsuleClosedEvent` never appears on this stream: `capsule-closed` is only
 * ever written on `murmur.WatchSession`. Although `CapsuleClosedEvent` is a
 * member of the shared `A2AEvent` union `streamTask` returns, a caller of
 * `streamTask` should not write a branch expecting to see it.
 */
export async function* streamTask(
  baseUrl: string,
  message: string,
  options?: SendOptions,
): AsyncIterable<A2AEvent> {
  const userMessage = {
    messageId: randomUUID(),
    role: "ROLE_USER",
    parts: [{ text: message, mediaType: "text/plain" }],
    ...(options?.contextId ? { contextId: options.contextId } : {}),
  };
  let taskId = "";
  let lastId: string | undefined;
  let lastState: TaskStatus["state"] | undefined;
  let lastStatusId: string | undefined;
  for await (const { event } of openEventStream(
    baseUrl,
    { message: userMessage },
    { method: "SendStreamingMessage", label: "streamTask", idleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS },
    options,
  )) {
    if (taskId === "" && "taskId" in event && event.taskId !== "") taskId = event.taskId;
    if ("id" in event && event.id !== undefined) lastId = event.id;
    yield event;
    if (event.type === "TaskStatusUpdateEvent") {
      if (event.final) return;
      lastState = event.status.state;
      lastStatusId = event.id;
    }
  }
  if (lastState !== "input-required" || taskId === "") return;

  // The capsule closed the stream at the pause; follow the same task to its end.
  // A lagged connection ends with an unnumbered stand-in for the pause, so the
  // replay from lastId holds the events this connection lost and then the
  // numbered original of the pause, which the caller already has.
  let skipToPause = lastStatusId === undefined && lastId !== undefined && lastId !== "";
  let opened = false;
  try {
    for await (const { event, opening } of openEventStream(
      baseUrl,
      { id: taskId },
      {
        method: "SubscribeToTask",
        label: "streamTask",
        idleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
        headers: lastId ? { "last-event-id": lastId } : undefined,
      },
      options,
    )) {
      opened = true;
      if (opening) continue; // the task as it stands now; the events since lastId follow
      if (skipToPause) {
        if (event.type === "SessionGapEvent") {
          skipToPause = false; // the original may have been evicted; drop nothing after this
        } else if (event.type === "TaskStatusUpdateEvent" && event.final) {
          skipToPause = false;
        } else if (event.type === "TaskStatusUpdateEvent" && event.status.state === "input-required" && event.id !== undefined) {
          skipToPause = false;
          continue; // the numbered original of the pause already yielded
        } else if ("id" in event && event.id !== undefined) {
          continue; // an event the lag lost, from before the pause
        }
      }
      yield event;
      if (event.type === "TaskStatusUpdateEvent" && event.final) return;
    }
  } catch (err) {
    // -32004: the task ended between the pause and the subscription.
    if (opened || !(err instanceof A2ARefusedError) || err.code !== UNSUPPORTED_OPERATION_CODE) throw err;
    const status = await getTask(baseUrl, taskId, options);
    yield { type: "TaskStatusUpdateEvent", taskId, status, final: isTerminal(status) };
  }
}

/**
 * Watch every event the capsule emits, for the life of the capsule.
 *
 * Posts `murmur.WatchSession`. Unlike {@link streamTask} — which creates a task
 * and follows only that task — this is a passive observer: it submits no task,
 * and a task reaching a terminal state ends that task, not this connection. It
 * is therefore the only way to follow more than one task, since a second
 * `SendStreamingMessage` would create another task rather than observe the
 * running one.
 *
 * Pair it with {@link sendTask}, which submits work and returns the task id to
 * attribute those events to.
 *
 * `lastEventId` resumes from a known point; events the capsule has since evicted
 * from its replay buffer are reported as a {@link SessionGapEvent} rather than
 * silently skipped. Idle timeouts are off by default here: silence means an
 * idle capsule, not a dead connection.
 *
 * A task rejected at submission because the capsule is busy
 * (`TaskStatusUpdateEvent` with `status.state === "rejected"`) is reported only
 * on the `SendStreamingMessage` stream that submitted it — it is never written
 * to the capsule's session-wide feed, so a `watchSession` (or
 * `watchSessionReconnecting`) observer can never see that rejection. A caller
 * that needs to know whether a task was rejected must read it from the
 * `streamTask` (or `sendTask`) call that submitted it, not from a watch.
 * Separately, a task accepted under `lifecycle.after_task: exit` or
 * `task_acceptance: single` that is unfinished when the session ends ends
 * `rejected`, readable over `GetTask` and `SendStreamingMessage`.
 */
export async function* watchSession(
  baseUrl: string,
  options?: WatchOptions,
): AsyncIterable<A2AEvent> {
  for await (const { event } of openEventStream(
    baseUrl,
    {},
    {
      method: "murmur.WatchSession",
      label: "watchSession",
      idleTimeoutMs: options?.idleTimeoutMs ?? 0,
      headers: options?.lastEventId ? { "last-event-id": options.lastEventId } : undefined,
    },
    options,
  )) {
    yield event;
  }
}

export interface WatchOptions extends RequestOptions {
  /** Resume after this event id, as carried by each frame's `id:` line. */
  lastEventId?: string;
}

export interface SubscribeOptions extends RequestOptions {
  /** Replay this task's buffered events after this id, following the opening task event. `"0"` replays every event of the task the capsule's replay buffer still holds. */
  lastEventId?: string;
}

/**
 * Follow one task the caller sees until its terminal status.
 *
 * Posts `SubscribeToTask` with murmur's stream extension activated, so it yields the
 * same events {@link streamTask} does — statuses, text, thinking, tool calls, artifacts —
 * and attaches the `response` artifact to the `completed` status. It ends after the
 * first status with `final: true`. An `input-required` status does not end it: the
 * subscription stays open while the task waits for {@link respond}.
 *
 * The first event is the task as it stands at subscription time: a
 * `TaskStatusUpdateEvent` with no `id`. With `lastEventId`, the replayed events that
 * follow it are older than it; `"0"` replays every event of the task the capsule's
 * replay buffer still holds.
 *
 * A task the caller may not see and an id the session never held both reject with
 * {@link A2ATaskNotFoundError}, before any event; the door makes them
 * indistinguishable. A task that has already ended is refused with `-32004`, and
 * `subscribeToTask` then reads it with {@link getTask} and yields its terminal status
 * as the one event, `final: true`. A `-32004` for a task `getTask` still shows live
 * (such as a door that starts no task) rejects with that {@link A2ARefusedError}.
 *
 * A dropped connection ends the iteration without an error and is not reconnected.
 * To continue, subscribe again with the last `id` seen as `lastEventId`.
 *
 * Throws `TypeError` without sending anything when `taskId` is empty.
 */
export async function* subscribeToTask(
  baseUrl: string,
  taskId: TaskId,
  options?: SubscribeOptions,
): AsyncIterable<A2AEvent> {
  if (typeof taskId !== "string" || taskId === "") {
    throw new TypeError("subscribeToTask: taskId must be a non-empty string");
  }
  let opened = false;
  try {
    for await (const { event } of openEventStream(
      baseUrl,
      { id: taskId },
      {
        method: "SubscribeToTask",
        label: "subscribeToTask",
        idleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
        headers: options?.lastEventId ? { "last-event-id": options.lastEventId } : undefined,
      },
      options,
    )) {
      opened = true;
      yield event;
      if (event.type === "TaskStatusUpdateEvent" && event.final) return;
    }
  } catch (err) {
    // -32004 before any event: the task has ended (or the door starts no task).
    if (opened || !(err instanceof A2ARefusedError) || err.code !== UNSUPPORTED_OPERATION_CODE) throw err;
    const status = await getTask(baseUrl, taskId, options);
    if (!isTerminal(status)) throw err;
    yield { type: "TaskStatusUpdateEvent", taskId, status, final: true };
  }
}

interface StreamShape {
  /** The JSON-RPC method posted; also names the method in a refusal's message. */
  method: string;
  /** Prefix for abort/transport error messages: "streamTask" or "watchSession". */
  label: string;
  /** Milliseconds of silence before the stream is abandoned; 0 disables it. */
  idleTimeoutMs: number;
  /** Extra request headers, e.g. last-event-id. */
  headers?: Record<string, string>;
}

/** One decoded event of a connection, with whether it was the stream's opening `task` event. */
interface StreamItem {
  event: A2AEvent;
  opening: boolean;
}

/**
 * Opens one stream and yields its decoded events, with each task's `response`
 * artifact attached to its `completed` status. Never ends on its own account:
 * it ends when the body ends or when its consumer stops iterating.
 */
async function* openEventStream(
  baseUrl: string,
  params: Record<string, unknown>,
  shape: StreamShape,
  options?: RequestOptions,
): AsyncIterable<StreamItem> {
  // One controller for the whole call: the signal handed to `fetch` governs the
  // response body as well as the headers, so the connect timeout, the idle
  // timeout and the caller's signal all have to arrive through this one channel.
  const controller = new AbortController();
  const signal = controller.signal;
  let cause: StreamAbortCause = "caller";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const abortWith = (reason: StreamAbortCause) => {
    cause = reason;
    controller.abort();
  };
  const arm = (ms: number, reason: StreamAbortCause) => {
    clearTimeout(timer);
    timer = undefined;
    if (ms <= 0) return; // 0 disables the bound — see watchSession
    timer = setTimeout(() => abortWith(reason), ms);
    timer.unref?.();
  };
  const connectTimeoutMs = options?.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options?.idleTimeoutMs ?? shape.idleTimeoutMs;
  const describeAbort = () => {
    switch (cause) {
      case "connect-timeout":
        return `timed out after ${connectTimeoutMs}ms waiting for the stream to open`;
      case "idle-timeout":
        return `no data received for ${idleTimeoutMs}ms`;
      case "caller":
        return "cancelled by caller";
    }
  };

  const callerSignal = options?.signal;
  const onCallerAbort = () => abortWith("caller");
  if (callerSignal?.aborted) onCallerAbort();
  else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

  try {
    arm(connectTimeoutMs, "connect-timeout");
    const doFetch = resolveFetch(options);
    let response: Response;
    try {
      response = await doFetch(baseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          [A2A_VERSION_HEADER]: A2A_PROTOCOL_VERSION,
          [A2A_EXTENSIONS_HEADER]: STREAM_EXTENSION_URI,
          ...authorizationHeader(options),
          ...shape.headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: shape.method, params }),
        signal,
      });
    } catch (err) {
      if (signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw new A2AAbortError(`${shape.label} aborted: ${describeAbort()}`);
      }
      throw new A2ATransportError(`${shape.label} failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (response.status === 401 || response.status === 403) {
      throw await unauthorizedFrom(shape.method, response, options);
    }

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => "<unreadable body>");
      throw new A2ATransportError(
        `${shape.label} failed: HTTP ${response.status} ${response.statusText} — ${text || "<no body>"}`,
      );
    }

    // A refusal before the stream opens is a plain JSON-RPC response, not a stream.
    const contentType = response.headers?.get?.("content-type") ?? "";
    if (contentType.startsWith("application/json")) {
      const text = await response.text().catch(() => "");
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch (err) {
        throw new A2AProtocolError(
          `${shape.label}: response body is not valid JSON — ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const error = isObject(body) ? body.error : undefined;
      if (isObject(error)) {
        throw refusal(shape.method, { code: Number(error.code), message: String(error.message), data: error.data });
      }
      throw new A2AProtocolError(`${shape.label}: expected an event stream, got a JSON body — ${text}`);
    }

    // Headers are in; from here the stream is judged on silence, not elapsed time.
    arm(idleTimeoutMs, "idle-timeout");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    // Each task's answer, from its `response` artifact, until its terminal status arrives.
    const answers = new Map<string, string>();

    try {
      while (true) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (err) {
          // The stream was already open, so this is a mid-task failure: an abort
          // from this call's controller, or the connection dropping under us.
          if (signal.aborted || (err instanceof Error && err.name === "AbortError")) {
            throw new A2AAbortError(`${shape.label} aborted: ${describeAbort()}`);
          }
          throw new A2ATransportError(`${shape.label} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        const { value, done } = chunk;
        if (done) break;
        // Any byte at all proves the connection is alive — heartbeats included.
        arm(idleTimeoutMs, "idle-timeout");
        buffer += decoder.decode(value, { stream: true });

        let sep: number;
        while ((sep = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          const decoded = decode(parseFrame(block), shape.method);
          if (decoded.kind === "skip") continue;
          if (decoded.kind === "answer") {
            answers.set(decoded.taskId, decoded.text);
            continue;
          }

          let event = decoded.event;
          if (event.type === "TaskStatusUpdateEvent") {
            if (event.status.state === "completed" && !("response" in event.status)) {
              const response = answers.get(event.taskId);
              if (response) event = { ...event, status: { state: "completed", response } };
            }
            if (isTerminal(event.status)) answers.delete(event.taskId);
          }
          yield { event, opening: decoded.opening };
        }
      }
    } finally {
      reader.releaseLock();
    }
  } catch (err) {
    // Door-supplied text — a body, a JSON-RPC error message, a fetch failure — can echo the token.
    throw scrubToken(err, options?.token);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
    // A consumer that breaks out of its `for await` early lands here with the
    // stream still open; aborting is what closes the underlying socket.
    controller.abort();
  }
}
