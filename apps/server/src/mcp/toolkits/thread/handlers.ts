import {
  type CommandId,
  type ContextPolicyAttachment,
  type ContextPolicyBinding,
  type ContextPolicyCapability,
  type ContextPolicyMeasurement,
  isProviderNativeSubagentThread,
  latestProviderTurnForAttempt,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  OrchestratorMcpFailure,
  resolveContextPoint,
  resolveContextPolicy,
  type RunId,
  type RuntimeRequestId,
  type ServerSettings as ServerSettingsValue,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";
import { withoutIncompleteProjectContextDefaults } from "@t3tools/shared/projectSettings";
import { canDismissUserInput, userInputQuestionText } from "@t3tools/shared/userInputForm";

import { matchesContextPolicyAttachment } from "../../../orchestration-v2/ContextPolicyAttachment.ts";
import { resolveEffectiveContextPolicy } from "../../../orchestration-v2/EffectiveContextPolicy.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { assertSameLink } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { ThreadToolkit } from "./tools.ts";

function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  const characters = Array.from(message.text);
  return {
    queuedRunId: run.id,
    text: characters.slice(0, limit).join(""),
    truncated: characters.length > limit,
  };
}
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"]);
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

type ThreadConfigureContextPolicyState = NonNullable<
  Extract<
    typeof ThreadToolkit.tools.t3_thread_configure.successSchema.Type,
    { readonly contextPolicyState?: unknown }
  >["contextPolicyState"]
>;

const hasQualifiedT3BoundaryEvidence = (input: {
  readonly thread: OrchestrationV2AppThread;
  readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
  readonly measurement: ContextPolicyMeasurement | undefined;
  readonly effective: ReturnType<typeof resolveEffectiveContextPolicy>;
  readonly latestRun: OrchestrationV2Run | undefined;
  readonly boundaryAttempt: OrchestrationV2RunAttempt | undefined;
  readonly boundaryProviderTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
}): boolean => {
  const {
    thread,
    activeProviderThread,
    measurement,
    effective,
    latestRun,
    boundaryAttempt,
    boundaryProviderTurns,
  } = input;
  if (activeProviderThread === undefined || measurement === undefined) return false;
  if (
    measurement.nativeHeadId !== undefined &&
    activeProviderThread.nativeConversationHeadRef?.nativeId !== measurement.nativeHeadId
  ) {
    return false;
  }
  if (
    latestRun === undefined ||
    latestRun.id !== measurement.boundary.runId ||
    latestRun.status !== "completed" ||
    latestRun.automaticCompaction !== undefined ||
    latestRun.providerThreadId !== activeProviderThread.id ||
    !modelSelectionsEqual(latestRun.modelSelection, thread.modelSelection)
  ) {
    return false;
  }
  const admitted = latestRun.contextPolicy;
  if (
    admitted === undefined ||
    !Equal.equals(admitted.key, effective.key) ||
    admitted.threadRevision !== effective.threadRevision ||
    !modelSelectionsEqual(admitted.basis.modelSelection, thread.modelSelection)
  ) {
    return false;
  }
  if (
    latestRun.activeAttemptId === null ||
    latestRun.activeAttemptId !== measurement.boundary.attemptId ||
    boundaryAttempt === undefined ||
    boundaryAttempt.id !== measurement.boundary.attemptId ||
    boundaryAttempt.runId !== latestRun.id ||
    boundaryAttempt.status !== "completed" ||
    boundaryAttempt.providerThreadId !== activeProviderThread.id
  ) {
    return false;
  }
  const latestTurn = latestProviderTurnForAttempt(boundaryProviderTurns, boundaryAttempt.id);
  return (
    latestTurn !== undefined &&
    latestTurn.id === measurement.boundary.providerTurnId &&
    latestTurn.status === "completed" &&
    latestTurn.providerThreadId === activeProviderThread.id
  );
};

