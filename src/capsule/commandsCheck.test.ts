import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  launch,
  spawnCapsule,
  spawnInstalledCapsule,
  launchInstalledCapsule,
  listRunningCapsules,
  listRunningFormations,
  getConversation,
  getHarnessSession,
  listGroupedSessions,
  findGroupedSession,
  removeSessionRecords,
  resolveReportStore,
  readCapsuleReport,
  explainScope,
  CapsuleHandle,
  MurCommandNotServedError,
  type MurCommand,
  type MurCommandNotServedReason,
} from "../index.js";
import { MUR_COMMAND_SCHEMAS, resetMurCommandsCache } from "./murBinary.js";
import { MUR_MAIN_EXPLAIN_SCOPE } from "./murMainFixtures.testsupport.js";
import { murStub, NO_COMMANDS_MAP_MUR, NO_VERSION_REPORT_MUR, type MurStub, type MurStubOptions } from "./murStub.testsupport.js";

// Every SDK call that checks mur's commands map, refused for each reason a mur too old to
// report its commands gives, and run once against a mur that serves them all. Every stub
// carries the same fixture and can launch, so a refusal differs from its control only in
// what `version --json` answers.

/** The stub never reads it. */
const MANIFEST = "/nonexistent/manifest.yaml";

let scratch: string[] = [];
let workdir: string;

/** The report store the stub's scope names: an absolute directory that holds no reports. */
function stateDir(): string {
  return path.join(workdir, "state", "s");
}

beforeEach(() => {
  resetMurCommandsCache();
  workdir = mkdtempSync(path.join(tmpdir(), "sdk-commands-check-"));
  scratch.push(workdir);
});

afterEach(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
});

/** A stub with `opts`, seeded with the fixture every row reads, able to launch `ses_ok`. */
function seededStub(opts: MurStubOptions): MurStub {
  const s = murStub({ ...opts, run: { sessionId: "ses_ok" } });
  scratch.push(s.dir);
  s.setRunning([
    {
      session_id: "ses_run",
      status: "running",
      url: "127.0.0.1:1",
      pid: 1,
      process_start: "1",
      capsule_name: "proj",
      capsule_version: "0.1.0",
      workdir: path.join(workdir, "sessions", "ses_run"),
      records_dir: path.join(workdir, "records", "ses_run"),
      outlives_launcher: true,
      started_at: "2026-10-20T09:12:44Z",
      formation_id: null,
      formation_member: null,
      formation_entry: false,
    },
  ]);
  s.setToken("ses_run", "tok_control");
  s.setStateStores(MANIFEST, [{ artifact: "murmur/tool-report", store: "s", host_path: stateDir() }]);
  s.setListing(workdir, [
    {
      session_id: "ses_a",
      records_dir: path.join(workdir, "records", "ses_a"),
      started_at: "2026-10-20T09:00:00.000Z",
      context_id: "ctx_a",
      running: false,
    },
  ]);
  s.setConversation("ctx_a", {
    record: "proj",
    context_id: "ctx_a",
    dir: path.join(workdir, "stores", "proj", "ctx_a"),
    header: { capsule: "proj", created_ms: 1000, truncated: null },
    messages: [{ role: "user", content: "hi" }],
    harness_session: {
      session_id: "sess-1",
      harness: "claude-code",
      driver: "murmur/driver-claude-code",
      created_ms: 1000,
      updated_ms: 1000,
    },
  });
  return s;
}

interface Row {
  call: string;
  /** The command the refusal names: the first in the call's list. */
  command: MurCommand;
  /** argv prefix of that command, as the stub logs it. */
  argv: string[];
  /** Runs the call against `bin`. Async, so a sync throw (removeSessionRecords) rejects. */
  run(bin: string): Promise<unknown>;
  /** Asserts the control's resolved value and releases anything it holds. */
  control(value: unknown): Promise<void> | void;
}

