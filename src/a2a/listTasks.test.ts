import { test } from "node:test";
import assert from "node:assert/strict";
import { getTask, listTasks, listTasksPage } from "./client.js";
import { A2AProtocolError, A2ARefusedError, A2AUnauthorizedError } from "./errors.js";
import { createTaskDoor, type TaskDoor, type TaskDoorRequest } from "./taskDoor.testsupport.js";
import type { TaskSnapshot } from "./types.js";

const BASE = "http://door.test";
const WORKING = "TASK_STATE_WORKING";
const COMPLETED = "TASK_STATE_COMPLETED";

/** Adds `n` tasks, tsk_1 (oldest) to tsk_<n> (newest). */
function addTasks(door: TaskDoor, n: number): void {
  for (let i = 0; i < n; i++) door.addTask();
}

function listRequests(door: TaskDoor): TaskDoorRequest[] {
  return door.requests.filter((r) => r.method === "ListTasks");
}

/** The page token the fake door answers for a page whose last task has `seq`. */
const tokenFor = (seq: number) => Buffer.from(String(seq)).toString("base64");

function assertUnique(snapshots: TaskSnapshot[]): void {
  const ids = snapshots.map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length, "an id appears twice");
}

/** A fetch answering every JSON-RPC request with `body`. */
function scriptedFetch(body: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...(body as object) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
}

test("listTasks walks every page and returns each of 250 tasks once, most recently changed first", async () => {
  const door = createTaskDoor();
  addTasks(door, 250);

  const result = await listTasks(BASE, undefined, { fetch: door.fetch });

  assert.deepEqual(
    result.map((t) => t.id),
    Array.from({ length: 250 }, (_, i) => `tsk_${250 - i}`),
  );
  const requests = listRequests(door);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[0].params, { includeArtifacts: true, pageSize: 100 });
  assert.deepEqual(requests[1].params, { includeArtifacts: true, pageSize: 100, pageToken: tokenFor(151) });
  assert.deepEqual(requests[2].params, { includeArtifacts: true, pageSize: 100, pageToken: tokenFor(51) });
  assert.deepEqual(requests[3].params, {
    includeArtifacts: true,
    pageSize: 100,
    statusTimestampAfter: result[0].timestamp,
  });
  assert.equal(result[0].timestamp, "2026-10-13T09:00:00.250Z");
});

test("a task created between pages is returned once, first", async () => {
  const door = createTaskDoor();
  addTasks(door, 250);
  let created = "";
  door.afterListPage = (n) => {
    if (n === 1) created = door.addTask().id;
  };

  const result = await listTasks(BASE, undefined, { fetch: door.fetch });

  assertUnique(result);
  assert.equal(result.length, 251);
  assert.equal(result[0].id, created);
});

/** Page 1 holds tsk_250..tsk_151; tsk_249 is its second task and tsk_30 would be on page 3. */
function changeTwoAfterFirstPage(door: TaskDoor): void {
  door.afterListPage = (n) => {
    if (n !== 1) return;
    door.changeTask("tsk_30", COMPLETED);
    door.changeTask("tsk_249", COMPLETED);
  };
}

test("a task that changes state between pages is returned once, with its newer state", async () => {
  const door = createTaskDoor();
  addTasks(door, 250);
  changeTwoAfterFirstPage(door);

  const result = await listTasks(BASE, undefined, { fetch: door.fetch });

  assertUnique(result);
  assert.equal(result.length, 250);
  for (const id of ["tsk_30", "tsk_249"]) {
    const index = result.findIndex((t) => t.id === id);
    assert.notEqual(index, -1, id);
    assert.equal(result[index].status.state, "completed", id);
    const firstUnchanged = result.findIndex((t) => t.status.state === "working");
    assert.ok(index < firstUnchanged, `${id} is behind an unchanged task`);
  }
});

test("a plain page walk misses what changed mid-walk (control)", async () => {
  const door = createTaskDoor();
  addTasks(door, 250);
  let created = "";
  door.afterListPage = (n) => {
    if (n !== 1) return;
    created = door.addTask().id;
    door.changeTask("tsk_30", COMPLETED);
    door.changeTask("tsk_249", COMPLETED);
  };

  const seen: string[] = [];
  let pageToken: string | undefined;
  do {
    const page = await listTasksPage(BASE, { pageSize: 100, pageToken }, { fetch: door.fetch });
    seen.push(...page.tasks.map((t) => t.id));
    pageToken = page.nextPageToken;
  } while (pageToken !== "");

  assert.equal(seen.includes(created), false);
  assert.equal(seen.includes("tsk_30"), false);
});

test("a single-page listing makes no catch-up request", async () => {
  const door = createTaskDoor();
  addTasks(door, 30);

  const result = await listTasks(BASE, undefined, { fetch: door.fetch });

  assert.equal(listRequests(door).length, 1);
  assert.equal(result.length, 30);
});

test("a door without status timestamps gets no catch-up and no duplicate", async () => {
  const door = createTaskDoor({ noTimestamps: true });
  addTasks(door, 150);

  const result = await listTasks(BASE, undefined, { fetch: door.fetch });

  assert.equal(listRequests(door).length, 2);
  assertUnique(result);
  assert.equal(result.length, 150);
  assert.ok(result.every((t) => t.timestamp === undefined));
});

