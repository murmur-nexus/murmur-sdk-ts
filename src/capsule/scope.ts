import path from "node:path";

import type { InstalledCapsule } from "./launcher.js";
import { resolveMur } from "./murBinary.js";
import { isObject, malformedOutput, murJsonObject, runMur } from "./murListing.js";

// What mur says a capsule's session would run under, as `mur run --explain-scope --json` reports
// it for a manifest or an installed capsule.
//
// The scope report is mur's: mur resolves the manifest, the capsule's containment and its state
// stores, and prints them. This module runs the command once, checks the shape of the parts the
// SDK reads (the containment classes, the enforcement tier, the `routes` rows, the
// `state_stores` rows and the `inference` block) and passes every name through without giving
// it a meaning.

const EXPLAIN_SCOPE = "mur run --explain-scope --json";

/** One `state_stores` row: a store mur gives an entry that declares `capabilities.state`. */
export interface StateStore {
  /** The manifest entry's name, as written: "murmur/tool-report", "local/tool-corpus", … */
  artifact: string;
  /** The store name, with mur's capsule-name default applied. */
  store: string;
  /** mur's `host_path`, verbatim: the absolute store directory. */
  stateDir: string;
}

/** One row of `routes`: a way this capsule runs code, and what holds it. */
export interface ScopeRoute {
  /**
   * mur's kebab-case route name. mur 0.16.0-dev reports "shell", "plan-shell-steps", "wasm-tools",
   * "drivers", "hooks", "process-harness" and "harness-tools". Passed through, not checked.
   */
  route: string;
  /** Whether this capsule has the route. */
  present: boolean;
  /** mur's `under_class`: whether the session's class covers the route. */
  underClass: boolean;
  /** The enforcement tier's name when `underClass`, else "host-process"; "unconfined" on the unconfined tier. */
  mechanism: string;
  /** What an uncovered route runs under; null when the route is covered, except on the unconfined tier. */
  note: string | null;
  /** The tool, driver or hook entries on the route, in manifest order; [] when none. */
  artifacts: string[];
}

/** explain-scope's `inference`: the primary driver choice as the manifest writes it. */
export interface ScopeInference {
  /** `inference.model`; null when the manifest leaves it empty, as a `transport: process` capsule may. */
  model: string | null;
  /** `inference.effort`, the provider's own word, verbatim; null when unset. */
  effort: string | null;
  /** `inference.thinking`: "enabled" or "disabled" in mur 0.16.0-dev; null when unset. Passed through, not checked. */
  thinking: string | null;
  /**
   * `inference.from_roster`: the keys among "model", "effort" and "thinking" that a roster
   * member's `roster.yaml` entry set, in mur's order; [] when no roster set one, as for a manifest
   * or an installed capsule asked about directly. Passed through, not checked. Absent when mur's
   * `inference` has no `from_roster`.
   */
  fromRoster?: string[];
}

/** What `mur run --explain-scope --json` (schema 4) says about a manifest or an installed capsule, in the parts the SDK reads. */
export interface CapsuleScope {
  /** mur's `declared_containment`: the strongest class any source asked for. mur 0.9.0: "advisory", "scoped" or "sealed". */
  declaredContainment: string;
  /** mur's `achieved_containment`: the class the session's commands would run under. mur 0.9.0: "unconfined", "advisory", "scoped" or "sealed". */
  achievedContainment: string;
  /** mur's `enforcement_tier`: the tier's wire name, e.g. "landlock+seccomp". */
  enforcementTier: string;
  /** All of mur's `routes` rows, in mur's order. */
  routes: ScopeRoute[];
  /** Every `state_stores` row, in mur's order. */
  stateStores: StateStore[];
  /**
   * mur's `inference`: the primary driver choice's model, effort and thinking as the manifest writes
   * them, with `fromRoster` when mur sends `from_roster`; null for a capsule with no `inference:` block.
   */
  inference: ScopeInference | null;
}

export interface ExplainScopeOptions {
  /** Path to the `mur` executable to ask. Without it, the first `mur` on $PATH. */
  murBinary?: string;
}

/** {@link ExplainScopeOptions} for an installed capsule. */
export interface ExplainInstalledScopeOptions extends ExplainScopeOptions {
  /**
   * The directory mur resolves the capsule from before the global store: its
   * `<projectDir>/.murmur/artifacts`. Passed to mur as `--workdir`. Without it, this process's cwd.
   */
  projectDir?: string;
}

