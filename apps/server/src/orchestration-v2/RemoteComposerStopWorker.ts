import {
  CommandId,
  DEFAULT_THREAD_TASKS_POLICY,
  PEER_LINK_DELEGATED_STOP_RECEIPT_V1_ROUTE,
  PEER_LINK_DELEGATED_STOP_V1_ROUTE,
  PeerDelegatedStopReceiptV1,
  THREAD_TASKS_MAX_FRAME_BYTES,
  ThreadTasksError,
  isRuntimeModeAbove,
  threadTasksJsonBytes,
  type EnvironmentId,
  type PeerDelegatedStopReceiptInputV1,
  type ThreadId,
  type ThreadTaskOutcomeV1,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as EnvironmentAuthPolicy from "../auth/EnvironmentAuthPolicy.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { MODE_LIMIT_HEADER } from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { exceededDispatchModeLimit, type DispatchModes } from "./DispatchModeLimit.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { authorizeDelayedTarget } from "./ThreadTaskProviderStopIssuer.ts";
import {
  composerStopDigest,
  composerStopRequestId,
  decodeComposerStopPayload,
  REMOTE_COMPOSER_STOP_UNVERIFIED as unverified,
  ThreadTaskStopStore,
  type ClaimedThreadTaskStopTarget,
  type ComposerStopAuthority,
  type ComposerStopTargetPayload,
} from "./ThreadTaskStopStore.ts";

type Binding = Extract<PeerDelegatedStopReceiptInputV1, { readonly kind: "composer" }>;
type Target = NonNullable<ComposerStopTargetPayload["target"]>;

export class RemoteComposerStopWorker extends Context.Service<
  RemoteComposerStopWorker,
  {
    readonly environmentId: EnvironmentId;
    readonly bootId: string;
    readonly authorize: (
      authority: ComposerStopAuthority,
      threadId: ThreadId,
    ) => Effect.Effect<AuthSessions.AuthSessionRecord | null, ThreadTasksError>;
    readonly parentModesAllowed: (modes: DispatchModes, frozen?: DispatchModes) => boolean;
    readonly canIssue: () => boolean;
    readonly issue: (claim: ClaimedThreadTaskStopTarget) => Effect.Effect<void, ThreadTasksError>;
  }
>()("t3/orchestration-v2/RemoteComposerStopWorker") {}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const decodeReceipt = Schema.decodeUnknownOption(
  Schema.fromJsonString(PeerDelegatedStopReceiptV1),
  { onExcessProperty: "error" },
);

function receiverOutcome(receipt: PeerDelegatedStopReceiptV1, request: Binding) {
  if (
    receipt.kind !== "composer" ||
    receipt.requestId !== request.requestId ||
    receipt.revision !== 1
  )
    return unverified;
  const { outcome } = receipt;
  switch (outcome.state) {
    case "confirmed":
      return outcome.disposition === "removed" || outcome.disposition === "cancelled"
        ? outcome
        : unverified;
    case "ended":
      return outcome;
    case "unsupported":
      return outcome.reason === "phase_unsupported" || outcome.reason === "unproven_binding"
        ? outcome
        : unverified;
    case "refused":
      return outcome.reason === "stale_generation" ||
        outcome.reason === "mode_limit" ||
        outcome.reason === "thread_deleted"
        ? outcome
        : unverified;
    default:
      return unverified;
  }
}

const make = Effect.gen(function* () {
  const store = yield* ThreadTaskStopStore;
  const orchestrator = yield* OrchestratorV2;
  const peers = yield* PeerLinks.PeerLinks;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const gate = yield* ServerEnvironment.PeerComposerStopGate;
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const policy = Option.getOrUndefined(
    yield* Effect.serviceOption(EnvironmentAuthPolicy.EnvironmentAuthPolicy),
  );
  const authPolicy = policy === undefined ? undefined : (yield* policy.getDescriptor()).policy;
  const http = yield* HttpClient.HttpClient;
  const environmentId = yield* environment.getEnvironmentId;
  const bootId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const clock = yield* Clock.Clock;
  const enabled = yield* gate.enabled;
  const canIssue = () => enabled && gate.isOpen?.() !== false;
  const parentModesAllowed = (modes: DispatchModes, frozen?: DispatchModes) =>
    !isRuntimeModeAbove(modes.runtimeMode, managedPolicy.document?.limits?.maxRuntimeMode) &&
    (frozen === undefined ||
      (exceededDispatchModeLimit(frozen, modes) === undefined &&
        exceededDispatchModeLimit(modes, frozen) === undefined));

  const authorize: RemoteComposerStopWorker["Service"]["authorize"] = Effect.fn(
    "RemoteComposerStopWorker.authorize",
  )(function* (authority, threadId) {
    const team = authority.teamHost;
    if (team !== undefined && clock.monotonicTimeNanosUnsafe() >= BigInt(team.deadlineNanos))
      return null;
    const session = yield* authorizeDelayedTarget({
      authSessions,
      enrollments,
      managedPolicy,
      authPolicy,
      policy: DEFAULT_THREAD_TASKS_POLICY,
      selectionKind: "all",
      target: { kind: "composer", owner: { threadId, environmentId }, authority },
    });
    if (
      session === null ||
      (team === undefined
        ? authority.audience !== "ordinary"
        : team.profile !== "trusted-operator" ||
          session.teamEnrollmentId !== team.enrollmentId ||
          session.teamId !== (team.teamId ?? null) ||
          session.teamApprovalId !== (team.approvalId ?? null))
    )
      return null;
    return session;
  });

  const grantMatches = Effect.fn("RemoteComposerStopWorker.grantMatches")(function* (
    target: Target,
    resolved: PeerLinks.ResolvedPeerLink,
  ) {
    const live = yield* peers.get(target.environmentId).pipe(Effect.orElseSucceed(Option.none));
    const generation = yield* peers
      .grantGeneration(target.environmentId)
      .pipe(Effect.orElseSucceed(() => undefined));
    return (
      generation !== undefined &&
      composerStopDigest(generation) === target.grantFingerprint &&
      Option.exists(
        live,
        (link) =>
          link.access !== "read-only" &&
          link.urls.includes(resolved.url) &&
          link.expiresAt.epochMilliseconds > clock.currentTimeMillisUnsafe(),
      )
    );
  });

  const send = Effect.fn("RemoteComposerStopWorker.send")(
    function* (
      resolved: PeerLinks.ResolvedPeerLink,
      path: string,
      body: Binding | (Binding & { issuedAt: number; expiresAt: number; modeLimit: DispatchModes }),
      mode: DispatchModes,
    ) {
      if (threadTasksJsonBytes(body) > THREAD_TASKS_MAX_FRAME_BYTES)
        return yield* Effect.fail("invalid" as const);
      const json = yield* encodeJson(body).pipe(Effect.mapError(() => "invalid" as const));
      const response = yield* http
        .execute(
          HttpClientRequest.post(resolved.url + path).pipe(
            HttpClientRequest.setHeaders({
              authorization: `Bearer ${resolved.token}`,
              [MODE_LIMIT_HEADER]: `${mode.runtimeMode}/${mode.interactionMode}`,
            }),
            HttpClientRequest.setBody(HttpBody.text(json, "application/json")),
          ),
        )
        .pipe(Effect.mapError(() => "lost" as const));
      if (response.status !== 200) return yield* Effect.fail("invalid" as const);
      const receipt = yield* PeerLinks.readComposerStopReply(response);
      return yield* Effect.fromOption(decodeReceipt(receipt)).pipe(
        Effect.mapError(() => "invalid" as const),
      );
    },
    (effect) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.withTracerEnabled(false),
      ),
  );

  const issue: RemoteComposerStopWorker["Service"]["issue"] = Effect.fn(
    "RemoteComposerStopWorker.issue",
  )(function* ({ target: row, operation }) {
    const payload = Option.getOrUndefined(decodeComposerStopPayload(row.payloadJson));
    const target = payload?.target;
    const settle = (outcome: ThreadTaskOutcomeV1, reason?: "peer_offline") =>
      store.settleComposerTarget(row, outcome, reason);
    if (
      payload === undefined ||
      target === undefined ||
      payload.bootId !== bootId ||
      row.issuedAt !== null ||
      operation.destinationEnvironmentId !== environmentId ||
      operation.principal !== payload.authority.principal ||
      operation.audience !== payload.authority.audience
    )
      return yield* settle(unverified).pipe(Effect.asVoid);
    const remaining = () =>
      Number(BigInt(payload.deadlineNanos) - clock.monotonicTimeNanosUnsafe()) / 1_000_000;
    const authorizeSource = authorize(payload.authority, row.threadId);
    const peerUnsupported = { state: "unsupported", reason: "peer_unsupported" } as const;
    let probing = false;
    const claim = Effect.gen(function* () {
      if ((yield* authorizeSource) === null || !(yield* peers.enabled)) return;
      let fingerprint: string | undefined;
      probing = true;
      const probe = yield* peers
        .resolve(
          target.environmentId,
          (generation) => {
            fingerprint = composerStopDigest(generation);
          },
          { budgetMs: remaining() },
        )
        .pipe(Effect.timeoutOption(Math.min(remaining(), 5_000)), Effect.result);
      probing = false;
      if (probe._tag === "Failure") {
        const { reason } = probe.failure;
        if (reason === "incompatible") return yield* settle(peerUnsupported);
        return yield* settle(unverified, reason === "unreachable" ? "peer_offline" : undefined);
      }
      if (Option.isNone(probe.success)) return yield* settle(unverified, "peer_offline");
      const peer = probe.success.value;
      if (fingerprint !== target.grantFingerprint) return;
      if (peer.capabilities.linkDelegatedComposerStopV1 !== true)
        return yield* settle(peerUnsupported);
      const stillAuthorized = Effect.gen(function* () {
        return (
          remaining() > 0 &&
          (yield* authorizeSource) !== null &&
          (yield* grantMatches(target, peer)) &&
          remaining() > 0
        );
      });
      const binding: Binding = {
        version: 1,
        kind: "composer",
        requestId: composerStopRequestId(operation.operationId, row.ordinal),
        parentEnvironmentId: environmentId,
        parentThreadId: row.threadId,
        destinationEnvironmentId: target.environmentId,
        childThreadId: target.threadId,
        taskId: target.taskId,
        selection: { kind: "capturedRun", runId: target.runId },
      };
      return yield* orchestrator.withRemoteComposerStopIssue(
        row.threadId,
        target,
        (parent) =>
          settings
            .withSettingsSnapshot((snapshot) =>
              store.markComposerIssueIntent(
                row,
                Effect.gen(function* () {
                  return (
                    snapshot.linkedEnvironmentsEnabled &&
                    gate.isOpen?.() !== false &&
                    parentModesAllowed(parent, target.modeLimit) &&
                    (yield* stillAuthorized)
                  );
                }),
              ),
            )
            .pipe(Effect.mapError(() => new ThreadTasksError({ reason: "unavailable" }))),
        Effect.gen(function* () {
          const window = Math.floor(remaining());
          if (window <= 0) return;
          const issuedAt = clock.currentTimeMillisUnsafe();
          const reply = yield* send(
            peer,
            PEER_LINK_DELEGATED_STOP_V1_ROUTE,
            {
              ...binding,
              issuedAt,
              expiresAt: issuedAt + window,
              modeLimit: target.modeLimit,
            },
            target.modeLimit,
          ).pipe(
            Effect.timeoutOrElse({
              duration: Math.min(window, 15_000),
              orElse: () => Effect.fail("lost" as const),
            }),
            Effect.catch((reason) =>
              Effect.gen(function* () {
                if (reason !== "lost" || !(yield* peers.enabled) || !(yield* stillAuthorized))
                  return yield* Effect.fail("invalid" as const);
                return yield* send(
                  peer,
                  PEER_LINK_DELEGATED_STOP_RECEIPT_V1_ROUTE,
                  binding,
                  target.modeLimit,
                );
              }),
            ),
            Effect.option,
          );
          const outcome = Option.isSome(reply) ? receiverOutcome(reply.value, binding) : unverified;
          if (remaining() <= 0) return;
          if (outcome.state !== "confirmed") return yield* settle(outcome);
          return yield* orchestrator
            .commitConfirmedRemoteComposerStop({
              parentThreadId: row.threadId,
              binding: target,
              commandId: CommandId.make(`command:remote-composer-confirmed:${binding.requestId}`),
              writeSettled: stillAuthorized.pipe(
                Effect.flatMap((allowed) =>
                  allowed ? store.settleComposerTarget(row, outcome) : Effect.succeed(false),
                ),
              ),
            })
            .pipe(Effect.orElseSucceed(() => false));
        }),
      );
    });
    const tracked = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const leave = gate.enter?.();
        if (leave === undefined && (gate.enter !== undefined || !(yield* gate.enabled))) return;
        return yield* restore(claim).pipe(Effect.ensuring(Effect.sync(() => leave?.())));
      }),
    );
    if (
      remaining() > 0 &&
      Option.contains(yield* tracked.pipe(Effect.timeoutOption(remaining())), true)
    )
      return;
    yield* settle(unverified, probing ? "peer_offline" : undefined);
  });

  return RemoteComposerStopWorker.of({
    environmentId,
    bootId,
    authorize,
    parentModesAllowed,
    canIssue,
    issue,
  });
});

export const layer = Layer.effect(RemoteComposerStopWorker, make);
