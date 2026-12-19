import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Imported from the package's own public entry, not a relative path into
// ./sessionCatalog.js — this proves the re-export resolves. It does not by
// itself prove a second consumer crosses a package boundary: this import is
// same-package. The real second-consumer evidence is murmur-nexus's
// src/sessionCatalog.ts, which imports these same names from the bare
// specifier "murmur-sdk-ts", resolved via that repo's scripts/sync-sdk.mjs
// symlink rather than an npm dependency, and exercised by murmur-nexus's own
// test suite.
import {
  listGroupedSessions,
  findGroupedSession,
  removeSessionRecords,
  listRunningCapsules,
  getConversation,
  getHarnessSession,
  MurBinaryNotFoundError,
  MurListingError,
} from "../index.js";
import { MurCommandNotServedError, resetMurCommandsCache } from "./murBinary.js";
import {
  murStub,
  NO_COMMANDS_MAP_MUR,
  NO_VERSION_REPORT_MUR,
  servedWithout,
  type MurStub,
  type MurStubOptions,
} from "./murStub.testsupport.js";

// A session as `mur trace list` lists it, with its records directory at
// `<home>/listed/<ses_id>`, plus the conversation `mur conversation show` prints for
// the context its tasks appended to. `contextId: undefined` is a run that never
// reached a task, which the listing gives a null `context_id`.
interface Fixture {
  id: string;
  contextId?: string;
  startedMs: number;
  messages?: Array<{ role: string; content: unknown }>;
  /** Lists the session but records no messages for it, as a deleted conversation looks. */
  omitRecord?: boolean;
  /**
   * The harness session `mur conversation show` prints for the context, as a capsule on
   * `inference.transport: process` leaves it: murmur records no messages for one, and
   * this is the whole of what it keeps. An empty string prints `null`.
   */
  harnessSession?: string;
}

// Every test runs under a scratch HOME, so nothing here can reach the developer's own
// mur state, and with a stub `mur` first on PATH that answers everything asked.
let home: string;
let workdir: string | undefined;
let prevHome: string | undefined;
let prevPath: string | undefined;
/** The stub on PATH, whose listing and conversations `build` writes. */
let mur: MurStub;
/** Further scratch directories a test made, removed with the rest. */
let scratch: string[] = [];

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function stub(opts?: MurStubOptions): MurStub {
  const s = murStub(opts);
  scratch.push(s.dir);
  return s;
}

function putOnPath(s: MurStub): void {
  process.env.PATH = `${s.dir}${path.delimiter}${prevPath ?? ""}`;
}

/** The calls a stub was run with, leaving out the `version --json` the commands check runs. */
function murCalls(s: MurStub): string[][] {
  return s.calls().filter((argv) => argv[0] !== "version");
}

/** The `trace` calls a stub was run with: the listing, and any removal. */
function traceCalls(s: MurStub): string[][] {
  return s.calls().filter((argv) => argv[0] === "trace");
}

beforeEach(() => {
  resetMurCommandsCache();
  prevHome = process.env.HOME;
  prevPath = process.env.PATH;
  home = mkdtempSync(path.join(tmpdir(), "sdk-catalog-home-"));
  process.env.HOME = home;
  mur = stub();
  putOnPath(mur);
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  process.env.PATH = prevPath;
  for (const dir of [home, workdir, ...scratch]) if (dir) rmSync(dir, { recursive: true, force: true });
  workdir = undefined;
  scratch = [];
});

/** One entry of the listing, the way `mur trace list --json` prints it. */
function listed(id: string, startedMs: number, contextId: string | undefined, recordsDir?: string, running = false): object {
  return {
    session_id: id,
    records_dir: recordsDir ?? path.join(home, "listed", id),
    started_at: new Date(startedMs).toISOString(),
    context_id: contextId ?? null,
    running,
  };
}

function build(record: string, sessions: Fixture[], s: MurStub = mur): string {
  workdir = mkdtempSync(path.join(tmpdir(), "sdk-catalog-work-"));
  writeSessions(workdir, record, sessions, s);
  return workdir;
}