/**
 * Throws TypeError unless `capsule` is a coordinate with a non-empty `name` and `version`, and
 * `projectDir` is undefined or a non-empty string. Whether mur has the capsule installed is mur's
 * to say.
 */
export function checkInstalled(capsule: unknown, projectDir: unknown): asserts capsule is InstalledCapsule {
  if (!isObject(capsule)) throw new TypeError("capsule is not an object { name, version }");
  if (typeof capsule.name !== "string" || capsule.name === "") throw new TypeError("capsule.name is not a non-empty string");
  if (typeof capsule.version !== "string" || capsule.version === "") {
    throw new TypeError("capsule.version is not a non-empty string");
  }
  if (projectDir !== undefined && (typeof projectDir !== "string" || projectDir === "")) {
    throw new TypeError("projectDir is not a non-empty string");
  }
}

/**
 * `mur run --explain-scope --json`'s argv for `from`, in the `=` forms, so a path or coordinate
 * that begins with a dash is never read as a flag.
 */
function explainScopeArgv(from: string | InstalledCapsule, projectDir: string | undefined): string[] {
  if (typeof from === "string") return ["run", "--explain-scope", "--json", `--manifest=${from}`];
  const argv = ["run", "--explain-scope", "--json", `--capsule=${from.name}`, `--capsule-version=${from.version}`];
  if (projectDir !== undefined) argv.push(`--workdir=${projectDir}`);
  return argv;
}

/**
 * Runs `mur run --explain-scope --json` for `from` after the commands-map check; returns the
 * binary, the parsed object and stderr. `caller` names the public call in the TypeError a `from`
 * that is neither form gets. A `projectDir` with a manifest, or a malformed coordinate, throws a
 * TypeError before mur is run.
 */
export async function runExplainScope(
  from: string | InstalledCapsule,
  options: { murBinary?: string; projectDir?: string },
  caller: "resolveReportStore" | "explainScope",
): Promise<{ binary: string; scope: Record<string, unknown>; stderr: string }> {
  const { projectDir } = options;
  if (typeof from === "string") {
    if (projectDir !== undefined) throw new TypeError("projectDir applies only to an installed capsule, not to a manifest");
  } else if (isObject(from)) {
    checkInstalled(from, projectDir);
  } else {
    throw new TypeError(`${caller} takes a manifest path or an installed capsule { name, version }`);
  }

  const { binary } = resolveMur(options.murBinary, [EXPLAIN_SCOPE]);
  const output = await runMur(binary, EXPLAIN_SCOPE, explainScopeArgv(from, projectDir));
  return { binary, scope: murJsonObject(binary, EXPLAIN_SCOPE, output), stderr: output.stderr };
}

/** `state_stores` rows as StateStore; throws the malformed MurListingError naming the first key that is wrong. */
export function parseStateStores(binary: string, scope: Record<string, unknown>, stderr: string): StateStore[] {
  const wrong = (what: string) => malformedOutput(binary, EXPLAIN_SCOPE, what, stderr);
  const { state_stores } = scope;
  if (!Array.isArray(state_stores)) throw wrong("`state_stores` is not an array");
  return state_stores.map((row: unknown, i: number): StateStore => {
    if (!isObject(row)) throw wrong(`state_stores[${i}] is not an object`);
    const { artifact, store, host_path } = row;
    if (typeof artifact !== "string") throw wrong(`state_stores[${i}].artifact is not a string`);
    if (typeof store !== "string") throw wrong(`state_stores[${i}].store is not a string`);
    if (typeof host_path !== "string") throw wrong(`state_stores[${i}].host_path is not a string`);
    if (!path.isAbsolute(host_path)) throw wrong(`state_stores[${i}].host_path is not an absolute path`);
    return { artifact, store, stateDir: host_path };
  });
}

/** `routes` rows as ScopeRoute, in mur's order; throws the malformed MurListingError naming the first key that is wrong. */
function parseRoutes(binary: string, scope: Record<string, unknown>, stderr: string): ScopeRoute[] {
  const wrong = (what: string) => malformedOutput(binary, EXPLAIN_SCOPE, what, stderr);
  const { routes } = scope;
  if (!Array.isArray(routes)) throw wrong("`routes` is not an array");
  return routes.map((row: unknown, i: number): ScopeRoute => {
    if (!isObject(row)) throw wrong(`routes[${i}] is not an object`);
    const { route, present, under_class, mechanism, note, artifacts } = row;
    if (typeof route !== "string") throw wrong(`routes[${i}].route is not a string`);
    if (typeof present !== "boolean") throw wrong(`routes[${i}].present is not a boolean`);
    if (typeof under_class !== "boolean") throw wrong(`routes[${i}].under_class is not a boolean`);
    if (typeof mechanism !== "string") throw wrong(`routes[${i}].mechanism is not a string`);
    if (typeof note !== "string" && note !== null) throw wrong(`routes[${i}].note is neither a string nor null`);
    if (!Array.isArray(artifacts) || !artifacts.every((a: unknown) => typeof a === "string")) {
      throw wrong(`routes[${i}].artifacts is not an array of strings`);
    }
    return { route, present, underClass: under_class, mechanism, note, artifacts: [...artifacts] };
  });
}

