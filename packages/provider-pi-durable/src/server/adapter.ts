// @effect-diagnostics nodeBuiltinImport:off -- storage and subscription IDs are generated locally.
import * as NodeCrypto from "node:crypto";
import {
  MessageId,
  RunId,
  RunAttemptId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  PiDurableInput,
  type PiDurableBinding,
  type PiDurableDeliveryIdentity,
  type PiDurableFeedFrame,
  type PiDurableHistoryEntry,
  type PiDurableSessionResult,
} from "@t3tools/contracts/piDurableHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type * as Core from "../../../provider-core/src/server/ProviderAdapter.ts";
import { HostError, isHostError } from "../protocol/management.ts";
import type { PiDurablePeer } from "./hostPeer.ts";
import {
  PI_DURABLE_DRIVER as driver,
  nativeBindingId,
  nativeItemKey,
  nativeRef,
  nativeTurn,
  parseNativeBindingId,
} from "./nativeIds.ts";
import { makeNativeStateProjector, type NativeProjectionServices } from "./projectNativeState.ts";

const capabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: false,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "none",
  },
  runtimePolicy: { enforcement: "client-boundary" },
} satisfies OrchestrationV2ProviderCapabilities;

type SubmitReply = Extract<PiDurableSessionResult, { method: "submit" }>;
type Subscribe = Extract<PiDurableSessionResult, { method: "subscribe"; status: "snapshot" }>;
type Projector = ReturnType<typeof makeNativeStateProjector>;
type PendingTurn = {
  readonly projector: Projector;
  readonly input: PiDurableInput;
  readonly turn: Core.ProviderAdapterV2TurnInput;
  uncertain: boolean;
};
type Feed = {
  readonly binding: PiDurableBinding;
  readonly peer: PiDurablePeer;
  readonly id: string;
  readonly detach: () => void;
  snapshot?: Subscribe;
  committedEntry: number;
  dropped: boolean;
};
type Incoming = { readonly feed: Feed; readonly frame?: PiDurableFeedFrame };

interface RuntimeServices {
  readonly core: Pick<
    typeof Core,
    | "ProviderAdapterDeliveryUnknownError"
    | "ProviderAdapterOpenSessionError"
    | "ProviderAdapterEnsureThreadError"
    | "ProviderAdapterResumeThreadError"
    | "ProviderAdapterThreadInUseError"
    | "ProviderAdapterReadThreadSnapshotError"
    | "ProviderAdapterTurnStartError"
    | "ProviderAdapterSteerRunUnsupportedError"
    | "ProviderAdapterInterruptError"
    | "ProviderAdapterRuntimeRequestResponseError"
    | "ProviderAdapterRollbackThreadError"
    | "ProviderAdapterForkThreadError"
  >;
  readonly projection: NativeProjectionServices;
  readonly instanceId: ProviderInstanceId;
  readonly peer: (expectedEpoch?: string) => Effect.Effect<PiDurablePeer, HostError>;
  readonly resolveModel: (model: ModelSelection) => PiDurableInput["model"];
}

const validInput = Schema.is(PiDurableInput);
const definiteRefusals = new Set<HostError["code"]>([
  "session-busy",
  "model-unavailable",
  "resume-required",
  "admission-conflict",
  "replacement-blocked",
  "binding-missing",
  "frame-limit",
]);
const definiteRefusal = (cause: unknown) => isHostError(cause) && definiteRefusals.has(cause.code);
const isIdle = (inspection: Extract<PiDurableSessionResult, { method: "inspect" }>["inspection"]) =>
  !inspection.truncated && inspection.tasks.length === 0 && inspection.submissions.length === 0;
const hostError = (cause: unknown) =>
  isHostError(cause) ? cause : new HostError({ code: "session-failed" });

function matches(left: PiDurableDeliveryIdentity, right: PiDurableDeliveryIdentity) {
  return (
    left.deliveryId === right.deliveryId &&
    left.runId === right.runId &&
    left.attemptId === right.attemptId &&
    left.providerTurnId === right.providerTurnId &&
    left.messageId === right.messageId
  );
}

const hostRequest = <A>(request: () => Promise<A>) =>
  Effect.tryPromise({
    try: request,
    catch: hostError,
  });