const ROWS: Row[] = [
  {
    call: "launch",
    command: "mur run --json",
    argv: ["run", "--json"],
    run: async (bin) => launch(MANIFEST, { murBinary: bin }),
    async control(value) {
      const handle = value as CapsuleHandle;
      try {
        assert.ok(handle instanceof CapsuleHandle, String(value));
        assert.equal(handle.sessionId, "ses_ok");
      } finally {
        await handle.kill();
      }
    },
  },
  {
    call: "spawnCapsule",
    command: "mur run --json",
    argv: ["run", "--json"],
    run: async (bin) => spawnCapsule(MANIFEST, { murBinary: bin }),
    control(value) {
      const result = value as Awaited<ReturnType<typeof spawnCapsule>>;
      try {
        assert.equal(result.sessionId, "ses_ok");
      } finally {
        result.process.kill("SIGKILL");
      }
    },
  },
  {
    call: "spawnInstalledCapsule",
    command: "mur run --json",
    argv: ["run", "--json"],
    run: async (bin) => spawnInstalledCapsule({ name: "local/w", version: "0.1.0" }, { murBinary: bin }),
    control(value) {
      const result = value as Awaited<ReturnType<typeof spawnInstalledCapsule>>;
      try {
        assert.equal(result.sessionId, "ses_ok");
      } finally {
        result.process.kill("SIGKILL");
      }
    },
  },
  {
    call: "launchInstalledCapsule",
    command: "mur run --json",
    argv: ["run", "--json"],
    run: async (bin) => launchInstalledCapsule({ name: "local/w", version: "0.1.0" }, { murBinary: bin }),
    async control(value) {
      const handle = value as CapsuleHandle;
      try {
        assert.ok(handle instanceof CapsuleHandle, String(value));
        assert.equal(handle.sessionId, "ses_ok");
      } finally {
        await handle.kill();
      }
    },
  },
  {
    call: "listRunningCapsules",
    command: "mur ps --json",
    argv: ["ps", "--json"],
    run: async (bin) => listRunningCapsules({ murBinary: bin }),
    control(value) {
      const { capsules } = value as Awaited<ReturnType<typeof listRunningCapsules>>;
      assert.deepEqual([...capsules.keys()], ["ses_run"]);
    },
  },
  {
    call: "listRunningFormations",
    command: "mur ps --json",
    argv: ["ps", "--json"],
    run: async (bin) => listRunningFormations({ murBinary: bin }),
    control(value) {
      const { formations, standalone } = value as Awaited<ReturnType<typeof listRunningFormations>>;
      assert.deepEqual(formations, []);
      assert.deepEqual(
        standalone.map((c) => c.sessionId),
        ["ses_run"],
      );
    },
  },
  {
    call: "getConversation",
    command: "mur conversation show --json",
    argv: ["conversation", "show"],
    run: async (bin) => getConversation("ctx_a", { murBinary: bin }),
    control(value) {
      const conversation = value as Awaited<ReturnType<typeof getConversation>>;
      assert.equal(conversation.messages.length, 1);
    },
  },
  {
    call: "getHarnessSession",
    command: "mur conversation show --json",
    argv: ["conversation", "show"],
    run: async (bin) => getHarnessSession("ctx_a", { murBinary: bin }),
    control(value) {
      const session = value as Awaited<ReturnType<typeof getHarnessSession>>;
      assert.equal(session?.sessionId, "sess-1");
    },
  },
  {
    call: "listGroupedSessions",
    command: "mur trace list --json",
    argv: ["trace", "list"],
    run: async (bin) => listGroupedSessions(workdir, { murBinary: bin }),
    control(value) {
      const sessions = value as Awaited<ReturnType<typeof listGroupedSessions>>;
      assert.deepEqual(
        sessions.map((s) => s.sessionId),
        ["ses_a"],
      );
    },
  },
  {
    call: "findGroupedSession",
    command: "mur trace list --json",
    argv: ["trace", "list"],
    run: async (bin) => findGroupedSession(workdir, "ses_a", { murBinary: bin }),
    control(value) {
      const session = value as Awaited<ReturnType<typeof findGroupedSession>>;
      assert.equal(session?.sessionId, "ses_a");
    },
  },
  {
    call: "removeSessionRecords",
    command: "mur trace rm --json",
    argv: ["trace", "rm"],
    run: async (bin) => removeSessionRecords(workdir, "ses_a", { murBinary: bin }),
    control(value) {
      const removed = value as ReturnType<typeof removeSessionRecords>;
      assert.equal(removed?.sessionId, "ses_a");
    },
  },
  {
    call: "resolveReportStore",
    command: "mur run --explain-scope --json",
    argv: ["run", "--explain-scope"],
    run: async (bin) => resolveReportStore(MANIFEST, { murBinary: bin }),
    control(value) {
      const store = value as Awaited<ReturnType<typeof resolveReportStore>>;
      assert.equal(store.stateDir, stateDir());
    },
  },
  {
    call: "readCapsuleReport",
    command: "mur run --explain-scope --json",
    argv: ["run", "--explain-scope"],
    run: async (bin) => readCapsuleReport({ manifestPath: MANIFEST, murBinary: bin }, "ses_a"),
    control(value) {
      const report = value as Awaited<ReturnType<typeof readCapsuleReport>>;
      assert.equal(report.state, "never-reported");
      assert.equal(report.path, path.join(stateDir(), "reports", "ses_a.json"));
    },
  },
  {
    call: "explainScope",
    command: "mur run --explain-scope --json",
    argv: ["run", "--explain-scope"],
    run: async (bin) => explainScope(MANIFEST, { murBinary: bin }),
    control(value) {
      const scope = value as Awaited<ReturnType<typeof explainScope>>;
      assert.equal(scope.routes.length, (MUR_MAIN_EXPLAIN_SCOPE.routes as unknown[]).length);
      assert.equal(scope.stateStores[0].stateDir, stateDir());
      assert.deepEqual(scope.inference, { model: "gpt-5", effort: "high", thinking: "enabled", fromRoster: [] });
    },
  },
];

