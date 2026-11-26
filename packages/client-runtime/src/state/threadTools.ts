import {
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ThreadToolsReadCapabilities,
  ThreadToolsReadError,
  ToolkitPolicySummary,
  authScopeRequiredResponse,
  isProviderNativeSubagentThread,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type ExecutionEnvironmentCapabilities,
  type OrchestrationV2AppThread,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadId,
  type ThreadToolsReadInput,
  type ThreadToolsSnapshot,
} from "@t3tools/contracts";
import type { TeamHostProfile } from "@t3tools/contracts/teamHostAccess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { RpcClientError } from "effect/rpc";

import {
  ConnectionBlockedError,
  type ConnectionAttemptError,
  type PreparedConnection,
  type TeamHostHttpAuthorization,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type {
  TeamHostConnection,
  TeamHostConnectionState,
} from "../connection/teamHostConnections.ts";
import {
  EnvironmentRpcUnavailableError,
  isAuthorizationFailure,
  isRpcClientError,
  requestThreadToolsRead,
  requestThreadToolsReadInSession,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell, ThreadStructure } from "./models.ts";
import {
  applyServerConfigProjection,
  type ServerConfigProjection,
} from "./serverConfigProjection.ts";
import {
  environmentSessionGenerationAtom,
  followStreamInEnvironment,
  provideAtomRuntime,
  provideSessionRpcPermissionGuard,
} from "./runtime.ts";
import { sessionDeniesScope } from "./session.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { THREAD_SNAPSHOT_IDLE_TTL_MS } from "./threadRetention.ts";
import type {
  ThreadToolsOwnerAttribution,
  ThreadToolsReadErrorReason,
  ThreadToolsReadKey,
  ThreadToolsReadState,
} from "./threadToolsFixtures.ts";

export type {
  ThreadToolsCopyKey,
  ThreadToolsOwnerAttribution,
  ThreadToolsReadErrorReason,
  ThreadToolsReadKey,
  ThreadToolsReadState,
} from "./threadToolsFixtures.ts";

export interface ThreadToolsDirectReadRequest {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly expanded: boolean;
}

export type ThreadToolsTargetResolution =
  | { readonly kind: "self"; readonly targetThreadId: ThreadId }
  | {
      readonly kind: "owning_thread";
      readonly targetThreadId: ThreadId;
      readonly ownerTitle?: string;
    }
  | { readonly kind: "unattributable" };

export function sameThreadToolsTarget(
  left: ThreadToolsTargetResolution | null,
  right: ThreadToolsTargetResolution | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null || left.kind !== right.kind) return false;
  if (left.kind === "unattributable") return true;
  if (left.kind === "self") {
    return left.targetThreadId === (right as typeof left).targetThreadId;
  }
  const other = right as typeof left;
  return left.targetThreadId === other.targetThreadId && left.ownerTitle === other.ownerTitle;
}

export type ThreadToolsLineageLookupRow = {
  readonly id?: ThreadId | undefined;
  readonly title?: string | null | undefined;
  readonly lineage?: OrchestrationV2AppThread["lineage"] | undefined;
  readonly creationSource?: OrchestrationV2AppThread["creationSource"] | undefined;
  readonly deletedAt?: OrchestrationV2AppThread["deletedAt"] | string | null | undefined;
};

const MAX_THREAD_TOOLS_ANCESTOR_DEPTH = 16;

function isDeletedLineageRow(row: ThreadToolsLineageLookupRow): boolean {
  return row.deletedAt !== null && row.deletedAt !== undefined;
}

export interface AncestorTombstone {
  readonly deletedSequence: number | undefined;
}

/**
 * Reconciles a watched ancestor's passive detail and shell observations against any
 * observed deletion tombstone so closing a deleted owner's detail before shell catch-up
 * never falls back to its stale shell row while cold owners keep shell attribution.
 */
export function reconcileWatchedAncestorRow(input: {
  readonly getTombstone: () => AncestorTombstone | undefined;
  readonly setTombstone: (next: AncestorTombstone | undefined) => void;
  readonly detailRow: ThreadToolsLineageLookupRow | null;
  readonly detailDeleted: boolean;
  readonly detailSequence: number | undefined;
  readonly shellRow: ThreadToolsLineageLookupRow | null;
  readonly shellSequence: number | undefined;
}): ThreadToolsLineageLookupRow | null {
  const {
    getTombstone,
    setTombstone,
    detailRow,
    detailDeleted,
    detailSequence,
    shellRow,
    shellSequence,
  } = input;
  const detailObservedDeleted =
    detailDeleted || (detailRow !== null && isDeletedLineageRow(detailRow));

  if (detailObservedDeleted) {
    const existing = getTombstone();
    const deletedSequence =
      detailSequence !== undefined && detailSequence > 0
        ? existing?.deletedSequence !== undefined
          ? Math.max(existing.deletedSequence, detailSequence)
          : detailSequence
        : existing?.deletedSequence;
    setTombstone({ deletedSequence });
    return null;
  }

  // A live non-deleted detail observation supersedes any prior tombstone.
  if (detailRow !== null) {
    if (getTombstone() !== undefined) {
      setTombstone(undefined);
    }
    return detailRow;
  }

  // Passive detail is absent (cold or closed). Suppress stale shell fallback after an
  // observed tombstone until shell catches up or a newer authoritative observation arrives.
  const tombstone = getTombstone();
  if (tombstone !== undefined) {
    if (shellRow === null || isDeletedLineageRow(shellRow)) {
      setTombstone(undefined);
      return null;
    }
    if (
      tombstone.deletedSequence !== undefined &&
      shellSequence !== undefined &&
      shellSequence > tombstone.deletedSequence
    ) {
      setTombstone(undefined);
      return shellRow;
    }
    return null;
  }

  // A cold ancestor never observed deleted keeps its shell attribution.
  return shellRow;
}

function isNativeSubagentRow(row: ThreadToolsLineageLookupRow | null | undefined): boolean {
  if (row === null || row === undefined) return false;
  if (row.lineage === undefined || row.creationSource === undefined) return false;
  return isProviderNativeSubagentThread({
    lineage: row.lineage,
    creationSource: row.creationSource,
  });
}

/**
 * Resolves the owning thread for `threadId`; native children require positive attribution
 * to a verified non-native ancestor, otherwise `unattributable` with zero Tools reads.
 */
export function resolveThreadToolsTarget(
  threadId: ThreadId,
  lookup: (id: ThreadId) => ThreadToolsLineageLookupRow | null | undefined,
): ThreadToolsTargetResolution {
  const current = lookup(threadId);
  if (!isNativeSubagentRow(current)) {
    return { kind: "self", targetThreadId: threadId };
  }
  const visited = new Set<ThreadId>([threadId]);
  if (current?.id !== undefined) visited.add(current.id);
  let parentId = current?.lineage?.parentThreadId ?? null;
  for (let depth = 0; depth < MAX_THREAD_TOOLS_ANCESTOR_DEPTH && parentId !== null; depth += 1) {
    if (visited.has(parentId)) {
      return { kind: "unattributable" };
    }
    visited.add(parentId);
    const ancestor = lookup(parentId);
    if (
      ancestor === null ||
      ancestor === undefined ||
      isDeletedLineageRow(ancestor) ||
      (ancestor.id !== undefined && ancestor.id !== parentId) ||
      ancestor.lineage === undefined ||
      ancestor.creationSource === undefined
    ) {
      return { kind: "unattributable" };
    }
    if (!isNativeSubagentRow(ancestor)) {
      const trimmedTitle = ancestor.title?.trim();
      return trimmedTitle !== undefined && trimmedTitle.length > 0
        ? { kind: "owning_thread", targetThreadId: parentId, ownerTitle: trimmedTitle }
        : { kind: "owning_thread", targetThreadId: parentId };
    }
    parentId = ancestor.lineage.parentThreadId;
  }
  return { kind: "unattributable" };
}

export type ThreadToolsEnvironmentCapabilities = Partial<ExecutionEnvironmentCapabilities> &
  Partial<ThreadToolsReadCapabilities>;

export type ThreadWithToolkitPolicySummary = {
  readonly toolkitPolicySummary?: ToolkitPolicySummary | undefined;
};

export interface ThreadToolsDirectContext {
  readonly capability: "unknown" | "supported" | "unsupported" | "unavailable";
  readonly grant: "unknown" | "allowed" | "forbidden" | "lookup_failed";
  readonly grantGeneration: number;
  readonly transportConnected?: boolean | undefined;
  readonly target?: ThreadToolsTargetResolution | undefined;
  readonly attachmentSignature: string;
  readonly attachmentIdentityDisagrees?: boolean | undefined;
  readonly attachmentGeneration?: number | undefined;
  readonly summary?: ToolkitPolicySummary | undefined;
  readonly summaryVersionKey?: string | undefined;
  readonly settingsSignature: string;
  /** Hook for Package E.1: bump when a Set/Reset receipt commits for this thread. */
  readonly policyReceiptGeneration?: number | undefined;
}

export type ThreadToolsReadFailure =
  | ThreadToolsReadError
  | EnvironmentAuthorizationError
  | RpcClientError.RpcClientError
  | Error;

export type ThreadToolsReadFn<E = ThreadToolsReadFailure> = (
  target: {
    readonly environmentId: EnvironmentId;
    readonly input: ThreadToolsReadInput;
  },
  registry: AtomRegistry.AtomRegistry,
  key: ThreadToolsReadKey,
) => Effect.Effect<ThreadToolsSnapshot, E>;

const decodeReadCapabilities = Schema.decodeUnknownOption(ThreadToolsReadCapabilities);
const decodePolicySummary = Schema.decodeUnknownOption(ToolkitPolicySummary);
const isThreadToolsReadError = Schema.is(ThreadToolsReadError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isEnvironmentNotRegisteredError = Schema.is(
  EnvironmentRegistry.EnvironmentNotRegisteredError,
);
const isEnvironmentRpcUnavailableError = Schema.is(EnvironmentRpcUnavailableError);
const isConnectionBlockedError = Schema.is(ConnectionBlockedError);

class TeamHostToolsUnsupportedError extends Schema.TaggedError<TeamHostToolsUnsupportedError>()(
  "TeamHostToolsUnsupportedError",
  {},
) {}

class TeamHostLeaseEndedError extends Schema.TaggedError<TeamHostLeaseEndedError>()(
  "TeamHostLeaseEndedError",
  {},
) {}

function isTeamHostToolsUnsupportedError(error: unknown): error is TeamHostToolsUnsupportedError {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "TeamHostToolsUnsupportedError"
  );
}

function isTeamHostLeaseEndedError(error: unknown): error is TeamHostLeaseEndedError {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "TeamHostLeaseEndedError"
  );
}

const COLLAPSED_STATE = Object.freeze({ status: "collapsed" as const });
const COLLAPSED_ATOM = Atom.make<ThreadToolsReadState>(COLLAPSED_STATE).pipe(
  Atom.withLabel("thread-tools:collapsed"),
);

const MAX_ECMA_TIME_MS = 8_640_000_000_000_000;
const threadToolsDateFormattersByLocale = new Map<string, Intl.DateTimeFormat>();

/**
 * Formats an epoch millisecond timestamp from a thread-tools snapshot, returning
 * `null` for values outside ECMA-262 Date bounds (such as `8640000000000001`) or
 * otherwise unformattable inputs instead of throwing `RangeError`.
 */
