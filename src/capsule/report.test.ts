import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { InstalledCapsule } from "./launcher.js";
import { MurCommandNotServedError, resetMurCommandsCache } from "./murBinary.js";
import { MurListingError } from "./murListing.js";
import { fullCommandsMap, murStub, servedWithout, type MurStub, type MurStubOptions } from "./murStub.testsupport.js";
import { MUR_MAIN_EXPLAIN_SCOPE } from "./murMainFixtures.testsupport.js";
import {
  CapsuleReportError,
  readCapsuleReport,
  ReportStoreNotFoundError,
  resolveReportStore,
  type CapsuleReportConcluded,
  type CapsuleReportProgressOnly,
} from "./report.js";

const SESSION = "ses_01a07f6248167a92b9cbf944a3e26049";
const LEAD = { name: "local/lead", version: "0.1.0" };

let prevPath: string | undefined;
/** The stub on PATH, whose scopes each test sets. */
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

/** A fresh, empty store directory. */
function store(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sdk-report-"));
  scratch.push(dir);
  return dir;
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

/** Writes `text` verbatim as the session's report, creating `reports/`. Returns the file. */
function writeReport(stateDir: string, sessionId: string, text: string): string {
  mkdirSync(path.join(stateDir, "reports"), { recursive: true });
  const file = path.join(stateDir, "reports", `${sessionId}.json`);
  writeFileSync(file, text);
  return file;
}

/** As tool-report formats a report. */
function reportText(obj: unknown): string {
  return JSON.stringify(obj, null, 2) + "\n";
}

/** The concluded sample in this card's slice, from default-artifacts' 5e2b8f14 build summary. */
const CONCLUDED_OBJ = {
  report_version: 1,
  capsule: "report-proof-capsule",
  session_id: "ses_01a07f6248167a92b9cbf944a3e26049",
  concluded: true,
  outcome: "success",
  summary: "Ported the parser and all tests pass.",
  deliverables: [{ name: "patch", kind: "diff", uri: "out/parser.patch" }],
  notes_for: [{ stage: "review", body: "The lexer change is the risky part." }],
  reported_at: "2026-09-08T04:59:02.841Z",
  revision: 1,
  superseded: [],
  superseded_count: 0,
  progress: [{ at: "2026-09-08T04:59:02.831Z", note: "Indexed 4 of 9 crates." }],
  progress_count: 1,
};

const PROGRESS_ONLY_OBJ = {
  report_version: 1,
  capsule: "report-proof-capsule",
  session_id: SESSION,
  concluded: false,
  outcome: null,
  summary: null,
  deliverables: [],
  notes_for: [],
  reported_at: null,
  revision: 0,
  superseded: [],
  superseded_count: 0,
  progress: [
    { at: "2026-09-08T04:50:00.000Z", note: "Indexed 4 of 9 crates." },
    { at: "2026-09-08T04:55:00.000Z", note: "Indexed 9 of 9 crates." },
  ],
  progress_count: 2,
};

const SUPERSEDED_OBJ = {
  ...CONCLUDED_OBJ,
  outcome: "rejected",
  summary: "The port drops two grammar rules.",
  reported_at: "2026-09-08T05:10:00.000Z",
  revision: 2,
  superseded: [
    {
      outcome: "blocked",
      summary: "Waiting on the lexer crate.",
      deliverables: [],
      notes_for: [{ stage: "plan", body: "Unblock the lexer first." }],
      reported_at: "2026-09-08T05:00:00.000Z",
    },
  ],
  superseded_count: 1,
};

/** The file tool-report 0.5.0 wrote for the by-hand run of this card, byte for byte. */
const TOOL_WRITTEN_SESSION = "ses_01a16f9f4a0d70708e04961636ff71fa";
const TOOL_WRITTEN = `{
  "report_version": 1,
  "capsule": "report-bh-capsule",
  "session_id": "ses_01a16f9f4a0d70708e04961636ff71fa",
  "concluded": true,
  "outcome": "rejected",
  "summary": "The submitted work is unacceptable: it does not meet the brief.",
  "deliverables": [],
  "notes_for": [],
  "reported_at": "2026-10-24T20:34:32.631Z",
  "revision": 1,
  "superseded": [],
  "superseded_count": 0,
  "progress": [],
  "progress_count": 0
}
`;

const CONCLUDED = reportText(CONCLUDED_OBJ);
const PROGRESS_ONLY = reportText(PROGRESS_ONLY_OBJ);
const SUPERSEDED = reportText(SUPERSEDED_OBJ);

/** A deep copy of `obj`, changed by `change`. */
function variant(obj: object, change: (o: Record<string, any>) => void): string {
  const copy = JSON.parse(JSON.stringify(obj)) as Record<string, any>;
  change(copy);
  return reportText(copy);
}

/** Reads `text` as SESSION's report from a fresh store and returns what it rejected with. */
async function refusal(text: string, sessionId = SESSION): Promise<CapsuleReportError> {
  const dir = store();
  writeReport(dir, sessionId, text);
  try {
    await readCapsuleReport({ stateDir: dir }, sessionId);
  } catch (err) {
    assert.ok(err instanceof CapsuleReportError, `expected a CapsuleReportError, got ${String(err)}`);
    return err;
  }
  assert.fail("expected the read to be refused");
}

async function readText(text: string): Promise<Awaited<ReturnType<typeof readCapsuleReport>>> {
  const dir = store();
  writeReport(dir, SESSION, text);
  return readCapsuleReport({ stateDir: dir }, SESSION);
}

/** The calls the stub saw other than `version --json`. */
function murCalls(s: MurStub): string[][] {
  return s.calls().filter((argv) => argv[0] !== "version");
}

function row(artifact: string, storeName: string, hostPath: string): object {
  return { artifact, store: storeName, host_path: hostPath };
}

test("a missing report file reads as never-reported, with the path it looked for", async () => {
  const dir = store();
  mkdirSync(path.join(dir, "reports"));

  assert.deepEqual(await readCapsuleReport({ stateDir: dir }, SESSION), {
    state: "never-reported",
    sessionId: SESSION,
    path: path.join(dir, "reports", `${SESSION}.json`),
  });
});

test("a store directory that does not exist yet reads as never-reported", async () => {
  const dir = path.join(store(), "not-created");

  const report = await readCapsuleReport({ stateDir: dir }, SESSION);
  assert.equal(report.state, "never-reported");
  assert.equal(report.path, path.join(dir, "reports", `${SESSION}.json`));
});

test("a progress-only file reads as progress-only with its notes, count and last note time", async () => {
  const dir = store();
  const file = writeReport(dir, SESSION, PROGRESS_ONLY);

  assert.deepEqual(await readCapsuleReport({ stateDir: dir }, SESSION), {
    state: "progress-only",
    sessionId: SESSION,
    path: file,
    capsule: "report-proof-capsule",
    notes: [
      { at: new Date("2026-09-08T04:50:00.000Z"), note: "Indexed 4 of 9 crates." },
      { at: new Date("2026-09-08T04:55:00.000Z"), note: "Indexed 9 of 9 crates." },
    ],
    progressCount: 2,
    lastProgressAt: new Date("2026-09-08T04:55:00.000Z"),
  });
});

test("the slice's concluded sample reads as concluded with every field", async () => {
  const dir = store();
  const file = writeReport(dir, SESSION, CONCLUDED);

  assert.deepEqual(await readCapsuleReport({ stateDir: dir }, SESSION), {
    state: "concluded",
    sessionId: SESSION,
    path: file,
    capsule: "report-proof-capsule",
    outcome: "success",
    summary: "Ported the parser and all tests pass.",
    deliverables: [{ name: "patch", kind: "diff", uri: "out/parser.patch" }],
    notesFor: [{ stage: "review", body: "The lexer change is the risky part." }],
    reportedAt: new Date("2026-09-08T04:59:02.841Z"),
    revision: 1,
    superseded: [],
    supersededCount: 0,
    notes: [{ at: new Date("2026-09-08T04:59:02.831Z"), note: "Indexed 4 of 9 crates." }],
    progressCount: 1,
    lastProgressAt: new Date("2026-09-08T04:59:02.831Z"),
  });
});

test("a file tool-report 0.5.0 wrote reads as concluded, rejected", async () => {
  const dir = store();
  const file = writeReport(dir, TOOL_WRITTEN_SESSION, TOOL_WRITTEN);

  assert.deepEqual(await readCapsuleReport({ stateDir: dir }, TOOL_WRITTEN_SESSION), {
    state: "concluded",
    sessionId: TOOL_WRITTEN_SESSION,
    path: file,
    capsule: "report-bh-capsule",
    outcome: "rejected",
    summary: "The submitted work is unacceptable: it does not meet the brief.",
    deliverables: [],
    notesFor: [],
    reportedAt: new Date("2026-10-24T20:34:32.631Z"),
    revision: 1,
    superseded: [],
    supersededCount: 0,
    notes: [],
    progressCount: 0,
    lastProgressAt: undefined,
  });
});

test("a second verdict reads as the latest outcome with the replaced one in superseded", async () => {
  const report = (await readText(SUPERSEDED)) as CapsuleReportConcluded;

  assert.equal(report.state, "concluded");
  assert.equal(report.outcome, "rejected");
  assert.equal(report.summary, "The port drops two grammar rules.");
  assert.equal(report.revision, 2);
  assert.equal(report.supersededCount, 1);
  assert.deepEqual(report.superseded, [
    {
      outcome: "blocked",
      summary: "Waiting on the lexer crate.",
      deliverables: [],
      notesFor: [{ stage: "plan", body: "Unblock the lexer first." }],
      reportedAt: new Date("2026-09-08T05:00:00.000Z"),
    },
  ]);
});

test("a concluded file with no progress notes has lastProgressAt undefined", async () => {
  const report = (await readText(
    variant(CONCLUDED_OBJ, (o) => {
      o.progress = [];
      o.progress_count = 0;
    }),
  )) as CapsuleReportConcluded;

  assert.equal(report.state, "concluded");
  assert.deepEqual(report.notes, []);
  assert.equal(report.lastProgressAt, undefined);
});

test("lastProgressAt is the last note in file order, not the latest timestamp", async () => {
  const report = (await readText(
    variant(PROGRESS_ONLY_OBJ, (o) => {
      o.progress = [
        { at: "2026-09-08T05:00:00.000Z", note: "later clock" },
        { at: "2026-09-08T04:00:00.000Z", note: "earlier clock" },
      ];
    }),
  )) as CapsuleReportProgressOnly;

  assert.equal(report.state, "progress-only");
  assert.deepEqual(report.lastProgressAt, new Date("2026-09-08T04:00:00.000Z"));
});

test("a rejected verdict is returned as rejected and nothing in the result says success", async () => {
  const report = await readText(variant(CONCLUDED_OBJ, (o) => (o.outcome = "rejected")));

  assert.equal(report.state, "concluded");
  assert.equal((report as CapsuleReportConcluded).outcome, "rejected");
  assert.equal(Object.values(report).includes("success"), false);
});

test("a report filed under another session id is refused as foreign", async () => {
  const err = await refusal(variant(CONCLUDED_OBJ, (o) => (o.session_id = "ses_other")));

  assert.equal(err.reason, "foreign-session");
  assert.equal(err.foundSessionId, "ses_other");
  assert.equal(err.sessionId, SESSION);
  assert.equal(err.reportVersion, undefined);
  assert.ok(err.message.includes("ses_other"), err.message);
  assert.ok(err.message.includes(SESSION), err.message);
  assert.ok(err.message.includes(err.path), err.message);
  assert.ok(!err.message.includes("Ported the parser"), err.message);
});

test("a foreign file is refused before its other fields are checked", async () => {
  const err = await refusal(
    variant(CONCLUDED_OBJ, (o) => {
      o.session_id = "ses_other";
      o.deliverables = "nope";
    }),
  );

  assert.equal(err.reason, "foreign-session");
});

test("a file that is not JSON is malformed, never never-reported", async () => {
  const err = await refusal("{not json");

  assert.equal(err.reason, "malformed");
  assert.ok(err.message.includes("not JSON"), err.message);
  assert.ok(!err.message.includes("{not json"), err.message);
  assert.ok(err.cause instanceof SyntaxError);
});

test("a JSON value that is not an object is malformed", async () => {
  for (const text of ["[]", "null", '"x"']) {
    const err = await refusal(text);
    assert.equal(err.reason, "malformed", text);
  }
});

test("a missing required key is malformed and the message names it", async () => {
  const err = await refusal(variant(CONCLUDED_OBJ, (o) => delete o.progress_count));

  assert.equal(err.reason, "malformed");
  assert.ok(err.message.includes("progress_count"), err.message);
});

test("a wrongly typed nested field is malformed and the message names its path", async () => {
  const err = await refusal(variant(CONCLUDED_OBJ, (o) => (o.deliverables[0].uri = 42)));

  assert.equal(err.reason, "malformed");
  assert.ok(err.message.includes("deliverables[0].uri"), err.message);
});

test("an outcome outside the four is malformed", async () => {
  const top = await refusal(variant(CONCLUDED_OBJ, (o) => (o.outcome = "approved")));
  assert.equal(top.reason, "malformed");
  assert.ok(top.message.includes("outcome is not one of success, rejected, blocked, failed"), top.message);

  const nested = await refusal(variant(SUPERSEDED_OBJ, (o) => (o.superseded[0].outcome = "approved")));
  assert.equal(nested.reason, "malformed");
  assert.ok(nested.message.includes("superseded[0].outcome"), nested.message);
});

test("a concluded:false file with a verdict field set is malformed", async () => {
  const err = await refusal(variant(PROGRESS_ONLY_OBJ, (o) => (o.summary = "x")));

  assert.equal(err.reason, "malformed");
  assert.ok(err.message.includes("summary"), err.message);
});

test("a concluded:true file with a null outcome is malformed", async () => {
  const err = await refusal(variant(CONCLUDED_OBJ, (o) => (o.outcome = null)));

  assert.equal(err.reason, "malformed");
  assert.ok(err.message.includes("outcome"), err.message);
});

test("a progress-only file with no progress notes is malformed", async () => {
  const err = await refusal(
    variant(PROGRESS_ONLY_OBJ, (o) => {
      o.progress = [];
      o.progress_count = 0;
    }),
  );

  assert.equal(err.reason, "malformed");
  assert.ok(err.message.includes("progress"), err.message);
});

test("an unparseable timestamp is malformed", async () => {
  const err = await refusal(variant(PROGRESS_ONLY_OBJ, (o) => (o.progress[0].at = "yesterday")));

  assert.equal(err.reason, "malformed");
  assert.ok(err.message.includes("progress[0].at is not a parseable timestamp"), err.message);
});

test("a count below its list's length is malformed", async () => {
  const err = await refusal(variant(CONCLUDED_OBJ, (o) => (o.progress_count = 0)));

  assert.equal(err.reason, "malformed");
  assert.ok(err.message.includes("progress_count"), err.message);
});

test("a report_version other than 1 is unsupported-version, not malformed", async () => {
  const two = await refusal(variant(CONCLUDED_OBJ, (o) => (o.report_version = 2)));
  assert.equal(two.reason, "unsupported-version");
  assert.equal(two.reportVersion, 2);
  assert.equal(two.foundSessionId, undefined);

  const text = await refusal(variant(CONCLUDED_OBJ, (o) => (o.report_version = "1")));
  assert.equal(text.reason, "malformed");
  assert.equal(text.reportVersion, undefined);
});

test("unknown keys are ignored at every level", async () => {
  const report = await readText(
    variant(CONCLUDED_OBJ, (o) => {
      o.extra = true;
      o.deliverables[0].extra = true;
      o.progress[0].extra = true;
    }),
  );

  assert.equal(report.state, "concluded");
  assert.deepEqual((report as CapsuleReportConcluded).deliverables, [
    { name: "patch", kind: "diff", uri: "out/parser.patch" },
  ]);
});

test("a report path that cannot be read is unreadable, never never-reported", async () => {
  const asDir = store();
  mkdirSync(path.join(asDir, "reports", `${SESSION}.json`), { recursive: true });
  await assert.rejects(readCapsuleReport({ stateDir: asDir }, SESSION), (err: unknown) => {
    assert.ok(err instanceof CapsuleReportError);
    assert.equal(err.reason, "unreadable");
    assert.notEqual(err.cause, undefined);
    return true;
  });

  const reportsIsFile = store();
  writeFileSync(path.join(reportsIsFile, "reports"), "");
  await assert.rejects(readCapsuleReport({ stateDir: reportsIsFile }, SESSION), (err: unknown) => {
    assert.ok(err instanceof CapsuleReportError);
    assert.equal(err.reason, "unreadable");
    assert.equal((err.cause as { code?: string }).code, "ENOTDIR");
    return true;
  });
});

test("session ids the tool would refuse throw TypeError before anything is read", async () => {
  const dir = store();
  for (const id of ["", "../x", "a/b", "a.b", "a b", "é", "a".repeat(129), 42 as unknown as string]) {
    await assert.rejects(readCapsuleReport({ stateDir: dir }, id), TypeError, JSON.stringify(id));
  }

  for (const id of ["sess-wasm-1", "a".repeat(128)]) {
    const report = await readCapsuleReport({ stateDir: dir }, id);
    assert.equal(report.state, "never-reported", id);
  }
});

test("a relative or empty stateDir throws TypeError", async () => {
  for (const stateDir of ["state", ""]) {
    await assert.rejects(readCapsuleReport({ stateDir }, SESSION), TypeError, stateDir);
  }
});

test("readCapsuleReport rejects a mix of forms, or none, at compile time and at run time", async () => {
  const dir = store();

  // @ts-expect-error -- stateDir and manifestPath are two forms
  await assert.rejects(readCapsuleReport({ stateDir: dir, manifestPath: "/x/murmur.yaml" }, SESSION), (err: unknown) => {
    assert.ok(err instanceof TypeError);
    assert.ok(err.message.includes("exactly one of stateDir, manifestPath and capsule"), err.message);
    return true;
  });
  // @ts-expect-error -- manifestPath and capsule are two forms
  await assert.rejects(readCapsuleReport({ manifestPath: "/x/murmur.yaml", capsule: LEAD }, SESSION), TypeError);
  // @ts-expect-error -- stateDir and capsule are two forms
  await assert.rejects(readCapsuleReport({ stateDir: dir, capsule: LEAD }, SESSION), TypeError);
  // @ts-expect-error -- projectDir applies only to the capsule form
  await assert.rejects(readCapsuleReport({ manifestPath: "/x/murmur.yaml", projectDir: "/p" }, SESSION), TypeError);
  // @ts-expect-error -- projectDir applies only to the capsule form
  await assert.rejects(readCapsuleReport({ stateDir: dir, projectDir: "/p" }, SESSION), TypeError);
  // @ts-expect-error -- no form at all
  await assert.rejects(readCapsuleReport({}, SESSION), TypeError);
  assert.deepEqual(mur.calls(), []);
});

test("resolveReportStore finds the tool-report entry mur reports and returns its host path", async () => {
  const manifest = "/capsules/demo/murmur.yaml";
  mur.setStateStores(manifest, [
    row("murmur/tool-corpus", "shared-corpus", "/home/u/.murmur/state/shared-corpus"),
    row("murmur/tool-report", "report-scratch", "/home/u/.murmur/state/report-scratch"),
  ]);

  assert.deepEqual(await resolveReportStore(manifest), {
    artifact: "murmur/tool-report",
    store: "report-scratch",
    stateDir: "/home/u/.murmur/state/report-scratch",
  });
  assert.deepEqual(murCalls(mur), [["run", "--explain-scope", "--json", `--manifest=${manifest}`]]);
});

test("resolveReportStore matches a local/ install and ignores murmur-tool-report", async () => {
  const manifest = "/capsules/demo/murmur.yaml";
  mur.setStateStores(manifest, [
    row("murmur/murmur-tool-report", "old", "/home/u/.murmur/state/old"),
    row("local/tool-report", "demo", "/home/u/.murmur/state/demo"),
  ]);

  const found = await resolveReportStore(manifest);
  assert.equal(found.artifact, "local/tool-report");
  assert.equal(found.stateDir, "/home/u/.murmur/state/demo");
});

test("resolveReportStore with no tool-report store is ReportStoreNotFoundError no-report-tool", async () => {
  const manifest = "/capsules/demo/murmur.yaml";
  mur.setStateStores(manifest, [row("murmur/tool-corpus", "shared-corpus", "/home/u/.murmur/state/shared-corpus")]);
  await assert.rejects(resolveReportStore(manifest), (err: unknown) => {
    assert.ok(err instanceof ReportStoreNotFoundError);
    assert.equal(err.name, "ReportStoreNotFoundError");
    assert.equal(err.reason, "no-report-tool");
    assert.equal(err.manifestPath, manifest);
    assert.equal(err.artifact, undefined);
    assert.deepEqual(err.candidates, ["murmur/tool-corpus"]);
    assert.ok(err.message.includes(manifest), err.message);
    assert.ok(err.message.includes("murmur/tool-corpus"), err.message);
    return true;
  });

  const empty = "/capsules/bare/murmur.yaml";
  mur.setStateStores(empty, []);
  await assert.rejects(resolveReportStore(empty), (err: unknown) => {
    assert.ok(err instanceof ReportStoreNotFoundError);
    assert.equal(err.reason, "no-report-tool");
    assert.deepEqual(err.candidates, []);
    return true;
  });
});

test("resolveReportStore with two tool-report stores is ambiguous until artifact is passed", async () => {
  const manifest = "/capsules/demo/murmur.yaml";
  mur.setStateStores(manifest, [
    row("murmur/tool-report", "a", "/home/u/.murmur/state/a"),
    row("local/tool-report", "b", "/home/u/.murmur/state/b"),
  ]);

  await assert.rejects(resolveReportStore(manifest), (err: unknown) => {
    assert.ok(err instanceof ReportStoreNotFoundError);
    assert.equal(err.reason, "ambiguous");
    assert.deepEqual(err.candidates, ["murmur/tool-report", "local/tool-report"]);
    assert.ok(err.message.includes("artifact"), err.message);
    return true;
  });
  assert.deepEqual(await resolveReportStore(manifest, { artifact: "local/tool-report" }), {
    artifact: "local/tool-report",
    store: "b",
    stateDir: "/home/u/.murmur/state/b",
  });
});

test("resolveReportStore with an artifact no row names is no-report-tool", async () => {
  const manifest = "/capsules/demo/murmur.yaml";
  mur.setStateStores(manifest, [row("murmur/tool-report", "a", "/home/u/.murmur/state/a")]);

  await assert.rejects(resolveReportStore(manifest, { artifact: "local/tool-report" }), (err: unknown) => {
    assert.ok(err instanceof ReportStoreNotFoundError);
    assert.equal(err.reason, "no-report-tool");
    assert.equal(err.artifact, "local/tool-report");
    assert.deepEqual(err.candidates, ["murmur/tool-report"]);
    assert.ok(err.message.includes("local/tool-report"), err.message);
    return true;
  });
});

test("resolveReportStore surfaces mur's refusal for a missing manifest as MurListingError E-IO-001", async () => {
  await assert.rejects(resolveReportStore("/nowhere/murmur.yaml"), (err: unknown) => {
    assert.ok(err instanceof MurListingError);
    assert.equal(err.code, "E-IO-001");
    assert.equal(err.exitCode, 1);
    assert.equal(err.command, "mur run --explain-scope --json");
    return true;
  });
});

test("resolveReportStore refuses a malformed scope report", async () => {
  const notArray = stub({ stdout: JSON.stringify({ state_stores: {} }) });
  await assert.rejects(resolveReportStore("/m/murmur.yaml", { murBinary: notArray.bin }), (err: unknown) => {
    assert.ok(err instanceof MurListingError);
    assert.equal(err.exitCode, null);
    assert.ok(err.message.includes("state_stores"), err.message);
    return true;
  });

  const relative = stub({
    stdout: JSON.stringify({ state_stores: [row("murmur/tool-report", "s", "/abs/s"), row("x/y", "y", "rel/y")] }),
  });
  await assert.rejects(resolveReportStore("/m/murmur.yaml", { murBinary: relative.bin }), (err: unknown) => {
    assert.ok(err instanceof MurListingError);
    assert.equal(err.exitCode, null);
    assert.ok(err.message.includes("state_stores[1].host_path is not an absolute path"), err.message);
    return true;
  });
});

test("resolveReportStore refuses a mur that does not serve run --explain-scope --json", async () => {
  const old = stub({ servedCommands: servedWithout("mur run --explain-scope --json") });
  old.setStateStores("/m/murmur.yaml", [row("murmur/tool-report", "s", "/abs/s")]);

  await assert.rejects(resolveReportStore("/m/murmur.yaml", { murBinary: old.bin }), (err: unknown) => {
    assert.ok(err instanceof MurCommandNotServedError);
    assert.equal(err.reason, "not-in-map");
    assert.equal(err.command, "mur run --explain-scope --json");
    return true;
  });
  assert.deepEqual(murCalls(old), []);
});

/** The fixture's tool-report `state_stores` row. */
function recordedReportRow(): { artifact: string; store: string; host_path: string } {
  const rows = MUR_MAIN_EXPLAIN_SCOPE.state_stores as Array<{ artifact: string; store: string; host_path: string }>;
  const found = rows.find((r) => r.artifact === "murmur/tool-report");
  assert.ok(found, "the recorded scope has a tool-report row");
  return found;
}

/** A stub whose commands map serves `run --explain-scope --json` at schema 2, as murmur v0.9.0 to v0.15.0 do. */
function schemaTwoMur(): MurStub {
  return stub({ servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 2 } });
}

