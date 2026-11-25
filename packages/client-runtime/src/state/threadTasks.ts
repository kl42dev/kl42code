import {
  AuthOrchestrationReadScope,
  authScopeRequiredResponse,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  PeerLinkThreadReadError,
  sessionGrantsScope,
  ThreadId,
  ThreadTasksError,
  WS_METHODS,
  type ApplyThreadTaskActionInputV1,
  type ApplyThreadTaskActionResultV1,
  type AuthSessionState,
  type GetThreadTaskStopInputV1,
  type NodeId,
  type OrchestrationV2Subagent,
  type ProviderDriverKind,
  type RunId,
  type ServerConfig,
  type ThreadTaskAction,
  type ThreadTaskGeneration,
  type ThreadTaskKey,
  type ThreadTaskLocator,
  type ThreadTaskOutcomeV1,
  type ThreadTaskRequestId,
  type ThreadTaskRowSelectionV1,
  type ThreadTaskSelectionV1,
  type ThreadTasksAvailability,
  type ThreadTasksFrameV1,
  type ThreadTasksRowV1,
  type ThreadTasksSourceV1,
  type ThreadTasksStopAllV1,
  type ThreadTaskStopPageV1,
  type ThreadTaskStopSummaryV1,
  type ThreadTaskStopTargetV1,
} from "@t3tools/contracts";
import { teamHostProfileForPermissions } from "@t3tools/contracts/teamHostAccess";
import { queuedRunsInDeliveryOrder } from "@t3tools/shared/queuedRunOrder";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { ConnectionBlockedError, type PreparedConnection } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  EnvironmentRpcUnavailableError,
  isRpcClientError,
  requestInSession,
  subscribeInSession,
  subscriptionRetryDelay,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { followStreamInEnvironment } from "./environmentStreams.ts";
import { isActiveSubagentStatus } from "./subagentRuntime.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  executeAtomQuery,
  type AtomCommandResult,
} from "./runtime.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";
import { createEnvironmentSessionAtoms, SessionHttpClientUnavailable } from "./session.ts";

type Owner = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};
type Mode = "direct" | "linked" | "targeted";
type Unavailable = Exclude<ThreadTasksAvailability, "complete">;
type Reset = Extract<ThreadTasksFrameV1, { readonly kind: "reset" }>;
type Rows = Extract<ThreadTasksFrameV1, { readonly kind: "rows" }>;
type Patch = Extract<ThreadTasksFrameV1, { readonly kind: "patch" }>;
type Ready = Extract<ThreadTasksFrameV1, { readonly kind: "ready" }>;
type Entry = Rows["entries"][number];
type Removal = Patch["removes"][number];

type Cut = {
  readonly epoch: string;
  readonly revision: number;
  readonly ownerAvailability: ThreadTasksAvailability;
  readonly rows: ReadonlyMap<ThreadTaskKey, ThreadTasksRowV1>;
  readonly sources: ReadonlyMap<ThreadTaskKey, ThreadTasksSourceV1>;
  readonly receipts: ReadonlyMap<ThreadTaskRequestId, ThreadTaskStopSummaryV1>;
  readonly stopAll: ThreadTasksStopAllV1 | null;
  readonly complete: boolean;
  readonly ordered: ReadonlyArray<ThreadTasksRowV1>;
  readonly childrenByParent: ReadonlyMap<ThreadTaskKey, ReadonlyArray<ThreadTasksRowV1>>;
};
type Transfer = {
  readonly epoch: string;
  readonly revision: number;
  readonly reset: Reset | null;
  readonly chunks: ReadonlyArray<Rows | Patch>;
};

export type ThreadTasksState = {
  readonly owner: Owner | null;
  readonly mode: Mode;
  readonly connectionId: string | null;
  readonly cut: Cut | null;
  readonly sync:
    | { readonly kind: "loading" }
    | { readonly kind: "receiving"; readonly transfer: Transfer }
    | { readonly kind: "ready" }
    | { readonly kind: "unavailable"; readonly reason: Unavailable };
};

export type ThreadTasksEvent =
  | {
      readonly kind: "connect";
      readonly connectionId: string;
      readonly owner: Owner;
      readonly mode: Mode;
      readonly retainCut?: boolean;
    }
  | {
      readonly kind: "unavailable";
      readonly connectionId: string;
      readonly reason: Unavailable;
    }
  | {
      readonly kind: "frame";
      readonly connectionId: string;
      readonly frame: ThreadTasksFrameV1;
    };

export const initialThreadTasksState: ThreadTasksState = {
  owner: null,
  mode: "direct",
  connectionId: null,
  cut: null,
  sync: { kind: "loading" },
};

const rowOrder = {
  run: 0,
  request: 1,
  tool: 2,
  queue: 3,
  completionWake: 4,
  background: 5,
  native: 6,
  child: 7,
  delegate: 8,
  watch: 9,
  schedule: 10,
} as const satisfies Record<ThreadTasksRowV1["kind"], number>;

function indexRows(rows: ReadonlyMap<ThreadTaskKey, ThreadTasksRowV1>) {
  const childrenByParent = new Map<ThreadTaskKey, ThreadTasksRowV1[]>();
  const roots: ThreadTasksRowV1[] = [];
  const queued: Extract<ThreadTasksRowV1, { readonly kind: "queue" }>[] = [];
  for (const row of rows.values()) {
    if (row.kind === "queue") {
      queued.push(row);
      continue;
    }
    const parent =
      "parentKey" in row && row.parentKey !== undefined ? rows.get(row.parentKey) : undefined;
    if (
      parent !== undefined &&
      parent.sourceKey === row.sourceKey &&
      ((row.kind === "request" && (parent.kind === "run" || parent.kind === "child")) ||
        (row.kind === "delegate" && parent.kind === "child"))
    ) {
      const group = childrenByParent.get(parent.key);
      if (group === undefined) childrenByParent.set(parent.key, [row]);
      else group.push(row);
    } else {
      roots.push(row);
    }
  }
  const deliveryOrder = queuedRunsInDeliveryOrder(
    queued,
    (row) => row.origin === "delegatedCompletion",
  );
  const ordered = [...roots, ...deliveryOrder].sort(
    (left, right) => rowOrder[left.kind] - rowOrder[right.kind],
  );
  return { ordered, childrenByParent };
}

const entryKey = (entry: Entry): string => {
  switch (entry.kind) {
    case "row":
      return entry.row.key;
    case "source":
      return entry.source.key;
    case "receipt":
      return entry.receipt.operationId;
  }
};

function commitCut(state: ThreadTasksState, transfer: Transfer, ready: Ready): Cut | null {
  if (
    ready.finalChunkIndex !== (transfer.chunks.length === 0 ? null : transfer.chunks.length - 1) ||
    (transfer.reset !== null && ready.totalCount !== transfer.reset.totalCount)
  )
    return null;

  const base = transfer.reset === null ? state.cut : null;
  const ownerAvailability = transfer.reset?.ownerAvailability ?? base?.ownerAvailability;
  if (ownerAvailability === undefined) return null;
  const rows = new Map(base?.rows);
  const sources = new Map(base?.sources);
  const receipts = new Map(base?.receipts);
  const touched = new Set<string>();
  const touch = (kind: Entry["kind"], key: string) => {
    const identity = `${kind}:${key}`;
    if (touched.has(identity)) return false;
    touched.add(identity);
    return true;
  };
  const remove = ({ kind, key }: Removal) => {
    if (!touch(kind, key)) return false;
    switch (kind) {
      case "row":
        return rows.delete(key);
      case "source":
        return sources.delete(key);
      case "receipt":
        return receipts.delete(key);
    }
  };
  for (const chunk of transfer.chunks) {
    const entries = chunk.kind === "rows" ? chunk.entries : chunk.upserts;
    for (const entry of entries) {
      const key = entryKey(entry);
      if (!touch(entry.kind, key)) return null;
      switch (entry.kind) {
        case "row": {
          const row = entry.row;
          if (state.mode === "linked" && row.control.kind === "row") return null;
          rows.set(key, reuseUnchanged(state.cut?.rows.get(key), row));
          break;
        }
        case "source":
          sources.set(key, reuseUnchanged(state.cut?.sources.get(key), entry.source));
          break;
        case "receipt": {
          const previous = state.cut?.receipts.get(key);
          if (previous !== undefined && previous.revision > entry.receipt.revision) return null;
          receipts.set(key, reuseUnchanged(previous, entry.receipt));
          break;
        }
      }
    }
    if (chunk.kind === "patch" && !chunk.removes.every(remove)) return null;
  }
  if (rows.size !== ready.totalCount) return null;

  const sameRows =
    base !== null &&
    rows.size === base.rows.size &&
    [...rows].every(([key, row]) => base.rows.get(key) === row);
  const complete =
    ownerAvailability === "complete" &&
    [...sources.values()].every((source) => source.availability === "complete") &&
    [...rows.values()].every((row) => row.sourceKey === undefined || sources.has(row.sourceKey));
  return {
    epoch: ready.epoch,
    revision: ready.revision,
    ownerAvailability,
    rows: sameRows ? base.rows : rows,
    sources,
    receipts,
    stopAll: state.mode === "direct" ? (ready.stopAll ?? null) : null,
    complete,
    ...(sameRows
      ? { ordered: base.ordered, childrenByParent: base.childrenByParent }
      : indexRows(rows)),
  };
}

function unavailable(state: ThreadTasksState, reason: Unavailable): ThreadTasksState {
  return {
    ...state,
    cut: reason === "offline" || reason === "incomplete" ? state.cut : null,
    sync: { kind: "unavailable", reason },
  };
}

function receiveFrame(state: ThreadTasksState, frame: ThreadTasksFrameV1): ThreadTasksState {
  if (state.sync.kind === "unavailable") return state;
  const transfer = state.sync.kind === "receiving" ? state.sync.transfer : null;
  const previous = state.sync.kind === "ready" || transfer?.reset === null ? state.cut : null;
  const epoch = transfer?.epoch ?? previous?.epoch;
  if (epoch !== undefined && frame.epoch !== epoch) return state;
  if (previous !== null && frame.revision <= previous.revision) return state;

  if (frame.kind === "reset") {
    if (transfer !== null) return unavailable(state, "incomplete");
    return {
      ...state,
      sync: {
        kind: "receiving",
        transfer: { epoch: frame.epoch, revision: frame.revision, reset: frame, chunks: [] },
      },
    };
  }
  if (frame.kind === "patch" && transfer === null) {
    if (previous === null || frame.baseRevision !== previous.revision || frame.index !== 0)
      return unavailable(state, "incomplete");
    return {
      ...state,
      sync: {
        kind: "receiving",
        transfer: { epoch: frame.epoch, revision: frame.revision, reset: null, chunks: [frame] },
      },
    };
  }
  if (transfer === null || frame.revision !== transfer.revision)
    return unavailable(state, "incomplete");

  if (frame.kind === "ready") {
    const cut = commitCut(state, transfer, frame);
    return cut === null
      ? unavailable(state, "incomplete")
      : { ...state, cut, sync: { kind: "ready" } };
  }
  if (
    frame.index !== transfer.chunks.length ||
    (frame.kind === "rows" && transfer.reset === null) ||
    (frame.kind === "patch" &&
      (transfer.reset !== null || frame.baseRevision !== state.cut?.revision))
  )
    return unavailable(state, "incomplete");
  return {
    ...state,
    sync: { kind: "receiving", transfer: { ...transfer, chunks: [...transfer.chunks, frame] } },
  };
}

export function reduceThreadTasks(
  state: ThreadTasksState,
  event: ThreadTasksEvent,
): ThreadTasksState {
  if (event.kind === "connect") {
    const keep =
      event.retainCut === true &&
      state.mode === event.mode &&
      state.owner?.environmentId === event.owner.environmentId &&
      state.owner.threadId === event.owner.threadId;
    return {
      owner: event.owner,
      connectionId: event.connectionId,
      mode: event.mode,
      cut: keep ? state.cut : null,
      sync: { kind: "loading" },
    };
  }
  if (event.connectionId !== state.connectionId) return state;
  return event.kind === "unavailable"
    ? unavailable(state, event.reason)
    : receiveFrame(state, event.frame);
}

const noChildren: Cut["childrenByParent"] = new Map();
const noSources: Cut["sources"] = new Map();
const noReceipts: Cut["receipts"] = new Map();
const noRows: Cut["ordered"] = [];

export function selectThreadTasks(state: ThreadTasksState) {
  const { cut, sync } = state;
  const ready = sync.kind === "ready";
  const stopAll = ready && cut?.ownerAvailability === "complete" ? cut.stopAll : null;
  return {
    status: sync.kind,
    stale: cut !== null && !ready,
    reason: sync.kind === "unavailable" ? sync.reason : null,
    ownerAvailability: cut?.ownerAvailability ?? null,
    complete: ready && cut?.complete === true,
    rowCount: cut?.rows.size ?? 0,
    receivingCount: sync.kind === "receiving" ? (sync.transfer.reset?.totalCount ?? null) : null,
    rows: cut?.ordered ?? noRows,
    childrenByParent: cut?.childrenByParent ?? noChildren,
    sources: cut?.sources ?? noSources,
    receipts: cut?.receipts ?? noReceipts,
    stopAll,
    stopAllAction:
      stopAll === null || state.owner === null
        ? null
        : {
            ...state.owner,
            selection: { kind: "all" as const, actionSetStamp: stopAll.actionSetStamp },
          },
  };
}

