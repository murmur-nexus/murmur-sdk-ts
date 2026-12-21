import { readFile } from "node:fs/promises";
import path from "node:path";

import type { InstalledCapsule } from "./launcher.js";
import { isObject } from "./murListing.js";
import { checkInstalled, parseStateStores, runExplainScope } from "./scope.js";

// What a capsule concluded, as the report tool (`tool-report`) filed it for one session.
//
// Where the tool's store is, is mur's: `mur run --explain-scope --json` names each state
// store's host directory, for a manifest or an installed capsule, and this module composes
// nothing under it but `<stateDir>/reports/<sessionId>.json`. That file is the tool's, and no mur
// command reads it back, so this module reads it once, checks its shape, and gives no outcome a
// meaning.

/** The four verdicts tool-report accepts. The SDK gives none of them a meaning. */
export type ReportOutcome = "success" | "rejected" | "blocked" | "failed";

export interface ReportDeliverable {
  name: string;
  kind: string;
  uri: string;
}

export interface ReportNoteFor {
  stage: string;
  body: string;
}

export interface ReportProgressNote {
  at: Date;
  note: string;
}

/** A verdict a later `report` call replaced. */
export interface SupersededReport {
  outcome: ReportOutcome;
  summary: string;
  deliverables: ReportDeliverable[];
  notesFor: ReportNoteFor[];
  reportedAt: Date;
}

/** No report file for this session: it never called `report` or `progress`. Never success. */
export interface CapsuleReportNeverReported {
  state: "never-reported";
  sessionId: string;
  /** The file that was looked for: <stateDir>/reports/<sessionId>.json. */
  path: string;
}

/** The session filed progress notes and never concluded. Never success. */
export interface CapsuleReportProgressOnly {
  state: "progress-only";
  sessionId: string;
  path: string;
  /** `capsule` as the file holds it; may be "". */
  capsule: string;
  /** The kept notes, oldest first (the tool keeps the newest 100). Never empty. */
  notes: ReportProgressNote[];
  /** Every progress call ever made, including notes the tool dropped. */
  progressCount: number;
  /** The `at` of the last entry in `progress`. */
  lastProgressAt: Date;
}

/** The session filed a verdict. */
export interface CapsuleReportConcluded {
  state: "concluded";
  sessionId: string;
  path: string;
  capsule: string;
  outcome: ReportOutcome;
  summary: string;
  deliverables: ReportDeliverable[];
  notesFor: ReportNoteFor[];
  reportedAt: Date;
  /** 1 for the first `report`, N for the Nth. */
  revision: number;
  /** Earlier verdicts, oldest first (the tool keeps the newest 20). */
  superseded: SupersededReport[];
  supersededCount: number;
  notes: ReportProgressNote[];
  progressCount: number;
  /** The `at` of the last entry in `progress`; undefined when there is none. */
  lastProgressAt: Date | undefined;
}

export type CapsuleReport = CapsuleReportNeverReported | CapsuleReportProgressOnly | CapsuleReportConcluded;

/** Where the report tool's store is, as mur resolved it from a manifest or an installed capsule. */
export interface ReportStore {
  /** The manifest entry's name, as written: "murmur/tool-report", "local/tool-report", … */
  artifact: string;
  /** The store name, with mur's capsule-name default applied. */
  store: string;
  /** mur's `host_path`, verbatim: the absolute store directory. */
  stateDir: string;
}

export interface ResolveReportStoreOptions {
  /** Path to the `mur` executable to ask. Without it, the first `mur` on $PATH. */
  murBinary?: string;
  /** The exact manifest entry name to use, instead of looking for tool-report. */
  artifact?: string;
}

/** {@link ResolveReportStoreOptions} for an installed capsule. */
export interface ResolveInstalledReportStoreOptions extends ResolveReportStoreOptions {
  /**
   * The directory mur resolves the capsule from before the global store: its
   * `<projectDir>/.murmur/artifacts`. Passed to mur as `--workdir`, which is how `mur run --capsule`
   * takes its project directory. For a formation member, the roster's directory. That stays the
   * roster's directory for an entry member launched with `FormationLaunchOptions.workdir`: mur
   * resolves the capsule from the project, and the work folder holds no `.murmur/artifacts`.
   * Without it, mur uses this process's cwd.
   */
  projectDir?: string;
}

