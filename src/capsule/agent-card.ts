export interface AgentCardCapabilities {
  tools: string[];
  shell: boolean;
  network: boolean;
  streaming: boolean;
}

export interface AgentCardServes {
  methods: string[];
  planes: string[];
}

export interface ParsedAgentCard {
  name: string;
  version: string;
  sessionId: string | undefined;
  capabilities: AgentCardCapabilities | undefined;
  serves: AgentCardServes | undefined;
  /** `true` on an authenticated door's card: the door serves an extended card, read with `getExtendedAgentCard` and a token, carrying the capsule extension (session id, tools, planes) its public card omits. */
  extendedAgentCard: boolean;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function parseCapabilities(value: unknown): AgentCardCapabilities | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (
    isStringArray(v.tools) &&
    typeof v.shell === "boolean" &&
    typeof v.network === "boolean" &&
    typeof v.streaming === "boolean"
  ) {
    return { tools: v.tools, shell: v.shell, network: v.network, streaming: v.streaming };
  }
  return undefined;
}

function parseServes(value: unknown): AgentCardServes | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (isStringArray(v.methods) && isStringArray(v.planes)) {
    return { methods: v.methods, planes: v.planes };
  }
  return undefined;
}

const CAPSULE_EXTENSION_SUFFIX = "#murmur-capsule-v1";
const DOOR_EXTENSION_SUFFIX = "#murmur-door-v1";

/** `params` of the first `capabilities.extensions` entry whose `uri` is a string ending `suffix`; undefined if none. Never matches by position. */
function extensionParams(card: Record<string, unknown>, suffix: string): Record<string, unknown> | undefined {
  const caps = card.capabilities;
  if (typeof caps !== "object" || caps === null) return undefined;
  const extensions = (caps as Record<string, unknown>).extensions;
  if (!Array.isArray(extensions)) return undefined;
  for (const entry of extensions) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.uri === "string" && e.uri.endsWith(suffix)) {
      return typeof e.params === "object" && e.params !== null ? (e.params as Record<string, unknown>) : undefined;
    }
  }
  return undefined;
}

/**
 * Parses a capsule's `/.well-known/agent-card.json` response. Never throws —
 * the input is untrusted JSON from a network response, so every field falls
 * back independently rather than rejecting the whole document.
 *
 * Reads the A2A v1.0 card: the session id, `tools`/`shell`/`network` and
 * `planes` come from the capsule extension (`...#murmur-capsule-v1`), the
 * served `methods` from the door extension (`...#murmur-door-v1`), and
 * `streaming` from `capabilities.streaming`. Extensions are located by `uri`,
 * never by position. Each field falls back to the previous card shape
 * (top-level `session_id` and `serves`, and `capabilities` carrying all four
 * keys) when the v1.0 source is absent or incomplete. `capabilities` and
 * `serves` are all-or-nothing: no partial object is ever returned.
 */
export function parseAgentCard(raw: unknown): ParsedAgentCard {
  if (typeof raw !== "object" || raw === null) {
    return {
      name: "remote-capsule",
      version: "0.0.0",
      sessionId: undefined,
      capabilities: undefined,
      serves: undefined,
      extendedAgentCard: false,
    };
  }

  const v = raw as Record<string, unknown>;

  const name = typeof v.name === "string" && v.name ? v.name : "remote-capsule";
  const version = typeof v.version === "string" && v.version ? v.version : "0.0.0";

  const capsule = extensionParams(v, CAPSULE_EXTENSION_SUFFIX);
  const door = extensionParams(v, DOOR_EXTENSION_SUFFIX);

  // The top-level `session_id` / `serves` and the whole-block `capabilities`
  // fallbacks exist for capsules that serve the previous card shape, until
  // they end. They can go once those capsules are not a concern.
  let sessionId: string | undefined;
  if (typeof capsule?.sessionId === "string" && capsule.sessionId) {
    sessionId = capsule.sessionId;
  } else if (typeof v.session_id === "string" && v.session_id) {
    sessionId = v.session_id;
  }

  const streaming =
    typeof v.capabilities === "object" && v.capabilities !== null
      ? (v.capabilities as Record<string, unknown>).streaming
      : undefined;
  let capabilities: AgentCardCapabilities | undefined;
  if (
    capsule &&
    isStringArray(capsule.tools) &&
    typeof capsule.shell === "boolean" &&
    typeof capsule.network === "boolean" &&
    typeof streaming === "boolean"
  ) {
    capabilities = { tools: capsule.tools, shell: capsule.shell, network: capsule.network, streaming };
  } else {
    capabilities = parseCapabilities(v.capabilities);
  }

  let serves: AgentCardServes | undefined;
  if (door && capsule && isStringArray(door.methods) && isStringArray(capsule.planes)) {
    serves = { methods: door.methods, planes: capsule.planes };
  } else {
    serves = parseServes(v.serves);
  }

  const extendedAgentCard =
    typeof v.capabilities === "object" && v.capabilities !== null
      ? (v.capabilities as Record<string, unknown>).extendedAgentCard === true
      : false;

  return { name, version, sessionId, capabilities, serves, extendedAgentCard };
}
