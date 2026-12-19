import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";

import { getConversation, getHarnessSession, SessionNotFoundError } from "./conversation.js";
import { MurCommandNotServedError, resetMurCommandsCache } from "./murBinary.js";
import { MurListingError } from "./murListing.js";
import { murStub, NO_COMMANDS_MAP_MUR, servedWithout, type MurStub, type MurStubOptions } from "./murStub.testsupport.js";

let prevPath: string | undefined;
/** The stub on PATH, whose conversations each test sets. */
let mur: MurStub;
let scratch: string[] = [];

function stub(opts?: MurStubOptions): MurStub {
  const s = murStub(opts);
  scratch.push(s.dir);
  return s;
}

function putOnPath(s: MurStub): void {
  process.env.PATH = `${s.dir}${path.delimiter}${prevPath ?? ""}`;
}

beforeEach(() => {
  resetMurCommandsCache();
  prevPath = process.env.PATH;
  mur = stub();
  putOnPath(mur);
});

afterEach(() => {
  process.env.PATH = prevPath;
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
});

/** One context as `mur conversation show --json` prints it. */
function shown(contextId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    record: "my-agent",
    context_id: contextId,
    dir: path.join("/stores", "my-agent", contextId),
    header: { capsule: "my-agent", created_ms: 1760951564123, truncated: null },
    messages: [
      { role: "user", content: "Summarise the open issues.", id: "msg_1" },
      { role: "assistant", content: [{ type: "text", text: "There are three." }], id: "msg_2" },
    ],
    harness_session: null,
    ...overrides,
  };
}

const HARNESS = {
  session_id: "sess-1",
  harness: "claude-code",
  driver: "murmur/driver-claude-code",
  created_ms: 1000,
  updated_ms: 2000,
};

test("getConversation asks mur conversation show --json -- <id> and maps header and messages", async () => {
  mur.setConversation("ctx_a", shown("ctx_a"));

  const conversation = await getConversation("ctx_a");
  assert.deepEqual(mur.calls(), [["version", "--json"], ["conversation", "show", "--json", "--", "ctx_a"]]);
  assert.deepEqual(conversation, {
    sessionId: "ctx_a",
    createdAt: new Date(1760951564123),
    messages: [
      { role: "user", content: "Summarise the open issues.", id: "msg_1" },
      { role: "assistant", content: [{ type: "text", text: "There are three." }], id: "msg_2" },
    ],
  });
});

test("createdAt is the header's created_ms, and undefined when header is null", async () => {
  mur.setConversation("ctx_dated", shown("ctx_dated", { header: { capsule: "x", created_ms: 5, truncated: null } }));
  mur.setConversation("ctx_bare", shown("ctx_bare", { header: null }));
  mur.setConversation("ctx_undated", shown("ctx_undated", { header: { capsule: "x" } }));

  assert.equal((await getConversation("ctx_dated")).createdAt?.getTime(), 5);
  assert.equal((await getConversation("ctx_bare")).createdAt, undefined);
  assert.equal((await getConversation("ctx_undated")).createdAt, undefined);
});

test("messages keep role, content, id and source-id as sourceId, in mur's order", async () => {
  mur.setConversation(
    "ctx_m",
    shown("ctx_m", {
      messages: [
        { role: "tool", content: { exit: 0 }, id: "msg_3", "source-id": "call_9", extra: true },
        { role: "user", content: "second" },
        { role: "assistant", content: "third", id: 42, "source-id": 7 },
      ],
    }),
  );

  assert.deepEqual((await getConversation("ctx_m")).messages, [
    { role: "tool", content: { exit: 0 }, id: "msg_3", sourceId: "call_9" },
    { role: "user", content: "second" },
    { role: "assistant", content: "third" },
  ]);
});

test("options.record is passed as --record=<name>", async () => {
  mur.setConversation("ctx_a", shown("ctx_a", { record: "store-b" }));

  const conversation = await getConversation("ctx_a", { record: "store-b" });
  assert.equal(conversation.messages.length, 2);
  assert.deepEqual(mur.calls(), [["version", "--json"], ["conversation", "show", "--json", "--record=store-b", "--", "ctx_a"]]);
  await assert.rejects(() => getConversation("ctx_a", { record: "store-a" }), SessionNotFoundError);
});

test("an id starting with a dash reaches mur after --, as the context id", async () => {
  mur.setConversation("--weird", shown("--weird"));

  const conversation = await getConversation("--weird");
  assert.equal(conversation.sessionId, "--weird");
  assert.deepEqual(mur.calls(), [["version", "--json"], ["conversation", "show", "--json", "--", "--weird"]]);
});

test("E-CNV-001 rejects with SessionNotFoundError carrying the id", async () => {
  await assert.rejects(
    () => getConversation("ctx_unknown"),
    (err: unknown) => {
      assert.ok(err instanceof SessionNotFoundError);
      assert.equal(err.name, "SessionNotFoundError");
      assert.equal(err.sessionId, "ctx_unknown");
      assert.equal(err.message, 'No conversation record found for context "ctx_unknown"');
      return true;
    },
  );
});

test("a context only the harness holds resolves with no messages", async () => {
  mur.setConversation("ctx_h", shown("ctx_h", { header: null, messages: [], harness_session: HARNESS }));

  assert.deepEqual(await getConversation("ctx_h"), { sessionId: "ctx_h", createdAt: undefined, messages: [] });
});

test("E-CNV-002 rejects with MurListingError carrying that code", async () => {
  putOnPath(
    stub({
      commands: {
        "conversation show": { exit: 1, stderr: "error[E-CNV-002]: context 'ctx_a' is in more than one record store\n" },
      },
    }),
  );
  await assert.rejects(
    () => getConversation("ctx_a"),
    (err: unknown) => {
      assert.ok(err instanceof MurListingError);
      assert.equal(err.code, "E-CNV-002");
      assert.equal(err.command, "mur conversation show --json");
      assert.equal(err.exitCode, 1);
      return true;
    },
  );
});

