import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MurBinaryNotFoundError, MurCommandNotServedError, type MurCommand } from "./murBinary.js";
import {
  listMurSessions,
  murJsonObject,
  MurListingError,
  runMur,
  runMurSync,
  type ListedSession,
  type MurOutput,
} from "./murListing.js";
import { murStub, type MurStubOptions } from "./murStub.testsupport.js";

/** What every command of a mur without `trace list` answers: clap's usage error, exit 2. */
const UNRECOGNIZED_LIST: MurStubOptions = {
  exit: 2,
  stderr: "error: unrecognized subcommand 'list'\n\nUsage: mur trace <COMMAND>\n",
};

let prevHome: string | undefined;
let home: string;
let scratch: string[] = [];

function stub(opts?: MurStubOptions) {
  const s = murStub(opts);
  scratch.push(s.dir);
  return s;
}

beforeEach(() => {
  prevHome = process.env.HOME;
  home = mkdtempSync(path.join(tmpdir(), "sdk-listing-home-"));
  scratch.push(home);
  process.env.HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
});

type Runner = (binary: string, workdir: string) => Promise<ListedSession[]>;


async function mapsTheFourKeys(run: Runner): Promise<void> {
  const s = stub();
  const W = path.join(home, "proj", "workdir");
  s.setListing(W, [
    {
      session_id: "ses_new",
      records_dir: path.join(home, "listed", "ses_new"),
      started_at: "2026-10-17T09:12:44.123Z",
      context_id: "ctx_new",
      running: true,
    },
    {
      session_id: "ses_old",
      records_dir: path.join(home, "listed", "ses_old"),
      started_at: "2026-10-16T08:00:00.000Z",
      context_id: "ctx_old",
      running: false,
    },
  ]);

  const listed = await run(s.bin, W);
  assert.deepEqual(s.calls(), [["trace", "list", `--workdir=${W}`, "--json"]]);
  assert.deepEqual(listed, [
    {
      sessionId: "ses_new",
      recordsDir: path.join(home, "listed", "ses_new"),
      startedAt: new Date("2026-10-17T09:12:44.123Z"),
      contextId: "ctx_new",
    },
    {
      sessionId: "ses_old",
      recordsDir: path.join(home, "listed", "ses_old"),
      startedAt: new Date("2026-10-16T08:00:00.000Z"),
      contextId: "ctx_old",
    },
  ]);
  assert.ok(listed[0].startedAt instanceof Date);
}

async function rejectsAUsageError(run: Runner): Promise<void> {
  const stderr = "error: unexpected argument '--frobnicate' found\n\nUsage: mur trace list [OPTIONS]\n";
  const s = stub({ exit: 2, stderr });
  await assert.rejects(
    () => run(s.bin, home),
    (err: unknown) => {
      assert.ok(!(err instanceof MurCommandNotServedError));
      assert.ok(err instanceof MurListingError);
      assert.equal(err.command, "mur trace list --json");
      assert.equal(err.exitCode, 2);
      assert.equal(err.stderr, stderr.trim());
      assert.ok(err.message.includes("exit 2"), err.message);
      assert.ok(err.message.includes("unexpected argument '--frobnicate' found"), err.message);
      assert.equal(err.code, undefined);
      return true;
    },
  );
}

async function rejectsARefusal(run: Runner): Promise<void> {
  const s = stub({ exit: 1, stderr: "error[E-IO-004]: HOME is not set\n" });
  await assert.rejects(
    () => run(s.bin, home),
    (err: unknown) => {
      assert.ok(err instanceof MurListingError);
      assert.equal(err.name, "MurListingError");
      assert.equal(err.binary, s.bin);
      assert.equal(err.command, "mur trace list --json");
      assert.equal(err.code, "E-IO-004");
      assert.equal(err.exitCode, 1);
      assert.equal(err.stderr, "error[E-IO-004]: HOME is not set");
      assert.ok(err.message.includes("error[E-IO-004]: HOME is not set"));
      assert.ok(err.message.includes("exit 1"));
      assert.ok(err.message.startsWith("`mur trace list --json` failed"));
      return true;
    },
  );
}

