import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareSemver,
  parseMurVersion,
  residueSupported,
  probeFlagCapabilities,
  resetFlagCapabilityCache,
  checkFlagCapability,
  probeRosterFlagCapabilities,
  checkRosterFlagCapability,
  MurCapabilityError,
  UNRELEASED,
} from "./capabilities.js";
import {
  RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT,
  RUN_HELP_ROSTER_TAKES_WORKDIR_AND_CONTEXT,
} from "./murStub.testsupport.js";

const REAL_MUR_RUN_HELP = `Usage: mur run [OPTIONS] --manifest <MANIFEST>

Options:
      --manifest <MANIFEST>
          Path to the capsule manifest
      --context <ID>
          Context id for this run's task, making its conversation record reachable by name.
      --resume [<SESSION>]
          Continue the conversation a previous session ran.
      --resume-mode <MODE>
          How --resume puts the loaded conversation in front of the model (full|compact)
`;

const RESUME_ONLY_HELP = `Usage: mur run [OPTIONS] --manifest <MANIFEST>

Options:
      --manifest <MANIFEST>
          Path to the capsule manifest
      --resume [<SESSION>]
          Continue the conversation a previous session ran.
`;

const RESUME_MODE_ONLY_HELP = `Usage: mur run [OPTIONS] --manifest <MANIFEST>

Options:
      --manifest <MANIFEST>
          Path to the capsule manifest
      --resume-mode <MODE>
          Sets how the loaded conversation is presented (full|compact)
`;

/** Writes a fake `mur` that answers `run --help` deterministically. */
function fakeMurBinary(runHelp: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mur-fake-"));
  const path = join(dir, "mur");
  const helpB64 = Buffer.from(runHelp, "utf8").toString("base64");
  writeFileSync(
    path,
    `#!/bin/sh\n` +
      `if [ "$1" = "run" ] && [ "$2" = "--help" ]; then\n` +
      `  echo "${helpB64}" | base64 -d\n` +
      `else\n` +
      `  echo "unknown args" >&2\n` +
      `  exit 1\n` +
      `fi\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

test("probeFlagCapabilities reports both flags present when mur run --help lists both", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(REAL_MUR_RUN_HELP);
  assert.deepEqual(probeFlagCapabilities(bin), { context: true, resume: true });
});

test("probeFlagCapabilities reports context absent when mur run --help lists resume but not context", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(RESUME_ONLY_HELP);
  assert.deepEqual(probeFlagCapabilities(bin), { context: false, resume: true });
});

test("probeFlagCapabilities does not false-positive on --resume-mode when --resume is absent", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(RESUME_MODE_ONLY_HELP);
  assert.equal(probeFlagCapabilities(bin).resume, false);
});

test("probeFlagCapabilities treats a probe failure as unknown, not absent, and permits both flags", () => {
  resetFlagCapabilityCache();
  const result = probeFlagCapabilities("/nonexistent/path/to/mur-that-does-not-exist");
  assert.deepEqual(result, { context: true, resume: true });
});

test("probeFlagCapabilities reports both flags present when mur run --help exits 0 with empty output", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary("");
  assert.deepEqual(probeFlagCapabilities(bin), { context: true, resume: true });
});

test("probeFlagCapabilities reports both flags present when mur run --help exits 0 with unrecognisable output", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary("Segmentation fault (core dumped)");
  assert.deepEqual(probeFlagCapabilities(bin), { context: true, resume: true });
});

test("probeFlagCapabilities caches per binary, so a second binary is probed on its own", () => {
  resetFlagCapabilityCache();
  const first = fakeMurBinary(REAL_MUR_RUN_HELP);
  const second = fakeMurBinary("Usage: mur run [OPTIONS] --manifest <MANIFEST>\n");

  assert.deepEqual(probeFlagCapabilities(first), { context: true, resume: true });
  assert.deepEqual(probeFlagCapabilities(second), { context: false, resume: false });
});

test("probeFlagCapabilities probes a binary once, answering later calls from the cache", () => {
  resetFlagCapabilityCache();
  const dir = mkdtempSync(join(tmpdir(), "mur-fake-"));
  const bin = join(dir, "mur");
  const helpB64 = Buffer.from(REAL_MUR_RUN_HELP, "utf8").toString("base64");
  writeFileSync(bin, `#!/bin/sh\necho probed >> "${join(dir, "probes")}"\necho "${helpB64}" | base64 -d\n`);
  chmodSync(bin, 0o755);

  probeFlagCapabilities(bin);
  probeFlagCapabilities(bin);
  assert.equal(readFileSync(join(dir, "probes"), "utf8"), "probed\n");
});