test("resolveReportStore yields the report location from mur main's recorded schema-4 document", async () => {
  const manifest = "/capsules/scope-fixture/murmur.yaml";
  mur.setScope(manifest, MUR_MAIN_EXPLAIN_SCOPE);
  const { artifact, store: storeName, host_path } = recordedReportRow();

  assert.deepEqual(await resolveReportStore(manifest), { artifact, store: storeName, stateDir: host_path });
});

test("resolveReportStore refuses a mur serving run --explain-scope --json at schema 2 as other-schema", async () => {
  const old = schemaTwoMur();
  old.setScope("/m/murmur.yaml", MUR_MAIN_EXPLAIN_SCOPE);

  await assert.rejects(resolveReportStore("/m/murmur.yaml", { murBinary: old.bin }), (err: unknown) => {
    assert.ok(err instanceof MurCommandNotServedError, String(err));
    assert.equal(err.reason, "other-schema");
    assert.equal(err.command, "mur run --explain-scope --json");
    assert.equal(err.needed, 4);
    assert.equal(err.served, 2);
    return true;
  });
  assert.deepEqual(old.calls(), [["version", "--json"]]);
});

test("resolveReportStore refuses a mur serving run --explain-scope --json at schema 3 as other-schema, needing 4", async () => {
  const old = stub({ servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 3 } });
  old.setScope("/m/murmur.yaml", MUR_MAIN_EXPLAIN_SCOPE);

  await assert.rejects(resolveReportStore("/m/murmur.yaml", { murBinary: old.bin }), (err: unknown) => {
    assert.ok(err instanceof MurCommandNotServedError, String(err));
    assert.equal(err.reason, "other-schema");
    assert.equal(err.command, "mur run --explain-scope --json");
    assert.equal(err.needed, 4);
    assert.equal(err.served, 3);
    return true;
  });
  assert.deepEqual(old.calls(), [["version", "--json"]]);
});

