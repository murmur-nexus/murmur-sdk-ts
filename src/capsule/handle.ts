import type { TaskId, TaskStatus, TaskSnapshot, A2AEvent, CancelResult, SessionStopResult } from "../a2a/types.js";
import type { AchievedContainment, LaunchResult } from "./launcher.js";
import type { CapsuleStderr } from "./stderr.js";
import {
  sendTask,
  getTask,
  respond,
  cancelTask,
  stopSession,
  getExtendedAgentCard,
  listTasks,
  type ListTasksQuery,
  type SendOptions,
} from "../a2a/client.js";
import { streamTask, subscribeToTask, watchSession, type SubscribeOptions, type WatchOptions } from "../a2a/stream.js";
import { watchSessionReconnecting, type ReconnectWatchOptions, type ReconnectEvent } from "../a2a/reconnect.js";
import { requestSignal, resolveFetch, type RequestOptions } from "../a2a/request.js";
import { residueSupported } from "./capabilities.js";
import { A2AMethodNotServedError } from "../a2a/errors.js";
import { parseAgentCard } from "./agent-card.js";
import type { AgentCardCapabilities, AgentCardServes } from "./agent-card.js";

const ALIVE_PROBE_TIMEOUT_MS = 5000;

const SIGKILL_FALLBACK_MS = 5000;

interface RemoteHandleInit {
  url: string;
  pid: null;
  sessionId: string;
  name: string;
  version: string;
  process: null;
  stderr: undefined;
  inferenceDriverArtifact: undefined;
  inferenceModel: undefined;
  inferenceEffort: undefined;
  inferenceThinking: undefined;
  fetch?: typeof fetch;
  sessionIdIsSynthetic: boolean;
  capabilities: AgentCardCapabilities | undefined;
  serves: AgentCardServes | undefined;
  token?: string;
}

export class CapsuleHandle {
  readonly url: string;
  readonly pid: number | null;
  readonly sessionId: string;
  readonly name: string;
  readonly version: string;
  /** Value of `inference.driver.artifact` from the capsule manifest, if present. */
  readonly inferenceDriverArtifact: string | undefined;
  /** Value of `inference.model` from the capsule manifest, if present. */
  readonly inferenceModel: string | undefined;
  /** Value of `inference.effort` from the capsule manifest, if present. `undefined` on a handle from an installed-capsule launch, `connect()` or `forRemote`. */
  readonly inferenceEffort: string | undefined;
  /** Value of `inference.thinking` from the capsule manifest, if present. `undefined` on a handle from an installed-capsule launch, `connect()` or `forRemote`. */
  readonly inferenceThinking: string | undefined;
  /** Captured stderr from the local capsule process. `undefined` for remote (`connect()`-obtained) handles, which have no local process. */
  readonly stderr: CapsuleStderr | undefined;
  /** Where this capsule writes its stdout and stderr. `undefined` for remote handles, which launched nothing. The files outlive this process. */
  readonly stdoutPath: string | undefined;
  readonly stderrPath: string | undefined;
  /** `true` when `sessionId` was fabricated by `connect()` because the capsule's agent card reported no session id (the capsule extension's `sessionId`, or the top-level `session_id` of the previous card shape); always `false` for a locally-launched handle, whose session id always comes from `mur run`'s own readiness line. */
  readonly sessionIdIsSynthetic: boolean;
  /** From the capsule's agent card. `undefined` on a locally-launched handle — `mur run --json`'s readiness line does not carry this data; only `connect()` populates it. */
  readonly capabilities: AgentCardCapabilities | undefined;
  /** From the capsule's agent card. `undefined` on a locally-launched handle — `mur run --json`'s readiness line does not carry this data; only `connect()` populates it. */
  readonly serves: AgentCardServes | undefined;
  /**
   * What `mur ps --json` said about this session's containment right after it was launched; see
   * `AchievedContainment`. `undefined` on a remote handle (`connect()`, `forRemote`), which launched
   * nothing.
   */
  readonly containment: AchievedContainment | undefined;

