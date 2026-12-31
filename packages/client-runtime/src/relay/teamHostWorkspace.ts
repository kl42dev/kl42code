import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  isProviderNativeSubagentThread,
  recoverySuspendsLiveWork,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type ProviderApprovalDecision,
  type RunId,
  type RuntimeRequestId,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { AsyncResult, Atom } from "effect/reactivity";

import { presentRunStop } from "../state/threadExecution.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { TeamHostConnection } from "../connection/teamHostConnections.ts";
import {
  EnvironmentRpcRequestObserver,
  currentSession,
  requestInSession,
  subscribe,
} from "../rpc/client.ts";
import {
  applyEffectiveContextPolicyUpdate,
  applyOrchestrationV2ProjectionEvent,
  applyOrchestrationV2ThreadTextDelta,
  isAppThreadRowEvent,
} from "../state/orchestrationV2Projection.ts";
import {
  advanceShellThreadSequences,
  applyShellStreamEvent,
  mergeShellSnapshotProjects,
  shellThreadSequencesFromSnapshot,
} from "../state/shellReducer.ts";
import {
  derivePendingThreadRequests,
  type ThreadPendingApproval,
} from "../state/threadRequests.ts";
import { followWithTextDeltas, TextDeltaMismatch } from "../state/threadStream.ts";
import type {
  ThreadToolsTargetResolution,
  ToolkitPolicySummaryObservation,
} from "../state/threadTools.ts";
import type { ThreadToolsReadState } from "../state/threadToolsFixtures.ts";

export {
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  type TeamHostThreadToolsReadInput,
  type TeamHostThreadToolsReader,
  type ThreadToolsTargetResolution,
  type ToolkitPolicySummaryObservation,
} from "../state/threadTools.ts";

export type TeamHostWorkspacePhase =
  | "available"
  | "connecting"
  | "connected"
  | "offline"
  | "retrying"
  | "denied"
  | "proof-invalid"
  | "relay-internal"
  | "unavailable";

type TeamHostSendResult = "sent" | "unavailable" | "unconfirmed";
/** `stale`: the request or run changed before dispatch. `rejected`: the host refused the command. */
export type TeamHostActionResult = TeamHostSendResult | "stale" | "rejected";
/** A guest answers one request at a time; session and always grants stay on the host. */
export type TeamHostApprovalDecision = Extract<
  ProviderApprovalDecision,
  "accept" | "decline" | "cancel"
>;

export interface TeamHostApprovalChoice {
  readonly decision: TeamHostApprovalDecision;
  readonly label?: string;
  readonly warning?: string;
}

