/** Options accepted by every network-touching SDK call. */
export interface RequestOptions {
  /** Aborts the request when triggered, in addition to the timeout. */
  signal?: AbortSignal;
  /**
   * Milliseconds before the request is aborted. Defaults to 30s.
   *
   * For streaming calls this bounds only the wait for response headers, not the
   * lifetime of the stream that follows — see `idleTimeoutMs`.
   */
  timeoutMs?: number;
  /**
   * Streaming calls only: milliseconds without a single byte arriving before the
   * stream is aborted. Defaults to 60s. Reset by every chunk received, including
   * the capsule's `:heartbeat` comments.
   */
  idleTimeoutMs?: number;
  /** `fetch` implementation to use for this call. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /**
   * Door token, sent as `Authorization: Bearer <token>` on every JSON-RPC request and
   * every stream request. Never sent on the public agent card `GET`. `undefined` or
   * `""` sends no header. A door declaring `network.authentication` refuses every
   * request but its public card without one — see `A2AUnauthorizedError`.
   */
  token?: string;
}

/** `{ authorization: "Bearer <token>" }` when options.token is a non-empty string, else `{}`. The only reader of options.token for the wire. */
export function authorizationHeader(options?: RequestOptions): Record<string, string> {
  const token = options?.token;
  return typeof token === "string" && token !== "" ? { authorization: `Bearer ${token}` } : {};
}

/** `text` with every occurrence of `token` replaced by "[redacted]"; `text` unchanged when `token` is not a non-empty string. */
export function redactToken(text: string, token: string | undefined): string {
  if (typeof token !== "string" || token === "") return text;
  // split/join rather than a RegExp: a token may hold regex metacharacters.
  return text.split(token).join("[redacted]");
}

/**
 * Applies {@link redactToken} to `err.message` and `err.stack` when `err` is an Error
 * and `token` is a non-empty string; returns `err` (same object) either way.
 * Door-supplied text — a response body, a JSON-RPC error message, a fetch failure —
 * can echo the token, and `redactToken` is the one way it is removed.
 */
export function scrubToken(err: unknown, token: string | undefined): unknown {
  if (!(err instanceof Error) || typeof token !== "string" || token === "") return err;
  err.message = redactToken(err.message, token);
  if (typeof err.stack === "string") err.stack = redactToken(err.stack, token);
  return err;
}

/** Resolves the `fetch` implementation a call should use: the caller-supplied one, or the global. */
export function resolveFetch(options?: RequestOptions): typeof fetch {
  return options?.fetch ?? fetch;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Builds a single `AbortSignal` for a request: a timeout, combined by hand
 * with a caller-supplied signal if given. Hand-combined rather than via
 * `AbortSignal.any` (Node 20.3+) since this package's floor is Node 18.
 */
export function requestSignal(options?: RequestOptions): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const callerSignal = options?.signal;
  if (!callerSignal) return timeoutSignal;

  if (timeoutSignal.aborted || callerSignal.aborted) {
    const controller = new AbortController();
    controller.abort(timeoutSignal.aborted ? timeoutSignal.reason : callerSignal.reason);
    return controller.signal;
  }

  const controller = new AbortController();
  const forward = (source: AbortSignal) => controller.abort(source.reason);
  timeoutSignal.addEventListener("abort", () => forward(timeoutSignal), { once: true });
  callerSignal.addEventListener("abort", () => forward(callerSignal), { once: true });
  return controller.signal;
}

/** The A2A protocol version header every JSON-RPC request to a capsule carries. */
export const A2A_VERSION_HEADER = "A2A-Version";
/** The A2A protocol version this SDK speaks. */
export const A2A_PROTOCOL_VERSION = "1.0";
/** The A2A header that names the extensions a request activates. */
export const A2A_EXTENSIONS_HEADER = "A2A-Extensions";
/** Murmur's stream extension: an activated stream also carries murmur frames (task prompts, text, thinking, tool calls, tool results, quota and suggested prompts) under this key in `metadata`. */
export const STREAM_EXTENSION_URI = "https://docs.murmur.nexus/reference/streaming-protocol/#murmur-stream-v1";
