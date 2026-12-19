import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";
import { inspect } from "node:util";

import {
  listRunningCapsules,
  listRunningFormations,
  pidAlive,
  processStartToken,
  classifyProcessState,
  capsuleReachable,
  capsuleUrl,
  stopCapsule,
} from "./registry.js";
import type { CapsuleRecord } from "./registry.js";
import { startFakeDoor } from "./fakeDoor.testsupport.js";
import { MurBinaryNotFoundError, MurCommandNotServedError, resetMurCommandsCache } from "./murBinary.js";
import { MurListingError } from "./murListing.js";
import { fullCommandsMap, murStub, NO_COMMANDS_MAP_MUR, servedWithout, type MurStub, type MurStubOptions } from "./murStub.testsupport.js";

/** What mur 0.7.0's `ps` answers `--json` with: clap's usage error. */
const PS_JSON_UNKNOWN = { exit: 2, stderr: "error: unexpected argument '--json' found\n\nUsage: mur ps [OPTIONS]\n" };

let dirs: string[] = [];
let prevPath: string | undefined;
/** The stub on PATH, whose `ps --json` each test sets. */
let mur: MurStub;

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function stub(opts?: MurStubOptions): MurStub {
  const s = murStub(opts);
  dirs.push(s.dir);
  return s;
}

function putOnPath(s: MurStub): void {
  process.env.PATH = `${s.dir}${path.delimiter}${prevPath ?? ""}`;
}

/** One capsule as `mur ps --json` prints it. */
function listedCapsule(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    session_id: "ses_abc",
    status: "running",
    url: "127.0.0.1:40551",
    pid: process.pid,
    process_start: processStartToken(process.pid) ?? "1",
    capsule_name: "demo",
    capsule_version: "0.1.0",
    workdir: "/tmp/demo",
    records_dir: "/tmp/records/ses_abc",
    outlives_launcher: true,
    started_at: "2026-01-01T00:00:00Z",
    formation_id: null,
    formation_member: null,
    formation_entry: false,
    ...overrides,
  };
}

/** One `formations[].not_listed` entry as `mur ps --json` prints it. */
function notListedEntry(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return { session_id: "ses_gone", formation_member: null, reason: "gone_without_ending", record_kept: true, ...overrides };
}

beforeEach(() => {
  resetMurCommandsCache();
  prevPath = process.env.PATH;
  mur = stub();
  putOnPath(mur);
});

