import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  RemoteComposerStopFeedbackV1,
  RunId,
  ThreadId,
  ThreadTaskKey,
  type OrchestrationV2DomainEvent,
  type PeerLink,
  type ThreadTaskOutcomeV1,
} from "@t3tools/contracts";
import { TeamHostEnrollmentId } from "@t3tools/contracts/teamHostAccess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import composerFeedback from "../../../../packages/contracts/src/__fixtures__/remoteComposerStop.json" with { type: "json" };
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as Projections from "./ProjectionStore.ts";
import * as Service from "./RemoteComposerStopService.ts";
import * as Worker from "./RemoteComposerStopWorker.ts";
import {
  ComposerStopTargetPayload,
  REMOTE_COMPOSER_STOP_HORIZON_MS,
  REMOTE_COMPOSER_STOP_SEND_METHOD,
  REMOTE_COMPOSER_STOP_UNVERIFIED,
  ThreadTaskStopStore,
  composerStopDigest,
  composerStopOperationId,
} from "./ThreadTaskStopStore.ts";

const threadId = ThreadId.make("parent");
const environmentId = EnvironmentId.make("source");
const destination = EnvironmentId.make("peer");
const child = ThreadId.make("child");
const twoChildren = [ThreadId.make("child-a"), child];
const bootId = "composer-test-boot";
const session = (id: string): AuthenticatedSession => ({
  sessionId: AuthSessionId.make(id),
  subject: "test-operator",
  method: "bearer-access-token",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
});
const first = session("first");
const second = session("second");
const trustedOperator = (deadlineNanos: bigint) => ({
  ...first,
  teamHost: {
    enrollmentId: TeamHostEnrollmentId.make("composer-test-team"),
    profile: "trusted-operator" as const,
    deadlineNanos,
  },
});
const press = (name: string) => ({ threadId, commandId: CommandId.make(name) });
const encodePayload = Schema.encodeEffect(Schema.fromJsonString(ComposerStopTargetPayload));
const encodeFeedback = Schema.encodeEffect(RemoteComposerStopFeedbackV1);