test("getConversation refuses a mur whose map lacks conversation show --json without running it", async () => {
  const lacking = stub({ servedCommands: servedWithout("mur conversation show --json") });
  putOnPath(lacking);
  await assert.rejects(
    () => getConversation("ctx_a"),
    (err: unknown) => {
      assert.ok(err instanceof MurCommandNotServedError);
      assert.equal(err.command, "mur conversation show --json");
      assert.equal(err.reason, "not-in-map");
      assert.equal(err.binary, lacking.bin);
      return true;
    },
  );
  assert.deepEqual(lacking.calls(), [["version", "--json"]]);
});

test("getHarnessSession refuses a mur whose map lacks conversation show --json without running it", async () => {
  const lacking = stub({ servedCommands: servedWithout("mur conversation show --json") });
  putOnPath(lacking);
  await assert.rejects(
    () => getHarnessSession("ctx_a"),
    (err: unknown) => {
      assert.ok(err instanceof MurCommandNotServedError);
      assert.equal(err.command, "mur conversation show --json");
      assert.equal(err.reason, "not-in-map");
      assert.equal(err.binary, lacking.bin);
      return true;
    },
  );
  assert.deepEqual(lacking.calls(), [["version", "--json"]]);
});

test("a conversation show that exits 2 rejects with MurListingError with exit 2 and mur's stderr", async () => {
  putOnPath(
    stub({
      commands: {
        "conversation show": { exit: 2, stderr: "error: unrecognized subcommand 'show'\n\nUsage: mur conversation <COMMAND>\n" },
      },
    }),
  );
  for (const call of [() => getConversation("ctx_a"), () => getHarnessSession("ctx_a")]) {
    await assert.rejects(call, (err: unknown) => {
      assert.ok(err instanceof MurListingError);
      assert.equal(err.command, "mur conversation show --json");
      assert.equal(err.exitCode, 2);
      assert.ok(err.stderr.includes("unrecognized subcommand 'show'"), err.stderr);
      return true;
    });
  }
});

test("output that is not the documented object rejects with MurListingError", async () => {
  const withoutMessages = shown("ctx_a");
  delete withoutMessages.messages;
  const cases: Array<[string, unknown, RegExp]> = [
    ["header a string", shown("ctx_a", { header: "h" }), /`header` is neither an object nor null/],
    ["header.created_ms a string", shown("ctx_a", { header: { created_ms: "1" } }), /header\.created_ms is not a number/],
    ["a message without role", shown("ctx_a", { messages: [{ role: "user" }, { content: "x" }] }), /messages\[1\]\.role is not a string/],
    [
      "harness_session.session_id a number",
      shown("ctx_a", { harness_session: { ...HARNESS, session_id: 1 } }),
      /harness_session\.session_id is not a string/,
    ],
    ["messages missing", withoutMessages, /`messages` is not an array/],
    ["not JSON", "not json", /stdout is not JSON/],
  ];
  for (const [name, printed, named] of cases) {
    const stdout = typeof printed === "string" ? printed : JSON.stringify(printed);
    const s = stub({ commands: { "conversation show": { stdout } } });
    for (const call of [
      () => getConversation("ctx_a", { murBinary: s.bin }),
      () => getHarnessSession("ctx_a", { murBinary: s.bin }),
    ]) {
      await assert.rejects(call, (err: unknown) => {
        assert.ok(err instanceof MurListingError, name);
        assert.equal(err.exitCode, null, name);
        assert.equal(err.command, "mur conversation show --json");
        assert.match(err.message, /printed no mur conversation show --json output: /, name);
        assert.match(err.message, named, name);
        return true;
      });
    }
  }
});

test("getHarnessSession maps harness_session's five keys", async () => {
  mur.setConversation("ctx_h", shown("ctx_h", { header: null, messages: [], harness_session: { ...HARNESS, type: "ignored" } }));

  assert.deepEqual(await getHarnessSession("ctx_h"), {
    sessionId: "sess-1",
    harness: "claude-code",
    driver: "murmur/driver-claude-code",
    createdAt: new Date(1000),
    updatedAt: new Date(2000),
  });
  assert.deepEqual(mur.calls(), [["version", "--json"], ["conversation", "show", "--json", "--", "ctx_h"]]);
});

test("getHarnessSession resolves undefined for a null harness_session and for E-CNV-001", async () => {
  mur.setConversation("ctx_recorded", shown("ctx_recorded"));

  assert.equal(await getHarnessSession("ctx_recorded"), undefined);
  assert.equal(await getHarnessSession("ctx_unknown"), undefined);
});

test("getHarnessSession rejects any other failure with MurListingError", async () => {
  putOnPath(stub({ commands: { "conversation show": { exit: 1, stderr: "error[E-IO-003]: cannot read the store\n" } } }));
  await assert.rejects(
    () => getHarnessSession("ctx_a"),
    (err: unknown) => err instanceof MurListingError && err.code === "E-IO-003",
  );
});

test("uses options.murBinary", async () => {
  const passed = stub();
  passed.setConversation("ctx_a", shown("ctx_a"));
  putOnPath(stub(NO_COMMANDS_MAP_MUR));

  assert.equal((await getConversation("ctx_a", { murBinary: passed.bin })).messages.length, 2);
  assert.equal(await getHarnessSession("ctx_a", { murBinary: passed.bin }), undefined);
  assert.deepEqual(passed.calls().map((argv) => argv[0]), ["version", "conversation", "conversation"]);
});
