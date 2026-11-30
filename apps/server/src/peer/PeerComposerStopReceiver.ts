import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  CommandId,
  NonNegativeInt,
  PEER_COMPOSER_STOP_NAMESPACES,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  ThreadTaskKey,
  ThreadTaskRequestId,
  isRuntimeModeAbove,
  type PeerDelegatedStopReceiptInputV1,
  type PeerDelegatedStopReceiptV1,
  type PeerDelegatedStopRequestV1,
  type ThreadTaskOutcomeV1,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  exceededDispatchModeLimit,
  type DispatchModes,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { matchesPeerAdmissionOwner } from "../orchestration-v2/PeerAdmissionContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { RunStopFence } from "../orchestration-v2/ThreadTaskStopService.ts";
import {
  ThreadTaskStopStore,
  type ThreadTaskStopOperationWithTargets,
} from "../orchestration-v2/ThreadTaskStopStore.ts";
import * as ApplicationEvents from "../persistence/OrchestrationEventStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { allowsRemoteClients } from "../policy/managedLimits.ts";
import { peerComposerStopAvailable } from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";

type ComposerPost = Extract<PeerDelegatedStopRequestV1, { readonly kind: "composer" }>;
type ComposerBinding = Extract<PeerDelegatedStopReceiptInputV1, { readonly kind: "composer" }>;
type VerifyPeer = EnvironmentAuth.EnvironmentAuth["Service"]["verifyPeerBearer"];
type PeerGrant = Effect.Success<ReturnType<VerifyPeer>>;

const METHOD = "composer.stop.receive.v3";
const MAX_WINDOW_MS = 20_000;
const CLOCK_SKEW_MS = 5_000;
const RECEIPT_HORIZON_MS = 7 * 24 * 60 * 60 * 1_000;
export const PEER_COMPOSER_STOP_RECEIVE_TIMEOUT_MS = 15_000;

