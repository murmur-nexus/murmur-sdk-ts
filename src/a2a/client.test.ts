import { test } from "node:test";
import assert from "node:assert/strict";
import { cancelTask, getTask, mapTaskStatus, respond, sendTask, stopSession } from "./client.js";
import {
  A2AAbortError,
  A2AContentTypeNotSupportedError,
  A2AProtocolError,
  A2ARefusedError,
  A2ATaskNotCancelableError,
  A2ATaskNotFoundError,
  A2ATransportError,
  A2AVersionNotSupportedError,
} from "./errors.js";

interface Sent {
  method: string;
  params: Record<string, unknown>;
  headers: Headers;
}
function scriptedFetch(sent: Sent[], answer: unknown): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    sent.push({ method: body.method, params: body.params, headers: new Headers(init?.headers) });
    return { ok: true, json: async () => answer } as unknown as Response;
  }) as typeof fetch;
}

const errorInfo = (metadata: Record<string, string>) => [
  { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "X", domain: "a2a-protocol.org", metadata },
];

const BASE = "http://localhost:9999";

test("mapTaskStatus degrades an unrecognized state to {state: 'unknown', raw} instead of throwing", () => {
  const result = mapTaskStatus({ id: "task-1", status: { state: "TASK_STATE_PAUSED" } });
  assert.deepEqual(result, { state: "unknown", raw: "TASK_STATE_PAUSED" });
});

test("sendTask rejects with A2AAbortError when the request times out", async () => {
  const neverResolvingFetch = (async (_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })) as typeof fetch;

  // AbortSignal.timeout's internal timer is unref'd, so an otherwise-idle
  // event loop can exit before it fires; keep the loop alive until it does.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(
      () => sendTask("http://localhost:9999", "hi", { timeoutMs: 20, fetch: neverResolvingFetch }),
      (err: unknown) => err instanceof A2AAbortError,
    );
  } finally {
    clearInterval(keepAlive);
  }
});

test("a non-ok HTTP response is classified as A2ATransportError", async () => {
  const fakeFetch = (async () =>
    ({ ok: false, status: 500, statusText: "Internal Error", text: async () => "boom" }) as unknown as Response) as typeof fetch;

  await assert.rejects(
    () => sendTask("http://localhost:9999", "hi", { fetch: fakeFetch }),
    (err: unknown) => err instanceof A2ATransportError,
  );
});

test("a response body that isn't valid JSON is classified as A2AProtocolError", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => {
        throw new SyntaxError("Unexpected token");
      },
    }) as unknown as Response) as typeof fetch;

  await assert.rejects(
    () => sendTask("http://localhost:9999", "hi", { fetch: fakeFetch }),
    (err: unknown) => err instanceof A2AProtocolError,
  );
});

test("cancelTask resolves with status canceled and a fully-parsed residue array", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => ({
        result: {
          id: "task-1",
          contextId: "ctx_1",
          status: { state: "TASK_STATE_CANCELED" },
          artifacts: [
            {
              artifactId: "residue",
              name: "residue",
              parts: [
                {
                  data: {
                    kind: "detached_shell",
                    work_id: "wrk_1",
                    binary: "sleep",
                    command: "sleep 100",
                    started_at_ms: 12345,
                  },
                  mediaType: "application/json",
                },
                {
                  data: {
                    kind: "delegation",
                    delegation_id: "dlg_1",
                    capsule: "child-capsule",
                    version: "1.0.0",
                    child_session_id: "sess-child",
                    child_workdir: "/tmp/child",
                  },
                  mediaType: "application/json",
                },
              ],
            },
          ],
        },
      }),
    }) as unknown as Response) as typeof fetch;

  const result = await cancelTask("http://localhost:9999", "task-1", { fetch: fakeFetch });
  assert.deepEqual(result.status, { state: "canceled" });
  assert.equal(result.residue.length, 2);
  assert.deepEqual(result.residue[0], {
    kind: "detached_shell",
    workId: "wrk_1",
    binary: "sleep",
    command: "sleep 100",
    startedAtMs: 12345,
  });
  assert.deepEqual(result.residue[1], {
    kind: "delegation",
    delegationId: "dlg_1",
    capsule: "child-capsule",
    version: "1.0.0",
    childSessionId: "sess-child",
    childWorkdir: "/tmp/child",
  });
  assert.equal(result.residueSupported, false);
});