test("readCapsuleReport's manifest form refuses a schema-2 mur as other-schema before touching the disk", async () => {
  const old = schemaTwoMur();
  const dir = store();
  writeReport(dir, SESSION, CONCLUDED);
  old.setStateStores("/m/murmur.yaml", [row("murmur/tool-report", "s", dir)]);

  await assert.rejects(readCapsuleReport({ manifestPath: "/m/murmur.yaml", murBinary: old.bin }, SESSION), (err: unknown) => {
    assert.ok(err instanceof MurCommandNotServedError, String(err));
    assert.equal(err.reason, "other-schema");
    assert.equal(err.needed, 4);
    assert.equal(err.served, 2);
    return true;
  });
  assert.deepEqual(old.calls(), [["version", "--json"]]);
});

test("resolveReportStore reads state_stores alone: a document with no routes still resolves", async () => {
  const manifest = "/capsules/scope-fixture/murmur.yaml";
  const { routes: _routes, declared_containment: _d, achieved_containment: _a, enforcement_tier: _t, ...rest } =
    MUR_MAIN_EXPLAIN_SCOPE;
  mur.setScope(manifest, rest);
  const { artifact, store: storeName, host_path } = recordedReportRow();

  assert.deepEqual(await resolveReportStore(manifest), { artifact, store: storeName, stateDir: host_path });
});