const fixture = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const mono = yield* Clock.monotonicTimeNanos;
  const grant = yield* Ref.make("first-grant");
  const linked = yield* Ref.make(true);
  const authorized = yield* Ref.make(true);
  const link = yield* Ref.make<PeerLink>({
    environmentId: destination,
    label: "Remote environment",
    urls: ["http://127.0.0.1:1"],
    access: "full-access",
    linkedAt: now,
    expiresAt: DateTime.add(now, { minutes: 2 }),
    lastReachedAt: null,
    lastError: null,
  });
  const grantChanges = yield* PubSub.unbounded<void>();
  const sessions = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
  const enrollments = yield* PubSub.unbounded<void>();
  const store = yield* ThreadTaskStopStore;
  const parent = idleThreadProjection(liveThreadShell(threadId)).thread;
  const liveParent = yield* Ref.make(parent);
  const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const service = yield* Service.RemoteComposerStopService.pipe(
    Effect.provide(
      Service.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ThreadTaskStopStore, store),
            Layer.mock(Worker.RemoteComposerStopWorker)({
              environmentId,
              bootId,
              canIssue: () => true,
              parentModesAllowed: (modes, frozen) =>
                frozen === undefined ||
                (modes.runtimeMode === frozen.runtimeMode &&
                  modes.interactionMode === frozen.interactionMode),
              authorize: (authority) =>
                Effect.gen(function* () {
                  if (!(yield* Ref.get(authorized))) return null;
                  return {
                    sessionId: authority.sessionId,
                    subject: authority.principal,
                    scopes: authority.scopes,
                    method: "bearer-access-token",
                    issuedAt: now,
                    expiresAt: DateTime.add(now, { hours: 1 }),
                    lastConnectedAt: null,
                    revokedAt: null,
                    teamEnrollmentId: null,
                    teamId: null,
                    teamApprovalId: null,
                    proofKeyThumbprint: null,
                    client: {
                      label: null,
                      deviceType: "desktop",
                      ipAddress: null,
                      userAgent: null,
                      os: null,
                      browser: null,
                    },
                  };
                }),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromPubSub(domainEvents),
            }),
            Layer.mock(Projections.ProjectionStoreV2)({ findThread: () => Ref.get(liveParent) }),
            Layer.mock(TeamHostEnrollments.TeamHostEnrollments)({
              changes: Stream.fromPubSub(enrollments),
            }),
            Layer.mock(PeerLinks.PeerLinks)({
              enabled: Ref.get(linked),
              get: () => Ref.get(link).pipe(Effect.asSome),
              grantGeneration: () => Ref.get(grant),
              watchGrantChanges: () => Stream.fromPubSub(grantChanges),
            }),
            Layer.mock(SessionStore.SessionStore)({
              cookieName: "composer-feedback-fixture",
              legacyCookieName: undefined,
              streamChanges: Stream.fromPubSub(sessions),
            }),
          ),
        ),
      ),
    ),
  );
  const register = Effect.fn("ComposerFeedbackTest.register")(function* (
    input: ReturnType<typeof press>,
    owner: AuthenticatedSession,
    selection: ReadonlyArray<ThreadId> | "cohort_exceeded" | "local_work" = [child],
  ) {
    const operationId = composerStopOperationId(environmentId, input.threadId, input.commandId);
    yield* store.insertOperation({
      operationId,
      threadId,
      operationKind: "composer",
      selectionKind: "all",
      requestMethod: REMOTE_COMPOSER_STOP_SEND_METHOD,
      destinationEnvironmentId: environmentId,
      principal: owner.subject,
      audience: owner.teamHost === undefined ? "ordinary" : "trusted-operator",
      canonicalRequestDigest: composerStopDigest([operationId, owner.sessionId]),
      requestedAt: now,
      targets: yield* Effect.forEach(
        typeof selection === "string" ? [undefined] : selection,
        (childId, ordinal) =>
          encodePayload({
            bootId,
            authority: {
              sessionId: owner.sessionId,
              audience: owner.teamHost === undefined ? "ordinary" : "trusted-operator",
              ...(owner.teamHost === undefined
                ? {}
                : {
                    teamHost: {
                      ...owner.teamHost,
                      deadlineNanos: String(owner.teamHost.deadlineNanos),
                    },
                  }),
              scopes: owner.scopes,
              principal: owner.subject,
            },
            deadlineNanos: String(mono + 20_000_000_000n),
            ...(typeof selection === "string"
              ? { composerReason: selection }
              : {
                  target: {
                    environmentId: destination,
                    threadId: childId!,
                    taskId: NodeId.make(`task-${ordinal}`),
                    runId: RunId.make(`run-${ordinal}`),
                    grantFingerprint: composerStopDigest("first-grant"),
                    modeLimit: {
                      runtimeMode: parent.runtimeMode,
                      interactionMode: parent.interactionMode,
                    },
                  },
                }),
          }).pipe(
            Effect.map((payloadJson) => ({
              ordinal,
              rowKey: ThreadTaskKey.make("f".repeat(64)),
              action: "cancelRemoteDelegateStart" as const,
              targetKind: childId === undefined ? ("sync" as const) : ("composer" as const),
              outcome:
                childId === undefined
                  ? REMOTE_COMPOSER_STOP_UNVERIFIED
                  : { state: "accepted" as const },
              payloadJson,
            })),
          ),
      ),
    });
  });
  const observe = Effect.fn("ComposerFeedbackTest.observe")(function* (
    input: ReturnType<typeof press>,
    owner: AuthenticatedSession,
  ) {
    const pending = yield* Deferred.make<void>();
    const feedback = yield* Effect.forkScoped(
      service.subscribe(input, owner).pipe(
        Stream.tap(() => Deferred.succeed(pending, undefined)),
        Stream.runCollect,
      ),
    );
    yield* Deferred.await(pending);
    return feedback;
  });
  return {
    grant,
    linked,
    authorized,
    link,
    grantChanges,
    sessions,
    enrollments,
    liveParent,
    domainEvents,
    store,
    service,
    register,
    observe,
  };
});

const database = ThreadTaskStopStore.layer.pipe(Layer.provide(Sqlite.layerMemory));
const redacted = (input: ReturnType<typeof press>) =>
  ({
    ...input,
    version: 1,
    settled: true,
    presentationState: "unverified",
    audience: "ordinary",
    entries: [{ presentationState: "unverified", reason: "unverified" }],
  }) as const;