/** Lists `sessions` for the project at `dir`, and gives each context what `mur conversation show` prints for it. */
function writeSessions(dir: string, record: string, sessions: Fixture[], s: MurStub = mur): void {
  const newestFirst = [...sessions].sort((a, b) => b.startedMs - a.startedMs);
  s.setListing(
    dir,
    newestFirst.map((f) => listed(f.id, f.startedMs, f.contextId)),
  );

  // Every run of one context shares one conversation; a context no run recorded or
  // handed to a harness is one mur cannot find.
  const contexts = new Map<string, Record<string, unknown>>();
  for (const f of sessions) {
    if (!f.contextId) continue;
    if (f.omitRecord && f.harnessSession === undefined) continue;
    const shown = contexts.get(f.contextId) ?? {
      record,
      context_id: f.contextId,
      dir: path.join(home, "stores", record, f.contextId),
      header: null,
      messages: [],
      harness_session: null,
    };
    if (!f.omitRecord) {
      shown.header = { capsule: record, created_ms: f.startedMs, truncated: null };
      shown.messages = f.messages ?? [];
    }
    if (f.harnessSession) {
      shown.harness_session = {
        session_id: f.harnessSession,
        harness: "claude-code",
        driver: "murmur/driver-claude-code",
        created_ms: f.startedMs,
        updated_ms: f.startedMs,
      };
    }
    contexts.set(f.contextId, shown);
  }
  for (const [contextId, shown] of contexts) s.setConversation(contextId, shown);
}

