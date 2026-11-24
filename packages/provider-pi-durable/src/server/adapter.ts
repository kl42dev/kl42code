// @effect-diagnostics nodeBuiltinImport:off -- storage IDs, subscription IDs and admission digests are generated locally.
import * as NodeCrypto from "node:crypto";
import {
  MessageId,
  RunId,
  RunAttemptId,
  type ChatImageAttachment,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type ProviderInstanceId,
  type ProviderTurnId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import {
  PiDurableInput,
  type PiDurableBinding,
  type PiDurableDeliveryIdentity,
  type PiDurableExecution,
  type PiDurableExecutionPolicy,
  type PiDurableFeedCursor,
  type PiDurableFeedFrame,
  type PiDurableHistoryEntry,
  type PiDurableSessionCommand,
  type PiDurableSessionResult,
  type PiDurableSteerSeal,
} from "@t3tools/contracts/piDurableHost";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type {
  PiDurableDeliveryProof,
  PiDurableRecoveryOwner,
  PiDurableUnitBoundary,
} from "@t3tools/contracts/piDurableHost";
import { CURRENT_RUN_ONLY_FEATURE, DURABLE_DELIVERY_FEATURE } from "../protocol/session.ts";
import type * as Core from "../../../provider-core/src/server/ProviderAdapter.ts";
import { admissionFingerprint, maintenanceFingerprint } from "../protocol/admissionFingerprint.ts";
import { HostError, isHostError } from "../protocol/management.ts";
import { MANAGEMENT_TIMEOUT_MS } from "../protocol/peer.ts";
import type { PiDurablePeer } from "./hostPeer.ts";
import {
  PI_DURABLE_DRIVER as driver,
  nativeBindingId,
  nativeItemKey,
  nativeRef,
  nativeTurn,
  parseNativeBindingId,
} from "./nativeIds.ts";
import {
  makeNativeStateProjector,
  type NativeProjectionServices,
  type StagedToolImages,
} from "./projectNativeState.ts";

export const piDurableCapabilities = {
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
    supportsInterrupt: true,
    supportsActiveSteering: true,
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
type SubmitBody = Extract<PiDurableSessionCommand, { method: "submit" }>["body"];

function supportsLinkedStart(
  peer: PiDurablePeer,
  binding: PiDurableBinding,
  seal: PiDurableSteerSeal,
) {
  return (
    supportsProtectedSteer(peer) &&
    binding.storageId === seal.binding.storageId &&
    binding.conversationId === seal.binding.conversationId
  );
}

function supportsProtectedSteer(peer: PiDurablePeer) {
  const { data } = peer.agreement;
  return data.state === "compatible" && data.version.features.includes(CURRENT_RUN_ONLY_FEATURE);
}
type AdmissionPolicy = Pick<SubmitBody, "modelRevision" | "policy">;
type Subscribe = Extract<PiDurableSessionResult, { method: "subscribe"; status: "snapshot" }>;
type Projector = ReturnType<typeof makeNativeStateProjector>;
type DurableEvent = Core.ProviderAdapterV2PiDurableUnit["events"][number];
type DurableTurn = {
  readonly owner: PiDurableRecoveryOwner;
  readonly cursor: Map<number, PiDurableUnitBoundary["to"]>;
  readonly knownChildren: Set<number>;
  blocked?: true;
};
type PendingTurn = {
  readonly projector: Projector;
  readonly input: PiDurableInput;
  readonly turn: Core.ProviderAdapterV2TurnInput;
  readonly compact: boolean;
  readonly durable?: DurableTurn;
  readonly fingerprint: string;
  readonly settled: Deferred.Deferred<void>;
  readonly drained: Deferred.Deferred<void>;
  readonly admissionPolicy?: AdmissionPolicy;
  uncertain: boolean;
  unresolvedSteerId?: string;
  maintenanceTask?: number;
};
type Feed = {
  readonly binding: PiDurableBinding;
  readonly peer: PiDurablePeer;
  readonly id: string;
  readonly detach: () => void;
  snapshot?: Subscribe;
  committedEntry: number;
  nativeSequence?: number;
  dropped: boolean;
};
type Incoming = { readonly feed: Feed; readonly frame?: PiDurableFeedFrame };

interface BindingPolicy {
  readonly runtimePolicy: Core.ProviderAdapterV2RuntimePolicy;
  readonly threadId: ThreadId;
  readonly binding?: PiDurableBinding;
}

interface CodingIntegration {
  readonly updatePolicy: (
    peer: PiDurablePeer,
    binding: PiDurableBinding,
    policy: PiDurableExecutionPolicy,
  ) => Effect.Effect<void, HostError>;
  readonly prepareBinding: (
    peer: PiDurablePeer,
    input: BindingPolicy,
  ) => Effect.Effect<PiDurableExecution, HostError>;
  readonly withModelConfig: <A>(
    peer: PiDurablePeer,
    input: BindingPolicy,
    use: (revision: string, execution: PiDurableExecution) => Effect.Effect<A, HostError>,
  ) => Effect.Effect<A, HostError>;
  readonly prepareAttachments: (
    message: Core.ProviderAdapterV2TurnMessage,
  ) => Effect.Effect<Pick<PiDurableInput, "text" | "attachments">, HostError>;
  readonly stageInstructions: (
    peer: PiDurablePeer,
    binding: PiDurableBinding,
    turn: Core.ProviderAdapterV2TurnInput,
    cwd: string,
  ) => Effect.Effect<string, HostError>;
  readonly stageToolImage: (
    peer: PiDurablePeer,
    input: {
      threadId: ThreadId;
      binding: PiDurableBinding;
      entryId: number;
      imageIndex: number;
      beforeStage?: (attachmentId: ChatImageAttachment["id"]) => Promise<void>;
    },
  ) => Promise<ChatImageAttachment>;
}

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
    | "ProviderAdapterSteerDeclinedError"
    | "ProviderAdapterSteerRunError"
    | "ProviderAdapterInterruptTimeoutError"
    | "ProviderAdapterInterruptError"
    | "ProviderAdapterRuntimeRequestResponseError"
    | "ProviderAdapterRollbackThreadError"
    | "ProviderAdapterForkThreadError"
  >;
  readonly projection: NativeProjectionServices;
  readonly instanceId: ProviderInstanceId;
  readonly peer: (expectedEpoch?: string) => Effect.Effect<PiDurablePeer, HostError>;
  readonly resolveModel: (model: ModelSelection) => PiDurableInput["model"];
  readonly coding?: CodingIntegration;
}

const validInput = Schema.is(PiDurableInput);

function attachedMessageDigest({ text, attachments }: Core.ProviderAdapterV2TurnMessage) {
  if (attachments.length === 0) return;
  return NodeCrypto.createHash("sha256")
    .update(stableStringify([text, attachments]))
    .digest("hex");
}

const definiteRefusals = new Set<HostError["code"]>([
  "session-busy",
  "model-unavailable",
  "resume-required",
  "admission-conflict",
  "replacement-blocked",
  "binding-missing",
  "frame-limit",
  "credential-unavailable",
  "model-config-busy",
  "stale-model-config",
  "unsupported-runtime-mode",
  "attachment-missing",
  "attachment-unsupported",
  "attachment-too-large",
  "image-runtime-unavailable",
  "instruction-unavailable",
]);
const definiteRefusal = (cause: unknown) => isHostError(cause) && definiteRefusals.has(cause.code);
const isIdle = (inspection: Extract<PiDurableSessionResult, { method: "inspect" }>["inspection"]) =>
  !inspection.truncated && inspection.tasks.length === 0 && inspection.submissions.length === 0;
const hostError = (cause: unknown) =>
  isHostError(cause) ? cause : new HostError({ code: "session-failed" });

function permissionDigest(
  policy: Core.ProviderAdapterV2RuntimePolicy,
  execution?: PiDurableExecution,
) {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify([policy.runtimeMode, policy.interactionMode, execution?.policy ?? null]))
    .digest("hex");
}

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
  visit: (
    entries: ReadonlyArray<PiDurableHistoryEntry>,
    after: number,
    scannedThrough: number,
  ) => void | Promise<void>,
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
    through ??= page.barrier;
    const scannedThrough = Math.min(page.next ?? page.barrier, through);
    if (scannedThrough < cursor) throw new HostError({ code: "invalid-frame" });
    await visit(
      page.rows.map(({ entry }) => entry),
      cursor,
      scannedThrough,
    );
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
    const { core, instanceId, projection, resolveModel, coding } = services;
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
    const overflowedFeeds = new Set<Feed>();
    let current:
      | {
          binding: PiDurableBinding;
          thread: OrchestrationV2ProviderThread;
          peer: PiDurablePeer;
          execution?: PiDurableExecution;
        }
      | undefined;
    let createdStorageId: string | undefined;
    let pendingAck: { readonly peer: PiDurablePeer; readonly cancel: () => void } | undefined;
    let active: PendingTurn | undefined;
    const protectedSteers = new Map<string, Core.ProviderAdapterV2PiDurableSteerDelivery>();
    let closing = false;
    let policyRestricted = false;
    const tightenRuntimeMode = Effect.fn("PiDurable.tightenRuntimeMode")(function* (
      mode: RuntimeMode,
    ) {
      if (coding === undefined || mode === "full-access") return;
      policyRestricted = true;
      const resource = current;
      if (resource === undefined) return;
      yield* coding
        .updatePolicy(resource.peer, resource.binding, {
          runtimeMode: mode,
          interactionMode: "default",
          fullAccessOptIn: false,
        })
        .pipe(
          Effect.catch((cause) =>
            cause.code === "unsupported-runtime-mode"
              ? Effect.void
              : Effect.fail(
                  new core.ProviderAdapterEnsureThreadError({
                    driver,
                    threadId: open.threadId,
                    cause,
                  }),
                ),
          ),
        );
    });
    const emit = (rows: ReadonlyArray<Core.ProviderAdapterV2Event>) => {
      for (const row of rows) Queue.offerUnsafe(events, row);
    };

    function recoveryOwner(peer: PiDurablePeer): PiDurableRecoveryOwner | undefined {
      const { data } = peer.agreement;
      return peer.generation !== undefined &&
        data.state === "compatible" &&
        data.version.features.includes(DURABLE_DELIVERY_FEATURE)
        ? { epoch: peer.epoch, controllerGeneration: peer.generation }
        : undefined;
    }

    async function emitUnit(
      turn: PendingTurn,
      feed: Feed,
      sourceId: string,
      rawEntry: number,
      facts: unknown,
      rows: ReadonlyArray<DurableEvent>,
      {
        nativeCursor,
        ...factsForCommit
      }: Pick<Core.ProviderAdapterV2PiDurableUnit, "proof" | "waits" | "attachmentIds"> & {
        nativeCursor?: PiDurableFeedCursor;
      } = {},
    ) {
      const durable = turn.durable;
      if (durable === undefined) {
        emit(rows);
        return;
      }
      if (durable.blocked === true) throw new HostError({ code: "resume-required" });
      if (closing || feed.peer.isClosed()) throw new HostError({ code: "closed" });
      const owner = recoveryOwner(feed.peer);
      if (
        owner?.epoch !== durable.owner.epoch ||
        owner.controllerGeneration !== durable.owner.controllerGeneration
      ) {
        throw new HostError({ code: "resume-required" });
      }
      const conversation = feed.binding.conversationId;
      const from = durable.cursor.get(conversation) ?? null;
      const to = {
        token: sourceId,
        rawEntry: Math.max(from?.rawEntry ?? 0, rawEntry),
        revision: (from?.revision ?? 0) + 1,
      };
      const ownedConversations = turn.projector.childOwners
        .filter(
          ({ ownerConversationId, conversationId }) =>
            ownerConversationId === conversation && !durable.knownChildren.has(conversationId),
        )
        .map(({ conversationId }) => conversationId);
      const ack = Promise.withResolvers<"committed" | "duplicate" | "conflict">();
      const source = nativeCursor === undefined ? facts : [nativeCursor, rawEntry, facts];
      const digest = NodeCrypto.createHash("sha256").update(stableStringify(source)).digest("hex");
      const unit = {
        type: "pi_durable.unit",
        threadId: turn.turn.threadId,
        driver,
        runId: turn.turn.runId,
        attemptId: turn.turn.attemptId,
        boundary: {
          version: 1,
          effectId: turn.input.identity.deliveryId,
          binding: feed.binding,
          owner,
          sourceId,
          digest,
          from,
          to,
          ...(nativeCursor === undefined ? {} : { nativeCursor }),
        },
        ...turn.projector.takeDurableAnchors(feed.binding),
        ...(ownedConversations.length === 0 ? {} : { ownedConversations }),
        ...factsForCommit,
        ...(rows.some((row) => row.type === "turn.terminal") ? { terminal: true } : {}),
        events: rows,
        acknowledge: ack.resolve,
      } satisfies Core.ProviderAdapterV2PiDurableUnit;
      const waiting = { peer: feed.peer, cancel: () => ack.resolve("conflict") };
      pendingAck = waiting;
      let committed: Awaited<typeof ack.promise>;
      try {
        if (!Queue.offerUnsafe(events, unit)) throw new HostError({ code: "closed" });
        committed = await ack.promise;
      } finally {
        if (pendingAck === waiting) pendingAck = undefined;
      }
      if (committed === "conflict") {
        durable.blocked = true;
        turn.uncertain = true;
        throw new HostError({ code: "resume-required" });
      }
      if (committed === "duplicate") return;
      durable.cursor.set(conversation, to);
      for (const child of ownedConversations) durable.knownChildren.add(child);
    }

    async function acceptReceipt(
      turn: PendingTurn,
      feed: Feed,
      receipt: SubmitReply["receipt"],
      now: DateTime.Utc,
    ) {
      const proof = {
        version: 1,
        kind: "admission",
        revision: 1,
        binding: feed.binding,
        fingerprint: turn.fingerprint,
        identity: receipt.identity,
        receipt,
      } satisfies PiDurableDeliveryProof;
      await emitUnit(
        turn,
        feed,
        `admission:${receipt.id}`,
        receipt.afterEntry,
        proof,
        turn.projector.admit(receipt, now),
        { proof },
      );
    }

    async function stageToolImages(
      turn: PendingTurn,
      feed: Feed,
      entries: ReadonlyArray<PiDurableHistoryEntry>,
    ) {
      if (coding === undefined) return;
      const target = turn.projector.toolImageTarget(feed.binding);
      if (target === undefined) return;
      const after = Math.max(target.lastEntry, feed.committedEntry);
      let images: Map<number, StagedToolImages> | undefined;
      for (const entry of entries) {
        if (
          entry.kind !== "tool-result" ||
          entry.id <= after ||
          entry.conversationId !== feed.binding.conversationId
        )
          continue;
        const attachments: ChatImageAttachment[] = [];
        const failures: StagedToolImages["failures"][number][] = [];
        for (const block of entry.blocks) {
          if (block.type !== "image" || block.imageIndex === undefined) continue;
          const { imageIndex } = block;
          try {
            attachments.push(
              await coding.stageToolImage(feed.peer, {
                threadId: target.threadId,
                binding: feed.binding,
                entryId: entry.id,
                imageIndex,
                ...(turn.durable === undefined
                  ? {}
                  : {
                      beforeStage: (attachmentId) =>
                        emitUnit(
                          turn,
                          feed,
                          `stage-image:${entry.id}:${imageIndex}`,
                          feed.committedEntry,
                          attachmentId,
                          [],
                          { attachmentIds: [attachmentId] },
                        ),
                    }),
              }),
            );
          } catch (cause) {
            failures.push({ imageIndex, code: hostError(cause).code });
          }
        }
        if (attachments.length > 0 || failures.length > 0) {
          images ??= new Map();
          images.set(entry.id, { attachments, failures });
        }
      }
      return images;
    }

    async function projectEntries(
      turn: PendingTurn,
      feed: Feed,
      entries: ReadonlyArray<PiDurableHistoryEntry>,
      now: DateTime.Utc,
      after: number,
      through: number,
    ) {
      if (
        turn.durable !== undefined &&
        through <= (turn.durable.cursor.get(feed.binding.conversationId)?.rawEntry ?? 0)
      )
        return;
      await emitUnit(
        turn,
        feed,
        `entries:${after}:${through}`,
        through,
        entries,
        turn.projector.entries(
          feed.binding,
          entries,
          now,
          await stageToolImages(turn, feed, entries),
        ),
      );
      feed.committedEntry = Math.max(feed.committedEntry, through);
    }

    async function closeFeed(feed: Feed) {
      if (feeds.get(feed.binding.conversationId) === feed)
        feeds.delete(feed.binding.conversationId);
      overflowedFeeds.delete(feed);
      feed.detach();
      if (!feed.peer.isClosed())
        await feed.peer.request({ method: "unsubscribe", body: { subscriptionId: feed.id } });
    }

    function enqueue(incoming: Incoming) {
      if (Queue.offerUnsafe(inbox, incoming)) return;
      incoming.feed.dropped = true;
      overflowedFeeds.add(incoming.feed);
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
          if (frame.subscriptionId !== id) return;
          if (frame.kind === "resync-required") feed.dropped = true;
          enqueue({ feed, frame });
        }),
      };
      feeds.set(binding.conversationId, feed);
      void peer.closed.then(() => {
        if (pendingAck?.peer === peer) pendingAck.cancel();
        if (!closing && feeds.get(binding.conversationId) === feed) enqueue({ feed });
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
          (entries, after, through) => projectEntries(turn, feed, entries, now, after, through),
        );
      }
      const rows = turn.projector.reset(
        feed.binding,
        snapshot.cursor,
        snapshot.view,
        now,
        snapshot.receipts,
        snapshot.graph,
      );
      await emitUnit(
        turn,
        feed,
        `snapshot:${snapshot.cursor.epoch}:${snapshot.cursor.sequence}`,
        snapshot.committedEntry,
        [snapshot.committedEntry, snapshot.receipts, snapshot.graph],
        rows,
        { nativeCursor: snapshot.cursor },
      );
      feed.nativeSequence = snapshot.cursor.sequence;
      feed.committedEntry = Math.max(feed.committedEntry, snapshot.committedEntry);
      delete feed.snapshot;
    }

    async function settleIfIdle(turn: PendingTurn, feed: Feed, now: DateTime.Utc) {
      if (!turn.projector.readyToSettle || turn.uncertain) return;
      const { inspection } = await feed.peer.request({
        method: "inspect",
        body: { binding: feed.binding },
      });
      if (!isIdle(inspection)) return;
      const rows = turn.projector.settle(now);
      if (rows.length > 0) {
        await emitUnit(
          turn,
          feed,
          "terminal",
          feed.committedEntry,
          turn.projector.receipt ?? null,
          rows,
        );
      }
      if (turn.projector.terminal) {
        Deferred.doneUnsafe(turn.settled, Effect.void);
        if (!turn.projector.pendingChildren) Deferred.doneUnsafe(turn.drained, Effect.void);
      }
    }

    async function followOwnedChildren(turn: PendingTurn, now: DateTime.Utc) {
      const parent = current;
      if (parent === undefined) return;
      const { peer, binding, execution } = parent;
      const owners = new Map(
        turn.projector.childOwners.map((child) => [child.conversationId, child]),
      );
      for (const child of owners.values()) {
        const childBinding = { ...binding, conversationId: child.conversationId };
        const previous = feeds.get(child.conversationId);
        if (previous?.peer === peer && !previous.dropped && !peer.isClosed()) continue;
        if (previous !== undefined) await closeFeed(previous);
        await peer.request({
          method: "open",
          body: { binding: childBinding, ...(execution === undefined ? {} : { execution }) },
        });
        const feed = await subscribe(peer, childBinding, previous?.committedEntry ?? 0);
        await resetFeed(turn, feed, now);
        for (const discovered of turn.projector.childOwners) {
          if (!owners.has(discovered.conversationId))
            owners.set(discovered.conversationId, discovered);
        }
      }
      for (const child of [...owners.values()].reverse()) {
        const feed = feeds.get(child.conversationId);
        if (feed === undefined) continue;
        const childBinding = feed.binding;
        const { inspection: owner } = await peer.request({
          method: "inspect",
          body: {
            binding: { ...binding, conversationId: child.ownerConversationId },
            taskId: child.owner,
          },
        });
        if (owner.taskOutcome === undefined) continue;
        const { inspection } = await peer.request({
          method: "inspect",
          body: { binding: childBinding },
        });
        if (!isIdle(inspection)) continue;
        if (
          turn.projector.childOwners.some(
            ({ ownerConversationId }) => ownerConversationId === child.conversationId,
          )
        )
          continue;
        const childFeed = feed;
        await scanHistory(
          peer,
          childBinding,
          feed.committedEntry,
          undefined,
          (entries, after, through) =>
            projectEntries(turn, childFeed, entries, now, after, through),
        );
        const status = owner.taskOutcome.status;
        await emitUnit(
          turn,
          feed,
          `child-terminal:${child.owner}`,
          feed.committedEntry,
          owner.taskOutcome,
          turn.projector.finishChild(
            child.conversationId,
            status === "completed" ? "completed" : status === "aborted" ? "interrupted" : "failed",
            now,
          ),
        );
        await closeFeed(feed);
        await peer.request({ method: "release", body: { binding: childBinding } });
      }
      if (turn.projector.terminal && !turn.projector.pendingChildren) {
        Deferred.doneUnsafe(turn.drained, Effect.void);
      }
    }

    function unknown(thread: OrchestrationV2ProviderThread) {
      return new core.ProviderAdapterDeliveryUnknownError({ driver, providerThreadId: thread.id });
    }

    const reconnectBinding = Effect.fn("PiDurable.reconnectBinding")(function* (
      binding: PiDurableBinding,
      previous: PiDurablePeer,
    ) {
      const peer = yield* services.peer(previous.epoch);
      if (peer.epoch !== previous.epoch || peer.isClosed())
        return yield* new HostError({ code: "unreachable" });
      const execution = current?.execution;
      yield* hostRequest(() =>
        peer.request({
          method: "open",
          body: { binding, ...(execution === undefined ? {} : { execution }) },
        }),
      );
      if (current?.peer === previous) current = { ...current, peer };
      return peer;
    });

    const reconnect = Effect.fn("PiDurable.reconnect")(function* (feed: Feed) {
      const peer = yield* reconnectBinding(feed.binding, feed.peer);
      feed.detach();
      return yield* hostRequest(() => subscribe(peer, feed.binding, feed.committedEntry));
    });

    const refreshFeed = Effect.fn("PiDurable.refreshFeed")(function* (feed: Feed) {
      if (feed.peer.isClosed()) return yield* reconnect(feed);
      return yield* hostRequest(async () => {
        await closeFeed(feed);
        return subscribe(feed.peer, feed.binding, feed.committedEntry);
      });
    });

    const lookupAdmission = (
      peer: PiDurablePeer,
      binding: PiDurableBinding,
      deliveryId: string,
      fingerprint: string,
    ) =>
      peer.request({
        method: "lookup-admission",
        body: { binding, deliveryId, fingerprint },
      });

    const commitProtectedProof = Effect.fn("PiDurable.commitProtectedProof")(function* (
      input: Core.ProviderAdapterV2PiDurableSteerDelivery,
      owner: PiDurableRecoveryOwner,
      proof: PiDurableDeliveryProof,
    ) {
      if (!matches(input.steer.identity, proof.identity) || proof.fingerprint !== input.fingerprint)
        return yield* new HostError({ code: "invalid-frame" });
      if (!(yield* input.commit(owner, proof)))
        return yield* new HostError({ code: "resume-required" });
      if (proof.kind !== "admission" || proof.receipt.status !== "queued") {
        protectedSteers.delete(input.steer.identity.deliveryId);
      }
    });

    const reconcileProtectedSteers = Effect.fn("PiDurable.reconcileProtectedSteers")(function* (
      feed: Feed,
    ) {
      if (protectedSteers.size === 0 || !supportsProtectedSteer(feed.peer)) return;
      const owner = recoveryOwner(feed.peer);
      if (owner === undefined) return;
      for (const input of protectedSteers.values()) {
        if (nativeBindingId(input.binding) !== nativeBindingId(feed.binding)) continue;
        const { proof } = yield* hostRequest(() =>
          feed.peer.request({
            method: "lookup-protected-steer",
            body: {
              binding: input.binding,
              deliveryId: input.steer.identity.deliveryId,
              fingerprint: input.fingerprint,
            },
          }),
        );
        if (proof !== null) yield* commitProtectedProof(input, owner, proof);
      }
    });

    async function reconcileFeed(turn: PendingTurn, feed: Feed, now: DateTime.Utc) {
      const root = feed.binding.conversationId === current?.binding.conversationId;
      if (!turn.projector.accepted) {
        if (!root || turn.compact) return false;
        const { receipt } = await lookupAdmission(
          feed.peer,
          feed.binding,
          turn.input.identity.deliveryId,
          turn.fingerprint,
        );
        if (receipt === null) return false;
        if (receipt.mode !== turn.input.mode || !matches(receipt.identity, turn.input.identity)) {
          throw new HostError({ code: "invalid-frame" });
        }
        await acceptReceipt(turn, feed, receipt, now);
        feed.committedEntry = Math.min(feed.committedEntry, receipt.afterEntry);
      }
      await resetFeed(turn, feed, now);
      await followOwnedChildren(turn, now);
      if (root) {
        if (turn.unresolvedSteerId === undefined) turn.uncertain = false;
        await reconcileMaintenance(turn, feed, now);
        await settleIfIdle(turn, feed, now);
      }
      return true;
    }

    const follow = Effect.fnUntraced(function* ({ feed, frame }: Incoming, now: DateTime.Utc) {
      if (closing || feeds.get(feed.binding.conversationId) !== feed) return;
      const invalidated =
        frame === undefined ||
        feed.peer.isClosed() ||
        feed.dropped ||
        frame.kind === "resync-required";
      const turn = active;
      if (turn?.durable?.blocked === true) return;
      if (turn === undefined || (turn.projector.terminal && !turn.projector.pendingChildren)) {
        if (invalidated) yield* hostRequest(() => closeFeed(feed));
        return;
      }
      if (invalidated) {
        const replacement = yield* refreshFeed(feed);
        yield* reconcileProtectedSteers(replacement);
        yield* hostRequest(() => reconcileFeed(turn, replacement, now));
        return;
      }
      if (
        frame.cursor.epoch !== feed.peer.epoch ||
        frame.binding.conversationId !== feed.binding.conversationId ||
        frame.binding.storageId !== feed.binding.storageId
      )
        return;
      if (!turn.projector.accepted || (feed.nativeSequence ?? -1) >= frame.cursor.sequence) return;
      const body = frame.body;
      if (body.type === "commit" || body.type === "tasks") yield* reconcileProtectedSteers(feed);
      const images =
        coding !== undefined && body.type === "entries"
          ? yield* Effect.promise(() => stageToolImages(turn, feed, body.entries))
          : undefined;
      const rows =
        body.type === "fixture-wait" && turn.durable !== undefined
          ? turn.projector.fixtureWait(body.wait, providerSessionId, now)
          : turn.projector.apply(frame, now, images);
      if (turn.durable === undefined || body.type !== "view") {
        yield* hostRequest(() =>
          emitUnit(
            turn,
            feed,
            `frame:${frame.cursor.epoch}:${frame.cursor.sequence}`,
            frame.committedEntry,
            body,
            rows,
            {
              nativeCursor: frame.cursor,
              ...(body.type === "fixture-wait" && rows.length > 0 ? { waits: [body.wait] } : {}),
            },
          ),
        );
        feed.committedEntry = Math.max(feed.committedEntry, frame.committedEntry);
      }
      feed.nativeSequence = frame.cursor.sequence;
      if (frame.body.type === "commit" || frame.body.type === "tasks") {
        yield* hostRequest(() => followOwnedChildren(turn, now));
        if (feed.binding.conversationId === current?.binding.conversationId) {
          yield* hostRequest(() => settleIfIdle(turn, feed, now));
        }
      }
    });

    const followIncoming = Effect.fnUntraced(function* (incoming: Incoming, now: DateTime.Utc) {
      if (overflowedFeeds.size > 0) {
        // The full inbox may contain only frames for an already removed subscription.
        const dropped = [...overflowedFeeds];
        for (const feed of dropped) {
          overflowedFeeds.delete(feed);
          yield* follow({ feed }, now);
        }
      }
      yield* follow(incoming, now);
    });

    yield* Stream.fromQueue(inbox).pipe(
      Stream.runForEach((incoming) =>
        lane.withPermits(1)(
          DateTime.now.pipe(
            Effect.flatMap((now) => followIncoming(incoming, now)),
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
      pendingAck?.cancel();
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
      Effect.sync(() => {
        closing = true;
        pendingAck?.cancel();
      }).pipe(
        Effect.andThen(
          lane.withPermits(1)(
            hostRequest(releaseCurrent).pipe(
              Effect.ignore,
              Effect.ensuring(Queue.shutdown(events)),
            ),
          ),
        ),
      ),
    );

    const useBinding = Effect.fn("PiDurable.useBinding")(function* (input: {
      readonly threadId: ThreadId;
      readonly previous?: OrchestrationV2ProviderThread;
      readonly nativeId?: string;
      readonly allowCreate: boolean;
      readonly now: DateTime.Utc;
      readonly runtimePolicy: Core.ProviderAdapterV2RuntimePolicy;
      readonly reservation?: Core.ProviderAdapterV2EnsureThreadInput["piDurableReservation"];
    }) {
      const { previous, nativeId, threadId, now, reservation } = input;
      if (
        threadId !== open.threadId ||
        (previous !== undefined && previous.providerInstanceId !== instanceId)
      )
        return yield* new HostError({ code: "identity-mismatch" });
      if (
        reservation !== undefined &&
        nativeId !== undefined &&
        nativeId !== nativeBindingId(reservation.binding)
      ) {
        return yield* new HostError({ code: "binding-missing" });
      }
      if (nativeId === undefined && !input.allowCreate)
        return yield* new HostError({ code: "binding-missing" });
      if (
        current !== undefined &&
        (reservation === undefined
          ? (nativeId ?? (input.allowCreate ? nativeBindingId(current.binding) : null))
          : nativeBindingId(reservation.binding)) === nativeBindingId(current.binding) &&
        !current.peer.isClosed()
      ) {
        if (coding !== undefined) {
          yield* coding.prepareBinding(current.peer, {
            threadId,
            runtimePolicy: input.runtimePolicy,
            binding: current.binding,
          });
        }
        if (
          active?.uncertain &&
          (active.projector.accepted ||
            active.input.identity.deliveryId !== reservation?.replayEffectId)
        )
          return yield* new HostError({ code: "resume-required" });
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
      if (reservation !== undefined && recoveryOwner(peer) === undefined) {
        return yield* new HostError({ code: "incompatible-data" });
      }
      const binding =
        reservation === undefined
          ? nativeId === undefined
            ? undefined
            : parseNativeBindingId(nativeId)
          : reservation.creation === undefined
            ? reservation.binding
            : undefined;
      if (nativeId !== undefined && binding === undefined)
        return yield* new HostError({ code: "binding-missing" });
      const execution = yield* (
        coding?.prepareBinding(peer, { threadId, runtimePolicy: input.runtimePolicy }) ??
          Effect.undefined
      );
      const executionBody = execution === undefined ? {} : { execution };
      const opened = yield* hostRequest(async () =>
        binding === undefined
          ? peer.request({
              method: "create",
              body: {
                storageId:
                  reservation?.creation?.storageId ??
                  (createdStorageId ??= NodeCrypto.randomUUID()),
                ...(reservation?.creation === undefined
                  ? {}
                  : { creationId: reservation.creation.creationId }),
                ...executionBody,
              },
            })
          : peer.request({ method: "open", body: { binding, ...executionBody } }),
      );
      if (
        reservation !== undefined &&
        nativeBindingId(opened.binding) !== nativeBindingId(reservation.binding)
      ) {
        return yield* new HostError({ code: "identity-mismatch" });
      }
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
        hostRequest(() =>
          peer.request({ method: "inspect", body: { binding: opened.binding, scope: "storage" } }),
        ),
      );
      if (inspected._tag === "Failure" || !isIdle(inspected.success.inspection)) {
        yield* hostRequest(() =>
          peer.request({ method: "release", body: { binding: opened.binding } }),
        ).pipe(Effect.ignore);
        return yield* inspected._tag === "Failure"
          ? inspected.failure
          : new HostError({ code: "resume-required" });
      }
      current = { peer, binding: opened.binding, thread, ...executionBody };
      createdStorageId = undefined;
      return thread;
    });

    const ensureThread: Core.ProviderAdapterV2SessionRuntime["ensureThread"] = Effect.fn(
      "PiDurable.ensureThread",
    )(
      function* (input) {
        const existing =
          input.existingProviderThread?.nativeThreadRef?.nativeId ?? open.initialNativeThreadId;
        if (input.forceNewNativeThread) {
          if (
            active !== undefined &&
            (!active.projector.terminal || active.projector.pendingChildren)
          ) {
            return yield* new HostError({ code: "resume-required" });
          }
          if (current === undefined && existing !== undefined) {
            yield* useBinding({
              threadId: input.threadId,
              nativeId: existing,
              allowCreate: false,
              runtimePolicy: input.runtimePolicy,
              now: yield* DateTime.now,
              ...(input.existingProviderThread === undefined
                ? {}
                : { previous: input.existingProviderThread }),
            });
          }
          yield* hostRequest(releaseCurrent);
        }
        const nativeId = input.forceNewNativeThread ? undefined : existing;
        return yield* useBinding({
          threadId: input.threadId,
          allowCreate: true,
          ...(input.piDurableReservation === undefined
            ? {}
            : { reservation: input.piDurableReservation }),
          runtimePolicy: input.runtimePolicy,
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
          runtimePolicy: input.runtimePolicy ?? open.runtimePolicy,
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

    const deliverInput = Effect.fn("PiDurable.deliverInput")(function* (
      original: Feed,
      body: Omit<SubmitBody, "binding">,
      lookupFirst: boolean,
      knownReceipt?: SubmitReply["receipt"],
      allowResend = true,
      linkedSteerSeal?: PiDurableSteerSeal,
    ) {
      let feed = original;
      const binding = feed.binding;
      const { input, attachedMessageDigest } = body;
      const submit = () =>
        hostRequest(async () => {
          if (linkedSteerSeal === undefined) {
            return feed.peer.request({ method: "submit", body: { binding, ...body } });
          }
          if (!supportsLinkedStart(feed.peer, binding, linkedSteerSeal) || input.mode !== "start") {
            throw new HostError({ code: "incompatible-data" });
          }
          return feed.peer.request({
            method: "submit-linked-start",
            body: {
              ...body,
              binding,
              input: { ...input, mode: "start" },
              steerSeal: linkedSteerSeal,
            },
          });
        });
      const lookup = Effect.gen(function* () {
        if (feed.peer.isClosed()) feed = yield* reconnect(feed);
        return yield* hostRequest(() =>
          lookupAdmission(
            feed.peer,
            binding,
            input.identity.deliveryId,
            admissionFingerprint(instanceId, binding, input, attachedMessageDigest),
          ),
        );
      }).pipe(
        Effect.mapError((cause) =>
          cause.code === "admission-conflict" ? cause : new HostError({ code: "unreachable" }),
        ),
      );
      const lookupThenSubmit = Effect.gen(function* () {
        const { receipt } = yield* lookup;
        if (receipt !== null) return receipt;
        if (!allowResend) return yield* new HostError({ code: "unreachable" });
        return (yield* submit()).receipt;
      });
      let receipt: SubmitReply["receipt"];
      if (knownReceipt !== undefined) {
        receipt = knownReceipt;
      } else if (lookupFirst) {
        receipt = yield* lookupThenSubmit;
      } else {
        const sent = yield* Effect.result(submit());
        if (sent._tag === "Success") receipt = sent.success.receipt;
        else if (definiteRefusal(sent.failure)) return yield* sent.failure;
        else receipt = yield* lookupThenSubmit;
      }
      if (!matches(receipt.identity, input.identity) || receipt.mode !== input.mode) {
        return yield* new HostError({ code: "invalid-frame" });
      }
      return { receipt, feed, afterEntry: receipt.afterEntry };
    });

    const admitMaintenance = Effect.fn("PiDurable.admitMaintenance")(function* (
      original: Feed,
      identity: PiDurableDeliveryIdentity,
      model: NonNullable<PiDurableInput["model"]>,
      admissionPolicy?: AdmissionPolicy,
      protectedDelivery = false,
    ) {
      let feed = original;
      const send = () =>
        hostRequest(() =>
          feed.peer.request({
            method: "compact",
            body: {
              binding: feed.binding,
              maintenance: { identity, model },
              ...admissionPolicy,
            },
          }),
        );
      const first = yield* Effect.result(send());
      const reply =
        first._tag === "Success"
          ? first.success
          : yield* definiteRefusal(first.failure)
              ? Effect.fail(first.failure)
              : Effect.gen(function* () {
                  if (feed.peer.isClosed()) feed = yield* reconnect(feed);
                  if (!protectedDelivery) return yield* send();
                  const fingerprint = maintenanceFingerprint({ identity, model });
                  const { receipt } = yield* hostRequest(() =>
                    feed.peer.request({
                      method: "lookup-maintenance",
                      body: { binding: feed.binding, deliveryId: identity.deliveryId, fingerprint },
                    }),
                  );
                  if (
                    receipt === null ||
                    receipt.fingerprint !== fingerprint ||
                    !matches(receipt.identity, identity)
                  ) {
                    return yield* new HostError({ code: "unreachable" });
                  }
                  return receipt;
                }).pipe(Effect.mapError(() => new HostError({ code: "unreachable" })));
      if (reply.afterEntry === undefined) return yield* new HostError({ code: "invalid-frame" });
      return { feed, taskId: reply.taskId, afterEntry: reply.afterEntry };
    });

    async function reconcileMaintenance(turn: PendingTurn, feed: Feed, now: DateTime.Utc) {
      if (turn.maintenanceTask === undefined || turn.projector.terminal) return;
      const { inspection } = await feed.peer.request({
        method: "inspect",
        body: { binding: feed.binding, taskId: turn.maintenanceTask },
      });
      if (inspection.taskOutcome === undefined || !isIdle(inspection)) return;
      await scanHistory(
        feed.peer,
        feed.binding,
        feed.committedEntry,
        undefined,
        (entries, after, through) => projectEntries(turn, feed, entries, now, after, through),
      );
      await emitUnit(
        turn,
        feed,
        `maintenance-outcome:${turn.maintenanceTask}`,
        feed.committedEntry,
        [inspection.taskOutcome, inspection.taskSubmission ?? null],
        turn.projector.reconcileTask(
          feed.binding,
          inspection.taskOutcome,
          inspection.taskSubmission,
          now,
        ),
      );
    }

    const steerProtectedTurn = Effect.fn("PiDurable.steerProtectedTurn")(
      function* (input: Core.ProviderAdapterV2PiDurableSteerDelivery) {
        const resource = current;
        const turn = active;
        if (
          resource === undefined ||
          resource.thread.id !== input.providerThread.id ||
          nativeBindingId(resource.binding) !== nativeBindingId(input.binding)
        )
          return yield* unknown(input.providerThread);
        const existing = feeds.get(input.binding.conversationId);
        if (existing === undefined) return yield* unknown(input.providerThread);
        const operation = Effect.gen(function* () {
          const feed =
            existing.peer.isClosed() || existing.dropped ? yield* refreshFeed(existing) : existing;
          const owner = recoveryOwner(feed.peer);
          if (owner === undefined || !supportsProtectedSteer(feed.peer))
            return yield* new HostError({ code: "incompatible-data" });
          if (input.previouslyAuthorized) {
            protectedSteers.set(input.steer.identity.deliveryId, input);
            return yield* reconcileProtectedSteers(feed);
          }
          if (policyRestricted) return yield* new HostError({ code: "unsupported-runtime-mode" });
          const send = Effect.fn("PiDurable.submitProtectedSteer")(function* (
            modelRevision?: string,
          ) {
            if (!(yield* input.authorize(owner))) return;
            protectedSteers.set(input.steer.identity.deliveryId, input);
            const result = yield* Effect.result(
              hostRequest(() =>
                feed.peer.request({
                  method: "submit-protected-steer",
                  body: {
                    binding: input.binding,
                    steer: input.steer,
                    ...turn?.admissionPolicy,
                    ...(modelRevision === undefined ? {} : { modelRevision }),
                  },
                }),
              ),
            );
            if (result._tag === "Success") {
              yield* commitProtectedProof(input, owner, result.success.proof);
            } else {
              const confirmed = feed.peer.isClosed() ? yield* refreshFeed(feed) : feed;
              yield* reconcileProtectedSteers(confirmed);
            }
          });
          if (coding === undefined) return yield* send();
          if (turn === undefined) return yield* new HostError({ code: "resume-required" });
          yield* coding.withModelConfig(
            feed.peer,
            {
              threadId: open.threadId,
              binding: input.binding,
              runtimePolicy: turn.turn.runtimePolicy,
            },
            send,
          );
        });
        yield* operation.pipe(Effect.mapError(() => unknown(input.providerThread)));
      },
      (operation) => lane.withPermits(1)(Effect.uninterruptible(operation)),
    );

    const steerTurn: Core.ProviderAdapterV2SessionRuntime["steerTurn"] = Effect.fn(
      "PiDurable.steerTurn",
    )(
      function* (input) {
        const turn = active;
        const resource = current;
        const target = {
          driver,
          providerThreadId: input.providerThread.id,
          providerTurnId: input.providerTurnId,
        };
        const decline = () => new core.ProviderAdapterSteerDeclinedError(target);
        const deliveryId = input.deliveryRequestId;
        if (
          policyRestricted ||
          resource === undefined ||
          turn === undefined ||
          turn.projector.terminal ||
          turn.projector.turnId !== input.providerTurnId ||
          turn.turn.runId !== input.runId ||
          resource.thread.id !== input.providerThread.id ||
          resource.thread.nativeThreadRef?.nativeId !==
            input.providerThread.nativeThreadRef?.nativeId ||
          turn.maintenanceTask !== undefined ||
          input.message.attachments.length > 0 ||
          (input.modelSelection !== undefined &&
            !modelSelectionsEqual(input.modelSelection, turn.turn.modelSelection))
        )
          return yield* decline();
        if (deliveryId === undefined) return yield* new core.ProviderAdapterSteerRunError(target);
        const retrying = turn.unresolvedSteerId === deliveryId;
        if (turn.uncertain && !retrying) return yield* unknown(input.providerThread);
        const nativeInput: PiDurableInput = {
          mode: "steer",
          text: input.message.text,
          identity: { ...turn.input.identity, deliveryId, messageId: input.message.messageId },
        };
        if (!validInput(nativeInput)) return yield* decline();
        const feed = feeds.get(resource.binding.conversationId);
        if (feed === undefined) return yield* unknown(input.providerThread);
        const send = deliverInput(feed, { input: nativeInput, ...turn.admissionPolicy }, retrying);
        const dispatched =
          coding === undefined || retrying
            ? yield* Effect.result(send)
            : yield* coding
                .withModelConfig(
                  feed.peer,
                  {
                    threadId: input.threadId,
                    binding: feed.binding,
                    runtimePolicy: turn.turn.runtimePolicy,
                  },
                  (revision) =>
                    revision === turn.admissionPolicy?.modelRevision
                      ? Effect.result(send)
                      : Effect.fail(new HostError({ code: "stale-model-config" })),
                )
                .pipe(Effect.mapError(decline));
        if (dispatched._tag === "Failure") {
          if (definiteRefusal(dispatched.failure)) {
            delete turn.unresolvedSteerId;
            turn.uncertain = !turn.projector.accepted;
            const latest = feeds.get(resource.binding.conversationId);
            if (latest !== undefined) {
              const now = yield* DateTime.now;
              yield* hostRequest(async () => {
                await resetFeed(turn, latest, now);
                await settleIfIdle(turn, latest, now);
              }).pipe(
                Effect.catch(() =>
                  Effect.sync(() => {
                    turn.uncertain = true;
                  }),
                ),
              );
            }
            return yield* decline();
          }
          turn.unresolvedSteerId = deliveryId;
          turn.uncertain = true;
          return yield* unknown(input.providerThread);
        }
        const { receipt, feed: confirmed } = dispatched.success;
        const now = yield* DateTime.now;
        emit(turn.projector.admit(receipt, now));
        delete turn.unresolvedSteerId;
        turn.uncertain = false;
        const reconciled = yield* Effect.result(
          hostRequest(async () => {
            await resetFeed(turn, confirmed, now);
            await settleIfIdle(turn, confirmed, now);
          }),
        );
        if (reconciled._tag === "Failure") {
          turn.uncertain = true;
          return yield* unknown(input.providerThread);
        }
      },
      (operation) => lane.withPermits(1)(Effect.uninterruptible(operation)),
    );

    const abort = Effect.fn("PiDurable.abort")(function* (
      turn: PendingTurn,
      thread: OrchestrationV2ProviderThread,
      providerTurnId: ProviderTurnId,
      background: boolean,
    ) {
      const target = { driver, providerThreadId: thread.id, providerTurnId };
      const timeout = () =>
        new core.ProviderAdapterInterruptTimeoutError({
          ...target,
          timeoutMs: MANAGEMENT_TIMEOUT_MS,
        });
      return yield* lane
        .withPermits(1)(
          Effect.gen(function* () {
            const resource = current;
            if (
              active !== turn ||
              resource === undefined ||
              resource.thread.id !== thread.id ||
              resource.thread.nativeThreadRef?.nativeId !== thread.nativeThreadRef?.nativeId
            )
              return false;
            const { binding, peer } = resource;
            const reply = yield* hostRequest(() =>
              peer.request({
                method: "abort",
                body: { binding, deliveryId: turn.input.identity.deliveryId, background },
              }),
            );
            const feed = feeds.get(binding.conversationId);
            if (!turn.projector.accepted && !turn.compact) {
              // A terminal frame may already have passed while admission was unconfirmed.
              const replacement = yield* feed === undefined
                ? hostRequest(() => subscribe(peer, binding))
                : refreshFeed(feed);
              const now = yield* DateTime.now;
              const admitted = yield* hostRequest(() => reconcileFeed(turn, replacement, now));
              if (!admitted) {
                if (reply.confirmed === true)
                  return yield* new HostError({ code: "invalid-frame" });
                active = undefined;
                yield* Deferred.succeed(turn.settled, undefined);
                yield* Deferred.succeed(turn.drained, undefined);
              }
              return true;
            }
            if (reply.confirmed !== true) return false;
            if (turn.uncertain && turn.projector.accepted) {
              delete turn.unresolvedSteerId;
              turn.uncertain = false;
              if (feed !== undefined && !feed.dropped) {
                const now = yield* DateTime.now;
                yield* hostRequest(() => settleIfIdle(turn, feed, now));
              }
            }
            return true;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            cause.code === "timeout"
              ? timeout()
              : new core.ProviderAdapterInterruptError({ ...target, cause }),
          ),
          Effect.flatMap((confirmed) =>
            confirmed
              ? Deferred.await(background ? turn.drained : turn.settled).pipe(Effect.as(true))
              : Effect.succeed(false),
          ),
          Effect.timeoutOrElse({ duration: MANAGEMENT_TIMEOUT_MS, orElse: timeout }),
        );
    });

    const interruptTurn: Core.ProviderAdapterV2SessionRuntime["interruptTurn"] = Effect.fn(
      "PiDurable.interruptTurn",
    )(function* ({ providerThread, providerTurnId, requestRuntimeRestart }) {
      const turn = active;
      if (turn === undefined || turn.projector.turnId !== providerTurnId) return;
      yield* abort(turn, providerThread, providerTurnId, requestRuntimeRestart === true);
    });

    const forceStopTurn: NonNullable<Core.ProviderAdapterV2SessionRuntime["forceStopTurn"]> =
      Effect.fn("PiDurable.forceStopTurn")(function* ({ providerThread, runId, attemptId }) {
        const turn = active;
        if (turn === undefined || turn.turn.runId !== runId || turn.turn.attemptId !== attemptId)
          return false;
        return yield* abort(turn, providerThread, turn.projector.turnId, true);
      });

    const start = Effect.fn("PiDurable.startTurn")(
      function* (turn: Core.ProviderAdapterV2TurnInput, compact: boolean) {
        if (policyRestricted) return yield* new HostError({ code: "unsupported-runtime-mode" });
        const resource = current;
        const deliveryId = turn.deliveryRequestId;
        const model = resolveModel(turn.modelSelection);
        if (model === undefined && turn.piDurableDelivery?.linkedSteerSeal !== undefined) {
          return yield* new HostError({ code: "model-unavailable" });
        }
        if (
          resource === undefined ||
          resource.thread.id !== turn.providerThread.id ||
          resource.thread.nativeThreadRef?.nativeId !==
            turn.providerThread.nativeThreadRef?.nativeId ||
          turn.modelSelection.instanceId !== instanceId ||
          turn.resume ||
          turn.restartContinuationOfRunId !== undefined ||
          (coding === undefined &&
            (turn.runtimePolicy.runtimeMode !== "full-access" ||
              turn.runtimePolicy.interactionMode !== "default")) ||
          ((coding === undefined || compact) && turn.message.attachments.length > 0) ||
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
        const messageDigest =
          turn.piDurableDelivery?.frozen?.attachedMessageDigest ??
          attachedMessageDigest(turn.message);
        const fingerprint = compact
          ? maintenanceFingerprint({ identity: input.identity, model })
          : admissionFingerprint(instanceId, resource.binding, input, messageDigest);
        const frozen = turn.piDurableDelivery?.frozen;
        if (
          frozen !== undefined &&
          (!matches(frozen.input.identity, input.identity) ||
            nativeBindingId(frozen.binding) !== nativeBindingId(resource.binding) ||
            frozen.input.model?.provider !== model.provider ||
            frozen.input.model?.modelId !== model.modelId ||
            frozen.operation !== (compact ? "maintenance" : "start"))
        )
          return yield* new HostError({ code: "admission-conflict" });
        const previous = active;
        if (
          frozen !== undefined &&
          previous?.input.identity.deliveryId === deliveryId &&
          !previous.projector.accepted
        ) {
          active = undefined;
        } else if (previous?.input.identity.deliveryId === deliveryId) {
          if (previous.compact !== compact) {
            return yield* new HostError({ code: "admission-conflict" });
          }
          if (previous.projector.accepted && !compact) {
            const checked = yield* Effect.result(
              (resource.peer.isClosed()
                ? reconnectBinding(resource.binding, resource.peer)
                : Effect.succeed(resource.peer)
              ).pipe(
                Effect.flatMap((peer) =>
                  hostRequest(() =>
                    lookupAdmission(peer, resource.binding, deliveryId, fingerprint),
                  ),
                ),
              ),
            );
            if (checked._tag === "Failure")
              return yield* checked.failure.code === "admission-conflict"
                ? checked.failure
                : unknown(turn.providerThread);
            if (checked.success.receipt === null) return yield* unknown(turn.providerThread);
          }
          if (previous.fingerprint !== fingerprint)
            return yield* new HostError({ code: "admission-conflict" });
          if (previous.projector.accepted && !previous.uncertain) return;
          const now = yield* DateTime.now;
          const existing = feeds.get(resource.binding.conversationId);
          const recovered = yield* Effect.result(
            (existing === undefined
              ? hostRequest(() => subscribe(resource.peer, resource.binding))
              : refreshFeed(existing)
            ).pipe(Effect.flatMap((feed) => hostRequest(() => reconcileFeed(previous, feed, now)))),
          );
          if (recovered._tag === "Success" && recovered.success) return;
          if (recovered._tag === "Failure" && recovered.failure.code === "admission-conflict")
            return yield* recovered.failure;
          previous.uncertain = true;
          return yield* unknown(turn.providerThread);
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
        const existing = feeds.get(resource.binding.conversationId);
        const reusable = existing !== undefined && !existing.dropped && !existing.peer.isClosed();
        if (existing !== undefined && !reusable) {
          yield* hostRequest(() => closeFeed(existing)).pipe(Effect.ignore);
        }
        let feed = reusable
          ? existing
          : yield* hostRequest(() => subscribe(resource.peer, resource.binding));
        const linkedSteerSeal = turn.piDurableDelivery?.linkedSteerSeal;
        if (
          linkedSteerSeal !== undefined &&
          (compact || !supportsLinkedStart(feed.peer, resource.binding, linkedSteerSeal))
        ) {
          return yield* unknown(turn.providerThread);
        }
        const knownReceipt =
          coding === undefined || compact
            ? undefined
            : ((yield* hostRequest(() =>
                lookupAdmission(feed.peer, feed.binding, deliveryId, fingerprint),
              )).receipt ?? undefined);

        // The settings snapshot remains held through the native admission.
        const dispatch = Effect.fnUntraced(function* (
          modelRevision?: string,
          execution?: PiDurableExecution,
        ) {
          let submit: Omit<SubmitBody, "binding"> = { input };
          const admissionPolicy =
            execution === undefined || modelRevision === undefined
              ? undefined
              : { modelRevision, policy: execution.policy };
          if (coding !== undefined && execution !== undefined) {
            yield* hostRequest(() =>
              feed.peer.request({ method: "open", body: { binding: resource.binding, execution } }),
            );
            current = { ...resource, execution };
            if (!compact) {
              const prepared = yield* coding.prepareAttachments(turn.message);
              submit = {
                input: frozen?.input ?? { ...input, ...prepared },
                ...admissionPolicy,
                ...(messageDigest === undefined ? {} : { attachedMessageDigest: messageDigest }),
              };
            }
          }
          if (knownReceipt === undefined && !validInput(submit.input))
            return yield* new HostError({ code: "frame-limit" });
          if (coding !== undefined && execution !== undefined && !compact) {
            const instructionRevision = yield* coding.stageInstructions(
              feed.peer,
              resource.binding,
              turn,
              execution.cwd,
            );
            submit = { ...submit, instructionRevision };
          }
          if (feed.dropped || feed.peer.isClosed()) {
            return yield* new HostError({ code: "unreachable" });
          }
          if (policyRestricted && knownReceipt === undefined) {
            return yield* new HostError({ code: "unsupported-runtime-mode" });
          }
          const durableOwner =
            turn.piDurableDelivery === undefined ? undefined : recoveryOwner(feed.peer);
          if (turn.piDurableDelivery !== undefined) {
            if (durableOwner === undefined || turn.piDurableCheckpointScopeId === undefined) {
              return yield* new HostError({ code: "incompatible-data" });
            }
            yield* turn.piDurableDelivery
              .authorize(durableOwner, {
                version: 1,
                ...(!compact &&
                feed.peer.agreement.data.state === "compatible" &&
                feed.peer.agreement.data.version.features.includes(CURRENT_RUN_ONLY_FEATURE)
                  ? { currentRunOnly: true as const }
                  : {}),
                operation: compact ? "maintenance" : "start",
                binding: resource.binding,
                input: submit.input,
                fingerprint,
                workspace: execution?.cwd ?? cwd,
                checkpointScopeId: turn.piDurableCheckpointScopeId,
                permissionRevision: permissionDigest(turn.runtimePolicy, execution),
                ...(submit.instructionRevision === undefined
                  ? {}
                  : { instructionRevision: submit.instructionRevision }),
                ...(messageDigest === undefined ? {} : { attachedMessageDigest: messageDigest }),
                attachmentIds: turn.message.attachments.map(({ id }) => id),
              })
              .pipe(Effect.mapError(() => new HostError({ code: "resume-required" })));
          }
          const pending: PendingTurn = {
            ...(durableOwner === undefined
              ? {}
              : { durable: { owner: durableOwner, cursor: new Map(), knownChildren: new Set() } }),
            input,
            turn,
            compact,
            fingerprint,
            settled: yield* Deferred.make<void>(),
            drained: yield* Deferred.make<void>(),
            ...(admissionPolicy === undefined ? {} : { admissionPolicy }),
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
          const delivery = yield* Effect.gen(function* () {
            if (compact)
              return yield* admitMaintenance(
                feed,
                input.identity,
                model,
                admissionPolicy,
                durableOwner !== undefined,
              );
            return yield* deliverInput(
              feed,
              submit,
              false,
              knownReceipt,
              durableOwner === undefined,
              linkedSteerSeal,
            );
          }).pipe(Effect.result);
          return { pending, delivery };
        });
        const { pending, delivery } = yield* coding === undefined || knownReceipt !== undefined
          ? dispatch()
          : coding.withModelConfig(
              feed.peer,
              {
                threadId: turn.threadId,
                runtimePolicy: turn.runtimePolicy,
                binding: resource.binding,
              },
              dispatch,
            );
        if (delivery._tag === "Failure") {
          const { code } = delivery.failure;
          if (
            linkedSteerSeal !== undefined &&
            pending.durable !== undefined &&
            (code === "model-unavailable" ||
              code === "stale-model-config" ||
              code === "credential-unavailable")
          ) {
            const park = turn.piDurableDelivery?.parkOnReadinessRefusal;
            if (park !== undefined && !feed.peer.isClosed()) {
              const checked = yield* Effect.result(
                hostRequest(() =>
                  lookupAdmission(feed.peer, feed.binding, input.identity.deliveryId, fingerprint),
                ),
              );
              if (
                checked._tag === "Success" &&
                checked.success.receipt === null &&
                (yield* park(code === "credential-unavailable" ? code : "model-unavailable", {
                  owner: pending.durable.owner,
                  binding: feed.binding,
                  fingerprint,
                }))
              ) {
                active = undefined;
                return yield* delivery.failure;
              }
            }
            pending.uncertain = true;
            return yield* unknown(turn.providerThread);
          }
          if (definiteRefusal(delivery.failure)) {
            if (pending.durable !== undefined) {
              const proof = {
                version: 1,
                kind: "declined",
                revision: 1,
                binding: feed.binding,
                fingerprint,
                identity: input.identity,
                reason: delivery.failure.code,
              } satisfies PiDurableDeliveryProof;
              yield* hostRequest(() =>
                emitUnit(pending, feed, "declined", feed.committedEntry, proof, [], { proof }),
              );
            }
            active = undefined;
            return yield* delivery.failure;
          }
          pending.uncertain = true;
          return yield* unknown(turn.providerThread);
        }
        const admitted = delivery.success;
        feed = admitted.feed;
        const afterEntry = admitted.afterEntry;
        if ("receipt" in admitted) {
          yield* hostRequest(() => acceptReceipt(pending, feed, admitted.receipt, now));
        } else {
          pending.maintenanceTask = admitted.taskId;
          const proof = {
            version: 1,
            kind: "maintenance",
            revision: 1,
            binding: feed.binding,
            fingerprint,
            identity: input.identity,
            taskId: admitted.taskId,
            afterEntry,
          } satisfies PiDurableDeliveryProof;
          yield* hostRequest(() =>
            emitUnit(
              pending,
              feed,
              `maintenance:${admitted.taskId}`,
              afterEntry,
              proof,
              pending.projector.admitMaintenance(admitted.taskId, afterEntry, now),
              { proof },
            ),
          );
        }
        const caughtUp = yield* Effect.result(
          hostRequest(async () => {
            feed.committedEntry = Math.min(feed.committedEntry, afterEntry);
            await reconcileFeed(pending, feed, now);
          }),
        );
        if (caughtUp._tag === "Failure") {
          pending.uncertain = true;
          return yield* unknown(turn.providerThread);
        }
      },
      (operation, turn) =>
        lane
          .withPermits(1)(Effect.uninterruptible(operation))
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
                if (
                  row.kind === "user" &&
                  row.identity !== undefined &&
                  row.identity.providerTurnId !== identity?.providerTurnId
                ) {
                  position = 0;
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

    const deliverPiDurableDecision: NonNullable<
      Core.ProviderAdapterV2SessionRuntime["deliverPiDurableDecision"]
    > = Effect.fn("PiDurable.deliverDecision")(function* ({ wait, decision, authorize }) {
      const resource = current;
      const owner = resource === undefined ? undefined : recoveryOwner(resource.peer);
      if (
        resource === undefined ||
        owner === undefined ||
        nativeBindingId(wait.binding) !== nativeBindingId(resource.binding) ||
        wait.instanceId !== instanceId
      ) {
        return yield* new core.ProviderAdapterRuntimeRequestResponseError({
          driver,
          requestId: wait.requestId,
        });
      }
      const body = { wait, decision };
      const lookup = hostRequest(() => resource.peer.request({ method: "lookup-decision", body }));
      return yield* Effect.gen(function* () {
        const { outcome: prior } = yield* lookup;
        if (prior.kind !== "absent" || !(yield* authorize(owner))) return { owner, outcome: prior };
        const { outcome } = yield* hostRequest(() =>
          resource.peer.request({
            method: "deliver-decision",
            body: { ...body, authorityGeneration: owner.controllerGeneration },
          }),
        ).pipe(Effect.catch(() => lookup));
        return { owner, outcome };
      }).pipe(
        Effect.mapError(
          (cause) =>
            new core.ProviderAdapterRuntimeRequestResponseError({
              driver,
              requestId: wait.requestId,
              cause,
            }),
        ),
      );
    });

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
        capabilities: piDurableCapabilities,
        createdAt: startedAt,
        updatedAt: startedAt,
        lastError: null,
      },
      canResumeAfterRestart: true,
      events: Stream.fromQueue(events),
      ensureThread,
      resumeThread,
      startTurn: (turn) => start(turn, false),
      ...(coding === undefined ? {} : { tightenRuntimeMode }),
      compactThread: (turn) => start(turn, true),
      readThreadSnapshot,
      hasPendingBackgroundWork: Effect.sync(
        () => active?.uncertain === true || active?.projector.pendingChildren === true,
      ),
      steerTurn,
      steerProtectedTurn,
      interruptTurn,
      forceStopTurn,
      deliverPiDurableDecision,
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
  { capabilities: piDurableCapabilities },
);