const REASONS: Array<[MurCommandNotServedReason, MurStubOptions]> = [
  ["no-commands-map", NO_COMMANDS_MAP_MUR],
  ["no-version-report", NO_VERSION_REPORT_MUR],
];

test("the table covers the fourteen public calls that check the commands map", () => {
  assert.deepEqual(
    ROWS.map((r) => r.call),
    [
      "launch",
      "spawnCapsule",
      "spawnInstalledCapsule",
      "launchInstalledCapsule",
      "listRunningCapsules",
      "listRunningFormations",
      "getConversation",
      "getHarnessSession",
      "listGroupedSessions",
      "findGroupedSession",
      "removeSessionRecords",
      "resolveReportStore",
      "readCapsuleReport",
      "explainScope",
    ],
  );
});

for (const row of ROWS) {
  for (const [reason, opts] of REASONS) {
    test(`${row.call}: refused as ${reason}, naming ${row.command}, before anything but version --json runs`, async () => {
      const s = seededStub(opts);
      await assert.rejects(
        () => row.run(s.bin),
        (err: unknown) => {
          assert.ok(err instanceof MurCommandNotServedError, String(err));
          assert.equal(err.command, row.command);
          assert.equal(err.reason, reason);
          assert.equal(err.binary, s.bin);
          assert.equal(err.source, "passed by the caller");
          assert.equal(err.needed, MUR_COMMAND_SCHEMAS[row.command]);
          assert.equal(err.served, undefined);
          return true;
        },
      );
      assert.deepEqual(s.calls(), [["version", "--json"]]);
    });
  }

  test(`${row.call}: positive control, succeeds against a mur whose map serves every command, running ${row.command}`, async () => {
    const s = seededStub({});
    const value = await row.run(s.bin);
    await row.control(value);
    const calls = s.calls();
    assert.deepEqual(calls[0], ["version", "--json"]);
    assert.ok(
      calls.some((argv) => row.argv.every((word, i) => argv[i] === word)),
      `${row.argv.join(" ")} ran: ${JSON.stringify(calls)}`,
    );
  });
}