it.effect(
  "shows a command only to its original session even when both sessions share a subject",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const a = press("first");
      const b = press("second");
      yield* f.register(a, first);
      yield* f.register(b, second);
      assert.deepEqual(yield* f.service.subscribe(a, second).pipe(Stream.runCollect), [
        redacted(a),
      ]);
      const aFeed = yield* f.observe(a, first);
      const bFeed = yield* f.observe(b, second);
      const claim = Option.getOrThrow(yield* f.store.claimNextTarget({ workerId: "one" }));
      assert.isTrue(yield* f.store.markComposerIssueIntent(claim.target));
      assert.isTrue(
        yield* f.store.settleComposerTarget(claim.target, {
          state: "confirmed",
          disposition: "removed",
        }),
      );
      const next = Option.getOrThrow(yield* f.store.claimNextTarget({ workerId: "two" }));
      assert.isTrue(yield* f.store.markComposerIssueIntent(next.target));
      assert.isTrue(
        yield* f.store.settleComposerTarget(next.target, {
          state: "confirmed",
          disposition: "cancelled",
        }),
      );
      const [aFrames, bFrames] = yield* Effect.all([Fiber.join(aFeed), Fiber.join(bFeed)]);
      for (const [command, frames] of [
        [a, aFrames],
        [b, bFrames],
      ] as const) {
        assert.deepEqual(
          frames.map((frame) => [frame.commandId, frame.presentationState]),
          [
            [command.commandId, "pending"],
            [command.commandId, "confirmed"],
          ],
        );
      }
    }).pipe(Effect.provide(database)),
);

it.effect.each(["unlink", "re-pair", "revoke", "deadline"] as const)(
  "removes all destination data and settles on %s",
  (kind) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const input = press(kind);
      yield* f.register(input, first, twoChildren);
      const feed = yield* f.observe(input, first);
      switch (kind) {
        case "unlink":
          yield* Ref.set(f.linked, false);
          yield* PubSub.publish(f.grantChanges, undefined);
          break;
        case "re-pair":
          yield* Ref.set(f.grant, "other-grant");
          yield* PubSub.publish(f.grantChanges, undefined);
          break;
        case "revoke":
          yield* Ref.set(f.authorized, false);
          yield* PubSub.publish(f.sessions, { type: "clientRemoved", sessionId: first.sessionId });
          break;
        case "deadline":
          yield* TestClock.adjust(20_000);
          break;
      }
      const frames = yield* Fiber.join(feed);
      assert.lengthOf(frames, 2);
      assert.deepEqual(frames[1], redacted(input));
    }).pipe(Effect.provide(database)),
);

it.effect("bounds display bytes and hides an expired command and a read-only caller", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const input = press("bounds");
    yield* f.register(input, first);
    yield* Ref.update(f.link, (link) => ({ ...link, label: "L".repeat(12 * 1024) }));
    assert.deepEqual(yield* f.service.subscribe(input, first).pipe(Stream.runCollect), [
      redacted(input),
    ]);
    const failure = yield* f.service
      .subscribe(input, { ...first, scopes: [AuthOrchestrationReadScope] })
      .pipe(Stream.runCollect, Effect.flip);
    assert.equal(failure.reason, "unavailable");
    yield* TestClock.adjust(REMOTE_COMPOSER_STOP_HORIZON_MS);
    assert.deepEqual(yield* f.service.subscribe(input, first).pipe(Stream.runCollect), [
      redacted(input),
    ]);
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  ["thread.deleted", { deletedAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z") }],
  ["thread.runtime-mode-updated", { runtimeMode: "approval-required" }],
  ["thread.interaction-mode-updated", { interactionMode: "plan" }],
] as const)("settles and redacts an open subscription on %s", ([type, patch]) =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const input = press(type);
    yield* f.register(input, first);
    const feed = yield* f.observe(input, first);
    const now = yield* DateTime.now;
    const parent = yield* Ref.updateAndGet(f.liveParent, (value) => ({
      ...value,
      ...patch,
      updatedAt: now,
    }));
    yield* PubSub.publish(f.domainEvents, {
      id: EventId.make(`event:${type}`),
      threadId,
      type,
      occurredAt: now,
      payload: parent,
    });
    const frames = yield* Fiber.join(feed);
    assert.lengthOf(frames, 2);
    assert.isFalse(frames[0]?.settled);
    assert.deepEqual(frames[1], redacted(input));
  }).pipe(Effect.provide(database)),
);

