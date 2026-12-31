export type TaskId = string;

/**
 * A2A task lifecycle states: the SDK's names for A2A v1.0's `TASK_STATE_*` wire
 * values, mapped in `client.ts`.
 * `submitted` is the initial state returned by `SendMessage`; `rejected` means
 * the capsule was busy and declined the task, or that a task accepted under
 * `lifecycle.after_task: exit` or `task_acceptance: single` was unfinished when
 * the session ended. A task that fails, spends its turn budget or hits the
 * spend ceiling reads `failed` on `GetTask`; a cancelled task still reads
 * `canceled`. A task that the session's deadline or its formation's ending cut
 * short also reads `canceled`: those are endings of the session (`mur run`'s
 * `deadline_reached` and `formation_ended`), and no task state carries them.
 */
export type TaskState =
  | "submitted"
  | "working"
  | "input-required"
  | "completed"
  | "failed"
  | "rejected"
  | "canceled";

export type TaskStatus =
  | { state: "submitted" }
  | { state: "working" }
  | { state: "input-required"; prompt: string }
  | { state: "completed"; response?: string }
  | { state: "failed"; reason: string }
  | { state: "rejected"; reason: string }
  | { state: "canceled" }
  | { state: "unknown"; raw: string };

/** One task as `ListTasks` answered it. */
export interface TaskSnapshot {
  id: TaskId;
  /** The conversation the task runs under; `""` when the door sent none. */
  contextId: string;
  /** Mapped exactly as `getTask` maps the same task. */
  status: TaskStatus;
  /** `status.timestamp` exactly as the door sent it (RFC 3339 UTC, such as `"2026-10-13T09:00:00.123Z"`); `undefined` when absent or not parseable by `Date.parse`. */
  timestamp: string | undefined;
}

/** A still-running detached shell or delegated child, surfaced when `cancelTask` stops a task that had started one. */
export type ResidueItem =
  | { kind: "detached_shell"; workId: string; binary: string; command: string; startedAtMs: number }
  | { kind: "delegation"; delegationId: string; capsule: string; version: string; childSessionId: string; childWorkdir: string };

export interface CancelResult {
  status: TaskStatus;
  /** Anything the cancelled task started that is still running. Empty if nothing survived it — but only trust that when `residueSupported` is true. */
  residue: ResidueItem[];
  /**
   * Whether `residue` can be trusted as a complete report. `false` means either
   * the connected mur build predates residue reporting entirely, or (at the
   * protocol-only layer) no mur version was available to check — an empty
   * `residue` in that case does not mean nothing survived, only that nothing
   * could be reported. `true` means the connected build is known to support
   * residue reporting, so an empty `residue` is a genuine "nothing survived."
   */
  residueSupported: boolean;
}

export interface SessionStopResult {
  sessionId: string;
  canceled: TaskId[];
  residue: ResidueItem[];
}

export type TaskStatusUpdateEvent = {
  type: "TaskStatusUpdateEvent";
  taskId: TaskId;
  status: TaskStatus;
  /**
   * True exactly when `status.state` is `completed`, `failed`, `canceled` or
   * `rejected`. Murmur writes one such status per task, as its last event, after
   * the hooks decide; a `completed` status carries the task's answer as
   * `status.response`.
   */
  final: boolean;
  /** The 1-based reopen count, read from the stream extension's annotation on the `reopened by hook …` working status sent when an `on-task-end` hook reopened the task. Absent on every other status. */
  reopen?: number;
  /** The frame's SSE `id:` line, when present — a monotonically increasing id for the whole capsule session (not per task), and the cursor `watchSessionReconnecting` resumes from. See `WatchOptions.lastEventId`. */
  id?: string;
};

export type TaskArtifactUpdateEvent = {
  type: "TaskArtifactUpdateEvent";
  taskId: TaskId;
  artifact: {
    tool_name: string;
    /** The wire value, exactly as parsed — a string, number, object, or null. */
    content: unknown;
    /**
     * `tool:<name>` when `content` is fenced; `null` when the frame is
     * unfenced (the runtime labelled it and there is no fence); `undefined`
     * when the key is absent from the frame entirely — an older runtime that
     * predates this field and did not label frames at all. `undefined` is
     * distinct from `null`: fall back to marker-sniffing (`stripUntrustedFence`)
     * only in the `undefined` case.
     */
    fence_source: string | null | undefined;
    /**
     * The provider's id for the call. `null` on a hook artifact, when the
     * runtime didn't send one, or when the connected `mur` build predates this
     * field.
     */
    tool_call_id: string | null;
    /**
     * `true` when the tool returned a status other than `passed`, or the call
     * never reached a tool. `false` means the runtime explicitly reported no
     * error. `undefined` means the connected `mur` build predates this field
     * and never sent the key at all: the runtime did not report either
     * outcome. Do not treat `undefined` as `false`; collapsing them hides a
     * call whose outcome is simply unknown behind the same value as
     * "succeeded". Separate from `exit_code` — do not collapse them.
     */
    is_error: boolean | undefined;
    /**
     * Time the dispatch took, in milliseconds. `null` on a hook artifact, or
     * when the runtime didn't report a duration.
     */
    duration_ms: number | null;
    /**
     * The subprocess's exit status. `null` for a WASM tool, a skill, a
     * backgrounded command, a call that never reached a tool, a hook artifact,
     * or a runtime that didn't report one.
     */
    exit_code: number | null;
    /**
     * The tool result's own truncation flag. `false` means the runtime
     * explicitly reported the result was not truncated. `undefined` means the
     * connected `mur` build predates this field and never sent the key: the
     * runtime did not report whether the result was truncated. Do not treat
     * `undefined` as `false`.
     */
    truncated: boolean | undefined;
    /** The stream extension's `artifact` frame object exactly as sent — camelCase keys (`toolName`, `fenceSource`, …) and the `frame` key — for any field beyond the ones typed above. */
    raw: Record<string, unknown>;
  };
  /** Always `false`: the artifact frame carries no `final`. Kept so existing readers compile. */
  final: boolean;
  /** The frame's SSE `id:` line, when present — a monotonically increasing id for the whole capsule session (not per task), and the cursor `watchSessionReconnecting` resumes from. See `WatchOptions.lastEventId`. */
  id?: string;
};

