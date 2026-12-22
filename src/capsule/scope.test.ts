import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";

import type { InstalledCapsule } from "./launcher.js";
import { MurCommandNotServedError, resetMurCommandsCache } from "./murBinary.js";
import { MurListingError } from "./murListing.js";
import { MUR_MAIN_EXPLAIN_SCOPE, MUR_MAIN_EXPLAIN_SCOPE_NO_INFERENCE } from "./murMainFixtures.testsupport.js";
import { fullCommandsMap, murStub, type MurStub, type MurStubOptions } from "./murStub.testsupport.js";
import { resolveReportStore } from "./report.js";
import { explainScope, type CapsuleScope, type ScopeRoute } from "./scope.js";

const MANIFEST = "/capsules/scope-fixture/murmur.yaml";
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

beforeEach(() => {
  resetMurCommandsCache();
  prevPath = process.env.PATH;
  mur = stub();
  process.env.PATH = `${mur.dir}${path.delimiter}${prevPath ?? ""}`;
});

afterEach(() => {
  process.env.PATH = prevPath;
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
});

function murCalls(s: MurStub): string[][] {
  return s.calls().filter((argv) => argv[0] !== "version");
}

/** A deep copy of the recorded scope document, to change one key of. */
function recorded(): Record<string, unknown> & { routes: Array<Record<string, unknown>> } {
  return structuredClone(MUR_MAIN_EXPLAIN_SCOPE) as Record<string, unknown> & { routes: Array<Record<string, unknown>> };
}

/** The CapsuleScope the recorded document reads as, derived from the fixture key by key. */
function expectedScope(): CapsuleScope {
  const doc = MUR_MAIN_EXPLAIN_SCOPE as {
    declared_containment: string;
    achieved_containment: string;
    enforcement_tier: string;
    routes: Array<{ route: string; present: boolean; under_class: boolean; mechanism: string; note: string | null; artifacts: string[] }>;
    state_stores: Array<{ artifact: string; store: string; host_path: string }>;
    inference: { model: string | null; effort: string | null; thinking: string | null; from_roster?: string[] } | null;
  };
  return {
    declaredContainment: doc.declared_containment,
    achievedContainment: doc.achieved_containment,
    enforcementTier: doc.enforcement_tier,
    routes: doc.routes.map(
      (r): ScopeRoute => ({
        route: r.route,
        present: r.present,
        underClass: r.under_class,
        mechanism: r.mechanism,
        note: r.note,
        artifacts: r.artifacts,
      }),
    ),
    stateStores: doc.state_stores.map((r) => ({ artifact: r.artifact, store: r.store, stateDir: r.host_path })),
    inference:
      doc.inference === null
        ? null
        : {
            model: doc.inference.model,
            effort: doc.inference.effort,
            thinking: doc.inference.thinking,
            ...(doc.inference.from_roster === undefined ? {} : { fromRoster: doc.inference.from_roster }),
          },
  };
}

/** Asserts `promise` rejects with the malformed MurListingError for explain-scope whose message contains `what`. */
async function rejectsMalformed(promise: Promise<unknown>, what: string): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof MurListingError, String(err));
    assert.equal(err.command, "mur run --explain-scope --json");
    assert.equal(err.exitCode, null);
    assert.ok(err.message.includes(what), err.message);
    return true;
  });
}

test("explainScope parses the new mur's recorded scope document: containment, routes, state stores and inference", async () => {
  mur.setScope(MANIFEST, MUR_MAIN_EXPLAIN_SCOPE);

  const scope = await explainScope(MANIFEST);
  assert.deepEqual(scope, expectedScope());
  assert.deepEqual(
    scope.routes.map((r) => r.route),
    (MUR_MAIN_EXPLAIN_SCOPE.routes as Array<{ route: string }>).map((r) => r.route),
  );
  assert.ok(!scope.routes.some((r) => r.route === "native-tools"), "native-tools is among the routes");
  assert.deepEqual(murCalls(mur), [["run", "--explain-scope", "--json", `--manifest=${MANIFEST}`]]);
});