/**
 * `inference` as ScopeInference, or null when mur reports none; throws the malformed
 * MurListingError naming the first key that is wrong. Keys inside `inference` other than
 * `model`, `effort`, `thinking` and `from_roster` are ignored. An absent `from_roster` leaves
 * `fromRoster` off; an array of strings is copied, in mur's order.
 */
function parseInference(binary: string, scope: Record<string, unknown>, stderr: string): ScopeInference | null {
  const wrong = (what: string) => malformedOutput(binary, EXPLAIN_SCOPE, what, stderr);
  const { inference } = scope;
  if (inference === null) return null;
  if (!isObject(inference)) throw wrong("`inference` is neither an object nor null");
  const stringOrNull = (key: "model" | "effort" | "thinking"): string | null => {
    const value = inference[key];
    if (typeof value !== "string" && value !== null) throw wrong(`inference.${key} is neither a string nor null`);
    return value;
  };
  const model = stringOrNull("model");
  const effort = stringOrNull("effort");
  const thinking = stringOrNull("thinking");
  const { from_roster } = inference;
  if (from_roster === undefined) return { model, effort, thinking };
  if (!Array.isArray(from_roster) || !from_roster.every((key: unknown) => typeof key === "string")) {
    throw wrong("inference.from_roster is not an array of strings");
  }
  return { model, effort, thinking, fromRoster: [...from_roster] };
}

/**
 * What `mur run --explain-scope --json` at schema 4 says about a manifest or an installed capsule,
 * in the parts the SDK reads: the declared and achieved containment classes, the enforcement tier,
 * every `routes` row and every `state_stores` row, each in mur's order, and the `inference` block,
 * `from_roster` included when mur sends it.
 * Class, tier and route names and the inference words are passed through unchecked, and keys the
 * SDK does not read are ignored.
 *
 * A manifest is asked about with `mur run --explain-scope --json --manifest=<manifestPath>`. An
 * installed capsule is asked about with `mur run --explain-scope --json --capsule=<name>
 * --capsule-version=<version>`, followed by `--workdir=<projectDir>` when `projectDir` is given;
 * mur resolves it from `<projectDir>/.murmur/artifacts` (this process's cwd without it) and then
 * from the global store.
 *
 * Rejects as {@link resolveReportStore} does: a missing manifest is a {@link MurListingError} with
 * code `E-IO-001`, an uninstalled capsule one with code `E-RUN-008`, a mur that does not serve
 * `run --explain-scope --json` at schema 4 a {@link MurCommandNotServedError}, and no mur a
 * {@link MurBinaryNotFoundError}. Output without the parts above, or with one of the wrong type,
 * is a malformed {@link MurListingError} naming the key path (`routes[3].under_class`,
 * `inference.effort`, …). A
 * `projectDir` with a manifest, or a malformed coordinate, rejects with a TypeError before mur is
 * run.
 */
export function explainScope(manifestPath: string, options?: ExplainScopeOptions): Promise<CapsuleScope>;
export function explainScope(capsule: InstalledCapsule, options?: ExplainInstalledScopeOptions): Promise<CapsuleScope>;
export async function explainScope(
  from: string | InstalledCapsule,
  options: ExplainInstalledScopeOptions = {},
): Promise<CapsuleScope> {
  const { binary, scope, stderr } = await runExplainScope(from, options, "explainScope");
  const string = (key: string): string => {
    const value = scope[key];
    if (typeof value !== "string") throw malformedOutput(binary, EXPLAIN_SCOPE, `${key} is not a string`, stderr);
    return value;
  };
  return {
    declaredContainment: string("declared_containment"),
    achievedContainment: string("achieved_containment"),
    enforcementTier: string("enforcement_tier"),
    routes: parseRoutes(binary, scope, stderr),
    stateStores: parseStateStores(binary, scope, stderr),
    inference: parseInference(binary, scope, stderr),
  };
}
