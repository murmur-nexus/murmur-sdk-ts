import { authorizationHeader, redactToken, type RequestOptions } from "./request.js";
import type { TaskStatus } from "./types.js";

/** The JSON-RPC error codes murmur's door answers, as listed in murmur's `docs/content/reference/agent-card.md#errors`. */
export const TASK_NOT_FOUND_CODE = -32001;
export const TASK_NOT_CANCELABLE_CODE = -32002;
export const UNSUPPORTED_OPERATION_CODE = -32004;
export const CONTENT_TYPE_NOT_SUPPORTED_CODE = -32005;
export const VERSION_NOT_SUPPORTED_CODE = -32009;

export type A2AErrorKind = "transport" | "abort" | "protocol" | "refused";

/** Base class for all errors thrown by the A2A client/stream layer. Not directly constructible — switch on `.kind` or use `instanceof`. */
export abstract class A2AError extends Error {
  abstract readonly kind: A2AErrorKind;
}

/** A network-level failure reaching the capsule, or a non-`ok` HTTP response. */
export class A2ATransportError extends A2AError {
  readonly kind = "transport" as const;

  constructor(message: string) {
    super(message);
    this.name = "A2ATransportError";
  }
}

/** The request's timeout fired, or a caller-supplied `AbortSignal` fired. */
export class A2AAbortError extends A2AError {
  readonly kind = "abort" as const;

  constructor(message: string) {
    super(message);
    this.name = "A2AAbortError";
  }
}

/** The response body failed to parse as JSON, or a JSON-RPC response was missing an expected field. */
export class A2AProtocolError extends A2AError {
  readonly kind = "protocol" as const;

  constructor(message: string) {
    super(message);
    this.name = "A2AProtocolError";
  }
}

/** The capsule understood the request and declined it (a JSON-RPC `error` field), as opposed to a transport or protocol problem. */
export class A2ARefusedError extends A2AError {
  readonly kind = "refused" as const;
  readonly code: number;

  constructor(message: string, code: number) {
    super(message);
    this.name = "A2ARefusedError";
    this.code = code;
  }
}

/** `cancelTask` was called on a task that had already ended: the capsule answered `-32002`, or returned the task in a state other than canceled. `code` is always -32002. */
export class A2ATaskNotCancelableError extends A2ARefusedError {
  readonly status: TaskStatus;

  constructor(message: string, status: TaskStatus) {
    super(message, TASK_NOT_CANCELABLE_CODE);
    this.name = "A2ATaskNotCancelableError";
    this.status = status;
  }
}

/** The capsule holds no task with this id, or none the caller may see (`-32001`). */
export class A2ATaskNotFoundError extends A2ARefusedError {
  readonly taskId: string | undefined;

  constructor(message: string, taskId: string | undefined) {
    super(message, TASK_NOT_FOUND_CODE);
    this.name = "A2ATaskNotFoundError";
    this.taskId = taskId;
  }
}

/** The capsule does not read a part the message carried (`-32005`). This SDK sends text parts only, so expect this only from an agent other than murmur. */
export class A2AContentTypeNotSupportedError extends A2ARefusedError {
  readonly partIndex: number | undefined;
  readonly mediaType: string | undefined;

  constructor(message: string, partIndex: number | undefined, mediaType: string | undefined) {
    super(message, CONTENT_TYPE_NOT_SUPPORTED_CODE);
    this.name = "A2AContentTypeNotSupportedError";
    this.partIndex = partIndex;
    this.mediaType = mediaType;
  }
}

/**
 * The capsule does not accept A2A 1.0 (`-32009`); `supportedVersions` names what it does accept.
 * A capsule whose door speaks A2A 0.3 never sends this: it ignores the version header
 * and answers the A2A 1.0 method names with `-32601`, a plain {@link A2ARefusedError}.
 */
export class A2AVersionNotSupportedError extends A2ARefusedError {
  readonly supportedVersions: string[];

  constructor(message: string, supportedVersions: string[]) {
    super(message, VERSION_NOT_SUPPORTED_CODE);
    this.name = "A2AVersionNotSupportedError";
    this.supportedVersions = supportedVersions;
  }
}

/** A `CapsuleHandle` method was called whose JSON-RPC method the handle's agent card's `serves.methods` does not list. */
export class A2AMethodNotServedError extends A2AError {
  readonly kind = "refused" as const;
  readonly method: string;

  constructor(method: string, url: string) {
    super(`${method} is not listed in ${url}'s agent card serves.methods — this capsule does not answer it`);
    this.name = "A2AMethodNotServedError";
    this.method = method;
  }
}

/**
 * The door refused the request's token: HTTP 401 (no token, or one this session did not mint) or 403
 * (a token whose credential lacks the method's scope, or a peer-origin request). Not a transport
 * failure and not an unreachable capsule — the door answered, and said no.
 */
export class A2AUnauthorizedError extends A2AError {
  readonly kind = "refused" as const;
  readonly method: string;
  readonly status: 401 | 403;
  /**
   * The body's `error` code — "unauthenticated", "invalid_token", "insufficient_scope", "peer_not_accepted" — or undefined
   * when the body carried none. The token the request presented is replaced by `[redacted]` wherever it appears.
   */
  readonly reason: string | undefined;
  /**
   * The scope a 403 names in `www-authenticate`'s `scope="…"`, else undefined. The token the request presented is
   * replaced by `[redacted]` wherever it appears.
   */
  readonly scope: string | undefined;
  /** Whether the refused request carried a token. */
  readonly tokenPresented: boolean;

  constructor(method: string, status: 401 | 403, reason: string | undefined, scope: string | undefined, tokenPresented: boolean) {
    // Built from these arguments alone, never from the door's body text, which could echo the token.
    super(
      `${method} refused: HTTP ${status}${reason ? ` ${reason}` : ""}${scope ? ` (scope ${scope})` : ""} — ${
        tokenPresented ? "the door did not accept the token presented" : "no token was presented"
      }`,
    );
    this.name = "A2AUnauthorizedError";
    this.method = method;
    this.status = status;
    this.reason = reason;
    this.scope = scope;
    this.tokenPresented = tokenPresented;
  }
}

/**
 * For a 401/403 Response: reads the JSON body's `error` (if parseable) and `www-authenticate`'s scope="…", and builds
 * the A2AUnauthorizedError. `tokenPresented` is whether `options` put an `Authorization` header on the request, and
 * `reason` and `scope` pass through {@link redactToken} with `options.token`, since both are door-supplied text that
 * could echo it. Never throws on an unreadable body.
 */
export async function unauthorizedFrom(
  method: string,
  response: Response,
  options: RequestOptions | undefined,
): Promise<A2AUnauthorizedError> {
  const tokenPresented = authorizationHeader(options).authorization !== undefined;
  let reason: string | undefined;
  try {
    const body: unknown = JSON.parse(await response.text());
    const code = typeof body === "object" && body !== null ? (body as Record<string, unknown>).error : undefined;
    if (typeof code === "string" && code !== "") reason = code;
  } catch {
    reason = undefined;
  }
  const challenge = response.headers?.get?.("www-authenticate") ?? "";
  const scope = /\bscope="([^"]*)"/.exec(challenge)?.[1] || undefined;
  return new A2AUnauthorizedError(
    method,
    response.status === 403 ? 403 : 401,
    reason === undefined ? undefined : redactToken(reason, options?.token),
    scope === undefined ? undefined : redactToken(scope, options?.token),
    tokenPresented,
  );
}
