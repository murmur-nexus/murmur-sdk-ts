// Runs a real `mur` that writes `task-prompt` frames and reads them through the SDK. Skipped unless
// both variables are set:
//   MURMUR_SDK_REAL_MUR     path of the `mur` binary
//   MURMUR_SDK_MURMUR_REPO  path of a murmur checkout, for two prebuilt test artifacts
// It also needs the `zip` command. No model is called: a local server answers the model requests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { respond, sendTask } from "./client.js";
import { watchSessionReconnecting } from "./reconnect.js";
import { watchSession } from "./stream.js";
import type { ReconnectEvent } from "./reconnect.js";
import type { TaskPromptEvent } from "./types.js";

const MUR = process.env.MURMUR_SDK_REAL_MUR;
const REPO = process.env.MURMUR_SDK_MURMUR_REPO;
const skip = MUR && REPO ? false : "set MURMUR_SDK_REAL_MUR and MURMUR_SDK_MURMUR_REPO to run it";

const DRIVER_MANIFEST = `name: murmur-driver-anthropic
version: 0.1.4
runtime: driver
upstream_auth:
  header: x-api-key
  value: "{key}"
models:
  test-model:
    max_output_tokens: 8192
    context_window: 1000000
`;
const TOOL_MANIFEST = "name: request-input-tool\nversion: 0.1.0\nruntime: wasm\n";

const capsuleManifest = (endpoint: string) => `name: prompt-join
version: 0.1.0
artifacts:
  - name: local/murmur-driver-anthropic
    version: 0.1.4
    runtime: driver
    gateway:
      endpoint: ${endpoint}
      api_key: test-key
  - name: local/request-input-tool
    version: 0.1.0
    runtime: tool
capabilities:
  network:
    allow:
      - ${endpoint}
inference:
  transport: http
  model: test-model
  driver:
    artifact: local/murmur-driver-anthropic
lifecycle:
  task_acceptance: queue
  after_task: sleep
  queue_depth: 4
`;

/** The model: asks for input on a message holding "deploy", and otherwise answers "done". */
function modelServer() {
  return createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const last = JSON.stringify(JSON.parse(body).messages.at(-1).content);
      const asks = last.includes("deploy") && !last.includes("tool_result");
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "test-model",
          content: asks
            ? [{ type: "tool_use", id: "call_1", name: "request-input-tool", input: { data: "Which branch?" } }]
            : [{ type: "text", text: "done" }],
          stop_reason: asks ? "tool_use" : "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
}

/** Everything `events` yields up to the terminal status of the last of `taskIds`. */
async function until(
  events: AsyncIterable<ReconnectEvent>,
  taskIds: string[],
  onEvent?: (event: ReconnectEvent) => Promise<void>,
): Promise<ReconnectEvent[]> {
  const left = new Set(taskIds);
  const seen: ReconnectEvent[] = [];
  for await (const event of events) {
    seen.push(event);
    await onEvent?.(event);
    if (event.type === "TaskStatusUpdateEvent" && event.final) left.delete(event.taskId);
    if (left.size === 0) break;
  }
  return seen;
}