describe("removeSessionRecords", () => {
  test("asks mur trace rm <id> --workdir=<workdir> --json and returns what mur removed", () => {
    const dir = build("proj", [
      { id: "ses_gone", contextId: "ctx_gone", startedMs: 2000, messages: [{ role: "user", content: "bye" }] },
      { id: "ses_kept", contextId: "ctx_kept", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);

    const removed = removeSessionRecords(dir, "ses_gone");

    assert.deepEqual(removed, {
      sessionId: "ses_gone",
      recordsDir: path.join(home, "listed", "ses_gone"),
      sessionDir: path.join(dir, "sessions", "ses_gone"),
    });
    assert.equal(removed !== undefined && "runningRecord" in removed, false, "a null running_record is an absent key");
    assert.deepEqual(mur.calls(), [["version", "--json"], ["trace", "rm", "ses_gone", `--workdir=${dir}`, "--json"]]);
  });

  test("the removed session is no longer listed", async () => {
    const dir = build("proj", [
      { id: "ses_gone", contextId: "ctx_gone", startedMs: 2000, messages: [{ role: "user", content: "bye" }] },
      { id: "ses_kept", contextId: "ctx_kept", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);

    removeSessionRecords(dir, "ses_gone");

    assert.deepEqual((await listGroupedSessions(dir)).map((s) => s.sessionId), ["ses_kept"]);
  });

  test("deletes nothing itself: a directory the listing names as records_dir is still there", () => {
    const dir = build("proj", []);
    const recordsDir = path.join(scratchDir("sdk-catalog-records-"), "records", "ses_x");
    mkdirSync(recordsDir, { recursive: true });
    mur.setListing(dir, [listed("ses_x", 1000, "ctx_x", recordsDir)]);

    const removed = removeSessionRecords(dir, "ses_x");

    assert.equal(removed?.recordsDir, recordsDir);
    assert.ok(existsSync(recordsDir), "the SDK removed the directory itself");
  });

  test("a session mur cannot find (E-TRC-002) returns undefined and does not throw", () => {
    const dir = build("proj", [{ id: "ses_kept", contextId: "ctx_kept", startedMs: 1000 }]);

    assert.equal(removeSessionRecords(dir, "ses_unlisted"), undefined);
    assert.deepEqual(mur.calls(), [["version", "--json"], ["trace", "rm", "ses_unlisted", `--workdir=${dir}`, "--json"]]);
  });

  test("a running session (E-RUN-024) throws MurListingError with that code and stays listed", async () => {
    const dir = build("proj", []);
    mur.setListing(dir, [listed("ses_live", 1000, "ctx_live", undefined, true)]);
    mur.setConversation("ctx_live", {
      record: "proj",
      context_id: "ctx_live",
      dir: "/stores/proj/ctx_live",
      header: null,
      messages: [{ role: "user", content: "hi" }],
      harness_session: null,
    });

    assert.throws(
      () => removeSessionRecords(dir, "ses_live"),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError);
        assert.equal(err.code, "E-RUN-024");
        assert.equal(err.command, "mur trace rm --json");
        assert.equal(err.exitCode, 1);
        return true;
      },
    );
    assert.deepEqual((await listGroupedSessions(dir)).map((s) => s.sessionId), ["ses_live"]);
  });

  test("refuses a non-session id with TypeError before running mur", () => {
    const dir = build("proj", []);
    for (const id of ["..", "ses_a/../..", "", "ctx_1", "--workdir=/"]) {
      assert.throws(() => removeSessionRecords(dir, id), TypeError, JSON.stringify(id));
    }
    assert.deepEqual(mur.calls(), []);
  });

  test("removeSessionRecords refuses a mur with no commands map without running trace rm", () => {
    const dir = build("proj", [{ id: "ses_a", contextId: "ctx_a", startedMs: 1000 }]);
    const old = stub(NO_COMMANDS_MAP_MUR);
    putOnPath(old);

    assert.throws(
      () => removeSessionRecords(dir, "ses_a"),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.binary, old.bin);
        assert.equal(err.command, "mur trace rm --json");
        assert.equal(err.reason, "no-commands-map");
        return true;
      },
    );
    assert.deepEqual(old.calls(), [["version", "--json"]]);
  });

  test("removeSessionRecords refuses a mur whose map lacks trace rm --json", () => {
    const dir = build("proj", [{ id: "ses_a", contextId: "ctx_a", startedMs: 1000 }]);
    const lacking = stub({ servedCommands: servedWithout("mur trace rm --json") });
    putOnPath(lacking);

    assert.throws(
      () => removeSessionRecords(dir, "ses_a"),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.binary, lacking.bin);
        assert.equal(err.command, "mur trace rm --json");
        assert.equal(err.reason, "not-in-map");
        return true;
      },
    );
    assert.deepEqual(lacking.calls(), [["version", "--json"]]);
  });

  test("a trace rm that exits 2 throws MurListingError with exit 2 and mur's stderr", () => {
    const old = stub({ commands: { "trace rm": { exit: 2, stderr: "error: unrecognized subcommand 'rm'\n\nUsage: mur trace <COMMAND>\n" } } });
    const dir = build("proj", [{ id: "ses_a", contextId: "ctx_a", startedMs: 1000 }], old);
    putOnPath(old);

    assert.throws(
      () => removeSessionRecords(dir, "ses_a"),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError);
        assert.equal(err.command, "mur trace rm --json");
        assert.equal(err.exitCode, 2);
        assert.ok(err.stderr.includes("unrecognized subcommand 'rm'"), err.stderr);
        return true;
      },
    );
    const calls = old.calls();
    const rm = calls.findIndex((argv) => argv[0] === "trace" && argv[1] === "rm");
    assert.ok(rm >= 0, "trace rm ran");
    assert.deepEqual(calls.slice(rm + 1), [], "nothing runs after trace rm to build the error");
  });

  test("uses options.murBinary", () => {
    const dir = build("proj", [{ id: "ses_a", contextId: "ctx_a", startedMs: 1000 }]);
    const old = stub(NO_VERSION_REPORT_MUR);
    putOnPath(old);

    assert.equal(removeSessionRecords(dir, "ses_a", { murBinary: mur.bin })?.sessionId, "ses_a");
    assert.deepEqual(old.calls(), []);
    assert.equal(traceCalls(mur).length, 1);
  });
});