/**
 * Exactly one of: an absolute store directory mur reported (a ReportStore fits), a manifest to ask
 * mur about, or an installed capsule to ask mur about. The `?: never` keys make a mix of forms a
 * compile error.
 */
export type ReportStoreLocation =
  | { stateDir: string; manifestPath?: never; capsule?: never; projectDir?: never }
  | { manifestPath: string; artifact?: string; murBinary?: string; stateDir?: never; capsule?: never; projectDir?: never }
  | {
      capsule: InstalledCapsule;
      projectDir?: string;
      artifact?: string;
      murBinary?: string;
      stateDir?: never;
      manifestPath?: never;
    };

export type CapsuleReportErrorReason = "unreadable" | "malformed" | "unsupported-version" | "foreign-session";

export class CapsuleReportError extends Error {
  readonly reason: CapsuleReportErrorReason;
  /** The session id that was asked for. */
  readonly sessionId: string;
  /** The report file. */
  readonly path: string;
  /** The file's `session_id`; set only for "foreign-session". */
  readonly foundSessionId: string | undefined;
  /** The file's `report_version`; set only for "unsupported-version". */
  readonly reportVersion: number | undefined;

  constructor(
    reason: CapsuleReportErrorReason,
    sessionId: string,
    path: string,
    detail: string,
    extra?: { foundSessionId?: string; reportVersion?: number; cause?: unknown },
  ) {
    const foundSessionId = reason === "foreign-session" ? extra?.foundSessionId : undefined;
    const reportVersion = reason === "unsupported-version" ? extra?.reportVersion : undefined;
    let message = `Refused the report for session ${JSON.stringify(sessionId)} at ${path} (${reason}): ${detail}`;
    if (reason === "foreign-session") {
      message +=
        ` The file holds session_id ${JSON.stringify(foundSessionId)}, not ${JSON.stringify(sessionId)}; ` +
        `the report was refused and not read as session ${JSON.stringify(sessionId)}'s.`;
    }
    super(message, extra?.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = "CapsuleReportError";
    this.reason = reason;
    this.sessionId = sessionId;
    this.path = path;
    this.foundSessionId = foundSessionId;
    this.reportVersion = reportVersion;
  }
}

export type ReportStoreNotFoundReason = "no-report-tool" | "ambiguous";

export class ReportStoreNotFoundError extends Error {
  readonly reason: ReportStoreNotFoundReason;
  /** Set when the store was looked up from a manifest; undefined for an installed capsule. */
  readonly manifestPath: string | undefined;
  /** Set when the store was looked up for an installed capsule; undefined for a manifest. */
  readonly capsule: InstalledCapsule | undefined;
  /** The `artifact` option, when one was passed. */
  readonly artifact: string | undefined;
  /** "ambiguous": the matching entry names. "no-report-tool": every entry name in state_stores (possibly []). */
  readonly candidates: string[];