test("cancelTask resolves with an empty residue array when no artifacts key is present", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => ({ result: { id: "task-1", status: { state: "TASK_STATE_CANCELED" } } }),
    }) as unknown as Response) as typeof fetch;

  const result = await cancelTask("http://localhost:9999", "task-1", { fetch: fakeFetch });
  assert.deepEqual(result, { status: { state: "canceled" }, residue: [], residueSupported: false });
});

test("cancelTask always reports residueSupported: false, since the protocol-only client has no mur version to check", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => ({ result: { id: "task-1", status: { state: "TASK_STATE_CANCELED" } } }),
    }) as unknown as Response) as typeof fetch;

  const result = await cancelTask("http://localhost:9999", "task-1", { fetch: fakeFetch });
  assert.equal(result.residueSupported, false);
});

test("cancelTask drops a residue part that is text, not an object, or of an unrecognized kind", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => ({
        result: {
          id: "task-1",
          status: { state: "TASK_STATE_CANCELED" },
          artifacts: [
            {
              artifactId: "residue",
              name: "residue",
              parts: [
                {
                  text: JSON.stringify({ kind: "detached_shell", work_id: "w", binary: "b", command: "c", started_at_ms: 1 }),
                },
                { data: "nope" },
                { data: null },
                { data: { kind: "mystery" } },
              ],
            },
          ],
        },
      }),
    }) as unknown as Response) as typeof fetch;

  const result = await cancelTask("http://localhost:9999", "task-1", { fetch: fakeFetch });
  assert.deepEqual(result.residue, []);
});

test("cancelTask on an already-terminal task rejects with A2ATaskNotCancelableError carrying the status", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => ({ result: { id: "task-1", status: { state: "TASK_STATE_COMPLETED" } } }),
    }) as unknown as Response) as typeof fetch;

  await assert.rejects(() => cancelTask("http://localhost:9999", "task-1", { fetch: fakeFetch }), (err: unknown) => {
    assert.ok(err instanceof A2ATaskNotCancelableError);
    assert.ok(err instanceof A2ARefusedError);
    assert.equal(err.code, -32002);
    assert.equal(err.kind, "refused");
    assert.deepEqual(err.status, { state: "completed" });
    return true;
  });
});

test("cancelTask on an unknown task id rejects with A2ATaskNotFoundError", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => ({ error: { code: -32001, message: "Task not found", data: errorInfo({ taskId: "unknown-task" }) } }),
    }) as unknown as Response) as typeof fetch;

  await assert.rejects(() => cancelTask("http://localhost:9999", "unknown-task", { fetch: fakeFetch }), (err: unknown) => {
    assert.ok(err instanceof A2ATaskNotFoundError);
    assert.ok(err instanceof A2ARefusedError);
    assert.equal(err.code, -32001);
    assert.equal(err.taskId, "unknown-task");
    return true;
  });
});

test("a JSON-RPC error field is classified as A2ARefusedError carrying the code", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => ({ error: { code: 42, message: "busy" } }),
    }) as unknown as Response) as typeof fetch;

  await assert.rejects(() => sendTask("http://localhost:9999", "hi", { fetch: fakeFetch }), (err: unknown) => {
    assert.ok(err instanceof A2ARefusedError);
    assert.equal(Object.getPrototypeOf(err), A2ARefusedError.prototype);
    assert.equal(err.kind, "refused");
    assert.equal(err.code, 42);
    return true;
  });
});