export function selectThreadTaskAction(
  state: ThreadTasksState,
  key: ThreadTaskKey,
): (Owner & { readonly selection: ThreadTaskRowSelectionV1 }) | null {
  const { cut, owner, mode, sync } = state;
  if (
    mode === "linked" ||
    sync.kind !== "ready" ||
    owner === null ||
    cut?.ownerAvailability !== "complete"
  )
    return null;
  const row = cut.rows.get(key);
  return row?.control.kind === "row" &&
    (row.sourceKey === undefined || cut.sources.get(row.sourceKey)?.availability === "complete")
    ? { ...owner, selection: row.control }
    : null;
}

/** @public */
export type ThreadTasksView = ReturnType<typeof selectThreadTasks>;

/** @public Immutable request identity kept while the first server reply is ambiguous. */
export interface ThreadTaskCapturedRequest {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly selection: ThreadTaskSelectionV1;
  readonly requestId: ThreadTaskRequestId;
  readonly authorityKey?: string | null;
}

/** @public Monotonic ticket fencing one in-flight Tasks operation against authority changes or supersession. */
export interface ThreadTaskOperationTicket {
  readonly id: number;
  readonly key: string;
  readonly authorityKey: string | null;
  readonly selection?: ThreadTaskSelectionV1;
  readonly sourceKey?: ThreadTaskKey;
}

/** @public */
export type ThreadTaskActionFeedback =
  | {
      readonly kind: "receipt";
      readonly receipt: ThreadTaskStopSummaryV1;
      readonly selection?: ThreadTaskSelectionV1;
      readonly authorityKey?: string | null;
    }
  | {
      readonly kind: "ambiguous";
      readonly request: ThreadTaskCapturedRequest;
      readonly reason: string | null;
      readonly errorMessage?: string | undefined;
      readonly authorityKey?: string | null;
    }
  | {
      readonly kind: "error";
      readonly reason: string | null;
      readonly retryable?: boolean;
      readonly selection?: ThreadTaskSelectionV1;
      readonly errorMessage?: string | undefined;
      readonly authorityKey?: string | null;
    };

/** @public Classification of an action RPC error into ambiguous transport loss vs definite server failure. */
export type ThreadTaskActionErrorClassification =
  | { readonly kind: "ambiguous"; readonly reason: string | null }
  | { readonly kind: "definite"; readonly reason: string | null; readonly retryable: boolean };

/** @public Recovery command for an ambiguous reply (same UUID) or definite retryable failure (new UUID, original generation). */
export type ThreadTaskRetryAction =
  | {
      readonly mode: "replay";
      readonly requestId: ThreadTaskRequestId;
      readonly selection: ThreadTaskSelectionV1;
    }
  | {
      readonly mode: "new-request";
      readonly selection: ThreadTaskSelectionV1;
    };

/** @public Classifies an `applyThreadTaskAction` error as ambiguous (reply lost) vs definite. */
export function classifyThreadTaskActionError(error: unknown): ThreadTaskActionErrorClassification {
  if (isEnvironmentAuthorizationError(error)) {
    return { kind: "definite", reason: "permission_denied", retryable: false };
  }
  if (isThreadTasksError(error)) {
    return {
      kind: "definite",
      reason: error.reason,
      retryable: error.reason === "unavailable" || error.reason === "request_conflict",
    };
  }
  if (isPeerLinkThreadReadError(error)) {
    return { kind: "definite", reason: error.reason, retryable: false };
  }
  if (isConnectionBlockedError(error)) {
    return { kind: "definite", reason: error.reason, retryable: false };
  }
  return { kind: "ambiguous", reason: "unavailable" };
}

function formatThreadTaskActionErrorMessage(error: unknown): string | undefined {
  const raw = error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** @public Resolves safe retry recovery for a captured generation without retargeting a newer generation. */
export function resolveThreadTaskRetryAction(input: {
  readonly ready: boolean;
  readonly capturedSelection: ThreadTaskSelectionV1 | null;
  readonly feedback: ThreadTaskActionFeedback | null;
  readonly rowStop?: ThreadTasksRowV1["stop"] | null;
  readonly rowSelection?: ThreadTaskRowSelectionV1 | null;
  readonly receiptTargets?: ReadonlyArray<ThreadTaskStopTargetV1> | null;
}): ThreadTaskRetryAction | null {
  if (!input.ready) return null;
  const {
    capturedSelection,
    feedback,
    rowStop = null,
    rowSelection = null,
    receiptTargets = null,
  } = input;
  if (feedback?.kind === "ambiguous") {
    return {
      mode: "replay",
      requestId: feedback.request.requestId,
      selection: feedback.request.selection,
    };
  }
  if (feedback?.kind === "error") {
    if (feedback.retryable !== true) return null;
    const selection = feedback.selection ?? capturedSelection;
    return selection === null ? null : { mode: "new-request", selection };
  }
  if (feedback?.kind === "receipt") {
    const selection = feedback.selection ?? capturedSelection;
    if (selection === null) return null;
    if (rowStop !== null && rowStop.operationId === feedback.receipt.operationId) {
      return rowStop.outcome.state === "failed" && rowStop.outcome.retryable
        ? { mode: "new-request", selection }
        : null;
    }
    if (receiptTargets !== null && receiptTargets.length > 0) {
      if (selection.kind === "row") {
        const matchingTarget = receiptTargets.find(
          (target) =>
            target.expectedGeneration === selection.expectedGeneration &&
            target.action === selection.action,
        );
        return matchingTarget !== undefined &&
          matchingTarget.outcome.state === "failed" &&
          matchingTarget.outcome.retryable
          ? { mode: "new-request", selection }
          : null;
      }
      if (
        feedback.receipt.totals.refused === 0 &&
        feedback.receipt.totals.unsupported === 0 &&
        receiptTargets.some(
          (target) => target.outcome.state === "failed" && target.outcome.retryable,
        )
      ) {
        return { mode: "new-request", selection };
      }
    }
    return null;
  }
  if (rowStop !== null && rowStop.outcome.state === "failed" && rowStop.outcome.retryable) {
    const targetSelection =
      rowSelection ?? (capturedSelection?.kind === "row" ? capturedSelection : null);
    if (
      targetSelection !== null &&
      (capturedSelection === null ||
        (capturedSelection.kind === "row" &&
          capturedSelection.expectedGeneration === targetSelection.expectedGeneration &&
          capturedSelection.action === targetSelection.action))
    ) {
      return { mode: "new-request", selection: targetSelection };
    }
  }
  return null;
}

/** @public */
export type ThreadTaskStopSummaryStatus =
  | "empty"
  | "outstanding"
  | "accepted"
  | "failed"
  | "refused"
  | "unsupported"
  | "ended"
  | "confirmed";

/** @public Key scoping pending state and local receipt feedback to one destination, thread, row generation and action. */
export function threadTaskRowPendingKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  selection: Pick<ThreadTaskRowSelectionV1, "action" | "expectedGeneration">,
): string {
  return JSON.stringify([
    "row",
    environmentId,
    threadId,
    selection.expectedGeneration,
    selection.action,
  ]);
}

/** @public Key scoping pending state and local receipt feedback for Stop all to one destination, thread, and action-set stamp. */
export function threadTaskStopAllPendingKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  actionSetStamp: string,
): string {
  return JSON.stringify(["all", environmentId, threadId, actionSetStamp]);
}

/** @public Key scoping pending state and local receipt feedback to one destination, thread, and exact selection. */
export function threadTaskSelectionPendingKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  selection: ThreadTaskSelectionV1,
): string {
  return selection.kind === "all"
    ? threadTaskStopAllPendingKey(environmentId, threadId, selection.actionSetStamp)
    : threadTaskRowPendingKey(environmentId, threadId, selection);
}

const NO_PENDING_ATOM = Atom.make(false).pipe(Atom.withLabel("thread-tasks:pending:none"));
const NO_FEEDBACK_ATOM = Atom.make<ThreadTaskActionFeedback | null>(null).pipe(
  Atom.withLabel("thread-tasks:feedback:none"),
);

const MAX_SETTLED_FEEDBACK_ENTRIES = 32;

interface StoredThreadTaskFeedback {
  readonly authorityKey: string | null;
  readonly grantKey: string | null;
  readonly sourceKey?: ThreadTaskKey;
  readonly feedback: ThreadTaskActionFeedback;
}

function isSettledThreadTaskFeedback(feedback: ThreadTaskActionFeedback): boolean {
  return feedback.kind === "error" || (feedback.kind === "receipt" && feedback.receipt.settled);
}

function environmentFromPendingKey(key: string): EnvironmentId | null {
  if (!key.startsWith('["row",') && !key.startsWith('["all",')) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(key);
    if (Array.isArray(parsed) && typeof parsed[1] === "string") {
      return parsed[1] as EnvironmentId;
    }
  } catch {
    return null;
  }
  return null;
}

function environmentMatchesPendingKey(key: string, environmentId: EnvironmentId): boolean {
  const rowPrefix = `["row",${JSON.stringify(environmentId)},`;
  const allPrefix = `["all",${JSON.stringify(environmentId)},`;
  return key.startsWith(rowPrefix) || key.startsWith(allPrefix);
}

function threadMatchesPendingKey(
  key: string,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): boolean {
  const rowPrefix = `["row",${JSON.stringify(environmentId)},${JSON.stringify(threadId)},`;
  const allPrefix = `["all",${JSON.stringify(environmentId)},${JSON.stringify(threadId)},`;
  return key.startsWith(rowPrefix) || key.startsWith(allPrefix);
}

function isRevokedAvailability(availability: ThreadTasksAvailability): boolean {
  return availability !== "complete" && availability !== "offline" && availability !== "incomplete";
}

const REMOTE_DELEGATE_ACTIONS: ReadonlySet<ThreadTaskAction> = new Set([
  "removeQueuedRemoteDelegate",
  "cancelRemoteDelegateStart",
  "interruptRemoteDelegatedTurn",
]);
const SCHEDULE_ACTIONS: ReadonlySet<ThreadTaskAction> = new Set([
  "pauseSchedule",
  "resumeSchedule",
]);

function rowMatchesLocator(row: ThreadTasksRowV1, selection: ThreadTaskRowSelectionV1): boolean {
  if (row.control.kind === "row" && row.control.expectedGeneration === selection.expectedGeneration)
    return true;
  const loc = selection.locator;
  if (loc.kind === "subagent") {
    return (
      ("subagent" in row &&
        row.subagent?.kind === "subagent" &&
        row.subagent.taskId === loc.taskId) ||
      (row.navigation?.kind === "subagent" && row.navigation.taskId === loc.taskId)
    );
  }
  if (loc.kind === "schedule") {
    return row.navigation?.kind === "schedule" && row.navigation.scheduleId === loc.scheduleId;
  }
  return loc.kind === "run" && row.navigation?.kind === "run" && row.navigation.runId === loc.runId;
}

function isEntryFencedByCut(
  selection: ThreadTaskSelectionV1 | undefined,
  sourceKey: ThreadTaskKey | undefined,
  cut: Cut,
  revokedSources: ReadonlySet<ThreadTaskKey>,
  hasRevokedPeer: boolean,
  hasRevokedSchedule: boolean,
): boolean {
  if (isRevokedAvailability(cut.ownerAvailability)) return true;
  if (sourceKey !== undefined && revokedSources.has(sourceKey)) return true;
  if (selection?.kind !== "row") return false;
  let matchedComplete = false;
  for (const row of cut.rows.values()) {
    if (!rowMatchesLocator(row, selection)) continue;
    if (row.sourceKey !== undefined && revokedSources.has(row.sourceKey)) return true;
    if (row.control.kind === "readOnly" && row.control.reason === "permission_denied") return true;
    if (
      row.sourceKey === undefined ||
      cut.sources.get(row.sourceKey)?.availability === "complete"
    ) {
      matchedComplete = true;
    }
  }
  return (
    !matchedComplete &&
    ((REMOTE_DELEGATE_ACTIONS.has(selection.action) && hasRevokedPeer) ||
      (SCHEDULE_ACTIONS.has(selection.action) && hasRevokedSchedule))
  );
}

