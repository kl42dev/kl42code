import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type ServerConfig,
  type ThreadContextPolicy,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { AsyncResult, Atom } from "effect/reactivity";
import { mFallback } from "gt-i18n";

import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { TeamHostConnection } from "../connection/teamHostConnections.ts";
import { thrownErrorMessage } from "../errors/translatable.ts";
import {
  EnvironmentRpcRequestObserver,
  currentSession,
  isRpcClientError,
  requestInSession,
  subscribe,
} from "../rpc/client.ts";
import type { AgentPanelConfig } from "../state/agentPanel.ts";
import {
  applyEffectiveContextPolicyUpdate,
  applyOrchestrationV2ProjectionEvent,
  isAppThreadRowEvent,
} from "../state/orchestrationV2Projection.ts";
import {
  applyServerConfigProjection,
  type ServerConfigProjection,
} from "../state/serverConfigProjection.ts";
import {
  advanceShellThreadSequences,
  applyShellStreamEvent,
  mergeShellSnapshotProjects,
  shellThreadSequencesFromSnapshot,
} from "../state/shellReducer.ts";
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

export type TeamHostContextPolicySaveResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly message?: string;
      readonly outcome?: "rejected" | "unknown" | "unavailable";
      readonly cancelled?: true;
    };

export interface TeamHostWorkspaceView {
  readonly key: number;
  readonly label: string;
  readonly teamLabel: string | null;
  readonly phase: TeamHostWorkspacePhase;
  readonly canSend: boolean;
  readonly shell: Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ShellSnapshot | null, unknown>>;
  readonly serverConfig?: Atom.Atom<AsyncResult.AsyncResult<AgentPanelConfig | null, unknown>>;
  readonly thread: (
    id: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadProjection | null, unknown>>;
  readonly threadSynchronized?: (id: ThreadId) => Atom.Atom<boolean>;
  readonly tools: (id: ThreadId, expanded: boolean) => Atom.Atom<ThreadToolsReadState>;
  readonly toolsTarget: (id: ThreadId) => Atom.Atom<ThreadToolsTargetResolution>;
  readonly toolsSummary: (id: ThreadId) => Atom.Atom<ToolkitPolicySummaryObservation>;
  readonly send:
    | ((
        thread: OrchestrationV2ThreadProjection["thread"],
        message: string,
      ) => Promise<TeamHostSendResult>)
    | null;
  readonly setContextPolicy?:
    | ((
        threadId: ThreadId,
        contextPolicy: ThreadContextPolicy | null,
        commandId: CommandId,
      ) => Promise<TeamHostContextPolicySaveResult>)
    | null;
}

export const sendTeamHostMessage = Effect.fn("teamHostWorkspace.sendMessage")(function* (
  handle: TeamHostConnection,
  input: {
    readonly thread: OrchestrationV2ThreadProjection["thread"];
    readonly text: string;
    readonly creationSource: "web" | "mobile";
    readonly generation: number;
  },
) {
  let outcome: TeamHostSendResult = "unavailable";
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
        const commandId = CommandId.make(yield* random.uuidV4());
        const messageId = MessageId.make(yield* random.uuidV4());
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
        if (!isCurrentLease()) return;

        // Pin the RPC to the checked lease. Team-host servers support dispatch with an inline mode.
        outcome = yield* requestInSession(session, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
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
        }).pipe(
          Effect.provideService(EnvironmentRpcRequestObserver, {
            observe: (request) =>
              observer.observe(request).pipe(
                Effect.tap((complete) =>
                  Effect.suspend(() => {
                    if (!isCurrentLease()) return complete.pipe(Effect.andThen(Effect.interrupt));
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
        );
      }),
    )
    .pipe(Effect.exit);
  return outcome;
});

function isUnknownTeamHostTransportFailure(error: unknown): boolean {
  if (isRpcClientError(error)) return true;
  if (typeof error !== "object" || error === null || !("_tag" in error)) return false;
  return (
    error._tag === "TimeoutError" ||
    error._tag === "TimeoutException" ||
    error._tag === "ConnectionTransientError" ||
    error._tag === "EnvironmentRpcUnavailableError"
  );
}

export const setTeamHostContextPolicy = Effect.fn("teamHostWorkspace.setContextPolicy")(function* (
  handle: TeamHostConnection,
  input: {
    readonly threadId: ThreadId;
    readonly contextPolicy: ThreadContextPolicy | null;
    readonly commandId: CommandId;
    readonly generation: number;
  },
) {
  let outcome: TeamHostContextPolicySaveResult = {
    ok: false,
    outcome: "unavailable",
  };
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
        ) {
          return;
        }
        const validExit = yield* Effect.exit(access.valid);
        if (validExit._tag === "Failure") return;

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
        if (!isCurrentLease()) return;

        let sentToSocket = false;
        const exit = yield* Effect.exit(
          requestInSession(session, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
            type: "thread.context-policy.set",
            commandId: input.commandId,
            threadId: input.threadId,
            contextPolicy: input.contextPolicy,
          }).pipe(
            Effect.provideService(EnvironmentRpcRequestObserver, {
              observe: (request) =>
                observer.observe(request).pipe(
                  Effect.tap((complete) =>
                    Effect.suspend(() => {
                      if (!isCurrentLease()) return complete.pipe(Effect.andThen(Effect.interrupt));
                      sentToSocket = true;
                      return Effect.void;
                    }),
                  ),
                ),
            }),
            Effect.timeout("60 seconds"),
          ),
        );
        if (exit._tag === "Success") {
          outcome = { ok: true };
          return;
        }
        if (Cause.hasInterruptsOnly(exit.cause)) {
          outcome = { ok: false, outcome: "unavailable", cancelled: true };
          return;
        }
        const error = Cause.squash(exit.cause);
        const errorMessage = thrownErrorMessage(error, mFallback);
        if (
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          error._tag === "EnvironmentAuthorizationError"
        ) {
          outcome = {
            ok: false,
            outcome: "unavailable",
            ...(errorMessage == null ? {} : { message: errorMessage }),
          };
          return;
        }
        outcome = {
          ok: false,
          outcome:
            sentToSocket && isUnknownTeamHostTransportFailure(error) ? "unknown" : "rejected",
          ...(errorMessage == null ? {} : { message: errorMessage }),
        };
      }),
    )
    .pipe(Effect.exit);
  return outcome;
});