async function rejectsNotAListing(run: Runner, stdout: string): Promise<void> {
  const s = stub({ stdout });
  await assert.rejects(
    () => run(s.bin, home),
    (err: unknown) => {
      assert.ok(err instanceof MurListingError, stdout);
      assert.equal(err.exitCode, null);
      assert.match(err.message, /printed no mur trace list --json output/);
      assert.ok(err.message.includes("exit none"));
      return true;
    },
  );
}

test("listMurSessions runs trace list --workdir=<workdir> --json and maps the four keys it reads", async () => {
  await mapsTheFourKeys(listMurSessions);
});

test("listMurSessions passes a relative workdir through unchanged", async () => {
  const s = stub();
  await listMurSessions(s.bin, "proj/./workdir");
  assert.deepEqual(s.calls(), [["trace", "list", "--workdir=proj/./workdir", "--json"]]);
});

test("listMurSessions ignores keys it does not know", async () => {
  const s = stub({
    stdout: JSON.stringify({
      future: 1,
      sessions: [
        { session_id: "ses_a", records_dir: "/a/ses_a", started_at: null, context_id: "ctx_a", future: 1 },
      ],
    }),
  });
  assert.deepEqual(await listMurSessions(s.bin, home), [
    { sessionId: "ses_a", recordsDir: "/a/ses_a", startedAt: undefined, contextId: "ctx_a" },
  ]);
});

test("listMurSessions maps null started_at and context_id to undefined", async () => {
  const s = stub();
  s.setListing(home, [
    { session_id: "ses_a", records_dir: "/a/ses_a", started_at: null, context_id: null, running: false },
    { session_id: "ses_b", records_dir: "/a/ses_b", started_at: "not a date", context_id: "", running: false },
  ]);
  const listed = await listMurSessions(s.bin, home);
  assert.deepEqual(
    listed.map((entry) => [entry.startedAt, entry.contextId]),
    [
      [undefined, undefined],
      [undefined, undefined],
    ],
  );
});

test("listMurSessions reports exit 2 from a new enough mur as MurListingError with mur's stderr", async () => {
  await rejectsAUsageError(listMurSessions);
});

test("listMurSessions rejects a refusal with MurListingError carrying mur's code and stderr", async () => {
  await rejectsARefusal(listMurSessions);
});

test("listMurSessions rejects output that is not the listing with MurListingError", async () => {
  for (const stdout of [
    "not json",
    `{"sessions":"x"}`,
    `{"sessions":[{"session_id":1,"records_dir":"/a","started_at":null,"context_id":null}]}`,
  ]) {
    await rejectsNotAListing(listMurSessions, stdout);
  }
});

test("listMurSessions rejects a binary that cannot be spawned with MurBinaryNotFoundError", async () => {
  const missing = path.join(home, "no", "such", "mur");
  await assert.rejects(
    () => listMurSessions(missing, home),
    (err: unknown) => {
      assert.ok(err instanceof MurBinaryNotFoundError);
      assert.equal(err.binary, missing);
      return true;
    },
  );
});

type RunAny = (binary: string, command: MurCommand, args: readonly string[]) => Promise<MurOutput>;

const MUR_RUNNERS: Array<[string, RunAny]> = [
  ["runMur", runMur],
  ["runMurSync", async (binary, command, args) => runMurSync(binary, command, args)],
];

/** Every command the SDK runs, each with argv the stub serves. */
const COMMANDS: Array<[MurCommand, string[]]> = [
  ["mur trace list --json", ["trace", "list", "--workdir=/w", "--json"]],
  ["mur ps --json", ["ps", "--json"]],
  ["mur conversation show --json", ["conversation", "show", "--json", "--", "ctx_a"]],
  ["mur trace rm --json", ["trace", "rm", "ses_a", "--json"]],
  ["mur token", ["token", "ses_a"]],
];