/** @public */
export function createThreadTaskPendingStore() {
  let nextTicketId = 0;
  const pendingByKeyAtom = Atom.make<ReadonlyMap<string, ThreadTaskOperationTicket>>(
    new Map<string, ThreadTaskOperationTicket>(),
  ).pipe(Atom.keepAlive, Atom.withLabel("thread-tasks:pending-keys"));
  const feedbackByKeyAtom = Atom.make<ReadonlyMap<string, StoredThreadTaskFeedback>>(
    new Map<string, StoredThreadTaskFeedback>(),
  ).pipe(Atom.keepAlive, Atom.withLabel("thread-tasks:feedback-by-key"));
  const lastAuthorityByEnvAtom = Atom.make<ReadonlyMap<EnvironmentId, string>>(
    new Map<EnvironmentId, string>(),
  ).pipe(Atom.keepAlive, Atom.withLabel("thread-tasks:last-authority-by-env"));
  const dirtyAuthorityEnvsAtom = Atom.make<ReadonlySet<EnvironmentId>>(
    new Set<EnvironmentId>(),
  ).pipe(Atom.keepAlive, Atom.withLabel("thread-tasks:dirty-authority-envs"));

  const writeFeedbackEntry = (
    registry: AtomRegistry.AtomRegistry,
    key: string,
    entry: StoredThreadTaskFeedback,
  ) => {
    const currentFeedback = registry.get(feedbackByKeyAtom);
    const nextFeedback = new Map(currentFeedback);
    // Re-insert to maintain recency order for settled-entry eviction.
    nextFeedback.delete(key);
    nextFeedback.set(key, entry);
    if (isSettledThreadTaskFeedback(entry.feedback)) {
      let settledCount = 0;
      for (const candidate of nextFeedback.values()) {
        if (isSettledThreadTaskFeedback(candidate.feedback)) {
          settledCount += 1;
        }
      }
      if (settledCount > MAX_SETTLED_FEEDBACK_ENTRIES) {
        let excess = settledCount - MAX_SETTLED_FEEDBACK_ENTRIES;
        for (const [candidateKey, candidate] of nextFeedback.entries()) {
          if (excess <= 0) break;
          if (isSettledThreadTaskFeedback(candidate.feedback)) {
            nextFeedback.delete(candidateKey);
            excess -= 1;
          }
        }
      }
    }
    registry.set(feedbackByKeyAtom, nextFeedback);
  };

  const pendingForKey = Atom.family((key: string) =>
    Atom.make((get) => get(pendingByKeyAtom).has(key)).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`thread-tasks:pending:${key}`),
    ),
  );
  const pendingForKeyAndAuthority = Atom.family((composite: string) => {
    const [key, authorityKey] = JSON.parse(composite) as [string, string];
    return Atom.make((get) => get(pendingByKeyAtom).get(key)?.authorityKey === authorityKey).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`thread-tasks:pending:${composite}`),
    );
  });
  const feedbackForKey = Atom.family((key: string) =>
    Atom.make((get) => get(feedbackByKeyAtom).get(key)?.feedback ?? null).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`thread-tasks:feedback:${key}`),
    ),
  );
  const feedbackForKeyAndAuthority = Atom.family((composite: string) => {
    const [key, authorityKey] = JSON.parse(composite) as [string, string];
    return Atom.make((get) => {
      const entry = get(feedbackByKeyAtom).get(key);
      return entry !== undefined && entry.authorityKey === authorityKey ? entry.feedback : null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:feedback:${composite}`));
  });

  return {
    isPendingAtom: (key: string | null, authorityKey?: string | null): Atom.Atom<boolean> => {
      if (key === null || authorityKey === null) return NO_PENDING_ATOM;
      return authorityKey === undefined
        ? pendingForKey(key)
        : pendingForKeyAndAuthority(JSON.stringify([key, authorityKey]));
    },
    feedbackAtom: (
      key: string | null,
      authorityKey?: string | null,
    ): Atom.Atom<ThreadTaskActionFeedback | null> => {
      if (key === null || authorityKey === null) return NO_FEEDBACK_ATOM;
      return authorityKey === undefined
        ? feedbackForKey(key)
        : feedbackForKeyAndAuthority(JSON.stringify([key, authorityKey]));
    },
    begin: (
      registry: AtomRegistry.AtomRegistry,
      key: string,
      options?: {
        readonly authorityKey?: string | null;
        readonly selection?: ThreadTaskSelectionV1;
        readonly sourceKey?: ThreadTaskKey;
      },
    ): ThreadTaskOperationTicket | null => {
      const current = registry.get(pendingByKeyAtom);
      if (current.has(key)) return null;
      const ticket: ThreadTaskOperationTicket = {
        id: ++nextTicketId,
        key,
        authorityKey: options?.authorityKey ?? null,
        ...(options?.selection === undefined ? {} : { selection: options.selection }),
        ...(options?.sourceKey === undefined ? {} : { sourceKey: options.sourceKey }),
      };
      const envId = environmentFromPendingKey(key);
      if (envId !== null) {
        const lastAuth = registry.get(lastAuthorityByEnvAtom).get(envId);
        if (lastAuth !== ticket.authorityKey) {
          const dirty = registry.get(dirtyAuthorityEnvsAtom);
          if (!dirty.has(envId)) {
            const nextDirty = new Set(dirty);
            nextDirty.add(envId);
            registry.set(dirtyAuthorityEnvsAtom, nextDirty);
          }
        }
      }
      const nextPending = new Map(current);
      nextPending.set(key, ticket);
      registry.set(pendingByKeyAtom, nextPending);
      const feedback = registry.get(feedbackByKeyAtom);
      if (feedback.has(key)) {
        const nextFeedback = new Map(feedback);
        nextFeedback.delete(key);
        registry.set(feedbackByKeyAtom, nextFeedback);
      }
      return ticket;
    },
    finish: (
      registry: AtomRegistry.AtomRegistry,
      ticket: ThreadTaskOperationTicket,
      feedback?: ThreadTaskActionFeedback,
      options?: { readonly grantKey?: string | null },
    ): boolean => {
      const current = registry.get(pendingByKeyAtom);
      const active = current.get(ticket.key);
      if (active === undefined || active.id !== ticket.id) {
        return false;
      }
      const nextPending = new Map(current);
      nextPending.delete(ticket.key);
      registry.set(pendingByKeyAtom, nextPending);
      if (feedback !== undefined) {
        writeFeedbackEntry(registry, ticket.key, {
          authorityKey: ticket.authorityKey,
          grantKey: options?.grantKey ?? null,
          ...(ticket.sourceKey === undefined ? {} : { sourceKey: ticket.sourceKey }),
          feedback:
            feedback.authorityKey === undefined
              ? { ...feedback, authorityKey: ticket.authorityKey }
              : feedback,
        });
      }
      return true;
    },
    cancel: (registry: AtomRegistry.AtomRegistry, ticket: ThreadTaskOperationTicket): boolean => {
      const current = registry.get(pendingByKeyAtom);
      const active = current.get(ticket.key);
      if (active === undefined || active.id !== ticket.id) {
        return false;
      }
      const nextPending = new Map(current);
      nextPending.delete(ticket.key);
      registry.set(pendingByKeyAtom, nextPending);
      return true;
    },
    clear: (registry: AtomRegistry.AtomRegistry, key: string) => {
      const current = registry.get(pendingByKeyAtom);
      if (current.has(key)) {
        const next = new Map(current);
        next.delete(key);
        registry.set(pendingByKeyAtom, next);
      }
      const feedback = registry.get(feedbackByKeyAtom);
      if (feedback.has(key)) {
        const next = new Map(feedback);
        next.delete(key);
        registry.set(feedbackByKeyAtom, next);
      }
    },
    syncAuthority: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      authorityKey: string,
      grantKey?: string | null,
    ) => {
      const currentAuthority = registry.get(lastAuthorityByEnvAtom);
      const dirtyEnvs = registry.get(dirtyAuthorityEnvsAtom);
      if (currentAuthority.get(environmentId) === authorityKey && !dirtyEnvs.has(environmentId)) {
        return;
      }
      const currentPending = registry.get(pendingByKeyAtom);
      let nextPending: Map<string, ThreadTaskOperationTicket> | null = null;
      for (const [key, ticket] of currentPending.entries()) {
        if (
          environmentMatchesPendingKey(key, environmentId) &&
          ticket.authorityKey !== authorityKey
        ) {
          nextPending ??= new Map(currentPending);
          nextPending.delete(key);
        }
      }
      if (nextPending !== null) {
        registry.set(pendingByKeyAtom, nextPending);
      }
      const currentFeedback = registry.get(feedbackByKeyAtom);
      let nextFeedback: Map<string, StoredThreadTaskFeedback> | null = null;
      for (const [key, entry] of currentFeedback.entries()) {
        if (
          environmentMatchesPendingKey(key, environmentId) &&
          entry.authorityKey !== authorityKey
        ) {
          // On a new session with the same route/grants (unprovable identity), keep ambiguous
          // feedback visible as unknown so reading a ready cut can reconcile it without re-sending.
          const keepAmbiguousAsUnknown =
            entry.feedback.kind === "ambiguous" &&
            grantKey !== undefined &&
            grantKey !== null &&
            entry.grantKey === grantKey;
          nextFeedback ??= new Map(currentFeedback);
          if (keepAmbiguousAsUnknown && entry.feedback.kind === "ambiguous") {
            nextFeedback.set(key, {
              ...entry,
              authorityKey,
              feedback: {
                ...entry.feedback,
                authorityKey,
                request: { ...entry.feedback.request, authorityKey },
              },
            });
          } else {
            nextFeedback.delete(key);
          }
        }
      }
      if (nextFeedback !== null) {
        registry.set(feedbackByKeyAtom, nextFeedback);
      }
      if (currentAuthority.get(environmentId) !== authorityKey) {
        const nextAuthority = new Map(currentAuthority);
        nextAuthority.set(environmentId, authorityKey);
        registry.set(lastAuthorityByEnvAtom, nextAuthority);
      }
      if (dirtyEnvs.has(environmentId)) {
        const nextDirty = new Set(dirtyEnvs);
        nextDirty.delete(environmentId);
        registry.set(dirtyAuthorityEnvsAtom, nextDirty);
      }
    },
    reconcileCut: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      threadId: ThreadId,
      cut: Cut,
    ) => {
      const revokedSources = new Set<ThreadTaskKey>();
      let hasRevokedPeerSource = false;
      let hasRevokedScheduleSource = false;
      for (const source of cut.sources.values()) {
        if (isRevokedAvailability(source.availability)) {
          revokedSources.add(source.key);
          if (source.kind === "peer") hasRevokedPeerSource = true;
          if (source.kind === "schedules") hasRevokedScheduleSource = true;
        }
      }
      const checkFencing =
        isRevokedAvailability(cut.ownerAvailability) ||
        revokedSources.size > 0 ||
        [...cut.rows.values()].some(
          (row) => row.control.kind === "readOnly" && row.control.reason === "permission_denied",
        );
      if (checkFencing) {
        const currentPending = registry.get(pendingByKeyAtom);
        let nextPending: Map<string, ThreadTaskOperationTicket> | null = null;
        for (const [key, ticket] of currentPending.entries()) {
          if (
            threadMatchesPendingKey(key, environmentId, threadId) &&
            isEntryFencedByCut(
              ticket.selection,
              ticket.sourceKey,
              cut,
              revokedSources,
              hasRevokedPeerSource,
              hasRevokedScheduleSource,
            )
          ) {
            nextPending ??= new Map(currentPending);
            nextPending.delete(key);
          }
        }
        if (nextPending !== null) {
          registry.set(pendingByKeyAtom, nextPending);
        }
      }
      const currentFeedback = registry.get(feedbackByKeyAtom);
      if (currentFeedback.size === 0) return;
      let nextFeedback: Map<string, StoredThreadTaskFeedback> | null = null;
      for (const [key, entry] of currentFeedback.entries()) {
        if (!threadMatchesPendingKey(key, environmentId, threadId)) continue;
        const selection =
          entry.feedback.kind === "ambiguous"
            ? entry.feedback.request.selection
            : entry.feedback.selection;
        if (
          checkFencing &&
          isEntryFencedByCut(
            selection,
            entry.sourceKey,
            cut,
            revokedSources,
            hasRevokedPeerSource,
            hasRevokedScheduleSource,
          )
        ) {
          nextFeedback ??= new Map(currentFeedback);
          nextFeedback.delete(key);
          continue;
        }
        if (entry.feedback.kind === "ambiguous") {
          const committed = cut.receipts.get(entry.feedback.request.requestId);
          if (committed !== undefined) {
            nextFeedback ??= new Map(currentFeedback);
            nextFeedback.set(key, {
              ...entry,
              feedback: {
                kind: "receipt",
                receipt: committed,
                selection: entry.feedback.request.selection,
                authorityKey: entry.authorityKey,
              },
            });
          }
        }
      }
      if (nextFeedback !== null) {
        registry.set(feedbackByKeyAtom, nextFeedback);
      }
    },
    clearEnvironment: (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
      const current = registry.get(pendingByKeyAtom);
      let nextPending: Map<string, ThreadTaskOperationTicket> | null = null;
      for (const key of current.keys()) {
        if (environmentMatchesPendingKey(key, environmentId)) {
          nextPending ??= new Map(current);
          nextPending.delete(key);
        }
      }
      if (nextPending !== null) {
        registry.set(pendingByKeyAtom, nextPending);
      }
      const feedback = registry.get(feedbackByKeyAtom);
      let nextFeedback: Map<string, StoredThreadTaskFeedback> | null = null;
      for (const key of feedback.keys()) {
        if (environmentMatchesPendingKey(key, environmentId)) {
          nextFeedback ??= new Map(feedback);
          nextFeedback.delete(key);
        }
      }
      if (nextFeedback !== null) {
        registry.set(feedbackByKeyAtom, nextFeedback);
      }
      const currentAuthority = registry.get(lastAuthorityByEnvAtom);
      if (currentAuthority.has(environmentId)) {
        const nextAuthority = new Map(currentAuthority);
        nextAuthority.delete(environmentId);
        registry.set(lastAuthorityByEnvAtom, nextAuthority);
      }
      const dirtyEnvs = registry.get(dirtyAuthorityEnvsAtom);
      if (dirtyEnvs.has(environmentId)) {
        const nextDirty = new Set(dirtyEnvs);
        nextDirty.delete(environmentId);
        registry.set(dirtyAuthorityEnvsAtom, nextDirty);
      }
    },
    resolveRequestId: (
      registry: AtomRegistry.AtomRegistry,
      key: string,
      target: {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly selection: ThreadTaskSelectionV1;
        readonly authorityKey?: string | null;
        readonly freshRequestId?: boolean;
      },
      createId: () => ThreadTaskRequestId,
    ): ThreadTaskRequestId => {
      const existing = registry.get(feedbackByKeyAtom).get(key);
      const targetAuthority = target.authorityKey ?? null;
      if (
        target.freshRequestId !== true &&
        existing !== undefined &&
        existing.authorityKey === targetAuthority &&
        existing.feedback.kind === "ambiguous" &&
        existing.feedback.request.environmentId === target.environmentId &&
        existing.feedback.request.threadId === target.threadId &&
        JSON.stringify(existing.feedback.request.selection) === JSON.stringify(target.selection)
      ) {
        return existing.feedback.request.requestId;
      }
      return createId();
    },
    reset: (registry: AtomRegistry.AtomRegistry) => {
      registry.set(pendingByKeyAtom, new Map());
      registry.set(feedbackByKeyAtom, new Map());
      registry.set(lastAuthorityByEnvAtom, new Map());
      registry.set(dirtyAuthorityEnvsAtom, new Set());
    },
  };
}

/** @public Whether the current Tasks cut retains authorized read access to the owner thread. */
export function hasThreadTasksReadAccess(state: ThreadTasksState): boolean {
  return (
    state.owner !== null &&
    state.cut !== null &&
    state.cut.ownerAvailability === "complete" &&
    (state.sync.kind !== "unavailable" ||
      state.sync.reason === "offline" ||
      state.sync.reason === "incomplete")
  );
}

/** @public Whether receipt history/target paging is currently authorized on the direct cut. */
export function canPageThreadTaskReceipts(state: ThreadTasksState): boolean {
  return state.mode === "direct" && state.sync.kind === "ready" && hasThreadTasksReadAccess(state);
}

/**
 * @public Identity key for the current authorized Tasks read session, owner, epoch, and source access.
 * Returns `null` whenever owner read access is absent or revoked.
 */
export function threadTasksReadAuthorityKey(state: ThreadTasksState): string | null {
  if (!hasThreadTasksReadAccess(state) || state.owner === null || state.cut === null) {
    return null;
  }
  const sourceAccess = [...state.cut.sources.values()]
    .map((source) => `${source.key}:${source.availability}`)
    .sort()
    .join(",");
  return [
    state.mode,
    state.owner.environmentId,
    state.owner.threadId,
    state.connectionId ?? "",
    state.cut.epoch,
    sourceAccess,
  ].join("|");
}

/** @public */
export type ThreadTaskPendingStore = ReturnType<typeof createThreadTaskPendingStore>;

/** @public Shared pending-stop store synchronizing panel and retained exact controls per AtomRegistry. */
export const sharedThreadTaskPendingStore = createThreadTaskPendingStore();

/** @public Outcome of executing an exact Tasks action through the shared pending/feedback/replay store. */
export type ExecuteThreadTaskActionOutcome =
  | { readonly kind: "skipped" }
  | { readonly kind: "discarded" }
  | {
      readonly kind: "receipt";
      readonly requestId: ThreadTaskRequestId;
      readonly receipt: ThreadTaskStopSummaryV1;
      readonly authorityKey: string | null;
      readonly ticket: ThreadTaskOperationTicket;
    }
  | {
      readonly kind: "ambiguous";
      readonly request: ThreadTaskCapturedRequest;
      readonly reason: string | null;
      readonly errorMessage?: string | undefined;
      readonly error?: unknown;
      readonly authorityKey: string | null;
      readonly ticket: ThreadTaskOperationTicket;
    }
  | {
      readonly kind: "error";
      readonly requestId: ThreadTaskRequestId;
      readonly reason: string | null;
      readonly retryable: boolean;
      readonly errorMessage?: string | undefined;
      readonly error: unknown;
      readonly authorityKey: string | null;
      readonly ticket: ThreadTaskOperationTicket;
    };

/**
 * @public Executes one exact Tasks action with per-registry deduplication, ready matching access
 * admission, pinned-socket I/O, ticket finalization on every exit, and manual Retry request-ID
 * reuse (ambiguous) vs fresh-ID minting (definite). Never performs automatic replay.
 */
export async function executeThreadTaskAction(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly pendingStore?: ThreadTaskPendingStore;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly selection: ThreadTaskSelectionV1;
  readonly sourceKey?: ThreadTaskKey;
  readonly authorityKey?: string | null;
  readonly expectedAccessKey?: string | null;
  readonly accessSnapshotAtom?: Atom.Atom<ThreadTasksAccessSnapshot>;
  readonly isAuthorityCurrent?: () => boolean;
  readonly requestId?: ThreadTaskRequestId;
  readonly freshRequestId?: boolean;
  readonly createRequestId: () => ThreadTaskRequestId;
  readonly run: (
    payload: ApplyThreadTaskActionInputV1,
    session: RpcSession | null,
  ) => Promise<
    | { readonly _tag: "Success"; readonly value: ApplyThreadTaskActionResultV1 }
    | { readonly _tag: "Interrupted" }
    | { readonly _tag: "Failure"; readonly error: unknown }
  >;
}): Promise<ExecuteThreadTaskActionOutcome> {
  const store = input.pendingStore ?? sharedThreadTaskPendingStore;
  const key = threadTaskSelectionPendingKey(input.environmentId, input.threadId, input.selection);
  const unmountAccess =
    input.accessSnapshotAtom !== undefined ? input.registry.mount(input.accessSnapshotAtom) : null;
  let unsubscribeAccess: (() => void) | null = null;
  let activeTicket: ThreadTaskOperationTicket | null = null;
  let ticketFinalized = false;
  try {
    if (input.isAuthorityCurrent !== undefined && !input.isAuthorityCurrent()) {
      return { kind: "discarded" };
    }
    let authorityKey: string | null = null;
    let grantKey: string | null = null;
    let admittedRouteKey: string | null = null;
    let pinnedSocket: RpcSession | null = null;
    if (input.accessSnapshotAtom !== undefined) {
      const initialSnapshot = input.registry.get(input.accessSnapshotAtom);
      // Admit writes ONLY on a ready access snapshot that matches the view.
      if (initialSnapshot.kind !== "ready") {
        return { kind: "discarded" };
      }
      if (
        input.expectedAccessKey !== undefined &&
        (input.expectedAccessKey === null || initialSnapshot.accessKey !== input.expectedAccessKey)
      ) {
        return { kind: "discarded" };
      }
      authorityKey = initialSnapshot.accessKey;
      grantKey = initialSnapshot.grantKey;
      admittedRouteKey = initialSnapshot.routeKey;
      pinnedSocket = initialSnapshot.socket;
    } else {
      if (input.authorityKey === null || input.expectedAccessKey === null) {
        return { kind: "discarded" };
      }
      if (
        input.authorityKey !== undefined &&
        input.expectedAccessKey !== undefined &&
        input.authorityKey !== input.expectedAccessKey
      ) {
        return { kind: "discarded" };
      }
      authorityKey = input.authorityKey ?? input.expectedAccessKey ?? null;
    }

    const requestId =
      input.requestId ??
      store.resolveRequestId(
        input.registry,
        key,
        {
          environmentId: input.environmentId,
          threadId: input.threadId,
          selection: input.selection,
          authorityKey,
          ...(input.freshRequestId === undefined ? {} : { freshRequestId: input.freshRequestId }),
        },
        input.createRequestId,
      );
    const request: ThreadTaskCapturedRequest = {
      environmentId: input.environmentId,
      threadId: input.threadId,
      selection: input.selection,
      requestId,
      authorityKey,
    };
    const ticket = store.begin(input.registry, key, {
      authorityKey,
      selection: input.selection,
      ...(input.sourceKey === undefined ? {} : { sourceKey: input.sourceKey }),
    });
    if (ticket === null) {
      return { kind: "skipped" };
    }
    activeTicket = ticket;
    const snapshotLostAuthority = (snapshot: ThreadTasksAccessSnapshot): boolean =>
      snapshot.kind === "denied" ||
      snapshot.kind === "unsupported" ||
      (snapshot.kind === "ready" &&
        (snapshot.accessKey !== authorityKey || snapshot.socket !== pinnedSocket)) ||
      (admittedRouteKey !== null &&
        snapshot.routeKey !== null &&
        snapshot.routeKey !== admittedRouteKey);
    let authorityLost = false;
    if (input.accessSnapshotAtom !== undefined && authorityKey !== null) {
      unsubscribeAccess = input.registry.subscribe(input.accessSnapshotAtom, (snapshot) => {
        if (snapshotLostAuthority(snapshot)) {
          authorityLost = true;
          store.cancel(input.registry, ticket);
        }
      });
    }
    const result = await input.run(
      {
        threadId: input.threadId,
        requestId,
        selection: input.selection,
      },
      pinnedSocket,
    );
    const afterSnapshot =
      input.accessSnapshotAtom !== undefined ? input.registry.get(input.accessSnapshotAtom) : null;
    if (
      authorityLost ||
      (input.isAuthorityCurrent !== undefined && !input.isAuthorityCurrent()) ||
      (afterSnapshot !== null && snapshotLostAuthority(afterSnapshot))
    ) {
      store.cancel(input.registry, ticket);
      ticketFinalized = true;
      return { kind: "discarded" };
    }
    if (result._tag === "Success") {
      if (afterSnapshot !== null && afterSnapshot.kind !== "ready") {
        store.cancel(input.registry, ticket);
        ticketFinalized = true;
        return { kind: "discarded" };
      }
      const receipt = result.value.receipt;
      const committed = store.finish(
        input.registry,
        ticket,
        {
          kind: "receipt",
          receipt,
          selection: input.selection,
          authorityKey,
        },
        { grantKey },
      );
      ticketFinalized = true;
      return committed
        ? { kind: "receipt", requestId, receipt, authorityKey, ticket }
        : { kind: "discarded" };
    }
    if (result._tag === "Interrupted") {
      const committed = store.finish(
        input.registry,
        ticket,
        {
          kind: "ambiguous",
          request,
          reason: "unavailable",
          authorityKey,
        },
        { grantKey },
      );
      ticketFinalized = true;
      return committed
        ? { kind: "ambiguous", request, reason: "unavailable", authorityKey, ticket }
        : { kind: "discarded" };
    }
    const classified = classifyThreadTaskActionError(result.error);
    const errorMessage = formatThreadTaskActionErrorMessage(result.error);
    if (classified.kind === "ambiguous") {
      const committed = store.finish(
        input.registry,
        ticket,
        {
          kind: "ambiguous",
          request,
          reason: classified.reason,
          authorityKey,
          ...(errorMessage === undefined ? {} : { errorMessage }),
        },
        { grantKey },
      );
      ticketFinalized = true;
      return committed
        ? {
            kind: "ambiguous",
            request,
            reason: classified.reason,
            authorityKey,
            ticket,
            ...(errorMessage === undefined ? {} : { errorMessage }),
            error: result.error,
          }
        : { kind: "discarded" };
    }
    const committed = store.finish(
      input.registry,
      ticket,
      {
        kind: "error",
        reason: classified.reason,
        retryable: classified.retryable,
        selection: input.selection,
        authorityKey,
        ...(errorMessage === undefined ? {} : { errorMessage }),
      },
      { grantKey },
    );
    ticketFinalized = true;
    return committed
      ? {
          kind: "error",
          requestId,
          reason: classified.reason,
          retryable: classified.retryable,
          authorityKey,
          ticket,
          ...(errorMessage === undefined ? {} : { errorMessage }),
          error: result.error,
        }
      : { kind: "discarded" };
  } finally {
    if (activeTicket !== null && !ticketFinalized) {
      store.cancel(input.registry, activeTicket);
    }
    unsubscribeAccess?.();
    unmountAccess?.();
  }
}

const EMPTY_RECEIPTS_MAP: ReadonlyMap<ThreadTaskRequestId, ThreadTaskStopSummaryV1> = new Map();

/**
 * @public Resolves the authoritative receipt for a feedback entry from the live Tasks cut,
 * upgrading receipts to newer revisions and reconciling ambiguous requests whose receipt arrived.
 */
export function resolveThreadTaskFeedbackReceipt(
  state: ThreadTasksState,
  feedback: ThreadTaskActionFeedback | null,
): ThreadTaskStopSummaryV1 | null {
  if (feedback === null) return null;
  const receipts = state.cut?.receipts ?? EMPTY_RECEIPTS_MAP;
  if (feedback.kind === "receipt") {
    return resolveLatestThreadTaskReceipt(receipts, feedback.receipt);
  }
  if (feedback.kind === "ambiguous") {
    return receipts.get(feedback.request.requestId) ?? null;
  }
  return null;
}

function allViewRows(
  view: Pick<ThreadTasksView, "rows" | "childrenByParent">,
): ReadonlyArray<ThreadTasksRowV1> {
  if (view.childrenByParent.size === 0) return view.rows;
  const rows: ThreadTasksRowV1[] = [...view.rows];
  for (const children of view.childrenByParent.values()) {
    rows.push(...children);
  }
  return rows;
}

const CLAUDE_COMPATIBLE_WORKFLOW_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "omlx"]);

/** @public Subtype and ownership classification for correlating retained subagent controls. */
export type ThreadTaskSubagentTargetSubtype =
  | { readonly kind: "native"; readonly work: "subagent" | "workflow" }
  | { readonly kind: "delegate"; readonly ownership: "local" | "remote" };

/** @public Maps a projected subagent onto its Tasks correlation subtype and ownership. */
export function subagentTaskTargetSubtype(
  subagent: Pick<OrchestrationV2Subagent, "origin" | "remoteChild" | "workflow">,
): ThreadTaskSubagentTargetSubtype {
  if (subagent.origin === "app_owned") {
    return {
      kind: "delegate",
      ownership: subagent.remoteChild !== undefined ? "remote" : "local",
    };
  }
  return {
    kind: "native",
    work: subagent.workflow !== undefined ? "workflow" : "subagent",
  };
}

/**
 * @public Returns the explicit-ID native child inspector target ONLY when `navigation.kind === "subagent"`.
 * Never derives inspector availability from `row.subagent` correlation metadata.
 */
export function nativeChildInspectionTaskId(row: ThreadTasksRowV1): NodeId | null {
  return row.navigation?.kind === "subagent" ? row.navigation.taskId : null;
}

/** @public Whether a receipt summary carries non-happy outcomes worth expanding via target paging. */
export function receiptNeedsTargetDetail(receipt: ThreadTaskStopSummaryV1): boolean {
  const { totals } = receipt;
  return (
    totals.refused > 0 ||
    totals.ended > 0 ||
    totals.failed > 0 ||
    totals.unsupported > 0 ||
    totals.outstanding > 0
  );
}

/** @public Selects the most relevant target outcome from a direct receipt page for a row action or summary. */
export function selectThreadTaskReceiptTargetOutcome(input: {
  readonly targets: ReadonlyArray<ThreadTaskStopTargetV1>;
  readonly selection?: ThreadTaskSelectionV1 | null;
}): ThreadTaskOutcomeV1 | null {
  if (input.targets.length === 0) return null;
  const selection = input.selection;
  if (selection?.kind === "row") {
    const exact = input.targets.find(
      (target) =>
        target.action === selection.action &&
        target.expectedGeneration === selection.expectedGeneration,
    );
    if (exact !== undefined) return exact.outcome;
    const byAction = input.targets.find((target) => target.action === selection.action);
    if (byAction !== undefined) return byAction.outcome;
  }
  const notable = input.targets.find(
    (target) =>
      target.outcome.state === "refused" ||
      target.outcome.state === "ended" ||
      target.outcome.state === "failed" ||
      target.outcome.state === "unsupported" ||
      target.outcome.state === "outstanding",
  );
  return (notable ?? input.targets[0])?.outcome ?? null;
}

/** @public Row-local item produced by flattening root and nested Tasks rows for windowed lists. */
export interface FlatThreadTaskRowItem {
  readonly row: ThreadTasksRowV1;
  readonly nested: boolean;
  readonly selection: ThreadTaskRowSelectionV1 | null;
  readonly sourceLabel: string | undefined;
}

/**
 * @public Flattens root and nested Tasks rows into a single windowable list carrying only row-specific
 * inputs so receipt-only revisions do not force unaffected rows to re-render.
 */
export function flattenThreadTaskRows(
  state: ThreadTasksState,
  selected: ThreadTasksView,
): ReadonlyArray<FlatThreadTaskRowItem> {
  const items: FlatThreadTaskRowItem[] = [];
  for (const row of selected.rows) {
    items.push({
      row,
      nested: false,
      selection: selectThreadTaskAction(state, row.key)?.selection ?? null,
      sourceLabel: row.sourceKey ? selected.sources.get(row.sourceKey)?.label : undefined,
    });
    const children = selected.childrenByParent.get(row.key);
    if (children !== undefined) {
      for (const child of children) {
        items.push({
          row: child,
          nested: true,
          selection: selectThreadTaskAction(state, child.key)?.selection ?? null,
          sourceLabel: child.sourceKey ? selected.sources.get(child.sourceKey)?.label : undefined,
        });
      }
    }
  }
  return items;
}

function matchesSubagentSubtype(
  row: ThreadTasksRowV1,
  subtype: ThreadTaskSubagentTargetSubtype,
): boolean {
  if (subtype.kind === "native") {
    return row.kind === "native" && row.work === subtype.work;
  }
  return row.kind === "delegate";
}

function matchesSubagentAction(
  action: ThreadTaskAction,
  subtype: ThreadTaskSubagentTargetSubtype,
): boolean {
  if (subtype.kind === "native") {
    return subtype.work === "workflow" ? action === "stopWorkflow" : action === "stopNativeChild";
  }
  if (subtype.ownership === "remote") {
    return (
      action === "removeQueuedRemoteDelegate" ||
      action === "cancelRemoteDelegateStart" ||
      action === "interruptRemoteDelegatedTurn"
    );
  }
  return (
    action === "removeQueuedDelegate" ||
    action === "cancelDelegateStart" ||
    action === "interruptDelegatedTurn"
  );
}

/** @public Correlates a retained subagent or workflow control to its Tasks row via `subagent` identity first. */
export function findThreadTaskRowForSubagent(
  view: Pick<ThreadTasksView, "rows" | "childrenByParent">,
  taskId: NodeId,
  subtype?: ThreadTaskSubagentTargetSubtype,
): ThreadTasksRowV1 | null {
  const rows =
    subtype === undefined
      ? allViewRows(view)
      : allViewRows(view).filter((row) => matchesSubagentSubtype(row, subtype));
  return (
    rows.find(
      (row) =>
        "subagent" in row && row.subagent?.kind === "subagent" && row.subagent.taskId === taskId,
    ) ??
    rows.find(
      (row) =>
        row.control.kind === "row" &&
        row.control.locator.kind === "subagent" &&
        row.control.locator.taskId === taskId,
    ) ??
    rows.find((row) => row.navigation?.kind === "subagent" && row.navigation.taskId === taskId) ??
    null
  );
}

/** @public Correlates an unresponsive Force banner to its captured `forceStop` row for an explicit run ID. */
export function findThreadTaskRowForForceStop(
  view: Pick<ThreadTasksView, "rows" | "childrenByParent">,
  runId: RunId | null | undefined,
): ThreadTasksRowV1 | null {
  if (runId == null) return null;
  return (
    allViewRows(view).find(
      (row) =>
        row.kind === "run" &&
        row.control.kind === "row" &&
        row.control.action === "forceStop" &&
        row.control.locator.kind === "run" &&
        row.control.locator.runId === runId,
    ) ?? null
  );
}

/** @public Verified exact action paired with the authoritative row it came from. */
export type ThreadTaskExactActionResolution = Owner & {
  readonly row: ThreadTasksRowV1;
  readonly selection: ThreadTaskRowSelectionV1;
  readonly disposesNestedWork: boolean;
};

/**
 * @public Resolves an exact retained subagent/workflow action only when owner, subtype,
 * active status, provider-native run/driver eligibility, and same-observation `expectedGeneration`
 * all match the live Tasks cut.
 */
export function resolveExactSubagentTaskAction(
  state: ThreadTasksState,
  input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly taskId: NodeId;
    readonly subtype: ThreadTaskSubagentTargetSubtype;
    readonly provenGeneration: ThreadTaskGeneration | null | undefined;
    readonly status?: OrchestrationV2Subagent["status"] | undefined;
    readonly runId?: RunId | null | undefined;
    readonly driver?: ProviderDriverKind | undefined;
  },
): ThreadTaskExactActionResolution | null {
  if (input.provenGeneration == null) return null;
  if (input.status !== undefined && !isActiveSubagentStatus(input.status)) return null;
  if (input.subtype.kind === "native" && "runId" in input && input.runId === null) return null;
  if (
    input.subtype.kind === "native" &&
    input.subtype.work === "workflow" &&
    "driver" in input &&
    (input.driver === undefined || !CLAUDE_COMPATIBLE_WORKFLOW_DRIVERS.has(input.driver))
  ) {
    return null;
  }
  if (
    state.owner === null ||
    state.owner.environmentId !== input.environmentId ||
    state.owner.threadId !== input.threadId
  ) {
    return null;
  }
  const row = findThreadTaskRowForSubagent(selectThreadTasks(state), input.taskId, input.subtype);
  if (row === null) return null;
  const selected = selectThreadTaskAction(state, row.key);
  if (selected === null) return null;
  if (
    selected.selection.locator.kind !== "subagent" ||
    selected.selection.locator.taskId !== input.taskId
  ) {
    return null;
  }
  if (!matchesSubagentAction(selected.selection.action, input.subtype)) return null;
  if (selected.selection.expectedGeneration !== input.provenGeneration) return null;
  return {
    ...selected,
    row,
    disposesNestedWork: row.kind === "native" && row.disposesNestedWork === true,
  };
}

/**
 * @public Resolves an exact retained Force stop action only when owner, run ID,
 * and same-observation attempt `expectedGeneration` all match the live Tasks cut.
 */
export function resolveExactForceStopTaskAction(
  state: ThreadTasksState,
  input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly runId: RunId | null | undefined;
    readonly provenGeneration: ThreadTaskGeneration | null | undefined;
  },
): ThreadTaskExactActionResolution | null {
  if (input.runId == null || input.provenGeneration == null) return null;
  if (
    state.owner === null ||
    state.owner.environmentId !== input.environmentId ||
    state.owner.threadId !== input.threadId
  ) {
    return null;
  }
  const row = findThreadTaskRowForForceStop(selectThreadTasks(state), input.runId);
  if (row === null) return null;
  const selected = selectThreadTaskAction(state, row.key);
  if (selected === null) return null;
  if (
    selected.selection.action !== "forceStop" ||
    selected.selection.locator.kind !== "run" ||
    selected.selection.locator.runId !== input.runId
  ) {
    return null;
  }
  if (selected.selection.expectedGeneration !== input.provenGeneration) return null;
  return { ...selected, row, disposesNestedWork: false };
}

/** @public */
export function classifyThreadTaskStopSummary(
  receipt: Pick<ThreadTaskStopSummaryV1, "totals">,
): ThreadTaskStopSummaryStatus {
  const { totals } = receipt;
  const total =
    totals.accepted +
    totals.outstanding +
    totals.confirmed +
    totals.ended +
    totals.refused +
    totals.unsupported +
    totals.failed;
  if (total === 0) return "empty";
  if (totals.outstanding > 0) return "outstanding";
  if (totals.accepted > 0) return "accepted";
  if (totals.failed > 0) return "failed";
  if (totals.refused > 0) return "refused";
  if (totals.unsupported > 0) return "unsupported";
  if (totals.ended > 0 && totals.confirmed === 0) return "ended";
  return "confirmed";
}

/** @public Returns the newest authoritative receipt for an operation from the live cut when available. */
export function resolveLatestThreadTaskReceipt(
  receipts: ReadonlyMap<ThreadTaskRequestId, ThreadTaskStopSummaryV1>,
  localReceipt: ThreadTaskStopSummaryV1,
): ThreadTaskStopSummaryV1 {
  const live = receipts.get(localReceipt.operationId);
  return live !== undefined && live.revision > localReceipt.revision ? live : localReceipt;
}

/** @public Result of resolving a receipt's typed outcome against a matching row stop or target page. */
export type ResolvedThreadTaskTargetOutcome =
  | {
      readonly kind: "outcome";
      readonly outcome: ThreadTaskOutcomeV1;
      readonly targets?: ReadonlyArray<ThreadTaskStopTargetV1>;
    }
  | { readonly kind: "none" }
  | { readonly kind: "discarded" };

/**
 * @public Resolves a typed outcome for one receipt using only a matching `row.stop.operationId`
 * or a matching target page (`operationId` and `revision >= receipt.revision`) while the admitting
 * read authority stays current.
 */
export async function resolveThreadTaskReceiptOutcome(input: {
  readonly receipt: ThreadTaskStopSummaryV1;
  readonly row: ThreadTasksRowV1 | null;
  readonly selection?: ThreadTaskSelectionV1 | null;
  readonly isAuthorityCurrent: () => boolean;
  readonly fetchTargets: (
    operationId: ThreadTaskRequestId,
  ) => Promise<
    | { readonly _tag: "Success"; readonly value: ThreadTaskStopPageV1 }
    | { readonly _tag: "Failure" }
  >;
}): Promise<ResolvedThreadTaskTargetOutcome> {
  if (!input.isAuthorityCurrent()) {
    return { kind: "discarded" };
  }
  if (input.row?.stop && input.row.stop.operationId === input.receipt.operationId) {
    return { kind: "outcome", outcome: input.row.stop.outcome };
  }
  if (!receiptNeedsTargetDetail(input.receipt)) {
    return { kind: "none" };
  }
  const page = await input.fetchTargets(input.receipt.operationId);
  if (!input.isAuthorityCurrent()) {
    return { kind: "discarded" };
  }
  if (
    page._tag !== "Success" ||
    page.value.kind !== "targets" ||
    page.value.operationId !== input.receipt.operationId ||
    page.value.revision < input.receipt.revision
  ) {
    return { kind: "none" };
  }
  const targetOutcome = selectThreadTaskReceiptTargetOutcome({
    targets: page.value.targets,
    ...(input.selection === undefined ? {} : { selection: input.selection }),
  });
  return targetOutcome === null
    ? { kind: "none" }
    : {
        kind: "outcome",
        outcome: targetOutcome,
        targets: page.value.targets,
      };
}

/** @public */
export function reduceThreadTasksFixture(
  fixture: {
    readonly owner: Owner;
    readonly mode: Mode;
    readonly frames: ReadonlyArray<ThreadTasksFrameV1>;
  },
  connectionId = "fixture",
): ThreadTasksState {
  const connected = reduceThreadTasks(initialThreadTasksState, {
    kind: "connect",
    connectionId,
    owner: fixture.owner,
    mode: fixture.mode,
  });
  return fixture.frames.reduce(
    (state, frame) => reduceThreadTasks(state, { kind: "frame", connectionId, frame }),
    connected,
  );
}

/** @public */
export function canonicalThreadTaskTargets(
  targets: ReadonlyArray<ThreadTaskLocator>,
): ReadonlyArray<ThreadTaskLocator> {
  const byKey = new Map<string, ThreadTaskLocator>();
  for (const target of targets) {
    byKey.set(JSON.stringify(target), target);
  }
  return [...byKey.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .slice(0, 16)
    .map(([, target]) => target);
}

/** @public Batches up to 16 canonical live locators from visible retained rows into one targeted subscription. */
export function selectVisibleThreadTaskLocators<T>(
  items: ReadonlyArray<T>,
  visibleIds: ReadonlySet<string> | null,
  getId: (item: T) => string,
  toLocator: (item: T) => ThreadTaskLocator | null,
  limit = 16,
): ReadonlyArray<ThreadTaskLocator> {
  const cap = Math.max(0, Math.min(16, limit));
  if (cap === 0) return [];
  const seen = new Set<string>();
  const locators: Array<ThreadTaskLocator> = [];
  for (const item of items) {
    if (visibleIds !== null && !visibleIds.has(getId(item))) continue;
    const locator = toLocator(item);
    if (locator === null) continue;
    const key = JSON.stringify(locator);
    if (seen.has(key)) continue;
    seen.add(key);
    locators.push(locator);
    if (visibleIds === null && locators.length >= cap) break;
  }
  return canonicalThreadTaskTargets(locators).slice(0, cap);
}

const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isThreadTasksError = Schema.is(ThreadTasksError);
const isPeerLinkThreadReadError = Schema.is(PeerLinkThreadReadError);
const isConnectionBlockedError = Schema.is(ConnectionBlockedError);
const isSessionHttpClientUnavailable = Schema.is(SessionHttpClientUnavailable);

type TasksCapability = "threadTasksV1" | "peerThreadTasksRelayV1";

/** @public Live read-access snapshot for a Tasks destination. */
export type ThreadTasksAccessSnapshot =
  | { readonly kind: "loading"; readonly routeKey: string | null }
  | { readonly kind: "offline"; readonly routeKey: string | null }
  | { readonly kind: "unsupported"; readonly routeKey: string }
  | { readonly kind: "denied"; readonly routeKey: string }
  | {
      readonly kind: "ready";
      readonly routeKey: string;
      readonly grantKey: string;
      readonly accessKey: string;
      readonly socket: RpcSession;
      readonly actionsSupported: boolean;
    };

type TasksAccessSnapshot = ThreadTasksAccessSnapshot;

/** @public Authenticated read-access identity and action support for a Tasks destination. */
export interface ThreadTasksReadAccess {
  readonly readable: boolean;
  readonly accessKey: string | null;
  readonly actionsSupported: boolean;
}

/** @public Session lookup value consumed by Tasks read-access scoping. */
export type ThreadTasksSocketSessionState =
  | { readonly socket: RpcSession; readonly session: AuthSessionState }
  | { readonly socket: RpcSession; readonly rejection: unknown };

const LOADING_ACCESS: TasksAccessSnapshot = { kind: "loading", routeKey: null };
const OFFLINE_ACCESS: TasksAccessSnapshot = { kind: "offline", routeKey: null };

const targetIdentityIds = new WeakMap<object, number>();
let nextTargetIdentityId = 0;

function objectIdentityId(value: object): number {
  let id = targetIdentityIds.get(value);
  if (id === undefined) {
    id = ++nextTargetIdentityId;
    targetIdentityIds.set(value, id);
  }
  return id;
}

function preparedRouteKey(prepared: PreparedConnection): string {
  switch (prepared.target._tag) {
    case "TeamHostConnectionTarget": {
      const leaseTag =
        prepared.httpAuthorization?._tag === "TeamHost"
          ? `:l${objectIdentityId(prepared.httpAuthorization)}`
          : "";
      return `team-host:${prepared.target.origin}:t${objectIdentityId(prepared.target)}${leaseTag}`;
    }
    case "PrimaryConnectionTarget":
      return `primary:${prepared.httpBaseUrl}`;
    case "BearerConnectionTarget":
      return `bearer:${prepared.target.connectionId}:${prepared.httpBaseUrl}`;
    case "SshConnectionTarget":
      return `ssh:${prepared.target.connectionId}:${prepared.httpBaseUrl}`;
    case "RelayConnectionTarget":
      return `relay:${prepared.environmentId}:${prepared.httpBaseUrl}`;
  }
}

function sessionGrantIdentityKey(routeKey: string, session: AuthSessionState): string {
  const grants =
    session.permissions !== undefined
      ? `p:${[...session.permissions].sort().join(",")}`
      : `s:${[...(session.scopes ?? [])].sort().join(",")}`;
  const teamHost =
    session.teamHost === undefined
      ? "ordinary"
      : `${session.teamHost.enrollmentId}:${session.teamHost.profile}:${session.teamHost.teamId ?? ""}:${session.teamHost.approvalId ?? ""}`;
  return `${routeKey}:${session.sessionMethod ?? "none"}:${teamHost}:${grants}`;
}

function sessionAccessKey(grantKey: string, socket: RpcSession): string {
  return `${grantKey}:s${objectIdentityId(socket)}`;
}

function sameAccessSnapshot(left: TasksAccessSnapshot, right: TasksAccessSnapshot): boolean {
  if (left.kind !== right.kind || left.routeKey !== right.routeKey) return false;
  if (left.kind === "ready" && right.kind === "ready") {
    return (
      left.grantKey === right.grantKey &&
      left.accessKey === right.accessKey &&
      left.socket === right.socket &&
      left.actionsSupported === right.actionsSupported
    );
  }
  return true;
}

function unavailableReasonFromCause(cause: Cause.Cause<unknown>): Unavailable {
  const error = Cause.squash(cause);
  if (isEnvironmentAuthorizationError(error)) return "permission_denied";
  if (isThreadTasksError(error)) {
    switch (error.reason) {
      case "unsupported":
      case "incompatible":
        return "unsupported";
      case "thread_not_found":
        return "not_found";
      case "unavailable":
      case "request_conflict":
      case "receipt_not_found":
        return "incomplete";
    }
  }
  if (isPeerLinkThreadReadError(error)) {
    switch (error.reason) {
      case "expired":
        return "expired";
      case "rejected":
      case "disabled":
        return "permission_denied";
      case "unreachable":
        return "offline";
      case "thread_not_found":
      case "unknown_link":
        return "not_found";
      case "incompatible":
        return "unsupported";
    }
  }
  if (isRpcClientError(error)) return "offline";
  return "incomplete";
}

const MAX_TASKS_STREAM_RETRIES = 3;
const TASKS_STREAM_RETRY_DELAY = Duration.millis(250);

function isChunkDecodeDefect(cause: Cause.Cause<unknown>): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) => reason._tag === "Die" && Schema.isSchemaError(reason.defect))
  );
}

function isTransportFailure(cause: Cause.Cause<unknown>): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) => reason._tag === "Fail" && isRpcClientError(reason.error))
  );
}

function isTransientPeerLoss(cause: Cause.Cause<unknown>): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every(
      (reason) =>
        reason._tag === "Fail" &&
        isPeerLinkThreadReadError(reason.error) &&
        reason.error.reason === "unreachable",
    )
  );
}

function isTransientTasksUnavailable(cause: Cause.Cause<unknown>): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every(
      (reason) =>
        reason._tag === "Fail" &&
        isThreadTasksError(reason.error) &&
        reason.error.reason === "unavailable",
    )
  );
}

function checkSessionReadAccess(
  supervisor: EnvironmentSupervisor["Service"],
): Effect.Effect<boolean> {
  if (supervisor.target?._tag !== "TeamHostConnectionTarget" || supervisor.prepared === undefined) {
    return Effect.succeed(true);
  }
  return SubscriptionRef.get(supervisor.prepared).pipe(
    Effect.flatMap((prepared) => {
      const authorization = Option.getOrUndefined(prepared)?.httpAuthorization;
      if (authorization?._tag !== "TeamHost") return Effect.succeed(false);
      if (!authorization.permissions.includes(AuthOrchestrationReadScope)) {
        return Effect.succeed(false);
      }
      return Effect.isSuccess(authorization.valid);
    }),
  );
}

function reduceTasksStream(input: {
  readonly mode: Mode;
  readonly owner: Owner;
  readonly subscribeEnvironmentId: EnvironmentId;
  readonly accessStream: Stream.Stream<TasksAccessSnapshot>;
  readonly retrySignalStream?: Stream.Stream<number>;
  readonly retryDelay: Duration.Input;
  readonly openSessionStream: (
    session: RpcSession,
  ) => Stream.Stream<ThreadTasksFrameV1, unknown, EnvironmentSupervisor>;
  readonly onAuthoritySync?: (accessKey: string, grantKey: string) => Effect.Effect<void>;
  readonly onAuthorityReset?: () => Effect.Effect<void>;
  readonly onExhaustedChange?: (exhausted: boolean) => Effect.Effect<void>;
  readonly onReadyCut?: (
    cut: Cut,
    access: Extract<TasksAccessSnapshot, { readonly kind: "ready" }>,
  ) => Effect.Effect<void, never, EnvironmentSupervisor>;
}): Stream.Stream<ThreadTasksState, never, EnvironmentRegistry> {
  const states: Stream.Stream<ThreadTasksState, never, EnvironmentSupervisor> = Stream.suspend(
    () => {
      let connectionSeq = 0;
      let lastConnectionId: string | null = null;
      let lastReadyGrantKey: string | null = null;
      let lastRouteKey: string | null = null;
      let currentState = initialThreadTasksState;
      let terminalStreamFailure = false;

      const apply = (event: ThreadTasksEvent): ThreadTasksState => {
        currentState = reduceThreadTasks(currentState, event);
        return currentState;
      };
      const syncAuthority = (accessKey: string, grantKey: string) =>
        input.onAuthoritySync?.(accessKey, grantKey) ?? Effect.void;
      const resetAuthority = () => input.onAuthorityReset?.() ?? Effect.void;
      const setExhausted = (exhausted: boolean) =>
        input.onExhaustedChange?.(exhausted) ?? Effect.void;

      const runAttempt = (
        access: Extract<TasksAccessSnapshot, { readonly kind: "ready" }>,
        attempt: number,
        initialRetainCut: boolean,
      ): Stream.Stream<ThreadTasksState, never, EnvironmentSupervisor> =>
        Stream.suspend(() => {
          const session = access.socket;
          const connectionId = `${input.mode}:${++connectionSeq}`;
          lastConnectionId = connectionId;
          let retryReason: Unavailable | null = null;
          let sawTerminalError = false;

          const connectStep = Stream.fromEffect(
            attempt === 0 ? setExhausted(false) : Effect.void,
          ).pipe(
            Stream.drain,
            Stream.concat(
              Stream.sync(() =>
                apply({
                  kind: "connect",
                  connectionId,
                  owner: input.owner,
                  mode: input.mode,
                  retainCut: attempt === 0 ? initialRetainCut : currentState.cut !== null,
                }),
              ),
            ),
          );

          const framesStep = input.openSessionStream(session).pipe(
            Stream.map((frame) => apply({ kind: "frame", connectionId, frame })),
            Stream.tap((next) =>
              next.connectionId === connectionId &&
              next.sync.kind === "ready" &&
              next.cut !== null &&
              next.cut.ownerAvailability === "complete" &&
              input.onReadyCut !== undefined
                ? input.onReadyCut(next.cut, access)
                : Effect.void,
            ),
            Stream.takeUntil((next) => {
              if (
                next.connectionId === connectionId &&
                next.sync.kind === "unavailable" &&
                next.sync.reason === "incomplete"
              ) {
                retryReason = "incomplete";
                return true;
              }
              return false;
            }),
            Stream.catchCause((cause) => {
              if (isChunkDecodeDefect(cause) || isTransientTasksUnavailable(cause)) {
                retryReason = "incomplete";
                return Stream.succeed(
                  apply({ kind: "unavailable", connectionId, reason: "incomplete" }),
                );
              }
              if (isTransportFailure(cause) || isTransientPeerLoss(cause)) {
                retryReason = "offline";
                return Stream.succeed(
                  apply({ kind: "unavailable", connectionId, reason: "offline" }),
                );
              }
              sawTerminalError = true;
              terminalStreamFailure = true;
              const terminalReason = unavailableReasonFromCause(cause);
              const terminalState = apply({
                kind: "unavailable",
                connectionId,
                reason: terminalReason,
              });
              if (terminalReason !== "offline" && terminalReason !== "incomplete") {
                return Stream.fromEffect(
                  resetAuthority().pipe(Effect.andThen(setExhausted(false))),
                ).pipe(Stream.drain, Stream.concat(Stream.succeed(terminalState)));
              }
              return Stream.succeed(terminalState);
            }),
          );

          const afterAttempt = Stream.suspend(() => {
            if (sawTerminalError) return Stream.empty;
            let emitEnded: Stream.Stream<ThreadTasksState, never, EnvironmentSupervisor> =
              Stream.empty;
            if (retryReason === null && currentState.connectionId === connectionId) {
              if (currentState.sync.kind === "receiving") {
                retryReason = "incomplete";
                emitEnded = Stream.succeed(
                  apply({ kind: "unavailable", connectionId, reason: "incomplete" }),
                );
              } else if (
                currentState.sync.kind === "ready" ||
                currentState.sync.kind === "loading"
              ) {
                retryReason = "offline";
                emitEnded = Stream.succeed(
                  apply({ kind: "unavailable", connectionId, reason: "offline" }),
                );
              }
            }
            if (retryReason === null) {
              return emitEnded;
            }
            if (attempt >= MAX_TASKS_STREAM_RETRIES) {
              return emitEnded.pipe(
                Stream.concat(Stream.fromEffect(setExhausted(true)).pipe(Stream.drain)),
              );
            }
            const delay = subscriptionRetryDelay(input.retryDelay, attempt);
            return emitEnded.pipe(
              Stream.concat(
                Stream.fromEffect(Effect.sleep(delay)).pipe(
                  Stream.drain,
                  Stream.concat(runAttempt(access, attempt + 1, currentState.cut !== null)),
                ),
              ),
            );
          });

          return connectStep.pipe(Stream.concat(framesStep), Stream.concat(afterAttempt));
        });

      const sourceStream: Stream.Stream<readonly [TasksAccessSnapshot, number]> =
        input.retrySignalStream === undefined
          ? input.accessStream.pipe(Stream.map((access) => [access, 0] as const))
          : input.accessStream.pipe(Stream.zipLatest(input.retrySignalStream));
      return sourceStream.pipe(
        Stream.changesWith(
          (prev, next) =>
            sameAccessSnapshot(prev[0], next[0]) &&
            (next[0].kind !== "ready" || terminalStreamFailure || prev[1] === next[1]),
        ),
        Stream.switchMap(
          ([access]): Stream.Stream<ThreadTasksState, never, EnvironmentSupervisor> => {
            terminalStreamFailure = false;
            switch (access.kind) {
              case "loading": {
                const routeChanged =
                  access.routeKey !== null &&
                  lastRouteKey !== null &&
                  access.routeKey !== lastRouteKey;
                if (routeChanged) {
                  lastReadyGrantKey = null;
                  lastRouteKey = access.routeKey;
                }
                const retainCut =
                  !routeChanged && currentState.cut !== null && lastReadyGrantKey !== null;
                const connectionId = `loading:${++connectionSeq}`;
                lastConnectionId = connectionId;
                const emit = Stream.fromEffect(setExhausted(false)).pipe(
                  Stream.drain,
                  Stream.concat(
                    Stream.sync(() =>
                      apply({
                        kind: "connect",
                        connectionId,
                        owner: input.owner,
                        mode: input.mode,
                        retainCut,
                      }),
                    ),
                  ),
                );
                return routeChanged
                  ? Stream.fromEffect(resetAuthority()).pipe(Stream.drain, Stream.concat(emit))
                  : emit;
              }
              case "offline": {
                const routeChanged =
                  access.routeKey !== null &&
                  lastRouteKey !== null &&
                  access.routeKey !== lastRouteKey;
                if (routeChanged) {
                  lastReadyGrantKey = null;
                  lastRouteKey = access.routeKey;
                }
                const emit = Stream.fromEffect(setExhausted(false)).pipe(
                  Stream.drain,
                  Stream.concat(
                    Stream.suspend(() => {
                      if (routeChanged || lastConnectionId === null) {
                        const connectionId = `offline:${++connectionSeq}`;
                        lastConnectionId = connectionId;
                        return Stream.fromIterable([
                          apply({
                            kind: "connect",
                            connectionId,
                            owner: input.owner,
                            mode: input.mode,
                            retainCut: !routeChanged && currentState.cut !== null,
                          }),
                          apply({ kind: "unavailable", connectionId, reason: "offline" }),
                        ]);
                      }
                      return Stream.succeed(
                        apply({
                          kind: "unavailable",
                          connectionId: lastConnectionId,
                          reason: "offline",
                        }),
                      );
                    }),
                  ),
                );
                return routeChanged
                  ? Stream.fromEffect(resetAuthority()).pipe(Stream.drain, Stream.concat(emit))
                  : emit;
              }
              case "unsupported": {
                lastReadyGrantKey = null;
                lastRouteKey = access.routeKey;
                const connectionId = `unsupported:${++connectionSeq}`;
                lastConnectionId = connectionId;
                return Stream.fromEffect(
                  resetAuthority().pipe(Effect.andThen(setExhausted(false))),
                ).pipe(
                  Stream.drain,
                  Stream.concat(
                    Stream.fromIterable([
                      apply({
                        kind: "connect",
                        connectionId,
                        owner: input.owner,
                        mode: input.mode,
                        retainCut: false,
                      }),
                      apply({ kind: "unavailable", connectionId, reason: "unsupported" }),
                    ]),
                  ),
                );
              }
              case "denied": {
                lastReadyGrantKey = null;
                lastRouteKey = access.routeKey;
                const connectionId = `denied:${++connectionSeq}`;
                lastConnectionId = connectionId;
                return Stream.fromEffect(
                  resetAuthority().pipe(Effect.andThen(setExhausted(false))),
                ).pipe(
                  Stream.drain,
                  Stream.concat(
                    Stream.fromIterable([
                      apply({
                        kind: "connect",
                        connectionId,
                        owner: input.owner,
                        mode: input.mode,
                        retainCut: false,
                      }),
                      apply({ kind: "unavailable", connectionId, reason: "permission_denied" }),
                    ]),
                  ),
                );
              }
              case "ready": {
                const sameGrant = lastReadyGrantKey === access.grantKey;
                const grantChanged = lastReadyGrantKey !== null && !sameGrant;
                lastReadyGrantKey = access.grantKey;
                lastRouteKey = access.routeKey;
                const retainCut = sameGrant && currentState.cut !== null;
                const attemptStream = runAttempt(access, 0, retainCut);
                const prelude = grantChanged
                  ? resetAuthority().pipe(
                      Effect.andThen(syncAuthority(access.accessKey, access.grantKey)),
                    )
                  : syncAuthority(access.accessKey, access.grantKey);
                return Stream.fromEffect(prelude).pipe(Stream.drain, Stream.concat(attemptStream));
              }
            }
          },
        ),
      );
    },
  );
  return followStreamInEnvironment(input.subscribeEnvironmentId, states);
}

/** @public Capability-gated Tasks subscription, receipt page, and guarded action bindings shared by clients. */
export function createThreadTasksEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options?: {
    readonly pendingStore?: ThreadTaskPendingStore;
    readonly socketSessionStateAtom?: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<ThreadTasksSocketSessionState, unknown>>;
    readonly retryDelay?: Duration.Input;
  },
) {
  const pendingStore = options?.pendingStore ?? sharedThreadTaskPendingStore;
  const retryDelay = options?.retryDelay ?? TASKS_STREAM_RETRY_DELAY;
  const defaultSessions =
    options?.socketSessionStateAtom === undefined ? createEnvironmentSessionAtoms(runtime) : null;
  const socketSessionStateAtom =
    options?.socketSessionStateAtom ??
    ((environmentId: EnvironmentId) => defaultSessions!.socketSessionStateAtom(environmentId));
  const hasExplicitSessionState = options?.socketSessionStateAtom !== undefined;
  // Pin the admitting socket through I/O so the command never resolves another socket afterwards.
  const applyAction = createEnvironmentRpcCommand<
    R,
    E,
    typeof ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction,
    ApplyThreadTaskActionInputV1 & { readonly session?: RpcSession }
  >(runtime, {
    label: "threadTasks.applyAction",
    tag: ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction,
    execute: Effect.fn("threadTasks.applyActionInSession")(function* (input) {
      const supervisor = yield* EnvironmentSupervisor;
      const current = yield* SubscriptionRef.get(supervisor.session);
      const pinned = input.session;
      if (pinned === undefined || Option.isNone(current) || current.value !== pinned) {
        return yield* new EnvironmentRpcUnavailableError({
          environmentId: supervisor.target.environmentId,
          message: "The environment session changed before the action could be sent.",
        });
      }
      return yield* requestInSession(pinned, ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction, {
        threadId: input.threadId,
        requestId: input.requestId,
        selection: input.selection,
      });
    }),
  });

  const connections = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        followStreamInEnvironment(
          environmentId,
          Stream.unwrap(
            EnvironmentSupervisor.pipe(
              Effect.map((supervisor) => {
                const sessionChanges = SubscriptionRef.changes(supervisor.session);
                if (supervisor.prepared === undefined) {
                  return sessionChanges.pipe(
                    Stream.map(
                      (
                        session,
                      ): readonly [
                        Option.Option<RpcSession>,
                        Option.Option<PreparedConnection>,
                        boolean,
                      ] => [session, Option.none<PreparedConnection>(), false],
                    ),
                  );
                }
                return sessionChanges.pipe(
                  Stream.zipLatest(SubscriptionRef.changes(supervisor.prepared)),
                  Stream.map(
                    ([session, prepared]): readonly [
                      Option.Option<RpcSession>,
                      Option.Option<PreparedConnection>,
                      boolean,
                    ] => [session, prepared, true],
                  ),
                );
              }),
            ),
          ),
        ),
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:connection:${environmentId}`)),
  );

  const configBySocket = new WeakMap<RpcSession, ServerConfig>();

  const accessEffectAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((capability: TasksCapability) =>
      runtime
        .atom((get): Effect.Effect<TasksAccessSnapshot> => {
          const live = get(connections(environmentId));
          if (live._tag === "Initial") return Effect.succeed(LOADING_ACCESS);
          if (live._tag === "Failure") return Effect.succeed(OFFLINE_ACCESS);
          const [socketOpt, routeOpt, hasPreparedRef] = live.value;
          if (hasPreparedRef && Option.isNone(routeOpt)) return Effect.succeed(OFFLINE_ACCESS);
          const route = Option.getOrNull(routeOpt);
          const routeKey = route !== null ? preparedRouteKey(route) : "session";
          if (Option.isNone(socketOpt)) {
            return Effect.succeed({ kind: "offline", routeKey: route !== null ? routeKey : null });
          }
          const currentSocket = socketOpt.value;

          const fromConfig = (config: ServerConfig, grantKey: string): TasksAccessSnapshot => {
            if (config.environment.capabilities[capability] !== true) {
              return { kind: "unsupported", routeKey };
            }
            return {
              kind: "ready",
              routeKey,
              grantKey,
              accessKey: sessionAccessKey(grantKey, currentSocket),
              socket: currentSocket,
              actionsSupported: config.environment.capabilities.threadTaskActionsV1 === true,
            };
          };

          const resolveCapabilities = (grantKey: string): Effect.Effect<TasksAccessSnapshot> => {
            const cached = configBySocket.get(currentSocket);
            if (cached !== undefined) {
              return Effect.succeed(fromConfig(cached, grantKey));
            }
            return currentSocket.initialConfig.pipe(
              Effect.map((config) => {
                configBySocket.set(currentSocket, config);
                return fromConfig(config, grantKey);
              }),
              Effect.catchCause((cause) => {
                const reason = unavailableReasonFromCause(cause);
                if (reason === "permission_denied") {
                  return Effect.succeed<TasksAccessSnapshot>({ kind: "denied", routeKey });
                }
                if (reason === "unsupported") {
                  return Effect.succeed<TasksAccessSnapshot>({ kind: "unsupported", routeKey });
                }
                return Effect.succeed<TasksAccessSnapshot>({ kind: "offline", routeKey });
              }),
            );
          };

          if (route !== null && route.target._tag === "TeamHostConnectionTarget") {
            const lease = route.httpAuthorization;
            if (lease?._tag !== "TeamHost") {
              return Effect.succeed({ kind: "denied", routeKey });
            }
            const profile = teamHostProfileForPermissions(lease.permissions);
            if (profile === undefined || !lease.permissions.includes(AuthOrchestrationReadScope)) {
              return Effect.succeed({ kind: "denied", routeKey });
            }
            const grantKey = `${routeKey}:${profile}:${[...lease.permissions].sort().join(",")}`;
            return lease.valid.pipe(
              Effect.andThen(resolveCapabilities(grantKey)),
              Effect.catch((error) =>
                Effect.succeed<TasksAccessSnapshot>(
                  isConnectionBlockedError(error) &&
                    (error.reason === "permission" || error.reason === "authentication")
                    ? { kind: "denied", routeKey }
                    : { kind: "offline", routeKey },
                ),
              ),
            );
          }

          if (!hasPreparedRef && !hasExplicitSessionState) {
            return resolveCapabilities(routeKey);
          }

          const sessionResult = get(socketSessionStateAtom(environmentId));
          if (sessionResult._tag === "Initial") {
            return Effect.succeed({ kind: "loading", routeKey });
          }
          if (
            sessionResult._tag === "Failure" &&
            isSessionHttpClientUnavailable(Cause.squash(sessionResult.cause))
          ) {
            return resolveCapabilities(routeKey);
          }
          const checked = AsyncResult.getOrElse(sessionResult, () => null);
          if (checked === null) {
            return Effect.succeed(
              sessionResult._tag === "Failure"
                ? { kind: "offline", routeKey }
                : { kind: "loading", routeKey },
            );
          }
          if (checked.socket !== currentSocket) {
            return Effect.succeed(
              sessionResult._tag === "Success" || sessionResult.waiting
                ? { kind: "loading", routeKey }
                : { kind: "offline", routeKey },
            );
          }
          if ("rejection" in checked) {
            return Effect.succeed({ kind: "denied", routeKey });
          }
          const { session } = checked;
          if (!session.authenticated || !sessionGrantsScope(session, AuthOrchestrationReadScope)) {
            return Effect.succeed({ kind: "denied", routeKey });
          }
          return resolveCapabilities(sessionGrantIdentityKey(routeKey, session));
        })
        .pipe(
          Atom.setIdleTTL(0),
          Atom.withLabel(`thread-tasks:access-effect:${environmentId}:${capability}`),
        ),
    ),
  );

  const accessAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((capability: TasksCapability) =>
      Atom.make((get): TasksAccessSnapshot => {
        const result = get(accessEffectAtom(environmentId)(capability));
        if (result._tag === "Initial") return LOADING_ACCESS;
        if (result._tag === "Failure") return OFFLINE_ACCESS;
        if (result.waiting) {
          return result.value.kind === "ready" ? { kind: "loading", routeKey: null } : result.value;
        }
        return result.value;
      }).pipe(
        Atom.setIdleTTL(0),
        Atom.withLabel(`thread-tasks:access:${environmentId}:${capability}`),
      ),
    ),
  );

  const readAccessAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ThreadTasksReadAccess => {
      const snapshot = get(accessAtom(environmentId)("threadTasksV1"));
      if (snapshot.kind === "ready") {
        return {
          readable: true,
          accessKey: snapshot.accessKey,
          actionsSupported: snapshot.actionsSupported,
        };
      }
      return {
        readable: false,
        accessKey: null,
        actionsSupported: false,
      };
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:read-access:${environmentId}`)),
  );

  const reconcileReadyCut = (
    registry: AtomRegistry.AtomRegistry,
    ownerEnvId: EnvironmentId,
    ownerThreadId: ThreadId,
    cut: Cut,
    access: Extract<TasksAccessSnapshot, { readonly kind: "ready" }>,
  ) =>
    Effect.sync(() => {
      try {
        pendingStore.syncAuthority(registry, ownerEnvId, access.accessKey, access.grantKey);
        pendingStore.reconcileCut(registry, ownerEnvId, ownerThreadId, cut);
      } catch {
        // Registry disposal already cleared atoms.
      }
    });
  const streamExhaustedAtom = Atom.family((key: string) =>
    Atom.make(false).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:exhausted:${key}`)),
  );
  const streamRetryTickAtom = Atom.family((key: string) =>
    Atom.make(0).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:retry-tick:${key}`)),
  );
  const setStreamExhausted = (
    registry: AtomRegistry.AtomRegistry,
    streamKey: string,
    exhausted: boolean,
  ) =>
    Effect.sync(() => {
      try {
        registry.set(streamExhaustedAtom(streamKey), exhausted);
      } catch {
        // Registry disposal already cleared atoms.
      }
    });
  const triggerStreamRetry = (registry: AtomRegistry.AtomRegistry, streamKey: string) => {
    if (!registry.get(streamExhaustedAtom(streamKey))) return;
    const tickAtom = streamRetryTickAtom(streamKey);
    registry.set(tickAtom, registry.get(tickAtom) + 1);
  };
  const directOpenAtom = Atom.family((key: string) =>
    Atom.make(false).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:direct-open:${key}`)),
  );
  const directRegistrationAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const registry = get.registry;
      const openAtom = directOpenAtom(key);
      // Mount openAtom first so reverse finalizer order flips it false before releasing its mount.
      get.mount(openAtom);
      registry.set(openAtom, true);
      get.addFinalizer(() => {
        try {
          registry.set(openAtom, false);
        } catch {
          // Registry disposal tears down every node at once; no reader remains to notify.
        }
      });
      return true;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:direct-registration:${key}`)),
  );
  const directStreamAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    const ownerEnvId = EnvironmentId.make(environmentId);
    const ownerThreadId = ThreadId.make(threadId);
    const rpcInput = { threadId: ownerThreadId };
    const streamKey = `direct:${key}`;
    return runtime
      .atom(
        (get) => {
          get.mount(streamExhaustedAtom(streamKey));
          return reduceTasksStream({
            mode: "direct",
            owner: {
              environmentId: ownerEnvId,
              threadId: ownerThreadId,
            },
            subscribeEnvironmentId: ownerEnvId,
            accessStream: get.stream(accessAtom(ownerEnvId)("threadTasksV1")),
            retrySignalStream: get.stream(streamRetryTickAtom(streamKey)),
            retryDelay,
            openSessionStream: (session) =>
              subscribeInSession(
                session,
                ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks,
                rpcInput,
              ),
            onAuthoritySync: (accessKey, grantKey) =>
              Effect.sync(() => {
                try {
                  pendingStore.syncAuthority(get.registry, ownerEnvId, accessKey, grantKey);
                } catch {
                  // Registry disposal already cleared atoms.
                }
              }),
            onAuthorityReset: () =>
              Effect.sync(() => {
                try {
                  pendingStore.clearEnvironment(get.registry, ownerEnvId);
                } catch {
                  // Registry disposal already cleared atoms.
                }
              }),
            onExhaustedChange: (exhausted) =>
              setStreamExhausted(get.registry, streamKey, exhausted),
            onReadyCut: (cut, access) =>
              reconcileReadyCut(get.registry, ownerEnvId, ownerThreadId, cut, access),
          });
        },
        { initialValue: initialThreadTasksState },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:direct-stream:${key}`));
  });
  const directAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      get(directRegistrationAtom(key));
      return AsyncResult.getOrElse(get(directStreamAtom(key)), () => initialThreadTasksState);
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:direct:${key}`)),
  );
  const narrowTargetedStreamAtom = Atom.family((key: string) => {
    const [environmentId, threadId, targets] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId,
      ReadonlyArray<ThreadTaskLocator>,
    ];
    const ownerEnvId = EnvironmentId.make(environmentId);
    const ownerThreadId = ThreadId.make(threadId);
    const rpcInput = { threadId: ownerThreadId, targets };
    return runtime
      .atom(
        (get) =>
          reduceTasksStream({
            mode: "targeted",
            owner: {
              environmentId: ownerEnvId,
              threadId: ownerThreadId,
            },
            subscribeEnvironmentId: ownerEnvId,
            accessStream: get.stream(accessAtom(ownerEnvId)("threadTasksV1")),
            retryDelay,
            openSessionStream: (session) =>
              subscribeInSession(
                session,
                ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks,
                rpcInput,
              ),
            onAuthoritySync: (accessKey, grantKey) =>
              Effect.sync(() => {
                try {
                  pendingStore.syncAuthority(get.registry, ownerEnvId, accessKey, grantKey);
                } catch {
                  // Registry disposal already cleared atoms.
                }
              }),
            onAuthorityReset: () =>
              Effect.sync(() => {
                try {
                  pendingStore.clearEnvironment(get.registry, ownerEnvId);
                } catch {
                  // Registry disposal already cleared atoms.
                }
              }),
            onReadyCut: (cut, access) =>
              reconcileReadyCut(get.registry, ownerEnvId, ownerThreadId, cut, access),
          }),
        { initialValue: initialThreadTasksState },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:targeted-stream:${key}`));
  });
  const targetedAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId,
      ReadonlyArray<ThreadTaskLocator>,
    ];
    const directKey = JSON.stringify([environmentId, threadId]);
    return Atom.make((get) => {
      if (get(directOpenAtom(directKey))) {
        return AsyncResult.getOrElse(
          get(directStreamAtom(directKey)),
          () => initialThreadTasksState,
        );
      }
      return AsyncResult.getOrElse(
        get(narrowTargetedStreamAtom(key)),
        () => initialThreadTasksState,
      );
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:targeted:${key}`));
  });
  const linkedAtom = Atom.family((key: string) => {
    const [viaEnvironmentId, environmentId, threadId] = JSON.parse(key) as [
      EnvironmentId,
      EnvironmentId,
      ThreadId,
    ];
    const viaEnvId = EnvironmentId.make(viaEnvironmentId);
    const rpcInput = {
      environmentId: EnvironmentId.make(environmentId),
      threadId: ThreadId.make(threadId),
    };
    const streamKey = `linked:${key}`;
    return runtime
      .atom(
        (get) => {
          get.mount(streamExhaustedAtom(streamKey));
          return reduceTasksStream({
            mode: "linked",
            owner: {
              environmentId: EnvironmentId.make(environmentId),
              threadId: ThreadId.make(threadId),
            },
            subscribeEnvironmentId: viaEnvId,
            accessStream: get.stream(accessAtom(viaEnvId)("peerThreadTasksRelayV1")),
            retrySignalStream: get.stream(streamRetryTickAtom(streamKey)),
            retryDelay,
            openSessionStream: (session) =>
              subscribeInSession(session, WS_METHODS.peerLinksSubscribeThreadTasks, rpcInput),
            onExhaustedChange: (exhausted) =>
              setStreamExhausted(get.registry, streamKey, exhausted),
          });
        },
        { initialValue: initialThreadTasksState },
      )
      .pipe(
        Atom.map((result) => AsyncResult.getOrElse(result, () => initialThreadTasksState)),
        Atom.setIdleTTL(0),
        Atom.withLabel(`thread-tasks:linked:${key}`),
      );
  });

  const readDeniedError = (message: string) =>
    new EnvironmentAuthorizationError({
      ...authScopeRequiredResponse(AuthOrchestrationReadScope),
      message,
    });

  const receiptPageFamily = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:thread-task-stop",
    staleTimeMs: 0,
    idleTtlMs: 0,
    execute: Effect.fn("threadTasks.receiptPage")(function* (queryInput: {
      readonly request: GetThreadTaskStopInputV1;
      readonly authorityKey: string;
      readonly revision: number | null;
    }) {
      const supervisor = yield* EnvironmentSupervisor;
      const registry = yield* AtomRegistry.AtomRegistry;
      const envId = supervisor.target.environmentId;
      const accessAtomForEnv = accessAtom(envId)("threadTasksV1");
      return yield* Effect.scoped(
        Effect.gen(function* () {
          yield* AtomRegistry.mount(registry, accessAtomForEnv);
          const before = registry.get(accessAtomForEnv);
          if (
            before.kind !== "ready" ||
            (queryInput.authorityKey !== "" && before.accessKey !== queryInput.authorityKey)
          ) {
            return yield* readDeniedError("This connection cannot read Tasks here.");
          }
          const pinnedSocket = before.socket;
          const pinnedAccessKey = before.accessKey;
          const ensurePinnedSession = Effect.gen(function* () {
            const currentSession = yield* SubscriptionRef.get(supervisor.session);
            if (Option.isNone(currentSession) || currentSession.value !== pinnedSocket) {
              return yield* new EnvironmentRpcUnavailableError({
                environmentId: envId,
                message: "The environment session changed before the receipt loaded.",
              });
            }
            if (!(yield* checkSessionReadAccess(supervisor))) {
              return yield* readDeniedError("This connection cannot read Tasks here.");
            }
          });
          yield* ensurePinnedSession;
          let authorityBroken = false;
          const accessLost = yield* Deferred.make<void>();
          const matchesPinned = (snapshot: TasksAccessSnapshot) =>
            snapshot.kind === "ready" &&
            snapshot.accessKey === pinnedAccessKey &&
            snapshot.socket === pinnedSocket;
          const unsubscribe = registry.subscribe(accessAtomForEnv, (snapshot) => {
            if (!matchesPinned(snapshot)) {
              authorityBroken = true;
              Deferred.doneUnsafe(accessLost, Effect.void);
            }
          });
          yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
          const page = yield* Effect.raceFirst(
            requestInSession(
              pinnedSocket,
              ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop,
              queryInput.request,
            ),
            Deferred.await(accessLost).pipe(
              Effect.andThen(
                Effect.fail(readDeniedError("This connection can no longer read Tasks here.")),
              ),
            ),
          );
          if (authorityBroken || !matchesPinned(registry.get(accessAtomForEnv))) {
            return yield* readDeniedError("This connection can no longer read Tasks here.");
          }
          yield* ensurePinnedSession;
          return page;
        }),
      );
    }),
  });
  const receiptPage = (
    target: {
      readonly environmentId: EnvironmentId;
      readonly input: GetThreadTaskStopInputV1;
      readonly authorityKey?: string;
      readonly revision?: number;
    },
    mountScope?: string,
  ) =>
    receiptPageFamily(
      {
        environmentId: target.environmentId,
        input: {
          request: target.input,
          authorityKey: target.authorityKey ?? "",
          revision: target.revision ?? null,
        },
      },
      mountScope,
    );

  const fetchReceiptPage = async (
    registry: AtomRegistry.AtomRegistry,
    target: {
      readonly environmentId: EnvironmentId;
      readonly input: GetThreadTaskStopInputV1;
      readonly expectedAccessKey?: string | null;
      readonly revision?: number;
    },
  ): Promise<AtomCommandResult<ThreadTaskStopPageV1, unknown>> => {
    const access = accessAtom(target.environmentId)("threadTasksV1");
    const unmount = registry.mount(access);
    const before = registry.get(access);
    unmount();
    if (
      target.expectedAccessKey === null ||
      before.kind !== "ready" ||
      (target.expectedAccessKey !== undefined && before.accessKey !== target.expectedAccessKey)
    ) {
      return AsyncResult.failure<ThreadTaskStopPageV1, EnvironmentAuthorizationError>(
        Cause.fail(readDeniedError("This connection cannot read Tasks here.")),
      );
    }
    return executeAtomQuery(
      registry,
      receiptPage({
        environmentId: target.environmentId,
        input: target.input,
        authorityKey: before.accessKey,
        ...(target.revision === undefined ? {} : { revision: target.revision }),
      }),
      { reportFailure: false },
    );
  };

  return {
    directTasksAtom: (target: Owner) =>
      directAtom(JSON.stringify([target.environmentId, target.threadId])),
    directStreamExhaustedAtom: (target: Owner) =>
      streamExhaustedAtom(`direct:${JSON.stringify([target.environmentId, target.threadId])}`),
    retryDirectTasks: (registry: AtomRegistry.AtomRegistry, target: Owner) =>
      triggerStreamRetry(
        registry,
        `direct:${JSON.stringify([target.environmentId, target.threadId])}`,
      ),
    targetedTasksAtom: (target: Owner & { readonly targets: ReadonlyArray<ThreadTaskLocator> }) =>
      targetedAtom(
        JSON.stringify([
          target.environmentId,
          target.threadId,
          canonicalThreadTaskTargets(target.targets),
        ]),
      ),
    linkedTasksAtom: (target: Owner & { readonly viaEnvironmentId: EnvironmentId }) =>
      linkedAtom(JSON.stringify([target.viaEnvironmentId, target.environmentId, target.threadId])),
    linkedStreamExhaustedAtom: (target: Owner & { readonly viaEnvironmentId: EnvironmentId }) =>
      streamExhaustedAtom(
        `linked:${JSON.stringify([target.viaEnvironmentId, target.environmentId, target.threadId])}`,
      ),
    retryLinkedTasks: (
      registry: AtomRegistry.AtomRegistry,
      target: Owner & { readonly viaEnvironmentId: EnvironmentId },
    ) =>
      triggerStreamRetry(
        registry,
        `linked:${JSON.stringify([target.viaEnvironmentId, target.environmentId, target.threadId])}`,
      ),
    accessSnapshotAtom: (environmentId: EnvironmentId) =>
      accessAtom(environmentId)("threadTasksV1"),
    readAccessAtom,
    receiptPage,
    fetchReceiptPage,
    applyAction,
  };
}