test("fetch is not used when a custom implementation is supplied", async () => {
  let called = false;
  const fakeFetch = (async () => {
    called = true;
    return { ok: true, json: async () => ({ result: { task: { id: "task-1", contextId: "ctx_1", status: { state: "TASK_STATE_SUBMITTED" } } } }),
    } as unknown as Response;
  }) as typeof fetch;

  await sendTask("http://localhost:9999", "hi", { fetch: fakeFetch });
  assert.equal(called, true);
});

// The capsule mints a fresh ctx_… for every message that arrives without a contextId,
// so a client that wants one conversation across several messages has to send the same
// id with each — these two cases pin the wire shape that carries it.
function capturingFetch(sent: Record<string, unknown>[]): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return {
      ok: true,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        result: { task: { id: "tsk_1", contextId: "ctx_1", status: { state: "TASK_STATE_SUBMITTED" } } },
      }),
    } as unknown as Response;
  }) as typeof fetch;
}

test("sendTask puts contextId on the message so several sends form one conversation", async () => {
  const sent: Record<string, unknown>[] = [];
  const fetchImpl = capturingFetch(sent);

  await sendTask("http://localhost:9999", "first", { fetch: fetchImpl, contextId: "ctx_abc123" });
  await sendTask("http://localhost:9999", "second", { fetch: fetchImpl, contextId: "ctx_abc123" });

  const messages = sent.map((body) => (body.params as { message: Record<string, unknown> }).message);
  assert.deepEqual(
    messages.map((m) => m.contextId),
    ["ctx_abc123", "ctx_abc123"],
  );
  // messageId stays unique per message; only the conversation is shared.
  assert.notEqual(messages[0].messageId, messages[1].messageId);
});

test("sendTask omits contextId entirely when none is given, leaving the capsule to mint one", async () => {
  const sent: Record<string, unknown>[] = [];
  await sendTask("http://localhost:9999", "hi", { fetch: capturingFetch(sent) });

  const message = (sent[0].params as { message: Record<string, unknown> }).message;
  assert.equal("contextId" in message, false);
});

test("stopSession() parses session_id, canceled, and residue directly from the RPC result", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => ({
        result: {
          session_id: "ses_1",
          canceled: ["tsk_1"],
          residue: [{ kind: "detached_shell", work_id: "wrk_1", binary: "bash", command: "sleep 30", started_at_ms: 123 }],
        },
      }),
    }) as unknown as Response) as typeof fetch;

  const result = await stopSession("http://localhost:9999", { fetch: fakeFetch });
  assert.deepEqual(result, {
    sessionId: "ses_1",
    canceled: ["tsk_1"],
    residue: [{ kind: "detached_shell", workId: "wrk_1", binary: "bash", command: "sleep 30", startedAtMs: 123 }],
  });
});

test("stopSession() is idempotent — a second call returns an empty canceled array, not an error", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => ({ result: { session_id: "ses_1", canceled: [], residue: [] } }),
    }) as unknown as Response) as typeof fetch;

  const first = await stopSession("http://localhost:9999", { fetch: fakeFetch });
  const second = await stopSession("http://localhost:9999", { fetch: fakeFetch });
  assert.deepEqual(first.canceled, []);
  assert.deepEqual(first.residue, []);
  assert.deepEqual(second.canceled, []);
  assert.deepEqual(second.residue, []);
});