test("readCapsuleReport with a manifestPath asks mur and then reads the session's file", async () => {
  const dir = store();
  writeReport(dir, SESSION, CONCLUDED);
  const manifest = "/capsules/demo/murmur.yaml";
  mur.setStateStores(manifest, [row("murmur/tool-report", "demo", dir)]);

  const report = await readCapsuleReport({ manifestPath: manifest }, SESSION);
  assert.equal(report.state, "concluded");
  assert.equal(report.path, path.join(dir, "reports", `${SESSION}.json`));

  const other = await readCapsuleReport({ manifestPath: manifest }, "ses_never_ran");
  assert.equal(other.state, "never-reported");
  assert.equal(other.path, path.join(dir, "reports", "ses_never_ran.json"));
});

test("readCapsuleReport with a manifestPath passes artifact and murBinary through", async () => {
  const off = stub();
  const chosen = store();
  const unchosen = store();
  writeReport(chosen, SESSION, CONCLUDED);
  writeReport(unchosen, SESSION, PROGRESS_ONLY);
  const manifest = "/capsules/demo/murmur.yaml";
  off.setStateStores(manifest, [
    row("murmur/tool-report", "a", unchosen),
    row("local/tool-report", "b", chosen),
  ]);

  const report = await readCapsuleReport(
    { manifestPath: manifest, artifact: "local/tool-report", murBinary: off.bin },
    SESSION,
  );
  assert.equal(report.state, "concluded");
  assert.equal(report.path, path.join(chosen, "reports", `${SESSION}.json`));
  assert.deepEqual(murCalls(off), [["run", "--explain-scope", "--json", `--manifest=${manifest}`]]);
  assert.deepEqual(mur.calls(), []);
});