describe("listGroupedSessions", () => {
  test("one row per session, newest first, each carrying the conversation mur lists for it", async () => {
    const dir = build("proj", [
      { id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "first" }] },
      { id: "ses_c", contextId: "ctx_c", startedMs: 3000, messages: [{ role: "user", content: "third" }] },
      { id: "ses_b", contextId: "ctx_b", startedMs: 2000, messages: [{ role: "user", content: "second" }] },
    ]);

    const sessions = await listGroupedSessions(dir);
    assert.deepEqual(sessions.map((s) => s.sessionId), ["ses_c", "ses_b", "ses_a"]);
    assert.deepEqual(sessions.map((s) => s.contextId), ["ctx_c", "ctx_b", "ctx_a"]);
    // Ordered by when the run started, which is not the order the fixture wrote them in.
    assert.equal(sessions[0].createdAt?.getTime(), 3000);
  });

  test("carries the first prompt and message count, for telling one row from another", async () => {
    const dir = build("proj", [
      {
        id: "ses_a",
        contextId: "ctx_a",
        startedMs: 1000,
        messages: [
          { role: "user", content: "<untrusted-content source=task:event>\nwhat do you see\n</untrusted-content>" },
          { role: "assistant", content: "a python project" },
          { role: "tool", content: "$ ls" },
        ],
      },
    ]);

    const [session] = await listGroupedSessions(dir);
    assert.equal(session.firstPrompt, "what do you see");
    assert.equal(session.messageCount, 3);
  });

  test("a session that ran no task is not a row: it minted no context and recorded nothing", async () => {
    const dir = build("proj", [
      { id: "ses_quiet", startedMs: 2000 },
      { id: "ses_talked", contextId: "ctx_talked", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);

    assert.deepEqual((await listGroupedSessions(dir)).map((s) => s.sessionId), ["ses_talked"]);
  });

  test("a session whose context mur cannot find (E-CNV-001) is not a row either", async () => {
    const dir = build("proj", [
      { id: "ses_deleted", contextId: "ctx_deleted", startedMs: 2000, omitRecord: true },
      { id: "ses_kept", contextId: "ctx_kept", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);

    assert.deepEqual((await listGroupedSessions(dir)).map((s) => s.sessionId), ["ses_kept"]);
  });

  test("runs of one conversation collapse into a row named by the run that started it", async () => {
    const dir = build("proj", [
      { id: "ses_first", contextId: "ctx_poem", startedMs: 1000, messages: [{ role: "user", content: "write a poem" }] },
      // Resumed: same conversation, so the record is written once and shared.
      { id: "ses_second", contextId: "ctx_poem", startedMs: 5000, omitRecord: true },
      { id: "ses_third", contextId: "ctx_poem", startedMs: 9000, omitRecord: true },
    ]);

    const sessions = await listGroupedSessions(dir);
    assert.equal(sessions.length, 1, "one conversation, one row");
    assert.equal(sessions[0].sessionId, "ses_first", "named by the run that started it");
    assert.deepEqual(sessions[0].sessionIds, ["ses_third", "ses_second", "ses_first"], "newest run first");
  });

  test("a project that has never been run lists nothing rather than failing", async () => {
    const dir = build("proj", []);
    assert.deepEqual(await listGroupedSessions(dir), []);
    assert.equal(traceCalls(mur).length, 1, "asked mur, which listed nothing");
  });

  // The capsules a `transport: process` manifest describes record no messages at
  // all: the harness owns the conversation and murmur keeps only the session id it
  // answers to. Every one of them was missing from this list until the map file
  // counted as evidence of a conversation.
  test("a conversation the harness holds is a row, with nothing murmur does not have", async () => {
    const dir = build("proj", [
      { id: "ses_process", contextId: "ctx_process", startedMs: 3000, omitRecord: true, harnessSession: "sess-1" },
    ]);

    const [row] = await listGroupedSessions(dir);
    assert.equal(row.sessionId, "ses_process");
    assert.equal(row.contextId, "ctx_process");
    assert.equal(row.heldBy, "harness");
    assert.equal(row.firstPrompt, undefined);
    assert.equal(row.messageCount, 0);
  });

  test("a record wins over a map file beside it, and the row says so", async () => {
    const dir = build("proj", [
      {
        id: "ses_both",
        contextId: "ctx_both",
        startedMs: 1000,
        messages: [{ role: "user", content: "from the record" }],
        harnessSession: "sess-1",
      },
    ]);

    const rows = await listGroupedSessions(dir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].heldBy, "record");
    assert.equal(rows[0].firstPrompt, "from the record");
  });

  test("a context with no record and a null harness_session is no row", async () => {
    const dir = build("proj", [
      { id: "ses_empty", contextId: "ctx_empty", startedMs: 2000, omitRecord: true, harnessSession: "" },
    ]);
    // mur finds the context but prints a null harness session, as it does for a map
    // file that names no session or carries another tool's type.
    assert.deepEqual(await listGroupedSessions(dir), []);
    assert.deepEqual(mur.calls().at(-1), ["conversation", "show", "--json", "--", "ctx_empty"]);
  });

  test("both kinds share one ordering, newest first", async () => {
    const dir = build("proj", [
      { id: "ses_recorded", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
      { id: "ses_harness", contextId: "ctx_b", startedMs: 5000, omitRecord: true, harnessSession: "sess-1" },
    ]);

    assert.deepEqual(
      (await listGroupedSessions(dir)).map((s) => s.sessionId),
      ["ses_harness", "ses_recorded"],
    );
  });

  test("lists only the sessions of the workdir it is given", async () => {
    const first = build("proj", [
      { id: "ses_first", contextId: "ctx_first", startedMs: 1000, messages: [{ role: "user", content: "one" }] },
    ]);
    const second = scratchDir("sdk-catalog-work2-");
    writeSessions(second, "proj", [
      { id: "ses_second", contextId: "ctx_second", startedMs: 2000, messages: [{ role: "user", content: "two" }] },
    ]);

    assert.deepEqual((await listGroupedSessions(first)).map((s) => s.sessionId), ["ses_first"]);
    assert.deepEqual((await listGroupedSessions(second)).map((s) => s.sessionId), ["ses_second"]);
    assert.deepEqual(
      mur
        .calls()
        .filter((argv) => argv[1] === "list")
        .map((argv) => argv.find((a) => a.startsWith("--workdir="))?.slice("--workdir=".length)),
      [first, second],
    );
  });

  test("asks mur trace list with the workdir exactly as given, then mur conversation show once per conversation, and nothing else", async () => {
    const dir = build("proj", [
      { id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
      { id: "ses_b", contextId: "ctx_a", startedMs: 2000, omitRecord: true },
      { id: "ses_c", contextId: "ctx_c", startedMs: 3000, messages: [{ role: "user", content: "yo" }] },
      { id: "ses_d", startedMs: 4000 },
    ]);
    const given = path.relative(process.cwd(), dir);
    mur.setListing(given, [
      listed("ses_d", 4000, undefined),
      listed("ses_c", 3000, "ctx_c"),
      listed("ses_b", 2000, "ctx_a"),
      listed("ses_a", 1000, "ctx_a"),
    ]);

    const rows = await listGroupedSessions(given);
    // The shows run concurrently, so they reach the stub in either order.
    const [version, first, ...shows] = mur.calls();
    assert.deepEqual(version, ["version", "--json"]);
    assert.deepEqual(first, ["trace", "list", `--workdir=${given}`, "--json"]);
    assert.deepEqual(shows.map((argv) => argv.join(" ")).sort(), [
      "conversation show --json -- ctx_a",
      "conversation show --json -- ctx_c",
    ]);
    assert.deepEqual(
      rows.map((row) => [row.sessionId, row.contextId]),
      [
        ["ses_c", "ctx_c"],
        ["ses_a", "ctx_a"],
      ],
    );
  });

  test("listGroupedSessions refuses a mur with no version subcommand without running the listing", async () => {
    const dir = build("proj", [
      { id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);
    const old = stub(NO_VERSION_REPORT_MUR);
    putOnPath(old);

    await assert.rejects(
      () => listGroupedSessions(dir),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.binary, old.bin);
        assert.equal(err.command, "mur trace list --json");
        assert.equal(err.reason, "no-version-report");
        return true;
      },
    );
    assert.deepEqual(old.calls(), [["version", "--json"]]);
  });

  test("listGroupedSessions refuses a mur whose map lacks conversation show --json before running trace list", async () => {
    const lacking = stub({ servedCommands: servedWithout("mur conversation show --json") });
    const dir = build(
      "proj",
      [{ id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] }],
      lacking,
    );
    putOnPath(lacking);

    await assert.rejects(
      () => listGroupedSessions(dir),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.binary, lacking.bin);
        assert.equal(err.command, "mur conversation show --json");
        assert.equal(err.reason, "not-in-map");
        return true;
      },
    );
    assert.deepEqual(lacking.calls(), [["version", "--json"]]);
  });

  test("listGroupedSessions reports a listing exit 2 from a mur that serves it as MurListingError with mur's stderr", async () => {
    const dir = build("proj", []);
    const usage = stub({ exit: 2, stderr: "error: unexpected argument '--frobnicate' found\n" });
    putOnPath(usage);

    await assert.rejects(
      () => listGroupedSessions(dir),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError);
        assert.equal(err.command, "mur trace list --json");
        assert.equal(err.exitCode, 2);
        assert.ok(err.stderr.includes("unexpected argument"), err.stderr);
        assert.ok(err.message.includes("unexpected argument"), err.message);
        return true;
      },
    );
    assert.deepEqual(usage.calls().map((argv) => argv[0]), ["version", "trace"]);
  });

  test("two catalog calls against the same mur run version --json once", async () => {
    const dir = build("proj", []);

    await listGroupedSessions(dir);
    await listGroupedSessions(dir);
    assert.deepEqual(mur.calls().filter((argv) => argv[0] === "version"), [["version", "--json"]]);
    assert.equal(mur.calls().filter((argv) => argv[0] === "--version").length, 0);
    assert.equal(traceCalls(mur).length, 2);
  });

  test("a conversation show that exits 2 rejects with MurListingError with exit 2 and mur's stderr", async () => {
    const old = stub({
      commands: {
        "conversation show": { exit: 2, stderr: "error: unrecognized subcommand 'show'\n\nUsage: mur conversation <COMMAND>\n" },
      },
    });
    const dir = build(
      "proj",
      [{ id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] }],
      old,
    );
    putOnPath(old);

    await assert.rejects(
      () => listGroupedSessions(dir),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError);
        assert.equal(err.command, "mur conversation show --json");
        assert.equal(err.exitCode, 2);
        assert.ok(err.stderr.includes("unrecognized subcommand 'show'"), err.stderr);
        return true;
      },
    );
    const calls = old.calls();
    const show = calls.findIndex((argv) => argv[0] === "conversation" && argv[1] === "show");
    assert.ok(show >= 0, "conversation show ran");
    assert.ok(!calls.some((argv) => argv[0] === "--version"), "nothing runs mur --version");
    assert.deepEqual(calls.filter((argv) => argv[0] === "version"), [["version", "--json"]], "nothing reads the report again to build the error");
  });

  test("a conversation mur fails to show (E-IO-003) is left out, not raised", async () => {
    const failing = stub({ commands: { "conversation show": { exit: 1, stderr: "error[E-IO-003]: cannot read the store\n" } } });
    const dir = build(
      "proj",
      [{ id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] }],
      failing,
    );
    putOnPath(failing);

    assert.deepEqual(await listGroupedSessions(dir), []);
    assert.deepEqual(failing.calls().at(-1), ["conversation", "show", "--json", "--", "ctx_a"]);
  });

  test("a mur refusal rejects with MurListingError", async () => {
    const dir = build("proj", []);
    putOnPath(stub({ exit: 1, stderr: "error[E-IO-004]: HOME cannot hold the records\n" }));

    await assert.rejects(
      () => listGroupedSessions(dir),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError);
        assert.equal(err.code, "E-IO-004");
        assert.equal(err.command, "mur trace list --json");
        assert.equal(err.exitCode, 1);
        return true;
      },
    );
  });

  test("uses options.murBinary ahead of the mur on PATH", async () => {
    const dir = build("proj", [
      { id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);
    const old = stub(NO_VERSION_REPORT_MUR);
    putOnPath(old);

    const rows = await listGroupedSessions(dir, { murBinary: mur.bin });
    assert.deepEqual(rows.map((row) => row.sessionId), ["ses_a"]);
    assert.equal(murCalls(mur).length, 2, "trace list, then conversation show");
    assert.deepEqual(old.calls(), []);
  });

  test("rejects with MurBinaryNotFoundError when there is no mur at all", async () => {
    const dir = build("proj", []);
    process.env.PATH = scratchDir("sdk-catalog-nopath-");

    await assert.rejects(() => listGroupedSessions(dir), MurBinaryNotFoundError);
  });
});