/** The five outcomes `classify` tells apart, each checked through `run`. */
async function classifiesTheFiveOutcomes(run: RunAny): Promise<void> {
  const ok = stub({ stdout: `{"capsules":[]}` });
  const out = await run(ok.bin, "mur ps --json", ["ps", "--json", "--odd", "-- x"]);
  assert.equal(out.stdout, `{"capsules":[]}`);
  assert.deepEqual(ok.calls(), [["ps", "--json", "--odd", "-- x"]]);

  const old = stub(UNRECOGNIZED_LIST);
  await assert.rejects(
    () => run(old.bin, "mur trace rm --json", ["trace", "rm", "ses_a", "--json"]),
    (err: unknown) => {
      assert.ok(err instanceof MurListingError);
      assert.equal(err.command, "mur trace rm --json");
      assert.equal(err.exitCode, 2);
      assert.ok(err.stderr.includes("unrecognized subcommand"), err.stderr);
      return true;
    },
  );

  const refuses = stub({ exit: 1, stderr: "error[E-RUN-028]: cannot list the running records\n" });
  await assert.rejects(
    () => run(refuses.bin, "mur ps --json", ["ps", "--json"]),
    (err: unknown) => {
      assert.ok(err instanceof MurListingError);
      assert.equal(err.command, "mur ps --json");
      assert.equal(err.exitCode, 1);
      assert.equal(err.code, "E-RUN-028");
      assert.equal(err.stderr, "error[E-RUN-028]: cannot list the running records");
      return true;
    },
  );

  const missing = path.join(home, "no", "such", "mur");
  await assert.rejects(
    () => run(missing, "mur token", ["token", "ses_a"]),
    (err: unknown) => {
      assert.ok(err instanceof MurBinaryNotFoundError);
      assert.equal(err.binary, missing);
      return true;
    },
  );

  const garbled = stub({ stdout: "[1, 2]" });
  const printed = await run(garbled.bin, "mur ps --json", ["ps", "--json"]);
  assert.throws(
    () => murJsonObject(garbled.bin, "mur ps --json", printed),
    (err: unknown) => {
      assert.ok(err instanceof MurListingError);
      assert.equal(err.exitCode, null);
      assert.equal(err.command, "mur ps --json");
      return true;
    },
  );
}

test("runMur resolves stdout and stderr on exit 0 and passes argv through unchanged", async () => {
  const s = stub({ commands: { ps: { exit: 0, stdout: `{"capsules":[]}`, stderr: "skipped: ses_old\n" } } });
  const args = ["ps", "--json", "--weird=a b", ""];
  const out = await runMur(s.bin, "mur ps --json", args);
  assert.deepEqual(out, { stdout: `{"capsules":[]}`, stderr: "skipped: ses_old\n" });
  assert.deepEqual(s.calls(), [args]);
});

test("an exit 2 is MurListingError carrying mur's stderr, for every command", async () => {
  const stderr = "error: unrecognized subcommand\n";
  const s = stub({ exit: 2, stderr });
  for (const [command, args] of COMMANDS) {
    await assert.rejects(
      () => runMur(s.bin, command, args),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError, command);
        assert.equal(err.binary, s.bin);
        assert.equal(err.command, command);
        assert.equal(err.exitCode, 2);
        assert.equal(err.stderr, stderr.trim());
        assert.ok(err.message.includes(stderr.trim()), err.message);
        return true;
      },
    );
  }
  assert.ok(!s.calls().some((argv) => argv[0] === "version" || argv[0] === "--version"), "runMur runs nothing but the command");
});

test("runMurSync reports an exit 2 as MurListingError without reading version --json", () => {
  const stderr = "error: unrecognized subcommand 'rm'\n";
  const s = stub({ exit: 2, stderr });
  for (const [command, args] of COMMANDS) {
    assert.throws(
      () => runMurSync(s.bin, command, args),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError, command);
        assert.equal(err.command, command);
        assert.equal(err.exitCode, 2);
        assert.equal(err.stderr, stderr.trim());
        return true;
      },
    );
  }
  assert.ok(!s.calls().some((argv) => argv[0] === "version" || argv[0] === "--version"), "runMurSync runs nothing but the command");
});