test("checkFlagCapability throws MurCapabilityError naming the capability, binary, and source when the flag is absent", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(RESUME_MODE_ONLY_HELP);
  try {
    checkFlagCapability("resume", bin, "$PATH");
    assert.fail("expected checkFlagCapability to throw");
  } catch (err) {
    assert.ok(err instanceof MurCapabilityError);
    assert.equal(err.capability, "resume");
    assert.ok(err.message.includes(bin));
    assert.ok(err.message.includes("$PATH"));
  }
});

test("checkFlagCapability does not throw for a binary whose run --help lists the flag", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(REAL_MUR_RUN_HELP);
  assert.doesNotThrow(() => checkFlagCapability("resume", bin, "$PATH"));
});

test("checkFlagCapability's override short-circuits before probing, even against a binary that positively lacks the flag", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(RESUME_MODE_ONLY_HELP);
  assert.doesNotThrow(() =>
    checkFlagCapability("resume", bin, "$PATH", { MURMUR_ASSERT_CAPABILITIES: "resume" }),
  );
});

test("residueSupported is false for a real, current mur version and for a null version", () => {
  assert.equal(residueSupported("0.2.0"), false);
  assert.equal(residueSupported(null), false);
});

test("residueSupported is false even for an implausibly high real version, since UNRELEASED is unreachable", () => {
  assert.equal(residueSupported("999.999.999"), false);
});

test("residueSupported is overridden by the MURMUR_ASSERT_CAPABILITIES env var", () => {
  assert.equal(residueSupported("0.2.0", { MURMUR_ASSERT_CAPABILITIES: "residue" }), true);
  assert.equal(residueSupported("0.2.0", { MURMUR_ASSERT_CAPABILITIES: "all" }), true);
});

test("compareSemver orders versions by major, then minor, then patch", () => {
  assert.ok(compareSemver([0, 2, 1], [0, 2, 0]) > 0);
  assert.ok(compareSemver([0, 2, 0], [0, 2, 1]) < 0);
  assert.equal(compareSemver([0, 2, 0], [0, 2, 0]), 0);
});

test("compareSemver treats UNRELEASED as greater than any real, finite version", () => {
  assert.ok(compareSemver(UNRELEASED, [99, 99, 99]) > 0);
  assert.ok(compareSemver([99, 99, 99], UNRELEASED) < 0);
});

test("parseMurVersion extracts major.minor.patch from surrounding text", () => {
  assert.deepEqual(parseMurVersion("murmur-cli 0.2.0"), [0, 2, 0]);
});

test("parseMurVersion returns null when no version-like substring is present", () => {
  assert.equal(parseMurVersion("not a version"), null);
});