test("explainScope's installed form asks mur by --capsule, --capsule-version and --workdir", async () => {
  mur.setInstalledScope(LEAD, MUR_MAIN_EXPLAIN_SCOPE, "/rosters/team");

  assert.deepEqual(await explainScope(LEAD, { projectDir: "/rosters/team" }), expectedScope());
  assert.deepEqual(murCalls(mur), [
    ["run", "--explain-scope", "--json", "--capsule=local/lead", "--capsule-version=0.1.0", "--workdir=/rosters/team"],
  ]);
});

test("explainScope refuses a mur that serves run --explain-scope --json at schema 2, running only version --json", async () => {
  const old = stub({ servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 2 } });
  old.setScope(MANIFEST, MUR_MAIN_EXPLAIN_SCOPE);

  await assert.rejects(explainScope(MANIFEST, { murBinary: old.bin }), (err: unknown) => {
    assert.ok(err instanceof MurCommandNotServedError, String(err));
    assert.equal(err.reason, "other-schema");
    assert.equal(err.command, "mur run --explain-scope --json");
    assert.equal(err.needed, 4);
    assert.equal(err.served, 2);
    return true;
  });
  assert.deepEqual(old.calls(), [["version", "--json"]]);
});

test("explainScope refuses a mur that serves run --explain-scope --json at schema 3, running only version --json", async () => {
  const old = stub({ servedCommands: { ...fullCommandsMap(), "run --explain-scope --json": 3 } });
  old.setScope(MANIFEST, MUR_MAIN_EXPLAIN_SCOPE);

  await assert.rejects(explainScope(MANIFEST, { murBinary: old.bin }), (err: unknown) => {
    assert.ok(err instanceof MurCommandNotServedError, String(err));
    assert.equal(err.reason, "other-schema");
    assert.equal(err.command, "mur run --explain-scope --json");
    assert.equal(err.needed, 4);
    assert.equal(err.served, 3);
    return true;
  });
  assert.deepEqual(old.calls(), [["version", "--json"]]);
});

test("explainScope refuses a document with no routes as malformed, naming routes", async () => {
  const doc = recorded();
  delete (doc as Record<string, unknown>).routes;
  mur.setScope(MANIFEST, doc);

  await rejectsMalformed(explainScope(MANIFEST), "`routes` is not an array");
});

test("explainScope refuses a route row with a wrong-typed key, naming its path", async () => {
  const underClass = recorded();
  underClass.routes[3].under_class = "no";
  mur.setScope("/m/under-class.yaml", underClass);
  await rejectsMalformed(explainScope("/m/under-class.yaml"), "routes[3].under_class is not a boolean");

  const artifacts = recorded();
  artifacts.routes[0].artifacts = [1];
  mur.setScope("/m/artifacts.yaml", artifacts);
  await rejectsMalformed(explainScope("/m/artifacts.yaml"), "routes[0].artifacts is not an array of strings");

  const note = recorded();
  note.routes[0].note = 5;
  mur.setScope("/m/note.yaml", note);
  await rejectsMalformed(explainScope("/m/note.yaml"), "routes[0].note is neither a string nor null");
});

test("explainScope refuses a document missing achieved_containment", async () => {
  const doc = recorded();
  delete doc.achieved_containment;
  mur.setScope(MANIFEST, doc);

  await rejectsMalformed(explainScope(MANIFEST), "achieved_containment is not a string");
});

test("explainScope passes unknown route names and unknown keys through", async () => {
  const doc = recorded();
  doc.routes.push({
    route: "future-route",
    present: false,
    under_class: false,
    mechanism: "host-process",
    note: null,
    artifacts: [],
    extra: 1,
  });
  doc.future_key = { anything: true };
  mur.setScope(MANIFEST, doc);

  const scope = await explainScope(MANIFEST);
  const recordedCount = (MUR_MAIN_EXPLAIN_SCOPE.routes as unknown[]).length;
  assert.equal(scope.routes.length, recordedCount + 1);
  assert.deepEqual(scope.routes[recordedCount], {
    route: "future-route",
    present: false,
    underClass: false,
    mechanism: "host-process",
    note: null,
    artifacts: [],
  });
  assert.deepEqual(scope.routes.slice(0, recordedCount), expectedScope().routes);
});