test("any other non-zero exit is MurListingError carrying the command, exit code, E- code and stderr", async () => {
  const s = stub({ exit: 3, stderr: "warning: first\nerror[E-CNV-002]: in two stores\nerror[E-IO-003]: later\n" });
  await assert.rejects(
    () => runMur(s.bin, "mur conversation show --json", ["conversation", "show", "--json", "--", "ctx_a"]),
    (err: unknown) => {
      assert.ok(err instanceof MurListingError);
      assert.equal(err.command, "mur conversation show --json");
      assert.equal(err.exitCode, 3);
      assert.equal(err.code, "E-CNV-002");
      assert.equal(err.stderr, "warning: first\nerror[E-CNV-002]: in two stores\nerror[E-IO-003]: later");
      assert.ok(err.message.startsWith("`mur conversation show --json` failed"));
      assert.ok(err.message.includes("exit 3"));
      return true;
    },
  );
});

test("exit 0 with stdout that is not a JSON object is MurListingError with exitCode null, naming the command", async () => {
  for (const stdout of ["not json", "[]", "null", "42"]) {
    const s = stub({ stdout });
    const output = await runMur(s.bin, "mur trace rm --json", ["trace", "rm", "ses_a", "--json"]);
    assert.throws(
      () => murJsonObject(s.bin, "mur trace rm --json", output),
      (err: unknown) => {
        assert.ok(err instanceof MurListingError, stdout);
        assert.equal(err.exitCode, null);
        assert.equal(err.command, "mur trace rm --json");
        assert.match(err.message, /printed no mur trace rm --json output/);
        assert.ok(err.message.includes("exit none"));
        return true;
      },
    );
  }
});

test("a binary that cannot be spawned is MurBinaryNotFoundError, from runMur and runMurSync alike", async () => {
  const missing = path.join(home, "no", "such", "mur");
  for (const [name, run] of MUR_RUNNERS) {
    await assert.rejects(
      () => run(missing, "mur ps --json", ["ps", "--json"]),
      (err: unknown) => {
        assert.ok(err instanceof MurBinaryNotFoundError, name);
        assert.equal(err.binary, missing);
        return true;
      },
    );
  }
});

test("runMurSync classifies exactly as runMur does", async () => {
  for (const [, run] of MUR_RUNNERS) await classifiesTheFiveOutcomes(run);
});

test("the stub mur refuses --workdir -rel with exit 2, as clap does", () => {
  const s = stub();
  const result = spawnSync(s.bin, ["trace", "list", "--workdir", "-rel", "--json"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unexpected argument '-r' found/);
});

for (const [name, run] of [["listMurSessions", listMurSessions]] as const) {
  test(`${name} lists the sessions of a workdir named -rel`, async () => {
    const s = stub();
    s.setListing("-rel", [
      {
        session_id: "ses_dash",
        records_dir: path.join(home, "listed", "ses_dash"),
        started_at: "2026-10-17T09:12:44.123Z",
        context_id: "ctx_dash",
      },
    ]);
    const listed = await run(s.bin, "-rel");
    assert.deepEqual(s.calls(), [["trace", "list", "--workdir=-rel", "--json"]]);
    assert.deepEqual(listed, [
      {
        sessionId: "ses_dash",
        recordsDir: path.join(home, "listed", "ses_dash"),
        startedAt: new Date("2026-10-17T09:12:44.123Z"),
        contextId: "ctx_dash",
      },
    ]);
  });
}

const distMurListing = fileURLToPath(new URL("./murListing.js", import.meta.url));

for (const [name, call] of [
  ["listMurSessions", "await m.listMurSessions(bin, \"w\")"],
  ["runMurSync", "m.runMurSync(bin, \"mur trace list --json\", [\"trace\", \"list\", \"--workdir=w\", \"--json\"])"],
] as const) {
  test(`${name} keeps mur's stderr off this process's stderr`, () => {
    const s = stub(UNRECOGNIZED_LIST);
    const script = `
      import(${JSON.stringify(distMurListing)}).then(async (m) => {
        const bin = ${JSON.stringify(s.bin)};
        try {
          ${call};
          process.stdout.write("resolved");
        } catch (err) {
          process.stdout.write(err.name + " " + err.exitCode);
        }
      });
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, "MurListingError 2");
    assert.deepEqual(s.calls(), [["trace", "list", "--workdir=w", "--json"]]);
    assert.ok(!child.stderr.includes("unrecognized subcommand"), child.stderr);
  });
}
