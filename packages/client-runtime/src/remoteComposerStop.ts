import {
  REMOTE_COMPOSER_STOP_MAX_TARGETS,
  isOrchestrationV2WorkActive,
  type RemoteComposerStopFeedbackV1,
  type RunId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  derivePendingBackgroundWork,
  isPersistentDynamicToolInput,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ThreadStructure, ThreadStructureTurnItem } from "./state/models.ts";
import {
  deriveThreadStructureRuntime,
  threadRuntimeHasInterruptibleRun,
} from "./state/threadExecution.ts";

export interface ComposerStopWork {
  readonly remoteOnly: boolean;
  readonly hasWork: boolean;
  readonly runId: RunId | null;
}

function stopItemInputs(item: ThreadStructureTurnItem) {
  const identity = [item.type, item.id];
  if (item.type === "link_request") return [...identity, item.linkStatus];
  if (item.type === "error") {
    return [
      ...identity,
      item.status,
      item.runId,
      item.nodeId,
      item.ordinal,
      item.updatedAt,
      item.failure.class,
      item.failure.message,
    ];
  }
  const background = [...identity, item.runId, item.status, item.nativeItemRef?.nativeId];
  switch (item.type) {
    case "command_execution":
      return [...background, item.monitor === true];
    case "dynamic_tool":
      return [...background, isPersistentDynamicToolInput(item.input)];
    case "subagent":
      return [
        ...background,
        item.subagentId,
        item.origin,
        item.childThreadId,
        item.remoteChild !== undefined,
      ];
    default:
      return null;
  }
}

// Keep the inputs to Stop's work and run selection. The runtime and background
// summaries also read display fields that never influence this action.
export function composerStopWorkInputs(projection: ThreadStructure) {
  const { thread, runs, subagents, turnItems, providerThreads, providerSessions } = projection;
  return [
    thread.activeProviderThreadId,
    thread.providerInstanceId,
    thread.limitRecovery?.autoResume === true,
    providerSessions.findLast((session) => session.providerInstanceId === thread.providerInstanceId)
      ?.lastError ?? null,
    runs.map((run) => [
      run.id,
      run.ordinal,
      run.status,
      run.queueHeld === true,
      run.managedHostRecovery?.state,
      run.startedAt !== null,
      run.completedAt,
      run.rootNodeId,
    ]),
    subagents.map(({ id, origin, status, result, childThreadId, remoteChild }) => [
      id,
      origin,
      status,
      result === null,
      childThreadId,
      remoteChild && [remoteChild.environmentId, remoteChild.threadId, remoteChild.runId],
    ]),
    turnItems.map(stopItemInputs).filter((inputs) => inputs !== null),
    providerThreads.map(({ id, pendingBackgroundTasks }) => [
      id,
      pendingBackgroundTasks?.map((task) => [
        task.taskId,
        task.kind,
        task.awaited,
        task.kind === "subagent" ? task.childThreadId : null,
      ]),
    ]),
    thread.pullRequests?.flatMap(({ host, repository, number, source, watch, snapshot }) =>
      watch === undefined || source === "stack-dismissed"
        ? []
        : [[host, repository, number, watch.checksPending, watch.until, snapshot?.state]],
    ),
  ] as const;
}

export function deriveComposerStopWork(projection: ThreadStructure): ComposerStopWork {
  const { thread, subagents, runs, turnItems, providerThreads } = projection;
  const remoteIds = new Set(
    subagents
      .filter((task) => task.origin === "app_owned" && task.remoteChild !== undefined)
      .map((task) => task.id),
  );
  const remote = subagents.some((task) => remoteIds.has(task.id) && task.result === null);
  const queued = runs.filter((run) => run.status === "queued");
  const local =
    subagents.some((task) =>
      task.origin === "app_owned"
        ? !remoteIds.has(task.id) && task.childThreadId !== null && task.result === null
        : isOrchestrationV2WorkActive(task.status),
    ) ||
    runs.some(
      ({ status }) => status === "preparing" || status === "starting" || status === "running",
    ) ||
    thread.limitRecovery?.autoResume === true ||
    turnItems.some((item) => item.type === "link_request" && item.linkStatus === "pending") ||
    derivePendingBackgroundWork({
      latestRun: runs.findLast((run) => run.status !== "queued"),
      runs,
      activeProviderThreadId: thread.activeProviderThreadId,
      providerThreads,
      pullRequests: thread.pullRequests,
      turnItems: turnItems.filter(
        (item) =>
          !(
            item.type === "subagent" &&
            item.origin === "app_owned" &&
            (item.remoteChild !== undefined || remoteIds.has(item.subagentId))
          ),
      ),
    }).length > 0;
  const runtime = deriveThreadStructureRuntime(projection);
  const runId = threadRuntimeHasInterruptibleRun(runtime) ? (runtime?.activeRunId ?? null) : null;
  return {
    remoteOnly: remote && !local && queued.length === 0,
    hasWork:
      remote ||
      local ||
      queued.some((run) => run.queueHeld !== true) ||
      runId !== null ||
      runtime?.status === "waiting",
    runId,
  };
}