test("stopSession()'s residue is parsed from a direct array, not CancelTask's artifact-parts shape", async () => {
  const wrappedFetch = (async () =>
    ({
      ok: true,
      json: async () => ({
        result: {
          session_id: "ses_1",
          canceled: [],
          artifacts: [
            {
              artifactId: "residue",
              name: "residue",
              parts: [
                {
                  data: {
                    kind: "detached_shell",
                    work_id: "wrk_1",
                    binary: "bash",
                    command: "sleep 30",
                    started_at_ms: 123,
                  },
                  mediaType: "application/json",
                },
              ],
            },
          ],
        },
      }),
    }) as unknown as Response) as typeof fetch;

  const wrappedResult = await stopSession("http://localhost:9999", { fetch: wrappedFetch });
  assert.deepEqual(wrappedResult.residue, []);

  const directFetch = (async () =>
    ({
      ok: true,
      json: async () => ({
        result: {
          session_id: "ses_1",
          canceled: [],
          residue: [{ kind: "detached_shell", work_id: "wrk_1", binary: "bash", command: "sleep 30", started_at_ms: 123 }],
        },
      }),
    }) as unknown as Response) as typeof fetch;

  const directResult = await stopSession("http://localhost:9999", { fetch: directFetch });
  assert.deepEqual(directResult.residue, [
    { kind: "detached_shell", workId: "wrk_1", binary: "bash", command: "sleep 30", startedAtMs: 123 },
  ]);
});

test("stopSession() defaults all three fields when the wire response omits them", async () => {
  const fakeFetch = (async () =>
    ({
      ok: true,
      json: async () => ({ result: {} }),
    }) as unknown as Response) as typeof fetch;

  const result = await stopSession("http://localhost:9999", { fetch: fakeFetch });
  assert.deepEqual(result, { sessionId: "", canceled: [], residue: [] });
});

const submitted = { result: { task: { id: "tsk_1", contextId: "ctx_1", status: { state: "TASK_STATE_SUBMITTED" } } } };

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

/** The message a captured `SendMessage` carried. */
function sentMessage(sent: Sent): Record<string, unknown> {
  return sent.params.message as Record<string, unknown>;
}

test("every request carries A2A-Version: 1.0", async () => {
  const sent: Sent[] = [];
  await sendTask(BASE, "hi", { fetch: scriptedFetch(sent, submitted) });
  await getTask(BASE, "tsk_1", { fetch: scriptedFetch(sent, { result: { id: "tsk_1", status: { state: "TASK_STATE_WORKING" } } }) });
  await respond(BASE, "tsk_1", "yes", {
    fetch: scriptedFetch(sent, { result: { task: { id: "tsk_1", contextId: "ctx_1", status: { state: "TASK_STATE_WORKING" } } } }),
  });
  await cancelTask(BASE, "tsk_1", { fetch: scriptedFetch(sent, { result: { id: "tsk_1", status: { state: "TASK_STATE_CANCELED" } } }) });
  await stopSession(BASE, { fetch: scriptedFetch(sent, { result: { session_id: "ses_1", canceled: [], residue: [] } }) });

  assert.equal(sent.length, 5);
  for (const request of sent) {
    assert.equal(request.headers.get("a2a-version"), "1.0", `${request.method} carries A2A-Version: 1.0`);
  }
});

test("stopSession sends murmur.StopSession", async () => {
  const sent: Sent[] = [];
  await stopSession(BASE, { fetch: scriptedFetch(sent, { result: { session_id: "ses_1", canceled: [], residue: [] } }) });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "murmur.StopSession");
  assert.deepEqual(sent[0].params, {});
  assert.equal(sent[0].headers.get("a2a-version"), "1.0");
});

test("sendTask sends SendMessage with a v1.0 user message and no taskId", async () => {
  const sent: Sent[] = [];
  await sendTask(BASE, "hi", { fetch: scriptedFetch(sent, submitted) });

  assert.equal(sent[0].method, "SendMessage");
  const message = sentMessage(sent[0]);
  assert.equal(message.role, "ROLE_USER");
  assert.deepEqual(message.parts, [{ text: "hi", mediaType: "text/plain" }]);
  assert.equal(typeof message.messageId, "string");
  assert.notEqual(message.messageId, "");
  assert.equal("taskId" in message, false);
});

test("sendTask sends configuration.returnImmediately: true", async () => {
  const sent: Sent[] = [];
  await sendTask(BASE, "hi", { fetch: scriptedFetch(sent, submitted) });

  assert.equal(sent[0].method, "SendMessage");
  assert.deepEqual(sent[0].params.configuration, { returnImmediately: true });
  assert.equal(sentMessage(sent[0]).role, "ROLE_USER");
});

