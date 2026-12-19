// An in-memory stand-in for a murmur door's task methods — ListTasks, GetTask and
// SubscribeToTask — exposed as a `fetch` implementation, with no sockets. Imported by test
// files only; nothing in index.ts exports it.

import { TASK_NOT_FOUND_CODE, UNSUPPORTED_OPERATION_CODE } from "./errors.js";

export interface FakeTask {
  id: string;
  contextId: string;
  /** TASK_STATE_* wire name. */
  state: string;
  /** Credential name that started it; "operator" for tasks owned by the session. */
  owner: string;
  /** Position in the change order; higher = more recently changed. */
  seq: number;
  /** GetTask-shaped artifacts, e.g. [{ artifactId: "prompt", parts: [{ text: "Which branch?" }] }]. */
  artifacts?: unknown[];
  /** When set, status.message is a ROLE_AGENT message with this one text part. */
  statusText?: string;
}

export interface TaskDoorOptions {
  /** Bearer token → credential name. The credential "operator" sees every task. Absent: a public door that checks no Authorization and shows every task. */
  tokens?: Record<string, string>;
  /** Omit status.timestamp from every task, as a door that predates status timestamps. */
  noTimestamps?: boolean;
}

export interface TaskDoorRequest {
  method: string;
  params: Record<string, unknown>;
  headers: Headers;
}

export interface TaskDoor {
  fetch: typeof fetch;
  requests: TaskDoorRequest[];
  /** Adds a task at the front of the change order. Defaults: id "tsk_<n>", contextId "ctx_1", state TASK_STATE_WORKING, owner "operator". */
  addTask(init?: Partial<Omit<FakeTask, "seq">>): FakeTask;
  /** Sets a task's state (and optionally statusText/artifacts), moving it to the front of the change order. */
  changeTask(id: string, state: string, extra?: { statusText?: string; artifacts?: unknown[] }): void;
  /** Called after each ListTasks answer is built, with the 1-based count of ListTasks answers so far. Mutations made here are visible to the next request. */
  afterListPage: ((n: number) => void) | undefined;
  /** The exact SSE chunks a SubscribeToTask on this (visible, live) task streams. */
  streams: Map<string, string[]>;
  /** When true, every ListTasks answer carries the same non-empty nextPageToken, "bG9vcA==", whatever was asked (for the loop-guard test). Default false. */
  repeatToken: boolean;
}

const ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";
const TERMINAL = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"]);
const EPOCH_MS = Date.UTC(2026, 9, 13, 9, 0, 0);
const REPEATED_TOKEN = "bG9vcA==";

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