type WireEntry = Extract<RemoteComposerStopFeedbackV1, { audience: "ordinary" }>["entries"][number];
/** @public */
export interface ComposerStopEntry {
  readonly state: WireEntry["presentationState"];
  readonly reason: NonNullable<WireEntry["reason"]> | null;
  readonly destinationLabel: string | null;
  readonly reverseAction:
    | { readonly kind: "none" }
    | { readonly kind: "open_child"; readonly child: ScopedThreadRef };
}

/** @public */
export interface ComposerStopPresentation {
  readonly headline: RemoteComposerStopFeedbackV1["presentationState"];
  readonly entries: ReadonlyArray<ComposerStopEntry>;
}

export function presentRemoteComposerStop(
  frame: RemoteComposerStopFeedbackV1,
): ComposerStopPresentation {
  const rows =
    frame.audience === "ordinary" ? frame.entries.slice(0, REMOTE_COMPOSER_STOP_MAX_TARGETS) : [];
  return {
    headline:
      frame.settled &&
      (frame.presentationState === "pending" ||
        rows.some((row) => row.presentationState !== "confirmed"))
        ? "unverified"
        : frame.presentationState,
    entries: rows.map((row) => ({
      state: row.presentationState,
      reason: row.reason ?? null,
      destinationLabel: row.destinationLabel ?? null,
      reverseAction:
        row.child === undefined ? { kind: "none" } : { kind: "open_child", child: row.child },
    })),
  };
}

type StopCommand = ReturnType<typeof selectComposerStopCommand>;
type StopUnavailable = "connect_directly" | "permission_denied" | "disconnected" | "no_work";
/** @public */
export type ComposerStopAction =
  | { readonly kind: "none"; readonly enabled: false; readonly reason: StopUnavailable }
  | (StopCommand & { readonly enabled: true; readonly label: "stop_agent" | "stop_thread" });

/** @public */
export interface ComposerStopSnapshot {
  readonly action: ComposerStopAction;
  readonly handlesPress: boolean;
  readonly phase: "pending" | "settled" | "cleared";
  readonly feedback: ComposerStopPresentation | null;
  readonly notice: "local_work" | "unsupported" | "disconnected" | null;
  readonly canDismiss: boolean;
}

export interface StopFacts<C> {
  readonly work: ComposerStopWork | null;
  readonly connection: C | null;
  readonly canOperate: boolean;
  readonly guarded: boolean;
  readonly threadStop: boolean;
}

/** @public */
export type RouteOptions = {
  readonly client: "web" | "mobile";
  readonly access: "direct" | "linked" | "guest";
};

export function composerStopRouteKey(thread: ScopedThreadRef, options: RouteOptions): string {
  return JSON.stringify([thread.environmentId, thread.threadId, options.client, options.access]);
}

function selectComposerStopCommand(input: {
  readonly runId: RunId | null;
  readonly remoteComposerStopReadV1: boolean;
  readonly remoteOnly: boolean;
}) {
  if (input.runId !== null) return { kind: "interrupt_run" as const, runId: input.runId };
  if (input.remoteComposerStopReadV1 && input.remoteOnly)
    return { kind: "guarded_remote" as const };
  return { kind: "ordinary" as const };
}

export function presentComposerStopAction<C>(
  facts: StopFacts<C>,
  options: RouteOptions,
  localWork: ComposerStopWork | null,
  unsupported: boolean,
): ComposerStopAction {
  const disabled = (reason: StopUnavailable): ComposerStopAction => ({
    kind: "none",
    enabled: false,
    reason,
  });
  if (options.access === "linked") return disabled("connect_directly");
  if (options.access === "guest") return disabled("permission_denied");
  if (facts.connection === null) return disabled("disconnected");
  if (!facts.canOperate) return disabled("permission_denied");
  if (!facts.work?.hasWork) return disabled("no_work");
  const command = selectComposerStopCommand({
    runId: options.client === "mobile" ? facts.work.runId : null,
    remoteComposerStopReadV1: facts.guarded && !unsupported,
    remoteOnly: facts.work.remoteOnly && localWork !== facts.work,
  });
  return {
    ...command,
    enabled: true,
    label:
      command.kind === "guarded_remote" || (command.kind === "ordinary" && facts.threadStop)
        ? "stop_thread"
        : "stop_agent",
  };
}

export function composerStopHandlesPress(input: {
  readonly action: ComposerStopAction;
  readonly guarded: boolean;
  readonly notice: ComposerStopSnapshot["notice"];
  readonly dismissedLocalWork: boolean;
}): boolean {
  if (!input.guarded) return false;
  if (input.action.kind === "guarded_remote") return !input.dismissedLocalWork;
  return (
    input.action.kind === "ordinary" &&
    (input.notice === "local_work" || input.notice === "unsupported")
  );
}