test("sendTask returns the id from SendMessageResponse.task", async () => {
  const answer = { result: { task: { id: "tsk_7", contextId: "ctx_1", status: { state: "TASK_STATE_SUBMITTED" } } } };
  assert.equal(await sendTask(BASE, "hi", { fetch: scriptedFetch([], answer) }), "tsk_7");
});

test("sendTask rejects a bare 0.3 task result with A2AProtocolError", async () => {
  const answer = { result: { id: "tsk_7", status: { state: "submitted" } } };
  await assert.rejects(() => sendTask(BASE, "hi", { fetch: scriptedFetch([], answer) }), A2AProtocolError);
});

test("sendTask rejects a SendMessageResponse carrying a message with A2AProtocolError", async () => {
  const answer = { result: { message: { messageId: "m", role: "ROLE_AGENT", parts: [{ text: "hi" }] } } };
  await assert.rejects(() => sendTask(BASE, "hi", { fetch: scriptedFetch([], answer) }), (err: unknown) => {
    assert.ok(err instanceof A2AProtocolError);
    assert.ok(err.message.includes("answered with a message"));
    return true;
  });
});

test("getTask sends GetTask with the task id", async () => {
  const sent: Sent[] = [];
  await getTask(BASE, "tsk_1", { fetch: scriptedFetch(sent, { result: { id: "tsk_1", status: { state: "TASK_STATE_WORKING" } } }) });
  assert.equal(sent[0].method, "GetTask");
  assert.deepEqual(sent[0].params, { id: "tsk_1" });
});

test("getTask maps each TASK_STATE_* to the SDK's state name", async () => {
  const pairs: Array<[string, string]> = [
    ["TASK_STATE_SUBMITTED", "submitted"],
    ["TASK_STATE_WORKING", "working"],
    ["TASK_STATE_INPUT_REQUIRED", "input-required"],
    ["TASK_STATE_COMPLETED", "completed"],
    ["TASK_STATE_FAILED", "failed"],
    ["TASK_STATE_REJECTED", "rejected"],
    ["TASK_STATE_CANCELED", "canceled"],
  ];
  for (const [wire, state] of pairs) {
    const status = await getTask(BASE, "t", { fetch: scriptedFetch([], { result: { id: "t", status: { state: wire } } }) });
    assert.equal(status.state, state, wire);
  }
});

test("getTask maps a kebab-case, auth-required or unspecified state to unknown with raw", async () => {
  for (const wire of ["completed", "TASK_STATE_AUTH_REQUIRED", "TASK_STATE_UNSPECIFIED"]) {
    const status = await getTask(BASE, "t", { fetch: scriptedFetch([], { result: { id: "t", status: { state: wire } } }) });
    assert.deepEqual(status, { state: "unknown", raw: wire });
  }
  const missing = await getTask(BASE, "t", { fetch: scriptedFetch([], { result: { id: "t" } }) });
  assert.deepEqual(missing, { state: "unknown", raw: "undefined" });
});

test("getTask reads the input-required prompt from the artifact whose artifactId is prompt", async () => {
  const answer = {
    result: {
      id: "t",
      status: { state: "TASK_STATE_INPUT_REQUIRED" },
      artifacts: [
        { artifactId: "other", name: "prompt", parts: [{ text: "wrong" }] },
        { artifactId: "prompt", name: "prompt", parts: [{ text: "Which " }, { text: "file?" }] },
      ],
    },
  };
  const status = await getTask(BASE, "t", { fetch: scriptedFetch([], answer) });
  assert.deepEqual(status, { state: "input-required", prompt: "Which file?" });
});