afterEach(() => {
  process.env.PATH = prevPath;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("process layers", () => {
  test("a live pid whose start time cannot be read is unverified, not gone", () => {
    // The pure classification step, fed a live pid and an unreadable token directly —
    // `/proc/<pid>/stat` is always readable for an accessible pid on this host, so
    // this is the layer this test can drive without the OS's cooperation.
    const state = classifyProcessState(4242, "123", true, undefined);
    assert.deepEqual(state, { kind: "unverified", reason: "pid 4242's start time could not be read" });
  });

  test("a pid nothing holds is gone, and so is one whose start time disagrees", () => {
    assert.deepEqual(classifyProcessState(7, "1", false, undefined), { kind: "gone", reason: "no process holds pid 7" });
    assert.deepEqual(classifyProcessState(7, "1", true, "2"), {
      kind: "gone",
      reason: "pid 7 is held by a process that started at another time",
    });
    assert.deepEqual(classifyProcessState(7, "1", true, "1"), { kind: "alive" });
  });

  test("pidAlive tells this process from one that does not exist", () => {
    assert.equal(pidAlive(process.pid), true);
    assert.equal(pidAlive(0x7fffffff), false);
  });

  test("a zombie pid never reads as alive", async () => {
    const child = spawn("sh", ["-c", "exit 0"]);
    const pid = child.pid!;

    // Deliberately not waited on: the pid stays a zombie in the table until it is.
    const deadline = Date.now() + 10_000;
    while (pidAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(pidAlive(pid), false, "a zombie must not read as alive");
    child.kill();
  });

  test("processStartToken reads this process's start time, and nothing for a pid nothing holds", () => {
    if (process.platform !== "linux") return;
    assert.match(processStartToken(process.pid) ?? "", /^\d+$/);
    assert.equal(processStartToken(0x7fffffff), undefined);
  });
});

describe("listRunningCapsules", () => {
  test("asks mur ps --json and maps every documented key, camelCased, with mur's status", async () => {
    mur.setRunning([listedCapsule({ status: "unreachable", outlives_launcher: false, pid: 4242, process_start: "9123456" })]);

    const { capsules } = await listRunningCapsules();
    assert.deepEqual([...capsules.keys()], ["ses_abc"]);
    assert.deepEqual(
      { ...capsules.get("ses_abc") },
      {
        sessionId: "ses_abc",
        url: "127.0.0.1:40551",
        pid: 4242,
        processStart: "9123456",
        capsuleName: "demo",
        capsuleVersion: "0.1.0",
        workdir: "/tmp/demo",
        outlivesLauncher: false,
        startedAt: "2026-01-01T00:00:00Z",
        status: "unreachable",
        recordsDir: "/tmp/records/ses_abc",
        formationEntry: false,
      },
    );
  });

  test('formation_id and formation_member reach the record, and are absent keys (not undefined, not "") when mur prints null', async () => {
    mur.setRunning([
      listedCapsule({ session_id: "ses_c", formation_id: "frm_1", formation_member: "writer" }),
      listedCapsule({ session_id: "ses_b", formation_id: "frm_1", formation_member: null }),
      listedCapsule({ session_id: "ses_a", formation_id: "", formation_member: "" }),
    ]);

    const { capsules } = await listRunningCapsules();
    const c = capsules.get("ses_c")!;
    assert.equal(c.formationId, "frm_1");
    assert.equal(c.formationMember, "writer");
    assert.deepEqual(
      Object.keys(c).filter((key) => key.startsWith("formation")),
      ["formationEntry", "formationId", "formationMember"],
      "ordinary enumerable properties",
    );
    const b = capsules.get("ses_b")!;
    assert.equal(b.formationId, "frm_1");
    assert.equal("formationMember" in b, false);
    const a = capsules.get("ses_a")!;
    assert.equal("formationId" in a, false);
    assert.equal("formationMember" in a, false);
  });

  test("listRunningCapsules carries mur's unconfined on each record", async () => {
    mur.setRunning([listedCapsule({ session_id: "ses_b", unconfined: true }), listedCapsule({ session_id: "ses_a", unconfined: false })]);

    const { capsules } = await listRunningCapsules();
    assert.equal(capsules.get("ses_b")!.unconfined, true);
    assert.equal(capsules.get("ses_a")!.unconfined, false);
  });

  test("listRunningCapsules leaves unconfined absent when mur prints no unconfined key", async () => {
    mur.setRunning([listedCapsule()]);

    const { capsules } = await listRunningCapsules();
    assert.equal("unconfined" in capsules.get("ses_abc")!, false);
  });

  test("listRunningCapsules rejects a non-boolean unconfined naming capsules[0].unconfined", async () => {
    mur.setRunning([listedCapsule({ unconfined: null })]);

    await assert.rejects(
      () => listRunningCapsules(),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError, String(err));
        assert.ok(err.message.includes("capsules[0].unconfined"), err.message);
        return true;
      },
    );
  });

  test("keeps every capsule mur lists, running and unreachable alike, in mur's order, without probing any door", async () => {
    // Port 1 is closed: a probe would find nothing there, so a listing that probed
    // would disagree with mur.
    mur.setRunning([
      listedCapsule({ session_id: "ses_3", url: "127.0.0.1:1", status: "running" }),
      listedCapsule({ session_id: "ses_2", url: "127.0.0.1:1", status: "unreachable", pid: 0x7fffffff }),
      listedCapsule({ session_id: "ses_1", url: "127.0.0.1:1", status: "running" }),
    ]);

    const { capsules } = await listRunningCapsules();
    assert.deepEqual(
      [...capsules.values()].map((c) => [c.sessionId, c.status]),
      [
        ["ses_3", "running"],
        ["ses_2", "unreachable"],
        ["ses_1", "running"],
      ],
    );
  });

  test("ignores keys it does not know", async () => {
    mur.setRunning([listedCapsule({ future: { nested: 1 }, door_token: "tok_should_not_be_read" })], { future: true });

    const { capsules } = await listRunningCapsules();
    const found = capsules.get("ses_abc")!;
    assert.equal("future" in found, false);
    assert.equal(found.doorToken, undefined, "a door token comes from mur token alone");
  });

  test("listRunningCapsules lists a doorless script capsule with url null", async () => {
    mur.setRunning([listedCapsule({ session_id: "ses_door" }), listedCapsule({ session_id: "ses_script", url: null })]);
    mur.setToken("ses_door", "tok_door");

    const { capsules } = await listRunningCapsules();
    assert.deepEqual([...capsules.keys()], ["ses_door", "ses_script"]);
    assert.equal(capsules.get("ses_door")!.url, "127.0.0.1:40551");
    assert.equal(capsules.get("ses_door")!.doorToken, "tok_door");
    const doorless = capsules.get("ses_script")!;
    assert.equal(doorless.url, null);
    assert.equal(doorless.doorToken, undefined, "mur token answers E-RUN-048 for a doorless session");
    assert.ok(
      mur.calls().some((argv) => argv[0] === "token" && argv[1] === "ses_script"),
      "mur token was asked for the doorless session",
    );
  });

  test("listRunningCapsules refuses a url that is neither a string nor null", async () => {
    mur.setRunning([listedCapsule({ url: 5 })]);
    await assert.rejects(
      () => listRunningCapsules(),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError, String(err));
        assert.equal(err.command, "mur ps --json");
        assert.match(err.message, /printed no mur ps --json output: /);
        assert.ok(err.message.includes("capsules[0].url is neither a string nor null"), err.message);
        return true;
      },
    );
  });

  test("a missing or mistyped key, or an unknown status, rejects with MurListingError naming it and returns nothing", async () => {
    const missingUrl = listedCapsule();
    delete missingUrl.url;
    const missingFormation = listedCapsule();
    delete missingFormation.formation_member;
    const cases: Array<[unknown, RegExp]> = [
      [{ capsules: [listedCapsule(), missingUrl] }, /capsules\[1\]\.url is neither a string nor null/],
      [{ capsules: [listedCapsule({ pid: "1" })] }, /capsules\[0\]\.pid is not a number/],
      [{ capsules: [listedCapsule({ outlives_launcher: "yes" })] }, /capsules\[0\]\.outlives_launcher is not a boolean/],
      [{ capsules: [listedCapsule({ records_dir: null })] }, /capsules\[0\]\.records_dir is not a string/],
      [
        { capsules: [listedCapsule(), listedCapsule(), listedCapsule({ status: "starting" })] },
        /capsules\[2\]\.status is "starting", not "running" or "unreachable"/,
      ],
      [{ capsules: [missingFormation] }, /capsules\[0\]\.formation_member is neither a string nor null/],
      [{ capsules: [listedCapsule({ formation_id: 3 })] }, /capsules\[0\]\.formation_id is neither a string nor null/],
      [{ capsules: "none" }, /`capsules` is not an array/],
      [{ capsules: [7] }, /capsules\[0\] is not an object/],
    ];
    for (const [printed, named] of cases) {
      const s = stub({ commands: { ps: { stdout: JSON.stringify(printed) } } });
      await assert.rejects(
        () => listRunningCapsules({ murBinary: s.bin }),
        (err: unknown) => {
          assert.ok(err instanceof MurListingError, String(named));
          assert.equal(err.command, "mur ps --json");
          assert.equal(err.exitCode, null);
          assert.match(err.message, /printed no mur ps --json output: /);
          assert.match(err.message, named);
          return true;
        },
      );
      assert.equal(s.calls().filter((argv) => argv[0] === "token").length, 0, "a token was asked for a refused listing");
    }
  });

  test("formation_entry reaches the record as formationEntry, true on the entry member and false elsewhere", async () => {
    mur.setRunning([
      listedCapsule({ session_id: "ses_3", formation_id: "frm_1", formation_member: "lead", formation_entry: true }),
      listedCapsule({ session_id: "ses_2", formation_id: "frm_1", formation_member: "worker", formation_entry: false }),
      listedCapsule({ session_id: "ses_1", formation_entry: false }),
    ]);

    const { capsules } = await listRunningCapsules();
    const entries = ["ses_3", "ses_2", "ses_1"].map((id) => capsules.get(id)!.formationEntry);
    for (const entry of entries) assert.equal(typeof entry, "boolean");
    assert.deepEqual(entries, [true, false, false]);
  });

  test("a capsule missing formation_entry rejects with MurListingError naming it", async () => {
    const capsule = listedCapsule();
    delete capsule.formation_entry;
    mur.setRunning([capsule]);

    for (const list of [listRunningCapsules, listRunningFormations]) {
      await assert.rejects(
        () => list(),
        (err: unknown) => {
          assert.ok(err instanceof MurListingError);
          assert.ok(err.message.includes("capsules[0].formation_entry is not a boolean"), err.message);
          return true;
        },
      );
    }
    assert.equal(mur.calls().filter((argv) => argv[0] === "token").length, 0, "a token was asked for a refused listing");
  });

  test("a non-boolean formation_entry rejects naming it", async () => {
    for (const formationEntry of ["true", null]) {
      mur.setRunning([listedCapsule({ formation_entry: formationEntry })]);
      await assert.rejects(
        () => listRunningCapsules(),
        (err: unknown) => {
          assert.ok(err instanceof MurListingError, String(formationEntry));
          assert.ok(err.message.includes("capsules[0].formation_entry is not a boolean"), err.message);
          return true;
        },
      );
    }
  });

  test("formation_entry true on a capsule in no formation rejects from both listing calls", async () => {
    for (const formationId of [null, ""]) {
      mur.setRunning([listedCapsule({ formation_id: formationId, formation_entry: true })]);
      for (const list of [listRunningCapsules, listRunningFormations]) {
        await assert.rejects(
          () => list(),
          (err: unknown) => {
            assert.ok(err instanceof MurListingError, `${JSON.stringify(formationId)}: ${list.name}`);
            assert.ok(err.message.includes("capsules[0].formation_entry is true for a capsule in no formation"), err.message);
            return true;
          },
        );
      }
    }
  });

  test("calls only ps --json and one token per capsule", async () => {
    mur.setRunning([listedCapsule({ session_id: "ses_2" }), listedCapsule({ session_id: "ses_1" })]);
    await listRunningCapsules();

    const [version, ...calls] = mur.calls();
    assert.deepEqual(version, ["version", "--json"]);
    assert.deepEqual(calls[0], ["ps", "--json"]);
    assert.deepEqual(
      calls
        .slice(1)
        .map((argv) => argv.join(" "))
        .sort(),
      ["token ses_1", "token ses_2"],
    );
  });

  test("listRunningCapsules refuses a mur whose map lacks ps --json with MurCommandNotServedError, running nothing else", async () => {
    const lacking = stub({ servedCommands: servedWithout("mur ps --json") });
    putOnPath(lacking);
    await assert.rejects(
      () => listRunningCapsules(),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.command, "mur ps --json");
        assert.equal(err.reason, "not-in-map");
        assert.equal(err.needed, 1);
        assert.equal(err.served, undefined);
        assert.equal(err.binary, lacking.bin);
        return true;
      },
    );
    assert.deepEqual(lacking.calls(), [["version", "--json"]]);
  });

  test("listRunningCapsules refuses a mur whose map lacks token before running ps --json", async () => {
    const lacking = stub({ servedCommands: servedWithout("mur token") });
    putOnPath(lacking);
    await assert.rejects(
      () => listRunningCapsules(),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.command, "mur token");
        assert.equal(err.reason, "not-in-map");
        assert.equal(err.needed, 1);
        assert.equal(err.served, undefined);
        return true;
      },
    );
    assert.equal(lacking.calls().filter((argv) => argv[0] === "ps").length, 0, "ps ran");
  });

  test("listRunningCapsules refuses a mur with no commands map before running ps --json", async () => {
    const old = stub(NO_COMMANDS_MAP_MUR);
    putOnPath(old);
    await assert.rejects(
      () => listRunningCapsules(),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.command, "mur ps --json");
        assert.equal(err.reason, "no-commands-map");
        assert.equal(err.needed, 1);
        assert.equal(err.served, undefined);
        return true;
      },
    );
    assert.deepEqual(old.calls(), [["version", "--json"]]);
  });

  test("listRunningCapsules refuses a mur serving ps --json at another schema as other-schema, carrying needed 1 and served 2", async () => {
    const other = stub({ servedCommands: { ...fullCommandsMap(), "ps --json": 2 } });
    putOnPath(other);
    await assert.rejects(
      () => listRunningCapsules(),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.command, "mur ps --json");
        assert.equal(err.reason, "other-schema");
        assert.equal(err.needed, 1);
        assert.equal(err.served, 2);
        assert.equal(err.binary, other.bin);
        return true;
      },
    );
    assert.deepEqual(other.calls(), [["version", "--json"]]);

    const served = stub({ servedCommands: { ...fullCommandsMap(), "ps --json": 1 } });
    putOnPath(served);
    assert.equal((await listRunningCapsules()).capsules.size, 0);
    assert.ok(served.calls().some((argv) => argv[0] === "ps"), "ps ran");
  });

  test("a ps --json that exits 2 rejects with MurListingError with exit 2 and mur's stderr", async () => {
    putOnPath(stub({ commands: { ps: PS_JSON_UNKNOWN } }));
    await assert.rejects(
      () => listRunningCapsules(),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError);
        assert.equal(err.command, "mur ps --json");
        assert.equal(err.exitCode, 2);
        assert.ok(err.stderr.includes("unexpected argument '--json'"), err.stderr);
        return true;
      },
    );
  });

  test("E-RUN-028 rejects with MurListingError carrying that code", async () => {
    putOnPath(stub({ commands: { ps: { exit: 1, stderr: "error[E-RUN-028]: cannot list the running records\n" } } }));
    await assert.rejects(
      () => listRunningCapsules(),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError);
        assert.equal(err.code, "E-RUN-028");
        assert.equal(err.exitCode, 1);
        assert.equal(err.command, "mur ps --json");
        return true;
      },
    );
  });

  test("uses options.murBinary; without it, the first mur on $PATH", async () => {
    const passed = stub();
    passed.setRunning([listedCapsule({ session_id: "ses_passed" })]);
    mur.setRunning([listedCapsule({ session_id: "ses_onpath" })]);

    assert.deepEqual([...(await listRunningCapsules({ murBinary: passed.bin })).capsules.keys()], ["ses_passed"]);
    assert.deepEqual(mur.calls(), []);
    assert.deepEqual([...(await listRunningCapsules()).capsules.keys()], ["ses_onpath"]);
  });

  test("rejects with MurBinaryNotFoundError when there is no mur at all", async () => {
    process.env.PATH = scratchDir("sdk-registry-nopath-");
    await assert.rejects(() => listRunningCapsules(), MurBinaryNotFoundError);
    const missing = path.join(scratchDir("sdk-registry-missing-"), "mur");
    await assert.rejects(
      () => listRunningCapsules({ murBinary: missing }),
      (err: unknown) => err instanceof MurBinaryNotFoundError && err.binary === missing,
    );
  });
});