test("an invalid session id throws before mur is run", async () => {
  mur.setStateStores("/capsules/demo/murmur.yaml", [row("murmur/tool-report", "demo", store())]);

  await assert.rejects(readCapsuleReport({ manifestPath: "/capsules/demo/murmur.yaml" }, "../x"), TypeError);
  assert.deepEqual(mur.calls(), []);
});

test("resolveReportStore's installed form asks mur by --capsule and --capsule-version and returns the same ReportStore", async () => {
  mur.setInstalledStateStores(LEAD, [
    row("murmur/tool-corpus", "shared-corpus", "/home/u/.murmur/state/shared-corpus"),
    row("murmur/tool-report", "lead", "/home/u/.murmur/state/lead"),
  ]);

  assert.deepEqual(await resolveReportStore(LEAD), {
    artifact: "murmur/tool-report",
    store: "lead",
    stateDir: "/home/u/.murmur/state/lead",
  });
  assert.deepEqual(murCalls(mur), [["run", "--explain-scope", "--json", "--capsule=local/lead", "--capsule-version=0.1.0"]]);
});

test("the installed form and the manifest form return the same ReportStore for the same rows", async () => {
  const rows = [
    row("murmur/tool-corpus", "shared-corpus", "/home/u/.murmur/state/shared-corpus"),
    row("murmur/tool-report", "lead", "/home/u/.murmur/state/lead"),
  ];
  mur.setStateStores("/capsules/lead/murmur.yaml", rows);
  mur.setInstalledStateStores(LEAD, rows);

  assert.deepEqual(await resolveReportStore(LEAD), await resolveReportStore("/capsules/lead/murmur.yaml"));
});

