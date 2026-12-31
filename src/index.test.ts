import { test } from "node:test";
import assert from "node:assert/strict";
import * as sdk from "./index.js";
import type {
  TaskThinkingOutputEvent,
  TaskPromptEvent,
  TaskUnknownEvent,
  MurCapability,
  SessionCatalogOptions,
  RequestOptions,
  CapsuleRecord,
  TaskSnapshot,
  ListTasksQuery,
  SubscribeOptions,
  CapsuleStatus,
  ListRunningCapsulesOptions,
  ConversationOptions,
  RemovedSession,
  MurCommand,
  MurCommandNotServedReason,
  MurBinarySource,
  LaunchOptions,
  RunningFormation,
  ListRunningFormationsResult,
  FormationNotListed,
  NotListedMember,
  NotListedReason,
  FormationLaunchOptions,
  LaunchedFormation,
  FormationEntry,
  FormationPeer,
  FormationDeadline,
  FormationStopResult,
  StopFormationOptions,
  FormationContainment,
  FormationLaunchFailureReason,
  CapsuleReport,
  ReportStoreLocation,
  CapsuleReportErrorReason,
  AchievedContainment,
  ContainmentNotReportedReason,
  CapsuleScope,
  ScopeRoute,
  ScopeInference,
  StateStore,
  ExplainScopeOptions,
  ExplainInstalledScopeOptions,
} from "./index.js";

// Compile-time-only proof that MurCapability is nameable from a consumer's own
// signatures. Never invoked; type-checking this declaration is the assertion.
function _acceptsMurCapability(_capability: MurCapability): void {}
void _acceptsMurCapability;

// Compile-time-only proof that these type-only exports are nameable from a
// consumer's own signatures. Never invoked; type-checking these declarations
// is the assertion.
function _acceptsTaskThinkingOutputEvent(_event: TaskThinkingOutputEvent): void {}
function _acceptsTaskPromptEvent(_event: TaskPromptEvent): void {}
function _acceptsTaskUnknownEvent(_event: TaskUnknownEvent): void {}
void _acceptsTaskThinkingOutputEvent;
void _acceptsTaskPromptEvent;
void _acceptsTaskUnknownEvent;

// Compile-time-only proof that SessionCatalogOptions is nameable from a consumer's own
// signatures. Never invoked; type-checking this declaration is the assertion.
function _acceptsCatalogOptions(_o: SessionCatalogOptions): void {}
void _acceptsCatalogOptions;

// Compile-time-only proof that the door token fields are nameable from a consumer's own
// signatures. Never invoked; type-checking these declarations is the assertion.
function _acceptsRequestToken(_token: RequestOptions["token"]): void {}
function _acceptsDoorToken(_token: CapsuleRecord["doorToken"]): void {}
void _acceptsRequestToken;
void _acceptsDoorToken;

// Compile-time-only proof that the task listing and subscription types are nameable from a
// consumer's own signatures. Never invoked; type-checking these declarations is the assertion.
function _acceptsTaskSnapshot(_snapshot: TaskSnapshot): void {}
function _acceptsListTasksQuery(_query: ListTasksQuery): void {}
function _acceptsSubscribeOptions(_options: SubscribeOptions): void {}
void _acceptsTaskSnapshot;
void _acceptsListTasksQuery;
void _acceptsSubscribeOptions;

// Compile-time-only proof that the types of the mur-backed listing, conversation and
// removal calls are nameable from a consumer's own signatures. Never invoked;
// type-checking these declarations is the assertion.
function _acceptsCapsuleStatus(_status: CapsuleStatus): void {}
function _acceptsListRunningCapsulesOptions(_options: ListRunningCapsulesOptions): void {}
function _acceptsConversationOptions(_options: ConversationOptions): void {}
function _acceptsRemovedSession(_removed: RemovedSession): void {}
function _acceptsMurCommand(_command: MurCommand): void {}
function _acceptsRecordsDir(_recordsDir: CapsuleRecord["recordsDir"]): void {}
function _acceptsFormationMember(_member: CapsuleRecord["formationMember"]): void {}
void _acceptsCapsuleStatus;
void _acceptsListRunningCapsulesOptions;
void _acceptsConversationOptions;
void _acceptsRemovedSession;
void _acceptsMurCommand;
void _acceptsRecordsDir;
void _acceptsFormationMember;

