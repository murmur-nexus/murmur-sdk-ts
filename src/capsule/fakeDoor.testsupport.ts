// A stand-in murmur door for tests: a loopback HTTP server answering the agent card and
// the JSON-RPC methods the way murmur main does, public or authenticated. Imported by
// test files only; nothing in index.ts exports it.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { UNSUPPORTED_OPERATION_CODE } from "../a2a/errors.js";

export interface FakeDoorOptions {
  /** undefined → a public door; a string → an authenticated door accepting exactly this token. */
  token: string | undefined;
  sessionId: string;
  /** Methods for which a *valid* token is answered 403 insufficient_scope (www-authenticate scope="<method>"). */
  scopeDenied?: string[];
  /** When true, after a valid token: SendMessage → HTTP 500 whose body contains the received Authorization header; GetTask → JSON-RPC error {code:-32603, message:"saw <Authorization header>"}; SendStreamingMessage → HTTP 500 echoing it; murmur.WatchSession → an SSE stream whose one data: line is a JSON-RPC error echoing it. */
  echoAuthorization?: boolean;
}

export interface FakeDoorRequest {
  httpMethod: string;
  path: string;
  rpcMethod: string | undefined;
  authorization: string | undefined;
}

export interface FakeDoor {
  /** "http://127.0.0.1:<port>" */
  url: string;
  /** "127.0.0.1:<port>", as a record's `url`. */
  hostPort: string;
  requests: FakeDoorRequest[];
  close(): Promise<void>;
}

const STREAM_URI = "https://docs.murmur.nexus/reference/streaming-protocol/#murmur-stream-v1";
const DOOR_URI = "https://docs.murmur.nexus/reference/agent-card/#murmur-door-v1";
const CAPSULE_URI = "https://docs.murmur.nexus/reference/agent-card/#murmur-capsule-v1";

const DOOR_METHODS = [
  "SendMessage",
  "SendStreamingMessage",
  "murmur.WatchSession",
  "GetTask",
  "ListTasks",
  "CancelTask",
  "SubscribeToTask",
  "murmur.StopSession",
];

/** The card `GET /.well-known/agent-card.json` answers: no capsule extension on an authenticated door. */
function publicCard(authenticated: boolean, sessionId: string): Record<string, unknown> {
  const extensions: Record<string, unknown>[] = [
    {
      uri: DOOR_URI,
      required: false,
      params: { methods: authenticated ? [...DOOR_METHODS, "GetExtendedAgentCard"] : DOOR_METHODS },
    },
    { uri: STREAM_URI, required: false },
  ];
  if (!authenticated) extensions.push(capsuleExtension(sessionId));
  const card: Record<string, unknown> = {
    name: "fake",
    version: "0.1.0",
    description: "a fake murmur door",
    supportedInterfaces: [{ url: "http://127.0.0.1/", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: authenticated, extensions },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [],
  };
  if (authenticated) {
    card.securitySchemes = { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } };
    card.securityRequirements = [{ schemes: { bearer: { list: [] } } }];
  }
  return card;
}

function capsuleExtension(sessionId: string): Record<string, unknown> {
  return { uri: CAPSULE_URI, required: false, params: { sessionId, tools: [], shell: true, network: true, planes: [] } };
}

/** The public card of an authenticated door with the capsule extension added, as `GetExtendedAgentCard` answers. */
function extendedCard(sessionId: string): Record<string, unknown> {
  const card = publicCard(true, sessionId);
  const caps = card.capabilities as { extensions: Record<string, unknown>[] };
  caps.extensions = [...caps.extensions, capsuleExtension(sessionId)];
  return card;
}

const task = (taskId: string, state: string) => ({ task: { id: taskId, contextId: "ctx_1", status: { state } } });
const statusUpdate = (taskId: string, state: string) => ({ statusUpdate: { taskId, contextId: "ctx_1", status: { state } } });
const sessionFrame = (payload: Record<string, unknown>) => ({
  message: {
    messageId: `msg_${String(payload.frame)}`,
    role: "ROLE_AGENT",
    parts: [{ mediaType: "text/plain", text: String(payload.frame) }],
    metadata: { [STREAM_URI]: payload },
  },
});