test("probeFlagCapabilities keeps what mur run --help writes on stderr off this process's stderr", () => {
  const dir = mkdtempSync(join(tmpdir(), "mur-fake-"));
  try {
    const bin = join(dir, "mur");
    writeFileSync(
      bin,
      `#!/bin/sh\n` +
        `if [ "$1" = "run" ] && [ "$2" = "--help" ]; then\n` +
        `  echo "STUB-HELP-STDERR" >&2\n` +
        `  echo "Usage: mur run [OPTIONS]"\n` +
        `  echo "      --resume <RESUME>"\n` +
        `fi\n`,
    );
    chmodSync(bin, 0o755);
    const distCapabilities = fileURLToPath(new URL("./capabilities.js", import.meta.url));
    const script = `
      import(${JSON.stringify(distCapabilities)}).then((m) => {
        process.stdout.write(JSON.stringify(m.probeFlagCapabilities(${JSON.stringify(bin)})));
      });
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { context: false, resume: true });
    assert.ok(!child.stderr.includes("STUB-HELP-STDERR"), child.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- mur run --roster's --workdir and --context ------------------------------------------

/** Writes a fake `mur` that appends `probed` to `<dir>/probes` on every run and prints `runHelp`. */
function countingMurBinary(runHelp: string): { bin: string; probes: string } {
  const dir = mkdtempSync(join(tmpdir(), "mur-fake-"));
  const bin = join(dir, "mur");
  const probes = join(dir, "probes");
  const helpB64 = Buffer.from(runHelp, "utf8").toString("base64");
  writeFileSync(bin, `#!/bin/sh\necho probed >> "${probes}"\necho "${helpB64}" | base64 -d\n`);
  chmodSync(bin, 0o755);
  return { bin, probes };
}

/** The description line of `--context` in a fixture: the line after its header. */
function contextDescription(help: string): string {
  const lines = help.split("\n");
  const header = lines.findIndex((line) => line.startsWith("      --context <ID>"));
  assert.ok(header !== -1, "the fixture has no --context header");
  return lines[header + 1];
}

test("probeRosterFlagCapabilities reports workdir and context present when each one's own help entry says With --roster", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(RUN_HELP_ROSTER_TAKES_WORKDIR_AND_CONTEXT);
  assert.deepEqual(probeRosterFlagCapabilities(bin), { workdir: true, context: true });
});

test("probeRosterFlagCapabilities reports both absent for a mur whose --workdir and --context entries do not name --roster, though --deadline's and --unconfined's do", () => {
  resetFlagCapabilityCache();
  assert.ok(RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT.includes("With --roster, the formation's one deadline"));
  assert.ok(RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT.includes("With --roster, every member is passed --unconfined"));
  const bin = fakeMurBinary(RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT);
  assert.deepEqual(probeRosterFlagCapabilities(bin), { workdir: false, context: false });
});

test("probeRosterFlagCapabilities reads each flag's own entry, so With --roster in --context's entry does not make --workdir present", () => {
  resetFlagCapabilityCache();
  const refusing = contextDescription(RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT);
  const taking = contextDescription(RUN_HELP_ROSTER_TAKES_WORKDIR_AND_CONTEXT);
  assert.ok(taking.includes("With --roster") && !refusing.includes("With --roster"));
  const help = RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT.replace(refusing, taking);
  assert.notEqual(help, RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT);
  const bin = fakeMurBinary(help);
  assert.deepEqual(probeRosterFlagCapabilities(bin), { workdir: false, context: true });
});

test("probeRosterFlagCapabilities never counts Not with --roster", () => {
  resetFlagCapabilityCache();
  const help =
    "Usage: mur run [OPTIONS]\n\nOptions:\n      --workdir <WORKDIR>\n          Mount a directory. Not with --roster\n      --json\n          Emit launch info\n";
  const bin = fakeMurBinary(help);
  assert.equal(probeRosterFlagCapabilities(bin).workdir, false);
});

test("probeRosterFlagCapabilities reports a flag absent when mur run --help has no entry for it", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(REAL_MUR_RUN_HELP);
  assert.deepEqual(probeRosterFlagCapabilities(bin), { workdir: false, context: false });
});

test("probeRosterFlagCapabilities reads an entry whose description is wrapped over several lines", () => {
  resetFlagCapabilityCache();
  const help =
    "Usage: mur run [OPTIONS]\n\nOptions:\n      --workdir <WORKDIR>\n          Mount a directory as the capsule's accessible workspace. With\n          --roster, the entry member's folder\n      --json\n          Emit launch info\n";
  const bin = fakeMurBinary(help);
  assert.equal(probeRosterFlagCapabilities(bin).workdir, true);
});