async function scanHistory(
  peer: PiDurablePeer,
  binding: PiDurableBinding,
  after: number,
  through: number | undefined,
  visit: (entries: ReadonlyArray<PiDurableHistoryEntry>) => void,
) {
  let cursor = after;
  for (;;) {
    const { page } = await peer.request({
      method: "history",
      body: {
        binding,
        query: { order: "ascending", after: cursor, ...(through === undefined ? {} : { through }) },
      },
    });
    visit(page.rows.map(({ entry }) => entry));
    through ??= page.barrier;
    if (page.next === undefined || page.next >= through) break;
    if (page.next <= cursor) throw new HostError({ code: "invalid-frame" });
    cursor = page.next;
  }
}

/** @public */
export const makePiDurableSessionRuntime = Object.assign(
  Effect.fn("PiDurable.openSession")(function* (
    open: Core.ProviderAdapterV2OpenSessionInput,
    services: RuntimeServices,
  ) {
    const { core, instanceId, projection, resolveModel } = services;
    const { providerSessionId } = open;
    const cwd = open.runtimePolicy.cwd;
    if (
      cwd === null ||
      open.runtimePolicy.runtimeMode !== "full-access" ||
      open.runtimePolicy.interactionMode !== "default"
    ) {
      return yield* new core.ProviderAdapterOpenSessionError({ driver, providerSessionId });
    }
    const startedAt = yield* DateTime.now;
    const events = yield* Queue.unbounded<Core.ProviderAdapterV2Event>();
    const inbox = yield* Queue.dropping<Incoming>(128);
    const lane = yield* Semaphore.make(1);
    const feeds = new Map<number, Feed>();
    let current:
      | { binding: PiDurableBinding; thread: OrchestrationV2ProviderThread; peer: PiDurablePeer }
      | undefined;
    let createdStorageId: string | undefined;
    let active: PendingTurn | undefined;
    let closing = false;
    const emit = (rows: ReadonlyArray<Core.ProviderAdapterV2Event>) => {
      for (const row of rows) Queue.offerUnsafe(events, row);
    };

    async function closeFeed(feed: Feed) {
      if (feeds.get(feed.binding.conversationId) === feed)
        feeds.delete(feed.binding.conversationId);
      feed.detach();
      if (!feed.peer.isClosed())
        await feed.peer.request({ method: "unsubscribe", body: { subscriptionId: feed.id } });
    }

    async function subscribe(peer: PiDurablePeer, binding: PiDurableBinding, after?: number) {
      const id = NodeCrypto.randomUUID();
      const feed: Feed = {
        peer,
        binding,
        id,
        committedEntry: after ?? 0,
        dropped: false,
        detach: peer.onFeed((frame) => {
          if (frame.subscriptionId === id && !Queue.offerUnsafe(inbox, { feed, frame }))
            feed.dropped = true;
        }),
      };
      feeds.set(binding.conversationId, feed);
      void peer.closed.then(() => {
        if (!Queue.offerUnsafe(inbox, { feed })) feed.dropped = true;
      });
      try {
        const snapshot = await peer.request({
          method: "subscribe",
          body: { binding, subscriptionId: id },
        });
        if (snapshot.status !== "snapshot" || snapshot.cursor.epoch !== peer.epoch) {
          throw new HostError({ code: "invalid-frame" });
        }
        feed.snapshot = snapshot;
        feed.committedEntry = after ?? snapshot.committedEntry;
        return feed;
      } catch (cause) {
        await closeFeed(feed).catch(() => {});
        throw cause;
      }
    }

    async function resetFeed(turn: PendingTurn, feed: Feed, now: DateTime.Utc) {
      const { snapshot } = feed;
      if (snapshot === undefined || !turn.projector.accepted) return;
      if (feed.committedEntry < snapshot.committedEntry) {
        await scanHistory(
          feed.peer,
          feed.binding,
          feed.committedEntry,
          snapshot.committedEntry,
          (entries) => emit(turn.projector.entries(feed.binding, entries, now)),
        );
      }
      emit(
        turn.projector.reset(
          feed.binding,
          snapshot.cursor,
          snapshot.view,
          now,
          snapshot.receipts,
          snapshot.graph,
        ),
      );
      feed.committedEntry = snapshot.committedEntry;
      delete feed.snapshot;
    }

    async function settleIfIdle(turn: PendingTurn, feed: Feed, now: DateTime.Utc) {
      if (!turn.projector.readyToSettle || turn.uncertain) return;
      const { inspection } = await feed.peer.request({
        method: "inspect",
        body: { binding: feed.binding },
      });
      if (isIdle(inspection)) emit(turn.projector.settle(now));
    }

    async function followOwnedChildren(turn: PendingTurn, now: DateTime.Utc) {
      const parent = current;
      if (parent === undefined) return;
      const { peer, binding } = parent;
      for (const child of turn.projector.childOwners) {
        const childBinding = { ...binding, conversationId: child.conversationId };
        let feed = feeds.get(child.conversationId);
        if (feed === undefined) {
          await peer.request({ method: "open", body: { binding: childBinding } });
          feed = await subscribe(peer, childBinding, 0);
          await resetFeed(turn, feed, now);
        }
        const { inspection: owner } = await peer.request({
          method: "inspect",
          body: { binding, taskId: child.owner },
        });
        if (owner.taskOutcome === undefined) continue;
        const { inspection } = await peer.request({
          method: "inspect",
          body: { binding: childBinding },
        });
        if (!isIdle(inspection)) continue;
        await scanHistory(peer, childBinding, feed.committedEntry, undefined, (entries) =>
          emit(turn.projector.entries(childBinding, entries, now)),
        );
        const status = owner.taskOutcome.status;
        emit(
          turn.projector.finishChild(
            child.conversationId,
            status === "completed" ? "completed" : status === "aborted" ? "interrupted" : "failed",
            now,
          ),
        );
        await closeFeed(feed);
        await peer.request({ method: "release", body: { binding: childBinding } });
      }
    }

    function unknown(thread: OrchestrationV2ProviderThread) {
      return new core.ProviderAdapterDeliveryUnknownError({ driver, providerThreadId: thread.id });
    }

    const reconnect = Effect.fn("PiDurable.reconnect")(function* (feed: Feed) {
      const peer = yield* services.peer(feed.peer.epoch);
      if (peer.epoch !== feed.peer.epoch || peer.isClosed())
        return yield* new HostError({ code: "unreachable" });
      yield* hostRequest(() => peer.request({ method: "open", body: { binding: feed.binding } }));
      if (current?.peer === feed.peer) current = { ...current, peer };
      feed.detach();
      return yield* hostRequest(() => subscribe(peer, feed.binding, feed.committedEntry));
    });

    const follow = Effect.fnUntraced(function* ({ feed, frame }: Incoming, now: DateTime.Utc) {
      if (
        closing ||
        feeds.get(feed.binding.conversationId) !== feed ||
        active === undefined ||
        (active.projector.terminal && !active.projector.pendingChildren)
      )
        return;
      const turn = active;
      if (
        frame === undefined ||
        feed.peer.isClosed() ||
        feed.dropped ||
        frame.kind === "resync-required"
      ) {
        const replacement =
          feed.peer.isClosed() || frame === undefined
            ? yield* reconnect(feed)
            : yield* hostRequest(async () => {
                await closeFeed(feed);
                return subscribe(feed.peer, feed.binding, feed.committedEntry);
              });
        yield* hostRequest(() => resetFeed(turn, replacement, now));
        yield* hostRequest(() => settleIfIdle(turn, replacement, now));
        return;
      }
      if (
        frame.cursor.epoch !== feed.peer.epoch ||
        frame.binding.conversationId !== feed.binding.conversationId ||
        frame.binding.storageId !== feed.binding.storageId
      )
        return;
      if (!turn.projector.accepted) return;
      emit(turn.projector.apply(frame, now));
      feed.committedEntry = Math.max(feed.committedEntry, frame.committedEntry);
      if (frame.body.type === "commit" || frame.body.type === "tasks") {
        yield* hostRequest(() => followOwnedChildren(turn, now));
        if (feed.binding.conversationId === current?.binding.conversationId) {
          yield* hostRequest(() => settleIfIdle(turn, feed, now));
        }
      }
    });

    yield* Stream.fromQueue(inbox).pipe(
      Stream.runForEach((incoming) =>
        lane.withPermits(1)(
          DateTime.now.pipe(
            Effect.flatMap((now) => follow(incoming, now)),
            Effect.catch(() =>
              Effect.sync(() => {
                // The host may still own admitted work. Never close the T3 consumer on transport loss.
                if (active !== undefined && !active.projector.terminal) active.uncertain = true;
              }),
            ),
          ),
        ),
      ),
      Effect.forkScoped,
    );

    async function releaseCurrent() {
      const resource = current;
      current = undefined;
      await Promise.allSettled(
        [...feeds.values()].map(async (feed) => {
          await closeFeed(feed);
          if (
            resource !== undefined &&
            feed.binding.conversationId !== resource.binding.conversationId &&
            !feed.peer.isClosed()
          ) {
            await feed.peer.request({ method: "release", body: { binding: feed.binding } });
          }
        }),
      );
      if (resource !== undefined && !resource.peer.isClosed()) {
        await resource.peer.request({ method: "release", body: { binding: resource.binding } });
      }
    }
    yield* Effect.addFinalizer(() =>
      lane.withPermits(1)(
        Effect.sync(() => {
          closing = true;
        }).pipe(
          Effect.andThen(hostRequest(releaseCurrent)),
          Effect.ignore,
          Effect.ensuring(Queue.shutdown(events)),
        ),
      ),
    );

    const useBinding = Effect.fn("PiDurable.useBinding")(function* (input: {
      readonly threadId: ThreadId;
      readonly previous?: OrchestrationV2ProviderThread;
      readonly nativeId?: string;
      readonly allowCreate: boolean;
      readonly now: DateTime.Utc;
    }) {
      const { previous, nativeId, threadId, now } = input;
      if (
        threadId !== open.threadId ||
        (previous !== undefined && previous.providerInstanceId !== instanceId)
      )
        return yield* new HostError({ code: "identity-mismatch" });
      if (nativeId === undefined && !input.allowCreate)
        return yield* new HostError({ code: "binding-missing" });
      if (
        current !== undefined &&
        (nativeId ?? (input.allowCreate ? nativeBindingId(current.binding) : null)) ===
          nativeBindingId(current.binding) &&
        !current.peer.isClosed()
      ) {
        if (active?.uncertain) return yield* new HostError({ code: "resume-required" });
        return current.thread;
      }
      if (
        active !== undefined &&
        (!active.projector.terminal || active.projector.pendingChildren)
      ) {
        return yield* new HostError({ code: "resume-required" });
      }
      yield* hostRequest(releaseCurrent);
      const peer = yield* services.peer();
      const binding = nativeId === undefined ? undefined : parseNativeBindingId(nativeId);
      if (nativeId !== undefined && binding === undefined)
        return yield* new HostError({ code: "binding-missing" });
      const opened = yield* hostRequest(async () =>
        binding === undefined
          ? peer.request({
              method: "create",
              body: { storageId: (createdStorageId ??= NodeCrypto.randomUUID()) },
            })
          : peer.request({ method: "open", body: { binding } }),
      );
      const scope = {
        driver,
        providerInstanceId: instanceId,
        nativeThreadId: opened.nativeThreadId,
      };
      const thread: OrchestrationV2ProviderThread = {
        ...previous,
        id: previous?.id ?? projection.derive.providerThread(scope),
        driver,
        providerInstanceId: instanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: previous?.ownerNodeId ?? null,
        nativeThreadRef: nativeRef(opened.nativeThreadId),
        nativeConversationHeadRef: previous?.nativeConversationHeadRef ?? null,
        status: "idle",
        firstRunOrdinal: previous?.firstRunOrdinal ?? null,
        lastRunOrdinal: previous?.lastRunOrdinal ?? null,
        handoffIds: previous?.handoffIds ?? [],
        forkedFrom: previous?.forkedFrom ?? null,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      };
      const inspected = yield* Effect.result(
        hostRequest(() => peer.request({ method: "inspect", body: { binding: opened.binding } })),
      );
      if (inspected._tag === "Failure" || !isIdle(inspected.success.inspection)) {
        yield* hostRequest(() =>
          peer.request({ method: "release", body: { binding: opened.binding } }),
        ).pipe(Effect.ignore);
        return yield* inspected._tag === "Failure"
          ? inspected.failure
          : new HostError({ code: "resume-required" });
      }
      current = { peer, binding: opened.binding, thread };
      createdStorageId = undefined;
      return thread;
    });

    const ensureThread: Core.ProviderAdapterV2SessionRuntime["ensureThread"] = Effect.fn(
      "PiDurable.ensureThread",
    )(
      function* (input) {
        if (input.forceNewNativeThread && current !== undefined) {
          if (
            active !== undefined &&
            (!active.projector.terminal || active.projector.pendingChildren)
          ) {
            return yield* new HostError({ code: "resume-required" });
          }
          yield* hostRequest(releaseCurrent);
        }
        const nativeId = input.forceNewNativeThread
          ? undefined
          : (input.existingProviderThread?.nativeThreadRef?.nativeId ?? open.initialNativeThreadId);
        return yield* useBinding({
          threadId: input.threadId,
          allowCreate: true,
          now: yield* DateTime.now,
          ...(input.existingProviderThread === undefined
            ? {}
            : { previous: input.existingProviderThread }),
          ...(nativeId === undefined ? {} : { nativeId }),
        });
      },
      (operation, input) =>
        lane
          .withPermits(1)(operation)
          .pipe(
            Effect.mapError(
              (cause) =>
                new core.ProviderAdapterEnsureThreadError({
                  driver,
                  threadId: input.threadId,
                  cause,
                }),
            ),
          ),
    );

    const resumeThread: Core.ProviderAdapterV2SessionRuntime["resumeThread"] = Effect.fn(
      "PiDurable.resumeThread",
    )(
      function* (input) {
        const nativeId = input.providerThread.nativeThreadRef?.nativeId;
        return yield* useBinding({
          threadId: input.threadId ?? open.threadId,
          previous: input.providerThread,
          ...(nativeId == null ? {} : { nativeId }),
          allowCreate: false,
          now: yield* DateTime.now,
        });
      },
      (operation, { providerThread }) =>
        lane
          .withPermits(1)(operation)
          .pipe(
            Effect.mapError((cause) => {
              const error = new core.ProviderAdapterResumeThreadError({
                driver,
                providerSessionId,
                providerThreadId: providerThread.id,
                cause,
              });
              return new core.ProviderAdapterThreadInUseError({
                driver,
                providerThreadId: providerThread.id,
                detail: error.message,
                cause,
              });
            }),
          ),
    );

    const startTurn: Core.ProviderAdapterV2SessionRuntime["startTurn"] = Effect.fn(
      "PiDurable.startTurn",
    )(
      function* (turn) {
        const resource = current;
        const deliveryId = turn.deliveryRequestId;
        const model = resolveModel(turn.modelSelection);
        if (
          resource === undefined ||
          resource.thread.id !== turn.providerThread.id ||
          resource.thread.nativeThreadRef?.nativeId !==
            turn.providerThread.nativeThreadRef?.nativeId ||
          turn.modelSelection.instanceId !== instanceId ||
          turn.resume ||
          turn.restartContinuationOfRunId !== undefined ||
          turn.runtimePolicy.runtimeMode !== "full-access" ||
          turn.runtimePolicy.interactionMode !== "default" ||
          turn.message.attachments.length ||
          deliveryId === undefined ||
          model === undefined
        ) {
          return yield* new HostError({ code: "unsupported-operation" });
        }
        const native = nativeTurn(
          {
            instanceId,
            binding: resource.binding,
            runId: turn.runId,
            attemptId: turn.attemptId,
            deliveryId,
          },
          projection.derive,
        );
        const input: PiDurableInput = {
          mode: "start",
          model,
          text: turn.message.text,
          identity: {
            deliveryId,
            runId: turn.runId,
            attemptId: turn.attemptId,
            providerTurnId: native.id,
            messageId: turn.message.messageId,
          },
        };
        if (!validInput(input)) return yield* new HostError({ code: "frame-limit" });
        if (active?.input.identity.deliveryId === deliveryId && active.projector.accepted) {
          if (
            !matches(active.input.identity, input.identity) ||
            active.input.text !== input.text ||
            active.input.model?.provider !== model.provider ||
            active.input.model.modelId !== model.modelId
          ) {
            return yield* new HostError({ code: "admission-conflict" });
          }
          if (!active.uncertain) return;
        }
        if (
          active !== undefined &&
          (!active.projector.terminal || active.projector.pendingChildren)
        ) {
          return yield* active.uncertain
            ? unknown(turn.providerThread)
            : new HostError({ code: "session-busy" });
        }
        const now = yield* DateTime.now;
        let feed =
          feeds.get(resource.binding.conversationId) ??
          (yield* hostRequest(() => subscribe(resource.peer, resource.binding)));
        const pending: PendingTurn = {
          input,
          turn,
          uncertain: false,
          projector: makeNativeStateProjector(
            {
              appThread: turn.appThread,
              binding: resource.binding,
              identity: input.identity,
              nativeTurnId: native.nativeTurnId,
              rootNodeId: turn.rootNodeId,
              modelSelection: turn.modelSelection,
              providerThread: turn.providerThread,
              runOrdinal: turn.runOrdinal,
              providerTurnOrdinal: turn.providerTurnOrdinal,
              startedAt: now,
            },
            projection,
          ),
        };
        active = pending;
        const submit = () =>
          hostRequest(() =>
            feed.peer.request({ method: "submit", body: { binding: resource.binding, input } }),
          );
        const reply = yield* Effect.result(submit());
        let receipt: SubmitReply["receipt"];
        if (reply._tag === "Success") {
          receipt = reply.success.receipt;
        } else if (definiteRefusal(reply.failure)) {
          active = undefined;
          return yield* reply.failure;
        } else {
          pending.uncertain = true;
          const recovered = yield* Effect.result(
            Effect.gen(function* () {
              if (feed.peer.isClosed()) feed = yield* reconnect(feed);
              const found = yield* hostRequest(() =>
                feed.peer.request({
                  method: "lookup-admission",
                  body: { binding: resource.binding, deliveryId },
                }),
              );
              return found.receipt ?? (yield* submit()).receipt;
            }),
          );
          if (recovered._tag === "Failure") return yield* unknown(turn.providerThread);
          receipt = recovered.success;
        }
        if (!matches(input.identity, receipt.identity) || receipt.mode !== input.mode) {
          pending.uncertain = true;
          return yield* unknown(turn.providerThread);
        }
        emit(pending.projector.admit(receipt, now));
        pending.uncertain = false;
        const caughtUp = yield* Effect.result(
          hostRequest(async () => {
            feed.committedEntry = Math.min(feed.committedEntry, receipt.afterEntry);
            await resetFeed(pending, feed, now);
            await settleIfIdle(pending, feed, now);
          }),
        );
        if (caughtUp._tag === "Failure") {
          pending.uncertain = true;
          return yield* unknown(turn.providerThread);
        }
      },
      (operation, turn) =>
        lane
          .withPermits(1)(operation)
          .pipe(
            Effect.mapError((cause) =>
              isHostError(cause)
                ? new core.ProviderAdapterTurnStartError({
                    driver,
                    threadId: turn.threadId,
                    runId: turn.runId,
                    providerThreadId: turn.providerThread.id,
                    cause,
                  })
                : cause,
            ),
          ),
    );

    const readThreadSnapshot: Core.ProviderAdapterV2SessionRuntime["readThreadSnapshot"] =
      Effect.fn("PiDurable.readThreadSnapshot")(
        function* ({ providerThread }) {
          const resource = current;
          if (
            resource === undefined ||
            resource.thread.id !== providerThread.id ||
            providerThread.nativeThreadRef?.nativeId !== nativeBindingId(resource.binding) ||
            (active !== undefined && !active.projector.terminal)
          )
            return yield* new HostError({ code: "binding-missing" });
          const { inspection } = yield* hostRequest(() =>
            resource.peer.request({ method: "inspect", body: { binding: resource.binding } }),
          );
          if (!isIdle(inspection)) return yield* new HostError({ code: "resume-required" });
          const now = yield* DateTime.now;
          const messages: OrchestrationV2ConversationMessage[] = [];
          const reasoningMessageIds: MessageId[] = [];
          let identity: PiDurableDeliveryIdentity | undefined;
          let position = 0;
          yield* hostRequest(() =>
            scanHistory(resource.peer, resource.binding, 0, undefined, (rows) => {
              for (const row of rows) {
                if (row.conversationId !== resource.binding.conversationId) continue;
                if (row.kind === "user" && row.identity !== undefined) {
                  if (row.identity.providerTurnId !== identity?.providerTurnId) position = 0;
                  identity = row.identity;
                }
                if (row.kind !== "assistant" || identity === undefined) continue;
                const ordinal = position++;
                if (row.stopReason === "error" || row.stopReason === "aborted") continue;
                const native = nativeTurn(
                  {
                    instanceId,
                    binding: resource.binding,
                    runId: RunId.make(identity.runId),
                    attemptId: RunAttemptId.make(identity.attemptId),
                    deliveryId: identity.deliveryId,
                  },
                  projection.derive,
                );
                for (const channel of ["text", "thinking"] as const) {
                  const text = row.blocks
                    .flatMap((block) => (block.type === channel ? [block.text] : []))
                    .join("");
                  if (text === "") continue;
                  const id = projection.derive.messageFromProviderItem({
                    driver,
                    nativeItemId: nativeItemKey(
                      native.nativeTurnId,
                      resource.binding.conversationId,
                      "assistant",
                      ordinal,
                      channel,
                    ),
                  });
                  messages.push({
                    id,
                    threadId: open.threadId,
                    role: "assistant",
                    text,
                    streaming: false,
                    attachments: [],
                    runId: RunId.make(identity.runId),
                    nodeId: null,
                    createdBy: "agent",
                    creationSource: "provider",
                    createdAt: now,
                    updatedAt: now,
                  });
                  if (channel === "thinking") reasoningMessageIds.push(id);
                }
              }
            }),
          );
          return {
            providerThread: resource.thread,
            providerTurns: [],
            messages,
            reasoningMessageIds,
            runtimeRequests: [],
          };
        },
        (operation, { providerThread }) =>
          lane
            .withPermits(1)(operation)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new core.ProviderAdapterReadThreadSnapshotError({
                    driver,
                    providerThreadId: providerThread.id,
                    cause,
                  }),
              ),
            ),
      );

    return {
      instanceId,
      driver,
      providerSessionId,
      providerSession: {
        id: providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd,
        model: open.modelSelection.model,
        capabilities,
        createdAt: startedAt,
        updatedAt: startedAt,
        lastError: null,
      },
      canResumeAfterRestart: true,
      events: Stream.fromQueue(events),
      ensureThread,
      resumeThread,
      startTurn,
      readThreadSnapshot,
      hasPendingBackgroundWork: Effect.sync(
        () => active?.uncertain === true || active?.projector.pendingChildren === true,
      ),
      steerTurn: ({ providerThread }) =>
        Effect.fail(
          new core.ProviderAdapterSteerRunUnsupportedError({
            driver,
            providerThreadId: providerThread.id,
          }),
        ),
      interruptTurn: ({ providerThread, providerTurnId }) =>
        Effect.fail(
          new core.ProviderAdapterInterruptError({
            driver,
            providerThreadId: providerThread.id,
            providerTurnId,
          }),
        ),
      respondToRuntimeRequest: ({ requestId }) =>
        Effect.fail(new core.ProviderAdapterRuntimeRequestResponseError({ driver, requestId })),
      rollbackThread: ({ providerThread }) =>
        Effect.fail(
          new core.ProviderAdapterRollbackThreadError({
            driver,
            providerThreadId: providerThread.id,
          }),
        ),
      forkThread: ({ sourceProviderThread }) =>
        Effect.fail(
          new core.ProviderAdapterForkThreadError({
            driver,
            providerThreadId: sourceProviderThread.id,
          }),
        ),
    } satisfies Core.ProviderAdapterV2SessionRuntime;
  }),
  { capabilities },
);