// Compile-time-only proof that the formation listing's types are nameable from a consumer's own
// signatures. Never invoked; type-checking these declarations is the assertion.
function _acceptsRunningFormation(_formation: RunningFormation): void {}
function _acceptsListRunningFormationsResult(_result: ListRunningFormationsResult): void {}
void _acceptsRunningFormation;
void _acceptsListRunningFormationsResult;

// Compile-time-only proof that a formation's not-listed members are nameable from a consumer's own
// signatures, and that `notListed` may be absent. Never invoked; type-checking these declarations
// is the assertion.
function _acceptsFormationNotListed(_notListed: FormationNotListed): void {}
function _acceptsNotListedMember(_member: NotListedMember): void {}
function _acceptsNotListedReason(_reason: NotListedReason): void {}
function _notListedIsOptional(f: RunningFormation): FormationNotListed | undefined {
  return f.notListed;
}
void _acceptsFormationNotListed;
void _acceptsNotListedMember;
void _acceptsNotListedReason;
void _notListedIsOptional;

// Compile-time-only proof that `formationEntry` is a required boolean and `entryMember` may be
// absent. Never invoked; type-checking these declarations is the assertion.
function _formationEntryIsBoolean(r: CapsuleRecord): boolean {
  return r.formationEntry;
}
function _entryMemberIsOptional(f: RunningFormation): string | undefined {
  return f.entryMember;
}
void _formationEntryIsBoolean;
void _entryMemberIsOptional;

// Compile-time-only proof that a launch's deadline is nameable from a consumer's own signatures.
// Never invoked; type-checking this declaration is the assertion.
function _acceptsDeadline(_d: LaunchOptions["deadline"]): void {}
void _acceptsDeadline;

// Compile-time-only proof that a launch's containment types are nameable from a consumer's own
// signatures, and that `unconfined` is a LaunchOptions key. Never invoked; type-checking these
// declarations is the assertion.
function _acceptsAchievedContainment(_c: AchievedContainment): void {}
function _acceptsContainmentNotReportedReason(_r: ContainmentNotReportedReason): void {}
void _acceptsAchievedContainment;
void _acceptsContainmentNotReportedReason;
const _opts: LaunchOptions = { unconfined: true };
void _opts;

// Compile-time-only proof that the commands check's types are nameable from a consumer's own
// signatures, and that `mur run --json` is a MurCommand. Never invoked; type-checking these
// declarations is the assertion.
function _acceptsMurCommandNotServedReason(_reason: MurCommandNotServedReason): void {}
function _acceptsMurBinarySource(_source: MurBinarySource): void {}
void _acceptsMurCommandNotServedReason;
void _acceptsMurBinarySource;
const _run: MurCommand = "mur run --json";
void _run;

// Compile-time-only proof that the formation launch and stop types are nameable from a consumer's
// own signatures, and that `mur run --roster --json` is a MurCommand. Never invoked; type-checking
// these declarations is the assertion.
function _acceptsFormationLaunchOptions(_options: FormationLaunchOptions): void {}
function _acceptsLaunchedFormation(_formation: LaunchedFormation): void {}
function _acceptsFormationEntry(_entry: FormationEntry): void {}
function _acceptsFormationPeer(_peer: FormationPeer): void {}
function _acceptsFormationDeadline(_deadline: FormationDeadline): void {}
function _acceptsFormationStopResult(_result: FormationStopResult): void {}
function _acceptsStopFormationOptions(_options: StopFormationOptions): void {}
function _acceptsFormationContainment(_containment: FormationContainment): void {}
function _acceptsFormationLaunchFailureReason(_reason: FormationLaunchFailureReason): void {}
void _acceptsFormationLaunchOptions;
void _acceptsLaunchedFormation;
void _acceptsFormationEntry;
void _acceptsFormationPeer;
void _acceptsFormationDeadline;
void _acceptsFormationStopResult;
void _acceptsStopFormationOptions;
void _acceptsFormationContainment;
void _acceptsFormationLaunchFailureReason;
const _roster: MurCommand = "mur run --roster --json";
void _roster;