test("the manifest form's argv and not-found error are unchanged", async () => {
  const manifest = "/capsules/demo/murmur.yaml";
  mur.setStateStores(manifest, [row("murmur/tool-corpus", "shared-corpus", "/home/u/.murmur/state/shared-corpus")]);

  await assert.rejects(resolveReportStore(manifest), (err: unknown) => {
    assert.ok(err instanceof ReportStoreNotFoundError);
    assert.equal(err.manifestPath, manifest);
    assert.equal(err.capsule, undefined);
    assert.equal(
      err.message,
      "No report store for /capsules/demo/murmur.yaml: no tool-report entry declares capabilities.state, so this capsule has no report store. Entries that declare capabilities.state: murmur/tool-corpus.",
    );
    return true;
  });
  assert.deepEqual(murCalls(mur), [["run", "--explain-scope", "--json", `--manifest=${manifest}`]]);
});

test("projectDir is passed as --workdir after the coordinate, and mur resolves from it", async () => {
  mur.setInstalledStateStores(LEAD, [row("murmur/tool-report", "lead", "/home/u/.murmur/state/lead")], "/rosters/team");

  const found = await resolveReportStore(LEAD, { projectDir: "/rosters/team" });
  assert.equal(found.stateDir, "/home/u/.murmur/state/lead");
  assert.deepEqual(murCalls(mur), [
    ["run", "--explain-scope", "--json", "--capsule=local/lead", "--capsule-version=0.1.0", "--workdir=/rosters/team"],
  ]);

  await assert.rejects(resolveReportStore(LEAD), (err: unknown) => {
    assert.ok(err instanceof MurListingError);
    assert.equal(err.code, "E-RUN-008");
    return true;
  });
});