export interface TeamHostWorkspaceView {
  readonly key: number;
  readonly label: string;
  readonly teamLabel: string | null;
  readonly phase: TeamHostWorkspacePhase;
  readonly canSend: boolean;
  readonly shell: Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ShellSnapshot | null, unknown>>;
  readonly thread: (
    id: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadProjection | null, unknown>>;
  readonly tools: (id: ThreadId, expanded: boolean) => Atom.Atom<ThreadToolsReadState>;
  readonly toolsTarget: (id: ThreadId) => Atom.Atom<ThreadToolsTargetResolution>;
  readonly toolsSummary: (id: ThreadId) => Atom.Atom<ToolkitPolicySummaryObservation>;
  readonly send:
    | ((
        thread: OrchestrationV2ThreadProjection["thread"],
        message: string,
      ) => Promise<TeamHostSendResult>)
    | null;
  readonly respond?:
    | ((
        threadId: ThreadId,
        requestId: RuntimeRequestId,
        decision: TeamHostApprovalDecision,
      ) => Promise<TeamHostActionResult>)
    | null;
  readonly stop?: ((threadId: ThreadId, runId: RunId) => Promise<TeamHostActionResult>) | null;
}

/** Live approvals a guest may answer, oldest first, each with only once-scoped choices. */
export function teamHostLiveApprovals(projection: OrchestrationV2ThreadProjection) {
  return derivePendingThreadRequests(projection).approvals.filter((approval) => {
    if (approval.responseCapability !== "live" || teamHostApprovalChoices(approval).length === 0)
      return false;
    // The request can arrive before its review details and provider choices.
    const item = projection.turnItems.findLast(
      (candidate) =>
        candidate.type === "approval_request" && candidate.requestId === approval.requestId,
    );
    if (!item) return false;
    const run = projection.runs.find((candidate) => candidate.id === item.runId);
    return !recoverySuspendsLiveWork(run?.managedHostRecovery);
  });
}

export function teamHostApprovalChoices(
  approval: Pick<ThreadPendingApproval, "options">,
): ReadonlyArray<TeamHostApprovalChoice> {
  if (approval.options === undefined) return [{ decision: "accept" }, { decision: "decline" }];
  return approval.options.flatMap((option): ReadonlyArray<TeamHostApprovalChoice> =>
    option.decision === "accept" || option.decision === "decline" || option.decision === "cancel"
      ? [
          {
            decision: option.decision,
            label: option.label,
            ...(option.warning === undefined ? {} : { warning: option.warning }),
          },
        ]
      : [],
  );
}

/**
 * The one run Stop may interrupt: the thread's own live foreground run with a provider turn.
 * Provider-native children, queued and preparing runs, and settled background work are not
 * stoppable here, so Stop never widens to other work on the host.
 */
export function teamHostStoppableRun(projection: OrchestrationV2ThreadProjection): RunId | null {
  if (isProviderNativeSubagentThread(projection.thread)) return null;
  let run: OrchestrationV2ThreadProjection["runs"][number] | undefined;
  for (const candidate of projection.runs) {
    if (
      (candidate.status === "starting" || candidate.status === "running") &&
      candidate.ordinal > (run?.ordinal ?? -1)
    )
      run = candidate;
  }
  return run !== undefined &&
    !recoverySuspendsLiveWork(run.managedHostRecovery) &&
    run.rootNodeId !== null &&
    run.providerThreadId !== null
    ? run.id
    : null;
}

interface TeamHostDispatchInput {
  readonly generation: number;
  readonly command: (ids: {
    readonly commandId: CommandId;
    readonly messageId: MessageId;
  }) => OrchestrationV2Command;
  /** Checked against the latest projection before the request leaves and again as it starts. */
  readonly isCurrentTarget?: () => boolean;
}

const dispatchOnTeamHostLease = Effect.fn("teamHostWorkspace.dispatchOnLease")(function* (
  handle: TeamHostConnection,
  input: TeamHostDispatchInput,
  onFailure: (outcome: TeamHostActionResult, error: unknown) => TeamHostActionResult = (outcome) =>
    outcome,
) {
  let outcome: TeamHostActionResult = "unavailable";
  yield* handle
    .run(
      Effect.gen(function* () {
        const supervisor = yield* EnvironmentSupervisor;
        const session = yield* currentSession();
        const prepared = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.prepared));
        const access = prepared?.httpAuthorization;
        if (
          supervisor.target._tag !== "TeamHostConnectionTarget" ||
          access?._tag !== "TeamHost" ||
          !access.permissions.includes(AuthOrchestrationReadScope) ||
          !access.permissions.includes(AuthOrchestrationOperateScope)
        )
          return;

        const random = yield* SecureRandom.SecureRandom;
        const command = input.command({
          commandId: CommandId.make(yield* random.uuidV4()),
          messageId: MessageId.make(yield* random.uuidV4()),
        });
        // Older hosts silently decode a foreground interrupt as an ordinary Stop.
        if (
          command.type === "run.interrupt" &&
          prepared?.descriptor?.capabilities.teamHostForegroundStop !== 1
        )
          return;
        const observer = yield* EnvironmentRpcRequestObserver;
        const isCurrentLease = () => {
          const state = SubscriptionRef.getUnsafe(supervisor.state);
          return (
            state.phase === "connected" &&
            state.generation === input.generation &&
            Option.getOrUndefined(SubscriptionRef.getUnsafe(supervisor.session)) === session &&
            Option.getOrUndefined(SubscriptionRef.getUnsafe(supervisor.prepared)) === prepared
          );
        };
        const isCurrentTarget = input.isCurrentTarget ?? (() => true);
        if (!isCurrentLease()) return;
        if (!isCurrentTarget()) {
          outcome = "stale";
          return;
        }

        // Pin the RPC to the checked lease. Team-host servers support dispatch with an inline mode.
        outcome = yield* requestInSession(
          session,
          ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
          command,
        ).pipe(
          Effect.provideService(EnvironmentRpcRequestObserver, {
            observe: (request) =>
              observer.observe(request).pipe(
                Effect.tap((complete) =>
                  Effect.suspend(() => {
                    if (!isCurrentLease() || !isCurrentTarget()) {
                      if (isCurrentLease()) outcome = "stale";
                      return complete.pipe(Effect.andThen(Effect.interrupt));
                    }
                    outcome = "unconfirmed";
                    return Effect.void;
                  }),
                ),
              ),
          }),
          Effect.timeout("60 seconds"),
          Effect.as("sent" as const),
          Effect.catchTags({
            EnvironmentAuthorizationError: () => Effect.succeed("unavailable" as const),
          }),
          Effect.catch((error) => Effect.sync(() => onFailure(outcome, error))),
        );
      }),
    )
    .pipe(Effect.exit);
  return outcome;
});