  private readonly process: LaunchResult["process"] | null;
  private readonly fetchImpl: typeof fetch;
  // An ES private field, not TS `private`: `util.inspect`, `JSON.stringify` and
  // `Object.keys` never see it, so the door token cannot leak through a logged handle.
  readonly #token: string | undefined;

  constructor(init: LaunchResult | RemoteHandleInit) {
    this.url = init.url;
    this.pid = init.pid;
    this.sessionId = init.sessionId;
    this.name = init.name;
    this.version = init.version;
    this.inferenceDriverArtifact = init.inferenceDriverArtifact;
    this.inferenceModel = init.inferenceModel;
    this.inferenceEffort = init.inferenceEffort;
    this.inferenceThinking = init.inferenceThinking;
    this.stderr = init.stderr;
    this.stdoutPath = "stdoutPath" in init ? init.stdoutPath : undefined;
    this.stderrPath = "stderrPath" in init ? init.stderrPath : undefined;
    this.sessionIdIsSynthetic = init.sessionIdIsSynthetic;
    this.capabilities = init.capabilities;
    this.serves = init.serves;
    this.containment = "containment" in init ? init.containment : undefined;
    this.process = init.process;
    this.fetchImpl = resolveFetch({ fetch: "fetch" in init ? init.fetch : undefined });
    this.#token = "token" in init ? init.token : undefined;
  }

  /** Create a handle for a remotely-managed capsule (no local process). */
  static forRemote(
    url: string,
    name: string,
    version: string,
    sessionId: string,
    fetchImpl?: typeof fetch,
    sessionIdIsSynthetic?: boolean,
    capabilities?: AgentCardCapabilities,
    serves?: AgentCardServes,
    token?: string,
  ): CapsuleHandle {
    return new CapsuleHandle({
      url,
      pid: null,
      sessionId,
      name,
      version,
      process: null,
      stderr: undefined,
      inferenceDriverArtifact: undefined,
      inferenceModel: undefined,
      inferenceEffort: undefined,
      inferenceThinking: undefined,
      fetch: fetchImpl,
      sessionIdIsSynthetic: sessionIdIsSynthetic ?? false,
      capabilities,
      serves,
      token,
    });
  }

