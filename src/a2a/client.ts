import { randomUUID } from "node:crypto";
import type { CancelResult, ResidueItem, SessionStopResult, TaskId, TaskSnapshot, TaskState, TaskStatus } from "./types.js";
import {
  A2AAbortError,
  A2AContentTypeNotSupportedError,
  A2AProtocolError,
  A2ARefusedError,
  A2ATaskNotCancelableError,
  A2ATaskNotFoundError,
  A2ATransportError,
  A2AVersionNotSupportedError,
  unauthorizedFrom,
  CONTENT_TYPE_NOT_SUPPORTED_CODE,
  TASK_NOT_CANCELABLE_CODE,
  TASK_NOT_FOUND_CODE,
  VERSION_NOT_SUPPORTED_CODE,
} from "./errors.js";
import {
  A2A_PROTOCOL_VERSION,
  A2A_VERSION_HEADER,
  authorizationHeader,
  requestSignal,
  resolveFetch,
  scrubToken,
  type RequestOptions,
} from "./request.js";
import { parseAgentCard, type ParsedAgentCard } from "../capsule/agent-card.js";

// Murmur capsules speak A2A as JSON-RPC 2.0 over a single `POST /` endpoint.
// Every request is a `{jsonrpc, id, method, params}` envelope carrying an
// `A2A-Version: 1.0` header; every response is `{jsonrpc, id, result?, error?}`
// returned with HTTP 200 (errors included). Task states and message parts are
// A2A v1.0 on the wire (`TASK_STATE_*`, `ROLE_USER`, `mediaType`) and are mapped
// to the SDK's own words here.

let rpcSeq = 0;