export const teamHostServerConfig = subscribe(WS_METHODS.subscribeServerConfig, {}).pipe(
  Stream.scan(
    (): Option.Option<ServerConfigProjection> => Option.none(),
    (current, event) => applyServerConfigProjection(current, event),
  ),
  Stream.map((projection): ServerConfig | null => Option.getOrNull(projection)?.config ?? null),
  Stream.changes,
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
  readonly synchronized: boolean;
}

export const teamHostThreadState = (threadId: ThreadId) =>
  subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
    threadId,
    acceptBoundedSnapshot: true,
    requestCompletionMarker: true,
  }).pipe(
    Stream.scan(
      (): TeamHostThreadState => ({
        projection: null,
        sequence: 0,
        threadRowSequence: 0,
        synchronized: false,
      }),
      (current, item) => {
        if (item.kind === "snapshot") {
          return {
            projection: item.projection,
            sequence: Math.max(current.sequence, item.snapshotSequence),
            threadRowSequence: Math.max(current.threadRowSequence, item.snapshotSequence),
            synchronized: false,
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
            synchronized: current.synchronized,
          };
        }
        if (item.kind === "unknown-event") {
          return {
            ...current,
            sequence: Math.max(current.sequence, item.sequence),
          };
        }
        if (current.projection === null) {
          return current.synchronized ? current : { ...current, synchronized: true };
        }
        return {
          ...current,
          synchronized: true,
          projection: applyEffectiveContextPolicyUpdate(
            current.projection,
            item.contextPolicyUpdate,
          ),
        };
      },
    ),
    Stream.changesWith(
      (left, right) =>
        left.projection === right.projection &&
        left.sequence === right.sequence &&
        left.threadRowSequence === right.threadRowSequence &&
        left.synchronized === right.synchronized,
    ),
  );