export function formatThreadToolsTimestamp(epochMs: number, locale: string): string | null {
  if (!Number.isFinite(epochMs) || Math.abs(epochMs) > MAX_ECMA_TIME_MS) {
    return null;
  }
  let formatter = threadToolsDateFormattersByLocale.get(locale);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
      threadToolsDateFormattersByLocale.set(locale, formatter);
    } catch {
      return null;
    }
  }
  try {
    return formatter.format(epochMs);
  } catch {
    return null;
  }
}

export function supportsThreadToolsRead(
  capabilities: ThreadToolsEnvironmentCapabilities | null | undefined,
): boolean {
  return capabilities?.threadToolsReadVersion === 1;
}

export function selectThreadToolkitPolicySummary(
  thread: unknown,
): ToolkitPolicySummary | undefined {
  if (thread === null || typeof thread !== "object" || !("toolkitPolicySummary" in thread)) {
    return undefined;
  }
  const candidate = (thread as { readonly toolkitPolicySummary?: unknown }).toolkitPolicySummary;
  if (candidate === undefined) return undefined;
  return Option.getOrUndefined(decodePolicySummary(candidate));
}

export interface ToolkitPolicySummaryStreamInput {
  readonly source: unknown;
  readonly sequence?: number | undefined;
}

export interface ToolkitPolicySummaryObservation {
  readonly summary: ToolkitPolicySummary | undefined;
  readonly present: boolean;
  readonly source: "detail" | "shell" | "none";
  readonly hasObservedSummary: boolean;
  readonly removalCount: number;
  readonly versionKey: string;
}

export const EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION: ToolkitPolicySummaryObservation = {
  summary: undefined,
  present: false,
  source: "none",
  hasObservedSummary: false,
  removalCount: 0,
  versionKey: "absent:0",
};

interface StreamSummaryMemory {
  readonly present: boolean;
  readonly summaryKey: string | null;
}

interface PendingUnsequencedRemoval {
  readonly by: "detail" | "shell";
  readonly supersededSummaryKey: string | null;
  readonly supersededRevision: number | null;
}

export interface ToolkitPolicySummaryTrackerState {
  readonly observation: ToolkitPolicySummaryObservation;
  readonly detail: StreamSummaryMemory | null;
  readonly shell: StreamSummaryMemory | null;
  readonly absentAtSequence: number | null;
  readonly pendingUnsequencedRemoval: PendingUnsequencedRemoval | null;
}

export const INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER: ToolkitPolicySummaryTrackerState = {
  observation: EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  detail: null,
  shell: null,
  absentAtSequence: null,
  pendingUnsequencedRemoval: null,
};

function formatPolicySummaryKey(summary: ToolkitPolicySummary): string {
  return `${summary.version}:${summary.revision}:${summary.restrictedWork}:${summary.unknownOffCount}:${summary.off.join(",")}`;
}

/**
 * Advances the unified detail+shell policy-summary observer across direct and Team Host
 * surfaces. Tracks authoritative absence watermarks (including initialization after streams
 * diverge) so delayed earlier revisions cannot resurrect a removed summary, while keeping
 * legacy servers that never send a summary quiet (`absent:0`).
 */
export function advanceToolkitPolicySummaryTracker(
  previous: ToolkitPolicySummaryTrackerState,
  input: {
    readonly detail: ToolkitPolicySummaryStreamInput | null;
    readonly shell: ToolkitPolicySummaryStreamInput | null;
  },
): ToolkitPolicySummaryTrackerState {
  const { detail, shell } = input;
  const detailSummary =
    detail === null ? undefined : selectThreadToolkitPolicySummary(detail.source);
  const shellSummary = shell === null ? undefined : selectThreadToolkitPolicySummary(shell.source);
  const detailKey = detailSummary === undefined ? null : formatPolicySummaryKey(detailSummary);
  const shellKey = shellSummary === undefined ? null : formatPolicySummaryKey(shellSummary);
  const detailSeq =
    detail?.sequence !== undefined && detail.sequence > 0 ? detail.sequence : undefined;
  const shellSeq = shell?.sequence !== undefined && shell.sequence > 0 ? shell.sequence : undefined;

  let selectedSummary: ToolkitPolicySummary | undefined;
  let selectedSource: "detail" | "shell" | "none";
  let selectedSeq: number | undefined;
  let pendingUnsequencedRemoval = previous.pendingUnsequencedRemoval;

  if (detail === null && shell === null) {
    selectedSummary = undefined;
    selectedSource = "none";
    selectedSeq = undefined;
    pendingUnsequencedRemoval = null;
  } else if (detail === null || shell === null) {
    const onlyShell = detail === null;
    const candidate = onlyShell ? shellSummary : detailSummary;
    const seq = onlyShell ? shellSeq : detailSeq;
    selectedSource = onlyShell ? "shell" : "detail";
    if (
      candidate !== undefined &&
      previous.absentAtSequence !== null &&
      (seq === undefined || seq <= previous.absentAtSequence)
    ) {
      pendingUnsequencedRemoval = null;
      selectedSummary = undefined;
      selectedSeq = previous.absentAtSequence;
    } else if (
      seq === undefined &&
      candidate !== undefined &&
      previous.pendingUnsequencedRemoval !== null &&
      ((onlyShell && previous.pendingUnsequencedRemoval.by === "detail") ||
        (!onlyShell && previous.pendingUnsequencedRemoval.by === "shell")) &&
      previous.pendingUnsequencedRemoval.supersededRevision !== null &&
      candidate.revision <= previous.pendingUnsequencedRemoval.supersededRevision
    ) {
      selectedSummary = undefined;
      selectedSource = previous.pendingUnsequencedRemoval.by;
      selectedSeq = undefined;
    } else {
      pendingUnsequencedRemoval = null;
      selectedSummary = candidate;
      selectedSeq = seq;
    }
  } else if (detailSeq !== undefined && shellSeq !== undefined) {
    pendingUnsequencedRemoval = null;
    if (shellSeq > detailSeq) {
      selectedSummary = shellSummary;
      selectedSource = "shell";
      selectedSeq = shellSeq;
    } else {
      selectedSummary = detailSummary;
      selectedSource = "detail";
      selectedSeq = detailSeq;
    }
    if (
      selectedSummary !== undefined &&
      previous.absentAtSequence !== null &&
      selectedSeq <= previous.absentAtSequence
    ) {
      selectedSummary = undefined;
      selectedSeq = previous.absentAtSequence;
    }
  } else if (detailSeq !== undefined || shellSeq !== undefined) {
    // A live observation with an authoritative per-row sequence outranks a conflicting
    // row of unknown provenance (such as a rehydrated shell cache display seed).
    pendingUnsequencedRemoval = null;
    let liveSeq: number;
    if (detailSeq !== undefined) {
      selectedSummary = detailSummary;
      selectedSource = "detail";
      liveSeq = detailSeq;
    } else {
      selectedSummary = shellSummary;
      selectedSource = "shell";
      liveSeq = shellSeq as number;
    }
    selectedSeq = liveSeq;
    if (
      selectedSummary !== undefined &&
      previous.absentAtSequence !== null &&
      liveSeq <= previous.absentAtSequence
    ) {
      selectedSummary = undefined;
      selectedSeq = previous.absentAtSequence;
    }
  } else {
    const shellRemoved = previous.shell?.present === true && shellSummary === undefined;
    const detailRemoved = previous.detail?.present === true && detailSummary === undefined;
    const divergedDetailAbsentInit =
      previous.detail === null && detailSummary === undefined && shellSummary !== undefined;
    let shellSupersededRemoval = false;

    if (detailSummary === undefined && shellSummary === undefined) {
      pendingUnsequencedRemoval = null;
    } else if (
      shellRemoved &&
      detailSummary !== undefined &&
      detailKey === previous.detail?.summaryKey
    ) {
      pendingUnsequencedRemoval = {
        by: "shell",
        supersededSummaryKey: detailKey,
        supersededRevision: detailSummary.revision,
      };
    } else if (
      (detailRemoved && shellSummary !== undefined && shellKey === previous.shell?.summaryKey) ||
      divergedDetailAbsentInit
    ) {
      pendingUnsequencedRemoval = {
        by: "detail",
        supersededSummaryKey: shellKey,
        supersededRevision: shellSummary.revision,
      };
    } else if (pendingUnsequencedRemoval !== null) {
      if (pendingUnsequencedRemoval.by === "shell") {
        if (
          shellSummary !== undefined ||
          (detailSummary !== undefined &&
            detailKey !== pendingUnsequencedRemoval.supersededSummaryKey &&
            (pendingUnsequencedRemoval.supersededRevision === null ||
              detailSummary.revision > pendingUnsequencedRemoval.supersededRevision))
        ) {
          pendingUnsequencedRemoval = null;
        }
      } else if (detailSummary !== undefined) {
        pendingUnsequencedRemoval = null;
      } else if (
        shellSummary !== undefined &&
        shellKey !== pendingUnsequencedRemoval.supersededSummaryKey &&
        (pendingUnsequencedRemoval.supersededRevision === null ||
          shellSummary.revision > pendingUnsequencedRemoval.supersededRevision)
      ) {
        pendingUnsequencedRemoval = null;
        shellSupersededRemoval = true;
      }
    }

    if (pendingUnsequencedRemoval !== null) {
      selectedSummary = undefined;
      selectedSource = pendingUnsequencedRemoval.by;
      selectedSeq = pendingUnsequencedRemoval.by === "shell" ? shellSeq : detailSeq;
    } else if (shellSupersededRemoval) {
      selectedSummary = shellSummary;
      selectedSource = "shell";
      selectedSeq = shellSeq;
    } else if (
      detailSummary !== undefined &&
      shellSummary !== undefined &&
      shellSummary.revision > detailSummary.revision
    ) {
      selectedSummary = shellSummary;
      selectedSource = "shell";
      selectedSeq = shellSeq;
    } else {
      selectedSummary = detailSummary;
      selectedSource = "detail";
      selectedSeq = detailSeq;
    }
  }

  const present = selectedSummary !== undefined;
  const hasObservedSummary = previous.observation.hasObservedSummary || present;
  const removedNow = previous.observation.present && !present;
  const removalCount = removedNow
    ? previous.observation.removalCount + 1
    : previous.observation.removalCount;
  const absentAtSequence = present
    ? null
    : selectedSeq !== undefined
      ? previous.absentAtSequence === null
        ? selectedSeq
        : Math.max(previous.absentAtSequence, selectedSeq)
      : previous.absentAtSequence;
  const versionKey =
    selectedSummary !== undefined
      ? `present:${formatPolicySummaryKey(selectedSummary)}`
      : hasObservedSummary
        ? `removed:${removalCount}`
        : "absent:0";

  const observation =
    previous.observation.versionKey === versionKey &&
    previous.observation.present === present &&
    previous.observation.source === selectedSource &&
    previous.observation.hasObservedSummary === hasObservedSummary &&
    previous.observation.removalCount === removalCount
      ? previous.observation
      : {
          summary: selectedSummary,
          present,
          source: selectedSource,
          hasObservedSummary,
          removalCount,
          versionKey,
        };

  return {
    observation,
    detail:
      detail === null ? null : { present: detailSummary !== undefined, summaryKey: detailKey },
    shell: shell === null ? null : { present: shellSummary !== undefined, summaryKey: shellKey },
    absentAtSequence,
    pendingUnsequencedRemoval,
  };
}

