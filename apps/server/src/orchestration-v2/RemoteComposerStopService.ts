import {
  AuthOrchestrationOperateScope,
  CommandId,
  REMOTE_COMPOSER_STOP_MAX_TARGETS,
  THREAD_TASKS_MAX_FRAME_BYTES,
  ThreadTaskKey,
  ThreadTasksError,
  threadTasksJsonBytes,
  type DispatchGuardedRemoteComposerStopInput,
  type RemoteComposerStopFeedbackV1,
  type SubscribeRemoteComposerStopInput,
  type ThreadTaskOutcomeV1,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { RemoteComposerStopWorker } from "./RemoteComposerStopWorker.ts";
import {
  composerStopDigest,
  composerStopOperationId,
  decodeComposerStopPayload,
  REMOTE_COMPOSER_STOP_BUDGET_MS,
  REMOTE_COMPOSER_STOP_HORIZON_MS,
  REMOTE_COMPOSER_STOP_SEND_METHOD,
  REMOTE_COMPOSER_STOP_UNVERIFIED as unverified,
  ThreadTaskStopStore,
  type ComposerStopAuthority,
  ComposerStopTargetPayload,
} from "./ThreadTaskStopStore.ts";

type OrdinaryFeedback = Extract<RemoteComposerStopFeedbackV1, { readonly audience: "ordinary" }>;
type Entry = OrdinaryFeedback["entries"][number];

export class RemoteComposerStopService extends Context.Service<
  RemoteComposerStopService,
  {
    readonly dispatch: (
      input: DispatchGuardedRemoteComposerStopInput,
      session: AuthenticatedSession,
    ) => Effect.Effect<{ readonly sequence: number }, ThreadTasksError>;
    readonly subscribe: (
      input: SubscribeRemoteComposerStopInput,
      session: AuthenticatedSession,
    ) => Stream.Stream<RemoteComposerStopFeedbackV1, ThreadTasksError>;
  }
>()("t3/orchestration-v2/RemoteComposerStopService") {}

const encodePayload = Schema.encodeEffect(Schema.fromJsonString(ComposerStopTargetPayload));
const isThreadTasksError = Schema.is(ThreadTasksError);

const unavailable = () => new ThreadTasksError({ reason: "unavailable" });

function authorityFor(session: AuthenticatedSession): ComposerStopAuthority | undefined {
  const { sessionId, subject: principal, scopes, teamHost } = session;
  if (
    !scopes.includes(AuthOrchestrationOperateScope) ||
    (teamHost !== undefined && teamHost.profile !== "trusted-operator")
  )
    return undefined;
  return {
    sessionId,
    principal,
    scopes,
    audience: teamHost === undefined ? "ordinary" : "trusted-operator",
    ...(teamHost === undefined
      ? {}
      : { teamHost: { ...teamHost, deadlineNanos: String(teamHost.deadlineNanos) } }),
  };
}

function presentation(
  outcome: ThreadTaskOutcomeV1,
  reason: ComposerStopTargetPayload["composerReason"],
): Entry {
  switch (outcome.state) {
    case "confirmed":
      if (outcome.disposition === "removed" || outcome.disposition === "cancelled")
        return { presentationState: "confirmed", reason: outcome.disposition };
      break;
    case "ended":
      return { presentationState: "unverified", reason: "already_ended" };
    case "refused":
      if (
        outcome.reason === "stale_generation" ||
        outcome.reason === "mode_limit" ||
        outcome.reason === "thread_deleted"
      )
        return { presentationState: "unverified", reason: outcome.reason };
      break;
    case "unsupported":
      if (
        outcome.reason === "phase_unsupported" ||
        outcome.reason === "unproven_binding" ||
        outcome.reason === "peer_unsupported"
      )
        return { presentationState: "unverified", reason: outcome.reason };
      break;
  }
  return {
    presentationState: "unverified",
    reason: reason === "access_lost" ? "unverified" : (reason ?? "unverified"),
  };
}

const make = Effect.gen(function* () {
  const store = yield* ThreadTaskStopStore;
  const worker = yield* RemoteComposerStopWorker;
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const peers = yield* PeerLinks.PeerLinks;
  const sessions = yield* SessionStore.SessionStore;
  const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
  const { environmentId, bootId } = worker;
  const clock = yield* Clock.Clock;

  const dispatch: RemoteComposerStopService["Service"]["dispatch"] = Effect.fn(
    "RemoteComposerStopService.dispatch",
  )(function* (input, session) {
    const { threadId, commandId } = input;
    const authority = authorityFor(session);
    if (authority === undefined || !worker.canIssue()) return yield* unavailable();
    const live = worker.authorize(authority, threadId);
    if ((yield* live) === null) return yield* unavailable();
    const operationId = composerStopOperationId(environmentId, threadId, commandId);
    const receiptKey = composerStopDigest([operationId, session.sessionId]);
    return yield* orchestrator
      .dispatchGuardedRemoteComposerStop({
        threadId,
        commandId: CommandId.make(`command:remote-composer-stop:${receiptKey}`),
        capture: Effect.fn("RemoteComposerStopService.capture")(function* (plan, parent) {
          const modeLimit = {
            runtimeMode: parent.runtimeMode,
            interactionMode: parent.interactionMode,
          };
          const rows = Effect.forEach(
            plan.kind === "remote" ? plan.targets : [{ taskId: "summary" }],
            (entry, ordinal) =>
              Effect.gen(function* () {
                const binding = "binding" in entry ? entry.binding : undefined;
                const generation =
                  binding === undefined
                    ? undefined
                    : yield* peers.grantGeneration(binding.environmentId);
                const target =
                  binding !== undefined && generation !== undefined
                    ? { ...binding, modeLimit, grantFingerprint: composerStopDigest(generation) }
                    : undefined;
                const composerReason =
                  plan.kind === "cohort_exceeded"
                    ? ("cohort_exceeded" as const)
                    : plan.kind === "mixed"
                      ? ("local_work" as const)
                      : binding !== undefined && generation === undefined
                        ? ("access_lost" as const)
                        : undefined;
                return {
                  ordinal,
                  rowKey: ThreadTaskKey.make(composerStopDigest([operationId, entry.taskId])),
                  action: "cancelRemoteDelegateStart" as const,
                  targetKind: target === undefined ? ("sync" as const) : ("composer" as const),
                  outcome: target === undefined ? unverified : { state: "accepted" as const },
                  payload: {
                    ...(target === undefined ? {} : { target }),
                    ...(composerReason === undefined ? {} : { composerReason }),
                  },
                };
              }),
          );
          const targets =
            plan.kind === "empty" ? [] : yield* rows.pipe(Effect.mapError(unavailable));
          return Effect.gen(function* () {
            if (!worker.canIssue() || (yield* live) === null || !worker.parentModesAllowed(parent))
              return yield* unavailable();
            const deadlineNanos = String(
              clock.monotonicTimeNanosUnsafe() +
                BigInt(REMOTE_COMPOSER_STOP_BUDGET_MS) * 1_000_000n,
            );
            const requestedAt = yield* DateTime.now;
            yield* store.insertComposerOperationInTransaction({
              operationId,
              threadId,
              operationKind: "composer",
              selectionKind: "all",
              requestMethod: REMOTE_COMPOSER_STOP_SEND_METHOD,
              destinationEnvironmentId: environmentId,
              principal: authority.principal,
              audience: authority.audience,
              canonicalRequestDigest: receiptKey,
              requestedAt,
              targets: yield* Effect.forEach(targets, ({ payload, ...row }) =>
                encodePayload({ ...payload, authority, bootId, deadlineNanos }).pipe(
                  Effect.map((payloadJson) => ({ ...row, payloadJson })),
                  Effect.mapError(unavailable),
                ),
              ),
            });
          });
        }),
      })
      .pipe(Effect.mapError((error) => (isThreadTasksError(error) ? error : unavailable())));
  });

  const subscribe: RemoteComposerStopService["Service"]["subscribe"] = (
    { threadId, commandId },
    session,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const authority = authorityFor(session);
        if (authority === undefined || !worker.canIssue()) return yield* unavailable();
        const { audience } = authority;
        const key = { version: 1 as const, threadId, commandId };
        const generic: RemoteComposerStopFeedbackV1 = {
          ...key,
          settled: true,
          presentationState: "unverified",
          ...(audience === "ordinary"
            ? { audience, entries: [presentation(unverified, undefined)] }
            : { audience }),
        };
        const operationId = composerStopOperationId(environmentId, threadId, commandId);
        const readOwned = Effect.fn("RemoteComposerStopService.readOwned")(function* () {
          const record = yield* store.getOperation(
            operationId,
            composerStopDigest([operationId, session.sessionId]),
          );
          if (Option.isNone(record)) return;
          const { operation, targets } = record.value;
          if (
            operation.threadId !== threadId ||
            operation.requestMethod !== REMOTE_COMPOSER_STOP_SEND_METHOD ||
            operation.destinationEnvironmentId !== environmentId ||
            operation.audience !== audience ||
            operation.principal !== authority.principal ||
            targets.length === 0 ||
            targets.length > REMOTE_COMPOSER_STOP_MAX_TARGETS ||
            clock.currentTimeMillisUnsafe() >=
              operation.requestedAt.epochMilliseconds + REMOTE_COMPOSER_STOP_HORIZON_MS
          )
            return;
          const decoded = targets.flatMap((row) => {
            const value = Option.getOrUndefined(decodeComposerStopPayload(row.payloadJson));
            return value?.authority.sessionId === session.sessionId ? [{ row, value }] : [];
          });
          return decoded.length === targets.length ? decoded : undefined;
        });
        const initial = yield* worker.authorize(authority, threadId);
        if (initial === null) return Stream.make(generic);
        const dirty = yield* Queue.dropping<void>(1);
        let revision = 0;
        const dirtyOn = (changes: Stream.Stream<unknown>) =>
          Effect.forkScoped(
            changes.pipe(
              Stream.runForEach(() => {
                revision += 1;
                return Queue.offer(dirty, undefined);
              }),
            ),
            {
              startImmediately: true,
            },
          );
        const changes = yield* store.subscribeChanges;
        yield* dirtyOn(Stream.filter(changes, (event) => event.operationId === operationId));
        yield* dirtyOn(
          Stream.filter(sessions.streamChanges, (event) =>
            event.type === "clientRemoved"
              ? event.sessionId === session.sessionId
              : event.clientSession.sessionId === session.sessionId,
          ),
        );
        if (audience === "trusted-operator") yield* dirtyOn(enrollments.changes);
        yield* dirtyOn(
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.threadId === threadId &&
                (event.type === "thread.deleted" ||
                  event.type === "thread.runtime-mode-updated" ||
                  event.type === "thread.interaction-mode-updated" ||
                  event.type === "thread.metadata-updated"),
            ),
            Stream.catch(() => Stream.empty),
          ),
        );

        const first = yield* readOwned().pipe(Effect.orElseSucceed(() => undefined));
        if (first === undefined) return Stream.make(generic);
        const destinations = new Set(
          first.flatMap(({ value }) =>
            value.target === undefined ? [] : [value.target.environmentId],
          ),
        );
        for (const destination of destinations)
          yield* dirtyOn(peers.watchGrantChanges(destination));

        let wait = Effect.void;
        const sample = Effect.gen(function* () {
          const cut = revision;
          const record = yield* readOwned();
          const parent = yield* projections.findThread(threadId);
          if (
            !worker.canIssue() ||
            record === undefined ||
            parent === null ||
            parent.deletedAt !== null ||
            !worker.parentModesAllowed(parent) ||
            (destinations.size > 0 && !(yield* peers.enabled))
          )
            return generic;
          const live = yield* worker.authorize(record[0]!.value.authority, threadId);
          if (live === null) return generic;
          const wall = clock.currentTimeMillisUnsafe();
          const mono = clock.monotonicTimeNanosUnsafe();
          const lease = record[0]!.value.authority.teamHost?.deadlineNanos;
          let until = Math.min(
            live.expiresAt.epochMilliseconds - wall,
            lease === undefined ? Infinity : Number(BigInt(lease) - mono) / 1_000_000,
          );
          const entries: Entry[] = [];
          for (const { row, value } of record) {
            if (value.composerReason === "access_lost") return generic;
            const pending = row.phase !== "settled";
            const deadline = Number(BigInt(value.deadlineNanos) - mono) / 1_000_000;
            if (audience === "trusted-operator" && value.bootId !== bootId) return generic;
            if (pending && (value.bootId !== bootId || deadline <= 0)) return generic;
            if (pending) until = Math.min(until, deadline);
            const shown: Entry = pending
              ? { presentationState: "pending" }
              : presentation(row.outcome, value.composerReason);
            const target = value.target;
            if (target === undefined) {
              entries.push(shown);
              continue;
            }
            if (!worker.parentModesAllowed(parent, target.modeLimit)) return generic;
            const link = yield* peers.get(target.environmentId);
            const generation = yield* peers.grantGeneration(target.environmentId);
            if (
              Option.isNone(link) ||
              generation === undefined ||
              composerStopDigest(generation) !== target.grantFingerprint ||
              link.value.expiresAt.epochMilliseconds <= wall ||
              link.value.access === "read-only"
            )
              return generic;
            until = Math.min(until, link.value.expiresAt.epochMilliseconds - wall);
            const child =
              shown.reason === "phase_unsupported" ||
              shown.reason === "unproven_binding" ||
              shown.reason === "stale_generation" ||
              shown.reason === "already_ended"
                ? { environmentId: target.environmentId, threadId: target.threadId }
                : undefined;
            entries.push({
              ...shown,
              destinationLabel: link.value.label,
              ...(child === undefined ? {} : { child }),
            });
          }
          const remaining = until - Number(clock.monotonicTimeNanosUnsafe() - mono) / 1_000_000;
          if (remaining <= 0) return generic;
          const settled = entries.every((entry) => entry.presentationState !== "pending");
          const presentationState = !settled
            ? "pending"
            : entries.every((entry) => entry.presentationState === "confirmed")
              ? "confirmed"
              : "unverified";
          const frame: RemoteComposerStopFeedbackV1 = {
            ...key,
            settled,
            presentationState,
            ...(audience === "ordinary" ? { audience, entries } : { audience }),
          };
          wait = Queue.take(dirty).pipe(Effect.timeoutOption(Math.ceil(remaining)), Effect.asVoid);
          if (cut !== revision) return undefined;
          return threadTasksJsonBytes(frame) > THREAD_TASKS_MAX_FRAME_BYTES ? generic : frame;
        }).pipe(Effect.orElseSucceed(() => generic));

        return Stream.fromEffectRepeat(
          Effect.suspend(() => wait).pipe(Effect.andThen(sample)),
        ).pipe(
          Stream.filter((frame): frame is RemoteComposerStopFeedbackV1 => frame !== undefined),
          Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
          Stream.takeUntil((frame) => frame.settled),
        );
      }),
    );

  return RemoteComposerStopService.of({ dispatch, subscribe });
});

export const layer = Layer.effect(RemoteComposerStopService, make);