/** One SSE event: an optional id line and one data line holding a JSON-RPC response whose result is `result`. */
function sse(result: unknown, id?: number): string {
  return `${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export function startFakeDoor(options: FakeDoorOptions): Promise<FakeDoor> {
  const requests: FakeDoorRequest[] = [];
  const authenticated = options.token !== undefined;

  const server = createServer(async (req, res) => {
    const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const path = req.url ?? "/";

    if (req.method === "GET" && path === "/.well-known/agent-card.json") {
      requests.push({ httpMethod: "GET", path, rpcMethod: undefined, authorization });
      sendJson(res, 200, publicCard(authenticated, options.sessionId));
      return;
    }
    if (req.method !== "POST" || path !== "/") {
      requests.push({ httpMethod: req.method ?? "", path, rpcMethod: undefined, authorization });
      sendJson(res, 404, { error: "not_found", message: "no such route" });
      return;
    }

    let rpc: { id?: unknown; method?: unknown } = {};
    try {
      rpc = JSON.parse(await readBody(req)) as typeof rpc;
    } catch {
      rpc = {};
    }
    const method = typeof rpc.method === "string" ? rpc.method : undefined;
    const id = rpc.id ?? null;
    requests.push({ httpMethod: "POST", path, rpcMethod: method, authorization });

    if (authenticated) {
      if (authorization === undefined) {
        sendJson(
          res,
          401,
          { error: "unauthenticated", message: "this door requires a bearer token" },
          { "www-authenticate": 'Bearer realm="fake"' },
        );
        return;
      }
      const match = /^(\S+) (.*)$/.exec(authorization);
      if (!match || match[1].toLowerCase() !== "bearer" || match[2] !== options.token) {
        sendJson(
          res,
          401,
          { error: "invalid_token", message: "the token presented was not minted by this session" },
          { "www-authenticate": 'Bearer realm="fake", error="invalid_token"' },
        );
        return;
      }
      if (method !== undefined && options.scopeDenied?.includes(method)) {
        sendJson(
          res,
          403,
          { error: "insufficient_scope", message: `credential 'watcher' does not reach ${method}` },
          { "www-authenticate": `Bearer realm="fake", error="insufficient_scope", scope="${method}"` },
        );
        return;
      }
    }

    const result = (value: unknown) => sendJson(res, 200, { jsonrpc: "2.0", id, result: value });
    const error = (code: number, message: string) => sendJson(res, 200, { jsonrpc: "2.0", id, error: { code, message } });
    const echo = options.echoAuthorization === true;

    switch (method) {
      case "GetExtendedAgentCard":
        if (authenticated) result(extendedCard(options.sessionId));
        else error(UNSUPPORTED_OPERATION_CODE, "this door serves no extended agent card");
        return;
      case "SendMessage":
        if (echo) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end(`internal error handling request with authorization ${authorization}`);
          return;
        }
        result({ task: { id: "tsk_1", contextId: "ctx_1", status: { state: "TASK_STATE_SUBMITTED" } } });
        return;
      case "GetTask":
        if (echo) {
          error(-32603, `saw ${authorization}`);
          return;
        }
        result({
          id: "tsk_1",
          contextId: "ctx_1",
          status: { state: "TASK_STATE_COMPLETED" },
          artifacts: [{ artifactId: "response", parts: [{ text: "done", mediaType: "text/plain" }] }],
        });
        return;
      case "CancelTask":
        result({ id: "tsk_1", contextId: "ctx_1", status: { state: "TASK_STATE_CANCELED" } });
        return;
      case "murmur.StopSession":
        result({ session_id: options.sessionId, canceled: [], residue: [] });
        return;
      case "SendStreamingMessage":
        if (echo) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end(`stream failed for authorization ${authorization}`);
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(sse(task("tsk_1", "TASK_STATE_WORKING"), 1));
        res.end(sse(statusUpdate("tsk_1", "TASK_STATE_COMPLETED"), 2));
        return;
      case "murmur.WatchSession":
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (echo) {
          res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: `saw ${authorization}` } })}\n\n`);
          return;
        }
        res.write(sse(sessionFrame({ frame: "connection-ack", role: "observer", conversationMode: "stateless" })));
        res.end(sse(sessionFrame({ frame: "capsule-closed" })));
        return;
      default:
        error(-32601, `method not found: ${String(method)}`);
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        hostPort: `127.0.0.1:${port}`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