interface JsonRpcResponse {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Message-carrying calls: transport options plus the conversation the message joins.
 *
 * `contextId` is the A2A field that decides which conversation record a task runs
 * under. The capsule mints a fresh `ctx_…` for every message that arrives without
 * one, so a client that wants several messages to form one conversation has to send
 * the same id with each. Whether the capsule then *starts from* that record is its
 * own policy: `lifecycle.conversation: threaded` loads it, `stateless` (the default)
 * records the id and begins with an empty history.
 *
 * Not the same thing as `LaunchOptions.context`, which fills `mur run --context` and
 * reaches only the `task.md` task — never a task that arrives over A2A.
 */
export interface SendOptions extends RequestOptions {
  contextId?: string;
}

/** One A2A v1.0 user message, as murmur's door reads it. */
function userMessage(text: string, ids: { contextId?: string; taskId?: string } = {}): Record<string, unknown> {
  const message: Record<string, unknown> = {
    messageId: randomUUID(),
    role: "ROLE_USER",
    parts: [{ text, mediaType: "text/plain" }],
  };
  if (ids.contextId) message.contextId = ids.contextId;
  if (ids.taskId) message.taskId = ids.taskId;
  return message;
}

const ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";

/** The string-valued `metadata` of the first `google.rpc.ErrorInfo` in a JSON-RPC error's `data`, or `{}` when there is none. */
function errorInfoMetadata(data: unknown): Record<string, string> {
  if (!Array.isArray(data)) return {};
  const info = data.find(
    (d): d is { metadata?: unknown } =>
      typeof d === "object" && d !== null && (d as Record<string, unknown>)["@type"] === ERROR_INFO_TYPE,
  );
  const metadata = info?.metadata;
  if (typeof metadata !== "object" || metadata === null) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/** The typed refusal for a JSON-RPC `error`, chosen by `code`, with fields from its `google.rpc.ErrorInfo`. */
export function refusal(method: string, error: { code: number; message: string; data?: unknown }): A2ARefusedError {
  const msg = `${method} failed: JSON-RPC error ${error.code}: ${error.message}`;
  const meta = errorInfoMetadata(error.data);
  switch (error.code) {
    case TASK_NOT_FOUND_CODE:
      return new A2ATaskNotFoundError(msg, meta.taskId);
    case TASK_NOT_CANCELABLE_CODE:
      return new A2ATaskNotCancelableError(msg, mapTaskStatus({ status: { state: meta.state } }));
    case CONTENT_TYPE_NOT_SUPPORTED_CODE: {
      const partIndex = /^\d+$/.test(meta.partIndex ?? "") ? Number(meta.partIndex) : undefined;
      return new A2AContentTypeNotSupportedError(msg, partIndex, meta.mediaType);
    }
    case VERSION_NOT_SUPPORTED_CODE: {
      const versions = (meta.supportedVersions ?? "")
        .split(",")
        .map((v) => v.trim())
        .filter((v) => v !== "");
      return new A2AVersionNotSupportedError(msg, versions);
    }
    default:
      return new A2ARefusedError(msg, error.code);
  }
}

/**
 * Issue a JSON-RPC call to a capsule and return the `result`, throwing a typed {@link A2AError} on failure.
 * Every error leaves with `options.token` scrubbed from its message and stack.
 */
async function rpc(
  baseUrl: string,
  method: string,
  params: Record<string, unknown>,
  options?: RequestOptions,
): Promise<unknown> {
  try {
    return await rpcUnscrubbed(baseUrl, method, params, options);
  } catch (err) {
    throw scrubToken(err, options?.token);
  }
}

async function rpcUnscrubbed(
  baseUrl: string,
  method: string,
  params: Record<string, unknown>,
  options?: RequestOptions,
): Promise<unknown> {
  const signal = requestSignal(options);
  const doFetch = resolveFetch(options);
  const auth = authorizationHeader(options);
  let response: Response;
  try {
    response = await doFetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json", [A2A_VERSION_HEADER]: A2A_PROTOCOL_VERSION, ...auth },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcSeq, method, params }),
      signal,
    });
  } catch (err) {
    if (signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new A2AAbortError(`${method} aborted: ${signal.reason instanceof Error ? signal.reason.message : String(signal.reason)}`);
    }
    throw new A2ATransportError(`${method} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (response.status === 401 || response.status === 403) {
    throw await unauthorizedFrom(method, response, options);
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "<unreadable body>");
    throw new A2ATransportError(`${method} failed: HTTP ${response.status} ${response.statusText} — ${body}`);
  }
  let data: JsonRpcResponse;
  try {
    data = (await response.json()) as JsonRpcResponse;
  } catch (err) {
    throw new A2AProtocolError(`${method}: response body is not valid JSON — ${err instanceof Error ? err.message : String(err)}`);
  }
  if (data.error) {
    throw refusal(method, data.error);
  }
  return data.result;
}

export interface A2aPart {
  text?: unknown;
  data?: unknown;
  mediaType?: unknown;
}

/** The A2A v1.0 Task, as `GetTask` and `CancelTask` return it and `SendMessageResponse.task` carries it. */
export interface A2aTask {
  id?: unknown;
  contextId?: unknown;
  status?: { state?: unknown; timestamp?: unknown; message?: { parts?: A2aPart[] } };
  artifacts?: Array<{ artifactId?: unknown; parts?: A2aPart[] }>;
}

/** A2A v1.0 `TASK_STATE_*` wire values and the SDK's name for each. `TASK_STATE_AUTH_REQUIRED` and `TASK_STATE_UNSPECIFIED` have none. */
const WIRE_STATES: Readonly<Record<string, TaskState>> = {
  TASK_STATE_SUBMITTED: "submitted",
  TASK_STATE_WORKING: "working",
  TASK_STATE_INPUT_REQUIRED: "input-required",
  TASK_STATE_COMPLETED: "completed",
  TASK_STATE_FAILED: "failed",
  TASK_STATE_REJECTED: "rejected",
  TASK_STATE_CANCELED: "canceled",
};

/** The inverse of {@link WIRE_STATES}: each SDK state's `TASK_STATE_*` wire name. */
const STATE_WIRE_NAMES: ReadonlyMap<string, string> = new Map(
  Object.entries(WIRE_STATES).map(([wire, state]) => [state, wire]),
);

/** Concatenated `text` of every text part. */
export function partsText(parts: A2aPart[] | undefined): string {
  if (!parts) return "";
  return parts.map((p) => (typeof p.text === "string" ? p.text : "")).join("");
}

/** Concatenated text of the artifact whose `artifactId` is `artifactId`, or `""` when there is none. */
function artifactText(task: A2aTask, artifactId: string): string {
  const artifact = task.artifacts?.find((a) => a.artifactId === artifactId);
  return artifact ? partsText(artifact.parts) : "";
}

/**
 * Maps an A2A v1.0 task onto {@link TaskStatus}. The `input-required` prompt comes
 * from the `prompt` artifact and a completed task's answer from the `response`
 * artifact; a `failed` or `rejected` task's reason is the text of its status
 * message. A state outside {@link WIRE_STATES} reads `{ state: "unknown", raw }`.
 */
export function mapTaskStatus(task: A2aTask): TaskStatus {
  const wire = task.status?.state;
  const state = typeof wire === "string" && Object.hasOwn(WIRE_STATES, wire) ? WIRE_STATES[wire] : undefined;
  switch (state) {
    case "submitted":
    case "working":
    case "canceled":
      return { state };
    case "input-required":
      return { state, prompt: artifactText(task, "prompt") };
    case "completed": {
      const response = artifactText(task, "response");
      return response ? { state, response } : { state };
    }
    case "failed":
    case "rejected":
      return { state, reason: partsText(task.status?.message?.parts) };
    default:
      return { state: "unknown", raw: String(wire) };
  }
}

/** Wire shape of one residue item (a `CancelTask` residue `data` part, or a `murmur.StopSession` residue entry), before camelCase translation. */
interface ResidueWire {
  kind?: unknown;
  work_id?: unknown;
  binary?: unknown;
  command?: unknown;
  started_at_ms?: unknown;
  delegation_id?: unknown;
  capsule?: unknown;
  version?: unknown;
  child_session_id?: unknown;
  child_workdir?: unknown;
}

/** Maps one already-parsed residue wire object onto a {@link ResidueItem}, or null for an unrecognized kind. */
function residueItemFromWire(wire: ResidueWire): ResidueItem | null {
  if (wire.kind === "detached_shell") {
    return {
      kind: "detached_shell",
      workId: String(wire.work_id ?? ""),
      binary: String(wire.binary ?? ""),
      command: String(wire.command ?? ""),
      startedAtMs: Number(wire.started_at_ms ?? 0),
    };
  }
  if (wire.kind === "delegation") {
    return {
      kind: "delegation",
      delegationId: String(wire.delegation_id ?? ""),
      capsule: String(wire.capsule ?? ""),
      version: String(wire.version ?? ""),
      childSessionId: String(wire.child_session_id ?? ""),
      childWorkdir: String(wire.child_workdir ?? ""),
    };
  }
  return null;
}

/** Parses `murmur.StopSession`'s `residue` array — plain objects, unlike `CancelTask`'s `residue` artifact parts. */
function parseSessionStopResidue(raw: unknown): ResidueItem[] {
  if (!Array.isArray(raw)) return [];
  const items: ResidueItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const item = residueItemFromWire(entry as ResidueWire);
    if (item) items.push(item);
  }
  return items;
}

/** Extracts the `residue` artifact's `data` parts from a `CancelTask` result, dropping any other part and any item of an unrecognized kind. */
function parseResidue(task: A2aTask): ResidueItem[] {
  const artifact = task.artifacts?.find((a) => a.artifactId === "residue");
  if (!artifact?.parts) return [];
  const items: ResidueItem[] = [];
  for (const part of artifact.parts) {
    if (typeof part.data !== "object" || part.data === null || Array.isArray(part.data)) continue;
    const item = residueItemFromWire(part.data as ResidueWire);
    if (item) items.push(item);
  }
  return items;
}

/**
 * Send a message to an A2A agent. Returns the task ID assigned by the agent.
 *
 * The message is sent with `configuration.returnImmediately: true`, so the call
 * resolves once the capsule accepts it rather than when the task stops.
 */
export async function sendTask(baseUrl: string, message: string, options?: SendOptions): Promise<TaskId> {
  const result = (await rpc(
    baseUrl,
    "SendMessage",
    { message: userMessage(message, { contextId: options?.contextId }), configuration: { returnImmediately: true } },
    options,
  )) as { task?: unknown; message?: unknown } | null | undefined;
  const task = result?.task;
  const id = typeof task === "object" && task !== null ? (task as A2aTask).id : undefined;
  if (typeof id === "string") return id;
  if (result?.message !== undefined) {
    throw scrubToken(
      new A2AProtocolError(`sendTask: SendMessage answered with a message, not a task — got ${JSON.stringify(result)}`),
      options?.token,
    );
  }
  throw scrubToken(
    new A2AProtocolError(`sendTask: response missing result.task.id — got ${JSON.stringify(result)}`),
    options?.token,
  );
}

/** Poll the current state of a task. */
export async function getTask(baseUrl: string, taskId: TaskId, options?: RequestOptions): Promise<TaskStatus> {
  const result = (await rpc(baseUrl, "GetTask", { id: taskId }, options)) as A2aTask;
  return mapTaskStatus(result);
}

/**
 * Answer a task that is in `input-required` state.
 *
 * Sends a `SendMessage` whose message names `taskId`. The capsule continues only
 * the task named here, and only while it is `input-required`. An unknown id
 * rejects with {@link A2ATaskNotFoundError}; a task that has ended or is not
 * waiting for input rejects with {@link A2ARefusedError} code `-32004`.
 *
 * The message is sent with `configuration.returnImmediately: true`, so the call
 * resolves once the capsule accepts it rather than when the task stops.
 *
 * Throws `TypeError` without sending anything when `taskId` is empty, since the
 * capsule reads a message with no `taskId` as a new task.
 */
export async function respond(baseUrl: string, taskId: TaskId, message: string, options?: RequestOptions): Promise<void> {
  if (typeof taskId !== "string" || taskId === "") {
    throw new TypeError("respond: taskId must be a non-empty string — the capsule reads a message with no taskId as a new task");
  }
  await rpc(
    baseUrl,
    "SendMessage",
    { message: userMessage(message, { taskId }), configuration: { returnImmediately: true } },
    options,
  );
}

/**
 * Cancel a running task. Resolves with the resulting `canceled` status plus any
 * residue (detached shells, delegated children) the task left running.
 *
 * A task that has already ended rejects with {@link A2ATaskNotCancelableError},
 * which the capsule signals with `-32002` and which carries the state the task
 * ended in. The SDK raises the same error itself if a `CancelTask` result comes
 * back in any state other than canceled. An unknown task id rejects with
 * {@link A2ATaskNotFoundError}.
 *
 * This is a standalone, protocol-only function with no `mur` version to check
 * against, so it always reports `residueSupported: false`. {@link CapsuleHandle.cancelTask}
 * (in `src/capsule/handle.ts`) is the one that can determine it, since it has a
 * known `mur` version to check against.
 */
export async function cancelTask(baseUrl: string, taskId: TaskId, options?: RequestOptions): Promise<CancelResult> {
  const result = (await rpc(baseUrl, "CancelTask", { id: taskId }, options)) as A2aTask;
  const status = mapTaskStatus(result);
  if (status.state !== "canceled") {
    throw new A2ATaskNotCancelableError(
      `cancelTask: task ${taskId} is already ${status.state} and cannot be cancelled`,
      status,
    );
  }
  return { status, residue: parseResidue(result), residueSupported: false };
}

interface SessionStopWireResult {
  session_id?: unknown;
  canceled?: unknown;
  residue?: unknown;
}

/**
 * Cancel every live task in this session and report what it leaves running.
 * Idempotent — calling it again after the session is already stopped
 * resolves with an empty `canceled` array rather than rejecting. Never ends
 * the capsule process; the capsule keeps answering afterwards.
 */
export async function stopSession(baseUrl: string, options?: RequestOptions): Promise<SessionStopResult> {
  const result = (await rpc(baseUrl, "murmur.StopSession", {}, options)) as SessionStopWireResult;
  return {
    sessionId: typeof result.session_id === "string" ? result.session_id : "",
    canceled: Array.isArray(result.canceled)
      ? result.canceled.filter((v): v is string => typeof v === "string")
      : [],
    residue: parseSessionStopResidue(result.residue),
  };
}

/**
 * Read an authenticated door's extended agent card: `GetExtendedAgentCard`, which any valid token may
 * call. Its card is the public card plus the capsule extension, so the result carries the session id,
 * capabilities and serves the public card of an authenticated door omits. A public door answers
 * `-32004` (an `A2ARefusedError`); a refused token rejects with `A2AUnauthorizedError`.
 */
export async function getExtendedAgentCard(baseUrl: string, options?: RequestOptions): Promise<ParsedAgentCard> {
  return parseAgentCard(await rpc(baseUrl, "GetExtendedAgentCard", {}, options));
}

/** Filters for {@link listTasks}. */
export interface ListTasksQuery {
  /** Only tasks under this contextId. `""` or absent: every context. */
  contextId?: string;
  /** Only tasks in this state. */
  status?: TaskState;
  /** Only tasks whose `status.timestamp` is at or after this RFC 3339 instant. Sent verbatim; the door answers a malformed one with `-32602`. */
  statusTimestampAfter?: string;
}

/** One `ListTasks` request's query. Exported for tests; not re-exported from `src/index.ts`. */
interface ListTasksPageQuery extends ListTasksQuery {
  pageSize?: number;
  pageToken?: string;
}

/** One `ListTasks` answer. Exported for tests; not re-exported from `src/index.ts`. */
interface ListTasksPage {
  tasks: TaskSnapshot[];
  nextPageToken: string;
  pageSize: number;
  totalSize: number;
}

function listTasksProtocolError(message: string, options?: RequestOptions): unknown {
  return scrubToken(new A2AProtocolError(`listTasks: ${message}`), options?.token);
}

/**
 * One `ListTasks` request: one page of the tasks the caller sees, most recently changed first.
 * Always asks for artifacts, so each snapshot's `status` maps exactly as {@link getTask} maps it.
 * Throws `TypeError` without sending anything for a `status` outside {@link TaskState}.
 */
export async function listTasksPage(
  baseUrl: string,
  query?: ListTasksPageQuery,
  options?: RequestOptions,
): Promise<ListTasksPage> {
  const params: Record<string, unknown> = { includeArtifacts: true };
  if (query?.status !== undefined) {
    const wire = STATE_WIRE_NAMES.get(query.status);
    if (wire === undefined) throw new TypeError(`listTasks: unknown status ${JSON.stringify(query.status)}`);
    params.status = wire;
  }
  if (typeof query?.contextId === "string" && query.contextId !== "") params.contextId = query.contextId;
  if (typeof query?.statusTimestampAfter === "string" && query.statusTimestampAfter !== "") {
    params.statusTimestampAfter = query.statusTimestampAfter;
  }
  if (query?.pageSize !== undefined) params.pageSize = query.pageSize;
  if (typeof query?.pageToken === "string" && query.pageToken !== "") params.pageToken = query.pageToken;

  const result = await rpc(baseUrl, "ListTasks", params, options);
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw listTasksProtocolError(`ListTasks result is not an object — got ${JSON.stringify(result)}`, options);
  }
  const page = result as Record<string, unknown>;
  if (!Array.isArray(page.tasks)) throw listTasksProtocolError("ListTasks result.tasks is not an array", options);
  if (typeof page.nextPageToken !== "string") {
    throw listTasksProtocolError("ListTasks result.nextPageToken is not a string", options);
  }
  if (typeof page.pageSize !== "number" || typeof page.totalSize !== "number") {
    throw listTasksProtocolError("ListTasks result.pageSize or result.totalSize is not a number", options);
  }
  const tasks: TaskSnapshot[] = [];
  for (const raw of page.tasks) {
    if (typeof raw !== "object" || raw === null || typeof (raw as A2aTask).id !== "string" || (raw as A2aTask).id === "") {
      throw listTasksProtocolError(`ListTasks answered a task with no id — got ${JSON.stringify(raw)}`, options);
    }
    const task = raw as A2aTask;
    const timestamp = task.status?.timestamp;
    tasks.push({
      id: task.id as string,
      contextId: typeof task.contextId === "string" ? task.contextId : "",
      status: mapTaskStatus(task),
      timestamp: typeof timestamp === "string" && !Number.isNaN(Date.parse(timestamp)) ? timestamp : undefined,
    });
  }
  return { tasks, nextPageToken: page.nextPageToken, pageSize: page.pageSize, totalSize: page.totalSize };
}

const LIST_PAGE_SIZE = 100;
const MAX_CATCH_UP_PASSES = 3;

/**
 * Every page of one listing, each task once (an id repeated within the walk keeps its first
 * position and takes the later read). `head` is the first page's first timestamp.
 */
async function walkTasks(
  baseUrl: string,
  query: ListTasksQuery,
  options?: RequestOptions,
): Promise<{ tasks: TaskSnapshot[]; head: string | undefined; pages: number }> {
  const byId = new Map<string, TaskSnapshot>();
  const used = new Set<string>();
  let head: string | undefined;
  let pageToken: string | undefined;
  let pages = 0;
  while (true) {
    const page = await listTasksPage(baseUrl, { ...query, pageSize: LIST_PAGE_SIZE, pageToken }, options);
    if (pages === 0) head = page.tasks[0]?.timestamp;
    pages++;
    for (const task of page.tasks) byId.set(task.id, task);
    if (page.nextPageToken === "") break;
    if (used.has(page.nextPageToken)) {
      throw listTasksProtocolError("ListTasks answered the same nextPageToken twice", options);
    }
    used.add(page.nextPageToken);
    pageToken = page.nextPageToken;
  }
  return { tasks: [...byId.values()], head, pages };
}

/**
 * List every task the caller sees. Walks every `ListTasks` page and resolves with each
 * task once, as the newest read of it, most recently changed first.
 *
 * Which tasks the caller sees is the door's rule: on a public door, or with the operator
 * token, every task; with a declared credential's token (or a formation token), only the
 * tasks requests carrying that token started.
 *
 * A task that changes, or is created, while the pages are walked moves ahead of the
 * cursor, so a plain page-by-page walk misses it. When the walk took more than one page,
 * `listTasks` walks again from the first page's newest `status.timestamp` (inclusive)
 * and puts what that returns first, replacing the earlier reads of the same ids. It
 * repeats that while the catch-up walk itself spans more than one page. Its limits:
 *
 * - A door that sends no `status.timestamp` gets no catch-up, so a task changed mid-walk
 *   can be missed.
 * - After 3 catch-up passes the call returns what it holds.
 * - Under a `status` filter, a task read in that state and changed afterwards keeps its
 *   earlier read, since the catch-up no longer matches it.
 *
 * Each snapshot's `status` maps exactly as {@link getTask} maps the same task, because
 * artifacts are always requested. `timeoutMs` and `signal` apply to each page request.
 */
export async function listTasks(
  baseUrl: string,
  query?: ListTasksQuery,
  options?: RequestOptions,
): Promise<TaskSnapshot[]> {
  let walk = await walkTasks(baseUrl, query ?? {}, options);
  let held = walk.tasks;
  for (let pass = 0; pass < MAX_CATCH_UP_PASSES && walk.pages > 1 && walk.head !== undefined; pass++) {
    walk = await walkTasks(baseUrl, { ...query, statusTimestampAfter: walk.head }, options);
    const fresh = new Set(walk.tasks.map((t) => t.id));
    held = [...walk.tasks, ...held.filter((t) => !fresh.has(t.id))];
  }
  return held;
}
