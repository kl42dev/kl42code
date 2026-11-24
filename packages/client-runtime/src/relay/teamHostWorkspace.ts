import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { AsyncResult, Atom } from "effect/reactivity";

import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { TeamHostConnection } from "../connection/teamHostConnections.ts";
import {
  EnvironmentRpcRequestObserver,
  currentSession,
  requestInSession,
  subscribe,
} from "../rpc/client.ts";
import { applyOrchestrationV2ProjectionEvent } from "../state/orchestrationV2Projection.ts";
import { applyShellStreamEvent, mergeShellSnapshotProjects } from "../state/shellReducer.ts";
import type { ToolkitPolicySummaryObservation } from "../state/threadTools.ts";
import type { ThreadToolsReadState } from "../state/threadToolsFixtures.ts";

export {
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  type TeamHostThreadToolsReadInput,
  type TeamHostThreadToolsReader,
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
  readonly toolsSummary: (id: ThreadId) => Atom.Atom<ToolkitPolicySummaryObservation>;
  readonly send:
    | ((
        thread: OrchestrationV2ThreadProjection["thread"],
        message: string,
      ) => Promise<TeamHostSendResult>)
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

export const teamHostShell = subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {}).pipe(
  Stream.scan(
    (): OrchestrationV2ShellSnapshot | null => null,
    (snapshot, item) =>
      item.kind === "snapshot"
        ? mergeShellSnapshotProjects(
            snapshot,
            item.snapshot,
            item.resolvedRepositoryIdentityRoots === undefined
              ? undefined
              : { resolvedRepositoryIdentityRoots: item.resolvedRepositoryIdentityRoots },
          )
        : snapshot && "sequence" in item
          ? applyShellStreamEvent(snapshot, item)
          : snapshot,
  ),
  Stream.changes,
);

interface TeamHostThreadState {
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly sequence: number;
}

export const teamHostThreadState = (threadId: ThreadId) =>
  subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
    threadId,
    acceptBoundedSnapshot: true,
  }).pipe(
    Stream.scan(
      (): TeamHostThreadState => ({ projection: null, sequence: 0 }),
      (current, item) => {
        if (item.kind === "snapshot") {
          return {
            projection: item.projection,
            sequence: Math.max(current.sequence, item.snapshotSequence),
          };
        }
        if (item.kind === "event") {
          return {
            projection: applyOrchestrationV2ProjectionEvent(current.projection, item.event, {
              partialTimeline: true,
            }),
            sequence: Math.max(current.sequence, item.sequence),
          };
        }
        if (item.kind === "unknown-event") {
          return {
            ...current,
            sequence: Math.max(current.sequence, item.sequence),
          };
        }
        return current;
      },
    ),
    Stream.changesWith(
      (left, right) => left.projection === right.projection && left.sequence === right.sequence,
    ),
  );