describe("listRunningFormations", () => {
  const FRM = "frm_" + "a".repeat(32);
  const OTHER = "frm_" + "b".repeat(32);

  test("three members, two on one capsule, and a standalone: one formation of three by roster name, one standalone", async () => {
    mur.setRunning([
      listedCapsule({ session_id: "ses_4", capsule_name: "solo" }),
      listedCapsule({ session_id: "ses_3", capsule_name: "writer", formation_id: FRM, formation_member: "writer-b" }),
      listedCapsule({ session_id: "ses_2", capsule_name: "writer", formation_id: FRM, formation_member: "writer-a" }),
      listedCapsule({ session_id: "ses_1", capsule_name: "editor", formation_id: FRM, formation_member: "editor", status: "unreachable" }),
    ]);

    const { formations, standalone } = await listRunningFormations();
    assert.equal(formations.length, 1);
    assert.equal(formations[0].formationId, FRM);
    assert.deepEqual(
      formations[0].members.map((m) => [m.sessionId, m.capsuleName, m.formationMember, m.status]),
      [
        ["ses_3", "writer", "writer-b", "running"],
        ["ses_2", "writer", "writer-a", "running"],
        ["ses_1", "editor", "editor", "unreachable"],
      ],
    );
    assert.deepEqual(
      standalone.map((c) => c.sessionId),
      ["ses_4"],
    );
    assert.equal("formationId" in standalone[0], false);
  });

  test("listRunningFormations accepts a listing holding a doorless capsule", async () => {
    mur.setRunning([
      listedCapsule({ session_id: "ses_3", capsule_name: "script", url: null }),
      listedCapsule({ session_id: "ses_2", capsule_name: "writer", formation_id: FRM, formation_member: "writer", url: null }),
      listedCapsule({ session_id: "ses_1", capsule_name: "lead", formation_id: FRM, formation_member: "lead", formation_entry: true }),
    ]);

    const { formations, standalone } = await listRunningFormations();
    assert.equal(formations.length, 1);
    assert.deepEqual(
      formations[0].members.map((m) => [m.sessionId, m.url]),
      [
        ["ses_2", null],
        ["ses_1", "127.0.0.1:40551"],
      ],
    );
    assert.deepEqual(
      standalone.map((c) => [c.sessionId, c.url]),
      [["ses_3", null]],
    );
  });

  test("without formation_member every member is listed with its roster name absent, still grouped", async () => {
    mur.setRunning([
      listedCapsule({ session_id: "ses_3", formation_id: FRM }),
      listedCapsule({ session_id: "ses_2", formation_id: FRM }),
      listedCapsule({ session_id: "ses_1", formation_id: FRM }),
    ]);

    const { formations, standalone } = await listRunningFormations();
    assert.deepEqual(
      formations.map((f) => [f.formationId, f.members.map((m) => m.sessionId)]),
      [[FRM, ["ses_3", "ses_2", "ses_1"]]],
    );
    for (const member of formations[0].members) assert.equal("formationMember" in member, false);
    assert.deepEqual(standalone, []);
  });

  test("members and standalone keep mur's order; formations are ordered by their newest member, descending", async () => {
    mur.setRunning([
      listedCapsule({ session_id: "ses_6", formation_id: OTHER }),
      listedCapsule({ session_id: "ses_5" }),
      listedCapsule({ session_id: "ses_4", formation_id: FRM }),
      listedCapsule({ session_id: "ses_3", formation_id: OTHER }),
      listedCapsule({ session_id: "ses_2" }),
      listedCapsule({ session_id: "ses_1", formation_id: FRM }),
    ]);

    const { formations, standalone } = await listRunningFormations();
    assert.deepEqual(
      formations.map((f) => [f.formationId, f.members.map((m) => m.sessionId)]),
      [
        [OTHER, ["ses_6", "ses_3"]],
        [FRM, ["ses_4", "ses_1"]],
      ],
    );
    assert.deepEqual(
      standalone.map((c) => c.sessionId),
      ["ses_5", "ses_2"],
    );
  });

  test("a member's door token comes from mur token, non-enumerable, as in listRunningCapsules", async () => {
    mur.setRunning([listedCapsule({ session_id: "ses_1", formation_id: FRM, formation_member: "writer" })]);
    mur.setToken("ses_1", "tok-member");

    const { formations } = await listRunningFormations();
    const [member] = formations[0].members;
    assert.equal(member.doorToken, "tok-member");
    assert.equal(Object.keys(member).includes("doorToken"), false);
  });

  test("calls ps --json exactly once per call, and one token per capsule", async () => {
    mur.setRunning([
      listedCapsule({ session_id: "ses_2", formation_id: FRM }),
      listedCapsule({ session_id: "ses_1" }),
    ]);

    await listRunningFormations();
    await listRunningFormations();
    const calls = mur.calls().map((argv) => argv.join(" "));
    assert.deepEqual(calls.filter((c) => c === "version --json"), ["version --json"], "the commands map is read once per binary");
    assert.equal(calls.filter((c) => c === "ps --json").length, 2);
    assert.deepEqual(calls.filter((c) => c.startsWith("token ")).sort(), ["token ses_1", "token ses_1", "token ses_2", "token ses_2"]);
  });

  test("an empty machine lists nothing", async () => {
    assert.deepEqual(await listRunningFormations(), { formations: [], standalone: [] });
    mur.setRunningFormations([]);
    assert.deepEqual(await listRunningFormations(), { formations: [], standalone: [] });
  });

  test("listRunningCapsules and listRunningFormations keep the same capsules", async () => {
    mur.setRunning([
      listedCapsule({ session_id: "ses_3", formation_id: FRM, formation_member: "writer" }),
      listedCapsule({ session_id: "ses_2" }),
      listedCapsule({ session_id: "ses_1", formation_id: FRM }),
    ]);

    const { capsules } = await listRunningCapsules();
    const { formations, standalone } = await listRunningFormations();
    const grouped = [...formations.flatMap((f) => f.members), ...standalone].map((c) => ({ ...c }));
    assert.deepEqual(
      grouped.sort((a, b) => (a.sessionId < b.sessionId ? 1 : -1)),
      [...capsules.values()].map((c) => ({ ...c })),
    );
  });

  test("listRunningFormations refuses a mur whose map lacks ps --json the same way", async () => {
    const lacking = stub({ servedCommands: servedWithout("mur ps --json") });
    putOnPath(lacking);
    await assert.rejects(
      () => listRunningFormations(),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.command, "mur ps --json");
        assert.equal(err.reason, "not-in-map");
        assert.equal(err.needed, 1);
        assert.equal(err.served, undefined);
        assert.equal(err.binary, lacking.bin);
        return true;
      },
    );
    assert.deepEqual(lacking.calls(), [["version", "--json"]]);
  });

  test("listRunningFormations refuses a mur serving ps --json at another schema as other-schema, carrying needed 1 and served 2", async () => {
    const other = stub({ servedCommands: { ...fullCommandsMap(), "ps --json": 2 } });
    putOnPath(other);
    await assert.rejects(
      () => listRunningFormations(),
      (err: unknown) => {
        assert.ok(err instanceof MurCommandNotServedError);
        assert.equal(err.command, "mur ps --json");
        assert.equal(err.reason, "other-schema");
        assert.equal(err.needed, 1);
        assert.equal(err.served, 2);
        assert.equal(err.binary, other.bin);
        return true;
      },
    );
    assert.deepEqual(other.calls(), [["version", "--json"]]);

    const served = stub({ servedCommands: { ...fullCommandsMap(), "ps --json": 1 } });
    putOnPath(served);
    assert.deepEqual(await listRunningFormations(), { formations: [], standalone: [] });
    assert.ok(served.calls().some((argv) => argv[0] === "ps"), "ps ran");
  });

  test("a ps --json that exits 2 rejects with MurListingError with exit 2 and mur's stderr, from listRunningFormations", async () => {
    putOnPath(stub({ commands: { ps: PS_JSON_UNKNOWN } }));
    await assert.rejects(
      () => listRunningFormations(),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError);
        assert.equal(err.command, "mur ps --json");
        assert.equal(err.exitCode, 2);
        assert.ok(err.stderr.includes("unexpected argument '--json'"), err.stderr);
        return true;
      },
    );
  });

  test("uses options.murBinary", async () => {
    const passed = stub();
    passed.setRunning([listedCapsule({ session_id: "ses_passed", formation_id: FRM })]);

    const { formations } = await listRunningFormations({ murBinary: passed.bin });
    assert.deepEqual(formations[0].members.map((m) => m.sessionId), ["ses_passed"]);
    assert.deepEqual(mur.calls(), []);
  });

  test("a member that ended and one gone without ending are both in notListed by roster name, with mur's counts", async () => {
    mur.setRunningFormations([listedCapsule({ session_id: "ses_3", formation_id: FRM, formation_member: "lead" })], {
      [FRM]: {
        notListed: [
          notListedEntry({ session_id: "ses_1", formation_member: "reviewer", reason: "ended", record_kept: false }),
          notListedEntry({ session_id: "ses_2", formation_member: "worker", reason: "gone_without_ending", record_kept: true }),
        ],
        searchedRoots: 2,
      },
    });

    const { formations } = await listRunningFormations();
    assert.deepEqual(formations[0].notListed, {
      ended: 1,
      goneWithoutEnding: 1,
      members: [
        { sessionId: "ses_2", formationMember: "worker", reason: "gone_without_ending", recordKept: true },
        { sessionId: "ses_1", formationMember: "reviewer", reason: "ended", recordKept: false },
      ],
      searchedRoots: 2,
      unreadableRoots: 0,
    });
    assert.deepEqual(
      formations[0].members.map((m) => m.sessionId),
      ["ses_3"],
    );
  });

  test("a mur that prints no formations key leaves notListed absent on every formation", async () => {
    mur.setRunning([
      listedCapsule({ session_id: "ses_3", formation_id: OTHER }),
      listedCapsule({ session_id: "ses_2" }),
      listedCapsule({ session_id: "ses_1", formation_id: FRM }),
    ]);

    const { formations } = await listRunningFormations();
    assert.equal(formations.length, 2);
    for (const formation of formations) {
      assert.equal("notListed" in formation, false);
      assert.equal("entryMember" in formation, false);
      assert.deepEqual(Object.keys(formation), ["formationId", "members"]);
    }
  });

  test("a formations entry reporting nothing missing gives zero counts, distinct from absent", async () => {
    mur.setRunningFormations([listedCapsule({ session_id: "ses_1", formation_id: FRM, formation_member: "lead" })]);

    const { formations } = await listRunningFormations();
    assert.equal("notListed" in formations[0], true);
    assert.deepEqual(formations[0].notListed, { ended: 0, goneWithoutEnding: 0, members: [], searchedRoots: 1, unreadableRoots: 0 });
  });

  test("a not-listed member mur cannot name has no formationMember key", async () => {
    mur.setRunningFormations([listedCapsule({ session_id: "ses_3", formation_id: FRM, formation_member: "lead" })], {
      [FRM]: {
        notListed: [
          notListedEntry({ session_id: "ses_child", formation_member: null }),
          notListedEntry({ session_id: "ses_blank", formation_member: "" }),
        ],
      },
    });

    const { formations } = await listRunningFormations();
    const members = formations[0].notListed?.members ?? [];
    assert.deepEqual(
      members.map((m) => m.sessionId),
      ["ses_child", "ses_blank"],
    );
    for (const m of members) assert.equal("formationMember" in m, false);
  });

  test("notListed is matched to its formation by formation_id, not by position", async () => {
    mur.setRunning(
      [
        listedCapsule({ session_id: "ses_4", formation_id: OTHER }),
        listedCapsule({ session_id: "ses_3" }),
        listedCapsule({ session_id: "ses_2", formation_id: FRM }),
      ],
      {
        formations: [
          {
            formation_id: FRM,
            entry_member: null,
            listed: 1,
            ended: 1,
            gone_without_ending: 0,
            not_listed: [notListedEntry({ session_id: "ses_1", formation_member: "reviewer", reason: "ended", record_kept: false })],
            searched_roots: 1,
            unreadable_roots: 0,
          },
          {
            formation_id: OTHER,
            entry_member: null,
            listed: 1,
            ended: 0,
            gone_without_ending: 0,
            not_listed: [],
            searched_roots: 1,
            unreadable_roots: 0,
          },
        ],
      },
    );

    const { formations } = await listRunningFormations();
    assert.deepEqual(
      formations.map((f) => f.formationId),
      [OTHER, FRM],
    );
    assert.deepEqual(formations[0].notListed?.members, []);
    assert.equal(formations[1].notListed?.members[0].sessionId, "ses_1");
  });

  test("several formations each get their own notListed", async () => {
    const DROPPED = "frm_" + "c".repeat(32);
    mur.setRunningFormations(
      [
        listedCapsule({ session_id: "ses_4", formation_id: FRM, formation_member: "lead" }),
        listedCapsule({ session_id: "ses_3", formation_id: OTHER, formation_member: "lead" }),
        listedCapsule({ session_id: "ses_2", formation_id: FRM, formation_member: "worker" }),
      ],
      {
        [OTHER]: { notListed: [notListedEntry({ session_id: "ses_1", formation_member: "worker" })] },
        [FRM]: {},
        [DROPPED]: { notListed: [notListedEntry({ session_id: "ses_0", reason: "ended", record_kept: false })] },
      },
    );

    const { formations } = await listRunningFormations();
    assert.deepEqual(
      formations.map((f) => [f.formationId, f.members.length, f.notListed?.ended, f.notListed?.goneWithoutEnding, f.notListed?.members.map((m) => m.sessionId)]),
      [
        [FRM, 2, 0, 0, []],
        [OTHER, 1, 0, 1, ["ses_1"]],
      ],
    );
  });

  test("a malformed formations key rejects with MurListingError naming it, before any mur token, and names no token", async () => {
    const valid = (): Record<string, unknown> => ({
      formation_id: FRM,
      entry_member: null,
      listed: 1,
      ended: 0,
      gone_without_ending: 0,
      not_listed: [],
      searched_roots: 1,
      unreadable_roots: 0,
    });
    const entry = (overrides: Record<string, unknown>): Record<string, unknown> => ({ ...valid(), ...overrides });
    const noSearchedRoots = valid();
    delete noSearchedRoots.searched_roots;
    const noEntryMember = valid();
    delete noEntryMember.entry_member;
    const cases: Array<{ name: string; formations: unknown; fragment: string }> = [
      { name: "null", formations: null, fragment: "`formations` is not an array" },
      { name: "object", formations: {}, fragment: "`formations` is not an array" },
      { name: "entry not an object", formations: [42], fragment: "formations[0] is not an object" },
      { name: "formation_id not a string", formations: [entry({ formation_id: 7 })], fragment: "formations[0].formation_id is not a string" },
      { name: "repeated id", formations: [valid(), valid()], fragment: `formations[1].formation_id repeats ${FRM}` },
      {
        name: "id no capsule carries",
        formations: [valid(), entry({ formation_id: OTHER })],
        fragment: `formations[1].formation_id is ${OTHER}, which no entry of capsules carries`,
      },
      { name: "listed negative", formations: [entry({ listed: -1 })], fragment: "formations[0].listed is not a non-negative integer" },
      { name: "listed fractional", formations: [entry({ listed: 1.5 })], fragment: "formations[0].listed is not a non-negative integer" },
      { name: "ended a string", formations: [entry({ ended: "0" })], fragment: "formations[0].ended is not a non-negative integer" },
      { name: "searched_roots missing", formations: [noSearchedRoots], fragment: "formations[0].searched_roots is not a non-negative integer" },
      {
        name: "unreadable_roots null",
        formations: [entry({ unreadable_roots: null })],
        fragment: "formations[0].unreadable_roots is not a non-negative integer",
      },
      { name: "not_listed not an array", formations: [entry({ not_listed: null })], fragment: "formations[0].not_listed is not an array" },
      { name: "not_listed entry not an object", formations: [entry({ not_listed: [3] })], fragment: "formations[0].not_listed[0] is not an object" },
      {
        name: "session_id not a string",
        formations: [entry({ not_listed: [notListedEntry({ session_id: 1 })], gone_without_ending: 1 })],
        fragment: "formations[0].not_listed[0].session_id is not a string",
      },
      {
        name: "formation_member a number",
        formations: [entry({ not_listed: [notListedEntry({ formation_member: 5 })], gone_without_ending: 1 })],
        fragment: "formations[0].not_listed[0].formation_member is neither a string nor null",
      },
      {
        name: "unknown reason",
        formations: [entry({ not_listed: [notListedEntry({ reason: "gone" })] })],
        fragment: 'formations[0].not_listed[0].reason is "gone", not "ended" or "gone_without_ending"',
      },
      {
        name: "record_kept a string",
        formations: [entry({ not_listed: [notListedEntry({ record_kept: "yes" })], gone_without_ending: 1 })],
        fragment: "formations[0].not_listed[0].record_kept is not a boolean",
      },
      {
        name: "ended disagrees",
        formations: [entry({ ended: 1, not_listed: [] })],
        fragment: 'formations[0].ended is 1, but not_listed has 0 with reason "ended"',
      },
      {
        name: "gone disagrees",
        formations: [entry({ not_listed: [notListedEntry()], gone_without_ending: 0 })],
        fragment: 'formations[0].gone_without_ending is 0, but not_listed has 1 with reason "gone_without_ending"',
      },
      { name: "listed disagrees", formations: [entry({ listed: 2 })], fragment: `formations[0].listed is 2, but 1 entries of capsules carry ${FRM}` },
      { name: "formation without entry", formations: [], fragment: `\`formations\` has no entry for ${FRM}, which capsules carries` },
      { name: "entry_member missing", formations: [noEntryMember], fragment: "formations[0].entry_member is neither a string nor null" },
      { name: "entry_member a number", formations: [entry({ entry_member: 3 })], fragment: "formations[0].entry_member is neither a string nor null" },
    ];
    for (const { name, formations, fragment } of cases) {
      const s = stub();
      s.setRunning([listedCapsule({ session_id: "ses_1", formation_id: FRM })], { formations });
      s.setToken("ses_1", "tok-secret-f39b");
      await assert.rejects(
        () => listRunningFormations({ murBinary: s.bin }),
        (err: unknown) => {
          assert.ok(err instanceof MurListingError, name);
          assert.equal(err.exitCode, null, name);
          assert.equal(err.command, "mur ps --json", name);
          assert.ok(err.message.includes(fragment), `${name}: ${err.message}`);
          assert.ok(!err.message.includes("tok-secret-f39b"), name);
          return true;
        },
      );
      assert.equal(s.calls().filter((argv) => argv[0] === "token").length, 0, `${name}: a token was asked for a refused listing`);
    }
  });

  test("a listing with an entry member gives entryMember its roster name, and formationEntry marks the door", async () => {
    mur.setRunningFormations([
      listedCapsule({ session_id: "ses_3", formation_id: FRM, formation_member: "worker", formation_entry: false }),
      listedCapsule({ session_id: "ses_2", formation_id: FRM, formation_member: "lead", formation_entry: true }),
      listedCapsule({ session_id: "ses_1" }),
    ]);

    const { formations, standalone } = await listRunningFormations();
    assert.equal(formations[0].entryMember, "lead");
    assert.equal(formations[0].members.find((m) => m.formationEntry)?.sessionId, "ses_2");
    assert.equal(standalone[0].formationEntry, false);
    assert.deepEqual(Object.keys(formations[0]), ["formationId", "members", "entryMember", "notListed"]);
  });

  test("entry_member null leaves entryMember absent while notListed is present", async () => {
    mur.setRunningFormations([listedCapsule({ session_id: "ses_1", formation_id: FRM, formation_member: "worker", formation_entry: false })]);

    const { formations } = await listRunningFormations();
    assert.equal("entryMember" in formations[0], false);
    assert.equal("notListed" in formations[0], true);
  });

  test('entry_member "" leaves entryMember absent', async () => {
    mur.setRunningFormations([listedCapsule({ session_id: "ses_1", formation_id: FRM, formation_entry: false })], {
      [FRM]: { entryMember: "" },
    });

    const { formations } = await listRunningFormations();
    assert.equal("entryMember" in formations[0], false);
  });

  test("entry_member naming a gone member that no listed capsule is, is surfaced as printed", async () => {
    mur.setRunningFormations([listedCapsule({ session_id: "ses_1", formation_id: FRM, formation_member: "worker", formation_entry: false })], {
      [FRM]: { entryMember: "lead", notListed: [notListedEntry({ session_id: "ses_0", formation_member: "lead" })] },
    });

    const { formations } = await listRunningFormations();
    assert.equal(formations[0].entryMember, "lead");
    assert.equal(formations[0].members.some((m) => m.formationEntry), false);
  });

  test("a formations entry missing entry_member rejects naming it, before any mur token, and listRunningCapsules resolves", async () => {
    const s = stub();
    const entry = {
      formation_id: FRM,
      listed: 1,
      ended: 0,
      gone_without_ending: 0,
      not_listed: [],
      searched_roots: 1,
      unreadable_roots: 0,
    };
    s.setRunning([listedCapsule({ session_id: "ses_1", formation_id: FRM })], { formations: [entry] });
    s.setToken("ses_1", "tok-secret-e71c");

    await assert.rejects(
      () => listRunningFormations({ murBinary: s.bin }),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError);
        assert.equal(err.exitCode, null);
        assert.equal(err.command, "mur ps --json");
        assert.ok(err.message.includes("formations[0].entry_member is neither a string nor null"), err.message);
        assert.ok(!err.message.includes("tok-secret-e71c"));
        return true;
      },
    );
    assert.equal(s.calls().filter((argv) => argv[0] === "token").length, 0, "a token was asked for a refused listing");
    const { capsules } = await listRunningCapsules({ murBinary: s.bin });
    assert.deepEqual([...capsules.keys()], ["ses_1"]);
  });

  test("two listed entry members in one formation reject from listRunningFormations, naming no roster name", async () => {
    mur.setRunningFormations([
      listedCapsule({ session_id: "ses_2", formation_id: FRM, formation_member: "lead-q7", formation_entry: true }),
      listedCapsule({ session_id: "ses_1", formation_id: FRM, formation_member: "lead-k3", formation_entry: true }),
    ]);

    await assert.rejects(
      () => listRunningFormations(),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError);
        assert.ok(err.message.includes(`formations[0]: 2 entries of capsules carrying ${FRM} say they are its entry member`), err.message);
        assert.ok(!err.message.includes("lead-q7"), err.message);
        assert.ok(!err.message.includes("lead-k3"), err.message);
        return true;
      },
    );
    assert.equal(mur.calls().filter((argv) => argv[0] === "token").length, 0, "a token was asked for a refused listing");
    const { capsules } = await listRunningCapsules();
    assert.deepEqual([...capsules.keys()], ["ses_2", "ses_1"]);
  });

  test("an entry_member that disagrees with the listed entry member rejects, naming no roster name", async () => {
    const cases: Array<{ formationMember: string | null; entryMember: string; names: string[] }> = [
      { formationMember: "planner-q7", entryMember: "drafter-k3", names: ["planner-q7", "drafter-k3"] },
      { formationMember: null, entryMember: "planner-q7", names: ["planner-q7"] },
    ];
    for (const { formationMember, entryMember, names } of cases) {
      const s = stub();
      s.setRunningFormations(
        [listedCapsule({ session_id: "ses_1", formation_id: FRM, formation_member: formationMember, formation_entry: true })],
        { [FRM]: { entryMember } },
      );
      await assert.rejects(
        () => listRunningFormations({ murBinary: s.bin }),
        (err: unknown) => {
          assert.ok(err instanceof MurListingError, entryMember);
          assert.ok(
            err.message.includes(`formations[0].entry_member disagrees with the entry of capsules that is ${FRM}'s entry member`),
            err.message,
          );
          for (const name of names) assert.ok(!err.message.includes(name), err.message);
          return true;
        },
      );
      assert.equal(s.calls().filter((argv) => argv[0] === "token").length, 0, "a token was asked for a refused listing");
    }
  });

  test("a listed entry member with no roster name and entry_member null agree", async () => {
    mur.setRunningFormations([listedCapsule({ session_id: "ses_1", formation_id: FRM, formation_member: null, formation_entry: true })]);

    const { formations } = await listRunningFormations();
    assert.equal("entryMember" in formations[0], false);
    assert.equal(formations[0].members[0].formationEntry, true);
  });

  test("listRunningCapsules ignores formations, malformed or not", async () => {
    const capsule = listedCapsule({ session_id: "ses_1", formation_id: FRM });
    mur.setRunning([capsule], { formations: null });
    const malformed = await listRunningCapsules();
    assert.deepEqual([...malformed.capsules.keys()], ["ses_1"]);

    mur.setRunningFormations([capsule]);
    const withFormations = await listRunningCapsules();
    mur.setRunning([capsule]);
    const without = await listRunningCapsules();
    assert.deepEqual(
      [...withFormations.capsules.values()].map((c) => ({ ...c })),
      [...without.capsules.values()].map((c) => ({ ...c })),
    );
    assert.deepEqual(
      [...malformed.capsules.values()].map((c) => ({ ...c })),
      [...without.capsules.values()].map((c) => ({ ...c })),
    );
  });
});

