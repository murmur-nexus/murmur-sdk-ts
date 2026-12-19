import { resolveMur } from "./murBinary.js";
import { isObject, malformedOutput, MurListingError, murJsonObject, runMur } from "./murListing.js";

// One conversation, as `mur conversation show --json` prints it.
//
// Where a conversation is kept, which record store holds it and how its lines are
// shaped are mur's: this module reads no file, and turns mur's answer into the
// SDK's types.

export interface ConversationMessage {
  role: string;
  content: unknown;
  id?: string;
  sourceId?: string;
}

export interface Conversation {
  sessionId: string;
  createdAt: Date | undefined;
  messages: ConversationMessage[];
}

/**
 * The conversation a harness holds, as `mur conversation show` names it.
 *
 * On `inference.transport: process` the harness owns the conversation. Murmur
 * writes no messages for it and keeps exactly one thing per context — the opaque
 * session id the harness answers to. That entry is what says a context holds a
 * conversation at all on this transport.
 */
export interface HarnessSession {
  /** What the harness calls this conversation. Opaque: only ever handed back. */
  sessionId: string;
  /** The harness the driver named when the entry was written, e.g. "claude-code". */
  harness: string;
  /** The process driver artifact that drove it. */
  driver: string;
  /** When this context first got a session; survives every later write. */
  createdAt: Date;
  /** When the entry was last written. */
  updatedAt: Date;
}

export interface ConversationOptions {
  /** Path to the `mur` executable to ask. Without it, the first `mur` on $PATH. */
  murBinary?: string;
  /** The record store to read, when the context id is in more than one (`--record`). */
  record?: string;
}

export class SessionNotFoundError extends Error {
  /** The context id that was asked for (the field has always held a `ctx_…` id). */
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`No conversation record found for context "${sessionId}"`);
    this.name = "SessionNotFoundError";
    this.sessionId = sessionId;
  }
}

/** One context as `mur conversation show` printed it. Not exported from index.ts. */
interface ShownContext {
  conversation: Conversation;
  /** header !== null || messages.length > 0: mur holds a conversation.jsonl with something in it. */
  hasRecord: boolean;
  harnessSession: HarnessSession | undefined;
}

function parseShown(binary: string, contextId: string, parsed: Record<string, unknown>, stderr: string): ShownContext {
  const wrong = (what: string) => malformedOutput(binary, "mur conversation show --json", what, stderr);
  const { header, messages, harness_session } = parsed;

  if (header !== null && !isObject(header)) throw wrong("`header` is neither an object nor null");
  let createdAt: Date | undefined;
  if (header !== null && header.created_ms !== undefined) {
    if (typeof header.created_ms !== "number") throw wrong("header.created_ms is not a number");
    createdAt = new Date(header.created_ms);
  }

  if (!Array.isArray(messages)) throw wrong("`messages` is not an array");
  const parsedMessages = messages.map((m: unknown, i: number): ConversationMessage => {
    if (!isObject(m)) throw wrong(`messages[${i}] is not an object`);
    if (typeof m.role !== "string") throw wrong(`messages[${i}].role is not a string`);
    const message: ConversationMessage = { role: m.role, content: m.content };
    if (typeof m.id === "string") message.id = m.id;
    if (typeof m["source-id"] === "string") message.sourceId = m["source-id"];
    return message;
  });

  let harnessSession: HarnessSession | undefined;
  if (harness_session !== null) {
    if (!isObject(harness_session)) throw wrong("`harness_session` is neither an object nor null");
    const str = (key: string): string => {
      const value = harness_session[key];
      if (typeof value !== "string") throw wrong(`harness_session.${key} is not a string`);
      return value;
    };
    const num = (key: string): number => {
      const value = harness_session[key];
      if (typeof value !== "number") throw wrong(`harness_session.${key} is not a number`);
      return value;
    };
    harnessSession = {
      sessionId: str("session_id"),
      harness: str("harness"),
      driver: str("driver"),
      createdAt: new Date(num("created_ms")),
      updatedAt: new Date(num("updated_ms")),
    };
  }

  const conversation: Conversation = { sessionId: contextId, createdAt, messages: parsedMessages };
  return { conversation, hasRecord: header !== null || parsedMessages.length > 0, harnessSession };
}

/**
 * One `mur conversation show --json -- <contextId>`, or undefined for `E-CNV-001` (no
 * such context). Other failures throw as {@link runMur} does, or as a
 * {@link MurListingError} for output that is not the documented object.
 */
export async function showContext(binary: string, contextId: string, record?: string): Promise<ShownContext | undefined> {
  const args = [
    "conversation",
    "show",
    "--json",
    ...(record !== undefined ? [`--record=${record}`] : []),
    // A context id is never a flag, even one that begins with a dash.
    "--",
    contextId,
  ];
  let output;
  try {
    output = await runMur(binary, "mur conversation show --json", args);
  } catch (err) {
    if (err instanceof MurListingError && err.code === "E-CNV-001") return undefined;
    throw err;
  }
  return parseShown(binary, contextId, murJsonObject(binary, "mur conversation show --json", output), output.stderr);
}

/**
 * The recorded conversation of one context, as `mur conversation show` prints it.
 *
 * A context only a harness holds resolves with no messages. Rejects with
 * {@link SessionNotFoundError} when mur finds no such context (`E-CNV-001`), and with a
 * {@link MurListingError} for any other refusal — `E-CNV-002` when the id is in more than
 * one record store, which `options.record` settles, and exit 2, clap's usage error. A `mur`
 * whose `mur version --json` does not say it serves `conversation show --json` at the schema
 * the SDK reads rejects with {@link MurCommandNotServedError} before anything runs. No `mur`
 * at all rejects with {@link MurBinaryNotFoundError}.
 */
export async function getConversation(contextId: string, options?: ConversationOptions): Promise<Conversation> {
  const { binary } = resolveMur(options?.murBinary, ["mur conversation show --json"]);
  const shown = await showContext(binary, contextId, options?.record);
  if (shown === undefined) throw new SessionNotFoundError(contextId);
  return shown.conversation;
}

/**
 * The harness session one context holds, or undefined where it holds none.
 *
 * Undefined covers both a context mur cannot find and one whose harness session mur
 * prints as `null` — every case in which the runtime would start a new conversation.
 * Any other failure rejects as {@link getConversation} does.
 */
export async function getHarnessSession(
  contextId: string,
  options?: ConversationOptions,
): Promise<HarnessSession | undefined> {
  const { binary } = resolveMur(options?.murBinary, ["mur conversation show --json"]);
  const shown = await showContext(binary, contextId, options?.record);
  return shown?.harnessSession;
}