export const sendTeamHostMessage = Effect.fn("teamHostWorkspace.sendMessage")(function* (
  handle: TeamHostConnection,
  input: {
    readonly thread: OrchestrationV2ThreadProjection["thread"];
    readonly text: string;
    readonly creationSource: "web" | "mobile";
    readonly generation: number;
  },
) {
  return (yield* dispatchOnTeamHostLease(handle, {
    generation: input.generation,
    command: ({ commandId, messageId }) => ({
      type: "message.dispatch",
      commandId,
      messageId,
      createdBy: "user",
      creationSource: input.creationSource,
      threadId: input.thread.id,
      text: input.text,
      attachments: [],
      interactionMode: input.thread.interactionMode,
      deliveryIntent: "auto",
      dispatchMode: { type: "start_immediately" },
    }),
  })) as TeamHostSendResult;
});

export type TeamHostRunAction =
  | {
      readonly type: "respond";
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly decision: TeamHostApprovalDecision;
    }
  | { readonly type: "stop"; readonly threadId: ThreadId; readonly runId: RunId };

/** Whether `action` still names a live target in the latest projection of its thread. */
function teamHostRunActionIsCurrent(
  action: TeamHostRunAction,
  projection: OrchestrationV2ThreadProjection | null,
) {
  if (projection === null || projection.thread.id !== action.threadId) return false;
  if (action.type === "stop")
    return (
      teamHostStoppableRun(projection) === action.runId &&
      presentRunStop(projection)?.runId !== action.runId
    );
  const approval = teamHostLiveApprovals(projection).find(
    (candidate) => candidate.requestId === action.requestId,
  );
  return (
    approval !== undefined &&
    teamHostApprovalChoices(approval).some((choice) => choice.decision === action.decision)
  );
}

const isDispatchCommandError = Schema.is(OrchestrationV2DispatchCommandError);

export const dispatchTeamHostRunAction = Effect.fn("teamHostWorkspace.dispatchRunAction")(
  function* (
    handle: TeamHostConnection,
    input: {
      readonly generation: number;
      readonly action: TeamHostRunAction;
      readonly latestProjection: () => OrchestrationV2ThreadProjection | null;
    },
  ) {
    const { action } = input;
    return yield* dispatchOnTeamHostLease(
      handle,
      {
        generation: input.generation,
        isCurrentTarget: () => teamHostRunActionIsCurrent(action, input.latestProjection()),
        command: ({ commandId }) =>
          action.type === "stop"
            ? // No queue hold: a guest stops only this run and cannot resume a held queue.
              {
                type: "run.interrupt",
                commandId,
                threadId: action.threadId,
                runId: action.runId,
                foregroundOnly: true,
              }
            : {
                type: "runtime-request.respond",
                commandId,
                threadId: action.threadId,
                requestId: action.requestId,
                decision: action.decision,
              },
      },
      // A decided refusal did not commit, unlike a lost reply.
      (outcome, error) => (isDispatchCommandError(error) ? "rejected" : outcome),
    );
  },
);

export interface TeamHostShellState {
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly threadSequences: ReadonlyMap<ThreadId, number>;
}

const EMPTY_TEAM_HOST_THREAD_SEQUENCES: ReadonlyMap<ThreadId, number> = new Map();