describe("capsuleUrl", () => {
  test("gives a record's bare host:port a scheme, and leaves one that has it alone", () => {
    // `new URL("localhost:33363")` parses rather than throws, reading `localhost:` as
    // the scheme — so a schemeless address reaches connect() as a URL it rejects.
    assert.equal(capsuleUrl("localhost:33363"), "http://localhost:33363");
    assert.equal(capsuleUrl("127.0.0.1:40551"), "http://127.0.0.1:40551");
    assert.equal(capsuleUrl("http://127.0.0.1:40551"), "http://127.0.0.1:40551");
    assert.equal(capsuleUrl("https://capsule.example:443"), "https://capsule.example:443");
  });
});

describe("capsuleReachable", () => {
  test("asks the capsule itself and compares the session_id it names", async () => {
    const r = { sessionId: "ses_abc", url: "127.0.0.1:40551" } as CapsuleRecord;
    const answers = (async () => ({ ok: true, json: async () => ({ session_id: "ses_abc" }) })) as unknown as typeof fetch;
    const wrongSession = (async () => ({ ok: true, json: async () => ({ session_id: "ses_other" }) })) as unknown as typeof fetch;
    const refuses = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    assert.equal(await capsuleReachable(r, answers), true);
    assert.equal(await capsuleReachable(r, wrongSession), false);
    assert.equal(await capsuleReachable(r, refuses), false);
  });

  test("capsuleReachable is false for a record with no door, and asks nothing", async () => {
    const r = { sessionId: "ses_script", url: null } as CapsuleRecord;
    const asked: unknown[] = [];
    const recorder = (async (...args: unknown[]) => {
      asked.push(args);
      throw new Error("a doorless record must not be probed");
    }) as unknown as typeof fetch;

    assert.equal(await capsuleReachable(r, recorder), false);
    assert.equal(asked.length, 0);
  });
});

