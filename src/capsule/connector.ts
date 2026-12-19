import { CapsuleHandle } from "./handle.js";
import { requestSignal, resolveFetch, scrubToken, type RequestOptions } from "../a2a/request.js";
import { getExtendedAgentCard } from "../a2a/client.js";
import { parseAgentCard } from "./agent-card.js";

export class CapsuleNotReachableError extends Error {
  constructor(url: string, status: number | "network") {
    const reason = status === "network" ? "network error" : `HTTP ${status}`;
    super(`Capsule at ${url} is not reachable (${reason})`);
    this.name = "CapsuleNotReachableError";
  }
}

/**
 * Connect to an already-running capsule at a known URL.
 * Does not spawn any process. Returns a CapsuleHandle in remote mode.
 * Use for deployed capsules (mur deploy) or any externally managed capsule.
 *
 * Reads the public agent card with a plain `GET`, which never carries a token. When
 * `options.token` is a non-empty string and that card advertises an extended card
 * (an authenticated door), the handle's session id, `capabilities` and `serves` come
 * from `GetExtendedAgentCard` instead, and the handle presents the token on every
 * call. A refused token rejects with `A2AUnauthorizedError`, and any other failure of
 * that request with its `A2AError`, not `CapsuleNotReachableError`. Without a token an
 * authenticated door connects as any door whose card names no session: a synthetic
 * session id, and `capabilities`/`serves` undefined.
 */
export async function connect(rawUrl: string, options?: RequestOptions): Promise<CapsuleHandle> {
  try {
    return await connectUnscrubbed(rawUrl, options);
  } catch (err) {
    throw scrubToken(err, options?.token);
  }
}

async function connectUnscrubbed(rawUrl: string, options?: RequestOptions): Promise<CapsuleHandle> {
  const stripped = rawUrl.replace(/\/+$/, "");

  let normalized: string;
  try {
    const parsed = new URL(stripped);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`URL must use http or https (got ${parsed.protocol})`);
    }
    normalized = parsed.toString().replace(/\/$/, "");
  } catch (err) {
    throw new Error(
      `Invalid capsule URL "${rawUrl}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const agentCardUrl = `${normalized}/.well-known/agent-card.json`;
  const doFetch = resolveFetch(options);
  let res: Response;
  try {
    res = await doFetch(agentCardUrl, { signal: requestSignal(options) });
  } catch {
    throw new CapsuleNotReachableError(rawUrl, "network");
  }

  if (!res.ok) {
    throw new CapsuleNotReachableError(rawUrl, res.status);
  }

  let parsedCard;
  try {
    const raw = await res.json();
    parsedCard = parseAgentCard(raw);
  } catch {
    // proceed with defaults if agent card JSON is malformed
    parsedCard = parseAgentCard(undefined);
  }

  if (typeof options?.token === "string" && options.token !== "" && parsedCard.extendedAgentCard) {
    parsedCard = await getExtendedAgentCard(normalized, { ...options, fetch: doFetch });
  }

  const sessionIdIsSynthetic = parsedCard.sessionId === undefined;
  const sessionId = parsedCard.sessionId ?? `${parsedCard.name}-${Date.now()}`;
  return CapsuleHandle.forRemote(
    normalized,
    parsedCard.name,
    parsedCard.version,
    sessionId,
    doFetch,
    sessionIdIsSynthetic,
    parsedCard.capabilities,
    parsedCard.serves,
    options?.token,
  );
}