function errorInfo(reason: string, metadata: Record<string, string>): unknown[] {
  return [{ "@type": ERROR_INFO_TYPE, reason, domain: "a2a-protocol.org", metadata }];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function createTaskDoor(options: TaskDoorOptions = {}): TaskDoor {
  const tasks = new Map<string, FakeTask>();
  let counter = 0;
  let added = 0;
  let listAnswers = 0;

  const timestampOf = (t: FakeTask) => new Date(EPOCH_MS + t.seq).toISOString();

  const wireTask = (t: FakeTask, withArtifacts: boolean): Record<string, unknown> => {
    const status: Record<string, unknown> = { state: t.state };
    if (!options.noTimestamps) status.timestamp = timestampOf(t);
    if (t.statusText !== undefined) {
      status.message = {
        messageId: `msg_${t.id}_${t.seq}`,
        contextId: t.contextId,
        taskId: t.id,
        role: "ROLE_AGENT",
        parts: [{ text: t.statusText, mediaType: "text/plain" }],
      };
    }
    const out: Record<string, unknown> = { id: t.id, contextId: t.contextId, status };
    if (withArtifacts) out.artifacts = t.artifacts ?? [];
    return out;
  };

  const notFound = (taskId: string) =>
    new RpcError(TASK_NOT_FOUND_CODE, "Task not found", errorInfo("TASK_NOT_FOUND", { taskId }));

  const door: TaskDoor = {
    requests: [],
    afterListPage: undefined,
    streams: new Map(),
    repeatToken: false,
    addTask(init = {}) {
      added++;
      const task: FakeTask = {
        id: init.id ?? `tsk_${added}`,
        contextId: init.contextId ?? "ctx_1",
        state: init.state ?? "TASK_STATE_WORKING",
        owner: init.owner ?? "operator",
        seq: ++counter,
      };
      if (init.artifacts !== undefined) task.artifacts = init.artifacts;
      if (init.statusText !== undefined) task.statusText = init.statusText;
      tasks.set(task.id, task);
      return task;
    },
    changeTask(id, state, extra = {}) {
      const task = tasks.get(id);
      if (!task) throw new Error(`changeTask: no task ${id}`);
      task.state = state;
      task.seq = ++counter;
      if (extra.statusText !== undefined) task.statusText = extra.statusText;
      if (extra.artifacts !== undefined) task.artifacts = extra.artifacts;
    },
    fetch: undefined as unknown as typeof fetch,
  };

  const listTasks = (visible: FakeTask[], params: Record<string, unknown>): unknown => {
    const pageSize = params.pageSize === undefined ? 50 : Math.min(Number(params.pageSize), 100);
    if (!Number.isInteger(pageSize) || pageSize < 1) throw new RpcError(-32602, "pageSize must be at least 1");
    let matching = visible;
    if (typeof params.contextId === "string" && params.contextId !== "") {
      matching = matching.filter((t) => t.contextId === params.contextId);
    }
    if (params.status !== undefined) matching = matching.filter((t) => t.state === params.status);
    if (params.statusTimestampAfter !== undefined) {
      const cutoff = Date.parse(String(params.statusTimestampAfter));
      if (Number.isNaN(cutoff)) throw new RpcError(-32602, "statusTimestampAfter is not an RFC 3339 timestamp");
      matching = matching.filter((t) => Date.parse(timestampOf(t)) >= cutoff);
    }
    matching = [...matching].sort((a, b) => b.seq - a.seq);
    let rest = matching;
    const token = params.pageToken;
    if (!door.repeatToken && typeof token === "string" && token !== "") {
      const decoded = Buffer.from(token, "base64").toString();
      if (!/^\d+$/.test(decoded)) throw new RpcError(-32602, "pageToken is not valid");
      const below = Number(decoded);
      rest = matching.filter((t) => t.seq < below);
    }
    const page = rest.slice(0, pageSize);
    let nextPageToken = rest.length > pageSize ? Buffer.from(String(page[page.length - 1].seq)).toString("base64") : "";
    if (door.repeatToken) nextPageToken = REPEATED_TOKEN;
    return {
      tasks: page.map((t) => wireTask(t, params.includeArtifacts === true)),
      nextPageToken,
      pageSize,
      totalSize: matching.length,
    };
  };

  door.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if ((init?.method ?? "GET").toUpperCase() !== "POST") return json({ name: "fake", version: "0" });
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body)) as { id?: unknown; method: string; params?: Record<string, unknown> };
    const params = body.params ?? {};
    door.requests.push({ method: body.method, params, headers });

    let caller = "operator";
    if (options.tokens) {
      const auth = headers.get("authorization");
      if (auth === null) return json({ error: "unauthenticated", message: "no token" }, 401);
      const name = auth.startsWith("Bearer ") ? options.tokens[auth.slice("Bearer ".length)] : undefined;
      if (name === undefined) return json({ error: "invalid_token", message: "unknown token" }, 401);
      caller = name;
    }
    const sees = (t: FakeTask) => caller === "operator" || t.owner === caller;
    const visibleTask = (id: unknown) => {
      const t = typeof id === "string" ? tasks.get(id) : undefined;
      return t && sees(t) ? t : undefined;
    };

    const answer = (outcome: { result: unknown } | { error: RpcError }) =>
      json({
        jsonrpc: "2.0",
        id: body.id,
        ...("result" in outcome
          ? { result: outcome.result }
          : {
              error: {
                code: outcome.error.code,
                message: outcome.error.message,
                ...(outcome.error.data === undefined ? {} : { data: outcome.error.data }),
              },
            }),
      });

    try {
      switch (body.method) {
        case "ListTasks": {
          const result = listTasks([...tasks.values()].filter(sees), params);
          door.afterListPage?.(++listAnswers);
          return answer({ result });
        }
        case "GetTask": {
          const t = visibleTask(params.id);
          if (!t) throw notFound(String(params.id ?? ""));
          return answer({ result: wireTask(t, true) });
        }
        case "SubscribeToTask": {
          if (typeof params.id !== "string" || params.id === "") throw new RpcError(-32602, "id is required");
          const t = visibleTask(params.id);
          if (!t) throw notFound(params.id);
          if (TERMINAL.has(t.state)) {
            throw new RpcError(
              UNSUPPORTED_OPERATION_CODE,
              "Task has ended",
              errorInfo("UNSUPPORTED_OPERATION", { taskId: t.id, state: t.state }),
            );
          }
          const chunks = door.streams.get(t.id) ?? [];
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        default:
          throw new RpcError(-32601, "Method not found");
      }
    } catch (err) {
      if (err instanceof RpcError) return answer({ error: err });
      throw err;
    }
  }) as typeof fetch;

  return door;
}