test("getTask reads a completed task's response artifact, and omits response when there is none", async () => {
  const task = {
    id: "tsk_1",
    contextId: "ctx_001",
    status: {
      state: "TASK_STATE_COMPLETED",
      message: {
        messageId: "msg_tsk_1_status",
        contextId: "ctx_001",
        taskId: "tsk_1",
        role: "ROLE_AGENT",
        parts: [{ text: "done", mediaType: "text/plain" }],
      },
    },
    artifacts: [
      { artifactId: "response", name: "response", parts: [{ text: "the answer is 4", mediaType: "text/plain" }] },
    ],
  };
  const withResponse = await getTask(BASE, "tsk_1", { fetch: scriptedFetch([], { result: task }) });
  assert.deepEqual(withResponse, { state: "completed", response: "the answer is 4" });

  const { artifacts: _artifacts, ...bare } = task;
  void _artifacts;
  const withoutResponse = await getTask(BASE, "tsk_1", { fetch: scriptedFetch([], { result: bare }) });
  assert.deepEqual(withoutResponse, { state: "completed" });
});

test("getTask reads a failed or rejected task's reason from its status message", async () => {
  const failed = await getTask(BASE, "t", {
    fetch: scriptedFetch([], {
      result: { id: "t", status: { state: "TASK_STATE_FAILED", message: { parts: [{ text: "spend ceiling reached" }] } } },
    }),
  });
  assert.deepEqual(failed, { state: "failed", reason: "spend ceiling reached" });

  const rejected = await getTask(BASE, "t", {
    fetch: scriptedFetch([], { result: { id: "t", status: { state: "TASK_STATE_REJECTED" } } }),
  });
  assert.deepEqual(rejected, { state: "rejected", reason: "" });
});

test("respond sends SendMessage naming the waiting task", async () => {
  const sent: Sent[] = [];
  const answer = { result: { task: { id: "tsk_wait", contextId: "ctx_1", status: { state: "TASK_STATE_WORKING" } } } };
  await respond(BASE, "tsk_wait", "staging", { fetch: scriptedFetch(sent, answer) });

  assert.equal(sent[0].method, "SendMessage");
  const message = sentMessage(sent[0]);
  assert.equal(message.taskId, "tsk_wait");
  assert.equal(message.role, "ROLE_USER");
  assert.equal("contextId" in message, false);
});

test("respond sends configuration.returnImmediately: true", async () => {
  const sent: Sent[] = [];
  await respond(BASE, "tsk_wait", "staging", { fetch: scriptedFetch(sent, submitted) });

  assert.equal(sent[0].method, "SendMessage");
  assert.deepEqual(sent[0].params.configuration, { returnImmediately: true });
  assert.equal(sentMessage(sent[0]).taskId, "tsk_wait");
});

test("respond with an empty taskId throws TypeError and sends nothing", async () => {
  const sent: Sent[] = [];
  await assert.rejects(() => respond(BASE, "", "staging", { fetch: scriptedFetch(sent, submitted) }), TypeError);
  assert.equal(sent.length, 0);
});

test("cancelTask sends CancelTask with the task id", async () => {
  const sent: Sent[] = [];
  await cancelTask(BASE, "tsk_1", {
    fetch: scriptedFetch(sent, { result: { id: "tsk_1", status: { state: "TASK_STATE_CANCELED" } } }),
  });
  assert.equal(sent[0].method, "CancelTask");
  assert.deepEqual(sent[0].params, { id: "tsk_1" });
});

test("cancelTask maps -32002 to A2ATaskNotCancelableError with the state the task ended in", async () => {
  await assert.rejects(() => cancelTask(BASE, "tsk_1", { fetch: scriptedFetch([], notCancelable) }), (err: unknown) => {
    assert.ok(err instanceof A2ATaskNotCancelableError);
    assert.ok(err instanceof A2ARefusedError);
    assert.equal(err.code, -32002);
    assert.equal(err.kind, "refused");
    assert.deepEqual(err.status, { state: "completed" });
    return true;
  });
});

