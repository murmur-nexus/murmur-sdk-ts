// Layer 1 — A2A protocol client
export { sendTask, getTask, respond, cancelTask, stopSession, getExtendedAgentCard, listTasks } from "./a2a/client.js";
export { streamTask, watchSession, subscribeToTask } from "./a2a/stream.js";
export type { WatchOptions, SubscribeOptions } from "./a2a/stream.js";
export { watchSessionReconnecting } from "./a2a/reconnect.js";
export type { ReconnectWatchOptions, ReconnectEvent, ConnectionLostEvent } from "./a2a/reconnect.js";
export type {
  TaskId,
  TaskState,
  TaskStatus,
  TaskSnapshot,
  A2AEvent,
  TaskStatusUpdateEvent,
  TaskArtifactUpdateEvent,
  TaskMessageEvent,
  TaskPromptEvent,
  TaskTextOutputEvent,
  TaskThinkingOutputEvent,
  TaskToolCallStartedEvent,
  TaskToolCallProgressEvent,
  TaskQuotaEvent,
  QuotaWindow,
  TaskSuggestedPromptEvent,
  TaskUnknownEvent,
  SessionAckEvent,
  SessionGapEvent,
  SessionLaggedEvent,
  CapsuleClosedEvent,
  ResidueItem,
  CancelResult,
  SessionStopResult,
} from "./a2a/types.js";
export {
  A2AError,
  A2ATransportError,
  A2AAbortError,
  A2AProtocolError,
  A2ARefusedError,
  A2ATaskNotCancelableError,
  A2AMethodNotServedError,
  A2ATaskNotFoundError,
  A2AContentTypeNotSupportedError,
  A2AVersionNotSupportedError,
  A2AUnauthorizedError,
} from "./a2a/errors.js";
export type { A2AErrorKind } from "./a2a/errors.js";
export type { RequestOptions } from "./a2a/request.js";
export type { SendOptions } from "./a2a/client.js";
export type { ListTasksQuery } from "./a2a/client.js";

// Layer 2 — Murmur capsule management
export { spawnCapsule, spawnInstalledCapsule, MurResumeError, MurCapabilityError } from "./capsule/launcher.js";
export { MurBinaryNotFoundError, MurCommandNotServedError, checkMurCommands } from "./capsule/murBinary.js";
export type { MurCommand, MurCommandNotServedReason } from "./capsule/murBinary.js";
export { MurListingError } from "./capsule/murListing.js";
export { CapsuleHandle } from "./capsule/handle.js";
export { CapsuleStderr } from "./capsule/stderr.js";
export { connect, CapsuleNotReachableError } from "./capsule/connector.js";
export type { LaunchOptions, LaunchResult, InstalledCapsule, AchievedContainment, ContainmentNotReportedReason } from "./capsule/launcher.js";
export { launchFormation, stopFormation, FormationLaunchError } from "./capsule/formation.js";
export type {
  FormationContainment,
  FormationDeadline,
  FormationEntry,
  FormationLaunchFailureReason,
  FormationLaunchOptions,
  FormationPeer,
  FormationStopResult,
  LaunchedFormation,
  StopFormationOptions,
} from "./capsule/formation.js";
export type { MurCapability, MurBinarySource } from "./capsule/capabilities.js";
export type { AgentCardCapabilities, AgentCardServes } from "./capsule/agent-card.js";
export { parseAgentCard } from "./capsule/agent-card.js";
export type { ParsedAgentCard } from "./capsule/agent-card.js";
export { CAPABILITY_OVERRIDE_ENV_VAR } from "./capsule/capabilities.js";
export { getConversation, getHarnessSession, SessionNotFoundError } from "./capsule/conversation.js";
export type { Conversation, ConversationMessage, ConversationOptions, HarnessSession } from "./capsule/conversation.js";
export { stripUntrustedFence } from "./capsule/fence.js";
export { removeSessionRecords, listGroupedSessions, findGroupedSession } from "./capsule/sessionCatalog.js";
export type { GroupedSession, RemovedSession, SessionCatalogOptions } from "./capsule/sessionCatalog.js";
export { readCapsuleReport, resolveReportStore, CapsuleReportError, ReportStoreNotFoundError } from "./capsule/report.js";
export type {
  CapsuleReport,
  CapsuleReportNeverReported,
  CapsuleReportProgressOnly,
  CapsuleReportConcluded,
  CapsuleReportErrorReason,
  ReportOutcome,
  ReportDeliverable,
  ReportNoteFor,
  ReportProgressNote,
  SupersededReport,
  ReportStore,
  ReportStoreLocation,
  ReportStoreNotFoundReason,
  ResolveReportStoreOptions,
  ResolveInstalledReportStoreOptions,
} from "./capsule/report.js";
export { explainScope } from "./capsule/scope.js";
export type { CapsuleScope, ScopeRoute, StateStore, ScopeInference, ExplainScopeOptions, ExplainInstalledScopeOptions } from "./capsule/scope.js";
export {
  pidAlive,
  processStartToken,
  classifyProcessState,
  capsuleUrl,
  capsuleReachable,
  listRunningCapsules,
  listRunningFormations,
  stopCapsule,
} from "./capsule/registry.js";
export type {
  CapsuleRecord,
  CapsuleStatus,
  FormationNotListed,
  ListRunningCapsulesOptions,
  ListRunningCapsulesResult,
  ListRunningFormationsResult,
  NotListedMember,
  NotListedReason,
  ProcessState,
  RunningFormation,
  StopOutcome,
} from "./capsule/registry.js";

import { spawnCapsule, spawnInstalledCapsule, type InstalledCapsule, type LaunchOptions } from "./capsule/launcher.js";
import { CapsuleHandle } from "./capsule/handle.js";

/** Spawn a Murmur capsule and wrap it in a {@link CapsuleHandle}. */
export async function launch(
  manifestPath: string,
  options?: LaunchOptions,
): Promise<CapsuleHandle> {
  const result = await spawnCapsule(manifestPath, options);
  return new CapsuleHandle(result);
}

/** Spawn an installed Murmur capsule by name and exact version and wrap it in a {@link CapsuleHandle}. */
export async function launchInstalledCapsule(
  capsule: InstalledCapsule,
  options?: LaunchOptions,
): Promise<CapsuleHandle> {
  const result = await spawnInstalledCapsule(capsule, options);
  return new CapsuleHandle(result);
}