// Compile-time-only proof that the report reader's types are nameable from a consumer's own
// signatures, and that a ReportStore fits where a store directory is asked for. Never invoked;
// type-checking these declarations is the assertion.
function _acceptsCapsuleReport(_report: CapsuleReport): void {}
function _acceptsReportStoreLocation(_from: ReportStoreLocation): void {}
function _acceptsCapsuleReportErrorReason(_reason: CapsuleReportErrorReason): void {}
function _storeIsALocation(store: sdk.ReportStore): ReportStoreLocation {
  return store;
}
void _acceptsCapsuleReport;
void _acceptsReportStoreLocation;
void _acceptsCapsuleReportErrorReason;
void _storeIsALocation;
function _installedIsALocation(capsule: sdk.InstalledCapsule): ReportStoreLocation {
  return { capsule, projectDir: "/rosters/team" };
}
function _acceptsInstalledOptions(_options: sdk.ResolveInstalledReportStoreOptions): void {}
void _installedIsALocation;
void _acceptsInstalledOptions;
const _explainScope: MurCommand = "mur run --explain-scope --json";
void _explainScope;

// Compile-time-only proof that the scope reader's types are nameable from a consumer's own
// signatures, that explainScope takes a manifest path or an installed capsule, and that a
// CapsuleRecord's url may be null. Never invoked; type-checking these declarations is the assertion.
function _acceptsCapsuleScope(_scope: CapsuleScope): void {}
function _acceptsScopeRoute(_route: ScopeRoute): void {}
function _acceptsStateStore(_store: StateStore): void {}
function _acceptsScopeInference(_inference: ScopeInference): void {}
// CapsuleScope["inference"] is exactly ScopeInference | null, and CapsuleHandle's effort and
// thinking are exactly string | undefined: each assignment below type-checks in both directions.
function _readsScopeInference(scope: CapsuleScope, other: ScopeInference | null): ScopeInference | null {
  const inference: CapsuleScope["inference"] = other;
  return inference ?? scope.inference;
}
// ScopeInference.fromRoster is optional: a literal without it compiles, and reading it gives string[] | undefined.
const _inferenceWithoutRoster: ScopeInference = { model: null, effort: null, thinking: null };
function _readsFromRoster(inference: ScopeInference): string[] | undefined {
  return inference.fromRoster;
}
function _readsHandleEffort(handle: sdk.CapsuleHandle, other: string | undefined): string | undefined {
  const effort: sdk.CapsuleHandle["inferenceEffort"] = other;
  const thinking: sdk.CapsuleHandle["inferenceThinking"] = other;
  const read: string | undefined = handle.inferenceEffort ?? handle.inferenceThinking;
  return effort ?? thinking ?? read;
}
function _acceptsExplainScopeOptions(_options: ExplainScopeOptions): void {}
function _acceptsExplainInstalledScopeOptions(_options: ExplainInstalledScopeOptions): void {}
function _explainsManifest(manifestPath: string, murBinary: string): Promise<CapsuleScope> {
  return sdk.explainScope(manifestPath, { murBinary });
}
function _explainsInstalled(capsule: sdk.InstalledCapsule): Promise<CapsuleScope> {
  return sdk.explainScope(capsule, { projectDir: "/rosters/team" });
}
void _acceptsCapsuleScope;
void _acceptsScopeRoute;
void _acceptsStateStore;
void _acceptsScopeInference;
void _readsScopeInference;
void _inferenceWithoutRoster;
void _readsFromRoster;
void _readsHandleEffort;
void _acceptsExplainScopeOptions;
void _acceptsExplainInstalledScopeOptions;
void _explainsManifest;
void _explainsInstalled;
const _u: sdk.CapsuleRecord["url"] = null;
void _u;