test("catch-up stops after three passes against a door that never settles", async () => {
  const door = createTaskDoor();
  addTasks(door, 300);
  let next = 0;
  door.afterListPage = () => {
    for (let i = 0; i < 150; i++) {
      door.changeTask(`tsk_${(next % 300) + 1}`, WORKING);
      next++;
    }
  };

  const result = await listTasks(BASE, undefined, { fetch: door.fetch });

  const catchUps = listRequests(door).filter(
    (r) => r.params.statusTimestampAfter !== undefined && r.params.pageToken === undefined,
  );
  assert.equal(catchUps.length, 3);
  assertUnique(result);
});

test("listTasks maps its query onto ListTasks params", async () => {
  const door = createTaskDoor();

  await listTasks(
    BASE,
    { contextId: "ctx_2", status: "input-required", statusTimestampAfter: "2026-10-13T09:00:00Z" },
    { fetch: door.fetch },
  );
  assert.deepEqual(door.requests[0].params, {
    includeArtifacts: true,
    pageSize: 100,
    contextId: "ctx_2",
    status: "TASK_STATE_INPUT_REQUIRED",
    statusTimestampAfter: "2026-10-13T09:00:00Z",
  });

  await listTasks(BASE, { contextId: "" }, { fetch: door.fetch });
  assert.equal("contextId" in door.requests[1].params, false);
});

test("an unknown status throws TypeError and sends nothing", async () => {
  const door = createTaskDoor();

  await assert.rejects(() => listTasks(BASE, { status: "paused" as never }, { fetch: door.fetch }), TypeError);
  assert.equal(door.requests.length, 0);
});

test("each snapshot's status maps exactly as getTask maps the same task", async () => {
  const door = createTaskDoor();
  door.addTask({
    id: "tsk_ask",
    contextId: "ctx_a",
    state: "TASK_STATE_INPUT_REQUIRED",
    artifacts: [{ artifactId: "prompt", parts: [{ text: "Which branch?" }] }],
  });
  door.addTask({
    id: "tsk_done",
    state: COMPLETED,
    artifacts: [{ artifactId: "response", parts: [{ text: "four" }] }],
  });
  door.addTask({ id: "tsk_fail", state: "TASK_STATE_FAILED", statusText: "out of budget" });
  door.addTask({ id: "tsk_run", state: WORKING });

  const result = await listTasks(BASE, undefined, { fetch: door.fetch });

  assert.equal(result.length, 4);
  for (const snapshot of result) {
    assert.deepEqual(snapshot.status, await getTask(BASE, snapshot.id, { fetch: door.fetch }), snapshot.id);
    assert.ok(snapshot.id !== "");
    assert.ok(snapshot.contextId !== "");
    assert.equal(typeof snapshot.timestamp, "string");
  }
  assert.deepEqual(result.find((t) => t.id === "tsk_ask")?.status, { state: "input-required", prompt: "Which branch?" });
  assert.equal(result.find((t) => t.id === "tsk_ask")?.contextId, "ctx_a");
});

test("a credential lists only its own tasks, and the operator lists every task", async () => {
  const door = createTaskDoor({ tokens: { "tok-op": "operator", "tok-a": "a", "tok-b": "b" } });
  door.addTask({ id: "a_1", owner: "a" });
  door.addTask({ id: "b_1", owner: "b" });
  door.addTask({ id: "a_2", owner: "a" });
  door.addTask({ id: "b_2", owner: "b" });

  const own = await listTasks(BASE, undefined, { fetch: door.fetch, token: "tok-a" });
  assert.deepEqual(own.map((t) => t.id), ["a_2", "a_1"]);
  assert.ok(door.requests.length > 0);
  for (const request of door.requests) assert.equal(request.headers.get("authorization"), "Bearer tok-a");

  const all = await listTasks(BASE, undefined, { fetch: door.fetch, token: "tok-op" });
  assert.deepEqual(all.map((t) => t.id), ["b_2", "a_2", "b_1", "a_1"]);
});

test("listTasks without a token on an authenticated door rejects with A2AUnauthorizedError", async () => {
  const door = createTaskDoor({ tokens: { "tok-a": "a" } });
  door.addTask({ owner: "a" });

  await assert.rejects(
    () => listTasks(BASE, undefined, { fetch: door.fetch }),
    (err: unknown) => err instanceof A2AUnauthorizedError && err.status === 401 && err.tokenPresented === false,
  );
});

test("a ListTasks result missing tasks or nextPageToken rejects with A2AProtocolError", async () => {
  await assert.rejects(
    () => listTasks(BASE, undefined, { fetch: scriptedFetch({ result: { nextPageToken: "", pageSize: 1, totalSize: 0 } }) }),
    (err: unknown) => err instanceof A2AProtocolError && err.message.startsWith("listTasks:"),
  );
  await assert.rejects(
    () => listTasks(BASE, undefined, { fetch: scriptedFetch({ result: { tasks: [], pageSize: 1, totalSize: 0 } }) }),
    (err: unknown) => err instanceof A2AProtocolError && err.message.startsWith("listTasks:"),
  );
});

test("a door that repeats a nextPageToken rejects with A2AProtocolError instead of looping", async () => {
  const door = createTaskDoor();
  addTasks(door, 3);
  door.repeatToken = true;

  await assert.rejects(
    () => listTasks(BASE, undefined, { fetch: door.fetch }),
    (err: unknown) =>
      err instanceof A2AProtocolError && err.message === "listTasks: ListTasks answered the same nextPageToken twice",
  );
  assert.equal(listRequests(door).length, 2);
});

test("a door that does not serve ListTasks rejects with A2ARefusedError code -32601", async () => {
  await assert.rejects(
    () => listTasks(BASE, undefined, { fetch: scriptedFetch({ error: { code: -32601, message: "Method not found" } }) }),
    (err: unknown) => err instanceof A2ARefusedError && err.code === -32601,
  );
});