test("-32002 with no ErrorInfo is still A2ATaskNotCancelableError, with an unknown status", async () => {
  const answer = { error: { code: -32002, message: "Task cannot be canceled" } };
  await assert.rejects(() => cancelTask(BASE, "tsk_1", { fetch: scriptedFetch([], answer) }), (err: unknown) => {
    assert.ok(err instanceof A2ATaskNotCancelableError);
    assert.deepEqual(err.status, { state: "unknown", raw: "undefined" });
    return true;
  });
});

test("-32001 is A2ATaskNotFoundError carrying the task id from ErrorInfo", async () => {
  const withInfo = { error: { code: -32001, message: "Task not found", data: errorInfo({ taskId: "tsk_gone" }) } };
  await assert.rejects(() => getTask(BASE, "tsk_gone", { fetch: scriptedFetch([], withInfo) }), (err: unknown) => {
    assert.ok(err instanceof A2ATaskNotFoundError);
    assert.equal(err.taskId, "tsk_gone");
    return true;
  });

  const bare = { error: { code: -32001, message: "Task not found" } };
  await assert.rejects(() => getTask(BASE, "tsk_gone", { fetch: scriptedFetch([], bare) }), (err: unknown) => {
    assert.ok(err instanceof A2ATaskNotFoundError);
    assert.equal(err.taskId, undefined);
    return true;
  });
});

test("-32005 is A2AContentTypeNotSupportedError carrying partIndex and mediaType", async () => {
  const declared = {
    error: { code: -32005, message: "Content type not supported", data: errorInfo({ partIndex: "1", mediaType: "application/pdf" }) },
  };
  await assert.rejects(() => sendTask(BASE, "hi", { fetch: scriptedFetch([], declared) }), (err: unknown) => {
    assert.ok(err instanceof A2AContentTypeNotSupportedError);
    assert.equal(err.partIndex, 1);
    assert.equal(err.mediaType, "application/pdf");
    assert.equal(err.code, -32005);
    return true;
  });

  const malformed = { error: { code: -32005, message: "Content type not supported", data: errorInfo({ partIndex: "x" }) } };
  await assert.rejects(() => sendTask(BASE, "hi", { fetch: scriptedFetch([], malformed) }), (err: unknown) => {
    assert.ok(err instanceof A2AContentTypeNotSupportedError);
    assert.equal(err.partIndex, undefined);
    assert.equal(err.mediaType, undefined);
    return true;
  });
});

test("-32009 is A2AVersionNotSupportedError carrying supportedVersions", async () => {
  const withInfo = {
    error: {
      code: -32009,
      message: "Version not supported",
      data: errorInfo({ requestedVersion: "1.0", supportedVersions: "2.0, 2.1" }),
    },
  };
  await assert.rejects(() => sendTask(BASE, "hi", { fetch: scriptedFetch([], withInfo) }), (err: unknown) => {
    assert.ok(err instanceof A2AVersionNotSupportedError);
    assert.deepEqual(err.supportedVersions, ["2.0", "2.1"]);
    assert.equal(err.code, -32009);
    return true;
  });

  const bare = { error: { code: -32009, message: "Version not supported" } };
  await assert.rejects(() => sendTask(BASE, "hi", { fetch: scriptedFetch([], bare) }), (err: unknown) => {
    assert.ok(err instanceof A2AVersionNotSupportedError);
    assert.deepEqual(err.supportedVersions, []);
    return true;
  });
});

test("-32004 and -32601 stay plain A2ARefusedError", async () => {
  const answers = [
    {
      error: {
        code: -32004,
        message: "Unsupported operation",
        data: errorInfo({ taskId: "t", state: "TASK_STATE_COMPLETED" }),
      },
    },
    { error: { code: -32601, message: "Method not found" } },
  ];
  for (const answer of answers) {
    await assert.rejects(() => respond(BASE, "t", "hi", { fetch: scriptedFetch([], answer) }), (err: unknown) => {
      assert.equal(Object.getPrototypeOf(err), A2ARefusedError.prototype);
      assert.equal((err as A2ARefusedError).code, answer.error.code);
      return true;
    });
  }
});