test("the installed form uses artifact to choose a row and never passes it to mur", async () => {
  mur.setInstalledStateStores(LEAD, [
    row("murmur/tool-report", "a", "/home/u/.murmur/state/a"),
    row("local/tool-report", "b", "/home/u/.murmur/state/b"),
  ]);

  await assert.rejects(resolveReportStore(LEAD), (err: unknown) => {
    assert.ok(err instanceof ReportStoreNotFoundError);
    assert.equal(err.reason, "ambiguous");
    return true;
  });
  const found = await resolveReportStore(LEAD, { artifact: "local/tool-report" });
  assert.equal(found.stateDir, "/home/u/.murmur/state/b");
  for (const argv of mur.calls()) assert.ok(!argv.some((arg) => arg.includes("local/tool-report")), JSON.stringify(argv));
});

test("the installed form with no tool-report store is ReportStoreNotFoundError naming the coordinate", async () => {
  mur.setInstalledStateStores(LEAD, [row("murmur/tool-corpus", "shared-corpus", "/home/u/.murmur/state/shared-corpus")]);

  await assert.rejects(resolveReportStore(LEAD), (err: unknown) => {
    assert.ok(err instanceof ReportStoreNotFoundError);
    assert.equal(err.reason, "no-report-tool");
    assert.equal(err.manifestPath, undefined);
    assert.deepEqual(err.capsule, LEAD);
    assert.notStrictEqual(err.capsule, LEAD);
    assert.deepEqual(err.candidates, ["murmur/tool-corpus"]);
    assert.ok(err.message.includes("local/lead@0.1.0"), err.message);
    assert.ok(err.message.includes("murmur/tool-corpus"), err.message);
    assert.ok(!err.message.includes("undefined"), err.message);
    return true;
  });

  mur.setInstalledStateStores(LEAD, []);
  await assert.rejects(resolveReportStore(LEAD), (err: unknown) => {
    assert.ok(err instanceof ReportStoreNotFoundError);
    assert.equal(err.reason, "no-report-tool");
    assert.deepEqual(err.candidates, []);
    return true;
  });
});

test("the installed form with two tool-report stores is ambiguous, naming the coordinate", async () => {
  mur.setInstalledStateStores(LEAD, [
    row("murmur/tool-report", "a", "/home/u/.murmur/state/a"),
    row("local/tool-report", "b", "/home/u/.murmur/state/b"),
  ]);

  await assert.rejects(resolveReportStore(LEAD), (err: unknown) => {
    assert.ok(err instanceof ReportStoreNotFoundError);
    assert.equal(err.reason, "ambiguous");
    assert.deepEqual(err.capsule, LEAD);
    assert.ok(err.message.includes("local/lead@0.1.0"), err.message);
    assert.ok(err.message.includes("artifact"), err.message);
    return true;
  });
});

test("an uninstalled coordinate passes mur's E-RUN-008 through as MurListingError", async () => {
  await assert.rejects(resolveReportStore({ name: "local/nope", version: "0.0.1" }), (err: unknown) => {
    assert.ok(err instanceof MurListingError);
    assert.equal(err.code, "E-RUN-008");
    assert.equal(err.exitCode, 1);
    assert.equal(err.command, "mur run --explain-scope --json");
    assert.ok(err.stderr.includes("is not installed"), err.stderr);
    return true;
  });
});

test("an unscoped name passes mur's E-REG-007 through as MurListingError", async () => {
  await assert.rejects(resolveReportStore({ name: "lead", version: "0.1.0" }), (err: unknown) => {
    assert.ok(err instanceof MurListingError);
    assert.equal(err.code, "E-REG-007");
    return true;
  });
});