test("a real mur's task-prompt frames arrive as TaskPromptEvent on both watches", { skip, timeout: 60_000 }, async () => {
  const mur = MUR as string;
  const root = mkdtempSync(path.join(tmpdir(), "sdk-real-mur-"));
  const env = { HOME: path.join(root, "home"), PATH: process.env.PATH };
  const model = modelServer();
  let capsule: ReturnType<typeof spawn> | undefined;
  try {
    mkdirSync(env.HOME);
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    const address = model.address();
    if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");

    const publish = (name: string, version: string, manifest: string, wasm: string) => {
      const dir = path.join(root, name);
      const zip = path.join(root, `${name}-${version}.mur.zip`);
      mkdirSync(dir);
      writeFileSync(path.join(dir, "murmur.yaml"), manifest);
      copyFileSync(path.join(REPO as string, "crates/murmur-cli/tests/fixtures", wasm), path.join(dir, "tool.wasm"));
      execFileSync("zip", ["-q", "-j", zip, path.join(dir, "murmur.yaml"), path.join(dir, "tool.wasm")]);
      execFileSync(mur, ["publish", zip], { env, stdio: "pipe" });
    };
    publish("murmur-driver-anthropic", "0.1.4", DRIVER_MANIFEST, "drivers/anthropic/driver/murmur-driver-anthropic.wasm");
    publish("request-input-tool", "0.1.0", TOOL_MANIFEST, "input-required/tool/request-input-tool.wasm");

    const project = path.join(root, "prompt-join");
    mkdirSync(project);
    writeFileSync(path.join(project, "murmur.yaml"), capsuleManifest(`http://127.0.0.1:${address.port}`));
    const child = spawn(mur, ["run", "--manifest", path.join(project, "murmur.yaml"), "--json"], {
      cwd: project,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    capsule = child;
    const url = await new Promise<string>((resolve, reject) => {
      let out = "";
      let err = "";
      child.stderr.on("data", (chunk) => (err += chunk));
      child.stdout.on("data", (chunk) => {
        out += chunk;
        if (out.includes("\n")) resolve(`http://${JSON.parse(out.slice(0, out.indexOf("\n"))).url}`);
      });
      child.on("error", reject);
      child.on("exit", (code) => reject(new Error(`mur run exited ${code} before it was ready: ${err}`)));
    });

    const first = await sendTask(url, "Summarise README.md\nin two lines", { contextId: "ctx_sdk_join" });
    const second = await sendTask(url, "deploy it");

    const live = await until(watchSessionReconnecting(url), [first, second], async (event) => {
      if (event.type === "TaskStatusUpdateEvent" && event.status.state === "input-required") await respond(url, event.taskId, "main");
    });
    const replayed = await until(watchSession(url, { lastEventId: "0" }), [first, second]);

    const promptsOf = (events: ReconnectEvent[]) => events.filter((e): e is TaskPromptEvent => e.type === "TaskPromptEvent");
    const prompts = promptsOf(live);
    const sent = { images: 0, origin: "event", caller: "public", callerName: null };
    assert.deepEqual(
      prompts.map(({ contextId: _contextId, id: _id, ...rest }) => rest),
      [
        { type: "TaskPromptEvent", taskId: first, kind: "task", text: "Summarise README.md\nin two lines", ...sent },
        { type: "TaskPromptEvent", taskId: second, kind: "task", text: "deploy it", ...sent },
        { type: "TaskPromptEvent", taskId: second, kind: "answer", text: "main", ...sent },
      ],
    );
    assert.equal(prompts[0].contextId, "ctx_sdk_join");
    assert.match(prompts[1].contextId, /^ctx_/);
    assert.equal(prompts[2].contextId, prompts[1].contextId);
    for (const prompt of prompts) assert.match(prompt.id ?? "", /^\d+$/);
    assert.deepEqual(promptsOf(replayed), prompts, "a later watchSession replays the same prompts");

    for (const events of [live, replayed]) {
      assert.ok(!events.some((e) => e.type === "TaskUnknownEvent"), "no frame is left unknown");
      for (const taskId of [first, second]) {
        assert.equal(events.find((e) => "taskId" in e && e.taskId === taskId)?.type, "TaskPromptEvent", "a task opens with its prompt");
      }
      const ofSecond = events.filter((e) => "taskId" in e && e.taskId === second);
      const answer = ofSecond.findIndex((e) => e.type === "TaskPromptEvent" && e.kind === "answer");
      const states = [ofSecond[answer - 1], ofSecond[answer + 1]].map((e) => (e?.type === "TaskStatusUpdateEvent" ? e.status.state : e?.type));
      assert.deepEqual(states, ["input-required", "working"], "the answer sits between the pause and the resume");
    }
  } finally {
    if (capsule && capsule.exitCode === null && capsule.signalCode === null) {
      const exited = new Promise((resolve) => capsule?.once("exit", resolve));
      capsule.kill("SIGTERM");
      await exited;
    }
    model.closeAllConnections();
    model.close();
    rmSync(root, { recursive: true, force: true });
  }
});
