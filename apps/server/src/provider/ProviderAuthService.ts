import {
  ProviderSetupError,
  type ChatGptReconnectProfile,
  type ChatGptImportProfileInput,
  type ProviderAuthLogoutInput,
  type ProviderAuthRespondInput,
  type ProviderAuthStartInput,
  type ProviderAuthState,
  type OrchestrationV2ProviderSession,
  type ProviderInstanceId,
  type ProviderSessionId,
  type ThreadId,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts";
import { pendingBackgroundTurnItems } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";

export type { ProviderAuthController } from "@t3tools/provider-core/server/auth";

interface ProviderAuthTarget {
  readonly instanceId: ProviderInstanceId;
}

export class ProviderAuthService extends Context.Service<
  ProviderAuthService,
  {
    readonly reconnectProfile: (
      input: ProviderAuthTarget & { methodId: string },
    ) => Effect.Effect<ChatGptReconnectProfile | null, ProviderSetupError>;
    readonly importProfile: (
      input: ChatGptImportProfileInput,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly start: (
      input: ProviderAuthStartInput,
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly complete: (
      input: ProviderAuthTarget & { readonly flowId: string; readonly callbackUrl: string },
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly respond: (
      input: ProviderAuthRespondInput,
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly cancel: (
      input: ProviderAuthTarget & { readonly flowId: string },
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly removeMethod: (
      input: ProviderAuthTarget & { readonly methodId: string },
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly logout: (
      input: ProviderAuthLogoutInput,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly subscribe: (
      input: ProviderAuthTarget,
      ownerSessionId: string,
    ) => Stream.Stream<ProviderAuthState, ProviderSetupError>;
    readonly tryHandlePromptCommand: (
      input: ProviderAuthTarget & {
        readonly text: string;
        readonly hasAttachments: boolean;
        /** False for agent, system and scheduled messages: no RPC scope check covered them. */
        readonly sentByPerson: boolean;
      },
    ) => Effect.Effect<boolean, ProviderSetupError>;
  }
>()("t3/provider/ProviderAuthService") {}

export const makeProviderAuthService = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const credentialChanges = yield* Semaphore.make(1);
  const peerRefreshes = yield* FiberMap.make<ProviderInstanceId>();
  const lastAttempts = new Map<
    ProviderInstanceId,
    { readonly flowId: string | null; readonly signedOutBefore: boolean }
  >();

  const getAuthInstance = Effect.fn("ProviderAuthService.getAuthInstance")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
  ) {
    const instance = yield* registry.getInstance(instanceId);
    if (!instance?.auth) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: instance
          ? "This provider does not support sign-in in T3 Code."
          : "This provider instance is no longer available.",
      });
    }
    return { auth: instance.auth, snapshot: instance.snapshot };
  });

  const getController = (instanceId: ProviderInstanceId, operation: string) =>
    getAuthInstance(instanceId, operation).pipe(Effect.map(({ auth }) => auth));

  // A provider that was signed out when the attempt began and is signed in now got its login some
  // other way, so the attempt's failure is outdated. A failed account change still applies.
  const dropOutdatedFailure = (
    state: ProviderAuthState,
    snapshot: ProviderInstance["snapshot"],
  ): Stream.Stream<ProviderAuthState> => {
    if (
      (state.phase !== "failed" && state.phase !== "cancelled") ||
      !lastAttempts.get(state.instanceId)?.signedOutBefore
    )
      return Stream.succeed(state);
    // The yield lets the change subscription start before the read, so no check is missed.
    return Stream.merge(
      snapshot.streamChanges,
      Stream.fromEffect(Effect.yieldNow.pipe(Effect.andThen(snapshot.getSnapshot))),
    ).pipe(
      Stream.map((provider): ProviderAuthState =>
        provider.auth.status === "authenticated"
          ? { ...state, phase: "idle", flowId: null, message: null }
          : state,
      ),
      Stream.changesWith((previous, next) => previous.phase === next.phase),
      Stream.takeUntil((next) => next.phase === "idle"),
    );
  };

  /** The other instances that use the same stored login. */
  const listPeers = (
    instanceId: ProviderInstanceId,
    binding: ProviderAuthController["credentialBinding"],
  ) =>
    binding === undefined
      ? Effect.succeed([])
      : registry.listInstances.pipe(
          Effect.map((instances) =>
            instances.filter(
              (instance) =>
                instance.instanceId !== instanceId &&
                instance.auth?.credentialBinding?.key === binding.key &&
                instance.auth.credentialBinding.owner === binding.owner,
            ),
          ),
        );

  // Sessions are matched by their own instance; the thread's model selection may already point to
  // another provider.
  const readAffectedSessions = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    binding: ProviderAuthController["credentialBinding"],
  ) {
    const failure = (detail: string) =>
      new ProviderSetupError({ instanceId, operation: "stopSessions", detail });
    const affectedIds = new Set([
      instanceId,
      ...(yield* listPeers(instanceId, binding)).map((peer) => peer.instanceId),
    ]);
    const threadIds = yield* projections
      .getRecoveryThreadIds("runtime")
      .pipe(
        Effect.mapError(() => failure("Could not read the provider's active sessions. Try again.")),
      );
    const isAffected = (session: OrchestrationV2ProviderSession) =>
      affectedIds.has(session.providerInstanceId) &&
      session.status !== "stopped" &&
      session.status !== "error";
    return { affectedIds, threadIds, isAffected, failure };
  });

  // Idle sessions stop too, but resume by themselves, so only work in progress refuses.
  const refuseIfThreadsRunning = Effect.fn("ProviderAuthService.refuseIfThreadsRunning")(function* (
    instanceId: ProviderInstanceId,
    binding: ProviderAuthController["credentialBinding"],
  ) {
    const { affectedIds, threadIds, isAffected, failure } = yield* readAffectedSessions(
      instanceId,
      binding,
    );
    const running = new Set<ThreadId>();
    yield* Effect.forEach(
      threadIds,
      Effect.fnUntraced(function* (threadId) {
        const { providerSessions } = yield* projections.getThreadRecords(threadId, [
          "providerSessions",
        ]);
        const sessionIds = new Set(providerSessions.filter(isAffected).map(({ id }) => id));
        if (sessionIds.size === 0) return;
        const records = yield* projections.getThreadRecords(
          threadId,
          ["runs", "providerThreads", "subagents", "turnItems"],
          {
            omitSettledSubagents: true,
            turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
            turnItemStatuses: ["pending", "running", "waiting"],
          },
        );
        const { thread, runs } = records;
        // A subagent item may be a delegated task, which runs in its own session.
        const toolCalls = pendingBackgroundTurnItems(records).filter(
          (item) => item.type !== "subagent",
        );
        const working =
          runs.some(
            (run) =>
              ProviderSessionManager.WORKING_RUN_STATUSES.has(run.status) &&
              affectedIds.has(run.providerInstanceId),
          ) ||
          records.providerThreads.some(
            (providerThread) =>
              providerThread.providerSessionId !== null &&
              sessionIds.has(providerThread.providerSessionId) &&
              ((providerThread.pendingBackgroundTasks?.length ?? 0) > 0 ||
                toolCalls.some((item) => item.providerThreadId === providerThread.id) ||
                ProviderSessionManager.nativeSubagentsOnProviderThread(providerThread, records)
                  .length > 0),
          );
        // A native subagent shows as part of the thread that started it.
        if (working)
          running.add(
            (isProviderNativeSubagentThread(thread) ? thread.lineage.parentThreadId : null) ??
              threadId,
          );
      }),
      { discard: true },
    ).pipe(
      Effect.mapError(() => failure("Could not read the provider's active sessions. Try again.")),
    );
    if (running.size > 0)
      return yield* new ProviderSetupError({
        instanceId,
        operation: "stopSessions",
        detail: "Running threads use this sign-in. Confirm to stop them.",
        runningThreadCount: running.size,
      });
  });

  const stopSessions = Effect.fn("ProviderAuthService.stopSessions")(function* (
    instanceId: ProviderInstanceId,
    binding: ProviderAuthController["credentialBinding"],
  ) {
    const { affectedIds, threadIds, isAffected, failure } = yield* readAffectedSessions(
      instanceId,
      binding,
    );
    const released = new Set<ProviderSessionId>();
    yield* Effect.forEach(
      threadIds,
      (threadId) =>
        projections.getThreadRecords(threadId, ["providerSessions"]).pipe(
          Effect.flatMap((projection) =>
            Effect.forEach(
              projection.providerSessions.filter(
                (session) => isAffected(session) && !released.has(session.id),
              ),
              (session) =>
                Effect.gen(function* () {
                  if (session.providerInstanceId !== instanceId) {
                    const current = yield* registry.getInstance(session.providerInstanceId);
                    if (
                      !binding ||
                      current?.auth?.credentialBinding?.key !== binding.key ||
                      current.auth.credentialBinding.owner !== binding.owner
                    )
                      return;
                  }
                  yield* providerSessions
                    .release({
                      providerSessionId: session.id,
                      reason: "manual_shutdown",
                      detail: "Provider sign-in changed.",
                    })
                    .pipe(Effect.tap(() => Effect.sync(() => released.add(session.id))));
                }),
              { discard: true },
            ),
          ),
          Effect.mapError(() =>
            failure("Could not stop all sessions for this provider. Try again."),
          ),
        ),
      { discard: true },
    );
    yield* Effect.forEach(
      (yield* listPeers(instanceId, binding)).filter((peer) => affectedIds.has(peer.instanceId)),
      (peer) => peer.auth?.invalidate ?? Effect.void,
      { discard: true },
    );
  });

  // Each driver re-checks only its own instance once the login changed.
  const refreshPeers = (
    instanceId: ProviderInstanceId,
    binding: ProviderAuthController["credentialBinding"],
    ended: Effect.Effect<void> = Effect.void,
  ) =>
    ended.pipe(
      Effect.andThen(listPeers(instanceId, binding)),
      Effect.flatMap(
        Effect.forEach(
          (peer) =>
            (peer.invalidateCaches ?? Effect.void).pipe(
              Effect.andThen(peer.snapshot.refresh),
              Effect.ignoreCause({ log: true }),
            ),
          { discard: true },
        ),
      ),
      FiberMap.run(peerRefreshes, instanceId),
      Effect.asVoid,
    );

  const signOut = (instanceId: ProviderInstanceId, auth: ProviderAuthController) => {
    lastAttempts.delete(instanceId);
    return auth
      .logout(stopSessions(instanceId, auth.credentialBinding))
      .pipe(Effect.ensuring(refreshPeers(instanceId, auth.credentialBinding)));
  };

  const checkSharedBinding = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    operation: "start" | "logout" | "removeMethod",
    auth: ProviderAuthController,
  ) {
    for (const peer of yield* listPeers(instanceId, auth.credentialBinding)) {
      if (peer.auth?.isChangingCredentials && (yield* peer.auth.isChangingCredentials)) {
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail:
            "Another provider instance is changing this shared sign-in. Finish or cancel it first.",
        });
      }
    }
  });

  return ProviderAuthService.of({
    reconnectProfile: Effect.fnUntraced(function* (input) {
      const auth = yield* getController(input.instanceId, "export");
      if (!auth.reconnectProfile)
        return yield* new ProviderSetupError({
          instanceId: input.instanceId,
          operation: "export",
          detail: "This provider does not support ChatGPT profile transfer.",
        });
      return yield* auth.reconnectProfile(input.methodId);
    }),
    importProfile: Effect.fn("ProviderAuthService.importProfile")(function (input) {
      return credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "import");
          yield* checkSharedBinding(input.instanceId, "start", auth);
          if (!auth.importProfile)
            return yield* new ProviderSetupError({
              instanceId: input.instanceId,
              operation: "import",
              detail: "This provider does not support ChatGPT profile transfer.",
            });
          if (input.refuseIfThreadsRunning)
            yield* refuseIfThreadsRunning(input.instanceId, auth.credentialBinding);
          lastAttempts.delete(input.instanceId);
          return yield* auth
            .importProfile(input.profile, stopSessions(input.instanceId, auth.credentialBinding))
            .pipe(Effect.ensuring(refreshPeers(input.instanceId, auth.credentialBinding)));
        }),
      );
    }),
    start: Effect.fn("ProviderAuthService.start")(function* (input, ownerSessionId) {
      return yield* credentialChanges.withPermit(
        Effect.gen(function* () {
          const { auth, snapshot } = yield* getAuthInstance(input.instanceId, "start");
          yield* checkSharedBinding(input.instanceId, "start", auth);
          // Joining a sign-in that already runs stops nothing.
          if (
            input.refuseIfThreadsRunning &&
            !(yield* auth.isChangingCredentials ?? Effect.succeed(false))
          )
            yield* refuseIfThreadsRunning(input.instanceId, auth.credentialBinding);
          const before = yield* snapshot.getSnapshot;
          const state = yield* auth.start(
            ownerSessionId,
            stopSessions(input.instanceId, auth.credentialBinding),
            input.methodId,
            input.returnUrl,
            input.callbackMode,
          );
          // Starting again while a sign-in runs rejoins the same flow.
          if (lastAttempts.get(input.instanceId)?.flowId !== state.flowId) {
            lastAttempts.set(input.instanceId, {
              flowId: state.flowId,
              // Unknown is no proof: until the first check, the account may well be signed in.
              signedOutBefore: before.auth.status === "unauthenticated",
            });
            yield* refreshPeers(
              input.instanceId,
              auth.credentialBinding,
              auth.subscribe(ownerSessionId).pipe(
                Stream.takeUntil(
                  ({ phase }) =>
                    phase !== "starting" && phase !== "waiting" && phase !== "verifying",
                ),
                Stream.runDrain,
              ),
            );
          }
          return state;
        }),
      );
    }),
    respond: Effect.fn("ProviderAuthService.respond")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "respond");
      if (!auth.respond) {
        return yield* new ProviderSetupError({
          instanceId: input.instanceId,
          operation: "respond",
          detail: "This provider does not accept this sign-in interaction.",
        });
      }
      return yield* auth.respond(ownerSessionId, input);
    }),
    complete: Effect.fn("ProviderAuthService.complete")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "complete");
      return yield* auth.complete(ownerSessionId, input);
    }),
    cancel: Effect.fn("ProviderAuthService.cancel")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "cancel");
      return yield* auth.cancel(ownerSessionId, input.flowId);
    }),
    removeMethod: Effect.fn("ProviderAuthService.removeMethod")(function (input) {
      return credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "removeMethod");
          yield* checkSharedBinding(input.instanceId, "removeMethod", auth);
          if (!auth.removeMethod)
            return yield* new ProviderSetupError({
              instanceId: input.instanceId,
              operation: "removeMethod",
              detail: "This provider does not support removing saved sign-in methods.",
            });
          return yield* auth.removeMethod(input.methodId);
        }),
      );
    }),
    logout: Effect.fn("ProviderAuthService.logout")(function* (input) {
      return yield* credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "logout");
          yield* checkSharedBinding(input.instanceId, "logout", auth);
          if (input.refuseIfThreadsRunning)
            yield* refuseIfThreadsRunning(input.instanceId, auth.credentialBinding);
          return yield* signOut(input.instanceId, auth);
        }),
      );
    }),
    subscribe: Function.flow(
      Effect.fn("ProviderAuthService.subscribe")(function* (input, ownerSessionId) {
        const changes = yield* registry.subscribeChanges;
        const initial = yield* getAuthInstance(input.instanceId, "subscribe");
        return Stream.concat(
          Stream.succeed(initial),
          Stream.fromSubscription(changes).pipe(
            Stream.mapEffect(() => getAuthInstance(input.instanceId, "subscribe")),
          ),
        ).pipe(
          Stream.changesWith((previous, next) => previous.auth === next.auth),
          Stream.switchMap(({ auth, snapshot }) =>
            auth
              .subscribe(ownerSessionId)
              .pipe(Stream.switchMap((state) => dropOutdatedFailure(state, snapshot))),
          ),
        );
      }),
      Stream.unwrap,
    ),
    tryHandlePromptCommand: Effect.fn("ProviderAuthService.tryHandlePromptCommand")(
      function* (input) {
        const instance = yield* registry.getInstance(input.instanceId);
        if (!instance?.auth?.isLogoutPrompt?.(input.text, input.hasAttachments)) {
          return false;
        }
        if (!input.sentByPerson) {
          return yield* new ProviderSetupError({
            instanceId: input.instanceId,
            operation: "logout",
            detail: "Only a person can sign out of a provider from chat. Sign out in Settings.",
          });
        }
        return yield* credentialChanges.withPermit(
          Effect.gen(function* () {
            const auth = yield* getController(input.instanceId, "logout");
            if (!auth.isLogoutPrompt?.(input.text, input.hasAttachments)) return false;
            yield* checkSharedBinding(input.instanceId, "logout", auth);
            yield* signOut(input.instanceId, auth);
            return true;
          }),
        );
      },
    ),
  });
});

export const layer = Layer.effect(ProviderAuthService, makeProviderAuthService);