test("explainScope's TypeErrors and mur's refusals match resolveReportStore's", async () => {
  // projectDir with a manifest: a TypeError, with the same text, before mur runs.
  const withProjectDir = { projectDir: "/p" } as { murBinary?: string };
  const explained = await explainScope(MANIFEST, withProjectDir).then(
    () => assert.fail("resolved"),
    (err: unknown) => err,
  );
  const resolved = await resolveReportStore(MANIFEST, withProjectDir).then(
    () => assert.fail("resolved"),
    (err: unknown) => err,
  );
  assert.ok(explained instanceof TypeError && resolved instanceof TypeError);
  assert.equal(explained.message, resolved.message);

  // A coordinate with an empty version: the same TypeError.
  const empty = { name: "local/x", version: "" };
  const explainedEmpty = await explainScope(empty).then(
    () => assert.fail("resolved"),
    (err: unknown) => err,
  );
  const resolvedEmpty = await resolveReportStore(empty).then(
    () => assert.fail("resolved"),
    (err: unknown) => err,
  );
  assert.ok(explainedEmpty instanceof TypeError && resolvedEmpty instanceof TypeError);
  assert.equal(explainedEmpty.message, resolvedEmpty.message);

  // Neither form: each names its own call.
  await assert.rejects(explainScope(7 as unknown as InstalledCapsule), (err: unknown) => {
    assert.ok(err instanceof TypeError);
    assert.equal(err.message, "explainScope takes a manifest path or an installed capsule { name, version }");
    return true;
  });
  assert.deepEqual(mur.calls(), [], "mur ran for a TypeError");

  // A manifest the stub does not know: mur's E-IO-001.
  for (const call of [explainScope, resolveReportStore] as Array<(m: string) => Promise<unknown>>) {
    await assert.rejects(call("/nowhere/murmur.yaml"), (err: unknown) => {
      assert.ok(err instanceof MurListingError, String(err));
      assert.equal(err.code, "E-IO-001");
      assert.equal(err.command, "mur run --explain-scope --json");
      return true;
    });
  }

  // An uninstalled coordinate: mur's E-RUN-008.
  for (const call of [explainScope, resolveReportStore] as Array<(c: InstalledCapsule) => Promise<unknown>>) {
    await assert.rejects(call({ name: "local/absent", version: "9.9.9" }), (err: unknown) => {
      assert.ok(err instanceof MurListingError, String(err));
      assert.equal(err.code, "E-RUN-008");
      assert.equal(err.command, "mur run --explain-scope --json");
      return true;
    });
  }
});

test("explainScope reads inference: null from the new mur's recording of a manifest with no inference block", async () => {
  mur.setScope(MANIFEST, MUR_MAIN_EXPLAIN_SCOPE_NO_INFERENCE);

  const scope = await explainScope(MANIFEST);
  assert.equal(scope.inference, null);
});

test("explainScope returns inference verbatim, gpt-5 / high / enabled, from the recorded document", async () => {
  mur.setScope(MANIFEST, MUR_MAIN_EXPLAIN_SCOPE);

  const scope = await explainScope(MANIFEST);
  assert.deepEqual(scope.inference, { model: "gpt-5", effort: "high", thinking: "enabled", fromRoster: [] });
  assert.deepEqual((MUR_MAIN_EXPLAIN_SCOPE.inference as { from_roster: unknown }).from_roster, []);
});

test("explainScope reads inference.from_roster that a roster member set: model and effort", async () => {
  const doc = recorded();
  (doc.inference as Record<string, unknown>).from_roster = ["model", "effort"];
  mur.setScope(MANIFEST, doc);

  const scope = await explainScope(MANIFEST);
  assert.deepEqual(scope.inference, { model: "gpt-5", effort: "high", thinking: "enabled", fromRoster: ["model", "effort"] });
});