export const teamHostShellState = subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {}).pipe(
  Stream.scan(
    (): TeamHostShellState => ({
      snapshot: null,
      threadSequences: EMPTY_TEAM_HOST_THREAD_SEQUENCES,
    }),
    (current, item) => {
      if (item.kind === "snapshot") {
        const authoritative = item.resolvedRepositoryIdentityRoots === undefined;
        const snapshot = mergeShellSnapshotProjects(
          current.snapshot,
          item.snapshot,
          authoritative
            ? undefined
            : { resolvedRepositoryIdentityRoots: item.resolvedRepositoryIdentityRoots },
        );
        return {
          snapshot,
          threadSequences: authoritative
            ? shellThreadSequencesFromSnapshot(snapshot)
            : current.threadSequences,
        };
      }
      if (current.snapshot !== null && "sequence" in item) {
        const snapshot = applyShellStreamEvent(current.snapshot, item);
        const threadSequences = advanceShellThreadSequences(
          current.threadSequences,
          current.snapshot.snapshotSequence,
          [item],
        );
        return snapshot === current.snapshot && threadSequences === current.threadSequences
          ? current
          : { snapshot, threadSequences };
      }
      return current;
    },
  ),
  Stream.changesWith(
    (left, right) =>
      left.snapshot === right.snapshot && left.threadSequences === right.threadSequences,
  ),
);

export const teamHostShell = teamHostShellState.pipe(
  Stream.map((state) => state.snapshot),
  Stream.changes,
);

interface TeamHostThreadState {
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly sequence: number;
  readonly threadRowSequence: number;
}

/** Returns null when a text delta does not continue the text read so far. */
function applyTeamHostThreadItem(
  current: TeamHostThreadState,
  item: OrchestrationV2ThreadStreamItem,
): TeamHostThreadState | null {
  if (item.kind === "snapshot") {
    return {
      projection: item.projection,
      sequence: Math.max(current.sequence, item.snapshotSequence),
      threadRowSequence: Math.max(current.threadRowSequence, item.snapshotSequence),
    };
  }
  if (item.kind === "event") {
    const projection = applyOrchestrationV2ProjectionEvent(
      current.projection,
      item.event,
      { partialTimeline: true },
      item.effectiveContextPolicy,
    );
    const observedThreadRow =
      current.projection !== null &&
      item.event.threadId === current.projection.thread.id &&
      isAppThreadRowEvent(item.event);
    return {
      projection,
      sequence: Math.max(current.sequence, item.sequence),
      threadRowSequence: observedThreadRow
        ? Math.max(current.threadRowSequence, item.sequence)
        : current.threadRowSequence,
    };
  }
  if (item.kind === "text-delta") {
    const projection = applyOrchestrationV2ThreadTextDelta(current.projection, item, {
      partialTimeline: true,
    });
    return projection === null
      ? null
      : { ...current, projection, sequence: Math.max(current.sequence, item.sequence) };
  }
  if (item.kind === "unknown-event") {
    return {
      ...current,
      sequence: Math.max(current.sequence, item.sequence),
    };
  }
  if (current.projection === null) return current;
  return {
    ...current,
    projection: applyEffectiveContextPolicyUpdate(current.projection, item.contextPolicyUpdate),
  };
}

export const teamHostThreadState = (threadId: ThreadId) =>
  Stream.suspend(() => {
    // Kept when a text delta does not fit, so the view stays while the thread is read again.
    let current: TeamHostThreadState = { projection: null, sequence: 0, threadRowSequence: 0 };
    return Stream.make(current).pipe(
      Stream.concat(
        followWithTextDeltas((acceptTextDeltas) =>
          subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
            threadId,
            acceptBoundedSnapshot: true,
            requestCompletionMarker: true,
            ...(acceptTextDeltas ? { acceptTextDeltas: true } : {}),
          }).pipe(
            Stream.mapEffect((item) => {
              const next = applyTeamHostThreadItem(current, item);
              if (next === null) return Effect.fail(new TextDeltaMismatch());
              current = next;
              return Effect.succeed(next);
            }),
          ),
        ),
      ),
    );
  }).pipe(
    Stream.changesWith(
      (left, right) =>
        left.projection === right.projection &&
        left.sequence === right.sequence &&
        left.threadRowSequence === right.threadRowSequence,
    ),
  );