/**
 * A standard A2A `message` stream event that carries no murmur frame. Murmur
 * writes none on its streams today; a completed task's answer is on the
 * `completed` status.
 */
export type TaskMessageEvent = {
  type: "TaskMessageEvent";
  taskId: TaskId;
  /** The message's text, with any untrusted-content fence removed. */
  text: string;
  /** The frame's SSE `id:` line, when present — a monotonically increasing id for the whole capsule session (not per task), and the cursor `watchSessionReconnecting` resumes from. See `WatchOptions.lastEventId`. */
  id?: string;
};

export type TaskTextOutputEvent = {
  type: "TaskTextOutputEvent";
  taskId: TaskId;
  text: string;
  final: boolean;
  /** The frame's SSE `id:` line, when present — a monotonically increasing id for the whole capsule session (not per task), and the cursor `watchSessionReconnecting` resumes from. See `WatchOptions.lastEventId`. */
  id?: string;
};

export type TaskThinkingOutputEvent = {
  type: "TaskThinkingOutputEvent";
  taskId: TaskId;
  text: string;
  final: boolean;
  /** The frame's SSE `id:` line, when present — a monotonically increasing id for the whole capsule session (not per task), and the cursor `watchSessionReconnecting` resumes from. See `WatchOptions.lastEventId`. */
  id?: string;
};

/**
 * Reports a tool call the model is still writing, ahead of the call's
 * `TaskArtifactUpdateEvent`. Not a model action. Sent at most once per call,
 * before any progress; a call may have an artifact with no started event.
 */
export type TaskToolCallStartedEvent = {
  type: "TaskToolCallStartedEvent";
  taskId: TaskId;
  toolCallId: string;
  toolName: string;
  /** The frame's SSE `id:` line, when present — same meaning as on `TaskThinkingOutputEvent`. */
  id?: string;
};

/**
 * Reports progress on a tool call the model is still writing, ahead of the
 * call's `TaskArtifactUpdateEvent`. Not a model action. Carries a byte count,
 * none of the input.
 */
export type TaskToolCallProgressEvent = {
  type: "TaskToolCallProgressEvent";
  taskId: TaskId;
  toolCallId: string;
  /** Bytes of the call's input JSON written so far, cumulative for the call. */
  inputBytes: number;
  /** The frame's SSE `id:` line, when present — same meaning as on `TaskThinkingOutputEvent`. */
  id?: string;
};

/**
 * A message the capsule accepted: the one that started a task, or the reply to a task waiting for
 * input, whichever client sent it. Its `id` is lower than that of any event the task writes because
 * of the message, and a queued task's prompt arrives while another task runs, so attribute it by
 * `taskId`, not by position. `streamTask` and `subscribeToTask` yield their own task's only. A task
 * the runtime starts for itself has none. No `mur` up to v0.18.0 sends it.
 */
export type TaskPromptEvent = {
  type: "TaskPromptEvent";
  taskId: TaskId;
  /** The conversation the task runs under. */
  contextId: string;
  /** `task` for the message that started the task, `answer` for a reply to a request for input; kept as a string so a new kind needs no SDK release. */
  kind: string;
  /**
   * What the sender sent, exactly as the capsule reports it: known credential values are replaced by
   * `[redacted]`, and the runtime adds no untrusted-content fence. `""` when the message held no text.
   * It is a client's text and can hold control characters: escape it before printing it to a terminal.
   */
  text: string;
  /** How many images the message carried. Their bytes are not in the stream. */
  images: number;
  /** `event` for a client's message, `peer` for another capsule's, `user` for the launch's own task; kept as a string so a new origin needs no SDK release. */
  origin: string;
  /** Who the door let the message in as: `public`, `operator`, `credential` or `member` today. `null` for the launch's own task, which does not cross the door. */
  caller: string | null;
  /** The credential's name when `caller` is `credential`, the member's roster name when it is `member`, otherwise `null`. */
  callerName: string | null;
  /** The frame's SSE `id:` line, when present — same meaning as on `TaskThinkingOutputEvent`. */
  id?: string;
};