  constructor(reason: ReportStoreNotFoundReason, from: string | InstalledCapsule, candidates: string[], artifact?: string) {
    const subject = typeof from === "string" ? from : `${from.name}@${from.version}`;
    const names = candidates.length === 0 ? "none" : candidates.join(", ");
    const message =
      reason === "no-report-tool"
        ? `No report store for ${subject}: ` +
          (artifact === undefined ? "no tool-report entry" : `no entry named ${JSON.stringify(artifact)}`) +
          ` declares capabilities.state, so this capsule has no report store. ` +
          `Entries that declare capabilities.state: ${names}.`
        : `More than one report store for ${subject}: ${names}. Pass artifact to choose one.`;
    super(message);
    this.name = "ReportStoreNotFoundError";
    this.reason = reason;
    this.manifestPath = typeof from === "string" ? from : undefined;
    this.capsule = typeof from === "string" ? undefined : { name: from.name, version: from.version };
    this.artifact = artifact;
    this.candidates = candidates;
  }
}

/** tool-report under any source prefix; `murmur-tool-report`, its old name, is not it. */
function isReportTool(artifact: string): boolean {
  return artifact === "tool-report" || artifact.endsWith("/tool-report");
}

/**
 * The report tool's store for a manifest or an installed capsule, as `mur run --explain-scope --json`
 * names it.
 *
 * A manifest is asked about with `--manifest=<manifestPath>`. An installed capsule is asked about
 * with `--capsule=<name> --capsule-version=<version>`, followed by `--workdir=<projectDir>` when
 * `projectDir` is given; mur resolves it from `<projectDir>/.murmur/artifacts` (this process's cwd
 * without it) and then from the global store.
 *
 * Either way, the one `state_stores` row named `options.artifact`, or else the one whose entry is
 * `tool-report` or `*\/tool-report`. Rejects with {@link ReportStoreNotFoundError} when no row
 * or more than one row matches. mur's own refusals pass through unchanged: a missing manifest
 * is a {@link MurListingError} with code `E-IO-001`, an uninstalled capsule one with code
 * `E-RUN-008`, a mur that does not serve the command at schema 3 a
 * {@link MurCommandNotServedError}, and no mur a {@link MurBinaryNotFoundError}. Only
 * `state_stores` is read: the rest of mur's document is not checked. A `projectDir` with a
 * manifest, or a malformed coordinate, rejects with a TypeError before mur is run.
 */
export function resolveReportStore(manifestPath: string, options?: ResolveReportStoreOptions): Promise<ReportStore>;
export function resolveReportStore(capsule: InstalledCapsule, options?: ResolveInstalledReportStoreOptions): Promise<ReportStore>;
export async function resolveReportStore(
  from: string | InstalledCapsule,
  options: ResolveInstalledReportStoreOptions = {},
): Promise<ReportStore> {
  const { binary, scope, stderr } = await runExplainScope(from, options, "resolveReportStore");
  const rows = parseStateStores(binary, scope, stderr);

  const wanted = options.artifact;
  const matches = rows.filter((row) => (wanted !== undefined ? row.artifact === wanted : isReportTool(row.artifact)));
  if (matches.length === 0) {
    throw new ReportStoreNotFoundError("no-report-tool", from, rows.map((row) => row.artifact), wanted);
  }
  if (matches.length > 1) {
    throw new ReportStoreNotFoundError("ambiguous", from, matches.map((row) => row.artifact), wanted);
  }
  const [{ artifact, store, stateDir }] = matches;
  return { artifact, store, stateDir };
}

const OUTCOMES: readonly ReportOutcome[] = ["success", "rejected", "blocked", "failed"];

/** What tool-report accepts as a session id, and so the only names its reports carry. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Where a value sits: the report being read, and the field path of the object holding it ("" at the top). */
interface At {
  sessionId: string;
  file: string;
  path: string;
}

function malformed(at: At, detail: string): CapsuleReportError {
  return new CapsuleReportError("malformed", at.sessionId, at.file, detail);
}

function name(at: At, key: string): string {
  return at.path === "" ? key : `${at.path}.${key}`;
}

/** `name is missing` or `name is not <wanted>`. Never quotes the value. */
function wrongType(at: At, key: string, value: unknown, wanted: string): CapsuleReportError {
  return malformed(at, `${name(at, key)} ${value === undefined ? "is missing" : `is not ${wanted}`}`);
}

function str(o: Record<string, unknown>, key: string, at: At): string {
  const value = o[key];
  if (typeof value !== "string") throw wrongType(at, key, value, "a string");
  return value;
}

function bool(o: Record<string, unknown>, key: string, at: At): boolean {
  const value = o[key];
  if (typeof value !== "boolean") throw wrongType(at, key, value, "a boolean");
  return value;
}

/** A non-negative safe integer. */
function int(o: Record<string, unknown>, key: string, at: At): number {
  const value = o[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw wrongType(at, key, value, "a non-negative integer");
  }
  return value;
}

function nothing(o: Record<string, unknown>, key: string, at: At): null {
  if (o[key] !== null) throw malformed(at, `${name(at, key)} is not null`);
  return null;
}

function time(o: Record<string, unknown>, key: string, at: At): Date {
  const date = new Date(str(o, key, at));
  if (Number.isNaN(date.getTime())) throw malformed(at, `${name(at, key)} is not a parseable timestamp`);
  return date;
}

function outcome(o: Record<string, unknown>, key: string, at: At): ReportOutcome {
  const value = o[key];
  if (!OUTCOMES.includes(value as ReportOutcome)) {
    throw malformed(at, `${name(at, key)} is not one of ${OUTCOMES.join(", ")}`);
  }
  return value as ReportOutcome;
}

/** An array of objects, each turned into a T by `each`, which is handed the element's own field path. */
function list<T>(o: Record<string, unknown>, key: string, at: At, each: (item: Record<string, unknown>, at: At) => T): T[] {
  const value = o[key];
  if (!Array.isArray(value)) throw wrongType(at, key, value, "an array");
  return value.map((item: unknown, i: number) => {
    const itemAt = { ...at, path: `${name(at, key)}[${i}]` };
    if (!isObject(item)) throw malformed(itemAt, `${itemAt.path} is not an object`);
    return each(item, itemAt);
  });
}

function deliverable(o: Record<string, unknown>, at: At): ReportDeliverable {
  return { name: str(o, "name", at), kind: str(o, "kind", at), uri: str(o, "uri", at) };
}

function noteFor(o: Record<string, unknown>, at: At): ReportNoteFor {
  return { stage: str(o, "stage", at), body: str(o, "body", at) };
}

function progressNote(o: Record<string, unknown>, at: At): ReportProgressNote {
  return { at: time(o, "at", at), note: str(o, "note", at) };
}

function supersededReport(o: Record<string, unknown>, at: At): SupersededReport {
  return {
    outcome: outcome(o, "outcome", at),
    summary: str(o, "summary", at),
    deliverables: list(o, "deliverables", at, deliverable),
    notesFor: list(o, "notes_for", at, noteFor),
    reportedAt: time(o, "reported_at", at),
  };
}

/** The file's text as one session's report; throws CapsuleReportError for anything tool-report does not write. */
function parseReport(text: string, sessionId: string, file: string): CapsuleReportProgressOnly | CapsuleReportConcluded {
  const at: At = { sessionId, file, path: "" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // The parser's own message can quote the text, so only its position is kept.
    const position = /position (\d+)/.exec((err as Error).message)?.[1];
    const where = position === undefined ? "" : ` at position ${position}`;
    throw new CapsuleReportError("malformed", sessionId, file, `not JSON: parse error${where}`, { cause: err });
  }
  if (!isObject(parsed)) throw malformed(at, "not a JSON object");

  const version = parsed.report_version;
  if (typeof version !== "number" || !Number.isSafeInteger(version)) {
    throw wrongType(at, "report_version", version, "an integer");
  }
  if (version !== 1) {
    throw new CapsuleReportError(
      "unsupported-version",
      sessionId,
      file,
      `report_version is ${version}, and the SDK reads report_version 1`,
      { reportVersion: version },
    );
  }

  const foundSessionId = str(parsed, "session_id", at);
  if (foundSessionId !== sessionId) {
    throw new CapsuleReportError("foreign-session", sessionId, file, "the file was filed for another session.", {
      foundSessionId,
    });
  }

  const capsule = str(parsed, "capsule", at);
  const concluded = bool(parsed, "concluded", at);
  const deliverables = list(parsed, "deliverables", at, deliverable);
  const notesFor = list(parsed, "notes_for", at, noteFor);
  const notes = list(parsed, "progress", at, progressNote);
  const superseded = list(parsed, "superseded", at, supersededReport);
  const revision = int(parsed, "revision", at);
  const supersededCount = int(parsed, "superseded_count", at);
  const progressCount = int(parsed, "progress_count", at);
  if (progressCount < notes.length) throw malformed(at, "progress_count is below the length of progress");
  if (supersededCount < superseded.length) throw malformed(at, "superseded_count is below the length of superseded");
  const lastProgressAt = notes.length === 0 ? undefined : notes[notes.length - 1].at;

  if (!concluded) {
    nothing(parsed, "outcome", at);
    nothing(parsed, "summary", at);
    nothing(parsed, "reported_at", at);
    if (revision !== 0) throw malformed(at, "revision is not 0 in a report that has not concluded");
    if (lastProgressAt === undefined) throw malformed(at, "progress is empty in a report that has not concluded");
    return { state: "progress-only", sessionId, path: file, capsule, notes, progressCount, lastProgressAt };
  }

  const verdict = outcome(parsed, "outcome", at);
  const summary = str(parsed, "summary", at);
  const reportedAt = time(parsed, "reported_at", at);
  if (revision < 1) throw malformed(at, "revision is below 1 in a concluded report");
  return {
    state: "concluded",
    sessionId,
    path: file,
    capsule,
    outcome: verdict,
    summary,
    deliverables,
    notesFor,
    reportedAt,
    revision,
    superseded,
    supersededCount,
    notes,
    progressCount,
    lastProgressAt,
  };
}

const FORM_KEYS = ["stateDir", "manifestPath", "capsule"] as const;

/**
 * What one session filed through tool-report: `<stateDir>/reports/<sessionId>.json`, read once.
 *
 * `from` is one of three forms: a store directory mur reported, a manifest, or an installed
 * capsule (with an optional `projectDir`); for the last two {@link resolveReportStore} asks mur
 * for the store. Only a missing file resolves as "never-reported"; neither that nor
 * "progress-only" is a success. A file that cannot be read, does not hold what tool-report
 * writes, has another `report_version`, or was filed for another session rejects with a
 * {@link CapsuleReportError}. A session id tool-report would refuse, or a `from` that is not
 * exactly one of the three forms, rejects with a TypeError before mur or the disk is touched.
 */
export async function readCapsuleReport(from: ReportStoreLocation, sessionId: string): Promise<CapsuleReport> {
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) {
    throw new TypeError(`not a session id tool-report writes under: ${JSON.stringify(sessionId)}`);
  }
  // A key set to undefined is absent, as the types allow.
  const forms = isObject(from) ? FORM_KEYS.filter((key) => from[key] !== undefined) : [];
  if (forms.length !== 1) {
    throw new TypeError("readCapsuleReport takes exactly one of stateDir, manifestPath and capsule");
  }
  if (from.projectDir !== undefined && forms[0] !== "capsule") {
    throw new TypeError("projectDir applies only to the capsule form");
  }
  if (from.stateDir !== undefined) {
    if (typeof from.stateDir !== "string" || from.stateDir === "" || !path.isAbsolute(from.stateDir)) {
      throw new TypeError(`stateDir is not an absolute path: ${JSON.stringify(from.stateDir)}`);
    }
  } else if (from.manifestPath !== undefined) {
    if (typeof from.manifestPath !== "string" || from.manifestPath === "") {
      throw new TypeError(`manifestPath is not a non-empty string: ${JSON.stringify(from.manifestPath)}`);
    }
  } else {
    checkInstalled(from.capsule, from.projectDir);
  }

  let stateDir: string;
  if (from.stateDir !== undefined) {
    stateDir = from.stateDir;
  } else if (from.manifestPath !== undefined) {
    stateDir = (await resolveReportStore(from.manifestPath, { murBinary: from.murBinary, artifact: from.artifact })).stateDir;
  } else {
    const { projectDir, artifact, murBinary } = from;
    stateDir = (await resolveReportStore(from.capsule, { projectDir, artifact, murBinary })).stateDir;
  }
  const file = path.join(stateDir, "reports", `${sessionId}.json`);

  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "ENOENT") return { state: "never-reported", sessionId, path: file };
    const detail = `the file could not be read (${typeof code === "string" ? code : (err as Error).message})`;
    throw new CapsuleReportError("unreadable", sessionId, file, detail, { cause: err });
  }
  return parseReport(text, sessionId, file);
}