export function selectLinkedThreadToolsState(input: {
  readonly expanded: boolean;
  readonly summary?: ToolkitPolicySummary | undefined;
}):
  | { readonly status: "collapsed" }
  | { readonly status: "linked"; readonly summary?: ToolkitPolicySummary } {
  if (!input.expanded) return COLLAPSED_STATE;
  return input.summary === undefined
    ? { status: "linked" }
    : { status: "linked", summary: input.summary };
}

type AttachmentProjectionSlice = {
  readonly thread: Pick<ThreadStructure["thread"], "activeProviderThreadId" | "providerInstanceId">;
  readonly providerThreads: ReadonlyArray<
    Pick<
      ThreadStructure["providerThreads"][number],
      "id" | "providerInstanceId" | "providerSessionId"
    > & {
      readonly nativeThreadRef?:
        | {
            readonly driver?: string | undefined;
            readonly nativeId?: string | null | undefined;
            readonly fingerprint?: string | undefined;
          }
        | null
        | undefined;
    }
  >;
  readonly providerSessions: ReadonlyArray<
    Pick<
      ThreadStructure["providerSessions"][number],
      "id" | "providerInstanceId" | "status" | "createdAt"
    >
  >;
};

type AttachmentShellSlice = {
  readonly activeProviderThreadId: EnvironmentThreadShell["activeProviderThreadId"];
  readonly providerInstanceId: EnvironmentThreadShell["providerInstanceId"] | null;
};

function sessionLifecyclePhase(
  status: ThreadStructure["providerSessions"][number]["status"],
): "starting" | "live" | "stopped" | "error" {
  switch (status) {
    case "starting":
      return "starting";
    case "ready":
    case "running":
    case "waiting":
      return "live";
    case "stopped":
      return "stopped";
    case "error":
      return "error";
  }
}

const UNLOADED_ATTACHMENT_SIGNATURE = "unloaded";

function attachmentSignatureHasLiveSession(signature: string): boolean {
  if (signature === UNLOADED_ATTACHMENT_SIGNATURE) return false;
  if (signature.startsWith("shell:")) {
    const parts = signature.slice("shell:".length).split("|");
    return parts[1] !== "none";
  }
  if (signature.startsWith("detail:")) {
    const parts = signature.slice("detail:".length).split("|");
    return parts[1] !== "none" || (parts[3] ?? "").includes(":live:");
  }
  return false;
}

function detailAttachmentIdentity(projection: AttachmentProjectionSlice): string {
  const activeThreadId = projection.thread.activeProviderThreadId;
  const activeProviderThread =
    activeThreadId === null
      ? undefined
      : projection.providerThreads.find((candidate) => candidate.id === activeThreadId);
  const instanceId =
    activeProviderThread?.providerInstanceId ?? projection.thread.providerInstanceId ?? "none";
  return `${instanceId}|${activeThreadId ?? "none"}`;
}

function shellAttachmentIdentity(shell: AttachmentShellSlice): string {
  return `${shell.providerInstanceId ?? "none"}|${shell.activeProviderThreadId ?? "none"}`;
}

/**
 * Whether warm detail and shell currently report different `(providerInstanceId, activeProviderThreadId)`
 * identities, indicating an in-flight structural switch across streams.
 */
function threadToolsAttachmentIdentityDisagrees(
  projection: AttachmentProjectionSlice | null,
  shell: AttachmentShellSlice | null,
): boolean {
  if (projection === null || shell === null) return false;
  return detailAttachmentIdentity(projection) !== shellAttachmentIdentity(shell);
}

function isInitialAttachmentHydration(
  previous: string,
  next: string,
  lastSnapshot: ThreadToolsSnapshot | undefined,
): boolean {
  if (previous === next) return false;
  if (next.includes("|shell:")) return false;
  if (lastSnapshot?.attachment.state === "unattached" && attachmentSignatureHasLiveSession(next)) {
    return false;
  }
  if (previous === UNLOADED_ATTACHMENT_SIGNATURE) {
    return next.startsWith("shell:") || next.startsWith("detail:");
  }
  if (previous.startsWith("shell:") && next.startsWith("detail:")) {
    const shellBody = previous.slice("shell:".length);
    const detailParts = next.slice("detail:".length).split("|");
    return `${detailParts[0] ?? ""}|${detailParts[1] ?? ""}` === shellBody;
  }
  return false;
}

/**
 * Stable across per-turn `ready`/`running`/`waiting` ticks, but changes on attach, detach,
 * provider switch (including shell-first switches while warm detail lags), or a fresh session
 * incarnation even when the provider reuses a native ID.
 */
export function deriveThreadToolsAttachmentSignature(
  projection: AttachmentProjectionSlice | null,
  shell: AttachmentShellSlice | null,
): string {
  if (projection === null && shell === null) {
    return UNLOADED_ATTACHMENT_SIGNATURE;
  }
  if (projection === null) {
    return `shell:${shellAttachmentIdentity(shell!)}`;
  }
  const activeThreadId = projection.thread.activeProviderThreadId;
  const activeProviderThread =
    activeThreadId === null
      ? undefined
      : projection.providerThreads.find((candidate) => candidate.id === activeThreadId);
  const detailIdentity = detailAttachmentIdentity(projection);
  const sessions = projection.providerSessions
    .map(
      (session) =>
        `${session.id}:${session.providerInstanceId}:${sessionLifecyclePhase(session.status)}:${DateTime.toEpochMillis(session.createdAt)}`,
    )
    .sort()
    .join(",");
  const nativeThreadRef = activeProviderThread?.nativeThreadRef;
  const nativeThreadKey =
    nativeThreadRef == null
      ? ""
      : `${nativeThreadRef.driver ?? ""}:${nativeThreadRef.nativeId ?? ""}:${nativeThreadRef.fingerprint ?? ""}`;
  const base = `detail:${detailIdentity}|${activeProviderThread?.providerSessionId ?? "none"}|${sessions}|${nativeThreadKey}`;
  if (shell !== null) {
    const shellIdentity = shellAttachmentIdentity(shell);
    if (shellIdentity !== detailIdentity) {
      return `${base}|shell:${shellIdentity}`;
    }
  }
  return base;
}

function selectThreadAttachmentGeneration(
  detailThread: unknown,
  shellThread: unknown,
): number | undefined {
  const read = (source: unknown): number | undefined => {
    if (source === null || typeof source !== "object") return undefined;
    const value = (source as { readonly attachmentGeneration?: unknown }).attachmentGeneration;
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
  };
  const detailGen = read(detailThread);
  const shellGen = read(shellThread);
  if (detailGen !== undefined && shellGen !== undefined) {
    return Math.max(detailGen, shellGen);
  }
  return detailGen ?? shellGen;
}

export function deriveThreadToolsSettingsSignature(
  config: {
    readonly capabilities: Partial<
      Pick<ExecutionEnvironmentCapabilities, "issues" | "pullRequests">
    >;
    readonly settings?:
      | Pick<
          ServerConfig["settings"],
          | "enableAgentBrowserAccess"
          | "enableDeviceSupport"
          | "enableAgentDeviceAccess"
          | "linkedEnvironmentsEnabled"
          | "projectSettingsOverrides"
        >
      | undefined;
  } | null,
  projectId: ProjectId | null,
): string {
  if (config === null || config.settings === undefined) return "none";
  const override =
    projectId === null ? undefined : config.settings.projectSettingsOverrides?.[projectId];
  const browser = override?.enableAgentBrowserAccess ?? config.settings.enableAgentBrowserAccess;
  const agentDevice = override?.enableAgentDeviceAccess ?? config.settings.enableAgentDeviceAccess;
  return [
    `browser:${browser ? 1 : 0}`,
    `deviceHub:${config.settings.enableDeviceSupport ? 1 : 0}`,
    `agentDevice:${agentDevice ? 1 : 0}`,
    `links:${config.settings.linkedEnvironmentsEnabled ? 1 : 0}`,
    `issues:${config.capabilities.issues === true ? 1 : 0}`,
    `prs:${config.capabilities.pullRequests === true ? 1 : 0}`,
  ].join("|");
}