const receiverNamespace = Buffer.from(
  PEER_COMPOSER_STOP_NAMESPACES.receiverOperation.replaceAll("-", ""),
  "hex",
);
const utf8 = new TextEncoder();
const encodeCanonical = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function uuid5FromDigest(digest: Uint8Array): ThreadTaskRequestId {
  const uuid = digest.subarray(0, 16);
  uuid[6] = (uuid[6]! & 0x0f) | 0x50;
  uuid[8] = (uuid[8]! & 0x3f) | 0x80;
  const hex = Hex.encode(uuid);
  return ThreadTaskRequestId.make(
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
}

const canonicalBinding = (binding: ComposerBinding) => ({
  version: binding.version,
  requestId: binding.requestId,
  destinationEnvironmentId: binding.destinationEnvironmentId,
  parentEnvironmentId: binding.parentEnvironmentId,
  parentThreadId: binding.parentThreadId,
  taskId: binding.taskId,
  childThreadId: binding.childThreadId,
  kind: binding.kind,
  selection: { kind: binding.selection.kind, runId: binding.selection.runId },
});

const ReceiptPayload = Schema.Struct({
  childThreadId: ThreadId,
  authenticatedSessionId: AuthSessionId,
  bindingDigest: Schema.String,
  postDigest: Schema.String,
  disclosureCeiling: Schema.Struct({
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
  }),
  receivedAt: NonNegativeInt,
});
const decodeReceiptPayload = Schema.decodeUnknownOption(Schema.fromJsonString(ReceiptPayload));

class PeerComposerStopError extends Schema.TaggedError<PeerComposerStopError>()(
  "PeerComposerStopError",
  {
    reason: Schema.Literals([
      "not_available",
      "forbidden",
      "invalid_window",
      "expired_window",
      "request_conflict",
      "receipt_expired",
      "receipt_not_found",
      "receiver_timeout",
      "receiver_unavailable",
    ]),
  },
) {}

export class PeerComposerStopReceiver extends Context.Service<
  PeerComposerStopReceiver,
  {
    readonly receive: (input: {
      readonly request: ComposerPost | ComposerBinding;
      readonly receiptOnly: boolean;
      readonly admitted: PeerGrant;
      readonly verify: ReturnType<VerifyPeer>;
      readonly headerLimit: DispatchModes | undefined;
      readonly deadlineNanos: bigint;
    }) => Effect.Effect<PeerDelegatedStopReceiptV1, PeerComposerStopError>;
  }
>()("t3/peer/PeerComposerStopReceiver") {}

const cannotProve = { state: "unsupported", reason: "unproven_binding" } as const;
const phaseUnsupported = { state: "unsupported", reason: "phase_unsupported" } as const;
const staleGeneration = { state: "refused", reason: "stale_generation" } as const;
const forbidden = new PeerComposerStopError({ reason: "forbidden" });
const unavailable = new PeerComposerStopError({ reason: "receiver_unavailable" });
const isReceiverError = Schema.is(PeerComposerStopError);
const toReceiverError = (error: unknown) => (isReceiverError(error) ? error : unavailable);

const narrowModes = (ceiling: DispatchModes, asked: DispatchModes | undefined): DispatchModes =>
  asked === undefined
    ? ceiling
    : {
        runtimeMode:
          exceededDispatchModeLimit(ceiling, asked) === "runtime"
            ? ceiling.runtimeMode
            : asked.runtimeMode,
        interactionMode: ceiling.interactionMode === "plan" ? "plan" : asked.interactionMode,
      };

const make = Effect.gen(function* () {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const settings = yield* ServerSettings.ServerSettingsService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const events = yield* ApplicationEvents.OrchestrationEventStore;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const store = yield* ThreadTaskStopStore;
  const digest = yield* Digest.Digest;
  const linksEnabled = settings.getSettings.pipe(
    Effect.map((current) => current.linkedEnvironmentsEnabled),
    Effect.orElseSucceed(() => false),
  );
  const policyMode = policy.document?.limits?.maxRuntimeMode;
  const sha256 = (value: string) =>
    digest.digest(Digest.sha256, utf8.encode(value)).pipe(Effect.map(Hex.encode));

  const receive: PeerComposerStopReceiver["Service"]["receive"] = Effect.fn(
    "PeerComposerStopReceiver.receive",
  )(function* (input) {
    const { request, admitted, receiptOnly } = input;
    const { sessionId } = admitted;
    const { childThreadId, destinationEnvironmentId, parentEnvironmentId, parentThreadId } =
      request;
    const readGrant = (grant: PeerGrant) => grant.scopes.includes(AuthOrchestrationReadScope);
    if (
      !allowsRemoteClients(policy) ||
      !readGrant(admitted) ||
      destinationEnvironmentId !== (yield* environment.getEnvironmentId)
    ) {
      return yield* forbidden;
    }

    const post = !receiptOnly && "modeLimit" in request ? request : undefined;
    const binding = canonicalBinding(request);
    const bindingDigest = yield* encodeCanonical(binding).pipe(Effect.flatMap(sha256));
    const postDigest =
      post === undefined
        ? undefined
        : yield* encodeCanonical({
            ...binding,
            modeLimit: {
              runtimeMode: post.modeLimit.runtimeMode,
              interactionMode: post.modeLimit.interactionMode,
            },
            issuedAt: post.issuedAt,
            expiresAt: post.expiresAt,
          }).pipe(Effect.flatMap(sha256));
    const canonicalKey = yield* encodeCanonical([
      destinationEnvironmentId,
      sessionId,
      request.requestId,
    ]);
    const operationId = uuid5FromDigest(
      yield* digest.digest(
        Digest.sha1,
        Buffer.concat([receiverNamespace, utf8.encode(canonicalKey)]),
      ),
    );
    const commandId = CommandId.make(`command:composer-stop:${operationId}`);
    const rowKey = ThreadTaskKey.make(yield* sha256(canonicalKey));
    const owner = { sessionId, parentEnvironmentId, parentThreadId };
    const queueGeneration = store.getRunQueueGeneration({
      threadId: childThreadId,
      runId: request.selection.runId,
    });
    const findChild = projections.findThread(childThreadId);
    const findOwnedChild = Effect.gen(function* () {
      const child = yield* findChild;
      if (
        child === null ||
        !matchesPeerAdmissionOwner(child, owner) ||
        isRuntimeModeAbove(child.runtimeMode, policyMode)
      ) {
        return yield* forbidden;
      }
      return child;
    });
    const findEffects = outbox.firstPeerAdmission(childThreadId, request.selection.runId);
    const findRun = projections
      .getThreadRecords(childThreadId, ["runs"], {
        runIds: [request.selection.runId],
      })
      .pipe(Effect.map(({ runs }) => runs.find(({ id }) => id === request.selection.runId)));
    const checkDeadline = Effect.gen(function* () {
      if ((yield* Clock.monotonicTimeNanos) >= input.deadlineNanos) {
        return yield* new PeerComposerStopError({ reason: "receiver_timeout" });
      }
    });
    const checkGate = Effect.gen(function* () {
      if (!(yield* peerComposerStopAvailable)) {
        return yield* new PeerComposerStopError({ reason: "not_available" });
      }
    });
    const verifyGrant = input.verify.pipe(
      Effect.option,
      Effect.map(
        Option.filter((grant: PeerGrant) => grant.sessionId === sessionId && readGrant(grant)),
      ),
    );
    const liveModes = (grant: PeerGrant) =>
      narrowModes(
        {
          runtimeMode: grant.runtimeModeCeiling ?? "approval-required",
          interactionMode: "default",
        },
        input.headerLimit,
      );
    const receipt = (outcome: ThreadTaskOutcomeV1): PeerDelegatedStopReceiptV1 => ({
      version: 1,
      requestId: request.requestId,
      kind: "composer",
      revision: 1,
      outcome,
    });

    let plannedFence: RunStopFence | undefined;
    let disclosureCeiling: DispatchModes | undefined;
    const persist = Effect.fn("PeerComposerStopReceiver.persist")(function* (
      outcome: ThreadTaskOutcomeV1,
    ) {
      yield* checkDeadline;
      if (postDigest === undefined || disclosureCeiling === undefined) return yield* unavailable;
      const now = yield* DateTime.now;
      const inserted = yield* store.insertOperationInTransaction({
        operationId,
        threadId: ThreadId.make(`peer-receive:${childThreadId}`),
        operationKind: "composer",
        selectionKind: "row",
        requestMethod: METHOD,
        destinationEnvironmentId,
        principal: sessionId,
        audience: "linked",
        canonicalRequestDigest: postDigest,
        requestedAt: now,
        targets: [
          {
            ordinal: 0,
            rowKey,
            action: "cancelRemoteDelegateStart",
            targetKind: "sync",
            outcome,
            payloadJson: yield* encodeCanonical({
              childThreadId,
              authenticatedSessionId: sessionId,
              bindingDigest,
              postDigest,
              disclosureCeiling,
              receivedAt: DateTime.toEpochMillis(now),
            } satisfies typeof ReceiptPayload.Type),
          },
        ],
      });
      if (inserted.kind === "exists") {
        return yield* new PeerComposerStopError({ reason: "request_conflict" });
      }
      return receipt(outcome);
    }, Effect.mapError(toReceiverError));

    const replayReceipt = Effect.fn("PeerComposerStopReceiver.replayReceipt")(function* (
      existing: ThreadTaskStopOperationWithTargets,
      grant: PeerGrant,
    ) {
      const target = existing.targets[0];
      const saved = Option.getOrUndefined(decodeReceiptPayload(target?.payloadJson));
      if (
        existing.operation.requestMethod !== METHOD ||
        saved?.authenticatedSessionId !== sessionId ||
        target === undefined
      ) {
        return yield* forbidden;
      }
      const savedChild = yield* projections.findThread(saved.childThreadId);
      const ceiling = liveModes(grant);
      const childModes = savedChild ?? saved.disclosureCeiling;
      const exceeded =
        target.outcome.state === "refused" && target.outcome.reason === "mode_limit"
          ? exceededDispatchModeLimit(ceiling, saved.disclosureCeiling)
          : exceededDispatchModeLimit(narrowModes(ceiling, saved.disclosureCeiling), childModes);
      if (
        (savedChild !== null && savedChild.linkOrigin?.sessionId !== sessionId) ||
        exceeded !== undefined ||
        isRuntimeModeAbove(childModes.runtimeMode, policyMode)
      ) {
        return yield* forbidden;
      }
      const now = yield* Clock.currentTimeMillis;
      if (now >= saved.receivedAt + RECEIPT_HORIZON_MS) {
        return yield* new PeerComposerStopError({ reason: "receipt_expired" });
      }
      if (
        saved.bindingDigest !== bindingDigest ||
        (postDigest !== undefined && saved.postDigest !== postDigest)
      ) {
        return yield* new PeerComposerStopError({ reason: "request_conflict" });
      }
      return receipt(target.outcome);
    });

    yield* checkDeadline;
    yield* checkGate;
    if (!(yield* linksEnabled)) return yield* forbidden;
    const grant = yield* verifyGrant;
    if (Option.isNone(grant)) return yield* forbidden;
    const committed = yield* store.readImmutableOperation(operationId);
    if (Option.isSome(committed)) return yield* replayReceipt(committed.value, grant.value);
    if (post !== undefined && !grant.value.scopes.includes(AuthOrchestrationOperateScope)) {
      return yield* forbidden;
    }
    yield* findOwnedChild;
    if (post === undefined)
      return yield* new PeerComposerStopError({ reason: "receipt_not_found" });

    const beforeMutation = Effect.fn("PeerComposerStopReceiver.beforeMutation")(function* (
      grant: PeerGrant,
    ) {
      yield* checkDeadline;
      const existing = yield* store.getOperationInTransaction(operationId);
      if (Option.isSome(existing)) {
        return { receipt: yield* replayReceipt(existing.value, grant) };
      }
      if (!grant.scopes.includes(AuthOrchestrationOperateScope)) return yield* forbidden;
      const child = yield* findOwnedChild;

      const now = yield* Clock.currentTimeMillis;
      const { issuedAt, expiresAt } = post;
      if (
        issuedAt === undefined ||
        expiresAt === undefined ||
        expiresAt < issuedAt ||
        expiresAt - issuedAt > MAX_WINDOW_MS ||
        issuedAt > now + CLOCK_SKEW_MS
      ) {
        return yield* new PeerComposerStopError({ reason: "invalid_window" });
      }
      if (expiresAt < now - CLOCK_SKEW_MS) {
        return yield* new PeerComposerStopError({ reason: "expired_window" });
      }
      const postCeiling = narrowModes(liveModes(grant), post.modeLimit);
      disclosureCeiling = postCeiling;
      const resolve = Effect.fn("PeerComposerStopReceiver.resolveOutcome")(function* () {
        if (exceededDispatchModeLimit(postCeiling, child) !== undefined)
          return { state: "refused", reason: "mode_limit" } as const;
        if (child.deletedAt !== null)
          return { state: "refused", reason: "thread_deleted" } as const;
        const run = yield* findRun;
        if (run === undefined) return cannotProve;
        const proof = yield* events.provePeerAdmission(run, owner);
        if (proof === "unproven") return cannotProve;
        switch (run.status) {
          case "completed":
          case "failed":
          case "interrupted":
          case "cancelled":
          case "rolled_back":
            return {
              state: "ended",
              terminalStatus: run.status === "rolled_back" ? "cancelled" : run.status,
            } as const;
          case "preparing":
          case "waiting":
          case "running":
            return phaseUnsupported;
          case "queued":
          case "starting":
            break;
        }
        if (proof !== "uninterrupted") return cannotProve;
        const effects = yield* findEffects;
        if (run.status === "queued") {
          if (effects.kind !== "queue") return phaseUnsupported;
          return plannedFence?.kind === "queue" &&
            plannedFence.attemptId === run.activeAttemptId &&
            plannedFence.messageId === run.userMessageId &&
            Option.contains(yield* queueGeneration, plannedFence.queueGeneration)
            ? undefined
            : staleGeneration;
        }
        return effects.kind === "start" &&
          plannedFence?.kind === "initialStart" &&
          effects.effectId === plannedFence.effectId &&
          plannedFence.attemptId === run.activeAttemptId
          ? undefined
          : phaseUnsupported;
      });
      const outcome = yield* resolve();
      return outcome === undefined ? undefined : { receipt: yield* persist(outcome) };
    }, Effect.mapError(toReceiverError));

    const beforePlan = Effect.gen(function* () {
      yield* checkDeadline;
      if (!(yield* linksEnabled) || Option.isNone(yield* verifyGrant)) return yield* forbidden;
      const child = yield* findChild;
      if (child === null || child.deletedAt !== null || !matchesPeerAdmissionOwner(child, owner))
        return { kind: "receipt_only" } as const;
      const run = yield* findRun;
      if (run?.activeAttemptId == null) return { kind: "receipt_only" } as const;
      if (run.status === "queued") {
        const generation = yield* queueGeneration;
        if (Option.isSome(generation)) {
          plannedFence = {
            kind: "queue",
            runId: run.id,
            attemptId: run.activeAttemptId,
            messageId: run.userMessageId,
            queueGeneration: generation.value,
            origin: "agent",
            held: run.queueHeld === true,
          };
        }
      } else if (run.status === "starting") {
        const effects = yield* findEffects;
        if (effects.kind === "start") {
          plannedFence = {
            kind: "initialStart",
            runId: run.id,
            attemptId: run.activeAttemptId,
            effectId: effects.effectId,
          };
        }
      }
      return (
        plannedFence === undefined
          ? { kind: "receipt_only" }
          : {
              kind: "execute",
              selectionKind: "row",
              targets: [
                {
                  ordinal: 0,
                  rowKey,
                  targetAction: "cancelRemoteDelegateStart",
                  fence: plannedFence,
                  disposition: "apply",
                  coalesceKey: null,
                  payloadJson: null,
                },
              ],
            }
      ) satisfies Orchestrator.ThreadTaskStopBeforePlanDecision<PeerDelegatedStopReceiptV1>;
    }).pipe(Effect.mapError(toReceiverError));
    const result = yield* orchestrator.commitThreadTaskStopPlan<
      PeerDelegatedStopReceiptV1,
      PeerComposerStopError
    >({
      threadId: childThreadId,
      requestId: operationId,
      getRunQueueGeneration: (cut) =>
        store.getRunQueueGeneration(cut).pipe(Effect.mapError(toReceiverError)),
      beforePlan,
      receiver: {
        commandId,
        denied: Effect.fail(forbidden),
        withWriterGuard: (commit) =>
          // Take the settings snapshot before entering SQLite. A settings writer may itself need SQLite.
          settings
            .withSettingsSnapshot((snapshot) => {
              let verified: PeerGrant | undefined;
              return commit({
                verifyAuthorized: Effect.gen(function* () {
                  yield* checkDeadline;
                  yield* checkGate;
                  verified = snapshot.linkedEnvironmentsEnabled
                    ? Option.getOrUndefined(yield* verifyGrant)
                    : undefined;
                  return verified !== undefined;
                }),
                beforeMutation: Effect.suspend(() =>
                  verified === undefined ? Effect.fail(forbidden) : beforeMutation(verified),
                ),
              });
            })
            .pipe(Effect.catchTags({ ServerSettingsError: () => Effect.fail(forbidden) })),
        writeCasMiss: (status) =>
          persist(status === "start_cas_missed" ? phaseUnsupported : staleGeneration),
      },
      writeReceipt: ({ outcomes }) => {
        const outcome = outcomes[0]?.outcome;
        return outcome?.state === "confirmed" &&
          (outcome.disposition === "removed" || outcome.disposition === "cancelled")
          ? persist(outcome)
          : persist(phaseUnsupported);
      },
      writeStaleRefusal: () => persist(staleGeneration),
    });
    if (result.status === "thread_deleted") return yield* forbidden;
    return result.receipt;
  }, Effect.mapError(toReceiverError));

  return PeerComposerStopReceiver.of({ receive });
});

export const layer = Layer.effect(PeerComposerStopReceiver, make);