describe("stopCapsule", () => {
  test("ends a process this one did not spawn", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
    child.unref();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(pidAlive(child.pid!), true, "the stand-in is running");

    const processStart = processStartToken(child.pid!)!;
    await stopCapsule({ pid: child.pid!, processStart }, 5000);
    assert.equal(pidAlive(child.pid!), false);
  });

  test("stopping something already gone is not an error", async () => {
    await stopCapsule({ pid: 0x7fffffff, processStart: "42" }, 1000);
  });

  test("does not signal a pid whose recorded start time no longer matches", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
    child.unref();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(pidAlive(child.pid!), true);

    await stopCapsule({ pid: child.pid!, processStart: "not-this-process" }, 300);
    assert.equal(pidAlive(child.pid!), true, "a mismatched start time must never be signalled");
    process.kill(child.pid!, "SIGKILL");
  });

  test("stopCapsule signals a door-confirmed capsule despite an unreadable start time", async () => {
    // Ignores SIGTERM so the wait loop reliably times out and the SIGKILL path — the
    // one that actually exercises the second, post-grace signal decision — runs
    // deterministically, rather than racing the kernel to see whether SIGTERM alone
    // finished the process first.
    // The child reports once its handler is installed: a SIGTERM that lands earlier
    // kills it outright, which a fixed sleep cannot rule out on a busy host.
    const child = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => {}, 60000)"],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    child.unref();
    await new Promise((resolve) => child.stdout!.once("data", resolve));
    child.stdout!.destroy();
    assert.equal(pidAlive(child.pid!), true);

    const answers = (async () => ({ ok: true, json: async () => ({ session_id: "ses_x" }) })) as unknown as typeof fetch;

    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    let outcome: Awaited<ReturnType<typeof stopCapsule>>;
    try {
      outcome = await stopCapsule(
        { pid: child.pid!, processStart: "irrelevant", sessionId: "ses_x", url: "127.0.0.1:1" },
        200,
        answers,
      );
    } finally {
      Object.defineProperty(process, "platform", original);
    }

    assert.deepEqual(outcome, { kind: "signalled" });
    // SIGKILL was sent, but the kernel reaping it into a dead state is not instant —
    // poll briefly rather than racing it right after `stopCapsule` returns.
    const deadline = Date.now() + 2000;
    while (pidAlive(child.pid!) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(pidAlive(child.pid!), false);
  });

  test("stopCapsule refuses, and says why, instead of silently doing nothing, when an unreadable start time gets no door confirmation", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
    child.unref();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(pidAlive(child.pid!), true);

    const answersOther = (async () => ({ ok: true, json: async () => ({ session_id: "ses_other" }) })) as unknown as typeof fetch;

    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    let outcome: Awaited<ReturnType<typeof stopCapsule>>;
    try {
      outcome = await stopCapsule(
        { pid: child.pid!, processStart: "irrelevant", sessionId: "ses_x", url: "127.0.0.1:1" },
        300,
        answersOther,
      );
    } finally {
      Object.defineProperty(process, "platform", original);
    }

    assert.equal(outcome.kind, "refused");
    assert.ok((outcome as { reason: string }).reason.length > 0);
    assert.equal(pidAlive(child.pid!), true, "nothing must be signalled when the door does not confirm");
    process.kill(child.pid!, "SIGKILL");
  });

  test("stopCapsule with url null and an unverified start time refuses without a probe", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
    child.unref();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(pidAlive(child.pid!), true);

    const asked: unknown[] = [];
    const recorder = (async (...args: unknown[]) => {
      asked.push(args);
      throw new Error("a doorless record must not be probed");
    }) as unknown as typeof fetch;

    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    let doorless: Awaited<ReturnType<typeof stopCapsule>>;
    let noAddress: Awaited<ReturnType<typeof stopCapsule>>;
    try {
      doorless = await stopCapsule({ pid: child.pid!, processStart: "irrelevant", sessionId: "ses_script", url: null }, 300, recorder);
      noAddress = await stopCapsule({ pid: child.pid!, processStart: "irrelevant", sessionId: "ses_script" }, 300, recorder);
    } finally {
      Object.defineProperty(process, "platform", original);
    }

    assert.equal(doorless.kind, "refused");
    assert.deepEqual(doorless, noAddress, "url null refuses exactly as an absent url does");
    assert.ok(!(doorless as { reason: string }).reason.includes("the capsule at"), "the reason names no door");
    assert.equal(asked.length, 0);
    assert.equal(pidAlive(child.pid!), true);
    process.kill(child.pid!, "SIGKILL");
  });

  test("stopCapsule refuses an unreadable start time when no door address was given", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
    child.unref();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(pidAlive(child.pid!), true);

    const processStart = processStartToken(child.pid!)!;

    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    let outcome: Awaited<ReturnType<typeof stopCapsule>>;
    try {
      outcome = await stopCapsule({ pid: child.pid!, processStart }, 300);
    } finally {
      Object.defineProperty(process, "platform", original);
    }

    assert.equal(outcome.kind, "refused");
    assert.ok((outcome as { reason: string }).reason.length > 0);
    assert.equal(pidAlive(child.pid!), true);
    process.kill(child.pid!, "SIGKILL");
  });
});