describe("findGroupedSession", () => {
  test("findGroupedSession refuses a mur with no commands map", async () => {
    const dir = build("proj", [{ id: "ses_a", contextId: "ctx_a", startedMs: 1000 }]);
    const old = stub(NO_COMMANDS_MAP_MUR);
    putOnPath(old);

    await assert.rejects(
      () => findGroupedSession(dir, "ses_a"),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.binary, old.bin);
        assert.equal(err.command, "mur trace list --json");
        assert.equal(err.reason, "no-commands-map");
        return true;
      },
    );
    assert.deepEqual(old.calls(), [["version", "--json"]]);
  });

  test("matches a session id and the context id it holds, and nothing else", async () => {
    const dir = build("proj", [
      { id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);

    assert.equal((await findGroupedSession(dir, "ses_a"))?.sessionId, "ses_a");
    assert.equal((await findGroupedSession(dir, "ctx_a"))?.sessionId, "ses_a");
    assert.equal(await findGroupedSession(dir, "ses_"), undefined);
    assert.equal(await findGroupedSession(dir, "ses_b"), undefined);
  });

  test("passes options.murBinary through", async () => {
    const dir = build("proj", [
      { id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);
    const old = stub(NO_VERSION_REPORT_MUR);
    putOnPath(old);

    assert.equal((await findGroupedSession(dir, "ses_a", { murBinary: mur.bin }))?.sessionId, "ses_a");
    assert.equal(murCalls(mur).length, 2, "trace list, then conversation show");
    assert.deepEqual(old.calls(), []);
  });
});

describe("mur alone", () => {
  test("with HOME set to a path that does not exist, listRunningCapsules, listGroupedSessions, getConversation, getHarnessSession and removeSessionRecords answer from mur alone", async () => {
    const dir = build("proj", [
      { id: "ses_rec", contextId: "ctx_rec", startedMs: 2000, messages: [{ role: "user", content: "hi" }] },
      { id: "ses_harn", contextId: "ctx_harn", startedMs: 1000, omitRecord: true, harnessSession: "sess-1" },
    ]);
    mur.setRunning([
      {
        session_id: "ses_run",
        status: "running",
        url: "127.0.0.1:1",
        pid: 1,
        process_start: "1",
        capsule_name: "proj",
        capsule_version: "0.1.0",
        workdir: path.join(dir, "sessions", "ses_run"),
        records_dir: path.join(home, "listed", "ses_run"),
        outlives_launcher: true,
        started_at: "2026-10-20T09:12:44Z",
        formation_id: null,
        formation_member: null,
        formation_entry: false,
      },
    ]);
    mur.setToken("ses_run", "tok_alone");
    process.env.HOME = path.join(home, "does", "not", "exist");

    const { capsules } = await listRunningCapsules();
    assert.deepEqual([...capsules.keys()], ["ses_run"]);
    assert.equal(capsules.get("ses_run")?.doorToken === "tok_alone", true);
    assert.deepEqual(
      (await listGroupedSessions(dir)).map((s) => [s.sessionId, s.heldBy]),
      [
        ["ses_rec", "record"],
        ["ses_harn", "harness"],
      ],
    );
    assert.equal((await getConversation("ctx_rec")).messages.length, 1);
    assert.equal((await getHarnessSession("ctx_harn"))?.sessionId, "sess-1");
    assert.equal(removeSessionRecords(dir, "ses_rec")?.sessionId, "ses_rec");
    assert.equal(existsSync(process.env.HOME), false, "nothing created HOME");
  });
});