  /**
   * Options merged with this handle's configured `fetch` and door token, unless the caller
   * overrides either. A per-call `token: ""` deliberately sends none.
   */
  private withDefaults(options?: RequestOptions): RequestOptions {
    return { ...options, fetch: options?.fetch ?? this.fetchImpl, token: options?.token ?? this.#token };
  }

  /** Runs `fn` with this handle's configured `fetch` merged in, wrapping any failure with exit context. */
  private async call<T>(
    options: RequestOptions | undefined,
    fn: (options: RequestOptions) => Promise<T>,
  ): Promise<T> {
    try {
      return await fn(this.withDefaults(options));
    } catch (err) {
      throw await this.withExitContext(err);
    }
  }

  /**
   * The local process's exit code, or `null` if it hasn't exited (or this is a remote handle with no local process).
   *
   * This is the `mur run` process's own exit code. `mur run` exits 1 when the
   * task it was launched with (`--task`) did not complete. It also exits 1
   * when the session reaches `LaunchOptions.deadline`, with `error[E-RUN-053]`
   * in its stderr, and the task it was running then ends `canceled`. This SDK
   * launches without a task (it sends work over A2A), so the code does not say
   * whether a task sent via `sendTask`/`streamTask` succeeded — read that from
   * `getTask`/`streamTask`. A launch that never receives a task ends after its
   * idle wait (when its lifecycle has an idle timeout) with exit 0 and makes no
   * model call.
   */
  get exitCode(): number | null {
    return this.process ? this.process.exitCode : null;
  }

  /** The signal that terminated the local process, or `null` if it wasn't signal-killed (or this is a remote handle with no local process). */
  get signalCode(): NodeJS.Signals | null {
    return this.process ? this.process.signalCode : null;
  }

  /**
   * True if the capsule is still running. For a remote capsule, probes the
   * capsule's agent-card endpoint and, when the card reports a session id (the capsule
   * extension's `sessionId`, or the top-level `session_id` of the previous card shape),
   * compares it against `expectedSessionId` (defaulting to this handle's own
   * `sessionId`) — a fresh capsule answering at the same address is not
   * "alive" in the sense this handle means. Falls back to bare reachability
   * when the card carries no session id (an old runtime, or a malformed
   * card).
   *
   * When the card advertises an extended card (an authenticated door) and this handle
   * holds a token, the session id is read from `GetExtendedAgentCard` instead: a refused
   * token, any other failure, or an extended card naming no session is `false`.
   * Without a token an authenticated door's card names no session, so it falls back to
   * bare reachability as above.
   */
  async isAlive(expectedSessionId?: string): Promise<boolean> {
    if (!this.process) {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.url}/.well-known/agent-card.json`, {
          signal: requestSignal({ timeoutMs: ALIVE_PROBE_TIMEOUT_MS }),
        });
      } catch {
        return false;
      }
      if (!res.ok) return false;
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        body = undefined;
      }
      const card = parseAgentCard(body);
      const token = this.#token;
      if (card.extendedAgentCard && typeof token === "string" && token !== "") {
        let extended;
        try {
          extended = await getExtendedAgentCard(this.url, { fetch: this.fetchImpl, timeoutMs: ALIVE_PROBE_TIMEOUT_MS, token });
        } catch {
          return false;
        }
        return extended.sessionId !== undefined && extended.sessionId === (expectedSessionId ?? this.sessionId);
      }
      const { sessionId } = card;
      if (sessionId === undefined) return true;
      return sessionId === (expectedSessionId ?? this.sessionId);
    }
    return this.process.exitCode === null && this.process.signalCode === null;
  }

  /** Send SIGTERM to the capsule process and wait for it to exit. No-op for remote capsules. */
  /**
   * Let go of the capsule so this process can exit while it keeps running.
   *
   * Unrefs the child and the pipes this handle reads, which is what keeps Node's
   * event loop from holding the process open — the capsule itself is unaffected and
   * goes on serving. Only meaningful for a capsule launched with
   * `LaunchOptions.detached`: without it the capsule shares this process's group and
   * has no protection from a signal aimed at the group.
   *
   * Nothing records where a detached capsule is, so a caller that means to find it
   * again has to write that down before exiting.
   */
  detach(): void {
    if (!this.process) return;
    // Nothing to release but the child itself. Its stdout and stderr are files, not pipes
    // back to here, so this process leaving takes no reader away from it and its next
    // write is as safe as its first — which is what lets a capsule outlive a window at
    // all. See logFollow.ts.
    this.process.unref();
  }

  async kill(): Promise<void> {
    if (!this.process) return;
    if (!(await this.isAlive())) return;

    const proc = this.process;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }, SIGKILL_FALLBACK_MS);
      timer.unref?.();

      proc.once("close", () => {
        clearTimeout(timer);
        resolve();
      });

      proc.kill("SIGTERM");
    });
  }

  /**
   * If the capsule process has exited, rethrow `err` wrapped with the exit
   * status — a connection failure against a dead capsule is otherwise an opaque
   * `ECONNREFUSED`. Returns the original error untouched if the process is alive.
   */
  private async withExitContext(err: unknown): Promise<Error> {
    if (await this.isAlive()) return err instanceof Error ? err : new Error(String(err));
    if (!this.process) return err instanceof Error ? err : new Error(String(err));
    const detail = err instanceof Error ? err.message : String(err);
    return new Error(
      `Capsule process is no longer running (exit code ${this.process.exitCode}, ` +
        `signal ${this.process.signalCode}). Note: a capsule in lifecycle ` +
        `task_acceptance:single exits after one task — use queue + sleep to keep ` +
        `it serving. Original error: ${detail}`,
    );
  }

  /** Send a task to this capsule. */
  async sendTask(message: string, options?: SendOptions): Promise<TaskId> {
    return this.call(options, (opts) => sendTask(this.url, message, opts));
  }

  /** Poll the current state of a task on this capsule. */
  async getTask(taskId: TaskId, options?: RequestOptions): Promise<TaskStatus> {
    return this.call(options, (opts) => getTask(this.url, taskId, opts));
  }

  /** Respond to a task on this capsule that is in `input-required` state. The message names `taskId`, and the capsule continues only that task. */
  async respond(taskId: TaskId, message: string, options?: RequestOptions): Promise<void> {
    return this.call(options, (opts) => respond(this.url, taskId, message, opts));
  }

  /** Cancel a running task on this capsule. Rejects with `A2ATaskNotCancelableError` if the task is already terminal, and with `A2ATaskNotFoundError` for an unknown id. */
  async cancelTask(taskId: TaskId, options?: RequestOptions): Promise<CancelResult> {
    const result = await this.call(options, (opts) => cancelTask(this.url, taskId, opts));
    return { ...result, residueSupported: residueSupported(this.version) };
  }

  /**
   * Cancel every live task in this session and report what it leaves running.
   * Idempotent and never ends the capsule process — see {@link stopSession}.
   * Checks this handle's `serves.methods` (from the card's door extension) first when known, rejecting with
   * {@link A2AMethodNotServedError} before making any network call if the
   * capsule's agent card explicitly does not list `murmur.StopSession`. If `serves`
   * is unknown (a locally-launched handle, or a card predating discovery),
   * the call proceeds and lets the capsule itself answer.
   */
  async stopSession(options?: RequestOptions): Promise<SessionStopResult> {
    if (this.serves && !this.serves.methods.includes("murmur.StopSession")) {
      throw new A2AMethodNotServedError("murmur.StopSession", this.url);
    }
    return this.call(options, (opts) => stopSession(this.url, opts));
  }

  /**
   * List every task this capsule's door lets the caller see, each once. See {@link listTasks}.
   * Rejects with {@link A2AMethodNotServedError}, before any network call, when this handle's
   * `serves.methods` is known and does not list `ListTasks`.
   */
  async listTasks(query?: ListTasksQuery, options?: RequestOptions): Promise<TaskSnapshot[]> {
    if (this.serves && !this.serves.methods.includes("ListTasks")) {
      throw new A2AMethodNotServedError("ListTasks", this.url);
    }
    return this.call(options, (opts) => listTasks(this.url, query, opts));
  }

  /**
   * Follow one task on this capsule until its terminal status. See {@link subscribeToTask}.
   * Rejects with {@link A2AMethodNotServedError}, before any network call, when this handle's
   * `serves.methods` is known and does not list `SubscribeToTask`.
   */
  async *subscribeToTask(taskId: TaskId, options?: SubscribeOptions): AsyncIterable<A2AEvent> {
    if (this.serves && !this.serves.methods.includes("SubscribeToTask")) {
      throw new A2AMethodNotServedError("SubscribeToTask", this.url);
    }
    try {
      yield* subscribeToTask(this.url, taskId, this.withDefaults(options));
    } catch (err) {
      throw await this.withExitContext(err);
    }
  }

  /**
   * Send a message to this capsule and stream the resulting task's events until
   * it ends, past an input-required pause. See {@link streamTask}.
   */
  async *streamTask(message: string, options?: SendOptions): AsyncIterable<A2AEvent> {
    try {
      yield* streamTask(this.url, message, this.withDefaults(options));
    } catch (err) {
      throw await this.withExitContext(err);
    }
  }

  /**
   * Watch every event this capsule emits, across every task, for as long as the
   * capsule lives. See {@link watchSession} — with {@link CapsuleHandle.sendTask}
   * this is what lets more than one task be followed at once.
   */
  async *watchSession(options?: WatchOptions): AsyncIterable<A2AEvent> {
    try {
      yield* watchSession(this.url, this.withDefaults(options));
    } catch (err) {
      throw await this.withExitContext(err);
    }
  }

  /**
   * Watch every event this capsule emits, across every task and across any
   * dropped connection, for as long as the capsule lives. See
   * {@link watchSessionReconnecting}.
   */
  async *watchSessionReconnecting(options?: ReconnectWatchOptions): AsyncIterable<ReconnectEvent> {
    try {
      yield* watchSessionReconnecting(this.url, this.withDefaults(options));
    } catch (err) {
      throw await this.withExitContext(err);
    }
  }
}