describe("capsuleReachable with a v1.0 card", () => {
  test("is true for a v1.0 card naming the record's session", async () => {
    const r = { sessionId: "ses_abc", url: "127.0.0.1:40551" } as CapsuleRecord;
    const card = {
      capabilities: {
        extensions: [{ uri: "https://murmur.dev/ext/a2a/v1#murmur-capsule-v1", params: { sessionId: "ses_abc" } }],
      },
    };
    const answers = (async () => ({ ok: true, json: async () => card })) as unknown as typeof fetch;
    assert.equal(await capsuleReachable(r, answers), true);
  });
});

const TOKEN = "tok_9f3aSECRETc41e";
const WRONG = "tok_WRONGd00d7e57";
const DOOR_SESSION = "ses_door";

/** A child that ignores SIGTERM, reporting once its handler is installed. */
async function stubbornChild(): Promise<ReturnType<typeof spawn>> {
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => {}, 60000)"],
    { detached: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  child.unref();
  await new Promise((resolve) => child.stdout!.once("data", resolve));
  child.stdout!.destroy();
  return child;
}

/** Runs `fn` with `process.platform` reading "darwin", so layer 2 cannot read a start time. */
async function asDarwin<T>(fn: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

describe("a record's door token", () => {
  /** The record `listRunningCapsules` gives for one capsule `mur ps --json` lists, with `token` from `mur token`. */
  async function listedRecord(overrides: Partial<Record<string, unknown>>, token: string | undefined): Promise<CapsuleRecord> {
    const sessionId = (overrides.session_id as string | undefined) ?? "ses_abc";
    mur.setRunning([listedCapsule(overrides)]);
    mur.setToken(sessionId, token);
    const found = (await listRunningCapsules()).capsules.get(sessionId);
    assert.ok(found, "the capsule was not listed");
    return found;
  }

  test("doorToken comes from mur token <session_id> and is non-enumerable", async () => {
    const found = await listedRecord({}, TOKEN);
    assert.equal(found.doorToken === TOKEN, true, "doorToken is not what mur token printed");
    const descriptor = Object.getOwnPropertyDescriptor(found, "doorToken")!;
    assert.equal(descriptor.enumerable, false);
    assert.equal(descriptor.writable, false);
    assert.equal(descriptor.configurable, false);
    assert.ok(mur.calls().some((argv) => argv.join(" ") === "token ses_abc"));
  });

  test("a public door (E-RUN-048) leaves doorToken absent and the capsule listed", async () => {
    const found = await listedRecord({}, undefined);
    assert.equal(found.doorToken, undefined);
    assert.equal("doorToken" in found, false);
    assert.ok(mur.calls().some((argv) => argv.join(" ") === "token ses_abc"));
  });

  test("a session that ended between the listing and mur token (E-RUN-022) is listed without a token", async () => {
    putOnPath(
      stub({
        commands: {
          ps: { stdout: JSON.stringify({ capsules: [listedCapsule({ session_id: "ses_ended" })] }) },
          token: { exit: 1, stderr: "error[E-RUN-022]: no running session matches ses_ended\n" },
        },
      }),
    );
    const { capsules } = await listRunningCapsules();
    const found = capsules.get("ses_ended");
    assert.ok(found, "the capsule was dropped");
    assert.equal("doorToken" in found, false);
  });

  test("any other mur token failure rejects with MurListingError, whose message does not contain any token", async () => {
    const ps = { stdout: JSON.stringify({ capsules: [listedCapsule()] }) };
    for (const token of [
      { exit: 1, stdout: TOKEN + "\n", stderr: "error[E-RUN-049]: no credential named operator\n" },
      { exit: 0, stdout: "  \n" },
    ]) {
      const s = stub({ commands: { ps, token } });
      await assert.rejects(
        () => listRunningCapsules({ murBinary: s.bin }),
        (err: unknown) => {
          assert.ok(err instanceof MurListingError);
          assert.equal(err.command, "mur token");
          assert.equal(err.message.includes(TOKEN), false, "the message holds a token");
          assert.equal(String(err.stack).includes(TOKEN), false, "the stack holds a token");
          return true;
        },
      );
    }
    const usage = stub({ commands: { ps, token: { exit: 2, stderr: "error: unexpected argument found\n" } } });
    await assert.rejects(
      () => listRunningCapsules({ murBinary: usage.bin }),
      (err: unknown) =>
        err instanceof MurListingError &&
        err.command === "mur token" &&
        err.exitCode === 2,
    );
  });

  test("doorToken never shows when a record is inspected or serialised", async () => {
    const found = await listedRecord({}, TOKEN);
    assert.equal(JSON.stringify(found).includes(TOKEN), false, "JSON.stringify of the record holds the token");
    assert.equal(inspect(found).includes(TOKEN), false, "util.inspect of the record holds the token");
    assert.equal(Object.keys(found).includes("doorToken"), false);
    assert.equal(Object.keys(found).join().includes(TOKEN), false, "Object.keys of the record holds the token");
  });

  test("capsuleReachable presents the record's token to the extended card", async () => {
    const door = await startFakeDoor({ token: TOKEN, sessionId: DOOR_SESSION });
    try {
      const found = await listedRecord({ session_id: DOOR_SESSION, url: door.hostPort }, TOKEN);
      assert.equal(door.requests.length, 0, "the listing asked the door");
      assert.equal(await capsuleReachable(found), true);
      assert.equal(door.requests.length, 1);
      assert.equal(door.requests[0].rpcMethod, "GetExtendedAgentCard");
      assert.equal(door.requests[0].authorization === "Bearer " + TOKEN, true, "GetExtendedAgentCard did not carry the bearer token");
      assert.equal(door.requests.some((r) => r.httpMethod === "GET"), false);
    } finally {
      await door.close();
    }
  });

  test("a record holding a wrong token reads unreachable, never live", async () => {
    const door = await startFakeDoor({ token: TOKEN, sessionId: DOOR_SESSION });
    try {
      const found = await listedRecord({ session_id: DOOR_SESSION, url: door.hostPort }, WRONG);
      assert.equal(await capsuleReachable(found), false);
    } finally {
      await door.close();
    }
  });

  test("a record holding a token whose door is public reads unreachable", async () => {
    const door = await startFakeDoor({ token: undefined, sessionId: DOOR_SESSION });
    try {
      const found = await listedRecord({ session_id: DOOR_SESSION, url: door.hostPort }, TOKEN);
      assert.equal(await capsuleReachable(found), false);
      assert.equal(door.requests.some((r) => r.rpcMethod === "GetExtendedAgentCard"), true);
    } finally {
      await door.close();
    }
  });

  test("stopCapsule's door confirmation presents the record's token", async () => {
    const door = await startFakeDoor({ token: TOKEN, sessionId: DOOR_SESSION });
    const child = await stubbornChild();
    try {
      assert.equal(pidAlive(child.pid!), true);
      const outcome = await asDarwin(() =>
        stopCapsule(
          { pid: child.pid!, processStart: "irrelevant", sessionId: DOOR_SESSION, url: door.hostPort, doorToken: TOKEN },
          200,
        ),
      );
      assert.deepEqual(outcome, { kind: "signalled" });
      const probes = door.requests.filter((r) => r.rpcMethod === "GetExtendedAgentCard");
      assert.ok(probes.length >= 1);
      for (const r of probes) {
        assert.equal(r.authorization === "Bearer " + TOKEN, true, "the door probe did not carry the bearer token");
      }
      const deadline = Date.now() + 2000;
      while (pidAlive(child.pid!) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(pidAlive(child.pid!), false);
    } finally {
      try {
        process.kill(child.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
      await door.close();
    }
  });

  test("stopCapsule refuses, naming the refused token's status but not its value", async () => {
    const door = await startFakeDoor({ token: TOKEN, sessionId: DOOR_SESSION });
    const child = await stubbornChild();
    try {
      const outcome = await asDarwin(() =>
        stopCapsule(
          { pid: child.pid!, processStart: "irrelevant", sessionId: DOOR_SESSION, url: door.hostPort, doorToken: WRONG },
          200,
        ),
      );
      assert.equal(outcome.kind, "refused");
      const reason = outcome.kind === "refused" ? outcome.reason : "";
      assert.equal(reason.includes("refused the record's door token (HTTP 401)"), true, "the reason does not name the refusal");
      assert.equal(reason.includes(WRONG), false, "the reason holds the token");
      assert.equal(pidAlive(child.pid!), true);
    } finally {
      try {
        process.kill(child.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
      await door.close();
    }
  });
});