test("the installed form refuses a mur that does not serve run --explain-scope --json before running it", async () => {
  const old = stub({ servedCommands: servedWithout("mur run --explain-scope --json") });
  old.setInstalledStateStores(LEAD, [row("murmur/tool-report", "s", "/abs/s")]);

  await assert.rejects(resolveReportStore(LEAD, { murBinary: old.bin }), (err: unknown) => {
    assert.ok(err instanceof MurCommandNotServedError);
    assert.equal(err.reason, "not-in-map");
    assert.equal(err.command, "mur run --explain-scope --json");
    return true;
  });
  assert.deepEqual(murCalls(old), []);
});

test("the installed form throws TypeError for a malformed coordinate or projectDir before mur runs", async () => {
  const malformed: unknown[] = [
    null,
    {},
    { name: "local/x" },
    { name: "", version: "0.1.0" },
    { name: "local/x", version: "" },
    { name: 1, version: "0.1.0" },
    ["local/x", "0.1.0"],
  ];
  for (const capsule of malformed) {
    await assert.rejects(resolveReportStore(capsule as unknown as InstalledCapsule), TypeError, JSON.stringify(capsule));
  }
  await assert.rejects(resolveReportStore(LEAD, { projectDir: "" }), TypeError);
  await assert.rejects(resolveReportStore({ name: "", version: "0.1.0" }), (err: unknown) => {
    assert.ok(err instanceof TypeError);
    assert.ok(err.message.includes("capsule.name"), err.message);
    return true;
  });
  await assert.rejects(resolveReportStore({ name: "local/x", version: "" }), (err: unknown) => {
    assert.ok(err instanceof TypeError);
    assert.ok(err.message.includes("capsule.version"), err.message);
    return true;
  });
  assert.deepEqual(mur.calls(), []);
});

test("projectDir on the manifest form is a compile error and a TypeError before mur runs", async () => {
  // @ts-expect-error -- projectDir applies only to an installed capsule
  await assert.rejects(resolveReportStore("/capsules/demo/murmur.yaml", { projectDir: "/p" }), TypeError);
  assert.deepEqual(mur.calls(), []);
});

test("coordinate and projectDir values that begin with a dash stay values", async () => {
  mur.setInstalledStateStores({ name: "-x/lead", version: "-1" }, [row("murmur/tool-report", "s", "/abs/s")], "-proj");

  await resolveReportStore({ name: "-x/lead", version: "-1" }, { projectDir: "-proj" });
  assert.deepEqual(murCalls(mur), [
    ["run", "--explain-scope", "--json", "--capsule=-x/lead", "--capsule-version=-1", "--workdir=-proj"],
  ]);
});

test("readCapsuleReport with a capsule asks mur and then reads the session's file", async () => {
  const dir = store();
  writeReport(dir, SESSION, CONCLUDED);
  mur.setInstalledStateStores(LEAD, [row("murmur/tool-report", "lead", dir)]);

  const report = await readCapsuleReport({ capsule: LEAD }, SESSION);
  assert.equal(report.state, "concluded");
  assert.equal(report.path, path.join(dir, "reports", `${SESSION}.json`));

  const other = await readCapsuleReport({ capsule: LEAD }, "ses_never_ran");
  assert.equal(other.state, "never-reported");
  assert.equal(other.path, path.join(dir, "reports", "ses_never_ran.json"));
});

test("readCapsuleReport with a capsule passes projectDir, artifact and murBinary through", async () => {
  const off = stub();
  const chosen = store();
  const unchosen = store();
  writeReport(chosen, SESSION, CONCLUDED);
  writeReport(unchosen, SESSION, PROGRESS_ONLY);
  off.setInstalledStateStores(
    LEAD,
    [row("murmur/tool-report", "a", unchosen), row("local/tool-report", "b", chosen)],
    "/rosters/team",
  );

  const report = await readCapsuleReport(
    { capsule: LEAD, projectDir: "/rosters/team", artifact: "local/tool-report", murBinary: off.bin },
    SESSION,
  );
  assert.equal(report.state, "concluded");
  assert.equal(report.path, path.join(chosen, "reports", `${SESSION}.json`));
  assert.deepEqual(murCalls(off), [
    ["run", "--explain-scope", "--json", "--capsule=local/lead", "--capsule-version=0.1.0", "--workdir=/rosters/team"],
  ]);
  assert.deepEqual(mur.calls(), []);
});

test("a form key set to undefined counts as absent", async () => {
  const dir = store();
  writeReport(dir, SESSION, CONCLUDED);

  const byDir = await readCapsuleReport({ stateDir: dir, manifestPath: undefined }, SESSION);
  assert.equal(byDir.state, "concluded");

  mur.setInstalledStateStores(LEAD, [row("murmur/tool-report", "lead", dir)]);
  const byCapsule = await readCapsuleReport({ capsule: LEAD, stateDir: undefined }, SESSION);
  assert.equal(byCapsule.state, "concluded");
});

test("readCapsuleReport throws TypeError for a malformed capsule before mur runs", async () => {
  await assert.rejects(readCapsuleReport({ capsule: { name: "", version: "0.1.0" } }, SESSION), TypeError);
  await assert.rejects(readCapsuleReport({ capsule: LEAD, projectDir: "" }, SESSION), TypeError);
  // @ts-expect-error -- a capsule without a version
  await assert.rejects(readCapsuleReport({ capsule: { name: "local/x" } }, SESSION), TypeError);
  assert.deepEqual(mur.calls(), []);
});