function sameStringList(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function summarySignature(summary: ToolkitPolicySummary | undefined): string {
  if (summary === undefined) return "absent";
  return `${summary.version}:${summary.revision}:${summary.restrictedWork}:${summary.unknownOffCount}:${summary.off.join(",")}`;
}

function snapshotMatchesSummary(
  snapshot: ThreadToolsSnapshot | undefined,
  summary: ToolkitPolicySummary | undefined,
): boolean {
  if (snapshot === undefined || summary === undefined) return false;
  return (
    snapshot.policy.revision === summary.revision &&
    snapshot.policy.unknownOffCount === summary.unknownOffCount &&
    snapshot.policy.restrictedWork === summary.restrictedWork &&
    sameStringList(snapshot.policy.off, summary.off)
  );
}

function mapReadErrorReason(cause: Cause.Cause<unknown>): ThreadToolsReadErrorReason {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  if (isThreadToolsReadError(error)) return error.reason;
  if (isEnvironmentRpcUnavailableError(error) && error.reason === "permission_check_failed") {
    return "permission_check_failed";
  }
  if (Cause.isTimeoutError(error)) return "timeout";
  if (
    isRpcClientError(error) &&
    error.reason._tag === "RpcClientDefect" &&
    /timeout/i.test(error.reason.message)
  ) {
    return "timeout";
  }
  return "unavailable";
}

function isAuthErrorCause(cause: Cause.Cause<unknown>): boolean {
  if (isAuthorizationFailure(cause)) return true;
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  if (isEnvironmentAuthorizationError(error)) return true;
  return (
    isConnectionBlockedError(error) &&
    (error.reason === "permission" || error.reason === "authentication")
  );
}

interface DestinationSlot<E> {
  mounted: boolean;
  mountEpoch: number;
  requestGeneration: number;
  hasStartedFetch: boolean;
  grantGeneration: number;
  lastTargetThreadId: ThreadId | undefined;
  lastManualRefresh: number;
  lastAttachmentSignature: string;
  lastAttachmentIdentityDisagrees: boolean;
  lastAttachmentGeneration: number | undefined;
  lastSettingsSignature: string;
  lastPolicyReceiptGeneration: number | undefined;
  lastSummaryPresent: boolean;
  lastSummarySignature: string;
  lastSummaryVersionKey: string;
  reconciledRevision: number | undefined;
  reconciledAttachmentGeneration: number | undefined;
  currentContext: ThreadToolsDirectContext | undefined;
  lastSnapshot: ThreadToolsSnapshot | undefined;
  state: ThreadToolsReadState;
  activeFiber: Fiber.Fiber<ThreadToolsSnapshot, E> | undefined;
}

function makeFreshSlot<E>(): DestinationSlot<E> {
  return {
    mounted: false,
    mountEpoch: 0,
    requestGeneration: 0,
    hasStartedFetch: false,
    grantGeneration: -1,
    lastTargetThreadId: undefined,
    lastManualRefresh: 0,
    lastAttachmentSignature: "",
    lastAttachmentIdentityDisagrees: false,
    lastAttachmentGeneration: undefined,
    lastSettingsSignature: "",
    lastPolicyReceiptGeneration: undefined,
    lastSummaryPresent: false,
    lastSummarySignature: "absent",
    lastSummaryVersionKey: EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION.versionKey,
    reconciledRevision: undefined,
    reconciledAttachmentGeneration: undefined,
    currentContext: undefined,
    lastSnapshot: undefined,
    state: COLLAPSED_STATE,
    activeFiber: undefined,
  };
}

function cancelActiveFiber<E>(slot: DestinationSlot<E>): void {
  const fiber = slot.activeFiber;
  slot.activeFiber = undefined;
  if (fiber !== undefined) {
    // Advance requestGeneration before interrupting so the cancelled fiber's
    // observer ignores its interrupt exit while un-superseded external interrupts still settle.
    slot.requestGeneration += 1;
    Effect.runFork(Fiber.interrupt(fiber));
  }
}

export function createThreadToolsAtoms<E = ThreadToolsReadFailure>(options: {
  readonly contextAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<ThreadToolsDirectContext>;
  readonly read: ThreadToolsReadFn<E>;
  readonly watermarkIdleTtlMs?: number;
  readonly onRefresh?: (
    refresh: <A>(atom: Atom.Atom<A>) => void,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    context: ThreadToolsDirectContext | undefined,
  ) => void;
}) {
  // Per-target generation watermarks live in collectible registry nodes (same idle TTL as
  // thread resume caches) rather than an unbounded module-lifetime Map: they survive immediate
  // collapse/re-expand within the same grant, clear on grant/auth/unsupported/environment-removal
  // transitions, and are reclaimed automatically by AtomRegistry when idle or disposed.
  interface AttachmentGenerationWatermark {
    grantGeneration: number;
    highest: number | undefined;
  }
  const watermarkIdleTtlMs = options.watermarkIdleTtlMs ?? THREAD_SNAPSHOT_IDLE_TTL_MS;
  const watermarkFamily = Atom.family((key: string) =>
    Atom.make((): AttachmentGenerationWatermark => ({
      grantGeneration: -1,
      highest: undefined,
    })).pipe(
      Atom.setIdleTTL(watermarkIdleTtlMs),
      Atom.withLabel(`thread-tools:attachment-watermark:${key}`),
    ),
  );
  const seenGenerationKey = (envId: EnvironmentId, targetId: ThreadId) =>
    `${envId}\u0000${targetId}`;
  const readHighestAttachmentGeneration = (
    watermark: AttachmentGenerationWatermark,
    grantGeneration: number,
  ): number | undefined =>
    watermark.grantGeneration === grantGeneration ? watermark.highest : undefined;
  const recordHighestAttachmentGeneration = (
    watermark: AttachmentGenerationWatermark,
    grantGeneration: number,
    generation: number,
  ): void => {
    const highest =
      watermark.grantGeneration === grantGeneration && watermark.highest !== undefined
        ? Math.max(watermark.highest, generation)
        : generation;
    watermark.grantGeneration = grantGeneration;
    watermark.highest = highest;
  };
  const clearHighestAttachmentGeneration = (watermark: AttachmentGenerationWatermark): void => {
    watermark.grantGeneration = -1;
    watermark.highest = undefined;
  };

  const destinationFamily = Atom.family((destinationKey: string) => {
    const separator = destinationKey.indexOf("\u0000");
    const environmentId = destinationKey.slice(0, separator) as EnvironmentId;
    const threadId = destinationKey.slice(separator + 1) as ThreadId;
    const contextAtom = options.contextAtom(environmentId, threadId);
    let manualRefreshCounter = 0;
    const manualRefreshAtom = Atom.make(() => ++manualRefreshCounter).pipe(Atom.setIdleTTL(0));
    const versionAtom = Atom.make(0).pipe(Atom.setIdleTTL(0));
    const slot = makeFreshSlot<E>();

    const attributionFor = (
      context: ThreadToolsDirectContext | undefined,
    ): ThreadToolsOwnerAttribution | undefined =>
      context?.target?.kind === "owning_thread"
        ? {
            kind: "owning_thread",
            ownerThreadId: context.target.targetThreadId,
            ...(context.target.ownerTitle === undefined
              ? {}
              : { ownerTitle: context.target.ownerTitle }),
          }
        : undefined;

    const withAttribution = <T extends Record<string, unknown>>(
      state: T,
      attribution: ThreadToolsOwnerAttribution | undefined,
    ): T & { readonly attribution?: ThreadToolsOwnerAttribution } =>
      attribution === undefined ? state : { ...state, attribution };

    const targetThreadIdFor = (context: ThreadToolsDirectContext | undefined): ThreadId =>
      context?.target?.kind === "owning_thread" ? context.target.targetThreadId : threadId;

    const startFetch = (
      registry: AtomRegistry.AtomRegistry,
      context: ThreadToolsDirectContext,
      watermark: AttachmentGenerationWatermark,
      manualRefresh: number,
      notifyAsync: boolean,
    ) => {
      cancelActiveFiber(slot);
      const effectiveThreadId = targetThreadIdFor(context);
      const attribution = attributionFor(context);
      const nextRequestGeneration = slot.requestGeneration + 1;
      slot.requestGeneration = nextRequestGeneration;
      slot.hasStartedFetch = true;
      slot.grantGeneration = context.grantGeneration;
      slot.lastTargetThreadId = effectiveThreadId;
      slot.lastManualRefresh = manualRefresh;
      slot.lastAttachmentSignature = context.attachmentSignature;
      slot.lastAttachmentIdentityDisagrees = Boolean(context.attachmentIdentityDisagrees);
      slot.lastAttachmentGeneration = context.attachmentGeneration;
      slot.lastSettingsSignature = context.settingsSignature;
      slot.lastPolicyReceiptGeneration = context.policyReceiptGeneration;
      slot.lastSummaryPresent = context.summary !== undefined;
      slot.lastSummarySignature = summarySignature(context.summary);
      slot.lastSummaryVersionKey = context.summaryVersionKey ?? slot.lastSummarySignature;

      const capturedMountEpoch = slot.mountEpoch;
      const capturedGrantGeneration = context.grantGeneration;
      const capturedSummaryPresent = context.summary !== undefined;
      const requestKey: ThreadToolsReadKey = {
        environmentId,
        threadId: effectiveThreadId,
        grantGeneration: context.grantGeneration,
        ...(context.attachmentGeneration === undefined
          ? {}
          : { attachmentGeneration: context.attachmentGeneration }),
        ...(context.summary === undefined ? {} : { revision: context.summary.revision }),
        requestGeneration: nextRequestGeneration,
      };
      slot.state = withAttribution(
        slot.lastSnapshot !== undefined
          ? { status: "loading" as const, previous: slot.lastSnapshot }
          : { status: "loading" as const },
        attribution,
      );

      let settlingSynchronously = !notifyAsync;
      const fiber = Effect.runFork(
        options.read(
          { environmentId, input: { threadId: effectiveThreadId } },
          registry,
          requestKey,
        ),
      );
      slot.activeFiber = fiber;
      fiber.addObserver((exit) => {
        if (slot.activeFiber === fiber) slot.activeFiber = undefined;
        if (
          !slot.mounted ||
          slot.mountEpoch !== capturedMountEpoch ||
          slot.requestGeneration !== nextRequestGeneration ||
          slot.grantGeneration !== capturedGrantGeneration
        ) {
          return;
        }
        const liveContext = slot.currentContext ?? context;
        const liveAttribution = attributionFor(liveContext);
        const bumpVersion = () => {
          if (!settlingSynchronously) {
            registry.update(versionAtom, (count) => count + 1);
          }
        };
        if (Exit.isFailure(exit)) {
          const failureError = Option.getOrNull(Cause.findErrorOption(exit.cause));
          if (isTeamHostLeaseEndedError(failureError)) {
            slot.lastSnapshot = undefined;
            clearHighestAttachmentGeneration(watermark);
            slot.state = withAttribution({ status: "loading" as const }, liveAttribution);
            bumpVersion();
            return;
          }
          if (isTeamHostToolsUnsupportedError(failureError)) {
            slot.lastSnapshot = undefined;
            clearHighestAttachmentGeneration(watermark);
            slot.state = { status: "unsupported" };
            bumpVersion();
            return;
          }
          if (isAuthErrorCause(exit.cause)) {
            slot.lastSnapshot = undefined;
            clearHighestAttachmentGeneration(watermark);
            slot.state = { status: "forbidden" };
            bumpVersion();
            return;
          }
          if (isEnvironmentNotRegisteredError(failureError)) {
            clearHighestAttachmentGeneration(watermark);
          }
          const reason = mapReadErrorReason(exit.cause);
          slot.state = withAttribution(
            slot.lastSnapshot !== undefined
              ? { status: "error" as const, reason, previous: slot.lastSnapshot }
              : { status: "error" as const, reason },
            liveAttribution,
          );
          bumpVersion();
          return;
        }

        const snapshot = exit.value;
        if (snapshot.threadId !== effectiveThreadId) {
          slot.state = withAttribution(
            slot.lastSnapshot !== undefined
              ? {
                  status: "error" as const,
                  reason: "unavailable" as const,
                  previous: slot.lastSnapshot,
                }
              : { status: "error" as const, reason: "unavailable" as const },
            liveAttribution,
          );
          bumpVersion();
          return;
        }

        const expectedAttachmentGeneration = liveContext.attachmentGeneration;
        const observedHighGeneration = readHighestAttachmentGeneration(
          watermark,
          capturedGrantGeneration,
        );
        const requiredAttachmentGeneration =
          expectedAttachmentGeneration !== undefined && observedHighGeneration !== undefined
            ? Math.max(expectedAttachmentGeneration, observedHighGeneration)
            : (expectedAttachmentGeneration ?? observedHighGeneration);
        if (
          requiredAttachmentGeneration !== undefined &&
          snapshot.attachmentGeneration < requiredAttachmentGeneration
        ) {
          if (slot.reconciledAttachmentGeneration !== requiredAttachmentGeneration) {
            slot.reconciledAttachmentGeneration = requiredAttachmentGeneration;
            startFetch(registry, liveContext, watermark, slot.lastManualRefresh, true);
            bumpVersion();
            return;
          }
          const retained =
            slot.lastSnapshot !== undefined &&
            slot.lastSnapshot.attachmentGeneration > snapshot.attachmentGeneration
              ? slot.lastSnapshot
              : snapshot;
          slot.lastSnapshot = retained;
          slot.state = withAttribution(
            { status: "stale" as const, snapshot: retained },
            liveAttribution,
          );
          bumpVersion();
          return;
        }

        // Advance the per-target, per-grant generation watermark as soon as destination and
        // generation are validated, before policy reconciliation can start another request.
        recordHighestAttachmentGeneration(
          watermark,
          capturedGrantGeneration,
          requiredAttachmentGeneration === undefined
            ? snapshot.attachmentGeneration
            : Math.max(requiredAttachmentGeneration, snapshot.attachmentGeneration),
        );

        const committedRevision = liveContext.summary?.revision;
        if (committedRevision !== undefined && snapshot.policy.revision < committedRevision) {
          if (slot.reconciledRevision !== committedRevision) {
            slot.reconciledRevision = committedRevision;
            startFetch(registry, liveContext, watermark, slot.lastManualRefresh, true);
            bumpVersion();
            return;
          }
          const retained =
            slot.lastSnapshot !== undefined &&
            slot.lastSnapshot.policy.revision > snapshot.policy.revision
              ? slot.lastSnapshot
              : snapshot;
          slot.lastSnapshot = retained;
          slot.state = withAttribution(
            { status: "stale" as const, snapshot: retained },
            liveAttribution,
          );
          bumpVersion();
          return;
        }

        if (
          capturedSummaryPresent &&
          liveContext.summary !== undefined &&
          slot.lastSnapshot !== undefined &&
          snapshot.policy.revision < slot.lastSnapshot.policy.revision
        ) {
          slot.state = withAttribution(
            { status: "stale" as const, snapshot: slot.lastSnapshot },
            liveAttribution,
          );
          bumpVersion();
          return;
        }

        slot.reconciledRevision = undefined;
        slot.reconciledAttachmentGeneration = undefined;
        slot.lastSnapshot = snapshot;
        if (liveContext.attachmentIdentityDisagrees === true) {
          slot.state = withAttribution({ status: "stale" as const, snapshot }, liveAttribution);
          bumpVersion();
          return;
        }
        slot.state = withAttribution({ status: "ready" as const, snapshot }, liveAttribution);
        bumpVersion();
      });
      settlingSynchronously = false;
    };

    const lifecycleAtom = Atom.make((get) => {
      slot.mounted = true;
      slot.mountEpoch += 1;
      get.addFinalizer(() => {
        slot.mounted = false;
        slot.mountEpoch += 1;
        cancelActiveFiber(slot);
        slot.hasStartedFetch = false;
        slot.grantGeneration = -1;
        slot.lastTargetThreadId = undefined;
        slot.lastManualRefresh = 0;
        slot.lastAttachmentSignature = "";
        slot.lastAttachmentIdentityDisagrees = false;
        slot.lastAttachmentGeneration = undefined;
        slot.lastSettingsSignature = "";
        slot.lastPolicyReceiptGeneration = undefined;
        slot.lastSummaryPresent = false;
        slot.lastSummarySignature = "absent";
        slot.lastSummaryVersionKey = EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION.versionKey;
        slot.reconciledRevision = undefined;
        slot.reconciledAttachmentGeneration = undefined;
        slot.currentContext = undefined;
        slot.lastSnapshot = undefined;
        slot.state = COLLAPSED_STATE;
      });
      return slot.mountEpoch;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:lifecycle:${destinationKey}`));

    const driverAtom = Atom.make((get): ThreadToolsReadState => {
      get(lifecycleAtom);
      get(versionAtom);
      const context = get(contextAtom);
      const manualRefresh = get(manualRefreshAtom);
      slot.currentContext = context;

      if (context.target?.kind === "unattributable") {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        slot.reconciledRevision = undefined;
        slot.reconciledAttachmentGeneration = undefined;
        slot.hasStartedFetch = false;
        slot.lastTargetThreadId = undefined;
        slot.state = { status: "unattributable" };
        return slot.state;
      }

      const effectiveThreadId = targetThreadIdFor(context);
      const watermark = get(watermarkFamily(seenGenerationKey(environmentId, effectiveThreadId)));
      const attribution = attributionFor(context);
      const targetChanged =
        slot.lastTargetThreadId !== undefined && slot.lastTargetThreadId !== effectiveThreadId;
      if (targetChanged) {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        slot.reconciledRevision = undefined;
        slot.reconciledAttachmentGeneration = undefined;
        slot.hasStartedFetch = false;
        slot.lastTargetThreadId = effectiveThreadId;
      }

      const grantChanged =
        slot.grantGeneration !== -1 && context.grantGeneration !== slot.grantGeneration;
      if (grantChanged) {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        clearHighestAttachmentGeneration(watermark);
        slot.reconciledRevision = undefined;
        slot.reconciledAttachmentGeneration = undefined;
        slot.hasStartedFetch = false;
        slot.grantGeneration = context.grantGeneration;
      }

      if (context.capability === "unsupported") {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        clearHighestAttachmentGeneration(watermark);
        slot.hasStartedFetch = false;
        slot.state = { status: "unsupported" };
        return slot.state;
      }
      if (context.grant === "forbidden") {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        clearHighestAttachmentGeneration(watermark);
        slot.hasStartedFetch = false;
        slot.state = { status: "forbidden" };
        return slot.state;
      }
      if (context.grant === "lookup_failed") {
        cancelActiveFiber(slot);
        slot.hasStartedFetch = false;
        slot.state = withAttribution(
          slot.lastSnapshot !== undefined
            ? {
                status: "error" as const,
                reason: "permission_check_failed" as const,
                previous: slot.lastSnapshot,
              }
            : { status: "error" as const, reason: "permission_check_failed" as const },
          attribution,
        );
        return slot.state;
      }
      if (context.transportConnected === false || context.capability === "unavailable") {
        cancelActiveFiber(slot);
        slot.hasStartedFetch = false;
        slot.state = withAttribution(
          slot.lastSnapshot !== undefined
            ? {
                status: "error" as const,
                reason: "unavailable" as const,
                previous: slot.lastSnapshot,
              }
            : { status: "error" as const, reason: "unavailable" as const },
          attribution,
        );
        return slot.state;
      }
      if (context.capability === "unknown") {
        cancelActiveFiber(slot);
        slot.lastSnapshot = undefined;
        slot.hasStartedFetch = false;
        slot.state = withAttribution({ status: "loading" as const }, attribution);
        return slot.state;
      }
      if (context.grant === "unknown") {
        cancelActiveFiber(slot);
        slot.hasStartedFetch = false;
        slot.state = withAttribution(
          slot.lastSnapshot !== undefined
            ? { status: "loading" as const, previous: slot.lastSnapshot }
            : { status: "loading" as const },
          attribution,
        );
        return slot.state;
      }

      const nextSummaryPresent = context.summary !== undefined;
      const nextSummarySig = summarySignature(context.summary);
      const nextSummaryVersionKey = context.summaryVersionKey ?? nextSummarySig;
      const summaryRemoved =
        slot.hasStartedFetch &&
        ((slot.lastSummaryPresent && !nextSummaryPresent) ||
          (context.summaryVersionKey !== undefined &&
            !nextSummaryPresent &&
            nextSummaryVersionKey !== slot.lastSummaryVersionKey));
      const summaryChanged =
        slot.hasStartedFetch &&
        (summaryRemoved ||
          (nextSummaryVersionKey !== slot.lastSummaryVersionKey &&
            !snapshotMatchesSummary(slot.lastSnapshot, context.summary)) ||
          (nextSummarySig !== slot.lastSummarySignature &&
            !snapshotMatchesSummary(slot.lastSnapshot, context.summary)));

      if (
        slot.hasStartedFetch &&
        isInitialAttachmentHydration(
          slot.lastAttachmentSignature,
          context.attachmentSignature,
          slot.lastSnapshot,
        )
      ) {
        slot.lastAttachmentSignature = context.attachmentSignature;
      }

      const nextAttachmentIdentityDisagrees = Boolean(context.attachmentIdentityDisagrees);
      const needFetch =
        !slot.hasStartedFetch ||
        grantChanged ||
        targetChanged ||
        manualRefresh !== slot.lastManualRefresh ||
        context.attachmentSignature !== slot.lastAttachmentSignature ||
        nextAttachmentIdentityDisagrees !== slot.lastAttachmentIdentityDisagrees ||
        context.attachmentGeneration !== slot.lastAttachmentGeneration ||
        context.settingsSignature !== slot.lastSettingsSignature ||
        context.policyReceiptGeneration !== slot.lastPolicyReceiptGeneration ||
        summaryChanged;

      if (needFetch) {
        if (manualRefresh !== slot.lastManualRefresh || summaryChanged || grantChanged) {
          slot.reconciledRevision = undefined;
        }
        if (
          manualRefresh !== slot.lastManualRefresh ||
          grantChanged ||
          context.attachmentSignature !== slot.lastAttachmentSignature ||
          nextAttachmentIdentityDisagrees !== slot.lastAttachmentIdentityDisagrees ||
          context.attachmentGeneration !== slot.lastAttachmentGeneration
        ) {
          slot.reconciledAttachmentGeneration = undefined;
        }
        startFetch(get.registry, context, watermark, manualRefresh, false);
      } else {
        slot.lastSummaryPresent = nextSummaryPresent;
        slot.lastSummarySignature = nextSummarySig;
        slot.lastSummaryVersionKey = nextSummaryVersionKey;
        if (
          (slot.state.status === "ready" ||
            slot.state.status === "stale" ||
            slot.state.status === "loading" ||
            slot.state.status === "error") &&
          (slot.state.attribution?.ownerThreadId !== attribution?.ownerThreadId ||
            slot.state.attribution?.ownerTitle !== attribution?.ownerTitle)
        ) {
          const { attribution: _prev, ...rest } = slot.state;
          slot.state = withAttribution(rest, attribution) as ThreadToolsReadState;
        }
      }

      return slot.state;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:direct:${destinationKey}`));

    return Atom.readable(
      (get) => get(driverAtom),
      (refresh) => {
        options.onRefresh?.(refresh, environmentId, threadId, slot.currentContext);
        refresh(manualRefreshAtom);
      },
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:read:${destinationKey}`));
  });

  return {
    directAtom: (target: ThreadToolsDirectReadRequest): Atom.Atom<ThreadToolsReadState> =>
      target.expanded
        ? destinationFamily(`${target.environmentId}\u0000${target.threadId}`)
        : COLLAPSED_ATOM,
  };
}

function sessionGrantFingerprint(
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
): string {
  if (result._tag === "Initial") return "initial";
  if (result._tag === "Failure") {
    return sessionDeniesScope(result, AuthOrchestrationReadScope) ? "denied" : "transient-failure";
  }
  const session = result.value;
  const permissions = [...(session.permissions ?? session.scopes ?? [])].sort().join(",");
  const team = session.teamHost
    ? `${session.teamHost.teamId}:${session.teamHost.profile}`
    : "direct";
  return `${session.authenticated ? 1 : 0}:${session.sessionMethod ?? "none"}:${team}:${permissions}`;
}

export function createEnvironmentThreadToolsAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  options: {
    readonly serverConfigAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
    readonly sessionStateAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
    readonly threadStructureAtom: (ref: ScopedThreadRef) => Atom.Atom<ThreadStructure | null>;
    readonly warmThreadStructureAtom?: (ref: ScopedThreadRef) => Atom.Atom<ThreadStructure | null>;
    readonly warmThreadDeletedAtom?: (ref: ScopedThreadRef) => Atom.Atom<boolean>;
    readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
    readonly archivedThreadRowAtom?: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<ThreadToolsLineageLookupRow | null>;
    readonly threadSequenceAtom?: (ref: ScopedThreadRef) => Atom.Atom<number | undefined>;
    readonly warmThreadSequenceAtom?: (ref: ScopedThreadRef) => Atom.Atom<number | undefined>;
    readonly threadShellSequenceAtom?: (ref: ScopedThreadRef) => Atom.Atom<number | undefined>;
    readonly read?: ThreadToolsReadFn;
  },
) {
  const transportConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        followStreamInEnvironment(
          environmentId,
          Stream.unwrap(
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.map((supervisor) => {
                const stateStream =
                  supervisor.state !== undefined
                    ? SubscriptionRef.changes(supervisor.state).pipe(
                        Stream.map((state) => state.phase === "connected"),
                      )
                    : Stream.succeed(true);
                const sessionStream =
                  supervisor.session !== undefined
                    ? SubscriptionRef.changes(supervisor.session).pipe(Stream.map(Option.isSome))
                    : Stream.succeed(true);
                return Stream.zipLatest(stateStream, sessionStream).pipe(
                  Stream.map(([connected, hasSession]) =>
                    connected && hasSession ? ("connected" as const) : ("disconnected" as const),
                  ),
                  Stream.changes,
                );
              }),
            ),
          ),
        ),
        { initialValue: "unknown" as "unknown" | "connected" | "disconnected" },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:transport:${environmentId}`)),
  );

  const preparedConnectionAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        followStreamInEnvironment(
          environmentId,
          Stream.unwrap(
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.map((supervisor) => SubscriptionRef.changes(supervisor.prepared)),
            ),
          ),
        ),
        { initialValue: Option.none<PreparedConnection>() },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:prepared:${environmentId}`)),
  );

  const grantStateAtom = Atom.family((environmentId: EnvironmentId) => {
    const sessionGenAtom = environmentSessionGenerationAtom(runtime, environmentId);
    const preparedAtom = preparedConnectionAtom(environmentId);
    const sessionAtom = options.sessionStateAtom(environmentId);
    let generation = 0;
    let lastFingerprint: string | null = null;
    return Atom.make((get) => {
      const sessionGeneration = get(sessionGenAtom);
      const prepared = Option.getOrNull(
        AsyncResult.getOrElse(get(preparedAtom), () => Option.none<PreparedConnection>()),
      );
      let grant: ThreadToolsDirectContext["grant"];
      let fingerprint: string;
      if (prepared?.target._tag === "TeamHostConnectionTarget") {
        const auth = prepared.httpAuthorization;
        const permissions = auth?._tag === "TeamHost" ? auth.permissions : [];
        grant = permissions.includes(AuthOrchestrationReadScope) ? "allowed" : "forbidden";
        fingerprint = `team:${sessionGeneration}:${[...permissions].sort().join(",")}`;
      } else {
        const sessionResult = get(sessionAtom);
        if (sessionDeniesScope(sessionResult, AuthOrchestrationReadScope)) {
          grant = "forbidden";
        } else if (sessionResult._tag === "Initial") {
          grant = "unknown";
        } else if (sessionResult._tag === "Failure") {
          grant = sessionResult.waiting ? "unknown" : "lookup_failed";
        } else {
          grant = "allowed";
        }
        fingerprint = `direct:${sessionGeneration}:${sessionGrantFingerprint(sessionResult)}`;
      }
      if (fingerprint !== lastFingerprint) {
        lastFingerprint = fingerprint;
        generation += 1;
      }
      return { grant, grantGeneration: generation };
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:grant:${environmentId}`));
  });

  const receiptGenerationAtom = Atom.family((key: string) =>
    Atom.make(0).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:receipt:${key}`)),
  );

  const readStructure = (
    get: <A>(atom: Atom.Atom<A>) => A,
    ref: ScopedThreadRef,
    allowColdDetail: boolean,
  ): ThreadStructure | null => {
    if (allowColdDetail) {
      return get(options.threadStructureAtom(ref));
    }
    return options.warmThreadStructureAtom === undefined
      ? null
      : get(options.warmThreadStructureAtom(ref));
  };

  const summaryAtomFamily = Atom.family((key: string) => {
    const firstSep = key.indexOf("\u0000");
    const lastSep = key.lastIndexOf("\u0000");
    const environmentId = key.slice(0, firstSep) as EnvironmentId;
    const threadId = key.slice(firstSep + 1, lastSep) as ThreadId;
    const allowColdDetail = key.slice(lastSep + 1) === "self";
    const ref: ScopedThreadRef = { environmentId, threadId };
    let tracker = INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER;
    return Atom.make((get): ToolkitPolicySummaryObservation => {
      const projection = readStructure(get, ref, allowColdDetail);
      const shell = get(options.threadShellAtom(ref));
      const archivedRow =
        shell === null && options.archivedThreadRowAtom !== undefined
          ? get(options.archivedThreadRowAtom(ref))
          : null;
      const shellSource = shell?.source ?? archivedRow;
      // Read sequences non-reactively via `get.once` so streaming ticks never churn the observer.
      const detailSequenceAtom = allowColdDetail
        ? options.threadSequenceAtom
        : (options.warmThreadSequenceAtom ?? options.threadSequenceAtom);
      const detailSequence =
        projection === null
          ? undefined
          : ((detailSequenceAtom !== undefined ? get.once(detailSequenceAtom(ref)) : undefined) ??
            (projection as { readonly sequence?: number }).sequence);
      const shellSequence =
        shellSource === null
          ? undefined
          : ((options.threadShellSequenceAtom !== undefined
              ? get.once(options.threadShellSequenceAtom(ref))
              : undefined) ??
            (shell as { readonly sequence?: number } | null)?.sequence ??
            (archivedRow as { readonly sequence?: number } | null)?.sequence);
      tracker = advanceToolkitPolicySummaryTracker(tracker, {
        detail:
          projection === null ? null : { source: projection.thread, sequence: detailSequence },
        shell: shellSource === null ? null : { source: shellSource, sequence: shellSequence },
      });
      return tracker.observation;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:summary:${key}`));
  });

  const ancestorTombstoneFamily = Atom.family((ancestorKey: string) =>
    Atom.make((): { tombstone: AncestorTombstone | undefined } => ({
      tombstone: undefined,
    })).pipe(
      Atom.setIdleTTL(THREAD_SNAPSHOT_IDLE_TTL_MS),
      Atom.withLabel(`thread-tools:ancestor-tombstone:${ancestorKey}`),
    ),
  );

  const targetAtomFamily = Atom.family((key: string) => {
    const separator = key.indexOf("\u0000");
    const environmentId = key.slice(0, separator) as EnvironmentId;
    const threadId = key.slice(separator + 1) as ThreadId;
    let previous: ThreadToolsTargetResolution | null = null;
    return Atom.make((get): ThreadToolsTargetResolution => {
      const lookupRow = (id: ThreadId) => {
        const ref: ScopedThreadRef = { environmentId, threadId: id };
        if (id === threadId) {
          const structure = readStructure(get, ref, true);
          const shell = get(options.threadShellAtom(ref));
          const archived =
            shell === null && options.archivedThreadRowAtom !== undefined
              ? get(options.archivedThreadRowAtom(ref))
              : null;
          return structure?.thread ?? shell?.source ?? archived ?? null;
        }
        const tombstoneCell = get(ancestorTombstoneFamily(`${environmentId}\u0000${id}`));
        const warmDeleted =
          options.warmThreadDeletedAtom !== undefined && get(options.warmThreadDeletedAtom(ref));
        const structure = warmDeleted ? null : readStructure(get, ref, false);
        const shell = get(options.threadShellAtom(ref));
        const archived =
          shell === null && options.archivedThreadRowAtom !== undefined
            ? get(options.archivedThreadRowAtom(ref))
            : null;
        const shellRow = shell?.source ?? archived ?? null;
        const detailSequence =
          warmDeleted || structure !== null
            ? options.warmThreadSequenceAtom !== undefined
              ? get.once(options.warmThreadSequenceAtom(ref))
              : undefined
            : undefined;
        const shellSequence =
          shellRow === null
            ? undefined
            : options.threadShellSequenceAtom !== undefined
              ? get.once(options.threadShellSequenceAtom(ref))
              : undefined;
        return reconcileWatchedAncestorRow({
          getTombstone: () => tombstoneCell.tombstone,
          setTombstone: (next) => {
            tombstoneCell.tombstone = next;
          },
          detailRow: structure?.thread ?? null,
          detailDeleted: warmDeleted,
          detailSequence,
          shellRow,
          shellSequence,
        });
      };
      const next = resolveThreadToolsTarget(threadId, lookupRow);
      if (previous !== null && sameThreadToolsTarget(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:target:${key}`));
  });

  const selectedSummaryAtomFamily = Atom.family((key: string) => {
    const separator = key.indexOf("\u0000");
    const environmentId = key.slice(0, separator) as EnvironmentId;
    const threadId = key.slice(separator + 1) as ThreadId;
    return Atom.make((get): ToolkitPolicySummaryObservation => {
      const target = get(targetAtomFamily(key));
      if (target.kind === "unattributable") {
        return EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION;
      }
      const targetThreadId = target.kind === "owning_thread" ? target.targetThreadId : threadId;
      const targetIsSelf = targetThreadId === threadId;
      return get(
        summaryAtomFamily(
          `${environmentId}\u0000${targetThreadId}\u0000${targetIsSelf ? "self" : "warm"}`,
        ),
      );
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:selected-summary:${key}`));
  });

  const contextAtom = Atom.family((key: string) => {
    const separator = key.indexOf("\u0000");
    const environmentId = key.slice(0, separator) as EnvironmentId;
    const threadId = key.slice(separator + 1) as ThreadId;
    const configAtom = options.serverConfigAtom(environmentId);
    const grantAtom = grantStateAtom(environmentId);
    const transportAtom = transportConnectedAtom(environmentId);
    const targetAtom = targetAtomFamily(key);
    const summaryAtom = selectedSummaryAtomFamily(key);
    return Atom.make((get): ThreadToolsDirectContext => {
      const serverConfig = get(configAtom);
      const { grant, grantGeneration } = get(grantAtom);
      const transport = AsyncResult.getOrElse(get(transportAtom), () => "unknown" as const);
      const target = get(targetAtom);
      const targetThreadId = target.kind === "owning_thread" ? target.targetThreadId : threadId;
      const targetRef: ScopedThreadRef = { environmentId, threadId: targetThreadId };
      const targetIsSelf = targetThreadId === threadId;
      const projection =
        target.kind === "unattributable" ? null : readStructure(get, targetRef, targetIsSelf);
      const shell =
        target.kind === "unattributable" ? null : get(options.threadShellAtom(targetRef));
      const archivedTarget =
        target.kind === "unattributable" ||
        shell !== null ||
        options.archivedThreadRowAtom === undefined
          ? null
          : get(options.archivedThreadRowAtom(targetRef));
      const policyReceiptGeneration = get(
        receiptGenerationAtom(`${environmentId}\u0000${targetThreadId}`),
      );
      const summaryObservation = get(summaryAtom);
      const capability: ThreadToolsDirectContext["capability"] =
        serverConfig === null
          ? "unknown"
          : supportsThreadToolsRead(serverConfig.environment.capabilities)
            ? "supported"
            : "unsupported";
      const projectId =
        projection?.thread.projectId ??
        shell?.projectId ??
        (archivedTarget as { readonly projectId?: ProjectId } | null)?.projectId ??
        null;
      const attachmentGeneration = selectThreadAttachmentGeneration(
        projection?.thread,
        shell?.source ?? archivedTarget,
      );
      const shellAttachment =
        shell ??
        (archivedTarget === null
          ? null
          : {
              activeProviderThreadId:
                (
                  archivedTarget as {
                    readonly activeProviderThreadId?: EnvironmentThreadShell["activeProviderThreadId"];
                  }
                ).activeProviderThreadId ?? null,
              providerInstanceId:
                (
                  archivedTarget as {
                    readonly providerInstanceId?: EnvironmentThreadShell["providerInstanceId"];
                  }
                ).providerInstanceId ?? null,
            });
      return {
        capability,
        grant,
        grantGeneration,
        transportConnected: transport !== "disconnected",
        target,
        attachmentSignature: deriveThreadToolsAttachmentSignature(projection, shellAttachment),
        ...(threadToolsAttachmentIdentityDisagrees(projection, shellAttachment)
          ? { attachmentIdentityDisagrees: true }
          : {}),
        ...(attachmentGeneration === undefined ? {} : { attachmentGeneration }),
        summary: summaryObservation.summary,
        summaryVersionKey: summaryObservation.versionKey,
        settingsSignature: deriveThreadToolsSettingsSignature(
          serverConfig === null
            ? null
            : {
                capabilities: serverConfig.environment.capabilities,
                settings: serverConfig.settings,
              },
          projectId,
        ),
        policyReceiptGeneration,
      };
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tools:context:${key}`));
  });

  const defaultRead: ThreadToolsReadFn<
    ThreadToolsReadFailure | EnvironmentRegistry.EnvironmentNotRegisteredError | E
  > = ({ environmentId, input }, registry) =>
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((environmentRegistry) =>
        environmentRegistry.run(environmentId, requestThreadToolsRead(input)),
      ),
      provideSessionRpcPermissionGuard(registry, options.sessionStateAtom),
      provideAtomRuntime(registry, runtime),
    );

  const atoms = createThreadToolsAtoms({
    contextAtom: (environmentId, threadId) => contextAtom(`${environmentId}\u0000${threadId}`),
    read: options.read ?? defaultRead,
    onRefresh: (refresh, envId, _threadId, context) => {
      if (context?.grant === "lookup_failed" || context?.grant === "unknown") {
        refresh(options.sessionStateAtom(envId));
      }
    },
  });

  return {
    directAtom: atoms.directAtom,
    targetAtom: (ref: ScopedThreadRef): Atom.Atom<ThreadToolsTargetResolution> =>
      targetAtomFamily(`${ref.environmentId}\u0000${ref.threadId}`),
    summaryAtom: (ref: ScopedThreadRef): Atom.Atom<ToolkitPolicySummaryObservation> =>
      selectedSummaryAtomFamily(`${ref.environmentId}\u0000${ref.threadId}`),
    /** Hook for Package E.1: invalidate an expanded Tools read after a Set/Reset receipt commits. */
    invalidateThread: (registry: AtomRegistry.AtomRegistry, ref: ScopedThreadRef) => {
      registry.update(
        receiptGenerationAtom(`${ref.environmentId}\u0000${ref.threadId}`),
        (count) => count + 1,
      );
    },
  };
}

/**
 * Shared direct-client binding over each client's existing server, session, shell, and
 * thread-detail stores. Requires the passive warm-detail inputs so production clients
 * observe warm owners reactively without ever opening or retaining cold owner streams.
 */
export function createDirectThreadToolsAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  options: {
    readonly serverConfigAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
    readonly sessionStateAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
    readonly shellStateValueAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<Pick<EnvironmentShellState, "snapshot" | "threadSequences">>;
    readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
    readonly threadDetails: {
      readonly quietThreadAtom: (
        ref: ScopedThreadRef,
      ) => Atom.Atom<{ readonly projection: ThreadStructure } | null>;
      readonly warmQuietThreadAtom: (
        ref: ScopedThreadRef,
      ) => Atom.Atom<{ readonly projection: ThreadStructure } | null>;
      readonly warmDeletedAtom: (ref: ScopedThreadRef) => Atom.Atom<boolean>;
      readonly threadRowSequenceAtom: (ref: ScopedThreadRef) => Atom.Atom<number | undefined>;
      readonly warmThreadRowSequenceAtom: (ref: ScopedThreadRef) => Atom.Atom<number | undefined>;
    };
    readonly labelPrefix?: string;
    readonly read?: ThreadToolsReadFn;
  },
) {
  const prefix = options.labelPrefix ?? "direct-agent-tools";
  const threadStructureAtom = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.map(
      options.threadDetails.quietThreadAtom(ref),
      (entry) => entry?.projection ?? null,
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`${prefix}:structure:${key}`));
  });
  const warmThreadStructureAtom = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.map(
      options.threadDetails.warmQuietThreadAtom(ref),
      (entry) => entry?.projection ?? null,
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`${prefix}:warm-structure:${key}`));
  });
  const archivedThreadRowAtom = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.map(
      options.shellStateValueAtom(ref.environmentId),
      (state) =>
        Option.getOrNull(state.snapshot)?.archivedThreads.find(
          (candidate) => candidate.id === ref.threadId,
        ) ?? null,
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`${prefix}:archived-row:${key}`));
  });
  const threadShellSequenceAtom = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.map(options.shellStateValueAtom(ref.environmentId), (state) =>
      state.threadSequences?.get(ref.threadId),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`${prefix}:shell-sequence:${key}`));
  });

  return createEnvironmentThreadToolsAtoms(runtime, {
    serverConfigAtom: options.serverConfigAtom,
    sessionStateAtom: options.sessionStateAtom,
    threadStructureAtom: (ref) => threadStructureAtom(threadKey(ref)),
    warmThreadStructureAtom: (ref) => warmThreadStructureAtom(threadKey(ref)),
    warmThreadDeletedAtom: options.threadDetails.warmDeletedAtom,
    threadShellAtom: options.threadShellAtom,
    archivedThreadRowAtom: (ref) => archivedThreadRowAtom(threadKey(ref)),
    threadSequenceAtom: options.threadDetails.threadRowSequenceAtom,
    warmThreadSequenceAtom: options.threadDetails.warmThreadRowSequenceAtom,
    threadShellSequenceAtom: (ref) => threadShellSequenceAtom(threadKey(ref)),
    ...(options.read === undefined ? {} : { read: options.read }),
  });
}

export type TeamHostThreadToolsReadOutcome =
  | { readonly status: "unsupported" }
  | { readonly status: "forbidden" }
  | { readonly status: "ready"; readonly snapshot: ThreadToolsSnapshot }
  | { readonly status: "error"; readonly reason: ThreadToolsReadError["reason"] };

export interface TeamHostThreadToolsReadInput {
  readonly threadId: ThreadId;
  readonly capabilities: ThreadToolsReadCapabilities;
  readonly session: RpcSession;
  readonly prepared: PreparedConnection;
  readonly authorization: TeamHostHttpAuthorization;
}

export type TeamHostThreadToolsReader = (
  input: TeamHostThreadToolsReadInput,
) => Effect.Effect<
  TeamHostThreadToolsReadOutcome,
  never,
  EnvironmentSupervisor.EnvironmentSupervisor
>;

export interface TeamHostLeaseIdentity {
  readonly generation: number;
  readonly profile: TeamHostProfile;
  readonly permissions: ReadonlyArray<AuthEnvironmentScope>;
  readonly expiresAtEpochMs: number;
}

export function extractTeamHostLease(state: TeamHostConnectionState): TeamHostLeaseIdentity | null {
  if (state.closed || state.connection.phase !== "connected" || state.access === null) {
    return null;
  }
  return {
    generation: state.connection.generation,
    profile: state.access.profile,
    permissions: state.access.permissions,
    expiresAtEpochMs: state.access.expiresAtEpochMs,
  };
}

export function sameTeamHostLease(
  left: TeamHostLeaseIdentity | null,
  right: TeamHostLeaseIdentity | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.generation === right.generation &&
    left.profile === right.profile &&
    left.expiresAtEpochMs === right.expiresAtEpochMs &&
    left.permissions.length === right.permissions.length &&
    left.permissions.every((scope, index) => scope === right.permissions[index])
  );
}

const defaultTeamHostReadThreadTools: TeamHostThreadToolsReader = ({
  threadId,
  session,
  prepared,
}) =>
  requestThreadToolsReadInSession(session, { threadId }, { prepared }).pipe(
    Effect.map((snapshot): TeamHostThreadToolsReadOutcome => ({ status: "ready", snapshot })),
    Effect.catchCause((cause): Effect.Effect<TeamHostThreadToolsReadOutcome> => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      if (isAuthErrorCause(cause)) {
        return Effect.succeed({ status: "forbidden" });
      }
      return Effect.succeed({
        status: "error",
        reason: mapReadErrorReason(cause) as ThreadToolsReadError["reason"],
      });
    }),
  );

type TeamHostLeaseSessionInfo =
  | { readonly kind: "ended" }
  | { readonly kind: "unavailable" }
  | {
      readonly kind: "ready";
      readonly session: RpcSession;
      readonly prepared: PreparedConnection;
      readonly authorization: TeamHostHttpAuthorization;
      readonly capabilities: ThreadToolsReadCapabilities;
      readonly config: ServerConfig;
      readonly leaseEnded: Effect.Effect<void>;
      readonly isCurrentLease: Effect.Effect<
        boolean,
        never,
        EnvironmentSupervisor.EnvironmentSupervisor
      >;
    };

/**
 * Lease- and captured-session-bound Team Host Tools controller built directly on
 * `createThreadToolsAtoms`. Drops samples and cancels in-flight reads immediately on
 * lease expiry, replacement, downgrade, or disconnect, and pins RPC dispatch to the
 * verified session and prepared authorization.
 */
export function createTeamHostThreadToolsAtoms<R, E>(
  runtime: Atom.AtomRuntime<R, E>,
  options: {
    readonly leaseKey: number;
    readonly lease: TeamHostLeaseIdentity;
    readonly handle: TeamHostConnection;
    readonly shellAtom: Atom.Atom<
      AsyncResult.AsyncResult<OrchestrationV2ShellSnapshot | null, unknown>
    >;
    readonly detailProjectionAtom: (
      threadId: ThreadId,
    ) => Atom.Atom<OrchestrationV2ThreadProjection | null>;
    readonly targetAtom: (threadId: ThreadId) => Atom.Atom<ThreadToolsTargetResolution>;
    readonly summaryAtom: (threadId: ThreadId) => Atom.Atom<ToolkitPolicySummaryObservation>;
    readonly readThreadTools?: TeamHostThreadToolsReader;
  },
) {
  const destinationId = EnvironmentId.make(`team-host-lease:${options.leaseKey}`);

  const leaseStateAtom = runtime
    .atom(
      options.handle.state.pipe(
        Stream.map((state) => ({
          closed: state.closed,
          lease: extractTeamHostLease(state),
        })),
        Stream.changesWith(
          (left, right) =>
            left.closed === right.closed && sameTeamHostLease(left.lease, right.lease),
        ),
      ),
      { initialValue: { closed: false, lease: options.lease as TeamHostLeaseIdentity | null } },
    )
    .pipe(Atom.setIdleTTL(0), Atom.withLabel(`team-host-tools:lease-state:${options.leaseKey}`));

  const sessionInfoAtom = runtime
    .atom(
      options.handle.follow(
        Stream.unwrap(
          Effect.gen(function* () {
            const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            const state = yield* SubscriptionRef.get(supervisor.state);
            const session = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.session));
            const prepared = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.prepared));
            const access = prepared?.httpAuthorization;
            if (
              supervisor.target._tag !== "TeamHostConnectionTarget" ||
              state.phase !== "connected" ||
              session === undefined ||
              prepared === undefined ||
              access?._tag !== "TeamHost" ||
              state.generation !== options.lease.generation ||
              access.expiresAtEpochMs !== options.lease.expiresAtEpochMs ||
              !sameStringList(access.permissions, options.lease.permissions) ||
              !(yield* Effect.isSuccess(access.valid))
            ) {
              return Stream.succeed<TeamHostLeaseSessionInfo>({ kind: "ended" });
            }
            const leaseEnded = Effect.raceFirst(
              access.ended === undefined ? Effect.never : access.ended.pipe(Effect.ignore),
              session.closed === undefined ? Effect.never : session.closed.pipe(Effect.ignore),
            );
            const isCurrentLease = Effect.gen(function* () {
              const currentState = yield* SubscriptionRef.get(supervisor.state);
              const currentSessionValue = Option.getOrUndefined(
                yield* SubscriptionRef.get(supervisor.session),
              );
              const currentPrepared = Option.getOrUndefined(
                yield* SubscriptionRef.get(supervisor.prepared),
              );
              return (
                currentState.phase === "connected" &&
                currentState.generation === state.generation &&
                currentSessionValue === session &&
                currentPrepared === prepared &&
                (yield* Effect.isSuccess(access.valid))
              );
            });
            const configRace = yield* Effect.raceFirst(
              session.initialConfig.pipe(
                Effect.option,
                Effect.map((value) => ({ _tag: "value" as const, value })),
              ),
              leaseEnded.pipe(Effect.as({ _tag: "ended" as const })),
            );
            if (configRace._tag === "ended" || !(yield* isCurrentLease)) {
              return Stream.succeed<TeamHostLeaseSessionInfo>({ kind: "ended" });
            }
            if (Option.isNone(configRace.value)) {
              return Stream.succeed<TeamHostLeaseSessionInfo>({ kind: "unavailable" });
            }
            const config = configRace.value.value;
            const initialProjection: ServerConfigProjection = {
              config,
              latestEvent: { version: 1, type: "snapshot", config },
              source: "live",
            };
            // Omit input so RpcSession reuses the connection layer's existing config stream.
            const liveConfigUpdates = session.subscribeServerConfig().pipe(
              Stream.scan(
                (): Option.Option<ServerConfigProjection> => Option.some(initialProjection),
                (current, event) => applyServerConfigProjection(current, event),
              ),
              Stream.filterMap((projection) =>
                Option.isSome(projection)
                  ? Result.succeed(projection.value.config)
                  : Result.failVoid,
              ),
              Stream.catchCause(() => Stream.empty),
            );
            const readyStream = Stream.concat(
              Stream.succeed(config),
              Stream.concat(liveConfigUpdates, Stream.never),
            ).pipe(
              Stream.changesWith((left, right) => {
                const leftCaps = Option.getOrElse(
                  decodeReadCapabilities(left.environment.capabilities),
                  (): ThreadToolsReadCapabilities => ({}),
                );
                const rightCaps = Option.getOrElse(
                  decodeReadCapabilities(right.environment.capabilities),
                  (): ThreadToolsReadCapabilities => ({}),
                );
                return (
                  supportsThreadToolsRead(leftCaps) === supportsThreadToolsRead(rightCaps) &&
                  left.environment.capabilities.issues === right.environment.capabilities.issues &&
                  left.environment.capabilities.pullRequests ===
                    right.environment.capabilities.pullRequests &&
                  Equal.equals(left.settings, right.settings)
                );
              }),
              Stream.map((liveConfig): TeamHostLeaseSessionInfo => ({
                kind: "ready",
                session,
                prepared,
                authorization: access,
                capabilities: Option.getOrElse(
                  decodeReadCapabilities(liveConfig.environment.capabilities),
                  (): ThreadToolsReadCapabilities => ({}),
                ),
                config: liveConfig,
                leaseEnded,
                isCurrentLease,
              })),
              Stream.interruptWhen(leaseEnded),
            );
            return Stream.concat(
              readyStream,
              Stream.succeed<TeamHostLeaseSessionInfo>({ kind: "ended" }),
            );
          }),
        ),
      ),
    )
    .pipe(Atom.setIdleTTL(0), Atom.withLabel(`team-host-tools:session-info:${options.leaseKey}`));

  let activeSessionInfo: Extract<TeamHostLeaseSessionInfo, { readonly kind: "ready" }> | null =
    null;

  const contextAtom = Atom.family((threadId: ThreadId) =>
    Atom.make((get): ThreadToolsDirectContext => {
      const leaseState = AsyncResult.getOrElse(get(leaseStateAtom), () => ({
        closed: false,
        lease: options.lease as TeamHostLeaseIdentity | null,
      }));
      if (leaseState.closed) {
        activeSessionInfo = null;
        return {
          capability: "supported",
          grant: "allowed",
          grantGeneration: 2,
          transportConnected: false,
          attachmentSignature: "closed",
          settingsSignature: "none",
        };
      }
      if (leaseState.lease === null || !sameTeamHostLease(leaseState.lease, options.lease)) {
        activeSessionInfo = null;
        return {
          capability: "unknown",
          grant: "unknown",
          grantGeneration: 3,
          transportConnected: true,
          attachmentSignature: "expired",
          settingsSignature: "none",
        };
      }
      if (!leaseState.lease.permissions.includes(AuthOrchestrationReadScope)) {
        activeSessionInfo = null;
        return {
          capability: "supported",
          grant: "forbidden",
          grantGeneration: 4,
          transportConnected: true,
          attachmentSignature: "forbidden",
          settingsSignature: "none",
        };
      }

      const target = get(options.targetAtom(threadId));
      if (target.kind === "unattributable") {
        return {
          capability: "supported",
          grant: "allowed",
          grantGeneration: 1,
          transportConnected: true,
          target,
          attachmentSignature: "unattributable",
          settingsSignature: "none",
        };
      }

      const shellResult = get(options.shellAtom);
      const shellSnapshot = shellResult._tag === "Success" ? shellResult.value : null;
      const targetThreadId = target.kind === "owning_thread" ? target.targetThreadId : threadId;
      const projection = get(options.detailProjectionAtom(targetThreadId));
      const shellThread =
        shellSnapshot?.threads.find((candidate) => candidate.id === targetThreadId) ??
        shellSnapshot?.archivedThreads.find((candidate) => candidate.id === targetThreadId) ??
        null;
      const summaryObservation = get(options.summaryAtom(targetThreadId));

      const attachmentIdentityDisagrees = threadToolsAttachmentIdentityDisagrees(
        projection,
        shellThread,
      );
      const sessionResult = get(sessionInfoAtom);
      if (sessionResult._tag !== "Success") {
        return {
          capability: "unknown",
          grant: "allowed",
          grantGeneration: 1,
          transportConnected: true,
          target,
          attachmentSignature: deriveThreadToolsAttachmentSignature(projection, shellThread),
          ...(attachmentIdentityDisagrees ? { attachmentIdentityDisagrees: true } : {}),
          summary: summaryObservation.summary,
          summaryVersionKey: summaryObservation.versionKey,
          settingsSignature: "none",
        };
      }

      const sessionInfo = sessionResult.value;
      if (sessionInfo.kind === "ended") {
        activeSessionInfo = null;
        return {
          capability: "unknown",
          grant: "unknown",
          grantGeneration: 3,
          transportConnected: true,
          target,
          attachmentSignature: "expired",
          settingsSignature: "none",
        };
      }
      if (sessionInfo.kind === "unavailable") {
        activeSessionInfo = null;
        return {
          capability: "unavailable",
          grant: "allowed",
          grantGeneration: 1,
          transportConnected: true,
          target,
          attachmentSignature: deriveThreadToolsAttachmentSignature(projection, shellThread),
          ...(attachmentIdentityDisagrees ? { attachmentIdentityDisagrees: true } : {}),
          summary: summaryObservation.summary,
          summaryVersionKey: summaryObservation.versionKey,
          settingsSignature: "none",
        };
      }

      activeSessionInfo = sessionInfo;
      const capability: ThreadToolsDirectContext["capability"] = supportsThreadToolsRead(
        sessionInfo.capabilities,
      )
        ? "supported"
        : "unsupported";
      const projectId = projection?.thread.projectId ?? shellThread?.projectId ?? null;
      const attachmentGeneration = selectThreadAttachmentGeneration(
        projection?.thread,
        shellThread,
      );
      return {
        capability,
        grant: "allowed",
        grantGeneration: 1,
        transportConnected: true,
        target,
        attachmentSignature: deriveThreadToolsAttachmentSignature(projection, shellThread),
        ...(attachmentIdentityDisagrees ? { attachmentIdentityDisagrees: true } : {}),
        ...(attachmentGeneration === undefined ? {} : { attachmentGeneration }),
        summary: summaryObservation.summary,
        summaryVersionKey: summaryObservation.versionKey,
        settingsSignature: deriveThreadToolsSettingsSignature(
          {
            capabilities: sessionInfo.config.environment.capabilities,
            settings: sessionInfo.config.settings,
          },
          projectId,
        ),
      };
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`team-host-tools:context:${options.leaseKey}:${threadId}`),
    ),
  );

  const read: ThreadToolsReadFn<
    | ThreadToolsReadFailure
    | ConnectionAttemptError
    | TeamHostToolsUnsupportedError
    | TeamHostLeaseEndedError
    | E
  > = ({ input }, registry) => {
    const captured = activeSessionInfo;
    if (captured === null) {
      return Effect.fail(new TeamHostLeaseEndedError({}));
    }
    const reader = options.readThreadTools ?? defaultTeamHostReadThreadTools;
    return options.handle
      .run(
        Effect.gen(function* () {
          if (!(yield* captured.isCurrentLease)) {
            return yield* new TeamHostLeaseEndedError({});
          }
          const readRace = yield* Effect.raceFirst(
            reader({
              threadId: input.threadId,
              capabilities: captured.capabilities,
              session: captured.session,
              prepared: captured.prepared,
              authorization: captured.authorization,
            }).pipe(Effect.map((outcome) => ({ _tag: "value" as const, outcome }))),
            captured.leaseEnded.pipe(Effect.as({ _tag: "ended" as const })),
          );
          if (readRace._tag === "ended" || !(yield* captured.isCurrentLease)) {
            return yield* new TeamHostLeaseEndedError({});
          }
          const { outcome } = readRace;
          switch (outcome.status) {
            case "ready":
              return outcome.snapshot;
            case "unsupported":
              return yield* new TeamHostToolsUnsupportedError({});
            case "forbidden":
              return yield* new EnvironmentAuthorizationError({
                ...authScopeRequiredResponse(AuthOrchestrationReadScope),
                message: `This connection requires ${AuthOrchestrationReadScope}.`,
              });
            case "error":
              return yield* new ThreadToolsReadError({
                threadId: input.threadId,
                reason: outcome.reason,
              });
          }
        }),
      )
      .pipe(provideAtomRuntime(registry, runtime));
  };

  const atoms = createThreadToolsAtoms({
    contextAtom: (_envId, threadId) => contextAtom(threadId),
    read,
  });

  return {
    tools: (threadId: ThreadId, expanded: boolean): Atom.Atom<ThreadToolsReadState> =>
      atoms.directAtom({ environmentId: destinationId, threadId, expanded }),
  };
}
