import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MUR_COMMAND_SCHEMAS,
  MurBinaryNotFoundError,
  MurCommandNotServedError,
  checkMurCommands,
  murCommandKey,
  resetMurCommandsCache,
  resolveMurBinary,
  type MurCommand,
  type MurCommandNotServedReason,
} from "./murBinary.js";
import {
  NO_COMMANDS_MAP_MUR,
  NO_VERSION_REPORT_MUR,
  fullCommandsMap,
  murStub,
  servedWithout,
  type MurStubOptions,
} from "./murStub.testsupport.js";
import { MUR_MAIN_COMMANDS } from "./murMainFixtures.testsupport.js";

let prevPath: string | undefined;
let prevHome: string | undefined;
let scratch: string[] = [];

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function stub(opts: MurStubOptions = {}) {
  const s = murStub(opts);
  scratch.push(s.dir);
  return s;
}

beforeEach(() => {
  resetMurCommandsCache();
  prevPath = process.env.PATH;
  prevHome = process.env.HOME;
  process.env.HOME = scratchDir("sdk-murbinary-home-");
});

afterEach(() => {
  process.env.PATH = prevPath;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
});

test("resolveMurBinary uses the path the caller passes, ahead of a mur on PATH", () => {
  const onPath = stub();
  const passed = stub();
  process.env.PATH = `${onPath.dir}${path.delimiter}${prevPath ?? ""}`;

  assert.deepEqual(resolveMurBinary(passed.bin), { binary: passed.bin, source: "passed by the caller" });
});

test("resolveMurBinary finds the first mur on PATH when none is passed, reading PATH at each call", () => {
  const first = stub();
  const second = stub();

  process.env.PATH = `${first.dir}${path.delimiter}${second.dir}`;
  assert.deepEqual(resolveMurBinary(), { binary: first.bin, source: "$PATH" });

  process.env.PATH = `${second.dir}${path.delimiter}${first.dir}`;
  assert.deepEqual(resolveMurBinary(), { binary: second.bin, source: "$PATH" });
});

test("resolveMurBinary skips a non-executable mur on PATH", () => {
  const plain = scratchDir("sdk-murbinary-plain-");
  writeFileSync(path.join(plain, "mur"), "#!/bin/sh\nexit 0\n");
  chmodSync(path.join(plain, "mur"), 0o644);
  const good = stub();
  process.env.PATH = `${plain}${path.delimiter}${path.delimiter}${good.dir}`;

  assert.deepEqual(resolveMurBinary(), { binary: good.bin, source: "$PATH" });
});

test("resolveMurBinary throws MurBinaryNotFoundError naming a passed path that is not an executable file", () => {
  const dir = scratchDir("sdk-murbinary-notfile-");
  const directory = path.join(dir, "mur");
  mkdirSync(directory);
  for (const binary of [path.join(dir, "missing", "mur"), directory]) {
    assert.throws(
      () => resolveMurBinary(binary),
      (err: unknown) => {
        assert.ok(err instanceof MurBinaryNotFoundError);
        assert.equal(err.name, "MurBinaryNotFoundError");
        assert.equal(err.binary, binary);
        assert.ok(err.message.includes(binary));
        assert.ok(err.message.includes("murBinary"));
        return true;
      },
    );
  }
});