test("probeRosterFlagCapabilities does not take a wrapped description line that starts with --workdir as its header", () => {
  resetFlagCapabilityCache();
  const help =
    "Usage: mur run [OPTIONS]\n\nOptions:\n      --roster [<PATH>]\n          Launch the formation a roster declares.\n          --workdir and --context are passed to the entry member only. With --roster, all of it\n      --workdir <WORKDIR>\n          Mount a directory as the capsule's accessible workspace\n";
  const bin = fakeMurBinary(help);
  assert.equal(probeRosterFlagCapabilities(bin).workdir, false);
});

test("probeRosterFlagCapabilities treats a probe failure or unrecognisable output as unknown, and permits both", () => {
  resetFlagCapabilityCache();
  assert.deepEqual(probeRosterFlagCapabilities("/nonexistent/path/to/mur-that-does-not-exist"), {
    workdir: true,
    context: true,
  });
  const bin = fakeMurBinary("segfault\n");
  assert.deepEqual(probeRosterFlagCapabilities(bin), { workdir: true, context: true });
});

test("probeRosterFlagCapabilities shares the one mur run --help run with probeFlagCapabilities", () => {
  resetFlagCapabilityCache();
  const { bin, probes } = countingMurBinary(RUN_HELP_ROSTER_TAKES_WORKDIR_AND_CONTEXT);
  assert.deepEqual(probeFlagCapabilities(bin), { context: true, resume: true });
  assert.deepEqual(probeRosterFlagCapabilities(bin), { workdir: true, context: true });
  assert.deepEqual(probeRosterFlagCapabilities(bin), { workdir: true, context: true });
  assert.equal(readFileSync(probes, "utf8"), "probed\n");
});

test("checkRosterFlagCapability throws MurCapabilityError naming the roster capability, binary, source and override", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT);
  for (const flag of ["workdir", "context"] as const) {
    const capability = `roster-${flag}`;
    assert.throws(
      () => checkRosterFlagCapability(flag, bin, "$PATH"),
      (err: unknown) => {
        assert.ok(err instanceof MurCapabilityError);
        assert.equal(err.capability, capability);
        assert.ok(err.message.startsWith(`\`mur run --roster\` does not take --${flag} on this mur build`), err.message);
        assert.ok(err.message.includes(bin), err.message);
        assert.ok(err.message.includes("$PATH"), err.message);
        assert.ok(err.message.includes(`MURMUR_ASSERT_CAPABILITIES=${capability}`), err.message);
        return true;
      },
    );
  }
});

test("checkRosterFlagCapability does not throw for a mur whose help entries say With --roster", () => {
  resetFlagCapabilityCache();
  const bin = fakeMurBinary(RUN_HELP_ROSTER_TAKES_WORKDIR_AND_CONTEXT);
  assert.doesNotThrow(() => checkRosterFlagCapability("workdir", bin, "$PATH"));
  assert.doesNotThrow(() => checkRosterFlagCapability("context", bin, "$PATH"));
});

test("checkRosterFlagCapability's override short-circuits before probing", () => {
  resetFlagCapabilityCache();
  const { bin, probes } = countingMurBinary(RUN_HELP_ROSTER_REFUSES_WORKDIR_AND_CONTEXT);
  assert.doesNotThrow(() =>
    checkRosterFlagCapability("workdir", bin, "$PATH", { MURMUR_ASSERT_CAPABILITIES: "roster-workdir" }),
  );
  assert.doesNotThrow(() => checkRosterFlagCapability("context", bin, "$PATH", { MURMUR_ASSERT_CAPABILITIES: "all" }));
  assert.equal(existsSync(probes), false);
  assert.throws(
    () => checkRosterFlagCapability("context", bin, "$PATH", { MURMUR_ASSERT_CAPABILITIES: "context" }),
    (err: unknown) => err instanceof MurCapabilityError && err.capability === "roster-context",
  );
});

test("MurCapabilityError keeps its message for context and resume", () => {
  for (const capability of ["context", "resume"] as const) {
    const err = new MurCapabilityError(capability, "/x/mur", "$PATH");
    assert.ok(err.message.startsWith(`mur run --${capability} is not supported by this mur build: `), err.message);
  }
});