it.effect.each(["lease", "enrollment", "local work"] as const)(
  "redacts trusted operator feedback on %s",
  (cut) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const input = press(cut);
      const mono = yield* Clock.monotonicTimeNanos;
      const settled = {
        ...input,
        version: 1,
        audience: "trusted-operator",
        settled: true,
        presentationState: "unverified",
      } as const;
      if (cut === "local work") {
        const owner = trustedOperator(mono + 30_000_000_000n);
        yield* f.register(input, owner, "local_work");
        assert.deepEqual(yield* f.service.subscribe(input, owner).pipe(Stream.runCollect), [
          settled,
        ]);
        return;
      }
      yield* f.register(input, trustedOperator(mono + 2_000_000_000n), twoChildren);
      const feed = yield* f.observe(input, trustedOperator(mono + 30_000_000_000n));
      if (cut === "lease") {
        yield* TestClock.adjust(2_000);
      } else {
        yield* Ref.set(f.authorized, false);
        yield* PubSub.publish(f.enrollments, undefined);
      }
      const frames = yield* Fiber.join(feed);
      assert.deepEqual(frames, [
        { ...settled, settled: false, presentationState: "pending" },
        settled,
      ]);
    }).pipe(Effect.provide(database)),
);

type FixtureCase = {
  readonly outcomes?: ReadonlyArray<ThreadTaskOutcomeV1 | "peer_offline">;
  readonly summary?: "cohort_exceeded" | "local_work";
  readonly accessLost?: true;
  readonly teamHost?: true;
};
type FixtureEntry = keyof typeof composerFeedback;
const fixtureCases: Record<FixtureEntry, FixtureCase> = {
  pending: {},
  removed: { outcomes: [{ state: "confirmed", disposition: "removed" }] },
  cancelled: { outcomes: [{ state: "confirmed", disposition: "cancelled" }] },
  phase_unsupported: { outcomes: [{ state: "unsupported", reason: "phase_unsupported" }] },
  unproven_binding: { outcomes: [{ state: "unsupported", reason: "unproven_binding" }] },
  stale_generation: { outcomes: [{ state: "refused", reason: "stale_generation" }] },
  mode_limit: { outcomes: [{ state: "refused", reason: "mode_limit" }] },
  thread_deleted: { outcomes: [{ state: "refused", reason: "thread_deleted" }] },
  already_ended: { outcomes: [{ state: "ended" }] },
  peer_offline: { outcomes: ["peer_offline"] },
  peer_unsupported: { outcomes: [{ state: "unsupported", reason: "peer_unsupported" }] },
  cohort_exceeded: { summary: "cohort_exceeded" },
  local_work: { summary: "local_work" },
  unverified: { outcomes: [REMOTE_COMPOSER_STOP_UNVERIFIED] },
  mixed: {
    outcomes: [
      { state: "confirmed", disposition: "cancelled" },
      { state: "unsupported", reason: "phase_unsupported" },
    ],
  },
  access_lost: { accessLost: true },
  trusted_operator_pending: { teamHost: true },
  trusted_operator_confirmed: {
    teamHost: true,
    outcomes: [{ state: "confirmed", disposition: "cancelled" }],
  },
  trusted_operator_access_lost: { teamHost: true, accessLost: true },
};

it.effect.each(Object.keys(fixtureCases) as FixtureEntry[])(
  "emits the frozen composer feedback fixture for %s",
  (key) =>
    Effect.gen(function* () {
      const { outcomes = [], summary, accessLost, teamHost } = fixtureCases[key];
      const f = yield* fixture;
      const input = press("guarded-press");
      const mono = yield* Clock.monotonicTimeNanos;
      const owner = teamHost ? trustedOperator(mono + 30_000_000_000n) : first;
      yield* f.register(input, owner, summary ?? (outcomes.length > 1 ? twoChildren : [child]));
      for (const outcome of outcomes) {
        const { target } = Option.getOrThrow(
          yield* f.store.claimNextTarget({ workerId: "fixture" }),
        );
        assert.isTrue(yield* f.store.markComposerIssueIntent(target));
        assert.isTrue(
          yield* f.store.settleComposerTarget(
            target,
            outcome === "peer_offline" ? REMOTE_COMPOSER_STOP_UNVERIFIED : outcome,
            outcome === "peer_offline" ? outcome : undefined,
          ),
        );
      }
      if (accessLost) yield* Ref.set(f.linked, false);
      const frame = Option.getOrThrow(
        yield* f.service.subscribe(input, owner).pipe(Stream.runHead),
      );
      const json = yield* encodeFeedback(frame);
      assert.deepStrictEqual(json, composerFeedback[key]);
    }).pipe(Effect.provide(database)),
);
