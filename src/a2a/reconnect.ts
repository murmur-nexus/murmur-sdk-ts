import type { A2AEvent } from "./types.js";
import type { RequestOptions } from "./request.js";
import { watchSession } from "./stream.js";
import { A2AUnauthorizedError } from "./errors.js";

export interface ReconnectWatchOptions extends RequestOptions {
  /**
   * Milliseconds of silence before a connection is abandoned and retried.
   * Defaults to 20000: the capsule's heartbeat fires every 15s, measured from
   * connection open and not reset by frame traffic, so 15s is the longest
   * possible silence on a healthy connection; the extra 5s is margin for host
   * scheduling jitter (a suspended process, a loaded host), not network
   * latency — this daemon is always loopback. 0 disables the timeout.
   */
  idleTimeoutMs?: number;
  /**
   * Milliseconds to wait before retrying after a dropped connection. Defaults
   * to 500. Not a backoff schedule — just enough to keep a permanently
   * unreachable capsule from becoming a hot retry loop. There is no cap on
   * the number of attempts; a caller that wants one cancels via `signal`.
   */
  reconnectDelayMs?: number;
}

/**
 * A connection ended without `CapsuleClosedEvent` and the driver is about to
 * reconnect; frames may have been missed between this event and the next
 * `SessionAckEvent`.
 */
export type ConnectionLostEvent = {
  type: "ConnectionLostEvent";
  reason: string;
};

export type ReconnectEvent = A2AEvent | ConnectionLostEvent;

/** The id this event would resume from, or `undefined` for an event that carries none. */
function eventCursorId(event: A2AEvent): string | undefined {
  switch (event.type) {
    case "TaskStatusUpdateEvent":
    case "TaskArtifactUpdateEvent":
    case "TaskMessageEvent":
    case "TaskPromptEvent":
    case "TaskTextOutputEvent":
    case "TaskThinkingOutputEvent":
    case "TaskToolCallStartedEvent":
    case "TaskToolCallProgressEvent":
    case "TaskQuotaEvent":
    case "TaskSuggestedPromptEvent":
    case "TaskUnknownEvent":
      return event.id;
    case "SessionAckEvent":
    case "SessionGapEvent":
    case "SessionLaggedEvent":
    case "CapsuleClosedEvent":
      return undefined;
  }
}

/**
 * Watch a capsule's whole event feed like `watchSession`, but survive a
 * dropped connection: reconnect automatically, resuming from the id of the
 * last event this driver actually saw rather than replaying from the start.
 * Murmur's shared event buffer assigns one monotonically increasing id per
 * capsule session — not per task, and not reset by a reconnect — and `0`
 * means "replay from the start," so `Last-Event-ID: 0` is sent only on the
 * very first connection, when there is nothing yet to resume from.
 *
 * `CapsuleClosedEvent` ends the stream for good (nothing to reconnect to).
 * Any other way the connection ends — idle timeout, transport failure, or
 * the body simply ending without a `capsule-closed` frame — is treated as a
 * lost connection and triggers a reconnect, unless the caller's own
 * `options.signal` is what caused it. A capsule process that exits closes the
 * `murmur.WatchSession` connection without `CapsuleClosedEvent`, so the driver
 * keeps reconnecting until the caller aborts through `options.signal`.
 *
 * A door that refuses the token (`options.token` missing, wrong, or lacking the
 * scope) ends the iteration with that {@link A2AUnauthorizedError} instead of
 * reconnecting: a token is valid for the life of its session, so retrying with
 * the same one cannot succeed.
 *
 * One loss is inherent to this scheme and cannot be recovered by this
 * driver:
 *
 * - A frame lost from the per-connection 128-frame live queue is
 *   unrecoverable if it has also aged out of the 512-frame shared replay
 *   buffer by the time a reconnect completes. This driver recovers
 *   everything still in the 512-frame buffer, reported by the capsule as a
 *   `SessionGapEvent` when the requested cursor has already fallen out of
 *   it; it cannot recover what has fallen out of both.
 */
export async function* watchSessionReconnecting(
  baseUrl: string,
  options?: ReconnectWatchOptions,
): AsyncIterable<ReconnectEvent> {
  const idleTimeoutMs = options?.idleTimeoutMs ?? 20_000;
  const reconnectDelayMs = options?.reconnectDelayMs ?? 500;
  let lastEventId = "0";

  while (true) {
    let closed = false;
    try {
      for await (const event of watchSession(baseUrl, { ...options, lastEventId, idleTimeoutMs })) {
        const id = eventCursorId(event);
        if (id !== undefined) lastEventId = id;
        yield event;
        if (event.type === "CapsuleClosedEvent") {
          closed = true;
        }
      }
    } catch (err) {
      if (options?.signal?.aborted) throw err;
      // A token is valid for its session's whole life, so the same token cannot succeed on a retry.
      if (err instanceof A2AUnauthorizedError) throw err;
      yield { type: "ConnectionLostEvent", reason: err instanceof Error ? err.message : String(err) };
      if (reconnectDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, reconnectDelayMs));
      continue;
    }

    if (closed) return;
    yield { type: "ConnectionLostEvent", reason: "connection ended without capsule-closed" };
    if (reconnectDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, reconnectDelayMs));
  }
}