test("explainScope leaves fromRoster off when inference has no from_roster", async () => {
  const doc = recorded();
  delete (doc.inference as Record<string, unknown>).from_roster;
  mur.setScope(MANIFEST, doc);

  const scope = await explainScope(MANIFEST);
  assert.ok(scope.inference);
  assert.deepEqual(scope.inference, { model: "gpt-5", effort: "high", thinking: "enabled" });
  assert.equal("fromRoster" in scope.inference, false);
});

test("explainScope passes an unknown from_roster key through, in mur's order", async () => {
  const doc = recorded();
  (doc.inference as Record<string, unknown>).from_roster = ["thinking", "temperature"];
  mur.setScope(MANIFEST, doc);

  const scope = await explainScope(MANIFEST);
  assert.deepEqual(scope.inference?.fromRoster, ["thinking", "temperature"]);
});

test("explainScope refuses inference.from_roster that is not an array of strings, naming its path", async () => {
  const wrongValues: unknown[] = [null, "model", { model: true }, ["model", 1]];
  for (const [i, value] of wrongValues.entries()) {
    const doc = recorded();
    (doc.inference as Record<string, unknown>).from_roster = value;
    const manifestPath = `/m/from-roster-${i}.yaml`;
    mur.setScope(manifestPath, doc);
    await rejectsMalformed(explainScope(manifestPath), "inference.from_roster is not an array of strings");
  }
});

test("explainScope reads from_roster for an installed capsule as for a manifest", async () => {
  const doc = recorded();
  (doc.inference as Record<string, unknown>).from_roster = ["model"];
  mur.setInstalledScope(LEAD, doc);

  const scope = await explainScope(LEAD);
  assert.deepEqual(scope.inference?.fromRoster, ["model"]);
});

test("explainScope passes model: null and an unknown thinking word through", async () => {
  const doc = recorded();
  doc.inference = { model: null, effort: null, thinking: "adaptive", future: 1 };
  mur.setScope(MANIFEST, doc);

  const scope = await explainScope(MANIFEST);
  assert.deepEqual(scope.inference, { model: null, effort: null, thinking: "adaptive" });
});

test("explainScope refuses a document with no inference key, naming inference", async () => {
  const doc = recorded();
  delete doc.inference;
  mur.setScope(MANIFEST, doc);

  await rejectsMalformed(explainScope(MANIFEST), "`inference` is neither an object nor null");
});

test("explainScope refuses an inference that is a string, naming inference", async () => {
  const doc = recorded();
  doc.inference = "gpt-5";
  mur.setScope(MANIFEST, doc);

  await rejectsMalformed(explainScope(MANIFEST), "`inference` is neither an object nor null");
});

test("explainScope refuses inference.effort of the wrong type, naming its path", async () => {
  for (const key of ["model", "effort", "thinking"]) {
    const wrongType = recorded();
    (wrongType.inference as Record<string, unknown>)[key] = 42;
    mur.setScope(`/m/${key}-42.yaml`, wrongType);
    await rejectsMalformed(explainScope(`/m/${key}-42.yaml`), `inference.${key} is neither a string nor null`);

    const absent = recorded();
    delete (absent.inference as Record<string, unknown>)[key];
    mur.setScope(`/m/${key}-absent.yaml`, absent);
    await rejectsMalformed(explainScope(`/m/${key}-absent.yaml`), `inference.${key} is neither a string nor null`);
  }
});

test("resolveReportStore still resolves a document with no inference key", async () => {
  const doc = recorded();
  delete doc.inference;
  mur.setScope(MANIFEST, doc);

  const store = await resolveReportStore(MANIFEST);
  const row = (MUR_MAIN_EXPLAIN_SCOPE.state_stores as Array<{ artifact: string; host_path: string }>).find(
    (r) => r.artifact === "murmur/tool-report",
  );
  assert.ok(row);
  assert.equal(store.stateDir, row.host_path);
});