const EXPECTED_FUNCTION_EXPORTS = [
  "CapsuleHandle",
  "CapsuleNotReachableError",
  "CapsuleReportError",
  "CapsuleStderr",
  "MurBinaryNotFoundError",
  "MurCapabilityError",
  "MurListingError",
  "MurResumeError",
  "MurCommandNotServedError",
  "ReportStoreNotFoundError",
  "SessionNotFoundError",
  "cancelTask",
  "connect",
  "findGroupedSession",
  "getConversation",
  "getHarnessSession",
  "getTask",
  "launch",
  "listGroupedSessions",
  "listTasks",
  "parseAgentCard",
  "readCapsuleReport",
  "explainScope",
  "respond",
  "sendTask",
  "removeSessionRecords",
  "resolveReportStore",
  "spawnCapsule",
  "spawnInstalledCapsule",
  "launchInstalledCapsule",
  "stopSession",
  "streamTask",
  "subscribeToTask",
  "stripUntrustedFence",
  "watchSession",
  "watchSessionReconnecting",
  "pidAlive",
  "processStartToken",
  "classifyProcessState",
  "capsuleUrl",
  "capsuleReachable",
  "listRunningCapsules",
  "listRunningFormations",
  "stopCapsule",
  "A2AError",
  "A2ATransportError",
  "A2AAbortError",
  "A2AProtocolError",
  "A2ARefusedError",
  "A2ATaskNotCancelableError",
  "A2AMethodNotServedError",
  "A2ATaskNotFoundError",
  "A2AContentTypeNotSupportedError",
  "A2AVersionNotSupportedError",
  "A2AUnauthorizedError",
  "getExtendedAgentCard",
  "checkMurCommands",
  "launchFormation",
  "stopFormation",
  "FormationLaunchError",
].sort();

const EXPECTED_CONST_EXPORTS = ["CAPABILITY_OVERRIDE_ENV_VAR"];

const EXPECTED_EXPORTS = [...EXPECTED_FUNCTION_EXPORTS, ...EXPECTED_CONST_EXPORTS].sort();

test("public export surface exposes each documented value as a function or class", () => {
  for (const name of EXPECTED_FUNCTION_EXPORTS) {
    assert.equal(
      typeof (sdk as Record<string, unknown>)[name],
      "function",
      `expected sdk.${name} to be a function`,
    );
  }
});

test("CAPABILITY_OVERRIDE_ENV_VAR is exported as the expected string constant", () => {
  assert.equal(sdk.CAPABILITY_OVERRIDE_ENV_VAR, "MURMUR_ASSERT_CAPABILITIES");
});

test("public export surface has no undocumented additions or removals", () => {
  assert.deepEqual(Object.keys(sdk).sort(), EXPECTED_EXPORTS);
});

// Assembled, in the title too, so that src/ never spells a removed name and a grep
// for it stays a check that nothing still uses it.
const RECORDS_GROUP = "records" + "Group";
const RUNNING_DIR = "running" + "Dir";
const LIST_SESSIONS = "list" + "Sessions";

test(`the package exports none of ${RECORDS_GROUP}, sessionRecordsDir, ${RUNNING_DIR} or ${LIST_SESSIONS}`, () => {
  for (const name of [RECORDS_GROUP, "sessionRecordsDir", RUNNING_DIR, LIST_SESSIONS]) {
    assert.equal((sdk as Record<string, unknown>)[name], undefined, name);
  }
});

const VERSION_FLOOR = "MIN_MUR" + "_VERSION";
const VERSION_CHECK = "checkMur" + "Version";
const VERSION_ERROR = "MurVersion" + "Error";

test("the package exports no version floor, version check or version error", () => {
  for (const name of [VERSION_FLOOR, VERSION_CHECK, VERSION_ERROR]) {
    assert.equal((sdk as Record<string, unknown>)[name], undefined, name);
  }
});

test("MurCommandNotServedError is constructible by a caller and carries what it was given", () => {
  const err = new sdk.MurCommandNotServedError("/m", "$PATH", "mur trace rm --json", "other-schema", { served: 3 });
  assert.equal(err.needed, 1);
  assert.equal(err.served, 3);
  assert.equal(err.murVersion, undefined);
  assert.equal(err.reason, "other-schema");
  assert.ok(err instanceof Error);
});

const LISTING_UNSUPPORTED = "MurListing" + "UnsupportedError";

test(`the package exports no ${LISTING_UNSUPPORTED}`, () => {
  assert.equal((sdk as Record<string, unknown>)[LISTING_UNSUPPORTED], undefined);
});
