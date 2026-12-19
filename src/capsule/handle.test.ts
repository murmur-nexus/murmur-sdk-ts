import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { inspect } from "node:util";
import type { ChildProcess } from "node:child_process";
import { CapsuleHandle } from "./handle.js";
import type { LaunchResult } from "./launcher.js";
import type { CapsuleStderr } from "./stderr.js";
import { connect } from "./connector.js";
import { A2AMethodNotServedError, A2ATaskNotCancelableError } from "../a2a/errors.js";
import { startFakeDoor } from "./fakeDoor.testsupport.js";
import { createTaskDoor } from "../a2a/taskDoor.testsupport.js";

test("CapsuleHandle.forRemote builds a handle with the expected identity fields", async () => {
  const handle = CapsuleHandle.forRemote("http://localhost:1234", "test-capsule", "1.0.0", "session-abc");

  assert.equal(handle.url, "http://localhost:1234");
  assert.equal(handle.name, "test-capsule");
  assert.equal(handle.version, "1.0.0");
  assert.equal(handle.sessionId, "session-abc");
  assert.equal(handle.pid, null);
  assert.equal(handle.stderr, undefined);

  await assert.doesNotReject(() => handle.kill());
});

test("CapsuleHandle has no pathWarning", () => {
  const result: LaunchResult = {
    url: "http://127.0.0.1:1",
    pid: 4242,
    sessionId: "ses_fixture",
    name: "test-capsule",
    version: "1.0.0",
    process: {} as ChildProcess,
    stderr: {} as CapsuleStderr,
    stdoutPath: "/tmp/stdout",
    stderrPath: "/tmp/stderr",
    inferenceDriverArtifact: undefined,
    inferenceModel: undefined,
    inferenceEffort: undefined,
    inferenceThinking: undefined,
    sessionIdIsSynthetic: false,
    capabilities: undefined,
    serves: undefined,
    containment: { reported: true, unconfined: false },
  };
  assert.equal("pathWarning" in new CapsuleHandle(result), false);
  assert.equal("pathWarning" in CapsuleHandle.forRemote("http://127.0.0.1:1", "test-capsule", "1.0.0", "ses_r"), false);
});

test("isAlive() returns false for a remote handle pointed at an unreachable address", async () => {
  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "test-capsule", "1.0.0", "session-abc");
  assert.equal(await handle.isAlive(), false);
});