/** One subscription window in a `quota` frame. A key the harness did not report is absent. */
export type QuotaWindow = {
  /** The window's name, such as `five-hour` or `seven-day`, exactly as sent. */
  name: string;
  /** Fraction of the window used, 0 to 1. */
  used?: number;
  /** When the window resets, in Unix milliseconds. */
  resetsAtMs?: number;
  /** The window's length in minutes. */
  windowMinutes?: number;
  /** `ok`, `warning` or `exhausted` today; kept as a string so a new state needs no SDK release. */
  state?: string;
};

/**
 * The subscription windows a `transport: process` capsule's harness reports as used. A snapshot
 * of the windows it names: a later event replaces a window of the same name and leaves the others
 * standing. Not a model action; the task keeps working. No `mur` up to v0.8.0 sends it.
 */
export type TaskQuotaEvent = {
  type: "TaskQuotaEvent";
  taskId: TaskId;
  /** At least one window, in the order sent. */
  windows: QuotaWindow[];
  /** The frame's SSE `id:` line, when present — same meaning as on `TaskThinkingOutputEvent`. */
  id?: string;
};

/**
 * What a `transport: process` capsule's harness predicts the person will ask next. Not a model
 * action; the task keeps working. No `mur` up to v0.8.0 sends it.
 */
export type TaskSuggestedPromptEvent = {
  type: "TaskSuggestedPromptEvent";
  taskId: TaskId;
  /** The predicted prompt, never empty. */
  text: string;
  /** The frame's SSE `id:` line, when present — same meaning as on `TaskThinkingOutputEvent`. */
  id?: string;
};

/**
 * A stream event this SDK does not model — an unknown or malformed murmur
 * frame, a `StreamResponse` member it does not read, or a `data:` line that is
 * not JSON. Carries the event's raw shape so a new server event type can be
 * observed without an SDK release.
 */
export type TaskUnknownEvent = {
  type: "TaskUnknownEvent";
  /** The murmur frame's name when the event is an unknown or malformed frame; otherwise the SSE `event:` name, normally `undefined`. */
  eventName: string | undefined;
  /** The SSE `id:` line, if present. */
  id: string | undefined;
  /** The `data:` line, exactly as sent. */
  raw: string;
  /** The parsed JSON-RPC response — `JSON.parse(raw)` — when that succeeds. */
  data?: unknown;
};

/**
 * First event of a `murmur.WatchSession` connection, naming the capsule's
 * conversation mode. Observed values of `conversationMode` are `"stateless"`
 * and `"threaded"`.
 */
export type SessionAckEvent = {
  type: "SessionAckEvent";
  role: string;
  conversationMode: string;
};

/**
 * The replay that follows does not continue from the requested `Last-Event-ID`:
 * the events after it are no longer in the capsule's replay buffer, or that id
 * was never issued by this capsule session (it came from an earlier session,
 * whose ids this one numbers again from 1).
 *
 * `firstAvailableId` is the oldest event the buffer still holds. The replay
 * that follows starts there, and what came between is gone. This event is
 * written before the replay and carries no SSE `id:` line.
 *
 * On `watchSession` the replay runs from 0 when no `lastEventId` is sent, so a
 * first watch of a capsule whose buffer has already evicted events opens with
 * one too. On a task stream (`subscribeToTask`, or `streamTask` resuming after
 * a pause) it is written only when the request carried `Last-Event-ID`.
 */
export type SessionGapEvent = {
  type: "SessionGapEvent";
  firstAvailableId: number;
};

/**
 * This connection's live queue overflowed and `missed` frames were dropped
 * for it specifically — distinct from `SessionGapEvent`, which reports
 * frames evicted from the capsule's shared replay buffer for every
 * connection. Carries no SSE `id:` line and is never seen in a replay.
 */
export type SessionLaggedEvent = {
  type: "SessionLaggedEvent";
  missed: number;
};

/**
 * The capsule shut down. No further events will arrive on this watch.
 *
 * Only ever written on `murmur.WatchSession`, so only yielded by
 * `watchSession` / `watchSessionReconnecting`; `streamTask` shares this same
 * `A2AEvent` union but its connection never receives this frame. A capsule
 * process that exits closes the watch without it.
 */
export type CapsuleClosedEvent = {
  type: "CapsuleClosedEvent";
};

export type A2AEvent =
  | TaskStatusUpdateEvent
  | TaskArtifactUpdateEvent
  | TaskMessageEvent
  | TaskPromptEvent
  | TaskTextOutputEvent
  | TaskThinkingOutputEvent
  | TaskToolCallStartedEvent
  | TaskToolCallProgressEvent
  | TaskQuotaEvent
  | TaskSuggestedPromptEvent
  | SessionAckEvent
  | SessionGapEvent
  | SessionLaggedEvent
  | CapsuleClosedEvent
  | TaskUnknownEvent;
