import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadToolsReadCapabilities,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
  type ThreadToolsReadError,
  type ThreadToolsSnapshot,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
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
import type { ThreadToolsReadState } from "../state/threadToolsFixtures.ts";

export type TeamHostThreadToolsReadOutcome =
  | { readonly status: "unsupported" }
  | { readonly status: "forbidden" }
  | { readonly status: "ready"; readonly snapshot: ThreadToolsSnapshot }
  | { readonly status: "error"; readonly reason: ThreadToolsReadError["reason"] };

export type TeamHostThreadToolsReader = (input: {
  readonly threadId: ThreadId;
  readonly capabilities: ThreadToolsReadCapabilities;
}) => Effect.Effect<TeamHostThreadToolsReadOutcome, never, EnvironmentSupervisor>;

const decodeReadCapabilities = Schema.decodeUnknownOption(ThreadToolsReadCapabilities);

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

export const teamHostThread = (threadId: ThreadId) =>
  subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
    threadId,
    acceptBoundedSnapshot: true,
  }).pipe(
    Stream.scan(
      (): OrchestrationV2ThreadProjection | null => null,
      (projection, item) =>
        item.kind === "snapshot"
          ? item.projection
          : item.kind === "event"
            ? applyOrchestrationV2ProjectionEvent(projection, item.event, { partialTimeline: true })
            : projection,
    ),
    Stream.changes,
  );

/**
 * Lease-bound read-only thread tools stream for a connected Team Host handle.
 * When Packages B and C compose, supply `readThreadTools` backed by `requestInSession`
 * for `orchestration.readThreadTools` on the active Team Host session.
 */
export function teamHostThreadTools(
  threadId: ThreadId,
  readThreadTools?: TeamHostThreadToolsReader,
): Stream.Stream<ThreadToolsReadState, never, EnvironmentSupervisor> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor;
      const session = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.session));
      const prepared = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.prepared));
      const access = prepared?.httpAuthorization;
      if (
        supervisor.target._tag !== "TeamHostConnectionTarget" ||
        session === undefined ||
        access?._tag !== "TeamHost"
      ) {
        return Stream.succeed<ThreadToolsReadState>({ status: "loading" });
      }
      if (!access.permissions.includes(AuthOrchestrationReadScope)) {
        return Stream.succeed<ThreadToolsReadState>({ status: "forbidden" });
      }
      return Stream.concat(
        Stream.succeed<ThreadToolsReadState>({ status: "loading" }),
        Stream.fromEffect(
          Effect.gen(function* () {
            const config = yield* session.initialConfig.pipe(Effect.option);
            if (Option.isNone(config)) {
              return { status: "error", reason: "unavailable" } satisfies ThreadToolsReadState;
            }
            const capabilities: ThreadToolsReadCapabilities = Option.getOrElse(
              decodeReadCapabilities(config.value.environment.capabilities),
              (): ThreadToolsReadCapabilities => ({}),
            );
            if (capabilities.threadToolsReadVersion !== 1) {
              return { status: "unsupported" } satisfies ThreadToolsReadState;
            }
            if (readThreadTools === undefined) {
              return { status: "error", reason: "unavailable" } satisfies ThreadToolsReadState;
            }
            const outcome = yield* readThreadTools({ threadId, capabilities });
            const currentSessionValue = Option.getOrUndefined(
              yield* SubscriptionRef.get(supervisor.session),
            );
            const currentPrepared = Option.getOrUndefined(
              yield* SubscriptionRef.get(supervisor.prepared),
            );
            if (
              currentSessionValue !== session ||
              currentPrepared !== prepared ||
              !(yield* Effect.isSuccess(access.valid))
            ) {
              return { status: "loading" } satisfies ThreadToolsReadState;
            }
            return outcome;
          }),
        ),
      );
    }),
  );
}