test("isAlive() returns true for a remote handle whose agent-card endpoint answers 200", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/.well-known/agent-card.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "session-abc");
    assert.equal(await handle.isAlive(), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("isAlive() returns false when the probed session_id does not match the handle's own", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/.well-known/agent-card.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ session_id: "ses_other" }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "ses_expected");
    assert.equal(await handle.isAlive(), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("isAlive() returns true when the probed session_id matches the handle's own", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/.well-known/agent-card.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ session_id: "ses_expected" }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "ses_expected");
    assert.equal(await handle.isAlive(), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("isAlive() accepts an explicit expected session id that overrides the handle's own", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/.well-known/agent-card.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ session_id: "ses_other" }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "ses_expected");
    assert.equal(await handle.isAlive("ses_other"), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("stopSession() on a remote handle delegates to the standalone stopSession against handle.url", async () => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body) as { id: number; method: string };
      assert.equal(request.method, "murmur.StopSession");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { session_id: "ses-abc", canceled: ["task-1"], residue: [] },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "session-abc");
    const result = await handle.stopSession();
    assert.deepEqual(result, { sessionId: "ses-abc", canceled: ["task-1"], residue: [] });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("stopSession() routes through the handle's configured fetch", async () => {
  let calls = 0;
  const stubFetch = (async () => {
    calls++;
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { session_id: "session-abc", canceled: [], residue: [] } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "test-capsule", "1.0.0", "session-abc", stubFetch);
  await handle.stopSession();

  assert.equal(calls, 1);
});

test("stopSession() called twice against the same capsule succeeds both times", async () => {
  let callCount = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      callCount++;
      const request = JSON.parse(body) as { id: number };
      const canceled = callCount === 1 ? ["tsk_1"] : [];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { session_id: "session-abc", canceled, residue: [] },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "session-abc");
    const first = await handle.stopSession();
    const second = await handle.stopSession();
    assert.deepEqual(first.canceled, ["tsk_1"]);
    assert.deepEqual(second.canceled, []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("stopSession() does not end the capsule — a second RPC still succeeds after it", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/.well-known/agent-card.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ session_id: "session-abc" }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body) as { id: number };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { session_id: "session-abc", canceled: [], residue: [] },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "session-abc");
    await handle.stopSession();
    assert.equal(await handle.isAlive(), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("stopSession() rejects with A2AMethodNotServedError when serves.methods excludes murmur.StopSession, without calling fetch", async () => {
  let calls = 0;
  const stubFetch = (async () => {
    calls++;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const handle = CapsuleHandle.forRemote(
    "http://127.0.0.1:1",
    "test-capsule",
    "1.0.0",
    "session-abc",
    stubFetch,
    undefined,
    undefined,
    { methods: ["GetTask"], planes: [] },
  );

  await assert.rejects(
    () => handle.stopSession(),
    (err: unknown) => err instanceof A2AMethodNotServedError && err.method === "murmur.StopSession",
  );
  assert.equal(calls, 0);
});

test("stopSession() proceeds when serves is undefined", async () => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body) as { id: number };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { session_id: "session-abc", canceled: [], residue: [] },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "session-abc");
    await assert.doesNotReject(() => handle.stopSession());
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("cancelTask() on a remote handle delegates to the standalone cancelTask against handle.url", async () => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body) as { id: number; method: string; params: { id: string } };
      assert.equal(request.method, "CancelTask");
      assert.equal(request.params.id, "task-1");
      assert.equal(req.headers["a2a-version"], "1.0");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { id: "task-1", status: { state: "TASK_STATE_CANCELED" } },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "session-abc");
    const result = await handle.cancelTask("task-1");
    assert.deepEqual(result, { status: { state: "canceled" }, residue: [], residueSupported: false });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("cancelTask() computes residueSupported from the handle's version, not the raw client result", async () => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body) as { id: number; method: string; params: { id: string } };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { id: "task-1", status: { state: "TASK_STATE_CANCELED" } },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "session-abc");
    const result = await handle.cancelTask("task-1");
    // This will only ever assert true once CAPABILITY_MIN_VERSION.residue stops being the
    // UNRELEASED sentinel — no finite version string satisfies an Infinity floor today.
    assert.equal(result.residueSupported, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("cancelTask() routes through the handle's configured fetch", async () => {
  let calls = 0;
  const stubFetch = (async () => {
    calls++;
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { id: "task-1", status: { state: "TASK_STATE_CANCELED" } } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "test-capsule", "1.0.0", "session-abc", stubFetch);
  await handle.cancelTask("task-1");

  assert.equal(calls, 1);
});

test("sendTask() routes through the handle's configured fetch", async () => {
  let calls = 0;
  const stubFetch = (async () => {
    calls++;
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { task: { id: "task-1", contextId: "ctx_1", status: { state: "TASK_STATE_SUBMITTED" } } },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "test-capsule", "1.0.0", "session-abc", stubFetch);
  await handle.sendTask("hello");

  assert.equal(calls, 1);
});

test("getTask() routes through the handle's configured fetch", async () => {
  let calls = 0;
  const stubFetch = (async () => {
    calls++;
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { id: "task-1", status: { state: "TASK_STATE_WORKING" } } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "test-capsule", "1.0.0", "session-abc", stubFetch);
  await handle.getTask("task-1");

  assert.equal(calls, 1);
});

test("respond() routes through the handle's configured fetch", async () => {
  let calls = 0;
  const stubFetch = (async () => {
    calls++;
    return new Response(
      JSON.stringify({ result: { task: { id: "task-1", contextId: "ctx_1", status: { state: "TASK_STATE_WORKING" } } } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "test-capsule", "1.0.0", "session-abc", stubFetch);
  await handle.respond("task-1", "hello");

  assert.equal(calls, 1);
});

test("respond() on a remote handle sends the task id it was given", async () => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body) as { id: number; method: string; params: { message: { taskId?: string } } };
      assert.equal(request.method, "SendMessage");
      assert.equal(request.params.message.taskId, "tsk_wait");
      assert.equal(req.headers["a2a-version"], "1.0");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { task: { id: "tsk_wait", contextId: "ctx_1", status: { state: "TASK_STATE_WORKING" } } },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "session-abc");
    await assert.doesNotReject(() => handle.respond("tsk_wait", "staging"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("cancelTask() on a remote handle rejects with A2ATaskNotCancelableError when the capsule answers -32002", async () => {
  const notCancelable = {
    jsonrpc: "2.0",
    id: 1,
    error: {
      code: -32002,
      message: "Task cannot be canceled: it is already TASK_STATE_COMPLETED",
      data: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "TASK_NOT_CANCELABLE",
          domain: "a2a-protocol.org",
          metadata: { taskId: "tsk_1", state: "TASK_STATE_COMPLETED" },
        },
      ],
    },
  };
  // The POST is the CancelTask call; the agent-card GET is withExitContext's isAlive probe.
  const stubFetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      return new Response(JSON.stringify(notCancelable), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;

  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "test-capsule", "1.0.0", "session-abc", stubFetch);
  await assert.rejects(() => handle.cancelTask("tsk_1"), (err: unknown) => {
    assert.ok(err instanceof A2ATaskNotCancelableError);
    assert.deepEqual(err.status, { state: "completed" });
    return true;
  });
});

test("streamTask() routes through the handle's configured fetch", async () => {
  let calls = 0;
  const stubFetch = (async () => {
    calls++;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const result = { statusUpdate: { taskId: "task-1", contextId: "ctx_1", status: { state: "TASK_STATE_COMPLETED" } } };
        controller.enqueue(encoder.encode(`id: 1\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "test-capsule", "1.0.0", "session-abc", stubFetch);
  for await (const _ of handle.streamTask("hello")) {
    void _;
  }

  assert.equal(calls, 1);
});

test("kill() on a remote handle never writes to process.stderr", async () => {
  const handle = CapsuleHandle.forRemote("http://localhost:1234", "test-capsule", "1.0.0", "session-abc");
  const originalWrite = process.stderr.write;
  let called = false;
  process.stderr.write = ((...args: Parameters<typeof process.stderr.write>) => {
    called = true;
    return originalWrite.apply(process.stderr, args);
  }) as typeof process.stderr.write;

  try {
    await handle.kill();
  } finally {
    process.stderr.write = originalWrite;
  }

  assert.equal(called, false);
});

function v1Card(sessionId: string, methods: string[]) {
  return {
    name: "test-capsule",
    version: "1.0.0",
    capabilities: {
      streaming: true,
      extensions: [
        { uri: "https://murmur.dev/ext/a2a/v1#murmur-door-v1", params: { methods } },
        {
          uri: "https://murmur.dev/ext/a2a/v1#murmur-capsule-v1",
          params: { sessionId, tools: [], shell: true, network: true, planes: [] },
        },
      ],
    },
  };
}

async function isAliveAgainstV1Card(cardSession: string): Promise<boolean> {
  const server = createServer((req, res) => {
    if (req.url === "/.well-known/agent-card.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(v1Card(cardSession, ["tasks/get"])));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

  try {
    const handle = CapsuleHandle.forRemote(`http://127.0.0.1:${address.port}`, "test-capsule", "1.0.0", "ses_expected");
    return await handle.isAlive();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("isAlive() returns true when a v1.0 card's capsule extension names this handle's session", async () => {
  assert.equal(await isAliveAgainstV1Card("ses_expected"), true);
});

test("isAlive() returns false when a v1.0 card's capsule extension names another session", async () => {
  assert.equal(await isAliveAgainstV1Card("ses_other"), false);
});

test("stopSession() rejects with A2AMethodNotServedError when the v1.0 door extension's methods exclude murmur.StopSession", async () => {
  let calls = 0;
  const fakeFetch = (async () => {
    calls++;
    return { ok: true, json: async () => v1Card("ses_abc", ["GetTask"]) } as unknown as Response;
  }) as typeof fetch;

  const handle = await connect("http://localhost:1234", { fetch: fakeFetch });
  assert.equal(calls, 1);
  await assert.rejects(
    () => handle.stopSession(),
    (err: unknown) => err instanceof A2AMethodNotServedError && err.method === "murmur.StopSession",
  );
  assert.equal(calls, 1);
});

test("stopSession() proceeds when the door extension lists murmur.StopSession", async () => {
  const methods: string[] = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/.well-known/agent-card.json")) {
      return { ok: true, json: async () => v1Card("ses_abc", ["GetTask", "murmur.StopSession"]) } as unknown as Response;
    }
    methods.push(JSON.parse(String(init?.body)).method);
    return {
      ok: true,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: { session_id: "ses_abc", canceled: ["tsk_1"], residue: [] } }),
    } as unknown as Response;
  }) as typeof fetch;

  const handle = await connect("http://localhost:1234", { fetch: fakeFetch });
  const result = await handle.stopSession();
  assert.deepEqual(methods, ["murmur.StopSession"]);
  assert.deepEqual(result, { sessionId: "ses_abc", canceled: ["tsk_1"], residue: [] });
});

test("stopSession() refuses locally when the card lists only the retired session/stop", async () => {
  let calls = 0;
  const fakeFetch = (async () => {
    calls++;
    return { ok: true, json: async () => v1Card("ses_abc", ["GetTask", "session/stop"]) } as unknown as Response;
  }) as typeof fetch;

  const handle = await connect("http://localhost:1234", { fetch: fakeFetch });
  await assert.rejects(
    () => handle.stopSession(),
    (err: unknown) => err instanceof A2AMethodNotServedError && err.method === "murmur.StopSession",
  );
  assert.equal(calls, 1);
});

const TOKEN = "tok_9f3aSECRETc41e";
const WRONG = "tok_WRONGd00d7e57";
const SESSION = "ses_door";

test("isAlive() reads the extended card when the handle holds a token", async () => {
  const door = await startFakeDoor({ token: TOKEN, sessionId: SESSION });
  try {
    const handle = CapsuleHandle.forRemote(door.url, "n", "v", SESSION, undefined, false, undefined, undefined, TOKEN);
    assert.equal(await handle.isAlive(), true);
    assert.equal(await handle.isAlive("ses_other"), false);
    assert.equal(door.requests.filter((r) => r.rpcMethod === "GetExtendedAgentCard").length, 2);
  } finally {
    await door.close();
  }
});

test("isAlive() with a refused token is false, never true", async () => {
  const door = await startFakeDoor({ token: TOKEN, sessionId: SESSION });
  try {
    const handle = CapsuleHandle.forRemote(door.url, "n", "v", SESSION, undefined, false, undefined, undefined, WRONG);
    assert.equal(await handle.isAlive(), false);
  } finally {
    await door.close();
  }
});

test("isAlive() without a token on an authenticated door is unchanged", async () => {
  const door = await startFakeDoor({ token: TOKEN, sessionId: SESSION });
  try {
    const handle = CapsuleHandle.forRemote(door.url, "n", "v", SESSION);
    assert.equal(await handle.isAlive(), true);
    assert.equal(door.requests.filter((r) => r.httpMethod === "POST").length, 0);
  } finally {
    await door.close();
  }
});

test("a handle's token never shows when the handle is inspected or serialised", () => {
  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "n", "v", SESSION, undefined, false, undefined, undefined, TOKEN);
  assert.equal(inspect(handle, { depth: 10 }).includes(TOKEN), false, "util.inspect of the handle holds the token");
  assert.equal(JSON.stringify(handle).includes(TOKEN), false, "JSON.stringify of the handle holds the token");
  assert.equal(Object.keys(handle).join().includes(TOKEN), false, "Object.keys of the handle holds the token");
});

test("listTasks() routes through the handle's configured fetch and token", async () => {
  const door = createTaskDoor({ tokens: { "tok-a": "a" } });
  door.addTask({ id: "tsk_a", owner: "a" });
  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "c", "1.0.0", "ses", door.fetch, false, undefined, undefined, "tok-a");

  const tasks = await handle.listTasks();

  assert.deepEqual(tasks.map((t) => t.id), ["tsk_a"]);
  assert.equal(door.requests.length, 1);
  assert.equal(door.requests[0].method, "ListTasks");
  assert.equal(door.requests[0].headers.get("authorization"), "Bearer tok-a");
});

test("listTasks() rejects with A2AMethodNotServedError when serves.methods excludes ListTasks, without calling fetch", async () => {
  let calls = 0;
  const stubFetch = (async () => {
    calls++;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "c", "1.0.0", "ses", stubFetch, false, undefined, {
    methods: ["GetTask", "SubscribeToTask"],
    planes: [],
  });

  await assert.rejects(
    () => handle.listTasks(),
    (err: unknown) => err instanceof A2AMethodNotServedError && err.method === "ListTasks",
  );
  assert.equal(calls, 0);
});

test("subscribeToTask() rejects with A2AMethodNotServedError when serves.methods excludes SubscribeToTask, without calling fetch", async () => {
  let calls = 0;
  const stubFetch = (async () => {
    calls++;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "c", "1.0.0", "ses", stubFetch, false, undefined, {
    methods: ["GetTask", "ListTasks"],
    planes: [],
  });

  await assert.rejects(
    async () => {
      for await (const _ of handle.subscribeToTask("tsk_1")) void _;
    },
    (err: unknown) => err instanceof A2AMethodNotServedError && err.method === "SubscribeToTask",
  );
  assert.equal(calls, 0);
});

test("subscribeToTask() proceeds when serves is undefined and yields the task's events", async () => {
  const door = createTaskDoor();
  const { id } = door.addTask();
  const line = (result: unknown, eventId?: number) =>
    `${eventId === undefined ? "" : `id: ${eventId}\n`}data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`;
  door.streams.set(id, [
    line({ task: { id, contextId: "ctx_1", status: { state: "TASK_STATE_WORKING" } } }),
    line({ statusUpdate: { taskId: id, contextId: "ctx_1", status: { state: "TASK_STATE_COMPLETED" } } }, 2),
  ]);
  const handle = CapsuleHandle.forRemote("http://127.0.0.1:1", "c", "1.0.0", "ses", door.fetch);

  const states: string[] = [];
  for await (const event of handle.subscribeToTask(id)) {
    if (event.type === "TaskStatusUpdateEvent") states.push(event.status.state);
  }

  assert.deepEqual(states, ["working", "completed"]);
  assert.equal(door.requests[0].method, "SubscribeToTask");
});