const buildThreadContextPolicyState = (input: {
  readonly thread: OrchestrationV2AppThread;
  readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
  readonly providerSessions: ReadonlyArray<OrchestrationV2ProviderSession>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly latestRun: OrchestrationV2Run | undefined;
  readonly boundaryAttempt: OrchestrationV2RunAttempt | undefined;
  readonly boundaryProviderTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly settings: Pick<ServerSettingsValue, "projectSettingsOverrides">;
  readonly capability: ContextPolicyCapability | undefined;
  readonly editable: boolean;
}): ThreadConfigureContextPolicyState => {
  const {
    thread,
    activeProviderThread,
    providerSessions,
    providerTurns,
    latestRun,
    boundaryAttempt,
    boundaryProviderTurns,
    settings,
    capability,
    editable,
  } = input;
  const effective = resolveEffectiveContextPolicy(thread, settings);
  const rawProjectOverrides = settings.projectSettingsOverrides[thread.projectId];
  const projectOverrides =
    rawProjectOverrides === undefined
      ? undefined
      : withoutIncompleteProjectContextDefaults(rawProjectOverrides);
  const projectPolicy = projectOverrides?.contextPolicy ?? null;
  const projectRevision = projectOverrides?.contextPolicyRevision;
  const threadRevision = thread.contextPolicyRevision ?? null;

  const isLiveEvidence = (attachment: ContextPolicyAttachment) => {
    if (activeProviderThread === undefined) return false;
    if (!matchesContextPolicyAttachment(attachment, activeProviderThread)) return false;
    const session = providerSessions.find((entry) => entry.id === attachment.providerSessionId);
    return session === undefined || (session.status !== "stopped" && session.status !== "error");
  };

  const sameInstance =
    activeProviderThread !== undefined &&
    activeProviderThread.providerInstanceId === thread.modelSelection.instanceId;
  const rawNegotiation = sameInstance ? activeProviderThread.contextPolicyNegotiation : undefined;
  const liveNegotiation =
    rawNegotiation !== undefined &&
    isLiveEvidence(rawNegotiation.attachment) &&
    modelSelectionsEqual(rawNegotiation.basis.modelSelection, thread.modelSelection)
      ? rawNegotiation
      : undefined;
  const rawBinding = activeProviderThread?.contextPolicyBinding;
  const liveBinding =
    rawBinding !== undefined && isLiveEvidence(rawBinding.attachment) ? rawBinding : undefined;
  const rawMeasurement = sameInstance
    ? activeProviderThread.contextUsage?.policyMeasurement
    : undefined;
  const liveMeasurement =
    rawMeasurement !== undefined &&
    isLiveEvidence(rawMeasurement.attachment) &&
    modelSelectionsEqual(rawMeasurement.basis.modelSelection, thread.modelSelection)
      ? rawMeasurement
      : undefined;

  const sessionQualified = liveNegotiation?.canCompact ?? false;
  let windowTokens = liveNegotiation?.basis.windowTokens;
  if (
    windowTokens === undefined &&
    sameInstance &&
    liveBinding?.basis.windowTokens !== undefined &&
    modelSelectionsEqual(liveBinding.basis.modelSelection, thread.modelSelection)
  ) {
    windowTokens = liveBinding.basis.windowTokens;
  }
  if (windowTokens === undefined) {
    windowTokens = liveMeasurement?.basis.windowTokens;
  }

  const currentLiveApplied: ContextPolicyBinding["previousApplied"] =
    liveBinding === undefined
      ? undefined
      : liveBinding.result.status === "applied"
        ? {
            key: liveBinding.key,
            ...(liveBinding.threadRevision === undefined
              ? {}
              : { threadRevision: liveBinding.threadRevision }),
            basis: liveBinding.basis,
            target: liveBinding.result.target,
          }
        : liveBinding.previousApplied;

  const activeGate =
    thread.contextPolicyGate !== undefined &&
    isLiveEvidence(thread.contextPolicyGate.attachment) &&
    Equal.equals(thread.contextPolicyGate.key, effective.key) &&
    modelSelectionsEqual(thread.contextPolicyGate.basis.modelSelection, thread.modelSelection)
      ? thread.contextPolicyGate
      : undefined;

  const bindingMatchesCurrent =
    liveBinding !== undefined &&
    sameInstance &&
    Equal.equals(liveBinding.key, effective.key) &&
    liveBinding.threadRevision === effective.threadRevision &&
    modelSelectionsEqual(liveBinding.basis.modelSelection, thread.modelSelection) &&
    (windowTokens === undefined ||
      liveBinding.basis.windowTokens === undefined ||
      liveBinding.basis.windowTokens === windowTokens);

  let effectiveStatus: ThreadConfigureContextPolicyState["effectiveStatus"];
  let previousApplied: ContextPolicyBinding["previousApplied"];
  if (bindingMatchesCurrent) {
    effectiveStatus = liveBinding.result;
    previousApplied = liveBinding.previousApplied;
  } else {
    const resolution = resolveContextPolicy({
      policy: effective.policy,
      capability,
      windowTokens,
      sessionQualified,
    });
    if (resolution.status === "parked" || resolution.status === "pending") {
      effectiveStatus = resolution;
      previousApplied = currentLiveApplied;
    } else if (resolution.target.mode === "defaults") {
      if (currentLiveApplied !== undefined && currentLiveApplied.target.mode !== "defaults") {
        effectiveStatus = { status: "pending", reason: "safeSession" };
        previousApplied = currentLiveApplied;
      } else {
        effectiveStatus = { status: "defaults" };
      }
    } else if (capability?.mode === "native") {
      effectiveStatus = { status: "pending", reason: "safeSession" };
      previousApplied = currentLiveApplied;
    } else if (resolution.target.mode === "off") {
      effectiveStatus = { status: "applied", target: resolution.target };
      previousApplied = currentLiveApplied;
    } else if (activeGate?.disposition === "spent") {
      effectiveStatus = { status: "parked", reason: "pausedAfterAttempt" };
      previousApplied = currentLiveApplied;
    } else if (
      hasQualifiedT3BoundaryEvidence({
        thread,
        activeProviderThread,
        measurement: liveMeasurement,
        effective,
        latestRun,
        boundaryAttempt,
        boundaryProviderTurns,
      })
    ) {
      effectiveStatus = { status: "applied", target: resolution.target };
      previousApplied = currentLiveApplied;
    } else {
      effectiveStatus = { status: "pending", reason: "qualifiedUsage" };
      previousApplied = currentLiveApplied;
    }
  }

  const effectivePolicy = effective.policy ?? null;
  const resolvedTokens =
    effectivePolicy?.mode === "threshold"
      ? {
          atTokens: resolveContextPoint(effectivePolicy.at, windowTokens) ?? null,
          ...(effectivePolicy.backgroundAt === undefined
            ? {}
            : {
                backgroundAtTokens:
                  resolveContextPoint(effectivePolicy.backgroundAt, windowTokens) ?? null,
              }),
        }
      : undefined;
  const backgroundPointInactive =
    effectivePolicy?.mode === "threshold" &&
    effectivePolicy.backgroundAt !== undefined &&
    capability !== undefined &&
    capability.mode !== "none" &&
    capability.thresholds < 2
      ? (true as const)
      : undefined;

  const latestActiveTurn =
    activeProviderThread === undefined
      ? undefined
      : providerTurns
          .filter(
            (turn) =>
              turn.providerThreadId === activeProviderThread.id && turn.tokenUsage !== undefined,
          )
          .toSorted(
            (left, right) =>
              Date.parse(right.tokenUsage!.updatedAt) - Date.parse(left.tokenUsage!.updatedAt),
          )[0];
  const observedAutoCompactThreshold =
    latestActiveTurn?.tokenUsage?.autoCompactThreshold ??
    activeProviderThread?.contextUsage?.autoCompactThreshold ??
    null;

  const reportedActiveSelection = activeProviderThread?.nativeMetadata?.modelSelection;
  const activeModelSelection =
    reportedActiveSelection !== undefined &&
    reportedActiveSelection.instanceId === activeProviderThread?.providerInstanceId &&
    !modelSelectionsEqual(reportedActiveSelection, thread.modelSelection)
      ? reportedActiveSelection
      : undefined;
  const activeProviderInstanceId =
    activeModelSelection === undefined &&
    activeProviderThread !== undefined &&
    activeProviderThread.providerInstanceId !== thread.modelSelection.instanceId
      ? activeProviderThread.providerInstanceId
      : undefined;

  return {
    effectiveSource: effective.key.source,
    effectivePolicy,
    projectPolicy,
    threadRevision,
    ...(projectRevision === undefined ? {} : { projectRevision }),
    ...(resolvedTokens === undefined ? {} : { resolvedTokens }),
    ...(backgroundPointInactive === undefined ? {} : { backgroundPointInactive }),
    windowTokens: windowTokens ?? null,
    capability: capability ?? null,
    editable,
    effectiveStatus,
    ...(previousApplied === undefined ? {} : { previousApplied }),
    observedAutoCompactThreshold,
    ...(activeProviderInstanceId === undefined ? {} : { activeProviderInstanceId }),
    ...(activeModelSelection === undefined ? {} : { activeModelSelection }),
  };
};