test("resolveMurBinary throws MurBinaryNotFoundError when PATH holds no mur, naming no bundled package", () => {
  process.env.PATH = scratchDir("sdk-murbinary-empty-");
  assert.throws(
    () => resolveMurBinary(),
    (err: unknown) => {
      assert.ok(err instanceof MurBinaryNotFoundError);
      assert.equal(err.binary, undefined);
      assert.ok(err.message.includes("$PATH"));
      assert.ok(err.message.includes("murBinary"));
      assert.doesNotMatch(err.message, /bundled|npm install|@murmur\//);
      return true;
    },
  );
});

test("package.json declares no optionalDependencies and no @murmur/mur-* package", () => {
  const manifestPath = fileURLToPath(new URL("../../package.json", import.meta.url));
  const raw = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(raw) as Record<string, unknown>;
  assert.equal(manifest.name, "@murmur-nexus/murmur-sdk-ts");
  assert.equal(manifest.optionalDependencies, undefined);
  assert.equal(manifest.dependencies, undefined);
  assert.doesNotMatch(raw, /@murmur\/mur-/);
});

const ALL_COMMANDS = Object.keys(MUR_COMMAND_SCHEMAS) as MurCommand[];

/** Asserts `fn` throws MurCommandNotServedError for `command` and `reason`, and returns it. */
function refused(fn: () => unknown, command: MurCommand, reason: MurCommandNotServedReason): MurCommandNotServedError {
  let caught: unknown;
  assert.throws(fn, (err: unknown) => {
    caught = err;
    return true;
  });
  assert.ok(caught instanceof MurCommandNotServedError, String(caught));
  assert.equal(caught.command, command);
  assert.equal(caught.reason, reason);
  return caught;
}

test("checkMurCommands returns the passed binary when its map serves every command asked at the SDK's schema", () => {
  const s = stub();
  assert.equal(checkMurCommands(ALL_COMMANDS, s.bin), s.bin);
});

test("a 0.8.0-dev mur with the commands map is accepted, and mur --version is never run", () => {
  const s = stub({ murVersion: "0.8.0-dev" });
  assert.equal(checkMurCommands(ALL_COMMANDS, s.bin), s.bin);
  assert.deepEqual(s.calls(), [["version", "--json"]]);
});

test("the map alone decides, whatever mur_version says", () => {
  const low = stub({ murVersion: "0.1.0" });
  assert.equal(checkMurCommands(ALL_COMMANDS, low.bin), low.bin);

  const high = stub({ murVersion: "99.0.0", servedCommands: servedWithout("mur ps --json") });
  refused(() => checkMurCommands(["mur ps --json"], high.bin), "mur ps --json", "not-in-map");
});

test("a mur whose map lacks ps --json is refused for it with MurCommandNotServedError naming the mur, the command and the schema", () => {
  const s = stub({ servedCommands: servedWithout("mur ps --json") });
  const err = refused(() => checkMurCommands(["mur ps --json"], s.bin), "mur ps --json", "not-in-map");
  assert.equal(err.name, "MurCommandNotServedError");
  assert.equal(err.binary, s.bin);
  assert.equal(err.source, "passed by the caller");
  assert.equal(err.needed, 1);
  assert.equal(err.served, undefined);
  assert.equal(err.murVersion, "0.8.0-dev");
  for (const part of [s.bin, "mur ps --json", '"ps --json"', "schema 1", "murBinary", "$PATH"]) {
    assert.ok(err.message.includes(part), `${part} in ${err.message}`);
  }
});

test("a mur that lacks one command still serves the others", () => {
  const s = stub({ servedCommands: servedWithout("mur trace rm --json") });
  assert.equal(checkMurCommands(["mur ps --json"], s.bin), s.bin);
  refused(() => checkMurCommands(["mur trace rm --json"], s.bin), "mur trace rm --json", "not-in-map");
});

test("a mur whose version --json has no commands map is refused as no-commands-map", () => {
  const s = stub(NO_COMMANDS_MAP_MUR);
  const err = refused(() => checkMurCommands(["mur ps --json"], s.bin), "mur ps --json", "no-commands-map");
  assert.equal(err.murVersion, "0.7.0");
  assert.equal(err.served, undefined);
  assert.ok(err.message.includes("commands"), err.message);
});

test("a mur with no version subcommand is refused as no-version-report, naming the exit", () => {
  const s = stub(NO_VERSION_REPORT_MUR);
  const err = refused(() => checkMurCommands(["mur token"], s.bin), "mur token", "no-version-report");
  assert.equal(err.murVersion, undefined);
  assert.ok(err.message.includes("exit 2"), err.message);
  assert.ok(err.message.includes("unrecognized subcommand"), err.message);
});

test("version --json output that is not a JSON object is refused as no-version-report", () => {
  const text = stub({ versionJson: { stdout: "mur 0.8.0-dev\n" } });
  const notJson = refused(() => checkMurCommands(["mur ps --json"], text.bin), "mur ps --json", "no-version-report");
  assert.ok(notJson.message.includes("not JSON"), notJson.message);

  const array = stub({ versionJson: { stdout: "[]\n" } });
  const notObject = refused(() => checkMurCommands(["mur ps --json"], array.bin), "mur ps --json", "no-version-report");
  assert.ok(notObject.message.includes("not a JSON object"), notObject.message);
});

test("a command served at another schema is refused as other-schema, carrying served and needed", () => {
  const s = stub({ servedCommands: { ...fullCommandsMap(), "ps --json": 2 } });
  const err = refused(() => checkMurCommands(["mur ps --json"], s.bin), "mur ps --json", "other-schema");
  assert.equal(err.served, 2);
  assert.equal(err.needed, 1);
  assert.ok(err.message.includes("schema 2"), err.message);
  assert.ok(err.message.includes("schema 1"), err.message);
});

test("a map entry that is not a positive integer counts as absent", () => {
  const s = stub({ servedCommands: { ...fullCommandsMap(), "ps --json": "1", token: 0 } });
  refused(() => checkMurCommands(["mur ps --json"], s.bin), "mur ps --json", "not-in-map");
  refused(() => checkMurCommands(["mur token"], s.bin), "mur token", "not-in-map");
});

test("the first command asked that is not served is the one named", () => {
  const s = stub({ servedCommands: servedWithout("mur ps --json", "mur trace rm --json") });
  refused(
    () => checkMurCommands(["mur token", "mur trace rm --json", "mur ps --json"], s.bin),
    "mur trace rm --json",
    "not-in-map",
  );
});

test("a found map is read once per binary, refusals included", () => {
  const s = stub({ servedCommands: servedWithout("mur token") });
  checkMurCommands(["mur ps --json"], s.bin);
  refused(() => checkMurCommands(["mur token"], s.bin), "mur token", "not-in-map");
  checkMurCommands(["mur ps --json"], s.bin);
  assert.deepEqual(s.calls(), [["version", "--json"]]);
});

test("a mur that gave no map is asked again on the next call", () => {
  const s = stub(NO_COMMANDS_MAP_MUR);
  refused(() => checkMurCommands(["mur ps --json"], s.bin), "mur ps --json", "no-commands-map");
  refused(() => checkMurCommands(["mur ps --json"], s.bin), "mur ps --json", "no-commands-map");
  assert.deepEqual(s.calls(), [
    ["version", "--json"],
    ["version", "--json"],
  ]);
});

test("checkMurCommands with no commands resolves the binary and runs nothing", () => {
  const s = stub();
  assert.equal(checkMurCommands([], s.bin), s.bin);
  assert.deepEqual(s.calls(), []);
});

test("with no murBinary it checks the first mur on $PATH and names $PATH as the source", () => {
  const unserved = stub({ servedCommands: servedWithout("mur ps --json") });
  process.env.PATH = unserved.dir;
  const err = refused(() => checkMurCommands(["mur ps --json"]), "mur ps --json", "not-in-map");
  assert.equal(err.source, "$PATH");
  assert.equal(err.binary, unserved.bin);
  assert.ok(err.message.includes("(source: $PATH"), err.message);

  const serving = stub();
  process.env.PATH = serving.dir;
  assert.equal(checkMurCommands(["mur ps --json"]), serving.bin);
});

test("checkMurCommands throws MurBinaryNotFoundError for a passed path that is not an executable file", () => {
  const binary = path.join(scratchDir("sdk-murbinary-missing-"), "mur");
  assert.throws(
    () => checkMurCommands(["mur ps --json"], binary),
    (err: unknown) => {
      assert.ok(err instanceof MurBinaryNotFoundError);
      assert.equal(err.binary, binary);
      return true;
    },
  );
});

test("checkMurCommands keeps what mur version --json writes on stderr off this process's stderr", () => {
  const s = stub({ versionStderr: "STUB-VERSION-STDERR\n" });
  const distMurBinary = fileURLToPath(new URL("./murBinary.js", import.meta.url));
  const script = `
    import(${JSON.stringify(distMurBinary)}).then((m) => {
      process.stdout.write(m.checkMurCommands(["mur ps --json"], ${JSON.stringify(s.bin)}));
    });
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, s.bin);
  assert.ok(!child.stderr.includes("STUB-VERSION-STDERR"), child.stderr);
  assert.deepEqual(s.calls(), [["version", "--json"]]);
});

test("the not-found message names no mur version or commit", () => {
  const message = new MurBinaryNotFoundError().message;
  assert.doesNotMatch(message, /\d+\.\d+\.\d+/);
  assert.doesNotMatch(message, /\b[0-9a-f]{7,40}\b/);
  assert.ok(message.includes("https://github.com/murmur-nexus/murmur/releases"), message);
  assert.ok(message.includes("murBinary"), message);
});

test("MUR_COMMAND_SCHEMAS gives each command the schema mur main serves", () => {
  assert.deepEqual(ALL_COMMANDS.map(murCommandKey).sort(), [
    "conversation show --json",
    "ps --json",
    "run --explain-scope --json",
    "run --json",
    "run --roster --json",
    "token",
    "trace list --json",
    "trace rm --json",
  ]);
  for (const command of ALL_COMMANDS) {
    assert.equal(MUR_COMMAND_SCHEMAS[command], MUR_MAIN_COMMANDS[murCommandKey(command)], command);
  }
  assert.equal(MUR_COMMAND_SCHEMAS["mur run --explain-scope --json"], 4);
  for (const command of ALL_COMMANDS.filter((c) => c !== "mur run --explain-scope --json")) {
    assert.equal(MUR_COMMAND_SCHEMAS[command], 1, command);
  }
});

test("a mur serving run --explain-scope --json at schema 2 is refused as other-schema, needing 4", () => {
  const s = stub({ servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 2 } });
  const err = refused(
    () => checkMurCommands(["mur run --explain-scope --json"], s.bin),
    "mur run --explain-scope --json",
    "other-schema",
  );
  assert.equal(err.needed, 4);
  assert.equal(err.served, 2);
  assert.ok(err.message.includes("at schema 2, and the SDK reads schema 4"), err.message);
});

test("a mur serving run --explain-scope --json at schema 3 is refused as other-schema, needing 4", () => {
  const s = stub({ servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 3 } });
  const err = refused(
    () => checkMurCommands(["mur run --explain-scope --json"], s.bin),
    "mur run --explain-scope --json",
    "other-schema",
  );
  assert.equal(err.needed, 4);
  assert.equal(err.served, 3);
  assert.ok(err.message.includes("at schema 3, and the SDK reads schema 4"), err.message);
});

test("a mur serving run --explain-scope --json at schema 5 is refused as other-schema: the SDK reads 4 only", () => {
  const s = stub({ servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 5 } });
  const err = refused(
    () => checkMurCommands(["mur run --explain-scope --json"], s.bin),
    "mur run --explain-scope --json",
    "other-schema",
  );
  assert.equal(err.needed, 4);
  assert.equal(err.served, 5);
  assert.ok(err.message.includes("at schema 5, and the SDK reads schema 4"), err.message);
});

test("mur main's commands map serves every command the SDK reads", () => {
  const s = stub({ servedCommands: { ...MUR_MAIN_COMMANDS } });
  assert.equal(checkMurCommands(ALL_COMMANDS, s.bin), s.bin);
});