// Reads cached project context defaults without materializing unrelated provider secrets.
const readProjectContextPolicies = Effect.fn("mcp.readProjectContextPolicies")(function* () {
  const service = yield* ServerSettings.ServerSettingsService;
  return yield* Effect.scoped(
    service.subscribeProjectContextPolicies.pipe(Effect.flatMap((observed) => observed.current)),
  );
});

// Legacy subagent rows copied parent policy fields; app-owned subagents inherit their destination project.
const threadForContextPolicyRead = (thread: OrchestrationV2AppThread): OrchestrationV2AppThread => {
  if (thread.lineage?.relationshipToParent !== "subagent") return thread;
  const {
    contextPolicy: _policy,
    contextPolicyRevision: _revision,
    contextPolicyGate: _gate,
    ...rest
  } = thread;
  return rest;
};

const canEditThreadContextPolicy = Effect.fn("mcp.canEditThreadContextPolicy")(function* (
  caller: Caller,
  thread: OrchestrationV2AppThread,
) {
  if (
    thread.deletedAt !== null ||
    thread.lineage?.relationshipToParent === "subagent" ||
    caller.scope.client?.access === "read-only"
  ) {
    return false;
  }
  return yield* assertLiveCaller(caller).pipe(
    Effect.andThen(
      thread.id === caller.scope.thread?.threadId
        ? Effect.void
        : assertTargetWithinLimits(caller.limits, thread).pipe(
            Effect.andThen(assertSameLink(caller, thread)),
          ),
    ),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

const readThreadContextPolicyState = Effect.fn("mcp.readThreadContextPolicyState")(
  function* (input: {
    readonly threads: Pick<
      ThreadManagement.ThreadManagementService["Service"],
      "getProjectThreadRecords"
    >;
    readonly thread: OrchestrationV2AppThread;
    readonly editable: boolean;
    readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread> | undefined;
    readonly providerSessions?: ReadonlyArray<OrchestrationV2ProviderSession> | undefined;
    readonly runs?: ReadonlyArray<OrchestrationV2Run> | undefined;
  }) {
    const settings = yield* readProjectContextPolicies().pipe(Effect.mapError(unavailable));
    const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const capability = yield* providerAdapters.get(input.thread.modelSelection.instanceId).pipe(
      Effect.flatMap((adapter) => adapter.threadContextPolicy ?? Effect.undefined),
      Effect.orElseSucceed(() => undefined),
    );
    const providerThreads = input.providerThreads ?? [];
    const activeProviderThread =
      input.thread.activeProviderThreadId === null
        ? undefined
        : providerThreads.find((candidate) => candidate.id === input.thread.activeProviderThreadId);
    const usageTurns =
      activeProviderThread === undefined
        ? []
        : yield* input.threads
            .getProjectThreadRecords(
              { projectId: input.thread.projectId, threadId: input.thread.id },
              ["providerTurns"],
              {
                providerTurnThreadIds: [activeProviderThread.id],
                latestProviderTurnUsageOnly: true,
              },
            )
            .pipe(
              Effect.map((records) => records.providerTurns ?? []),
              Effect.orElseSucceed(() => []),
            );
    const latestRun = (input.runs ?? []).toSorted((left, right) => right.ordinal - left.ordinal)[0];
    const measurement = activeProviderThread?.contextUsage?.policyMeasurement;
    let boundaryAttempt: OrchestrationV2RunAttempt | undefined;
    let boundaryProviderTurns: ReadonlyArray<OrchestrationV2ProviderTurn> = [];
    if (
      measurement !== undefined &&
      latestRun !== undefined &&
      latestRun.id === measurement.boundary.runId &&
      latestRun.activeAttemptId !== null &&
      latestRun.activeAttemptId === measurement.boundary.attemptId
    ) {
      const attemptId = latestRun.activeAttemptId;
      const boundaryRecords = yield* input.threads
        .getProjectThreadRecords(
          { projectId: input.thread.projectId, threadId: input.thread.id },
          ["attempts", "providerTurns"],
          { attemptIds: [attemptId], providerTurnAttemptIds: [attemptId] },
        )
        .pipe(Effect.orElseSucceed(() => undefined));
      boundaryAttempt = (boundaryRecords?.attempts ?? []).find(
        (candidate) => candidate.id === attemptId,
      );
      boundaryProviderTurns = boundaryRecords?.providerTurns ?? [];
    }
    return buildThreadContextPolicyState({
      thread: input.thread,
      activeProviderThread,
      providerSessions: input.providerSessions ?? [],
      providerTurns: usageTurns,
      latestRun,
      boundaryAttempt,
      boundaryProviderTurns,
      settings,
      capability,
      editable: input.editable,
    });
  },
);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus: task.lastRunStatus,
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller?.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(input.title === undefined ? {} : { title: input.title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) =>
      input.modelSelection === undefined &&
      input.activePromptSkills === undefined &&
      input.contextPolicy === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const readContext = yield* readThread(
          input.threadId,
          ["providerThreads", "providerSessions", "runs"],
          { latestRunLimit: 1 },
        );
        const { threads, projection } = readContext;
        const { thread } = projection;
        const nativeSubagent =
          thread.lineage !== undefined && isProviderNativeSubagentThread(thread);
        const policyThread = nativeSubagent ? undefined : threadForContextPolicyRead(thread);
        const contextPolicyState =
          policyThread === undefined
            ? undefined
            : yield* readThreadContextPolicyState({
                ...projection,
                threads,
                thread: policyThread,
                editable: yield* canEditThreadContextPolicy(readContext, thread),
              });
        return {
          threadId: thread.id,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          // [] is an explicit off, distinct from an absent override that inherits defaults.
          ...(thread.activePromptSkills !== undefined
            ? { activePromptSkills: thread.activePromptSkills }
            : {}),
          ...(policyThread === undefined || contextPolicyState === undefined
            ? {}
            : {
                contextPolicy: policyThread.contextPolicy ?? null,
                contextPolicyState,
              }),
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        if (input.contextPolicy !== undefined) {
          if (input.modelSelection !== undefined || input.activePromptSkills !== undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "Set `contextPolicy` in its own `t3_thread_configure` call, separate from `modelSelection` and `activePromptSkills`.",
            });
          }
          const { threads, projection } = yield* readThread(
            input.threadId,
            ["providerThreads", "providerSessions", "runs"],
            { latestRunLimit: 1 },
          );
          const { thread } = projection;
          if (thread.lineage?.relationshipToParent === "subagent") {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Context policy cannot be edited on a subagent thread.",
            });
          }
          const commandId = yield* newCommandId();
          const result = yield* threads
            .dispatch({
              type: "thread.context-policy.set",
              threadId: thread.id,
              commandId,
              contextPolicy: input.contextPolicy,
            })
            .pipe(Effect.mapError(dispatchFailure));
          let nextThread: OrchestrationV2AppThread | undefined;
          for (const stored of result.storedEvents ?? []) {
            if (
              stored.event.type === "thread.metadata-updated" &&
              stored.event.threadId === thread.id &&
              Equal.equals(stored.event.payload.contextPolicy ?? null, input.contextPolicy)
            ) {
              nextThread = stored.event.payload;
              break;
            }
          }
          if (
            nextThread === undefined &&
            result.unchangedThread !== undefined &&
            result.unchangedThread.id === thread.id &&
            Equal.equals(result.unchangedThread.contextPolicy ?? null, input.contextPolicy)
          ) {
            nextThread = result.unchangedThread;
          }
          if (
            nextThread === undefined ||
            (nextThread.contextPolicy !== undefined &&
              nextThread.contextPolicyRevision === undefined)
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `Thread "${thread.id}" accepted the context policy command (sequence ${result.sequence}), but its committed revision could not be verified, so the outcome is unconfirmed. Call \`t3_thread_configure\` without write arguments to read the thread's current policy.`,
            });
          }
          const state = yield* Effect.option(
            readThreadContextPolicyState({
              ...projection,
              threads,
              thread: nextThread,
              editable: true,
            }),
          );
          const effectiveStatus = Option.isSome(state)
            ? state.value.effectiveStatus
            : ({ status: "unavailable" } as const);
          if (
            nextThread.contextPolicy !== undefined &&
            nextThread.contextPolicyRevision !== undefined
          ) {
            return {
              sequence: result.sequence,
              contextPolicyAck: {
                threadId: nextThread.id,
                contextPolicy: nextThread.contextPolicy,
                revision: nextThread.contextPolicyRevision,
                effectiveSource: "thread" as const,
                effectiveStatus,
              },
            };
          }
          return {
            sequence: result.sequence,
            contextPolicyAck: {
              threadId: nextThread.id,
              contextPolicy: null,
              revision: nextThread.contextPolicyRevision ?? null,
              effectiveSource:
                Option.isSome(state) && state.value.effectiveSource !== "thread"
                  ? state.value.effectiveSource
                  : ("unavailable" as const),
              effectiveStatus,
            },
          };
        }
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        let sequence = 0;
        if (input.activePromptSkills !== undefined) {
          const result = yield* threads
            .dispatch({
              type: "thread.active-prompts.set",
              threadId: thread.id,
              commandId: yield* newCommandId(),
              skillNames: input.activePromptSkills,
            })
            .pipe(Effect.mapError(dispatchFailure));
          sequence = result.sequence;
        }
        if (input.modelSelection !== undefined) {
          const modelSelection = input.modelSelection;
          const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
          const result = yield* threads
            .dispatch({
              type,
              threadId: thread.id,
              commandId: yield* newCommandId(),
              modelSelection,
            })
            .pipe(Effect.mapError(dispatchFailure));
          sequence = result.sequence;
        }
        return { sequence };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "list") {
          const { projection } = yield* readThread(input.threadId, ["runtimeRequests"]);
          return {
            requestIds: projection.runtimeRequests
              .filter((request) => request.kind === "user_input" && request.status === "pending")
              .map((request) => request.id),
          };
        }
        const requestId = yield* required(input.requestId, "requestId");
        const { item, request } = yield* readQuestion({ threadId: input.threadId, requestId });
        return {
          requestId,
          questions: item.questions.map((question) => ({
            ...question,
            question: userInputQuestionText(question),
          })),
          ...(canDismissUserInput(request) ? { dismissible: true } : {}),
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const requestId = yield* required(input.requestId, "requestId");
        const { threads, projection, request } = yield* readQuestion({
          threadId: input.threadId,
          requestId,
        });
        if (input.action === "dismiss" && !canDismissUserInput(request)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "This user-input request cannot be dismissed.",
          });
        }
        const common = {
          threadId: projection.thread.id,
          commandId: yield* newCommandId(),
          requestId,
        };
        const command: OrchestrationV2Command =
          input.action === "dismiss"
            ? { ...common, type: "thread.user-input.dismiss" }
            : {
                ...common,
                type: "runtime-request.respond",
                answers: yield* required(input.answers, "answers"),
              };
        const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message:
                    error.cause instanceof Error
                      ? `${error.message}\n${error.cause.message.slice(0, 2000)}`
                      : error.message,
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threads, projection: queued } = yield* readThread(input.threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        const messages = yield* threads
          .getMessagesById(
            queued.thread.id,
            queued.runs.map((run) => run.userMessageId),
          )
          .pipe(Effect.mapError(unavailable));
        const projection = { runs: queued.runs, messages: [...messages.values()] };
        if (input.action === "list") {
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            const { threads, projection } = yield* readThread(input.threadId);
            // An agent must not turn a person's queued message into a provider sign-out.
            const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
              type: "queued-run.edit",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              runId,
              text,
            }).pipe(
              Effect.mapError((error) =>
                error._tag === "EnvironmentAuthorizationError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "A queued message cannot be edited into a provider sign-out.",
                    })
                  : dispatchFailure(error),
              ),
            );
            const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence };
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const targetRunId = yield* required(input.targetRunId, "targetRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
            }));
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      if (input.action === "settle") {
        return yield* threads
          .settleThread({ ...common, byOwnAgent: caller?.id === projection.thread.id })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          if (input.snoozedUntil === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "snooze requires snoozedUntil.",
            });
          }
          command = { ...common, type: "thread.snooze", snoozedUntil: input.snoozedUntil };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        case "pin": {
          // Always send a key, as the client does: the reducer ignores it for a
          // thread that is already pinned, and a projection read before this
          // command can be stale if an unpin commits in between.
          const orderKey = yield* topOfPinnedRunKey(threads);
          command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
