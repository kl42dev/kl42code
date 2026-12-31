import { assert, describe, it } from "@effect/vitest";
import {
  type ApplyThreadTaskActionInputV1,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  CommandId,
  ContextRescueMethod,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  THREAD_TASKS_MAX_FRAME_BYTES,
  ThreadId,
  TurnItemId,
  ThreadTaskGeneration,
  ThreadTaskKey,
  ThreadTaskRequestId,
  ThreadTaskStopPageV1,
  ThreadTasksError,
  threadTasksJsonBytes,
} from "@t3tools/contracts";
import {
  TEAM_HOST_PERMISSIONS,
  TeamHostApprovalId,
  TeamHostEnrollmentId,
  TeamHostTeamId,
  type TeamHostEnrollment,
} from "@t3tools/contracts/teamHostAccess";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as AuthSessions from "../persistence/AuthSessions.ts";
import { CLOUD_CONNECT_SUBJECT } from "../auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "../auth/EnvironmentAuthPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ContextRescueStore from "./ContextRescueStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as QueuedRunOrder from "./QueuedRunOrder.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  ThreadTaskRemoteStopIssuer,
  ThreadTaskStopService,
  ThreadTaskStopWorker,
  computeThreadTaskGeneration,
  layer as layerThreadTaskStopService,
  layerWorker as layerThreadTaskStopWorker,
  planThreadTasksStopAll,
  type ThreadTaskCandidate,
  type ThreadTaskStopTerminalEvidence,
} from "./ThreadTaskStopService.ts";
import {
  makeExactTurnCapture,
  makeExactWorkAdapter,
  mountExactTurn,
} from "./testkit/ThreadTasksFixtures.ts";
import { makeExactTaskStopSettlement } from "./ExactTaskStopSettlement.ts";
import { layerThreadTaskStopRuntime } from "./runtimeLayer.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { layerThreadTasksForRoutes } from "../server.ts";
import { ThreadTaskProviderStopIssuer } from "./ThreadTaskProviderStopIssuer.ts";
import {
  ThreadTasksService,
  layer as layerThreadTasksService,
  type ThreadTaskActiveWork,
  type ThreadTasksAuthority,
} from "./ThreadTasksService.ts";
import {
  REMOTE_COMPOSER_STOP_UNVERIFIED,
  ThreadTaskStopStore,
  summarizeThreadTaskOperation,
} from "./ThreadTaskStopStore.ts";

const makeStoreLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  return Layer.provideMerge(ThreadTaskStopStore.layer, sqlite);
};

const envId = EnvironmentId.make("env-local");
const threadId = ThreadId.make("thread-stop-store");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const defaultAuthority: ThreadTasksAuthority = {
  audience: "ordinary",
  sessionId: AuthSessionId.make("sess:stop-service"),
  principal: "op-main",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const rowKeyA = "a".repeat(64) as ThreadTaskKey;
const rowKeyB = "b".repeat(64) as ThreadTaskKey;
const genA = "1".repeat(64) as ThreadTaskGeneration;
const digest = "f".repeat(64);
const fixtureExactFence = (threadId: ThreadId, suffix: string) =>
  ({
    kind: "provider",
    capture: makeExactTurnCapture({ threadId, providerInstanceId: instanceId, suffix }),
  }) as const;

const fixtureForceFence = (threadId: ThreadId, suffix: string) =>
  ({
    kind: "force",
    runId: RunId.make(`run:${suffix}`),
    attemptId: RunAttemptId.make(`attempt:${suffix}`),
    binding: {
      threadId,
      providerInstanceId: instanceId,
      providerSessionId: ProviderSessionId.make(`session:${suffix}`),
      providerThreadId: ProviderThreadId.make(`pt:${suffix}`),
      runtimeIncarnation: `runtime:${suffix}`,
      bindingIncarnation: `binding:${suffix}`,
    },
    unresponsiveGeneration: `unresponsive:${suffix}`,
  }) as const;

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as ThreadTaskRequestId;
const encodePage = Schema.encodeSync(ThreadTaskStopPageV1);

const insertExactFixtureTarget = (
  store: ThreadTaskStopStore["Service"],
  operationId: ThreadTaskRequestId,
  overrides: Partial<
    Parameters<ThreadTaskStopStore["Service"]["insertOperation"]>[0]["targets"][number]
  > = {},
) =>
  store.insertOperation({
    operationId,
    threadId,
    operationKind: "tasks",
    selectionKind: "row",
    requestMethod: "applyThreadTaskAction",
    destinationEnvironmentId: envId,
    principal: defaultAuthority.principal,
    audience: defaultAuthority.audience,
    canonicalRequestDigest: digest,
    targets: [
      {
        ordinal: 0,
        rowKey: rowKeyA,
        action: "interruptTurn",
        targetKind: "provider",
        outcome: { state: "accepted" },
        ...overrides,
      },
    ],
  });
describe("ThreadTaskStopStore", () => {
  it.effect(
    "recovers a commit with an uncertain acknowledgement before another provider claim",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const baseSql = yield* SqlClient.SqlClient;
        const store = yield* ThreadTaskStopStore;
        const settlement = yield* makeExactTaskStopSettlement;
        const first = uuid(9101);
        const next = uuid(9102);
        const ordinary = uuid(9103);
        yield* insertExactFixtureTarget(store, first);
        yield* insertExactFixtureTarget(store, next);
        yield* insertExactFixtureTarget(store, ordinary, {
          targetKind: "force",
          action: "forceStop",
        });

        const commitReturned = yield* Deferred.make<void>();
        const loseAcknowledgement = yield* Deferred.make<void>();
        const wrapped = new Proxy(baseSql, {
          get(target, property, receiver) {
            if (property !== "withTransaction") return Reflect.get(target, property, receiver);
            const transaction: SqlClient.SqlClient["withTransaction"] = (body) =>
              target
                .withTransaction(body)
                .pipe(
                  Effect.andThen(Deferred.succeed(commitReturned, undefined)),
                  Effect.andThen(Deferred.await(loseAcknowledgement).pipe(Effect.interruptible)),
                  Effect.andThen(Effect.die("ambiguous claim acknowledgement")),
                );
            return transaction;
          },
        });
        const faultingStore = Context.get(
          yield* Layer.build(
            Layer.fresh(ThreadTaskStopStore.layer).pipe(
              Layer.provide(Layer.succeed(SqlClient.SqlClient, wrapped)),
            ),
          ),
          ThreadTaskStopStore,
        );
        const claim = yield* faultingStore
          .claimNextTarget({ workerId: "first", exact: settlement })
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(commitReturned);
        assert.isTrue(settlement.providerClaimsBlocked());
        const second = yield* store.claimNextTarget({ workerId: "second", exact: settlement });
        assert.equal(Option.getOrThrow(second).target.operationId, ordinary);
        yield* store.recordOutcome({
          operationId: ordinary,
          ordinal: 0,
          outcome: { state: "refused", reason: "thread_deleted" },
          source: "reconcile",
        });
        assert.isFalse(yield* store.hasWorkForDrain(settlement));
        assert.isTrue(Option.isNone(yield* store.nextClaimableAt(settlement)));
        yield* Deferred.succeed(loseAcknowledgement, undefined);
        assert.isTrue(Exit.isFailure(yield* Fiber.join(claim)));
        assert.isTrue(
          Option.isNone(yield* store.claimNextTarget({ workerId: "second", exact: settlement })),
        );

        const changes = yield* store.subscribeChanges;
        yield* settlement.start;
        yield* TestClock.adjust(50);
        yield* changes.pipe(
          Stream.filter((change) => change.operationId === first),
          Stream.runHead,
        );
        assert.deepEqual(Option.getOrThrow(yield* store.getOperation(first)).targets[0]?.outcome, {
          state: "failed",
          reason: "execution_failed",
          retryable: true,
        });
        assert.equal(
          Option.getOrThrow(yield* store.claimNextTarget({ workerId: "second", exact: settlement }))
            .target.operationId,
          next,
        );
      }).pipe(Effect.provide(makeStoreLayer())),
  );

  it.effect("releases a reservation on pre-commit rollback and preserves the pending leader", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ThreadTaskStopStore;
      const settlement = yield* makeExactTaskStopSettlement;
      const first = uuid(9104);
      yield* insertExactFixtureTarget(store, first);
      yield* sql`CREATE TEMP TRIGGER fail_exact_claim BEFORE UPDATE OF phase
        ON orchestration_v2_thread_task_stop_targets WHEN NEW.phase = 'claimed'
        BEGIN SELECT RAISE(ABORT, 'claim failed in body'); END`;
      const failed = yield* store
        .claimNextTarget({ workerId: "first", exact: settlement })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(failed));
      assert.deepEqual(settlement.activeKeys(), []);
      assert.isFalse(settlement.providerClaimsBlocked());
      assert.equal(
        Option.getOrThrow(yield* store.getOperation(first)).targets[0]?.phase,
        "pending",
      );
      yield* sql`DROP TRIGGER fail_exact_claim`;
      assert.equal(
        Option.getOrThrow(yield* store.claimNextTarget({ workerId: "second", exact: settlement }))
          .target.operationId,
        first,
      );
    }).pipe(Effect.provide(makeStoreLayer())),
  );

  it.effect(
    "replays matching exact writes with the same revision and preserves a protected slot on shutdown",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* ThreadTaskStopStore;
        const key = { operationId: uuid(9105), ordinal: 0 };
        const follower = uuid(9106);
        const pending = uuid(9107);
        yield* insertExactFixtureTarget(store, key.operationId, {
          coalesceKey: "exact-idempotent",
        });
        yield* insertExactFixtureTarget(store, follower, { coalesceKey: "exact-idempotent" });
        yield* insertExactFixtureTarget(store, pending);
        yield* store.claimNextTarget({ workerId: "first" });
        yield* store.markIssued({ ...key, workerId: "first" });

        const recovery = yield* store.reconcileAfterProcessLoss({ excludeTargets: [key] });
        assert.equal(recovery.settledUnissued, 1);
        assert.deepEqual(
          Option.getOrThrow(yield* store.getOperation(pending)).targets[0]?.outcome,
          {
            state: "failed",
            reason: "unissued_runtime_lost",
            retryable: false,
          },
        );
        assert.equal(
          Option.getOrThrow(yield* store.getOperation(key.operationId)).targets[0]?.outcome.state,
          "accepted",
        );

        const proof = { ...key, write: { kind: "ended", status: "completed" } } as const;
        yield* store.writeExactOutcome(proof);
        const read = (id: ThreadTaskRequestId) =>
          store.getOperation(id).pipe(Effect.map(Option.getOrThrow));
        const leaderBefore = yield* read(key.operationId);
        const followerBefore = yield* read(follower);
        const changes = yield* store.subscribeChanges;
        yield* store.writeExactOutcome(proof);
        const republished = yield* changes.pipe(Stream.take(2), Stream.runCollect);
        assert.deepEqual(
          republished.map((change) => change.operationId),
          [key.operationId, follower],
        );
        assert.deepEqual(yield* read(key.operationId), leaderBefore);
        assert.deepEqual(yield* read(follower), followerBefore);

        const force = uuid(9108);
        yield* insertExactFixtureTarget(store, force, {
          targetKind: "force",
          action: "forceStop",
          outcome: { state: "ended", terminalStatus: "completed" },
        });
        const invalidReplays = yield* Effect.forEach([follower, force], (operationId) =>
          store.writeExactOutcome({ ...proof, operationId }).pipe(Effect.result),
        );
        assert.deepEqual(
          invalidReplays.map((result) =>
            result._tag === "Failure" ? result.failure.reason : "succeeded",
          ),
          ["unavailable", "unavailable"],
        );

        const late = yield* store
          .writeExactOutcome({ ...key, write: { kind: "awaiting_provider" } })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(late));
      }).pipe(Effect.provide(makeStoreLayer())),
  );

  it.effect(
    "coalesces concurrent provider targets, keeps terminal evidence monotonic, and propagates settlement to followers",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* ThreadTaskStopStore;

        const op1 = uuid(1);
        const op2 = uuid(2);

        const first = yield* store.insertOperation({
          operationId: op1,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: [
            {
              ordinal: 0,
              rowKey: rowKeyA,
              action: "interruptTurn",
              expectedGeneration: genA,
              targetKind: "provider",
              outcome: { state: "accepted" },
              coalesceKey: "provider:turn-1",
            },
          ],
        });
        if (first.kind !== "inserted") return assert.fail("expected inserted");
        assert.isTrue(first.hasPendingWork);

        const second = yield* store.insertOperation({
          operationId: op2,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: [
            {
              ordinal: 0,
              rowKey: rowKeyA,
              action: "interruptTurn",
              expectedGeneration: genA,
              targetKind: "provider",
              outcome: { state: "accepted" },
              coalesceKey: "provider:turn-1",
            },
          ],
        });
        if (second.kind !== "inserted") return assert.fail("expected inserted");
        assert.isFalse(second.hasPendingWork);
        assert.deepStrictEqual(second.targets[0]?.leader, { operationId: op1, ordinal: 0 });

        // Claim returns only the leader; follower is never claimed independently.
        const claimed = yield* store.claimNextTarget({ workerId: "w-1" });
        if (Option.isNone(claimed)) return assert.fail("expected claimed leader");
        assert.strictEqual(claimed.value.target.operationId, op1);
        assert.isTrue(Option.isNone(yield* store.claimNextTarget({ workerId: "w-1" })));

        assert.strictEqual(
          yield* store.markIssued({ operationId: op1, ordinal: 0, workerId: "w-1" }),
          "issued",
        );

        yield* store.writeExactOutcome({
          operationId: op1,
          ordinal: 0,
          write: { kind: "ended", status: "interrupted" },
        });
        const lateAcceptance = yield* store
          .writeExactOutcome({
            operationId: op1,
            ordinal: 0,
            write: { kind: "awaiting_provider" },
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(lateAcceptance));

        // Follower settled automatically with the leader's evidence.
        const loadedFollower = yield* store.getOperation(op2);
        if (Option.isNone(loadedFollower)) return assert.fail("expected follower");
        assert.isTrue(loadedFollower.value.operation.settled);
        assert.deepStrictEqual(loadedFollower.value.targets[0]?.outcome, {
          state: "ended",
          terminalStatus: "interrupted",
        });
      }).pipe(Effect.provide(makeStoreLayer())),
  );

  it.effect(
    "filters hidden Team Host schedules before counting/paging and honors 20-entry and 12 KiB budgets",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* ThreadTaskStopStore;

        // Schedule-only operations (both confirmed and operation-refused, e.g. expired one-shot
        // Resume) are visible to ordinary operators but must expose zero trace to Team Host
        // audiences (both viewer and trusted-operator).
        const schedOp = uuid(10);
        yield* store.insertOperation({
          operationId: schedOp,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: [
            {
              ordinal: 0,
              rowKey: rowKeyA,
              action: "pauseSchedule",
              expectedGeneration: genA,
              targetKind: "sync",
              outcome: { state: "confirmed", disposition: "paused" },
            },
          ],
        });

        const refusedSchedOp = uuid(12);
        const insertedRefusedSched = yield* store.insertOperation({
          operationId: refusedSchedOp,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          operationRefusalReason: "schedule_expired",
          targets: [
            {
              ordinal: 0,
              rowKey: rowKeyA,
              action: "resumeSchedule",
              expectedGeneration: genA,
              targetKind: "sync",
              outcome: { state: "refused", reason: "schedule_expired" },
            },
          ],
        });
        assert.strictEqual(insertedRefusedSched.kind, "inserted");

        // Zero-target visible operation refusal (e.g. stale aggregate Stop all) MUST remain visible
        // to Team Host audiences while exclusively hidden schedule-only refusals are suppressed.
        const zeroTargetRefusalOp = uuid(13);
        const insertedZeroTargetRefusal = yield* store.insertOperation({
          operationId: zeroTargetRefusalOp,
          threadId,
          operationKind: "tasks",
          selectionKind: "all",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          operationRefusalReason: "stale_action_set",
          targets: [],
        });
        assert.strictEqual(insertedZeroTargetRefusal.kind, "inserted");

        // Composer operation is isolated from Tasks history/recent reads.
        yield* store.insertOperation({
          operationId: uuid(11),
          threadId,
          operationKind: "composer",
          selectionKind: "all",
          requestMethod: "thread.stop",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: [
            {
              ordinal: 0,
              rowKey: rowKeyB,
              action: "interruptTurn",
              targetKind: "sync",
              outcome: { state: "confirmed", disposition: "interrupted" },
            },
          ],
        });

        // Insert 25 visible settled tasks operations to test recent cap (20) + history paging.
        for (let i = 0; i < 25; i += 1) {
          yield* TestClock.adjust("1 second");
          yield* store.insertOperation({
            operationId: uuid(100 + i),
            threadId,
            operationKind: "tasks",
            selectionKind: "row",
            requestMethod: "applyThreadTaskAction",
            destinationEnvironmentId: envId,
            principal: "op-1",
            audience: "ordinary",
            canonicalRequestDigest: digest,
            targets: [
              {
                ordinal: 0,
                rowKey: rowKeyB,
                action: "removeQueued",
                expectedGeneration: genA,
                targetKind: "sync",
                outcome: { state: "confirmed", disposition: "removed" },
              },
            ],
          });
        }

        // Ordinary operator sees the refused schedule summary; Team Host profiles see null.
        assert.isNotNull(
          summarizeThreadTaskOperation(
            insertedRefusedSched.operation,
            insertedRefusedSched.targets,
            "ordinary",
          ),
        );
        for (const teamAudience of ["viewer", "trusted-operator"] as const) {
          assert.isNull(
            summarizeThreadTaskOperation(
              insertedRefusedSched.operation,
              insertedRefusedSched.targets,
              teamAudience,
            ),
          );
          const zeroSummary = summarizeThreadTaskOperation(
            insertedZeroTargetRefusal.operation,
            insertedZeroTargetRefusal.targets,
            teamAudience,
          );
          assert.isNotNull(zeroSummary);
          assert.strictEqual(zeroSummary?.totals.refused, 1);

          const teamRecent = yield* store.readRecentSummaries({
            threadId,
            audience: teamAudience,
          });
          assert.strictEqual(teamRecent.length, 20);
          assert.isFalse(
            teamRecent.some((s) => s.operationId === schedOp || s.operationId === refusedSchedOp),
          );

          for (const hiddenOp of [schedOp, refusedSchedOp]) {
            const hiddenErr = yield* store
              .readPage({
                threadId,
                audience: teamAudience,
                page: { kind: "targets", operationId: hiddenOp },
              })
              .pipe(Effect.flip);
            assert.strictEqual(hiddenErr.reason, "receipt_not_found");
          }

          const zeroTargetPage = yield* store.readPage({
            threadId,
            audience: teamAudience,
            page: { kind: "targets", operationId: zeroTargetRefusalOp },
          });
          if (zeroTargetPage.kind !== "targets") return assert.fail("expected targets page");
          assert.strictEqual(zeroTargetPage.targets.length, 0);

          const page1 = yield* store.readPage({
            threadId,
            audience: teamAudience,
            page: { kind: "history" },
          });
          if (page1.kind !== "history") return assert.fail("expected history page");
          assert.strictEqual(page1.receipts.length, 20);
          assert.isDefined(page1.cursor);
          assert.isAtMost(threadTasksJsonBytes(encodePage(page1)), THREAD_TASKS_MAX_FRAME_BYTES);

          const page2 = yield* store.readPage({
            threadId,
            audience: teamAudience,
            page: { kind: "history", cursor: page1.cursor },
          });
          if (page2.kind !== "history") return assert.fail("expected history page");
          // 25 visible row ops + 1 zero-target visible refusal = 26 total; 2nd page holds 6.
          assert.strictEqual(page2.receipts.length, 6);
          assert.isUndefined(page2.cursor);
          assert.isTrue(page2.receipts.some((s) => s.operationId === zeroTargetRefusalOp));
          assert.isFalse(
            page2.receipts.some(
              (s) => s.operationId === schedOp || s.operationId === refusedSchedOp,
            ),
          );
        }

        // Large operation with 65 targets pages cleanly at <= 20 targets and <= 12 KiB per page.
        const bulkOp = uuid(500);
        const insertedBulk = yield* store.insertOperation({
          operationId: bulkOp,
          threadId,
          operationKind: "tasks",
          selectionKind: "all",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: Array.from({ length: 65 }, (_, ordinal) => ({
            ordinal,
            rowKey: rowKeyA,
            action: "removeQueued" as const,
            expectedGeneration: genA,
            targetKind: "sync" as const,
            outcome: { state: "confirmed" as const, disposition: "removed" as const },
          })),
        });
        assert.strictEqual(insertedBulk.kind, "inserted");
        const bulkSummary = summarizeThreadTaskOperation(
          insertedBulk.operation,
          insertedBulk.targets,
          "ordinary",
        );
        assert.strictEqual(bulkSummary?.totals.confirmed, 65);

        const seenOrdinals: Array<number> = [];
        let nextCursor: string | undefined;
        for (let guard = 0; guard < 10; guard += 1) {
          const targetPage = yield* store.readPage({
            threadId,
            audience: "ordinary",
            page: {
              kind: "targets",
              operationId: bulkOp,
              ...(nextCursor !== undefined ? { cursor: nextCursor } : {}),
            },
          });
          if (targetPage.kind !== "targets") return assert.fail("expected targets page");
          assert.isAtMost(targetPage.targets.length, 20);
          assert.isAtMost(
            threadTasksJsonBytes(encodePage(targetPage)),
            THREAD_TASKS_MAX_FRAME_BYTES,
          );
          for (const target of targetPage.targets) seenOrdinals.push(target.ordinal);
          nextCursor = targetPage.cursor;
          if (nextCursor === undefined) break;
        }
        assert.strictEqual(seenOrdinals.length, 65);
        assert.strictEqual(seenOrdinals[0], 0);
        assert.strictEqual(seenOrdinals[64], 64);
      }).pipe(Effect.provide(makeStoreLayer())),
  );

  it.effect(
    "reconciles process loss distinctly across pending, claimed, issued, settled, and peer kinds",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* ThreadTaskStopStore;

        const op = uuid(900);
        yield* store.insertOperation({
          operationId: op,
          threadId,
          operationKind: "tasks",
          selectionKind: "all",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: [
            // 0: provider -> claimed & markIssued -> original_runtime_lost (with coalesced follower!)
            {
              ordinal: 0,
              rowKey: rowKeyA,
              action: "interruptTurn",
              targetKind: "provider",
              coalesceKey: "ck:p2-4-issued",
              outcome: { state: "accepted" },
            },
            // 1: force -> claimed ONLY (never passed markIssued) -> unissued_runtime_lost
            {
              ordinal: 1,
              rowKey: rowKeyB,
              action: "forceStop",
              targetKind: "force",
              outcome: { state: "accepted" },
            },
            // 2: T3-only local_delegate -> claimed -> requeued to pending
            {
              ordinal: 2,
              rowKey: rowKeyA,
              action: "cancelDelegateStart",
              targetKind: "local_delegate",
              outcome: { state: "accepted" },
            },
            // 3: remote_delegate -> issued with canSend=true, canSettle=false -> requeued to pending
            {
              ordinal: 3,
              rowKey: rowKeyB,
              action: "interruptRemoteDelegatedTurn",
              targetKind: "remote_delegate",
              outcome: { state: "accepted" },
            },
            // 4: provider -> settled after proof -> untouched by process-loss recovery
            {
              ordinal: 4,
              rowKey: rowKeyA,
              action: "interruptTurn",
              targetKind: "provider",
              outcome: { state: "accepted" },
            },
          ],
        });

        // Coalesced follower referencing ordinal 0 must also transition to original_runtime_lost.
        const opFollower = uuid(902);
        yield* store.insertOperation({
          operationId: opFollower,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-2",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: [
            {
              ordinal: 0,
              rowKey: rowKeyA,
              action: "interruptTurn",
              targetKind: "provider",
              coalesceKey: "ck:p2-4-issued",
              outcome: { state: "accepted" },
            },
          ],
        });

        const c0 = yield* store.claimNextTarget({ workerId: "old" });
        if (Option.isNone(c0)) return assert.fail("expected c0");
        assert.strictEqual(c0.value.target.ordinal, 0);
        assert.strictEqual(
          yield* store.markIssued({ operationId: op, ordinal: 0, workerId: "old" }),
          "issued",
        );

        const c1 = yield* store.claimNextTarget({ workerId: "old" });
        if (Option.isNone(c1)) return assert.fail("expected c1");
        assert.strictEqual(c1.value.target.ordinal, 1);

        const c2 = yield* store.claimNextTarget({ workerId: "old" });
        if (Option.isNone(c2)) return assert.fail("expected c2");
        assert.strictEqual(c2.value.target.ordinal, 2);

        const c3 = yield* store.claimNextTarget({ workerId: "old" });
        if (Option.isNone(c3)) return assert.fail("expected c3");
        assert.strictEqual(c3.value.target.ordinal, 3);
        assert.strictEqual(
          yield* store.markIssued({ operationId: op, ordinal: 3, workerId: "old" }),
          "issued",
        );
        yield* store.recordOutcome({
          operationId: op,
          ordinal: 3,
          outcome: {
            state: "outstanding",
            reason: "peer_offline",
            canSend: true,
            canSettle: false,
          },
          source: "acceptance",
        });

        const c4 = yield* store.claimNextTarget({ workerId: "old" });
        if (Option.isNone(c4)) return assert.fail("expected c4");
        assert.strictEqual(c4.value.target.ordinal, 4);
        assert.strictEqual(
          yield* store.markIssued({ operationId: op, ordinal: 4, workerId: "old" }),
          "issued",
        );
        yield* store.writeExactOutcome({
          operationId: op,
          ordinal: 4,
          write: { kind: "ended", status: "interrupted" },
        });

        // Also insert an unissued pending local provider target in a second op.
        const opUnissued = uuid(901);
        yield* store.insertOperation({
          operationId: opUnissued,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: [
            {
              ordinal: 0,
              rowKey: rowKeyA,
              action: "interruptTurn",
              targetKind: "provider",
              outcome: { state: "accepted" },
            },
          ],
        });

        const reconciled = yield* store.reconcileAfterProcessLoss();
        assert.deepStrictEqual(reconciled, {
          settledUnissued: 2,
          markedLost: 1,
          requeued: 2,
        });

        const afterOp = yield* store.getOperation(op);
        if (Option.isNone(afterOp)) return assert.fail("expected op");
        // Issued provider -> original_runtime_lost
        assert.deepStrictEqual(afterOp.value.targets[0]?.outcome, {
          state: "outstanding",
          reason: "original_runtime_lost",
          canSend: false,
          canSettle: false,
        });
        // Claimed-but-unissued force -> unissued_runtime_lost (settled!)
        assert.strictEqual(afterOp.value.targets[1]?.phase, "settled");
        assert.deepStrictEqual(afterOp.value.targets[1]?.outcome, {
          state: "failed",
          reason: "unissued_runtime_lost",
          retryable: false,
        });
        assert.strictEqual(afterOp.value.targets[2]?.phase, "pending");
        assert.strictEqual(afterOp.value.targets[3]?.phase, "pending");
        // Already-settled target stays untouched
        assert.strictEqual(afterOp.value.targets[4]?.phase, "settled");
        assert.deepStrictEqual(afterOp.value.targets[4]?.outcome, {
          state: "ended",
          terminalStatus: "interrupted",
        });

        // Coalesced follower of ordinal 0 also moved to original_runtime_lost.
        const afterFollower = yield* store.getOperation(opFollower);
        if (Option.isNone(afterFollower)) return assert.fail("expected opFollower");
        assert.deepStrictEqual(afterFollower.value.targets[0]?.outcome, {
          state: "outstanding",
          reason: "original_runtime_lost",
          canSend: false,
          canSettle: false,
        });

        const afterUnissued = yield* store.getOperation(opUnissued);
        if (Option.isNone(afterUnissued)) return assert.fail("expected opUnissued");
        assert.isTrue(afterUnissued.value.operation.settled);
        assert.deepStrictEqual(afterUnissued.value.targets[0]?.outcome, {
          state: "failed",
          reason: "unissued_runtime_lost",
          retryable: false,
        });

        // Only the 2 requeued targets (local_delegate & remote_delegate) can be claimed; provider/force are never reissued.
        const next1 = yield* store.claimNextTarget({ workerId: "new" });
        const next2 = yield* store.claimNextTarget({ workerId: "new" });
        const next3 = yield* store.claimNextTarget({ workerId: "new" });
        if (Option.isNone(next1) || Option.isNone(next2)) {
          return assert.fail("expected two requeued targets");
        }
        assert.isTrue(Option.isNone(next3));
        assert.deepStrictEqual(
          [next1.value.target.ordinal, next2.value.target.ordinal].toSorted((a, b) => a - b),
          [2, 3],
        );
      }).pipe(Effect.provide(makeStoreLayer())),
  );

  it.effect(
    "keeps receipt reads snapshot-consistent across revision transitions and publishes post-commit changes even if the RPC disconnects",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wp2a-p2-1-" });
        const dbPath = path.join(dir, "state.sqlite");

        // Open a real WAL file-backed SQLite database with separate reader and writer handles.
        const writerSqlite = NodeSqliteClient.layer({ filename: dbPath });
        const readerSqlite = NodeSqliteClient.layer({ filename: dbPath, readonly: true });

        const opId = uuid(2101);
        const writerCtx = yield* Layer.build(
          Layer.provideMerge(Layer.fresh(ThreadTaskStopStore.layer), writerSqlite),
        );
        const writerStore = Context.get(writerCtx, ThreadTaskStopStore);
        const writerSql = Context.get(writerCtx, SqlClient.SqlClient);
        yield* writerSql`PRAGMA journal_mode = WAL`;
        yield* runMigrations().pipe(Effect.provideService(SqlClient.SqlClient, writerSql));
        const inserted = yield* writerStore.insertOperation({
          operationId: opId,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: [
            {
              ordinal: 0,
              rowKey: rowKeyA,
              action: "forceStop",
              expectedGeneration: genA,
              targetKind: "force",
              outcome: { state: "accepted" },
            },
          ],
        });
        assert.strictEqual(inserted.kind, "inserted");

        // Intercept the reader SqlClient so it pauses right AFTER reading the operations header
        // and BEFORE reading the target rows, while a real writer commits revision 2 + confirmed.
        const headerRead = yield* Deferred.make<void>();
        const writerCommitted = yield* Deferred.make<void>();
        let armed = true;

        const readerCtx = yield* Layer.build(readerSqlite);
        const readerClient = Context.get(readerCtx, SqlClient.SqlClient);
        const wrappedReaderClient = new Proxy(readerClient, {
          apply(target, thisArg, argArray) {
            const stmt = Reflect.apply(target, thisArg, argArray) as Effect.Effect<
              ReadonlyArray<unknown>,
              SqlError.SqlError
            >;
            const rawParts = Array.isArray(argArray[0]) ? argArray[0].join("") : "";
            if (armed && rawParts.includes("FROM orchestration_v2_thread_task_stop_operations")) {
              armed = false;
              return Effect.tap(stmt, () =>
                Deferred.succeed(headerRead, undefined).pipe(
                  Effect.andThen(Deferred.await(writerCommitted)),
                ),
              );
            }
            return stmt;
          },
        });

        const pausedReaderCtx = yield* Layer.build(
          Layer.fresh(ThreadTaskStopStore.layer).pipe(
            Layer.provide(Layer.succeed(SqlClient.SqlClient, wrappedReaderClient)),
          ),
        );
        const pausedReaderStore = Context.get(pausedReaderCtx, ThreadTaskStopStore);

        const pageFiber = yield* pausedReaderStore
          .readPage({
            threadId,
            audience: "ordinary",
            page: { kind: "targets", operationId: opId },
          })
          .pipe(Effect.forkChild);

        yield* Deferred.await(headerRead);
        const updated = yield* writerStore.recordOutcome({
          operationId: opId,
          ordinal: 0,
          outcome: { state: "confirmed", disposition: "interrupted" },
          source: "evidence",
        });
        assert.isTrue(updated.updated);
        yield* Deferred.succeed(writerCommitted, undefined);

        const page = yield* Fiber.join(pageFiber);
        if (page.kind !== "targets") return assert.fail("expected targets page");
        // Revision and target outcome MUST come from the same snapshot: revision 1 must pair with
        // 'accepted', never revision 1 with revision 2's 'confirmed'.
        if (page.revision === 1) {
          assert.strictEqual(page.targets[0]?.outcome.state, "accepted");
        } else {
          assert.strictEqual(page.revision, 2);
          assert.strictEqual(page.targets[0]?.outcome.state, "confirmed");
        }

        // Part B: Protected post-commit receipt change publication survives immediate RPC disconnect
        // right as commitThreadTaskStopPlan finishes committing in EventSink.
        const harness = makeIntegrationHarness();
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const stopStore = yield* ThreadTaskStopStore;
          const tasksRead = yield* ThreadTasksService;
          const authSessions = yield* AuthSessions.AuthSessionRepository;
          const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;

          const tid = ThreadId.make("thread:p2-1-disconnect");
          yield* createThread(tid);
          yield* sendMessage(tid, "first", "start_immediately");
          yield* sendMessage(tid, "second", "queue_after_active");
          const work = yield* tasksRead.readLocal({
            owner: { environmentId: envId, threadId: tid },
            authority: defaultAuthority,
          });
          const queueCand = work.candidates.find(
            (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
              c.kind === "row" && c.selection.action === "removeQueued",
          )!;

          const commitReturned = yield* Deferred.make<void>();
          const releaseReturn = yield* Deferred.make<void>();
          const wrappedOrchestrator: Orchestrator.OrchestratorV2["Service"] = {
            ...orchestrator,
            commitThreadTaskStopPlan: (input) =>
              orchestrator
                .commitThreadTaskStopPlan(input)
                .pipe(
                  Effect.tap(() =>
                    Deferred.succeed(commitReturned, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseReturn)),
                    ),
                  ),
                ),
          };
          const disconnectingStopService = yield* Effect.provide(
            ThreadTaskStopService,
            Layer.fresh(layerThreadTaskStopService).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, wrappedOrchestrator),
                  Layer.succeed(ThreadTaskStopStore, stopStore),
                  Layer.succeed(ThreadTasksService, tasksRead),
                  Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                  Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                  ManagedPolicy.layerTest().pipe(Layer.orDie),
                ),
              ),
            ),
          );

          const changesQueue = yield* Queue.unbounded<{
            readonly operationId: ThreadTaskRequestId;
          }>();
          const subFiber = yield* stopStore.changes.pipe(
            Stream.runForEach((evt) => Queue.offer(changesQueue, evt).pipe(Effect.asVoid)),
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;

          const disconnectOpId = uuid(2102);
          const rpcFiber = yield* disconnectingStopService
            .apply({
              owner: { environmentId: envId, threadId: tid },
              authority: defaultAuthority,
              request: {
                threadId: tid,
                requestId: disconnectOpId,
                selection: queueCand.selection,
              },
            })
            .pipe(Effect.forkChild);

          // Wait until EventSink committed the receipt, then disconnect (interrupt) the RPC fiber!
          yield* Deferred.await(commitReturned);
          yield* Fiber.interrupt(rpcFiber);
          yield* Effect.yieldNow;

          const observed = yield* Queue.poll(changesQueue);
          yield* Fiber.interrupt(subFiber);
          assert.isTrue(Option.isSome(observed));
          assert.strictEqual(Option.getOrThrow(observed).operationId, disconnectOpId);
        }).pipe(Effect.provide(harness));
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "delivers receipt and schedule change notifications when interrupted during SQL commit finalization",
    () =>
      Effect.gen(function* () {
        // Part 1: Standalone ThreadTaskStopStore.insertOperation and recordOutcome.
        {
          const base = yield* SqlClient.SqlClient;
          let commitGate: Effect.Effect<void> | undefined;
          const wrappedSql = new Proxy(base, {
            get(target, key, receiver) {
              if (key !== "withTransaction") return Reflect.get(target, key, receiver);
              const withTx: SqlClient.SqlClient["withTransaction"] = <A, E, R>(
                transaction: Effect.Effect<A, E, R>,
              ) =>
                target.withTransaction(
                  (commitGate === undefined ? Effect.void : target.afterCommit(commitGate)).pipe(
                    Effect.andThen(transaction),
                  ),
                );
              return withTx;
            },
          });
          const storeCtx = yield* Layer.build(
            Layer.fresh(ThreadTaskStopStore.layer).pipe(
              Layer.provide(Layer.succeed(SqlClient.SqlClient, wrappedSql)),
            ),
          );
          const store = Context.get(storeCtx, ThreadTaskStopStore);

          // 1a. insertOperation interrupted during commit finalization still publishes store.changes.
          const insertCommitted = yield* Deferred.make<void>();
          const finishInsertCommit = yield* Deferred.make<void>();
          const insertObserved = yield* Deferred.make<ThreadTaskRequestId>();
          const insertOpId = uuid(2110);
          const insertSub = yield* store.changes.pipe(
            Stream.filter((evt) => evt.operationId === insertOpId),
            Stream.take(1),
            Stream.runForEach((evt) => Deferred.succeed(insertObserved, evt.operationId)),
            Effect.forkChild({ startImmediately: true }),
          );
          commitGate = Deferred.succeed(insertCommitted, undefined).pipe(
            Effect.andThen(Deferred.await(finishInsertCommit)),
          );
          const insertWriter = yield* store
            .insertOperation({
              operationId: insertOpId,
              threadId,
              operationKind: "tasks",
              selectionKind: "row",
              requestMethod: "applyThreadTaskAction",
              destinationEnvironmentId: envId,
              principal: "op-commit-int",
              audience: "ordinary",
              canonicalRequestDigest: digest,
              targets: [
                {
                  ordinal: 0,
                  rowKey: rowKeyA,
                  action: "forceStop",
                  targetKind: "force",
                  outcome: { state: "accepted" },
                },
              ],
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(insertCommitted);
          yield* Effect.withFiber((fiber) =>
            Effect.sync(() => insertWriter.interruptUnsafe(fiber.id)),
          );
          yield* Deferred.succeed(finishInsertCommit, undefined);
          assert.isTrue(Exit.isFailure(yield* Fiber.await(insertWriter)));
          commitGate = undefined;
          assert.strictEqual(
            Option.getOrThrow(yield* store.getOperation(insertOpId)).operation.revision,
            1,
          );
          yield* Effect.yieldNow;
          assert.isTrue(Option.isSome(yield* Deferred.poll(insertObserved)));
          assert.strictEqual(yield* Deferred.await(insertObserved), insertOpId);
          yield* Fiber.interrupt(insertSub);

          // 1b. recordOutcome interrupted during commit finalization still publishes store.changes.
          const outcomeCommitted = yield* Deferred.make<void>();
          const finishOutcomeCommit = yield* Deferred.make<void>();
          const outcomeObserved = yield* Deferred.make<ThreadTaskRequestId>();
          const outcomeSub = yield* store.changes.pipe(
            Stream.filter((evt) => evt.operationId === insertOpId),
            Stream.take(1),
            Stream.runForEach((evt) => Deferred.succeed(outcomeObserved, evt.operationId)),
            Effect.forkChild({ startImmediately: true }),
          );
          commitGate = Deferred.succeed(outcomeCommitted, undefined).pipe(
            Effect.andThen(Deferred.await(finishOutcomeCommit)),
          );
          const outcomeWriter = yield* store
            .recordOutcome({
              operationId: insertOpId,
              ordinal: 0,
              outcome: { state: "confirmed", disposition: "interrupted" },
              source: "evidence",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(outcomeCommitted);
          yield* Effect.withFiber((fiber) =>
            Effect.sync(() => outcomeWriter.interruptUnsafe(fiber.id)),
          );
          yield* Deferred.succeed(finishOutcomeCommit, undefined);
          assert.isTrue(Exit.isFailure(yield* Fiber.await(outcomeWriter)));
          commitGate = undefined;
          const afterOutcome = Option.getOrThrow(yield* store.getOperation(insertOpId));
          assert.strictEqual(afterOutcome.operation.revision, 2);
          assert.deepStrictEqual(afterOutcome.targets[0]?.outcome, {
            state: "confirmed",
            disposition: "interrupted",
          });
          yield* Effect.yieldNow;
          assert.isTrue(Option.isSome(yield* Deferred.poll(outcomeObserved)));
          assert.strictEqual(yield* Deferred.await(outcomeObserved), insertOpId);
          yield* Fiber.interrupt(outcomeSub);
        }

        // Part 2: ScheduledTaskService.applyThreadTaskScheduleAction (schedule Pause) interrupted
        // during commit finalization still publishes both schedule invalidation and receipt change.
        {
          const schedProjectId = ProjectId.make("project:sched-commit-notify");
          let scheduleCommitGate: Effect.Effect<void> | undefined;
          const database = SqlitePersistence.layerMemory;
          const replayLayer = ProviderReplayHarness.layerWithRegistry(
            { name: "wp2a-schedule-commit-notify" },
            ProviderAdapterRegistry.layerFromAdapters([
              {
                instanceId,
                driver: ProviderDriverKind.make("codex"),
                getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
                planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"],
            ]),
            { databaseLayer: database, runEffectWorker: false },
          );
          const wrappedScheduledLayer = Layer.unwrap(
            Effect.gen(function* () {
              const baseSql = yield* SqlClient.SqlClient;
              const wrapped = new Proxy(baseSql, {
                get(target, key, receiver) {
                  if (key !== "withTransaction") return Reflect.get(target, key, receiver);
                  const withTx: SqlClient.SqlClient["withTransaction"] = <A, E, R>(
                    transaction: Effect.Effect<A, E, R>,
                  ) =>
                    target.withTransaction(
                      (scheduleCommitGate === undefined
                        ? Effect.void
                        : target.afterCommit(scheduleCommitGate)
                      ).pipe(Effect.andThen(transaction)),
                    );
                  return withTx;
                },
              });
              return ScheduledTaskService.layer.pipe(
                Layer.provide(Layer.succeed(SqlClient.SqlClient, wrapped)),
              );
            }),
          );
          const schedBaseLayer = Layer.mergeAll(
            database,
            replayLayer,
            NodeCrypto.layer,
            NodeServices.layer,
            ManagedPolicy.layerTest().pipe(Layer.orDie),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  projectId: schedProjectId,
                  archivedAt: null,
                  deletedAt: null,
                } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/tmp/t3-sched-commit-notify",
            }),
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          );

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const schedules = yield* ScheduledTaskService.ScheduledTaskService;
            const store = yield* ThreadTaskStopStore;
            const sql = yield* SqlClient.SqlClient;
            const tid = ThreadId.make("thread:sched-commit-notify");
            const scheduleId = ScheduledTaskId.make("schedule:commit-notify");
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("create:sched-commit-notify"),
              threadId: tid,
              projectId: schedProjectId,
              title: "Schedule commit notify",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* schedules.upsert({
              id: scheduleId,
              title: "Notify check",
              prompt: "Check prompt",
              enabled: true,
              schedule: { type: "interval", everyMs: 60_000 },
              projectId: schedProjectId,
              threadId: tid,
              threadMode: "continue",
              workspaceStrategy: { type: "root" },
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
            });
            const genRows = yield* sql<{
              readonly config_generation: string;
            }>`SELECT config_generation FROM scheduled_tasks WHERE task_id = ${scheduleId}`;
            const configGeneration = genRows[0]!.config_generation;
            const owner = { environmentId: envId, threadId: tid };
            const fence = { kind: "schedule" as const, scheduleId, configGeneration };
            const selection = {
              kind: "row" as const,
              action: "pauseSchedule" as const,
              locator: { kind: "schedule" as const, scheduleId },
              expectedGeneration: computeThreadTaskGeneration({
                destinationEnvironmentId: envId,
                threadId: tid,
                action: "pauseSchedule",
                fence,
              }),
            };
            const work: ThreadTaskActiveWork = {
              owner,
              ownerAvailability: "complete",
              sources: [],
              rows: [],
              backgroundOwners: [],
              candidates: [
                {
                  owner,
                  rowKey: rowKeyA,
                  kind: "row",
                  selection,
                  fence,
                },
              ],
            };
            const stopService = yield* ThreadTaskStopService.pipe(
              Effect.provide(
                Layer.fresh(layerThreadTaskStopService).pipe(
                  Layer.provide(
                    Layer.succeed(ThreadTasksService, {
                      readLocal: () => Effect.succeed(work),
                      readSnapshot: () => Effect.die("unused"),
                      subscribe: () => Stream.empty,
                    }),
                  ),
                ),
              ),
            );

            const opId = uuid(2111);
            const schedCommitted = yield* Deferred.make<void>();
            const finishSchedCommit = yield* Deferred.make<void>();
            const receiptNotified = yield* Deferred.make<ThreadTaskRequestId>();
            const scheduleDisabledNotified = yield* Deferred.make<boolean>();

            const receiptSub = yield* store.changes.pipe(
              Stream.filter((evt) => evt.operationId === opId),
              Stream.take(1),
              Stream.runForEach((evt) => Deferred.succeed(receiptNotified, evt.operationId)),
              Effect.forkChild({ startImmediately: true }),
            );
            const scheduleSub = yield* schedules.subscribeList().pipe(
              Stream.filter((list) =>
                list.tasks.some((task) => task.id === scheduleId && task.enabled === false),
              ),
              Stream.take(1),
              Stream.runForEach(() => Deferred.succeed(scheduleDisabledNotified, true)),
              Effect.forkChild({ startImmediately: true }),
            );

            scheduleCommitGate = Deferred.succeed(schedCommitted, undefined).pipe(
              Effect.andThen(Deferred.await(finishSchedCommit)),
            );
            const pauseFiber = yield* stopService
              .apply({
                owner,
                authority: defaultAuthority,
                request: { threadId: tid, requestId: opId, selection },
              })
              .pipe(Effect.forkChild);

            yield* Deferred.await(schedCommitted);
            yield* Effect.withFiber((fiber) =>
              Effect.sync(() => pauseFiber.interruptUnsafe(fiber.id)),
            );
            yield* Deferred.succeed(finishSchedCommit, undefined);
            assert.isTrue(Exit.isFailure(yield* Fiber.await(pauseFiber)));
            scheduleCommitGate = undefined;

            const [schedRow] = yield* sql<{ readonly enabled: number }>`
              SELECT enabled FROM scheduled_tasks WHERE task_id = ${scheduleId}
            `;
            assert.strictEqual(schedRow?.enabled, 0);
            const persisted = Option.getOrThrow(yield* store.getOperation(opId));
            assert.deepStrictEqual(persisted.targets[0]?.outcome, {
              state: "confirmed",
              disposition: "paused",
            });
            yield* Effect.yieldNow;
            assert.isTrue(Option.isSome(yield* Deferred.poll(receiptNotified)));
            assert.strictEqual(yield* Deferred.await(receiptNotified), opId);
            assert.isTrue(yield* Deferred.await(scheduleDisabledNotified));
            yield* Fiber.interrupt(receiptSub);
            yield* Fiber.interrupt(scheduleSub);
          }).pipe(Effect.provide(wrappedScheduledLayer.pipe(Layer.provideMerge(schedBaseLayer))));
        }
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "uses partial indexes without full table scans or temp B-trees for claim, due-time, drain, coalesce, and reconciliation queries",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const baseSql = yield* SqlClient.SqlClient;
        const captured: Array<{
          readonly label: string;
          readonly sqlText: string;
          readonly params: ReadonlyArray<unknown>;
        }> = [];
        let currentLabel = "";
        const transactions = new Map<string, number>();
        const proxiedSql = new Proxy(baseSql, {
          get(target, property, receiver) {
            if (property !== "withTransaction") return Reflect.get(target, property, receiver);
            return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              baseSql.withTransaction(
                Effect.sync(() => {
                  transactions.set(currentLabel, (transactions.get(currentLabel) ?? 0) + 1);
                }).pipe(Effect.andThen(effect)),
              );
          },
          apply(target, thisArg, argArray) {
            const stmt = Reflect.apply(target, thisArg, argArray);
            if (currentLabel.length > 0 && Array.isArray(argArray[0])) {
              const [sqlText, params] = stmt.compile();
              const normalized = sqlText.trimStart().toUpperCase();
              if (
                normalized.startsWith("SELECT") &&
                ((sqlText.includes("orchestration_v2_thread_task_stop_targets") &&
                  !sqlText.includes("WHERE operation_id =")) ||
                  sqlText.includes("orchestration_v2_effect_outbox"))
              ) {
                captured.push({ label: currentLabel, sqlText, params });
              }
            }
            return stmt;
          },
        });

        const storeCtx = yield* Layer.build(
          Layer.fresh(ThreadTaskStopStore.layer).pipe(
            Layer.provide(Layer.succeed(SqlClient.SqlClient, proxiedSql)),
          ),
        );
        const store = Context.get(storeCtx, ThreadTaskStopStore);

        // Seed 150 settled historical receipts so SQLite's planner sees realistic terminal volume.
        for (let i = 0; i < 150; i += 1) {
          yield* store.insertOperation({
            operationId: uuid(2600 + i),
            threadId,
            operationKind: "tasks",
            selectionKind: "row",
            requestMethod: "applyThreadTaskAction",
            destinationEnvironmentId: envId,
            principal: "op-1",
            audience: "ordinary",
            canonicalRequestDigest: digest,
            targets: [
              {
                ordinal: 0,
                rowKey: rowKeyA,
                action: "removeQueued",
                expectedGeneration: genA,
                targetKind: "sync",
                outcome: { state: "confirmed", disposition: "removed" },
              },
            ],
          });
        }
        // Seed 150 historical provider-turn.start outbox rows plus one target start row on threadId.
        const seedNowIso = DateTime.formatIso(yield* DateTime.now);
        for (let i = 0; i < 150; i += 1) {
          const histRunId = `run:hist-start-${i}`;
          const payloadJson = JSON.stringify({
            type: "provider-turn.start",
            threadId,
            runId: histRunId,
          });
          yield* baseSql`
            INSERT INTO orchestration_v2_effect_outbox (
              effect_id, command_id, thread_id, effect_type, payload_json, status,
              attempt_count, available_at, created_at, updated_at, completed_at
            ) VALUES (
              ${`effect:hist-start-${i}`}, ${`cmd:hist-start-${i}`}, ${threadId},
              'provider-turn.start', ${payloadJson}, 'succeeded',
              1, ${seedNowIso}, ${seedNowIso}, ${seedNowIso}, ${seedNowIso}
            )
          `;
        }
        const targetStartRunId = RunId.make("run:target-start");
        const targetStartPayload = JSON.stringify({
          type: "provider-turn.start",
          threadId,
          runId: targetStartRunId,
        });
        yield* baseSql`
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status,
            attempt_count, available_at, created_at, updated_at, completed_at
          ) VALUES (
            'effect:target-start', 'cmd:target-start', ${threadId},
            'provider-turn.start', ${targetStartPayload}, 'succeeded',
            1, ${seedNowIso}, ${seedNowIso}, ${seedNowIso}, ${seedNowIso}
          )
        `;

        currentLabel = "preAnalyze:getRunStartEffectIds";
        assert.deepStrictEqual(
          yield* store.getRunStartEffectIds({ threadId, runId: targetStartRunId }),
          ["effect:target-start"],
        );
        currentLabel = "";

        yield* baseSql`ANALYZE`;

        currentLabel = "postAnalyze:getRunStartEffectIds";
        assert.deepStrictEqual(
          yield* store.getRunStartEffectIds({ threadId, runId: targetStartRunId }),
          ["effect:target-start"],
        );
        currentLabel = "";

        // Capture idle worker queries when only settled receipts exist.
        currentLabel = "idle:claimNextTarget";
        assert.isTrue(Option.isNone(yield* store.claimNextTarget({ workerId: "w-idle" })));
        currentLabel = "idle:composerGateOff";
        assert.isTrue(
          Option.isNone(yield* store.claimNextTarget({ workerId: "w-idle", composer: "disabled" })),
        );
        const statementsAt = (label: string) =>
          captured
            .filter((entry) => entry.label === label)
            .map(({ sqlText, params }) => ({ sqlText, params }));
        assert.deepEqual(
          statementsAt("idle:claimNextTarget"),
          statementsAt("idle:composerGateOff"),
        );
        assert.equal(statementsAt("idle:claimNextTarget").length, 2);
        assert.equal(transactions.get("idle:claimNextTarget"), 1);
        assert.equal(transactions.get("idle:composerGateOff"), 1);
        currentLabel = "idle:nextClaimableAt";
        assert.isTrue(Option.isNone(yield* store.nextClaimableAt()));
        currentLabel = "idle:hasWorkForDrain";
        assert.isFalse(yield* store.hasWorkForDrain());
        const exactBlocked = {
          providerClaimsBlocked: () => true,
          reserve: () => assert.fail("blocked provider claims cannot reserve"),
          activeKeys: () => [{ operationId: uuid(7990), ordinal: 0 }],
        };
        currentLabel = "blocked:claimNextTarget";
        assert.isTrue(
          Option.isNone(yield* store.claimNextTarget({ workerId: "w-idle", exact: exactBlocked })),
        );
        currentLabel = "blocked:nextClaimableAt";
        assert.isTrue(Option.isNone(yield* store.nextClaimableAt(exactBlocked)));
        currentLabel = "blocked:hasWorkForDrain";
        assert.isFalse(yield* store.hasWorkForDrain(exactBlocked));
        currentLabel = "";

        // Seed one future pending target, one claimable local_delegate (to expire), and one coalesceable provider target.
        const now = yield* DateTime.now;
        const futureIso = DateTime.formatIso(DateTime.addDuration(now, Duration.seconds(60)));
        const opFuture = uuid(2800);
        yield* store.insertOperation({
          operationId: opFuture,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: [
            {
              ordinal: 0,
              rowKey: rowKeyA,
              action: "interruptRemoteDelegatedTurn",
              targetKind: "remote_delegate",
              outcome: { state: "accepted" },
              availableAt: futureIso,
            },
          ],
        });

        const opLease = uuid(2801);
        yield* store.insertOperation({
          operationId: opLease,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-1",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: [
            {
              ordinal: 0,
              rowKey: rowKeyB,
              action: "cancelDelegateStart",
              targetKind: "local_delegate",
              coalesceKey: "ck:p2-6-plan",
              outcome: { state: "accepted" },
            },
          ],
        });

        // Claim opLease with a short lease, then check coalesce lookup & expired-claim recovery.
        const firstClaim = yield* store.claimNextTarget({
          workerId: "w-1",
          leaseDurationMs: 1_000,
        });
        assert.isTrue(Option.isSome(firstClaim));

        currentLabel = "active:coalesce";
        yield* store.insertOperation({
          operationId: uuid(2802),
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: "op-2",
          audience: "ordinary",
          canonicalRequestDigest: digest,
          targets: [
            {
              ordinal: 0,
              rowKey: rowKeyB,
              action: "cancelDelegateStart",
              targetKind: "local_delegate",
              coalesceKey: "ck:p2-6-plan",
              outcome: { state: "accepted" },
            },
          ],
        });
        currentLabel = "active:nextClaimableAt";
        const nextDue = yield* store.nextClaimableAt();
        assert.isTrue(Option.isSome(nextDue));
        // Lease expiry (+1s) is earlier than future pending (+60s).
        assert.strictEqual(
          DateTime.toEpochMillis(Option.getOrThrow(nextDue)),
          DateTime.toEpochMillis(now) + 1_000,
        );
        currentLabel = "active:hasWorkForDrain";
        assert.isTrue(yield* store.hasWorkForDrain());

        // Advance clock past lease expiry and reclaim opLease.
        yield* TestClock.adjust("2 seconds");
        currentLabel = "active:reclaimExpired";
        const reclaimed = yield* store.claimNextTarget({ workerId: "w-2" });
        assert.isTrue(Option.isSome(reclaimed));
        assert.strictEqual(Option.getOrThrow(reclaimed).target.operationId, opLease);

        currentLabel = "active:reconcile";
        yield* store.reconcileAfterProcessLoss();
        currentLabel = "";

        assert.isAbove(captured.length, 0);
        for (const entry of captured) {
          const planRows = yield* baseSql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${entry.sqlText}`,
            entry.params,
          );
          const details = planRows.map((row) => row.detail);
          const joined = details.join(" | ");
          // Never scan the full targets or outbox table (which contain historical rows).
          assert.isFalse(
            details.some(
              (detail) =>
                (detail.includes("SCAN orchestration_v2_thread_task_stop_targets") ||
                  detail.includes("SCAN orchestration_v2_effect_outbox")) &&
                !detail.includes("USING INDEX") &&
                !detail.includes("USING COVERING INDEX"),
            ),
            `[${entry.label}] full table scan detected: ${joined}`,
          );
          // Never allocate a temporary B-tree sort for claim, due-time, drain, coalesce, or start lookup.
          assert.isFalse(
            details.some((detail) => detail.includes("USE TEMP B-TREE")),
            `[${entry.label}] temp B-tree detected: ${joined}`,
          );
          if (entry.sqlText.includes("orchestration_v2_effect_outbox")) {
            assert.isTrue(
              details.some(
                (detail) =>
                  detail.includes("SEARCH orchestration_v2_effect_outbox USING") &&
                  detail.includes("orchestration_v2_effect_outbox_start_run_idx") &&
                  detail.includes("thread_id=? AND <expr>=?"),
              ),
              `[${entry.label}] expected exact index seek on orchestration_v2_effect_outbox_start_run_idx, got: ${joined}`,
            );
          } else {
            // Must bind to one of the unsettled partial indexes (terminal receipts never enter them).
            assert.isTrue(
              details.some(
                (detail) =>
                  detail.includes("orchestration_v2_thread_task_stop_targets_pending_claim_idx") ||
                  detail.includes("orchestration_v2_thread_task_stop_targets_claimed_claim_idx") ||
                  detail.includes("orchestration_v2_thread_task_stop_targets_coalesce_idx") ||
                  detail.includes("orchestration_v2_thread_task_stop_targets_unsettled_idx") ||
                  detail.includes("orchestration_v2_thread_task_stop_targets_leader_idx"),
              ),
              `[${entry.label}] expected partial index seek, got: ${joined}`,
            );
          }
        }
      }).pipe(Effect.scoped, Effect.provide(makeStoreLayer())),
  );
});

function makeIntegrationHarness(options?: {
  readonly extraCandidates?: (threadId: ThreadId) => Effect.Effect<
    {
      readonly rows: ReadonlyArray<ThreadTaskActiveWork["rows"][number]>;
      readonly candidates: ReadonlyArray<ThreadTaskCandidate>;
    },
    never
  >;
  readonly providerIssuer?: ThreadTaskProviderStopIssuer["Service"];
  readonly includeThreadTasksService?: boolean;
  readonly useLiveTasks?: boolean;
  readonly readLocalCount?: Ref.Ref<number>;
  readonly onStartAttempt?: Ref.Ref<number>;
  readonly wrapSql?: (sql: SqlClient.SqlClient) => SqlClient.SqlClient;
  readonly exactAdapter?: ProviderAdapter.ProviderAdapterV2["Service"];
  readonly databaseLayer?: Layer.Layer<
    SqlClient.SqlClient,
    Layer.Error<ReturnType<typeof SqlitePersistence.layerFromPath>>
  >;
}) {
  const layerDatabase =
    options?.wrapSql === undefined
      ? (options?.databaseLayer ?? SqlitePersistence.layerMemory)
      : Layer.effect(SqlClient.SqlClient, Effect.map(SqlClient.SqlClient, options.wrapSql)).pipe(
          Layer.provide(SqlitePersistence.layerMemory),
        );
  const adapter = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () =>
      (options?.onStartAttempt !== undefined
        ? Ref.update(options.onStartAttempt, (n) => n + 1)
        : Effect.void
      ).pipe(Effect.andThen(Effect.die("provider session not expected to start"))),
  } as ProviderAdapter.ProviderAdapterV2["Service"];

  const layerManagedPolicy = ManagedPolicy.layerTest().pipe(Layer.orDie);
  const layerServerSettings = Layer.unwrap(
    Effect.map(ManagedPolicy.ManagedPolicy, (policy) =>
      ServerSettings.layerTest({ responseStreamingMode: "turn" }, policy.summary),
    ),
  ).pipe(Layer.provide(layerManagedPolicy), Layer.orDie);
  const replayBase = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-task-stop-service" },
    ProviderAdapterRegistry.layerFromAdapters([options?.exactAdapter ?? adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      serverSettingsLayer: layerServerSettings,
    },
  );

  const buildLocalWork = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if (options?.readLocalCount !== undefined) {
        yield* Ref.update(options.readLocalCount, (n) => n + 1);
      }
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const stopStore = yield* ThreadTaskStopStore;
      const sql = yield* SqlClient.SqlClient;
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const owner = { environmentId: envId, threadId };
      const candidates: Array<ThreadTaskCandidate> = [];
      const rows: Array<ThreadTaskActiveWork["rows"][number]> = [];
      let seq = 1;
      const mkKey = (n: number) => n.toString(16).padStart(64, "0") as ThreadTaskKey;

      for (const run of projection.runs) {
        if (run.status === "queued") {
          const msg = projection.messages.find((m) => m.id === run.userMessageId);
          const origin =
            msg?.delegatedCompletion !== undefined
              ? ("delegatedCompletion" as const)
              : msg?.creationSource === "provider" && msg.notification !== undefined
                ? ("providerNotification" as const)
                : msg?.scheduledTaskId !== undefined
                  ? ("scheduled" as const)
                  : msg?.createdBy === "agent"
                    ? ("agent" as const)
                    : msg?.creationSource === "server"
                      ? ("server" as const)
                      : ("human" as const);
          const qg = Option.getOrElse(
            yield* stopStore.getRunQueueGeneration({ threadId, runId: run.id }),
            () => "",
          );
          const fence = {
            kind: "queue" as const,
            runId: run.id,
            messageId: run.userMessageId,
            attemptId: run.activeAttemptId,
            queueGeneration: qg,
            origin,
            held: run.queueHeld === true,
          };
          const expectedGeneration = computeThreadTaskGeneration({
            destinationEnvironmentId: envId,
            threadId,
            action: "removeQueued",
            fence,
          });
          const rowKey = mkKey(seq++);
          const selection = {
            kind: "row" as const,
            action: "removeQueued" as const,
            locator: { kind: "run" as const, runId: run.id },
            expectedGeneration,
          };
          candidates.push({ rowKey, owner, kind: "row", selection, fence });
          rows.push({
            key: rowKey,
            kind: "queue",
            status: run.queueHeld === true ? "held" : "waiting",
            origin,
            ordinal: run.ordinal,
            ...(run.queuePosition !== undefined ? { queuePosition: run.queuePosition } : {}),
            requestedAt: run.requestedAt,
            control: selection,
          });
        } else if (run.status === "starting" && run.activeAttemptId !== null) {
          const pendingEffects = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND effect_type = 'provider-turn.start'
              AND status = 'pending'
              AND attempt_count = 0
              AND json_extract(payload_json, '$.runId') = ${run.id}
          `.pipe(Effect.orElseSucceed(() => []));
          const effectId = pendingEffects.length === 1 ? pendingEffects[0]?.effect_id : undefined;
          if (effectId !== undefined) {
            const fence = {
              kind: "initialStart" as const,
              runId: run.id,
              attemptId: run.activeAttemptId,
              effectId,
            };
            const expectedGeneration = computeThreadTaskGeneration({
              destinationEnvironmentId: envId,
              threadId,
              action: "cancelStart",
              fence,
            });
            const rowKey = mkKey(seq++);
            const selection = {
              kind: "row" as const,
              action: "cancelStart" as const,
              locator: { kind: "run" as const, runId: run.id },
              expectedGeneration,
            };
            candidates.push({ rowKey, owner, kind: "row", selection, fence });
            rows.push({
              key: rowKey,
              kind: "run",
              status: "starting",
              control: selection,
            });
          }
        }

        if (run.delegatedCompletion?.disposition === "open") {
          const members = projection.subagents
            .filter((t) => t.origin === "app_owned" && t.runId === run.id)
            .map((t) => ({
              taskId: t.id,
              state: t.completionDelivery?.state ?? ("pending" as const),
              observedByRunId: t.completionDelivery?.observedByRunId ?? null,
            }))
            .toSorted((a, b) => a.taskId.localeCompare(b.taskId));
          const fence = {
            kind: "completionCohort" as const,
            parentRunId: run.id,
            nextGeneration: run.delegatedCompletion.nextGeneration,
            deliveryMessageId: run.delegatedCompletion.delivery?.messageId ?? null,
            members,
          };
          const expectedGeneration = computeThreadTaskGeneration({
            destinationEnvironmentId: envId,
            threadId,
            action: "closeCompletionCohort",
            fence,
          });
          const rowKey = mkKey(seq++);
          candidates.push({ rowKey, owner, kind: "completionCohort", expectedGeneration, fence });
          rows.push({
            key: rowKey,
            kind: "completionWake",
            control: { kind: "readOnly", reason: "phase_unsupported" },
          });
        }
      }

      for (const link of projection.thread.pullRequests ?? []) {
        if (link.watch?.watchGeneration === undefined) continue;
        const key = { host: link.host, repository: link.repository, number: link.number };
        const fence = {
          kind: "watch" as const,
          key,
          watchGeneration: link.watch.watchGeneration,
        };
        const expectedGeneration = computeThreadTaskGeneration({
          destinationEnvironmentId: envId,
          threadId,
          action: "unwatch",
          fence,
        });
        const rowKey = mkKey(seq++);
        const selection = {
          kind: "row" as const,
          action: "unwatch" as const,
          locator: { kind: "watch" as const, ...key },
          expectedGeneration,
        };
        candidates.push({ rowKey, owner, kind: "row", selection, fence });
        rows.push({ key: rowKey, kind: "watch", control: selection });
      }

      if (options?.extraCandidates !== undefined) {
        const extra = yield* options.extraCandidates(threadId);
        rows.push(...extra.rows);
        candidates.push(...extra.candidates);
      }

      return {
        owner,
        ownerAvailability: "complete",
        sources: [],
        rows,
        candidates,
        backgroundOwners: [],
      } satisfies ThreadTaskActiveWork;
    });

  const layerTasksFixture =
    options?.includeThreadTasksService === false
      ? Layer.empty
      : Layer.effect(
          ThreadTasksService,
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const stopStore = yield* ThreadTaskStopStore;
            const sql = yield* SqlClient.SqlClient;
            return ThreadTasksService.of({
              readLocal: ({ owner }) =>
                buildLocalWork(owner.threadId).pipe(
                  Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
                  Effect.provideService(ThreadTaskStopStore, stopStore),
                  Effect.provideService(SqlClient.SqlClient, sql),
                  Effect.orDie,
                ),
              readSnapshot: () => Effect.die("unused"),
              subscribe: () => Stream.empty,
            });
          }),
        );

  const layerTasks = options?.useLiveTasks
    ? layerThreadTasksService.pipe(
        Layer.provide(
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            listForThread: () => Effect.succeed([]),
          }),
        ),
      )
    : layerTasksFixture;

  const layerProviderIssuer =
    options?.providerIssuer === undefined
      ? Layer.empty
      : Layer.succeed(ThreadTaskProviderStopIssuer, options.providerIssuer);

  const layerStopWorker = Layer.fresh(layerThreadTaskStopWorker).pipe(
    Layer.provide(layerProviderIssuer),
  );
  const layerStopService = Layer.fresh(layerThreadTaskStopService).pipe(
    Layer.provide(Layer.mergeAll(layerTasks, layerProviderIssuer)),
  );
  const layerRecovery = Layer.fresh(ProviderRuntimeRecoveryService.layer).pipe(
    Layer.provide(Layer.merge(ProjectStore.layer, IdAllocator.layer)),
  );
  const layerEffectWorkerWithStop = Layer.fresh(EffectWorker.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStopWorker,
        Layer.succeed(
          EffectWorker.OrchestrationEffectExecutorV2,
          EffectWorker.OrchestrationEffectExecutorV2.of({
            execute: (effect) =>
              effect.request.type === "provider-turn.start" && options?.onStartAttempt !== undefined
                ? Ref.update(options.onStartAttempt, (n) => n + 1)
                : Effect.void,
          }),
        ),
      ),
    ),
  );

  const baseLayer = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    AuthSessions.layer.pipe(Layer.provide(layerDatabase)),
    TeamHostEnrollments.layer.pipe(Layer.provide(layerDatabase)),
    layerManagedPolicy,
    layerServerSettings,
    replayBase,
  );
  const seedDefaultSession = Layer.effectDiscard(
    Effect.gen(function* () {
      const authSessions = yield* AuthSessions.AuthSessionRepository;
      const now = yield* DateTime.now;
      yield* authSessions.createIfAbsent({
        sessionId: defaultAuthority.sessionId,
        subject: defaultAuthority.principal,
        scopes: [...defaultAuthority.scopes],
        method: "browser-session-cookie",
        client: {
          label: "Default test operator",
          ipAddress: null,
          userAgent: null,
          deviceType: "unknown",
          os: null,
          browser: null,
        },
        issuedAt: now,
        expiresAt: DateTime.add(now, { days: 30 }),
      });
    }),
  ).pipe(Layer.provide(baseLayer));
  const overrideLayer = Layer.mergeAll(
    layerStopService,
    layerStopWorker,
    layerEffectWorkerWithStop,
    layerRecovery,
    layerTasks,
  ).pipe(Layer.provide(baseLayer));

  return Layer.mergeAll(baseLayer, seedDefaultSession, overrideLayer).pipe(
    Layer.provide(NodeCrypto.layer),
  );
}

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:tasks-stop"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

const sendMessage = (
  threadId: ThreadId,
  text: string,
  dispatchMode: "start_immediately" | "queue_after_active",
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`msg:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type: dispatchMode },
      createdBy: "user",
      creationSource: "web",
    });
  });

const finishChildRunWithAnswer = (
  childId: ThreadId,
  runId: RunId,
  answerText: string,
  tag: string,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const proj = yield* orchestrator.getThreadProjection(childId);
    const run = proj.runs.find((r) => r.id === runId)!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`child-msg:${tag}`),
          type: "message.updated",
          threadId: childId,
          runId,
          occurredAt: now,
          payload: {
            id: MessageId.make(`msg:child:${tag}`),
            threadId: childId,
            runId,
            nodeId: null,
            role: "assistant",
            text: answerText,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`child-run-done:${tag}`),
          type: "run.updated",
          threadId: childId,
          runId,
          occurredAt: now,
          payload: { ...run, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
  });

/**
 * Creates a genuinely queued delegated follow-up run through the real orchestrator writers:
 * 1. Spawns initial delegated task and completes its run through EventSink + recoverDelegatedTasks.
 * 2. Sends an active follow-up run (creates a new app-owned follow-up task on parent).
 * 3. Sends a queued follow-up run (bound to that follow-up task with a real SQLite queue_generation).
 */
const createQueuedFollowupDelegate = (
  parentId: ThreadId,
  parentRun: { readonly id: RunId; readonly rootNodeId: NodeId | null },
  suffix: string,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`delegate:orig:${suffix}`),
      parentThreadId: parentId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: `Initial task ${suffix}`,
      title: `Task ${suffix}`,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    const origTask = (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
      (s) => s.prompt === `Initial task ${suffix}`,
    )!;
    const childId = origTask.childThreadId!;
    const origRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
    yield* finishChildRunWithAnswer(
      childId,
      origRun.id,
      `Initial answer ${suffix}`,
      `orig:${suffix}`,
    );
    yield* orchestrator.recoverDelegatedTasks;

    // Follow-up #1 starts immediately on the child; follow-up #2 queues behind it and receives
    // its own app-owned follow-up task row on parent plus a real SQLite queue_generation.
    yield* sendMessage(childId, `followup-active-${suffix}`, "start_immediately");
    yield* sendMessage(childId, `followup-queued-${suffix}`, "queue_after_active");
    const childProj = yield* orchestrator.getThreadProjection(childId);
    const queuedRun = childProj.runs.find(
      (r) => r.status === "queued" && r.delegatedTaskId !== undefined,
    )!;
    const parentProj = yield* orchestrator.getThreadProjection(parentId);
    const followupTask = parentProj.subagents.find((s) => s.id === queuedRun.delegatedTaskId)!;
    return { childId, task: followupTask, queuedRun };
  });

describe("ThreadTaskStopService integration", () => {
  it.effect("recognizes an ended queued message using the origin in its published proof", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const tasks = yield* ThreadTasksService;
      const stop = yield* ThreadTaskStopService;
      const tid = ThreadId.make("thread:ended-server-queued-message");
      const owner = { environmentId: envId, threadId: tid };
      yield* createThread(tid);
      yield* sendMessage(tid, "first", "start_immediately");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:ended-server-queued-message"),
        threadId: tid,
        messageId: MessageId.make("msg:ended-server-queued-message"),
        text: "User input delivered by the server",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "server",
      });
      const snapshot = yield* tasks.readSnapshot({
        owner,
        authority: defaultAuthority,
        actions: { enabled: Effect.succeed(true), changes: Stream.empty },
      });
      const row = snapshot.rows.find((candidate) => candidate.kind === "queue");
      assert(row?.kind === "queue");
      assert.strictEqual(row.origin, "human");
      const selection = row.control;
      assert(selection.kind === "row" && selection.action === "removeQueued");
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel:ended-server-queued-message"),
        threadId: tid,
        runId: selection.locator.runId,
      });
      const result = yield* stop.apply({
        owner,
        authority: defaultAuthority,
        request: { threadId: tid, requestId: uuid(2411), selection },
      });
      assert.strictEqual(result.receipt.totals.ended, 1);
      assert.strictEqual(result.receipt.totals.refused, 0);
    }).pipe(Effect.provide(makeIntegrationHarness({ useLiveTasks: true }))),
  );

  it.effect.each([
    "native-turn",
    "workspace-preparation",
    "later-attempt",
    "missing-root",
    "missing-provider-thread",
  ] as const)("withholds cancelStart for %s", (reason) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const tasks = yield* ThreadTasksService;
      const now = yield* DateTime.now;
      const actions = { enabled: Effect.succeed(true), changes: Stream.empty };
      const tid = ThreadId.make(`thread:start-eligibility:${reason}`);
      const input = {
        owner: { environmentId: envId, threadId: tid },
        authority: defaultAuthority,
        actions,
      };
      yield* createThread(tid);
      yield* sendMessage(tid, "start", "start_immediately");
      const {
        runs: [run],
        attempts: [attempt],
      } = yield* orchestrator.getThreadProjection(tid);
      assert(run?.rootNodeId && run.providerThreadId && attempt);
      const before = yield* tasks.readSnapshot(input);
      assert.strictEqual(before.rows.find((row) => row.kind === "run")?.control.kind, "row");
      assert.isDefined(before.stopAll);

      const event = {
        id: EventId.make(`event:start-eligibility:${reason}`),
        threadId: tid,
        runId: run.id,
        occurredAt: now,
      };
      const baseItem = {
        threadId: tid,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const ineligible: OrchestrationV2DomainEvent =
        reason === "native-turn"
          ? {
              ...event,
              type: "provider-turn.updated",
              payload: {
                id: ProviderTurnId.make("pturn:start-eligibility"),
                providerThreadId: run.providerThreadId,
                nodeId: run.rootNodeId,
                runAttemptId: attempt.id,
                nativeTurnRef: null,
                ordinal: 1,
                status: "pending",
                startedAt: null,
                completedAt: null,
              },
            }
          : reason === "workspace-preparation"
            ? {
                ...event,
                type: "turn-item.updated",
                payload: {
                  ...baseItem,
                  id: TurnItemId.make("item:start-workspace-preparation"),
                  type: "command_execution",
                  status: "running",
                  title: "Preparing workspace",
                  input: "Preparing workspace",
                },
              }
            : reason === "later-attempt"
              ? {
                  ...event,
                  type: "run-attempt.updated",
                  payload: { ...attempt, attemptOrdinal: 2 },
                }
              : {
                  ...event,
                  type: "run.updated",
                  payload: {
                    ...run,
                    ...(reason === "missing-root"
                      ? { rootNodeId: null }
                      : { providerThreadId: null }),
                  },
                };
      yield* sink.write({ events: [ineligible] });

      const after = yield* tasks.readSnapshot(input);
      assert.strictEqual(
        after.rows.find((row) => row.kind === "run")?.control.kind,
        "readOnly",
        reason,
      );
      assert.isUndefined(after.stopAll, reason);
    }).pipe(Effect.provide(makeIntegrationHarness({ useLiveTasks: true }))),
  );

  it.effect("withholds cancelDelegateStart while the child workspace is being prepared", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const tasks = yield* ThreadTasksService;
      const now = yield* DateTime.now;
      const tid = ThreadId.make("thread:delegate-start-workspace");
      const input = {
        owner: { environmentId: envId, threadId: tid },
        authority: defaultAuthority,
        actions: { enabled: Effect.succeed(true), changes: Stream.empty },
      };
      yield* createThread(tid);
      yield* sendMessage(tid, "start a delegate", "start_immediately");
      const [parentRun] = (yield* orchestrator.getThreadProjection(tid)).runs;
      assert(parentRun?.rootNodeId);
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate:start-workspace"),
        parentThreadId: tid,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId,
        createdBy: "agent",
        creationSource: "mcp",
        task: "Prepare child workspace",
        title: "Prepare child workspace",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const [childTask] = (yield* orchestrator.getThreadProjection(tid)).subagents;
      assert(childTask?.childThreadId);
      const childId = childTask.childThreadId;
      const [childRun] = (yield* orchestrator.getThreadProjection(childId)).runs;
      assert(childRun?.rootNodeId);
      const before = yield* tasks.readSnapshot(input);
      assert.includeDeepMembers(
        [...(before.stopAll?.targets ?? [])],
        [{ kind: "delegate", count: 1 }],
      );

      yield* sink.write({
        events: [
          {
            id: EventId.make("event:delegate-start-workspace"),
            type: "turn-item.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:delegate-start-workspace"),
              threadId: childId,
              runId: childRun.id,
              nodeId: childRun.rootNodeId,
              providerThreadId: childRun.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "pending",
              type: "command_execution",
              title: "Preparing workspace",
              input: "Preparing workspace",
              startedAt: null,
              completedAt: null,
              updatedAt: now,
            },
          },
        ],
      });
      const after = yield* tasks.readSnapshot(input);
      assert.strictEqual(
        after.rows.find((row) => row.kind === "delegate")?.control.kind,
        "readOnly",
      );
      assert.deepEqual(after.stopAll?.targets, [{ kind: "run", count: 1 }]);
    }).pipe(Effect.provide(makeIntegrationHarness({ useLiveTasks: true }))),
  );

  it.effect("closes a completion cohort after one sibling was acknowledged", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const tasks = yield* ThreadTasksService;
      const stop = yield* ThreadTaskStopService;
      const now = yield* DateTime.now;
      const tid = ThreadId.make("thread:mixed-completion-cohort");
      const owner = { environmentId: envId, threadId: tid };
      const actions = { enabled: Effect.succeed(true), changes: Stream.empty };
      yield* createThread(tid);
      yield* sendMessage(tid, "delegate two tasks", "start_immediately");
      const [run] = (yield* orchestrator.getThreadProjection(tid)).runs;
      assert(run?.rootNodeId);
      for (const name of ["first", "second"]) {
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make(`delegate:cohort:${name}`),
          parentThreadId: tid,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId,
          task: name,
          title: name,
          driver: ProviderDriverKind.make("codex"),
          modelSelection,
          remoteChild: {
            environmentId: EnvironmentId.make("env:cohort-peer"),
            threadId: ThreadId.make(`thread:cohort-child:${name}`),
            label: "Test peer",
            title: name,
          },
        });
      }
      const [first, second] = (yield* orchestrator.getThreadProjection(tid)).subagents;
      assert(first && second);
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:cohort:parent-completed"),
            type: "run.updated",
            threadId: tid,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });

      const complete = (taskId: NodeId) =>
        orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`delegate:cohort:complete:${taskId}`),
          parentThreadId: tid,
          taskId,
          status: "completed",
          result: "Finished",
          stoppedThere: "ran-out",
        });
      yield* complete(first.id);
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make("delegate:cohort:acknowledge"),
        parentThreadId: tid,
        taskId: first.id,
        observedByRunId: run.id,
      });
      const before = yield* orchestrator.getThreadProjection(tid);
      assert.strictEqual(before.runs[0]?.delegatedCompletion?.disposition, "open");
      assert.strictEqual(
        before.subagents.find((task) => task.id === first.id)?.completionDelivery?.state,
        "acknowledged",
      );

      const cut = yield* tasks.readSnapshot({ owner, authority: defaultAuthority, actions });
      assert(cut.stopAll);
      assert.includeDeepMembers([...cut.stopAll.targets], [{ kind: "completionWake", count: 1 }]);
      const result = yield* stop.apply({
        owner,
        authority: defaultAuthority,
        request: {
          threadId: tid,
          requestId: uuid(2410),
          selection: { kind: "all", actionSetStamp: cut.stopAll.actionSetStamp },
        },
      });
      assert.strictEqual(result.receipt.totals.refused, 0);
      const stopped = yield* orchestrator.getThreadProjection(tid);
      assert.strictEqual(stopped.runs[0]?.delegatedCompletion?.disposition, "stopped");
      assert.strictEqual(
        stopped.subagents.find((task) => task.id === first.id)?.completionDelivery?.state,
        "acknowledged",
      );

      yield* complete(second.id);
      const finished = yield* orchestrator.getThreadProjection(tid);
      assert.lengthOf(finished.runs, stopped.runs.length);
      assert.deepEqual(finished.runs[0]?.delegatedCompletion, stopped.runs[0]?.delegatedCompletion);
    }).pipe(Effect.provide(makeIntegrationHarness({ useLiveTasks: true }))),
  );

  it.effect("closes a completion cohort whose first wake is already queued", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const tasks = yield* ThreadTasksService;
      const stop = yield* ThreadTaskStopService;
      const now = yield* DateTime.now;
      const tid = ThreadId.make("thread:queued-wake-completion-cohort");
      const owner = { environmentId: envId, threadId: tid };
      const actions = { enabled: Effect.succeed(true), changes: Stream.empty };
      yield* createThread(tid);
      yield* sendMessage(tid, "delegate two tasks", "start_immediately");
      const [run] = (yield* orchestrator.getThreadProjection(tid)).runs;
      assert(run?.rootNodeId);
      for (const name of ["first", "second"]) {
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make(`delegate:queued-wake:${name}`),
          parentThreadId: tid,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId,
          task: name,
          title: name,
          driver: ProviderDriverKind.make("codex"),
          completionWake: "always",
          modelSelection,
          remoteChild: {
            environmentId: EnvironmentId.make("env:queued-wake-peer"),
            threadId: ThreadId.make(`thread:queued-wake-child:${name}`),
            label: "Test peer",
            title: name,
          },
        });
      }
      const [first, second] = (yield* orchestrator.getThreadProjection(tid)).subagents;
      assert(first && second);
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:queued-wake:parent-running"),
            type: "run.updated",
            threadId: tid,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
        ],
      });
      const complete = (taskId: NodeId) =>
        orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`delegate:queued-wake:complete:${taskId}`),
          parentThreadId: tid,
          taskId,
          status: "completed",
          result: "Finished",
          stoppedThere: "ran-out",
        });
      yield* complete(first.id);
      const delivery = (yield* orchestrator.getThreadProjection(tid)).runs[0]?.delegatedCompletion
        ?.delivery;
      assert(delivery);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("delegate:queued-wake:materialize"),
        threadId: tid,
        messageId: delivery.messageId,
        text: "first completed",
        attachments: [],
        modelSelection,
        delegatedCompletion: {
          parentRunId: run.id,
          generation: delivery.generation,
          taskIds: [...delivery.taskIds],
        },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });

      const cut = yield* tasks.readSnapshot({ owner, authority: defaultAuthority, actions });
      assert(cut.stopAll);
      const result = yield* stop.apply({
        owner,
        authority: defaultAuthority,
        request: {
          threadId: tid,
          requestId: uuid(2412),
          selection: { kind: "all", actionSetStamp: cut.stopAll.actionSetStamp },
        },
      });
      assert.strictEqual(result.receipt.totals.refused, 0);
      const stopped = yield* orchestrator.getThreadProjection(tid);
      const stoppedCohort = stopped.runs.find((entry) => entry.id === run.id)?.delegatedCompletion;
      assert.strictEqual(stoppedCohort?.disposition, "stopped");
      const after = yield* tasks.readSnapshot({ owner, authority: defaultAuthority, actions });
      assert.notInclude(
        after.rows.map((row) => row.kind),
        "completionWake",
      );

      yield* complete(second.id);
      const finished = yield* orchestrator.getThreadProjection(tid);
      assert.lengthOf(finished.runs, stopped.runs.length);
      assert.deepEqual(
        finished.runs.find((entry) => entry.id === run.id)?.delegatedCompletion,
        stoppedCohort,
      );
    }).pipe(Effect.provide(makeIntegrationHarness({ useLiveTasks: true }))),
  );

  it.effect("returns unsupported without writing a receipt when ThreadTasksService is absent", () =>
    Effect.gen(function* () {
      const taskStop = yield* ThreadTaskStopService;
      const store = yield* ThreadTaskStopStore;
      const tid = ThreadId.make("thread:no-read-service");
      yield* createThread(tid);

      const reqId = uuid(1001);
      const err = yield* taskStop
        .apply({
          owner: { environmentId: envId, threadId: tid },
          authority: defaultAuthority,
          request: {
            threadId: tid,
            requestId: reqId,
            selection: { kind: "all", actionSetStamp: "1".repeat(64) },
          },
        })
        .pipe(Effect.flip);
      assert.strictEqual(err.reason, "unsupported");
      assert.isTrue(Option.isNone(yield* store.getOperation(reqId)));
    }).pipe(Effect.provide(makeIntegrationHarness({ includeThreadTasksService: false }))),
  );

  it.effect(
    "replays same-ID receipts without re-planning, rejects mismatched replays with request_conflict, and keeps effect-only/refusal commits event-free",
    () =>
      Effect.gen(function* () {
        const readCount = yield* Ref.make(0);
        const tid = ThreadId.make("thread:replay-and-eventfree");
        const providerRowKey = "c".repeat(64) as ThreadTaskKey;
        const providerFence = fixtureExactFence(tid, "synth");
        const providerGen = computeThreadTaskGeneration({
          destinationEnvironmentId: envId,
          threadId: tid,
          action: "interruptTurn",
          fence: providerFence,
        });
        const providerSelection = {
          kind: "row" as const,
          action: "interruptTurn" as const,
          locator: { kind: "run" as const, runId: RunId.make("run:synth") },
          expectedGeneration: providerGen,
        };

        const harness = makeIntegrationHarness({
          readLocalCount: readCount,
          extraCandidates: () =>
            Effect.succeed({
              rows: [
                {
                  key: providerRowKey,
                  kind: "run" as const,
                  status: "running" as const,
                  control: providerSelection,
                },
              ],
              candidates: [
                {
                  rowKey: providerRowKey,
                  owner: { environmentId: envId, threadId: tid },
                  kind: "row" as const,
                  selection: providerSelection,
                  fence: providerFence,
                },
              ],
            }),
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const taskStop = yield* ThreadTaskStopService;
          const store = yield* ThreadTaskStopStore;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const owner = { environmentId: envId, threadId: tid };

          yield* createThread(tid);
          const seq0 = yield* orchestrator.getThreadEventSequence(tid);

          // Effect-only commit (async provider stop): advances ZERO orchestration sequence.
          const opAsync = uuid(1100);
          const first = yield* taskStop.apply({
            owner,
            authority: defaultAuthority,
            request: { threadId: tid, requestId: opAsync, selection: providerSelection },
          });
          assert.strictEqual(first.receipt.totals.accepted, 1);
          assert.strictEqual(yield* orchestrator.getThreadEventSequence(tid), seq0);
          assert.strictEqual(yield* Ref.get(readCount), 1);

          const changes = yield* store.subscribeChanges;
          yield* worker.drain();
          yield* changes.pipe(
            Stream.filter((change) => change.operationId === opAsync),
            Stream.runHead,
          );
          assert.strictEqual(yield* orchestrator.getThreadEventSequence(tid), seq0);

          // Exact same-ID replay returns current settled unsupported receipt WITHOUT calling readLocal!
          const replayed = yield* taskStop.apply({
            owner,
            authority: defaultAuthority,
            request: { threadId: tid, requestId: opAsync, selection: providerSelection },
          });
          assert.isTrue(replayed.receipt.settled);
          assert.strictEqual(replayed.receipt.totals.unsupported, 1);
          assert.strictEqual(yield* Ref.get(readCount), 1);

          // Mismatched replays on same UUID fail with request_conflict.
          const wrongPrincipal = yield* taskStop
            .apply({
              owner,
              authority: { ...defaultAuthority, principal: "other-user" },
              request: { threadId: tid, requestId: opAsync, selection: providerSelection },
            })
            .pipe(Effect.flip);
          assert.strictEqual(wrongPrincipal.reason, "request_conflict");

          const wrongGen = yield* taskStop
            .apply({
              owner,
              authority: defaultAuthority,
              request: {
                threadId: tid,
                requestId: opAsync,
                selection: { ...providerSelection, expectedGeneration: "9".repeat(64) },
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(wrongGen.reason, "request_conflict");

          const wrongEnv = yield* taskStop
            .apply({
              owner: { environmentId: EnvironmentId.make("env-other"), threadId: tid },
              authority: defaultAuthority,
              request: { threadId: tid, requestId: opAsync, selection: providerSelection },
            })
            .pipe(Effect.flip);
          assert.strictEqual(wrongEnv.reason, "request_conflict");

          // Receipt-only refusal commits without advancing sequence and replays without re-planning.
          const opRefused = uuid(1101);
          const refused = yield* taskStop.apply({
            owner,
            authority: defaultAuthority,
            request: {
              threadId: tid,
              requestId: opRefused,
              selection: { kind: "all", actionSetStamp: "0".repeat(64) },
            },
          });
          assert.strictEqual(refused.receipt.totals.refused, 1);
          assert.strictEqual(yield* orchestrator.getThreadEventSequence(tid), seq0);
          const readsAfterRefusal = yield* Ref.get(readCount);
          const replayedRefusal = yield* taskStop.apply({
            owner,
            authority: defaultAuthority,
            request: {
              threadId: tid,
              requestId: opRefused,
              selection: { kind: "all", actionSetStamp: "0".repeat(64) },
            },
          });
          assert.strictEqual(replayedRefusal.receipt.totals.refused, 1);
          assert.strictEqual(yield* Ref.get(readCount), readsAfterRefusal);
        }).pipe(Effect.provide(harness));
      }),
  );

  it.effect(
    "validates schedule request ID reservation and replay inside the schedule transaction across concurrent thread locks",
    () =>
      Effect.gen(function* () {
        const harness = makeIntegrationHarness();
        const scheduleProjectId = ProjectId.make("project:sched-race");
        const scheduleSupportLayer = Layer.mergeAll(
          NodeCrypto.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                projectId: scheduleProjectId,
                archivedAt: null,
                deletedAt: null,
              } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        );
        const fullLayer = Layer.provideMerge(
          ScheduledTaskService.layer,
          Layer.mergeAll(harness, scheduleSupportLayer),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const schedules = yield* ScheduledTaskService.ScheduledTaskService;
          const stopStore = yield* ThreadTaskStopStore;
          const sql = yield* SqlClient.SqlClient;

          const threadA = ThreadId.make("thread:sched-race-a");
          const threadB = ThreadId.make("thread:sched-race-b");
          const scheduleA = ScheduledTaskId.make("schedule:race-a");
          const scheduleB = ScheduledTaskId.make("schedule:race-b");
          const sharedRequestId = uuid(1150);

          const workByThread = new Map<ThreadId, ThreadTaskActiveWork>();
          const initialGenBySchedule = new Map<ScheduledTaskId, string>();
          for (const [idx, pair] of [
            [threadA, scheduleA] as const,
            [threadB, scheduleB] as const,
          ].entries()) {
            const [tid, sid] = pair;
            yield* createThread(tid);
            yield* schedules.upsert({
              id: sid,
              title: `Schedule ${idx}`,
              prompt: "Run check",
              enabled: true,
              schedule: { type: "interval", everyMs: 60_000 },
              projectId: scheduleProjectId,
              threadId: tid,
              threadMode: "continue",
              workspaceStrategy: { type: "root" },
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
            });
            const genRows = yield* sql<{ readonly config_generation: string }>`
              SELECT config_generation FROM scheduled_tasks WHERE task_id = ${sid}
            `;
            const configGeneration = genRows[0]?.config_generation ?? "";
            assert.isAbove(configGeneration.length, 0);
            initialGenBySchedule.set(sid, configGeneration);
            const owner = { environmentId: envId, threadId: tid };
            const fence = { kind: "schedule" as const, scheduleId: sid, configGeneration };
            const selection = {
              kind: "row" as const,
              action: "pauseSchedule" as const,
              locator: { kind: "schedule" as const, scheduleId: sid },
              expectedGeneration: computeThreadTaskGeneration({
                destinationEnvironmentId: envId,
                threadId: tid,
                action: "pauseSchedule",
                fence,
              }),
            };
            const rowKey = String(idx + 1).repeat(64) as ThreadTaskKey;
            workByThread.set(tid, {
              owner,
              ownerAvailability: "complete",
              sources: [],
              rows: [
                {
                  key: rowKey,
                  kind: "schedule",
                  status: "enabled",
                  trigger: "interval",
                  control: selection,
                },
              ],
              candidates: [{ rowKey, owner, kind: "row", selection, fence }],
              backgroundOwners: [],
            });
          }

          const bEnteredRead = yield* Deferred.make<void>();
          const releaseB = yield* Deferred.make<void>();
          const authSessions = yield* AuthSessions.AuthSessionRepository;
          const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
          const racingStopService = yield* Effect.provide(
            ThreadTaskStopService,
            Layer.fresh(layerThreadTaskStopService).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                  Layer.succeed(ThreadTaskStopStore, stopStore),
                  Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                  Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                  ManagedPolicy.layerTest().pipe(Layer.orDie),
                  Layer.succeed(ScheduledTaskService.ScheduledTaskService, schedules),
                  Layer.succeed(
                    ThreadTasksService,
                    ThreadTasksService.of({
                      readLocal: ({ owner }) =>
                        owner.threadId === threadB
                          ? Deferred.succeed(bEnteredRead, undefined).pipe(
                              Effect.andThen(Deferred.await(releaseB)),
                              Effect.as(workByThread.get(owner.threadId)!),
                            )
                          : Effect.succeed(workByThread.get(owner.threadId)!),
                      readSnapshot: () => Effect.die("unused"),
                      subscribe: () => Stream.empty,
                    }),
                  ),
                ),
              ),
            ),
          );

          const applyFor = (tid: ThreadId) => {
            const w = workByThread.get(tid)!;
            const candidate = w.candidates[0]!;
            if (candidate.kind !== "row") return Effect.die("expected row candidate");
            return racingStopService.apply({
              owner: w.owner,
              authority: defaultAuthority,
              request: {
                threadId: tid,
                requestId: sharedRequestId,
                selection: candidate.selection,
              },
            });
          };

          // B passes its outer replay check under thread B's lock and pauses in readLocal.
          const fiberB = yield* applyFor(threadB).pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(bEnteredRead);

          // A commits under thread A's lock with the same globally unique requestId.
          const resA = yield* applyFor(threadA);
          assert.strictEqual(resA.receipt.totals.confirmed, 1);

          // Now B resumes and enters the schedule write transaction: must fail with request_conflict
          // WITHOUT mutating schedule B's enabled flag or config_generation.
          yield* Deferred.succeed(releaseB, undefined);
          const errB = yield* Fiber.join(fiberB);
          assert.strictEqual(errB.reason, "request_conflict");

          const rows = yield* sql<{
            readonly task_id: string;
            readonly enabled: number;
            readonly config_generation: string;
          }>`
            SELECT task_id, enabled, config_generation
            FROM scheduled_tasks
            WHERE task_id IN (${scheduleA}, ${scheduleB})
            ORDER BY task_id ASC
          `;
          const rowA = rows.find((r) => r.task_id === scheduleA)!;
          const rowB = rows.find((r) => r.task_id === scheduleB)!;
          assert.strictEqual(rowA.enabled, 0);
          assert.notStrictEqual(rowA.config_generation, initialGenBySchedule.get(scheduleA));
          assert.strictEqual(rowB.enabled, 1);
          assert.strictEqual(rowB.config_generation, initialGenBySchedule.get(scheduleB));

          const storedOp = yield* stopStore.getOperation(sharedRequestId);
          if (Option.isNone(storedOp)) return assert.fail("expected stored operation");
          assert.strictEqual(storedOp.value.operation.threadId, threadA);

          // A matching replay validated inside the schedule transaction returns before any write.
          yield* schedules.setEnabled({ id: scheduleA, enabled: true });
          const genAReEnabled = (yield* sql<{ readonly config_generation: string }>`
            SELECT config_generation FROM scheduled_tasks WHERE task_id = ${scheduleA}
          `)[0]!.config_generation;
          let recordOutcomeCalled = false;
          const replayedTx = yield* schedules.applyThreadTaskScheduleAction({
            threadId: threadA,
            scheduleId: scheduleA,
            action: "pauseSchedule",
            expectedConfigGeneration: genAReEnabled,
            checkReplay: () =>
              Effect.gen(function* () {
                const existing = yield* stopStore.getOperationInTransaction(sharedRequestId);
                if (Option.isNone(existing)) return Option.none();
                return Option.some({
                  outcome: existing.value.targets[0]!.outcome,
                  receipt: existing.value.operation.operationId,
                });
              }),
            recordOutcome: () =>
              Effect.sync(() => {
                recordOutcomeCalled = true;
                return sharedRequestId;
              }),
          });
          assert.isFalse(replayedTx.mutated);
          assert.isFalse(recordOutcomeCalled);
          assert.deepStrictEqual(replayedTx.outcome, {
            state: "confirmed",
            disposition: "paused",
          });
          const rowAAfterReplay = (yield* sql<{
            readonly enabled: number;
            readonly config_generation: string;
          }>`
            SELECT enabled, config_generation FROM scheduled_tasks WHERE task_id = ${scheduleA}
          `)[0]!;
          assert.strictEqual(rowAAfterReplay.enabled, 1);
          assert.strictEqual(rowAAfterReplay.config_generation, genAReEnabled);
        }).pipe(Effect.provide(fullLayer));
      }),
  );

  it.effect(
    "enforces start CAS races: worker claim & retry win, whole-set Stop all rolls back cleanly, and winning CAS blocks worker execution",
    () =>
      Effect.gen(function* () {
        const startAttempts = yield* Ref.make(0);
        const providerRowKey = "d".repeat(64) as ThreadTaskKey;
        const tidRollback = ThreadId.make("thread:cas-rollback");
        const tidPreCommit = ThreadId.make("thread:start-cas-precommit-rollback");
        const makeBgExtra = (targetThreadId: ThreadId) => {
          const bgFence = fixtureExactFence(targetThreadId, "bg");
          const bgGen = computeThreadTaskGeneration({
            destinationEnvironmentId: envId,
            threadId: targetThreadId,
            action: "interruptTurn",
            fence: bgFence,
          });
          const bgSelection = {
            kind: "row" as const,
            action: "interruptTurn" as const,
            locator: { kind: "run" as const, runId: bgFence.capture.native.runId },
            expectedGeneration: bgGen,
          };
          return {
            rows: [
              {
                key: providerRowKey,
                kind: "run" as const,
                status: "running" as const,
                control: bgSelection,
              },
            ],
            candidates: [
              {
                rowKey: providerRowKey,
                owner: { environmentId: envId, threadId: targetThreadId },
                kind: "row" as const,
                selection: bgSelection,
                fence: bgFence,
              },
            ],
          };
        };

        const harness = makeIntegrationHarness({
          onStartAttempt: startAttempts,
          extraCandidates: (threadId) =>
            threadId === tidRollback || threadId === tidPreCommit
              ? Effect.succeed(makeBgExtra(threadId))
              : Effect.succeed({ rows: [], candidates: [] }),
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const taskStop = yield* ThreadTaskStopService;
          const tasksRead = yield* ThreadTasksService;
          const stopStore = yield* ThreadTaskStopStore;

          // Case 1: Winning CAS followed by EffectWorker.drain() cancels start and worker does not run it.
          const tidWin = ThreadId.make("thread:cas-win");
          yield* createThread(tidWin);
          yield* sendMessage(tidWin, "start-1", "start_immediately");
          const winWork = yield* tasksRead.readLocal({
            owner: { environmentId: envId, threadId: tidWin },
            authority: defaultAuthority,
          });
          const startCandidate = winWork.candidates.find(
            (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
              c.kind === "row" && c.selection.action === "cancelStart",
          );
          if (startCandidate === undefined) return assert.fail("expected cancelStart candidate");
          const winRes = yield* taskStop.apply({
            owner: { environmentId: envId, threadId: tidWin },
            authority: defaultAuthority,
            request: {
              threadId: tidWin,
              requestId: uuid(1201),
              selection: startCandidate.selection,
            },
          });
          assert.strictEqual(winRes.receipt.totals.confirmed, 1);
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(tidWin)).runs[0]?.status,
            "interrupted",
          );
          // Second independent cancelStart with exact proved generation returns truthful ended: interrupted;
          // a mismatched generation against the same cancelled run returns refused: stale_generation.
          const secondCancelStart = yield* taskStop.apply({
            owner: { environmentId: envId, threadId: tidWin },
            authority: defaultAuthority,
            request: {
              threadId: tidWin,
              requestId: uuid(1210),
              selection: startCandidate.selection,
            },
          });
          assert.strictEqual(secondCancelStart.receipt.totals.ended, 1);
          const secondCancelStartPage = yield* taskStop.read({
            owner: { environmentId: envId, threadId: tidWin },
            authority: defaultAuthority,
            request: { threadId: tidWin, page: { kind: "targets", operationId: uuid(1210) } },
          });
          if (secondCancelStartPage.kind !== "targets") return assert.fail("expected targets page");
          assert.deepStrictEqual(secondCancelStartPage.targets[0]?.outcome, {
            state: "ended",
            terminalStatus: "interrupted",
          });
          const wrongCancelStart = yield* taskStop.apply({
            owner: { environmentId: envId, threadId: tidWin },
            authority: defaultAuthority,
            request: {
              threadId: tidWin,
              requestId: uuid(1211),
              selection: {
                ...startCandidate.selection,
                expectedGeneration: "4".repeat(64) as ThreadTaskGeneration,
              },
            },
          });
          assert.strictEqual(wrongCancelStart.receipt.totals.refused, 1);
          const wrongCancelStartPage = yield* taskStop.read({
            owner: { environmentId: envId, threadId: tidWin },
            authority: defaultAuthority,
            request: { threadId: tidWin, page: { kind: "targets", operationId: uuid(1211) } },
          });
          if (wrongCancelStartPage.kind !== "targets") return assert.fail("expected targets page");
          assert.deepStrictEqual(wrongCancelStartPage.targets[0]?.outcome, {
            state: "refused",
            reason: "stale_generation",
          });
          yield* worker.drain();
          assert.strictEqual(yield* Ref.get(startAttempts), 0);

          // Case 2: Worker claim wins before cancelStart; retried start (attempt_count = 1) also refuses.
          const tidLost = ThreadId.make("thread:cas-lost");
          yield* createThread(tidLost);
          yield* sendMessage(tidLost, "start-2", "start_immediately");
          const lostWork = yield* tasksRead.readLocal({
            owner: { environmentId: envId, threadId: tidLost },
            authority: defaultAuthority,
          });
          const lostStart = lostWork.candidates.find(
            (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
              c.kind === "row" && c.selection.action === "cancelStart",
          );
          if (lostStart === undefined || lostStart.fence.kind !== "initialStart") {
            return assert.fail("expected lostStart");
          }
          const claimedStart = yield* outbox.claimNext({ workerId: "racer" });
          if (Option.isNone(claimedStart)) return assert.fail("expected claimed start");
          assert.strictEqual(claimedStart.value.id, lostStart.fence.effectId);

          const claimedRefusal = yield* taskStop.apply({
            owner: { environmentId: envId, threadId: tidLost },
            authority: defaultAuthority,
            request: { threadId: tidLost, requestId: uuid(1202), selection: lostStart.selection },
          });
          assert.strictEqual(claimedRefusal.receipt.totals.refused, 1);
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(tidLost)).runs[0]?.status,
            "starting",
          );

          // Retry leaves status='pending', attempt_count=1 -> still rejected by cancelStart CAS!
          yield* outbox.retry({
            effectId: claimedStart.value.id,
            workerId: "racer",
            error: "transient",
            delayMs: 0,
          });
          const retriedRefusal = yield* taskStop.apply({
            owner: { environmentId: envId, threadId: tidLost },
            authority: defaultAuthority,
            request: { threadId: tidLost, requestId: uuid(1203), selection: lostStart.selection },
          });
          assert.strictEqual(retriedRefusal.receipt.totals.refused, 1);
          const effectAfterRetry = yield* outbox.get(claimedStart.value.id);
          if (Option.isNone(effectAfterRetry)) return assert.fail("expected effect");
          assert.strictEqual(effectAfterRetry.value.status, "pending");
          assert.strictEqual(effectAfterRetry.value.attemptCount, 1);

          // Shared real-writer setup for Cases 3 & 4: creates a thread with PR watch, completes
          // turn 1 after spawning two delegates, starts turn 2 (pending initial start), finishes
          // child A through EventSink + recoverDelegatedTasks to open a genuine completion cohort,
          // and queues an ordinary message behind turn 2.
          const eventSink = yield* EventSink.EventSinkV2;
          const setupCohortAndPendingStart = (targetTid: ThreadId, tag: string, prNumber: number) =>
            Effect.gen(function* () {
              yield* createThread(targetTid);
              yield* orchestrator.dispatch({
                type: "thread.pull-request.watch",
                commandId: CommandId.make(`watch:${tag}`),
                threadId: targetTid,
                host: "github.com",
                repository: "pingdotgg/t3code",
                number: prNumber,
                watching: true,
                link: {
                  url: `https://github.com/pingdotgg/t3code/pull/${prNumber}`,
                  source: "agent",
                },
              });
              yield* sendMessage(targetTid, `turn-1-${tag}`, "start_immediately");
              const turn1Proj = yield* orchestrator.getThreadProjection(targetTid);
              const turn1Run = turn1Proj.runs[0]!;
              const turn1Attempt = turn1Proj.attempts.find(
                (a) => a.id === turn1Run.activeAttemptId,
              )!;
              for (const childSuffix of ["a", "b"]) {
                yield* orchestrator.dispatch({
                  type: "delegated_task.request",
                  createdBy: "agent",
                  creationSource: "mcp",
                  commandId: CommandId.make(`delegate-${childSuffix}:${tag}`),
                  parentThreadId: targetTid,
                  parentRunId: turn1Run.id,
                  parentNodeId: turn1Run.rootNodeId!,
                  task: `Child ${childSuffix} for ${tag} cohort`,
                  title: `Child ${childSuffix} for ${tag} cohort`,
                  modelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  completionWake: "always",
                });
              }
              while (true) {
                const c = yield* outbox.claimNext({ workerId: `setup-${tag}` });
                if (Option.isNone(c)) break;
                yield* outbox.succeed({ effectId: c.value.id, workerId: `setup-${tag}` });
              }
              const setupNow = yield* DateTime.now;
              const turn1Done = yield* eventSink.writeIfRunCurrent({
                threadId: targetTid,
                runId: turn1Run.id,
                activeAttemptId: turn1Attempt.id,
                expectedStatus: "starting",
                events: [
                  {
                    id: EventId.make(`${tag}-turn1-attempt-done`),
                    type: "run-attempt.updated",
                    threadId: targetTid,
                    runId: turn1Run.id,
                    occurredAt: setupNow,
                    payload: {
                      ...turn1Attempt,
                      status: "completed",
                      startedAt: setupNow,
                      completedAt: setupNow,
                    },
                  },
                  {
                    id: EventId.make(`${tag}-turn1-run-done`),
                    type: "run.updated",
                    threadId: targetTid,
                    runId: turn1Run.id,
                    occurredAt: setupNow,
                    payload: {
                      ...turn1Run,
                      status: "completed",
                      startedAt: setupNow,
                      completedAt: setupNow,
                    },
                  },
                ],
              });
              assert.isTrue(turn1Done.committed);

              yield* sendMessage(targetTid, `start-${tag}`, "start_immediately");
              const childATask = (yield* orchestrator.getThreadProjection(targetTid)).subagents[0]!;
              const childAThreadId = childATask.childThreadId!;
              const childARun = (yield* orchestrator.getThreadProjection(childAThreadId)).runs[0]!;
              yield* finishChildRunWithAnswer(
                childAThreadId,
                childARun.id,
                `Child A answer ${tag}`,
                `${tag}-child-a`,
              );
              yield* orchestrator.recoverDelegatedTasks;
              yield* sendMessage(targetTid, `queued-${tag}`, "queue_after_active");

              const proj = yield* orchestrator.getThreadProjection(targetTid);
              const startRun = proj.runs.find((r) => r.status === "starting")!;
              const startAttempt = proj.attempts.find((a) => a.id === startRun.activeAttemptId)!;
              return { turn1Run, startRun, startAttempt };
            });

          // Case 3: Whole-set Stop all rollback when start CAS misses with queue + watch + cohort + async intent.
          // Simulate a race where readLocal observes pending start, and right before commit the outbox row is claimed.
          const rbSetup = yield* setupCohortAndPendingStart(tidRollback, "rollback", 99);
          const rbWork = yield* tasksRead.readLocal({
            owner: { environmentId: envId, threadId: tidRollback },
            authority: defaultAuthority,
          });
          const rbPlan = planThreadTasksStopAll({
            owner: { environmentId: envId, threadId: tidRollback },
            audience: "ordinary",
            work: rbWork,
          });
          if (rbPlan.kind !== "ready") return assert.fail("expected ready rollback plan");
          assert.isAtLeast(rbPlan.targets.length, 5); // queued + watch + cohort + cancelStart + async bg

          // Intercept readLocal to claim the start effect right after returning rbWork, racing EventSink!
          const rbStart = rbWork.candidates.find(
            (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
              c.kind === "row" && c.selection.action === "cancelStart",
          );
          if (rbStart === undefined || rbStart.fence.kind !== "initialStart") {
            return assert.fail("expected rbStart");
          }
          const rbStartEffectId = rbStart.fence.effectId;
          const authSessions = yield* AuthSessions.AuthSessionRepository;
          const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
          const racingStopService = yield* Effect.provide(
            ThreadTaskStopService,
            Layer.fresh(layerThreadTaskStopService).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                  Layer.succeed(ThreadTaskStopStore, stopStore),
                  Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                  Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                  ManagedPolicy.layerTest().pipe(Layer.orDie),
                  Layer.succeed(
                    ThreadTasksService,
                    ThreadTasksService.of({
                      readLocal: () =>
                        Effect.gen(function* () {
                          while (true) {
                            const c = yield* outbox.claimNext({ workerId: "racer-rb" });
                            if (Option.isNone(c) || c.value.id === rbStartEffectId) {
                              break;
                            }
                          }
                          return rbWork;
                        }).pipe(Effect.orDie),
                      readSnapshot: () => Effect.die("unused"),
                      subscribe: () => Stream.empty,
                    }),
                  ),
                ),
              ),
            ),
          );
          const rollbackOpId = uuid(1204);
          const rbRes = yield* racingStopService.apply({
            owner: { environmentId: envId, threadId: tidRollback },
            authority: defaultAuthority,
            request: {
              threadId: tidRollback,
              requestId: rollbackOpId,
              selection: { kind: "all", actionSetStamp: rbPlan.stopAll.actionSetStamp },
            },
          });
          assert.isTrue(rbRes.receipt.settled);
          assert.strictEqual(rbRes.receipt.totals.confirmed, 0);
          assert.strictEqual(rbRes.receipt.totals.accepted, 0);
          assert.strictEqual(rbRes.receipt.totals.refused, rbPlan.targets.length);

          // Verify ENTIRE mutation rolled back: queued run still waiting, watch still active, cohort still open, zero pending async target!
          const projAfterRollback = yield* orchestrator.getThreadProjection(tidRollback);
          assert.strictEqual(
            projAfterRollback.runs.find((r) => r.id === rbSetup.turn1Run.id)?.delegatedCompletion
              ?.disposition,
            "open",
          );
          assert.strictEqual(
            projAfterRollback.runs.find((r) => r.id === rbSetup.startRun.id)?.status,
            "starting",
          );
          const queuedAfterRb = projAfterRollback.runs.filter((r) => r.status === "queued");
          assert.strictEqual(queuedAfterRb.length, 1);
          assert.isTrue(queuedAfterRb.every((r) => r.queueHeld !== true));
          assert.isDefined(projAfterRollback.thread.pullRequests?.[0]?.watch);
          assert.isFalse(yield* stopStore.hasWorkForDrain());
          const rbPage = yield* racingStopService.read({
            owner: { environmentId: envId, threadId: tidRollback },
            authority: defaultAuthority,
            request: {
              threadId: tidRollback,
              page: { kind: "targets", operationId: rollbackOpId },
            },
          });
          if (rbPage.kind !== "targets") return assert.fail("expected targets page");
          assert.isTrue(
            rbPage.targets.every(
              (t) => t.outcome.state === "refused" && t.outcome.reason === "stale_action_set",
            ),
          );

          // Case 4 (P1-2): Pre-commit ordering where outbox claim + EventSink.writeIfRunCurrent
          // advance the observed initial start to `running` BEFORE commitThreadTaskStopPlan's
          // projection read. Must produce the exact same single receipt-only `stale_action_set`
          // refusal with zero partial queue/watch/cohort/async mutations!
          const preSetup = yield* setupCohortAndPendingStart(tidPreCommit, "precommit", 100);
          const turn1Run = preSetup.turn1Run;
          const preStartRun0 = preSetup.startRun;
          const preStartAttempt0 = preSetup.startAttempt;
          const preWork = yield* tasksRead.readLocal({
            owner: { environmentId: envId, threadId: tidPreCommit },
            authority: defaultAuthority,
          });
          const prePlan = planThreadTasksStopAll({
            owner: { environmentId: envId, threadId: tidPreCommit },
            audience: "ordinary",
            work: preWork,
          });
          if (prePlan.kind !== "ready") return assert.fail("expected ready preCommit plan");
          assert.isTrue(prePlan.targets.some((t) => t.candidate.fence.kind === "queue"));
          assert.isTrue(prePlan.targets.some((t) => t.candidate.fence.kind === "completionCohort"));
          assert.isTrue(prePlan.targets.some((t) => t.candidate.fence.kind === "watch"));
          assert.isTrue(prePlan.targets.some((t) => t.candidate.fence.kind === "initialStart"));
          assert.isTrue(prePlan.targets.some((t) => t.candidate.fence.kind === "provider"));
          const preStartCandidate = preWork.candidates.find(
            (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
              c.kind === "row" && c.selection.action === "cancelStart",
          );
          if (preStartCandidate === undefined || preStartCandidate.fence.kind !== "initialStart") {
            return assert.fail("expected preStartCandidate");
          }
          const preStartEffectId = preStartCandidate.fence.effectId;
          const preCommitRacingStopService = yield* Effect.provide(
            ThreadTaskStopService,
            Layer.fresh(layerThreadTaskStopService).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                  Layer.succeed(ThreadTaskStopStore, stopStore),
                  Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                  Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                  ManagedPolicy.layerTest().pipe(Layer.orDie),
                  Layer.succeed(
                    ThreadTasksService,
                    ThreadTasksService.of({
                      readLocal: () =>
                        Effect.gen(function* () {
                          while (true) {
                            const c = yield* outbox.claimNext({ workerId: "racer-precommit" });
                            if (Option.isNone(c) || c.value.id === preStartEffectId) {
                              break;
                            }
                          }
                          const now = yield* DateTime.now;
                          const admitted = yield* eventSink.writeIfRunCurrent({
                            threadId: tidPreCommit,
                            runId: preStartRun0.id,
                            activeAttemptId: preStartAttempt0.id,
                            expectedStatus: "starting",
                            events: [
                              {
                                id: EventId.make("precommit-run-admitted"),
                                type: "run.updated",
                                threadId: tidPreCommit,
                                runId: preStartRun0.id,
                                occurredAt: now,
                                payload: { ...preStartRun0, status: "running", startedAt: now },
                              },
                              {
                                id: EventId.make("precommit-attempt-admitted"),
                                type: "run-attempt.updated",
                                threadId: tidPreCommit,
                                runId: preStartRun0.id,
                                occurredAt: now,
                                payload: { ...preStartAttempt0, status: "running", startedAt: now },
                              },
                            ],
                          });
                          assert.isTrue(admitted.committed);
                          return preWork;
                        }).pipe(Effect.orDie),
                      readSnapshot: () => Effect.die("unused"),
                      subscribe: () => Stream.empty,
                    }),
                  ),
                ),
              ),
            ),
          );
          const preCommitOpId = uuid(1205);
          const preRes = yield* preCommitRacingStopService.apply({
            owner: { environmentId: envId, threadId: tidPreCommit },
            authority: defaultAuthority,
            request: {
              threadId: tidPreCommit,
              requestId: preCommitOpId,
              selection: { kind: "all", actionSetStamp: prePlan.stopAll.actionSetStamp },
            },
          });
          assert.isTrue(preRes.receipt.settled);
          assert.strictEqual(preRes.receipt.totals.confirmed, 0);
          assert.strictEqual(preRes.receipt.totals.accepted, 0);
          assert.strictEqual(preRes.receipt.totals.refused, prePlan.targets.length);
          const preStored = yield* stopStore.getOperation(preCommitOpId);
          if (Option.isNone(preStored)) return assert.fail("expected preStored");
          assert.strictEqual(preStored.value.operation.operationRefusalReason, "stale_action_set");
          assert.isTrue(
            preStored.value.targets.every(
              (t) => t.outcome.state === "refused" && t.outcome.reason === "stale_action_set",
            ),
          );
          const projAfterPreCommit = yield* orchestrator.getThreadProjection(tidPreCommit);
          assert.strictEqual(
            projAfterPreCommit.runs.find((r) => r.id === turn1Run.id)?.delegatedCompletion
              ?.disposition,
            "open",
          );
          assert.strictEqual(
            projAfterPreCommit.runs.find((r) => r.id === preStartRun0.id)?.status,
            "running",
          );
          const queuedAfterPreCommit = projAfterPreCommit.runs.filter((r) => r.status === "queued");
          assert.strictEqual(queuedAfterPreCommit.length, 1);
          assert.isTrue(queuedAfterPreCommit.every((r) => r.queueHeld !== true));
          assert.isDefined(projAfterPreCommit.thread.pullRequests?.[0]?.watch);
          assert.isFalse(yield* stopStore.hasWorkForDrain());
        }).pipe(Effect.provide(harness));
      }),
  );

  it.effect(
    "handles concurrent A/B local delegate binding, finished-result preservation, child start CAS refusal, and mixed confirmed+unsupported Stop all",
    () =>
      Effect.gen(function* () {
        const extraRef = yield* Ref.make<{
          readonly rows: ReadonlyArray<ThreadTaskActiveWork["rows"][number]>;
          readonly candidates: ReadonlyArray<ThreadTaskCandidate>;
        }>({ rows: [], candidates: [] });

        const harness = makeIntegrationHarness({
          extraCandidates: () => Ref.get(extraRef),
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const taskStop = yield* ThreadTaskStopService;
          const stopStore = yield* ThreadTaskStopStore;

          const parentId = ThreadId.make("thread:delegate-parent");
          yield* createThread(parentId);
          yield* sendMessage(parentId, "parent-active", "start_immediately");
          const parentProj0 = yield* orchestrator.getThreadProjection(parentId);
          const parentRun0 = parentProj0.runs[0]!;

          // Delegate task A to child thread; child starts run A (initial launch) and also gets a newer queued run B.
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("delegate:A"),
            parentThreadId: parentId,
            parentRunId: parentRun0.id,
            parentNodeId: parentRun0.rootNodeId!,
            task: "Task A",
            title: "Task A",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          });
          const parentProj1 = yield* orchestrator.getThreadProjection(parentId);
          const taskA = parentProj1.subagents[0]!;
          const childId = taskA.childThreadId!;
          // Queue a follow-up run B on the reused child thread (unrelated to task A!).
          yield* sendMessage(childId, "child-newer-B", "queue_after_active");
          const childProj1 = yield* orchestrator.getThreadProjection(childId);
          const runA = childProj1.runs[0]!;
          const runB = childProj1.runs[1]!;

          // Subcase 1: child start CAS miss on cancelDelegateStart refuses ONLY that target and keeps parent delivery eligible.
          const sql = yield* SqlClient.SqlClient;
          const childStartRows = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${childId} AND effect_type = 'provider-turn.start' AND status = 'pending'
          `;
          const childStartEffectId = childStartRows[0]!.effect_id;
          const delegateCancelStartFence = {
            kind: "localDelegate" as const,
            taskId: taskA.id,
            child: { environmentId: envId, threadId: childId },
            runId: runA.id,
            messageId: runA.userMessageId,
            execution: {
              kind: "initialStart" as const,
              runId: runA.id,
              attemptId: runA.activeAttemptId!,
              effectId: childStartEffectId,
            },
          };
          const cancelStartGen = computeThreadTaskGeneration({
            destinationEnvironmentId: envId,
            threadId: parentId,
            action: "cancelDelegateStart",
            fence: delegateCancelStartFence,
          });
          const cancelStartSel = {
            kind: "row" as const,
            action: "cancelDelegateStart" as const,
            locator: { kind: "subagent" as const, taskId: taskA.id },
            expectedGeneration: cancelStartGen,
          };
          yield* Ref.set(extraRef, {
            rows: [
              {
                key: rowKeyA,
                kind: "delegate",
                status: "starting",
                control: cancelStartSel,
              },
            ],
            candidates: [
              {
                rowKey: rowKeyA,
                owner: { environmentId: envId, threadId: parentId },
                kind: "row",
                selection: cancelStartSel,
                fence: delegateCancelStartFence,
              },
            ],
          });

          // Claim child's start effect first so child CAS misses!
          while (true) {
            const c = yield* outbox.claimNext({ workerId: "child-racer" });
            if (Option.isNone(c)) break;
            if (c.value.id === childStartEffectId) break;
          }
          const opChildMiss = uuid(1301);
          yield* taskStop.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: defaultAuthority,
            request: { threadId: parentId, requestId: opChildMiss, selection: cancelStartSel },
          });
          yield* worker.drain();
          const missPage = yield* taskStop.read({
            owner: { environmentId: envId, threadId: parentId },
            authority: defaultAuthority,
            request: { threadId: parentId, page: { kind: "targets", operationId: opChildMiss } },
          });
          if (missPage.kind !== "targets") return assert.fail("expected targets");
          assert.deepStrictEqual(missPage.targets[0]?.outcome, {
            state: "refused",
            reason: "stale_generation",
          });
          // Parent task's cancelledRunId stayed unset (parent delivery remains eligible) and run B untouched!
          const parentAfterMiss = yield* orchestrator.getThreadProjection(parentId);
          assert.isUndefined(parentAfterMiss.subagents[0]?.cancelledRunId);
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(childId)).runs.find((r) => r.id === runB.id)
              ?.status,
            "queued",
          );

          // Subcase 2: removeQueuedDelegate on a genuinely queued follow-up delegate A2 cancels ONLY A2,
          // leaving newer queued child run B2 untouched!
          const followupA2 = yield* createQueuedFollowupDelegate(parentId, parentRun0, "A2");
          const taskA2 = followupA2.task;
          const child2Id = followupA2.childId;
          const runA2 = followupA2.queuedRun;
          // Queue an even newer follow-up run B2 behind runA2 on the same child thread.
          yield* sendMessage(child2Id, "child2-newer-B2", "queue_after_active");
          const child2After = yield* orchestrator.getThreadProjection(child2Id);
          const runB2 = child2After.runs.find((r) => r.status === "queued" && r.id !== runA2.id)!;
          const qgA2 = Option.getOrElse(
            yield* stopStore.getRunQueueGeneration({ threadId: child2Id, runId: runA2.id }),
            () => "",
          );
          assert.isAbove(qgA2.length, 0);
          const delegateQueueFence = {
            kind: "localDelegate" as const,
            taskId: taskA2.id,
            child: { environmentId: envId, threadId: child2Id },
            runId: runA2.id,
            messageId: runA2.userMessageId,
            execution: {
              kind: "queue" as const,
              runId: runA2.id,
              messageId: runA2.userMessageId,
              attemptId: runA2.activeAttemptId,
              queueGeneration: qgA2,
              origin: "human" as const,
              held: false,
            },
          };
          const removeDelGen = computeThreadTaskGeneration({
            destinationEnvironmentId: envId,
            threadId: parentId,
            action: "removeQueuedDelegate",
            fence: delegateQueueFence,
          });
          const removeDelSel = {
            kind: "row" as const,
            action: "removeQueuedDelegate" as const,
            locator: { kind: "subagent" as const, taskId: taskA2.id },
            expectedGeneration: removeDelGen,
          };
          yield* Ref.set(extraRef, {
            rows: [
              {
                key: rowKeyB,
                kind: "delegate",
                status: "queued",
                control: removeDelSel,
              },
            ],
            candidates: [
              {
                rowKey: rowKeyB,
                owner: { environmentId: envId, threadId: parentId },
                kind: "row",
                selection: removeDelSel,
                fence: delegateQueueFence,
              },
            ],
          });

          const opDelQueue = uuid(1302);
          yield* taskStop.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: defaultAuthority,
            request: { threadId: parentId, requestId: opDelQueue, selection: removeDelSel },
          });
          yield* worker.drain();
          const delQueuePage = yield* taskStop.read({
            owner: { environmentId: envId, threadId: parentId },
            authority: defaultAuthority,
            request: { threadId: parentId, page: { kind: "targets", operationId: opDelQueue } },
          });
          if (delQueuePage.kind !== "targets") return assert.fail("expected targets");
          assert.deepStrictEqual(delQueuePage.targets[0]?.outcome, {
            state: "confirmed",
            disposition: "removed",
          });
          const child2Final = yield* orchestrator.getThreadProjection(child2Id);
          assert.strictEqual(child2Final.runs.find((r) => r.id === runA2.id)?.status, "cancelled");
          assert.strictEqual(child2Final.runs.find((r) => r.id === runB2.id)?.status, "queued");
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
              (s) => s.id === taskA2.id,
            )?.cancelledRunId,
            runA2.id,
          );

          // Subcase 3: Finished result on parent task A3 (via real EventSink + recoverDelegatedTasks)
          // wins (ended: completed) and preserves the finished answer!
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("delegate:A3"),
            parentThreadId: parentId,
            parentRunId: parentRun0.id,
            parentNodeId: parentRun0.rootNodeId!,
            task: "Task A3",
            title: "Task A3",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          });
          const taskA3 = (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
            (s) => s.prompt === "Task A3",
          )!;
          const child3Id = taskA3.childThreadId!;
          const runA3 = (yield* orchestrator.getThreadProjection(child3Id)).runs[0]!;
          const child3StartRows = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${child3Id} AND effect_type = 'provider-turn.start' AND status = 'pending'
          `;
          const child3StartEffectId = child3StartRows[0]!.effect_id;
          const finishFence = {
            kind: "localDelegate" as const,
            taskId: taskA3.id,
            child: { environmentId: envId, threadId: child3Id },
            runId: runA3.id,
            messageId: runA3.userMessageId,
            execution: {
              kind: "initialStart" as const,
              runId: runA3.id,
              attemptId: runA3.activeAttemptId!,
              effectId: child3StartEffectId,
            },
          };
          const finishSel = {
            kind: "row" as const,
            action: "cancelDelegateStart" as const,
            locator: { kind: "subagent" as const, taskId: taskA3.id },
            expectedGeneration: computeThreadTaskGeneration({
              destinationEnvironmentId: envId,
              threadId: parentId,
              action: "cancelDelegateStart",
              fence: finishFence,
            }),
          };
          yield* finishChildRunWithAnswer(child3Id, runA3.id, "Final preserved answer", "A3-done");
          yield* orchestrator.recoverDelegatedTasks;
          yield* Ref.set(extraRef, {
            rows: [
              {
                key: rowKeyA,
                kind: "delegate",
                status: "starting",
                control: finishSel,
              },
            ],
            candidates: [
              {
                rowKey: rowKeyA,
                owner: { environmentId: envId, threadId: parentId },
                kind: "row",
                selection: finishSel,
                fence: finishFence,
              },
            ],
          });
          const opFinished = uuid(1303);
          yield* taskStop.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: defaultAuthority,
            request: { threadId: parentId, requestId: opFinished, selection: finishSel },
          });
          yield* worker.drain();
          const finishedPage = yield* taskStop.read({
            owner: { environmentId: envId, threadId: parentId },
            authority: defaultAuthority,
            request: { threadId: parentId, page: { kind: "targets", operationId: opFinished } },
          });
          if (finishedPage.kind !== "targets") return assert.fail("expected targets");
          assert.deepStrictEqual(finishedPage.targets[0]?.outcome, {
            state: "ended",
            terminalStatus: "completed",
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
              (s) => s.id === taskA3.id,
            )?.result,
            "Final preserved answer",
          );

          // Subcase 4: Mixed confirmed + unsupported results in Stop all.
          const mixedId = ThreadId.make("thread:mixed-stop-all");
          yield* createThread(mixedId);
          yield* sendMessage(mixedId, "active-mixed", "start_immediately");
          yield* sendMessage(mixedId, "queued-mixed", "queue_after_active");
          const unsupKey = "e".repeat(64) as ThreadTaskKey;
          const unsupFence = fixtureExactFence(mixedId, "mixed");
          const unsupGen = computeThreadTaskGeneration({
            destinationEnvironmentId: envId,
            threadId: mixedId,
            action: "interruptTurn",
            fence: unsupFence,
          });
          const unsupSel = {
            kind: "row" as const,
            action: "interruptTurn" as const,
            locator: { kind: "run" as const, runId: unsupFence.capture.native.runId },
            expectedGeneration: unsupGen,
          };
          yield* Ref.set(extraRef, {
            rows: [
              {
                key: unsupKey,
                kind: "run",
                status: "running",
                control: unsupSel,
              },
            ],
            candidates: [
              {
                rowKey: unsupKey,
                owner: { environmentId: envId, threadId: mixedId },
                kind: "row",
                selection: unsupSel,
                fence: unsupFence,
              },
            ],
          });
          const tasksRead = yield* ThreadTasksService;
          const mixedWork = yield* tasksRead.readLocal({
            owner: { environmentId: envId, threadId: mixedId },
            authority: defaultAuthority,
          });
          const mixedPlan = planThreadTasksStopAll({
            owner: { environmentId: envId, threadId: mixedId },
            audience: "ordinary",
            work: mixedWork,
          });
          if (mixedPlan.kind !== "ready") return assert.fail("expected ready mixed plan");
          const opMixed = uuid(1304);
          const mixedInitial = yield* taskStop.apply({
            owner: { environmentId: envId, threadId: mixedId },
            authority: defaultAuthority,
            request: {
              threadId: mixedId,
              requestId: opMixed,
              selection: { kind: "all", actionSetStamp: mixedPlan.stopAll.actionSetStamp },
            },
          });
          assert.isFalse(mixedInitial.receipt.settled);
          assert.strictEqual(mixedInitial.receipt.totals.accepted, 1);
          assert.isAtLeast(mixedInitial.receipt.totals.confirmed, 1);
          const changes = yield* stopStore.subscribeChanges;
          yield* worker.drain();
          yield* changes.pipe(
            Stream.filter((change) => change.operationId === opMixed),
            Stream.runHead,
          );
          const mixedSummary = (yield* taskStop.recent({
            owner: { environmentId: envId, threadId: mixedId },
            authority: defaultAuthority,
          })).find((s) => s.operationId === opMixed);
          assert.isTrue(mixedSummary?.settled);
          assert.strictEqual(mixedSummary?.totals.unsupported, 1);
          assert.isAtLeast(mixedSummary?.totals.confirmed ?? 0, 1);
        }).pipe(Effect.provide(harness));
      }),
  );

  const openExactAction = Effect.fn("ThreadTaskStopService.test.openExactAction")(function* (
    fake: ReturnType<typeof makeExactWorkAdapter>,
    suffix: string,
    authority: ThreadTasksAuthority = defaultAuthority,
    authOverride?: AuthSessions.AuthSessionRepository["Service"],
  ) {
    const gate = yield* ServerEnvironment.makeThreadTaskActionsGate(true);
    const graph = yield* Layer.build(
      layerThreadTasksForRoutes.pipe(
        Layer.provideMerge(layerThreadTaskStopRuntime),
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.succeed(ServerEnvironment.ThreadTaskActionsGate, gate),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              listForThread: () => Effect.succeed([]),
            }),
            ...(authOverride === undefined
              ? []
              : [Layer.succeed(AuthSessions.AuthSessionRepository, authOverride)]),
          ),
        ),
      ),
    );
    const tid = ThreadId.make(`thread:exact:${suffix}`);
    const owner = { environmentId: envId, threadId: tid };
    yield* createThread(tid);
    yield* sendMessage(tid, "exact", "start_immediately");
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(tid);
    const run = projection.runs[0];
    assert(run);
    const attempt = projection.attempts.find((attempt) => attempt.id === run.activeAttemptId);
    assert(attempt);
    const { work } = yield* mountExactTurn(fake, run, attempt, suffix);

    const tasks = Context.get(graph, ThreadTasksService);
    const cut = yield* tasks.readSnapshot({ owner, authority, actions: gate });
    const selection = cut.rows.find(
      (row) => row.control.kind === "row" && row.control.action === "interruptTurn",
    )?.control;
    assert(selection?.kind === "row");
    const stop = Context.get(graph, ThreadTaskStopService);
    const worker = Context.get(graph, ThreadTaskStopWorker);
    const apply = (requestId: ThreadTaskRequestId) =>
      stop.apply({
        owner,
        authority,
        request: { requestId, threadId: tid, selection },
      });
    return { gate, stop, worker, apply, tid, owner, tasks, work };
  });

  const reserveRescueForExactWork = Effect.fn(
    "ThreadTaskStopService.test.reserveRescueForExactWork",
  )(function* (work: ReturnType<typeof makeExactTurnCapture>) {
    const sink = yield* EventSink.EventSinkV2;
    const receiptId = "rescue-for-exact-work";
    assert.isTrue(
      yield* sink.commitContextRescue({
        record: {
          receipt: {
            version: 1,
            id: receiptId,
            requestId: CommandId.make(receiptId),
            threadId: work.threadId,
            actor: "human",
            route: "fresh",
            phase: "reserved",
            order: ContextRescueMethod.literals,
            candidates: [],
            queueHeld: true,
            replacementCommitted: false,
            seedTransfer: "not-sent",
          },
          principal: { kind: "human", key: defaultAuthority.principal },
          cutDigest: digest,
          sourceKey: "exact-work-fixture",
          source: {
            providerThreadId: work.providerThreadId,
            providerSessionId: work.providerSessionId,
            nativeThreadId: work.native.nativeThreadId,
            historyHead: "fixture-history",
            selection: modelSelection,
          },
          stopGeneration: 0,
          markerOrdinal: 1,
          deadline: 1000,
          plans: [],
        },
      }),
    );
    return receiptId;
  });

  it.effect(
    "stops rescue at commit even when the only Tasks target is an accepted exact stop",
    () =>
      Effect.gen(function* () {
        const fake = makeExactWorkAdapter(instanceId);
        yield* Effect.gen(function* () {
          const store = yield* ThreadTaskStopStore;
          const { gate, owner, stop, tasks, worker, work } = yield* openExactAction(fake, "rescue");
          const rescue = Context.get(
            yield* Layer.build(ContextRescueStore.layer),
            ContextRescueStore.ContextRescueStore,
          );
          const receiptId = yield* reserveRescueForExactWork(work);
          const cut = yield* tasks.readSnapshot({
            owner,
            authority: defaultAuthority,
            actions: gate,
          });
          assert(cut.stopAll);
          assert.deepEqual(cut.stopAll.targets, [{ kind: "run", count: 1 }]);

          const operationId = uuid(9851);
          const result = yield* stop.apply({
            owner,
            authority: defaultAuthority,
            request: {
              threadId: owner.threadId,
              requestId: operationId,
              selection: { kind: "all", actionSetStamp: cut.stopAll.actionSetStamp },
            },
          });
          assert.equal(result.receipt.totals.accepted, 1);
          assert.isFalse(result.receipt.settled);
          const rescued = yield* rescue.get(receiptId);
          assert.equal(rescued?.record.receipt.phase, "stopped");
          assert.equal(rescued?.record.receipt.reason, "interrupted");
          assert.lengthOf(fake.offered, 0);

          yield* gate.setEnabled(false);
          const changes = yield* store.subscribeChanges;
          assert.isTrue(yield* worker.runOnce);
          const settled = yield* changes.pipe(
            Stream.filter((change) => change.operationId === operationId),
            Stream.mapEffect(() =>
              store.getOperation(operationId).pipe(Effect.map(Option.getOrThrow)),
            ),
            Stream.filter(({ operation }) => operation.settled),
            Stream.runHead,
          );
          assert.deepEqual(
            Option.getOrThrow(settled).targets.map(({ outcome }) => outcome),
            [{ state: "refused", reason: "policy_denied" }],
          );
          assert.deepEqual(yield* rescue.get(receiptId), rescued);
          assert.lengthOf(fake.offered, 0);
        }).pipe(Effect.provide(makeIntegrationHarness({ exactAdapter: fake.adapter })));
      }),
  );

  it.effect("retakes an exact Tasks cut when a rescue commit advances the reader", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-exact-rescue-recut-" });
      const databaseLayer = SqlitePersistence.layerFromPath(
        path.join(directory, "state.sqlite"),
      ).pipe(Layer.provide(NodeServices.layer));
      const fake = makeExactWorkAdapter(instanceId);
      yield* Effect.gen(function* () {
        const { gate, owner, tasks, work } = yield* openExactAction(fake, "rescue-recut");
        const input = { owner, authority: defaultAuthority, actions: gate };
        const before = yield* tasks.readSnapshot(input);
        assert(before.stopAll);
        const sink = yield* EventSink.EventSinkV2;
        const reader = yield* sink.openTasksInvalidationReader({ threadIds: [owner.threadId] });
        const beforePosition = reader.position();
        const readingExact = yield* Deferred.make<void>();
        const writer = yield* Deferred.await(readingExact).pipe(
          Effect.andThen(reserveRescueForExactWork(work)),
          Effect.forkScoped,
        );
        let exactReads = 0;
        const ready = yield* tasks.subscribe(input).pipe(
          Stream.filter((frame) => frame.kind === "ready"),
          Stream.runHead,
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            statement
              .compile()[0]
              .includes("JOIN orchestration_v2_projection_provider_session_bindings AS binding") &&
            exactReads++ === 0
              ? Deferred.succeed(readingExact, undefined).pipe(
                  Effect.andThen(Fiber.join(writer)),
                  Effect.orDie,
                  Effect.as(statement),
                )
              : Effect.succeed(statement),
          ),
        );
        assert.equal(reader.position(), beforePosition + 1);
        assert.equal(exactReads, 2);
        const after = yield* tasks.readSnapshot(input);
        assert(after.stopAll);
        assert.notEqual(after.stopAll.actionSetStamp, before.stopAll.actionSetStamp);
        assert.deepEqual(Option.getOrThrow(ready).stopAll, after.stopAll);
      }).pipe(
        Effect.provide(makeIntegrationHarness({ exactAdapter: fake.adapter, databaseLayer })),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    "corrupt",
    "missing-issuer",
    "deleted",
    "interrupted-liveness",
    "skipped",
    "ambiguous-fence",
  ] as const)("settles an exact leader through the dispatcher after %s", (scenario) =>
    Effect.gen(function* () {
      const fake = makeExactWorkAdapter(instanceId);
      yield* Effect.gen(function* () {
        const store = yield* ThreadTaskStopStore;
        const sql = yield* SqlClient.SqlClient;
        const { apply, tid } = yield* openExactAction(fake, scenario);
        const operationId = uuid(9850);
        assert.equal((yield* apply(operationId)).receipt.totals.accepted, 1);
        if (scenario === "corrupt") {
          yield* sql`UPDATE orchestration_v2_thread_task_stop_targets SET payload_json = '{"version":1,"kind":"tasks","target":{"candidate":{"fence":{"kind":"provider","handle":{}}}}}'
            WHERE operation_id = ${operationId}`;
        }
        if (scenario === "deleted") {
          yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${DateTime.formatIso(yield* DateTime.now)}
            WHERE thread_id = ${tid}`;
        }

        const liveness = yield* Deferred.make<void>();
        const wrapped = {
          ...store,
          isThreadLive:
            scenario === "interrupted-liveness"
              ? () => Deferred.succeed(liveness, undefined).pipe(Effect.andThen(Effect.never))
              : store.isThreadLive,
          markIssued:
            scenario === "skipped"
              ? () => Effect.succeed("skipped" as const)
              : scenario === "ambiguous-fence"
                ? (input: Parameters<typeof store.markIssued>[0]) =>
                    store
                      .markIssued(input)
                      .pipe(
                        Effect.andThen(
                          Effect.fail(new ThreadTasksError({ reason: "unavailable" })),
                        ),
                      )
                : store.markIssued,
          recordOutcome: () => Effect.die("exact outcomes belong to the dispatcher"),
        } satisfies ThreadTaskStopStore["Service"];
        const worker = Context.get(
          yield* Layer.build(
            Layer.fresh(layerThreadTaskStopWorker).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(ThreadTaskStopStore, wrapped),
                  Layer.succeed(
                    ThreadTaskProviderStopIssuer,
                    scenario === "missing-issuer"
                      ? {}
                      : {
                          exact: {
                            issueCommitted: () =>
                              Effect.die("must not offer before the crash fence"),
                          },
                        },
                  ),
                ),
              ),
            ),
          ),
          ThreadTaskStopWorker,
        );
        const changes = yield* store.subscribeChanges;
        const issuing = yield* worker.runOnce.pipe(Effect.exit, Effect.forkScoped);
        if (scenario === "interrupted-liveness") {
          yield* Deferred.await(liveness);
          yield* Fiber.interrupt(issuing);
        } else {
          yield* Fiber.join(issuing);
        }
        yield* changes.pipe(
          Stream.filter((change) => change.operationId === operationId),
          Stream.runHead,
        );
        const target = Option.getOrThrow(yield* store.getOperation(operationId)).targets[0];
        assert.equal(target?.phase, "settled");
        assert.deepEqual(
          target?.outcome,
          scenario === "missing-issuer"
            ? { state: "unsupported", reason: "provider_unsupported" }
            : scenario === "deleted"
              ? { state: "refused", reason: "thread_deleted" }
              : { state: "failed", reason: "execution_failed", retryable: scenario !== "corrupt" },
        );
        assert.equal(target?.issuedAt !== null, scenario === "ambiguous-fence");
        assert.lengthOf(fake.offered, 0);
      }).pipe(Effect.provide(makeIntegrationHarness({ exactAdapter: fake.adapter })));
    }),
  );

  it.effect.each(["closed", "contention", "timeout", "interrupted", "after-offer"] as const)(
    "owns exact admission through %s",
    (scenario) =>
      Effect.gen(function* () {
        const fake = makeExactWorkAdapter(instanceId);
        yield* Effect.gen(function* () {
          const store = yield* ThreadTaskStopStore;
          const { worker, apply } = yield* openExactAction(fake, scenario);
          const operationId = uuid(9800);
          assert.equal((yield* apply(operationId)).receipt.totals.accepted, 1);
          const changes = yield* store.subscribeChanges;
          const entered = yield* Deferred.make<void>();
          const parked = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
          if (scenario === "closed") fake.controls.transportOpen = false;
          if (scenario === "contention") fake.controls.rechecks = 2;
          if (scenario === "timeout") fake.controls.beforePrepare = parked;
          if (scenario === "interrupted") fake.controls.beforeOffer = parked;
          if (scenario === "after-offer") fake.controls.afterOffer = parked;
          const issuing = yield* worker.runOnce.pipe(Effect.forkScoped);
          if (scenario === "timeout" || scenario === "interrupted" || scenario === "after-offer") {
            yield* Deferred.await(entered);
            if (scenario === "timeout") {
              yield* TestClock.adjust(2000);
              assert.isTrue(yield* Fiber.join(issuing));
            } else {
              yield* Fiber.interrupt(issuing);
            }
          } else {
            assert.isTrue(yield* Fiber.join(issuing));
          }
          if (scenario === "after-offer") {
            assert.lengthOf(fake.offered, 1);
            fake.offered[0]!.admission.observe({ kind: "terminal", status: "interrupted" });
          } else {
            assert.lengthOf(fake.offered, 0);
          }
          const settled = yield* changes.pipe(
            Stream.filter((change) => change.operationId === operationId),
            Stream.mapEffect(() =>
              store.getOperation(operationId).pipe(Effect.map(Option.getOrThrow)),
            ),
            Stream.filter(({ operation }) => operation.settled),
            Stream.runHead,
          );
          assert.deepEqual(
            Option.getOrThrow(settled).targets[0]?.outcome,
            scenario === "after-offer"
              ? { state: "ended", terminalStatus: "interrupted" }
              : scenario === "closed"
                ? { state: "failed", reason: "unissued_runtime_lost", retryable: false }
                : { state: "failed", reason: "execution_failed", retryable: true },
          );
          if (scenario === "contention") assert.equal(fake.controls.disposals, 2);
        }).pipe(Effect.provide(makeIntegrationHarness({ exactAdapter: fake.adapter })));
      }),
  );

  it.effect.each(["commit failure", "cleanup defect"] as const)(
    "keeps an admitted exact stop successful after an authority transaction %s",
    (fault) =>
      Effect.gen(function* () {
        const fake = makeExactWorkAdapter(instanceId);
        let rolledBackAfterOffer = false;
        const wrapSql = (sql: SqlClient.SqlClient) =>
          new Proxy(sql, {
            get(target, property, receiver) {
              if (property !== "withTransaction") return Reflect.get(target, property, receiver);
              const withTransaction: SqlClient.SqlClient["withTransaction"] = (body) =>
                Effect.gen(function* () {
                  const begin = yield* SqlClient.BeginTransaction;
                  if (begin !== "BEGIN IMMEDIATE") return yield* target.withTransaction(body);
                  const offersBefore = fake.offered.length;
                  const transaction = target.withTransaction(
                    body.pipe(
                      Effect.tap(() =>
                        fake.offered.length === offersBefore
                          ? Effect.void
                          : target`ROLLBACK`.pipe(
                              Effect.tap(() =>
                                Effect.sync(() => {
                                  rolledBackAfterOffer = true;
                                }),
                              ),
                            ),
                      ),
                    ),
                  );
                  return yield* fault === "cleanup defect"
                    ? Effect.orDie(transaction)
                    : transaction;
                });
              return withTransaction;
            },
          });

        yield* Effect.gen(function* () {
          const store = yield* ThreadTaskStopStore;
          const sql = yield* SqlClient.SqlClient;
          const { worker, apply } = yield* openExactAction(fake, fault);
          const operationId = uuid(9801);
          assert.equal((yield* apply(operationId)).receipt.totals.accepted, 1);
          const changes = yield* store.subscribeChanges;
          let afterOfferOutsideWriter = false;
          fake.controls.afterOffer = Effect.gen(function* () {
            afterOfferOutsideWriter = Option.isNone(
              yield* Effect.serviceOption(sql.transactionService),
            );
          });

          const issued = yield* worker.runOnce.pipe(Effect.exit);
          assert.isTrue(rolledBackAfterOffer);
          assert.lengthOf(fake.offered, 1);
          assert(Exit.isSuccess(issued));
          assert.isTrue(issued.value);
          assert.isTrue(afterOfferOutsideWriter);
          assert.equal(fake.controls.disposals, 0);

          fake.offered[0]!.admission.observe({ kind: "terminal", status: "interrupted" });
          const settled = yield* changes.pipe(
            Stream.filter((change) => change.operationId === operationId),
            Stream.mapEffect(() =>
              store.getOperation(operationId).pipe(Effect.map(Option.getOrThrow)),
            ),
            Stream.filter(({ operation }) => operation.settled),
            Stream.runHead,
          );
          assert.deepEqual(Option.getOrThrow(settled).targets[0]?.outcome, {
            state: "ended",
            terminalStatus: "interrupted",
          });
        }).pipe(Effect.provide(makeIntegrationHarness({ exactAdapter: fake.adapter, wrapSql })));
      }),
  );

  it.effect.each([
    ["revocation", "mutation"],
    ["revocation", "offer"],
    ["replacement", "mutation"],
    ["replacement", "offer"],
    ["deletion", "mutation"],
    ["deletion", "offer"],
    ["link", "mutation"],
    ["link", "offer"],
    ["expiry", "mutation"],
  ] as const)("serializes exact admission with %s when %s wins", ([change, winner]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-exact-writer-" });
      const databaseLayer = SqlitePersistence.layerFromPath(
        path.join(directory, "state.sqlite"),
      ).pipe(Layer.provide(NodeServices.layer));
      const fake = makeExactWorkAdapter(instanceId);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const authSessions = yield* AuthSessions.AuthSessionRepository;
        const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
        const store = yield* ThreadTaskStopStore;
        const now = yield* DateTime.now;
        const enrollmentId = TeamHostEnrollmentId.make("enrollment:exact");
        const teamId = TeamHostTeamId.make("team:exact");
        const approvalId = TeamHostApprovalId.make("approval:exact");
        const permissions = TEAM_HOST_PERMISSIONS["trusted-operator"];
        const sessionInput = {
          sessionId: AuthSessionId.make("session:exact-writer"),
          subject:
            change === "link" ? `team-host:${enrollmentId}:${teamId}:operator` : "exact-user",
          scopes: change === "link" ? permissions : defaultAuthority.scopes,
          method: change === "link" ? "dpop-access-token" : "browser-session-cookie",
          client: {
            label: null,
            ipAddress: null,
            userAgent: null,
            deviceType: "unknown",
            os: null,
            browser: null,
          },
          issuedAt: now,
          expiresAt: DateTime.add(now, { milliseconds: change === "expiry" ? 1000 : 60_000 }),
          ...(change === "link"
            ? { teamEnrollmentId: enrollmentId, teamId, teamApprovalId: approvalId }
            : {}),
        } satisfies AuthSessions.CreateAuthSessionInput;
        if (change === "link") {
          assert.equal(
            yield* enrollments.enroll({
              enrollment: {
                teamId: "team:exact-primary" as never,
                environmentId: envId,
                enrollmentId,
                relayIssuer: "https://relay.example.com" as never,
                relaySigningPublicKey:
                  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=\n-----END PUBLIC KEY-----" as never,
                origins: ["https://app.example.com" as never],
                profile: "trusted-operator",
                permissions,
              },
              challengeDigest: "c".repeat(64),
              expiresAtSeconds: Math.floor(now.epochMilliseconds / 1000) + 3600,
            }),
            "accepted",
          );
          const link = yield* enrollments.approveLink({
            link: {
              enrollmentId,
              teamId,
              approvalId,
              teamName: "Exact Team" as never,
              profile: "trusted-operator",
              permissions,
              approvedAt: now,
            },
            challengeJti: "exact-link",
            challengeDigest: "d".repeat(64),
            expiresAtSeconds: Math.floor(now.epochMilliseconds / 1000) + 3600,
            now,
          });
          assert.equal(link.status, "accepted");
        }
        yield* authSessions.create(sessionInput);
        let authQueriesInWriter = 0;
        const authOverride = {
          ...authSessions,
          getById: (request: Parameters<typeof authSessions.getById>[0]) =>
            Effect.serviceOption(sql.transactionService).pipe(
              Effect.tap((tx) =>
                Effect.sync(() => {
                  assert.isTrue(
                    Option.isSome(tx),
                    "the authorization read must have the writer transaction",
                  );
                  authQueriesInWriter++;
                }),
              ),
              Effect.andThen(authSessions.getById(request)),
            ),
        };
        const { worker, apply, tid } = yield* openExactAction(
          fake,
          `${change}-${winner}`,
          {
            sessionId: sessionInput.sessionId,
            principal: sessionInput.subject,
            scopes: sessionInput.scopes,
            audience: change === "link" ? "trusted-operator" : "ordinary",
          },
          authOverride,
        );
        const operationId = uuid(9900);
        assert.equal((yield* apply(operationId)).receipt.totals.accepted, 1);
        const changes = yield* store.subscribeChanges;
        const atBoundary = yield* Deferred.make<void>();
        const releaseBoundary = yield* Deferred.make<void>();
        const barrier = Deferred.succeed(atBoundary, undefined).pipe(
          Effect.andThen(Deferred.await(releaseBoundary)),
        );
        if (winner === "mutation" && change !== "expiry") fake.controls.beforePrepare = barrier;
        else fake.controls.beforeOffer = barrier;
        const issuing = yield* worker.runOnce.pipe(Effect.forkScoped);
        yield* Deferred.await(atBoundary);

        const transition = Effect.gen(function* () {
          switch (change) {
            case "deletion":
              yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${DateTime.formatIso(now)}
                WHERE thread_id = ${tid}`;
              return;
            case "replacement":
              yield* authSessions.createReplacingActive({
                session: { ...sessionInput, sessionId: AuthSessionId.make("session:replacement") },
                revokedAt: now,
                replaceSessionId: sessionInput.sessionId,
              });
              return;
            case "revocation":
              yield* authSessions.revoke({ sessionId: sessionInput.sessionId, revokedAt: now });
              return;
            case "link":
              yield* enrollments.detachLink({ enrollmentId, teamId, now });
              return;
            case "expiry":
              return;
          }
        });

        if (change === "expiry") {
          yield* TestClock.adjust(1000);
          yield* Deferred.succeed(releaseBoundary, undefined);
        } else {
          const writerEntered = yield* Deferred.make<void>();
          const releaseWriter = yield* Deferred.make<void>();
          const mutationStarted = yield* Deferred.make<void>();
          const mutating = yield* Deferred.succeed(mutationStarted, undefined).pipe(
            Effect.andThen(
              sql.withTransaction(
                Deferred.succeed(writerEntered, undefined).pipe(
                  Effect.andThen(transition),
                  Effect.andThen(Deferred.await(releaseWriter)),
                ),
              ),
            ),
            Effect.forkScoped,
          );
          yield* Deferred.await(mutationStarted);
          if (winner === "mutation") {
            yield* Deferred.await(writerEntered);
            yield* Deferred.succeed(releaseBoundary, undefined);
            assert.lengthOf(fake.offered, 0);
            yield* Deferred.succeed(releaseWriter, undefined);
          } else {
            assert.isFalse(yield* Deferred.isDone(writerEntered));
            yield* Deferred.succeed(releaseBoundary, undefined);
            yield* Deferred.await(writerEntered);
            assert.lengthOf(fake.offered, 1, "offer must precede the competing writer");
            yield* Deferred.succeed(releaseWriter, undefined);
          }
          yield* Fiber.join(mutating);
        }
        assert.isTrue(yield* Fiber.join(issuing));
        if (winner === "offer") {
          assert.lengthOf(fake.offered, 1);
          fake.offered[0]!.admission.observe({ kind: "terminal", status: "completed" });
        } else {
          assert.lengthOf(fake.offered, 0);
        }
        if (change !== "deletion" || winner === "offer") assert.equal(authQueriesInWriter, 1);
        const settled = yield* changes.pipe(
          Stream.filter((event) => event.operationId === operationId),
          Stream.mapEffect(() =>
            store.getOperation(operationId).pipe(Effect.map(Option.getOrThrow)),
          ),
          Stream.filter(({ operation }) => operation.settled),
          Stream.runHead,
        );
        assert.deepEqual(
          Option.getOrThrow(settled).targets[0]?.outcome,
          winner === "offer"
            ? { state: "ended", terminalStatus: "completed" }
            : {
                state: "refused",
                reason: change === "deletion" ? "thread_deleted" : "policy_denied",
              },
        );
      }).pipe(
        Effect.provide(makeIntegrationHarness({ exactAdapter: fake.adapter, databaseLayer })),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "re-authorizes delayed stops against stored session, Team Host lease/link, and policy before execution and across restart",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-09-09T12:00:00.000Z"));
        const providerIssueCalls = yield* Ref.make(0);
        const remoteIssueCalls = yield* Ref.make(0);
        const extraRef = yield* Ref.make<{
          readonly rows: ReadonlyArray<ThreadTaskActiveWork["rows"][number]>;
          readonly candidates: ReadonlyArray<ThreadTaskCandidate>;
        }>({ rows: [], candidates: [] });

        const providerIssuer: ThreadTaskProviderStopIssuer["Service"] = {
          issue: () =>
            Ref.update(providerIssueCalls, (n) => n + 1).pipe(
              Effect.as({
                state: "confirmed",
                disposition: "interrupted",
              } as const),
            ),
        };
        const remoteIssuer: ThreadTaskRemoteStopIssuer["Service"] = {
          issue: () =>
            Ref.update(remoteIssueCalls, (n) => n + 1).pipe(
              Effect.as({
                state: "confirmed",
                disposition: "cancelled",
              } as const),
            ),
        };

        const harness = makeIntegrationHarness({
          extraCandidates: () => Ref.get(extraRef),
          providerIssuer,
        });
        const layerWithAuth = Layer.mergeAll(
          harness,
          AuthSessions.layer.pipe(Layer.provide(harness)),
          TeamHostEnrollments.layer.pipe(Layer.provide(harness)),
          Layer.succeed(ThreadTaskRemoteStopIssuer, remoteIssuer),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const stopStore = yield* ThreadTaskStopStore;
          const authSessions = yield* AuthSessions.AuthSessionRepository;
          const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
          const tasksRead = yield* ThreadTasksService;

          // Build a fresh stopService + stopWorker with remoteIssuer included too.
          const stopService = yield* Effect.provide(
            ThreadTaskStopService,
            Layer.fresh(layerThreadTaskStopService).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                  Layer.succeed(ThreadTaskStopStore, stopStore),
                  Layer.succeed(ThreadTasksService, tasksRead),
                  Layer.succeed(ThreadTaskProviderStopIssuer, providerIssuer),
                  Layer.succeed(ThreadTaskRemoteStopIssuer, remoteIssuer),
                  Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                  Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                  ManagedPolicy.layerTest().pipe(Layer.orDie),
                ),
              ),
            ),
          );
          const stopWorker = yield* Effect.provide(
            ThreadTaskStopWorker,
            Layer.fresh(layerThreadTaskStopWorker).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                  Layer.succeed(ThreadTaskStopStore, stopStore),
                  Layer.succeed(ThreadTaskProviderStopIssuer, providerIssuer),
                  Layer.succeed(ThreadTaskRemoteStopIssuer, remoteIssuer),
                  Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                  Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                  ManagedPolicy.layerTest().pipe(Layer.orDie),
                ),
              ),
            ),
          );

          const now0 = yield* DateTime.now;
          const enrollmentId = TeamHostEnrollmentId.make("enr:reauth");
          const teamId = TeamHostTeamId.make("team:linked-reauth");
          const approvalId = TeamHostApprovalId.make("apr:reauth");
          const enrollment: TeamHostEnrollment = {
            teamId: "team:primary-reauth" as never,
            environmentId: envId,
            enrollmentId,
            relayIssuer: "https://relay.example.com" as never,
            relaySigningPublicKey:
              "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=\n-----END PUBLIC KEY-----" as never,
            origins: ["https://app.example.com" as never],
            profile: "trusted-operator",
            permissions: [...TEAM_HOST_PERMISSIONS["trusted-operator"]],
          };
          assert.strictEqual(
            yield* enrollments.enroll({
              enrollment,
              challengeDigest: "a".repeat(64),
              expiresAtSeconds: Math.floor(now0.epochMilliseconds / 1000) + 3600,
            }),
            "accepted",
          );
          assert.strictEqual(
            (yield* enrollments.approveLink({
              link: {
                enrollmentId,
                teamId,
                teamName: "Ops Team" as never,
                approvalId,
                profile: "trusted-operator",
                permissions: [...TEAM_HOST_PERMISSIONS["trusted-operator"]],
                approvedAt: now0,
              },
              challengeJti: "jti-link-1",
              challengeDigest: "b".repeat(64),
              expiresAtSeconds: Math.floor(now0.epochMilliseconds / 1000) + 3600,
              now: now0,
            })).status,
            "accepted",
          );

          const makeTeamSession = (id: string, ttlSeconds: number) =>
            Effect.gen(function* () {
              const issuedAt = yield* DateTime.now;
              const sessionId = AuthSessionId.make(id);
              const subject = `team-host:${enrollmentId}:${teamId}:user-${id}`;
              yield* authSessions.create({
                sessionId,
                subject,
                scopes: [...TEAM_HOST_PERMISSIONS["trusted-operator"]],
                method: "dpop-access-token",
                client: {
                  label: "Team Operator",
                  ipAddress: null,
                  userAgent: null,
                  deviceType: "unknown",
                  os: null,
                  browser: null,
                },
                issuedAt,
                expiresAt: DateTime.add(issuedAt, { seconds: ttlSeconds }),
                teamEnrollmentId: enrollmentId,
                teamId,
                teamApprovalId: approvalId,
              });
              return {
                audience: "trusted-operator" as const,
                sessionId,
                principal: subject,
                scopes: [...TEAM_HOST_PERMISSIONS["trusted-operator"]],
              } satisfies ThreadTasksAuthority;
            });

          const makeOrdinarySession = (id: string, ttlSeconds: number) =>
            Effect.gen(function* () {
              const issuedAt = yield* DateTime.now;
              const sessionId = AuthSessionId.make(id);
              const subject = `ordinary-${id}`;
              yield* authSessions.create({
                sessionId,
                subject,
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                method: "browser-session-cookie",
                client: {
                  label: "Operator",
                  ipAddress: null,
                  userAgent: null,
                  deviceType: "unknown",
                  os: null,
                  browser: null,
                },
                issuedAt,
                expiresAt: DateTime.add(issuedAt, { seconds: ttlSeconds }),
              });
              return {
                audience: "ordinary" as const,
                sessionId,
                principal: subject,
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              } satisfies ThreadTasksAuthority;
            });

          // Parent + real local delegated child with a pending start and a queued follow-up.
          const parentId = ThreadId.make("thread:reauth-parent");
          yield* createThread(parentId);
          yield* sendMessage(parentId, "parent-run", "start_immediately");
          const parentProj = yield* orchestrator.getThreadProjection(parentId);
          const parentRun = parentProj.runs[0]!;
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("del:reauth-1"),
            parentThreadId: parentId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Child work 1",
            title: "Child 1",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
          });
          const task1 = (yield* orchestrator.getThreadProjection(parentId)).subagents[0]!;
          const childId = task1.childThreadId!;
          const childStartRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
          const startEffectId = `effect:delegated-task:${task1.id}:initial-start:provider-turn.start:${childStartRun.id}`;
          const sql = yield* SqlClient.SqlClient;
          const actualStartRows = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${childId} AND effect_type = 'provider-turn.start' AND status = 'pending'
          `;
          const childStartEffectId = actualStartRows[0]?.effect_id ?? startEffectId;

          // Case 1: Team Host trusted-operator lease expires between acceptance and worker execution.
          const expAuth = yield* makeTeamSession("sess:team-exp", 60);
          const delStartFence = {
            kind: "localDelegate" as const,
            taskId: task1.id,
            child: { environmentId: envId, threadId: childId },
            runId: childStartRun.id,
            messageId: childStartRun.userMessageId,
            execution: {
              kind: "initialStart" as const,
              runId: childStartRun.id,
              attemptId: childStartRun.activeAttemptId!,
              effectId: childStartEffectId,
            },
          };
          const delStartKey = "a".repeat(64) as ThreadTaskKey;
          const delStartSel = {
            kind: "row" as const,
            action: "cancelDelegateStart" as const,
            locator: { kind: "subagent" as const, taskId: task1.id },
            expectedGeneration: computeThreadTaskGeneration({
              destinationEnvironmentId: envId,
              threadId: parentId,
              action: "cancelDelegateStart",
              fence: delStartFence,
            }),
          };
          yield* Ref.set(extraRef, {
            rows: [
              { key: delStartKey, kind: "delegate", status: "starting", control: delStartSel },
            ],
            candidates: [
              {
                rowKey: delStartKey,
                owner: { environmentId: envId, threadId: parentId },
                kind: "row",
                selection: delStartSel,
                fence: delStartFence,
              },
            ],
          });

          const opExp = uuid(1401);
          const expAccepted = yield* stopService.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: expAuth,
            request: { threadId: parentId, requestId: opExp, selection: delStartSel },
          });
          assert.strictEqual(expAccepted.receipt.totals.accepted, 1);

          // Advance TestClock past the 60s Team Host lease BEFORE the gated worker runs.
          yield* TestClock.adjust("61 seconds");
          assert.isTrue(yield* stopWorker.runOnce);
          const expStored = yield* stopStore.getOperation(opExp);
          if (Option.isNone(expStored)) return assert.fail("expected expStored");
          assert.isTrue(expStored.value.operation.settled);
          assert.deepStrictEqual(expStored.value.targets[0]?.outcome, {
            state: "refused",
            reason: "policy_denied",
          });
          // Child start must remain untouched!
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(childId)).runs[0]?.status,
            "starting",
          );

          // Case 2: Session revoked between acceptance and issue -> refuses local_delegate,
          // providerIssuer, and remoteIssuer without invoking either issuer!
          const revAuth = yield* makeOrdinarySession("sess:ord-rev", 600);
          const bgKey = "b".repeat(64) as ThreadTaskKey;
          const bgFence = fixtureForceFence(parentId, "reauth");
          const bgSel = {
            kind: "row" as const,
            action: "forceStop" as const,
            locator: { kind: "run" as const, runId: bgFence.runId },
            expectedGeneration: computeThreadTaskGeneration({
              destinationEnvironmentId: envId,
              threadId: parentId,
              action: "forceStop",
              fence: bgFence,
            }),
          };
          const remKey = "c".repeat(64) as ThreadTaskKey;
          const remFence = {
            kind: "remoteDelegate" as const,
            taskId: task1.id,
            child: {
              environmentId: EnvironmentId.make("env-peer"),
              threadId: ThreadId.make("t:peer"),
            },
            selection: {
              kind: "nativeTurn" as const,
              runId: RunId.make("run:peer"),
              expectedGeneration: "7".repeat(64) as ThreadTaskGeneration,
            },
          };
          const remSel = {
            kind: "row" as const,
            action: "interruptRemoteDelegatedTurn" as const,
            locator: { kind: "subagent" as const, taskId: task1.id },
            expectedGeneration: computeThreadTaskGeneration({
              destinationEnvironmentId: envId,
              threadId: parentId,
              action: "interruptRemoteDelegatedTurn",
              fence: remFence,
            }),
          };
          yield* Ref.set(extraRef, {
            rows: [
              {
                key: bgKey,
                kind: "run",
                status: "running",
                control: bgSel,
              },
              { key: remKey, kind: "delegate", status: "running", control: remSel },
            ],
            candidates: [
              {
                rowKey: bgKey,
                owner: { environmentId: envId, threadId: parentId },
                kind: "row",
                selection: bgSel,
                fence: bgFence,
              },
              {
                rowKey: remKey,
                owner: { environmentId: envId, threadId: parentId },
                kind: "row",
                selection: remSel,
                fence: remFence,
              },
            ],
          });

          const opBg = uuid(1402);
          const opRem = uuid(1403);
          yield* stopService.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: revAuth,
            request: { threadId: parentId, requestId: opBg, selection: bgSel },
          });
          yield* stopService.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: revAuth,
            request: { threadId: parentId, requestId: opRem, selection: remSel },
          });

          // Revoke session before worker runs!
          yield* authSessions.revoke({
            sessionId: revAuth.sessionId,
            revokedAt: yield* DateTime.now,
          });
          while (yield* stopWorker.runOnce) {
            // drain
          }
          assert.strictEqual(yield* Ref.get(providerIssueCalls), 0);
          assert.strictEqual(yield* Ref.get(remoteIssueCalls), 0);
          const bgStored = yield* stopStore.getOperation(opBg);
          const remStored = yield* stopStore.getOperation(opRem);
          assert.deepStrictEqual(Option.getOrThrow(bgStored).targets[0]?.outcome, {
            state: "refused",
            reason: "policy_denied",
          });
          assert.deepStrictEqual(Option.getOrThrow(remStored).targets[0]?.outcome, {
            state: "refused",
            reason: "policy_denied",
          });

          // Direct ThreadTaskStopService.issue also enforces re-authorization for both optional issuers.
          const directProvider = yield* stopService.issue({
            target: {
              kind: "tasks",
              operationId: opBg,
              ordinal: 0,
              owner: { environmentId: envId, threadId: parentId },
              authority: revAuth,
              target: {
                candidate: {
                  rowKey: bgKey,
                  owner: { environmentId: envId, threadId: parentId },
                  kind: "row",
                  selection: bgSel,
                  fence: bgFence,
                },
                disposition: "apply",
              },
            },
            recordEvidence: () => Effect.void,
          });
          assert.deepStrictEqual(directProvider, { state: "refused", reason: "policy_denied" });
          const directRemote = yield* stopService.issue({
            target: {
              kind: "tasks",
              operationId: opRem,
              ordinal: 0,
              owner: { environmentId: envId, threadId: parentId },
              authority: revAuth,
              target: {
                candidate: {
                  rowKey: remKey,
                  owner: { environmentId: envId, threadId: parentId },
                  kind: "row",
                  selection: remSel,
                  fence: remFence,
                },
                disposition: "apply",
              },
            },
            recordEvidence: () => Effect.void,
          });
          assert.deepStrictEqual(directRemote, { state: "refused", reason: "policy_denied" });
          assert.strictEqual(yield* Ref.get(providerIssueCalls), 0);
          assert.strictEqual(yield* Ref.get(remoteIssueCalls), 0);

          // Case 3: Post-restart recovery requeue of a claimed local_delegate target whose Team Host
          // link was detached across restart -> must refuse without cancelling the child!
          const restartAuth = yield* makeTeamSession("sess:team-restart", 600);
          yield* Ref.set(extraRef, {
            rows: [
              { key: delStartKey, kind: "delegate", status: "starting", control: delStartSel },
            ],
            candidates: [
              {
                rowKey: delStartKey,
                owner: { environmentId: envId, threadId: parentId },
                kind: "row",
                selection: delStartSel,
                fence: delStartFence,
              },
            ],
          });
          const opRestart = uuid(1404);
          yield* stopService.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: restartAuth,
            request: { threadId: parentId, requestId: opRestart, selection: delStartSel },
          });
          const claimedOld = yield* stopStore.claimNextTarget({ workerId: "crashed-worker" });
          assert.isTrue(Option.isSome(claimedOld));
          // Simulate restart: detach Team Host link, reconcile process loss (requeues T3 local_delegate),
          // then run a fresh post-restart worker.
          yield* enrollments.detachLink({
            enrollmentId,
            teamId,
            now: yield* DateTime.now,
          });
          const rec = yield* stopStore.reconcileAfterProcessLoss();
          assert.strictEqual(rec.requeued, 1);
          assert.isTrue(yield* stopWorker.runOnce);
          const restartStored = yield* stopStore.getOperation(opRestart);
          assert.deepStrictEqual(Option.getOrThrow(restartStored).targets[0]?.outcome, {
            state: "refused",
            reason: "policy_denied",
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(childId)).runs[0]?.status,
            "starting",
          );
        }).pipe(Effect.provide(layerWithAuth));
      }),
  );

  it.effect(
    "enforces current destination managed admission policy on a rebuilt worker and rechecks revocation inside the local writer and external issue boundary",
    () =>
      Effect.gen(function* () {
        const extraRef = yield* Ref.make<{
          readonly rows: ReadonlyArray<ThreadTaskActiveWork["rows"][number]>;
          readonly candidates: ReadonlyArray<ThreadTaskCandidate>;
        }>({ rows: [], candidates: [] });
        const providerIssueCalls = yield* Ref.make(0);
        const providerIssuer: ThreadTaskProviderStopIssuer["Service"] = {
          issue: () =>
            Ref.update(providerIssueCalls, (n) => n + 1).pipe(
              Effect.as({
                state: "confirmed" as const,
                disposition: "interrupted" as const,
              }),
            ),
        };
        const harness = makeIntegrationHarness({
          extraCandidates: () => Ref.get(extraRef),
          providerIssuer,
        });
        const layerWithAuth = Layer.mergeAll(
          harness,
          AuthSessions.layer.pipe(Layer.provide(harness)),
          TeamHostEnrollments.layer.pipe(Layer.provide(harness)),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const stopStore = yield* ThreadTaskStopStore;
          const authSessions = yield* AuthSessions.AuthSessionRepository;
          const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
          const tasksRead = yield* ThreadTasksService;
          const sql = yield* SqlClient.SqlClient;

          const buildWorker = (opts?: {
            readonly managedPolicyDoc?: Parameters<typeof ManagedPolicy.layerTest>[0];
            readonly authPolicy?: "loopback-browser" | "remote-reachable" | "unsafe-no-auth";
            readonly authSessionsOverride?: AuthSessions.AuthSessionRepository["Service"];
          }) =>
            Effect.provide(
              ThreadTaskStopWorker,
              Layer.fresh(layerThreadTaskStopWorker).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                    Layer.succeed(ThreadTaskStopStore, stopStore),
                    Layer.succeed(ThreadTaskProviderStopIssuer, providerIssuer),
                    Layer.succeed(
                      AuthSessions.AuthSessionRepository,
                      opts?.authSessionsOverride ?? authSessions,
                    ),
                    Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                    ManagedPolicy.layerTest(opts?.managedPolicyDoc).pipe(Layer.orDie),
                    ...(opts?.authPolicy === undefined
                      ? []
                      : [
                          Layer.succeed(EnvironmentAuthPolicy.EnvironmentAuthPolicy, {
                            getDescriptor: () =>
                              Effect.succeed({
                                policy: opts.authPolicy!,
                                bootstrapMethods: ["one-time-token"],
                                sessionMethods: ["browser-session-cookie"],
                                sessionCookieName: "t3-test",
                              }),
                          }),
                        ]),
                  ),
                ),
              ),
            );

          const stopService = yield* Effect.provide(
            ThreadTaskStopService,
            Layer.fresh(layerThreadTaskStopService).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                  Layer.succeed(ThreadTaskStopStore, stopStore),
                  Layer.succeed(ThreadTasksService, tasksRead),
                  Layer.succeed(ThreadTaskProviderStopIssuer, providerIssuer),
                  Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                  Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                  ManagedPolicy.layerTest().pipe(Layer.orDie),
                ),
              ),
            ),
          );

          const now0 = yield* DateTime.now;
          const enrollmentId = TeamHostEnrollmentId.make("enr:policy-reauth");
          const teamId = TeamHostTeamId.make("team:policy-reauth");
          const approvalId = TeamHostApprovalId.make("apr:policy-reauth");
          const enrollment: TeamHostEnrollment = {
            teamId: "team:primary-policy" as never,
            environmentId: envId,
            enrollmentId,
            relayIssuer: "https://relay.example.com" as never,
            relaySigningPublicKey:
              "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=\n-----END PUBLIC KEY-----" as never,
            origins: ["https://app.example.com" as never],
            profile: "trusted-operator",
            permissions: [...TEAM_HOST_PERMISSIONS["trusted-operator"]],
          };
          assert.strictEqual(
            yield* enrollments.enroll({
              enrollment,
              challengeDigest: "d".repeat(64),
              expiresAtSeconds: Math.floor(now0.epochMilliseconds / 1000) + 3600,
            }),
            "accepted",
          );
          assert.strictEqual(
            (yield* enrollments.approveLink({
              link: {
                enrollmentId,
                teamId,
                teamName: "Policy Ops" as never,
                approvalId,
                profile: "trusted-operator",
                permissions: [...TEAM_HOST_PERMISSIONS["trusted-operator"]],
                approvedAt: now0,
              },
              challengeJti: "jti-policy-1",
              challengeDigest: "e".repeat(64),
              expiresAtSeconds: Math.floor(now0.epochMilliseconds / 1000) + 3600,
              now: now0,
            })).status,
            "accepted",
          );

          const makeTeamSession = (id: string) =>
            Effect.gen(function* () {
              const issuedAt = yield* DateTime.now;
              const sessionId = AuthSessionId.make(id);
              const subject = `team-host:${enrollmentId}:${teamId}:${id}`;
              yield* authSessions.create({
                sessionId,
                subject,
                scopes: [...TEAM_HOST_PERMISSIONS["trusted-operator"]],
                method: "dpop-access-token",
                client: {
                  label: "Team Host",
                  ipAddress: null,
                  userAgent: null,
                  deviceType: "unknown",
                  os: null,
                  browser: null,
                },
                issuedAt,
                expiresAt: DateTime.add(issuedAt, { seconds: 600 }),
                teamEnrollmentId: enrollmentId,
                teamId,
                teamApprovalId: approvalId,
              });
              return {
                audience: "trusted-operator" as const,
                sessionId,
                principal: subject,
                scopes: [...TEAM_HOST_PERMISSIONS["trusted-operator"]],
              } satisfies ThreadTasksAuthority;
            });

          const makeOrdinarySession = (id: string, subject: string) =>
            Effect.gen(function* () {
              const issuedAt = yield* DateTime.now;
              const sessionId = AuthSessionId.make(id);
              yield* authSessions.create({
                sessionId,
                subject,
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                method: "browser-session-cookie",
                client: {
                  label: subject,
                  ipAddress: null,
                  userAgent: null,
                  deviceType: "unknown",
                  os: null,
                  browser: null,
                },
                issuedAt,
                expiresAt: DateTime.add(issuedAt, { seconds: 600 }),
              });
              return {
                audience: "ordinary" as const,
                sessionId,
                principal: subject,
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              } satisfies ThreadTasksAuthority;
            });

          // Create parent thread and delegated child with pending initial start.
          const parentId = ThreadId.make("thread:policy-reauth-parent");
          yield* createThread(parentId);
          yield* sendMessage(parentId, "parent-run", "start_immediately");
          const parentRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("del:policy-reauth-1"),
            parentThreadId: parentId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Child policy check",
            title: "Child policy check",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
          });
          const task = (yield* orchestrator.getThreadProjection(parentId)).subagents[0]!;
          const childId = task.childThreadId!;
          const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
          const startRows = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${childId} AND effect_type = 'provider-turn.start' AND status = 'pending'
          `;
          const childStartEffectId = startRows[0]!.effect_id;
          const delStartFence = {
            kind: "localDelegate" as const,
            taskId: task.id,
            child: { environmentId: envId, threadId: childId },
            runId: childRun.id,
            messageId: childRun.userMessageId,
            execution: {
              kind: "initialStart" as const,
              runId: childRun.id,
              attemptId: childRun.activeAttemptId!,
              effectId: childStartEffectId,
            },
          };
          const delStartKey = "1".repeat(64) as ThreadTaskKey;
          const delStartSel = {
            kind: "row" as const,
            action: "cancelDelegateStart" as const,
            locator: { kind: "subagent" as const, taskId: task.id },
            expectedGeneration: computeThreadTaskGeneration({
              destinationEnvironmentId: envId,
              threadId: parentId,
              action: "cancelDelegateStart",
              fence: delStartFence,
            }),
          };
          yield* Ref.set(extraRef, {
            rows: [
              { key: delStartKey, kind: "delegate", status: "starting", control: delStartSel },
            ],
            candidates: [
              {
                rowKey: delStartKey,
                owner: { environmentId: envId, threadId: parentId },
                kind: "row",
                selection: delStartSel,
                fence: delStartFence,
              },
            ],
          });

          // 1. Rebuilt worker after restart with Connect disabled refuses a live Team Host session.
          const liveTeamAuth = yield* makeTeamSession("sess:team-connect-policy");
          const opConnectDisabled = uuid(1450);
          yield* stopService.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: liveTeamAuth,
            request: { threadId: parentId, requestId: opConnectDisabled, selection: delStartSel },
          });
          assert.isTrue(
            Option.isSome(yield* stopStore.claimNextTarget({ workerId: "pre-restart-worker" })),
          );
          const rec1 = yield* stopStore.reconcileAfterProcessLoss();
          assert.strictEqual(rec1.requeued, 1);

          const workerNoConnect = yield* buildWorker({
            managedPolicyDoc: {
              schemaVersion: 1,
              organization: "Acme",
              limits: { connect: false },
            },
          });
          assert.isTrue(yield* workerNoConnect.runOnce);
          const storedNoConnect = Option.getOrThrow(
            yield* stopStore.getOperation(opConnectDisabled),
          );
          assert.deepStrictEqual(storedNoConnect.targets[0]?.outcome, {
            state: "refused",
            reason: "policy_denied",
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(childId)).runs[0]?.status,
            "starting",
          );

          // 2. Rebuilt worker under remote-clients-disabled policy refuses Team Host, cloud-connect,
          //    and one-time-token remote sessions.
          const remoteLinkAuth = yield* makeOrdinarySession("sess:remote-link", "one-time-token");
          const connectOrdAuth = yield* makeOrdinarySession(
            "sess:connect-ord",
            CLOUD_CONNECT_SUBJECT,
          );
          const opRemoteLink = uuid(1451);
          const opConnectOrd = uuid(1452);
          yield* stopService.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: remoteLinkAuth,
            request: { threadId: parentId, requestId: opRemoteLink, selection: delStartSel },
          });
          yield* stopService.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: connectOrdAuth,
            request: { threadId: parentId, requestId: opConnectOrd, selection: delStartSel },
          });
          const workerLocalOnly = yield* buildWorker({
            managedPolicyDoc: {
              schemaVersion: 1,
              organization: "Acme",
              limits: { clients: ["desktop", "local-browser"] },
            },
          });
          while (yield* workerLocalOnly.runOnce) {
            // drain
          }
          assert.deepStrictEqual(
            Option.getOrThrow(yield* stopStore.getOperation(opRemoteLink)).targets[0]?.outcome,
            { state: "refused", reason: "policy_denied" },
          );
          assert.deepStrictEqual(
            Option.getOrThrow(yield* stopStore.getOperation(opConnectOrd)).targets[0]?.outcome,
            { state: "refused", reason: "policy_denied" },
          );
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(childId)).runs[0]?.status,
            "starting",
          );

          // 3. Rebuilt worker under unsafe-no-auth refuses Team Host session.
          const opUnsafeNoAuth = uuid(1453);
          yield* stopService.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: liveTeamAuth,
            request: { threadId: parentId, requestId: opUnsafeNoAuth, selection: delStartSel },
          });
          const workerUnsafeNoAuth = yield* buildWorker({ authPolicy: "unsafe-no-auth" });
          assert.isTrue(yield* workerUnsafeNoAuth.runOnce);
          assert.deepStrictEqual(
            Option.getOrThrow(yield* stopStore.getOperation(opUnsafeNoAuth)).targets[0]?.outcome,
            { state: "refused", reason: "policy_denied" },
          );
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(childId)).runs[0]?.status,
            "starting",
          );

          // 4. Revocation winning AFTER early preflight authorize() and BEFORE the final local
          //    writer transaction commits -> rolls back mutation and persists refused/policy_denied.
          const localRaceAuth = yield* makeOrdinarySession(
            "sess:local-writer-race",
            "cli-issued-session",
          );
          const opLocalRace = uuid(1454);
          yield* stopService.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: localRaceAuth,
            request: { threadId: parentId, requestId: opLocalRace, selection: delStartSel },
          });
          let localChecks = 0;
          const localPreWriterPassed = yield* Deferred.make<void>();
          const releaseLocalWriter = yield* Deferred.make<void>();
          const localRaceWorker = yield* buildWorker({
            authSessionsOverride: {
              ...authSessions,
              getById: (req) =>
                authSessions.getById(req).pipe(
                  Effect.tap(() => {
                    if (req.sessionId !== localRaceAuth.sessionId) return Effect.void;
                    localChecks += 1;
                    // Call 1: routeIssue early authorize; Call 2: executeLocalDelegateStop pre-read authorize.
                    // Gate right after Call 2 returns so revocation commits BEFORE EventSink's writer transaction!
                    if (localChecks === 2) {
                      return Deferred.succeed(localPreWriterPassed, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseLocalWriter)),
                      );
                    }
                    return Effect.void;
                  }),
                ),
            },
          });
          const localRaceFiber = yield* localRaceWorker.runOnce.pipe(Effect.forkChild);
          yield* Deferred.await(localPreWriterPassed);
          yield* authSessions.revoke({
            sessionId: localRaceAuth.sessionId,
            revokedAt: yield* DateTime.now,
          });
          yield* Deferred.succeed(releaseLocalWriter, undefined);
          assert.isTrue(yield* Fiber.join(localRaceFiber));
          assert.deepStrictEqual(
            Option.getOrThrow(yield* stopStore.getOperation(opLocalRace)).targets[0]?.outcome,
            { state: "refused", reason: "policy_denied" },
          );
          // Child start and parent cancelledRunId must remain completely untouched.
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(childId)).runs[0]?.status,
            "starting",
          );
          assert.isUndefined(
            (yield* orchestrator.getThreadProjection(parentId)).subagents[0]?.cancelledRunId,
          );

          // 5. Revocation winning AFTER early authorize() and BEFORE durable external markIssued
          //    transaction -> never marks issued, never invokes providerIssuer, persists refused/policy_denied.
          const bgKey = "2".repeat(64) as ThreadTaskKey;
          const bgFence = fixtureForceFence(parentId, "ext-race");
          const bgSel = {
            kind: "row" as const,
            action: "forceStop" as const,
            locator: { kind: "run" as const, runId: bgFence.runId },
            expectedGeneration: computeThreadTaskGeneration({
              destinationEnvironmentId: envId,
              threadId: parentId,
              action: "forceStop",
              fence: bgFence,
            }),
          };
          yield* Ref.set(extraRef, {
            rows: [
              {
                key: bgKey,
                kind: "run",
                status: "running",
                control: bgSel,
              },
            ],
            candidates: [
              {
                rowKey: bgKey,
                owner: { environmentId: envId, threadId: parentId },
                kind: "row",
                selection: bgSel,
                fence: bgFence,
              },
            ],
          });
          const extRaceAuth = yield* makeOrdinarySession(
            "sess:ext-issue-race",
            "cli-issued-session",
          );
          const opExtRace = uuid(1455);
          yield* stopService.apply({
            owner: { environmentId: envId, threadId: parentId },
            authority: extRaceAuth,
            request: { threadId: parentId, requestId: opExtRace, selection: bgSel },
          });
          let extChecks = 0;
          const extPreIssuePassed = yield* Deferred.make<void>();
          const releaseExtIssue = yield* Deferred.make<void>();
          const extRaceWorker = yield* buildWorker({
            authSessionsOverride: {
              ...authSessions,
              getById: (req) =>
                authSessions.getById(req).pipe(
                  Effect.tap(() => {
                    if (req.sessionId !== extRaceAuth.sessionId) return Effect.void;
                    extChecks += 1;
                    // Call 1: routeIssue early authorize before markIssued transaction.
                    if (extChecks === 1) {
                      return Deferred.succeed(extPreIssuePassed, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseExtIssue)),
                      );
                    }
                    return Effect.void;
                  }),
                ),
            },
          });
          const extRaceFiber = yield* extRaceWorker.runOnce.pipe(Effect.forkChild);
          yield* Deferred.await(extPreIssuePassed);
          yield* authSessions.revoke({
            sessionId: extRaceAuth.sessionId,
            revokedAt: yield* DateTime.now,
          });
          yield* Deferred.succeed(releaseExtIssue, undefined);
          assert.isTrue(yield* Fiber.join(extRaceFiber));
          assert.strictEqual(yield* Ref.get(providerIssueCalls), 0);
          const storedExtRace = Option.getOrThrow(yield* stopStore.getOperation(opExtRace));
          assert.deepStrictEqual(storedExtRace.targets[0]?.outcome, {
            state: "refused",
            reason: "policy_denied",
          });
          assert.isNull(storedExtRace.targets[0]?.issuedAt);
        }).pipe(Effect.provide(layerWithAuth));
      }),
  );

  it.effect(
    "keeps an already-issued remote target open to evidence on recovery denial across early and writer checks for tighter policy, revocation, and expiry",
    () =>
      Effect.gen(function* () {
        let remoteCalls = 0;
        const evidenceByOp = new Map<
          ThreadTaskRequestId,
          (evidence: ThreadTaskStopTerminalEvidence) => Effect.Effect<void, ThreadTasksError>
        >();
        const remoteIssuer: ThreadTaskRemoteStopIssuer["Service"] = {
          issue: ({ target, recordEvidence }) =>
            Effect.sync(() => {
              assert.strictEqual(target.kind, "composer");
              remoteCalls += 1;
              evidenceByOp.set(target.operationId, recordEvidence);
              return { state: "accepted" as const };
            }),
        };
        const harness = makeIntegrationHarness({});
        const layerWithAuth = Layer.mergeAll(
          harness,
          AuthSessions.layer.pipe(Layer.provide(harness)),
          TeamHostEnrollments.layer.pipe(Layer.provide(harness)),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const stopStore = yield* ThreadTaskStopStore;
          const authSessions = yield* AuthSessions.AuthSessionRepository;
          const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;

          const buildWorker = (opts?: {
            readonly managedPolicyDoc?: Parameters<typeof ManagedPolicy.layerTest>[0];
            readonly managedPolicyLayer?: Layer.Layer<ManagedPolicy.ManagedPolicy>;
            readonly authSessionsOverride?: AuthSessions.AuthSessionRepository["Service"];
            readonly remoteIssuerOverride?: ThreadTaskRemoteStopIssuer["Service"];
          }) =>
            Effect.provide(
              ThreadTaskStopWorker,
              Layer.fresh(layerThreadTaskStopWorker).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                    Layer.succeed(ThreadTaskStopStore, stopStore),
                    Layer.succeed(
                      ThreadTaskRemoteStopIssuer,
                      opts?.remoteIssuerOverride ?? remoteIssuer,
                    ),
                    Layer.succeed(
                      AuthSessions.AuthSessionRepository,
                      opts?.authSessionsOverride ?? authSessions,
                    ),
                    Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                    opts?.managedPolicyLayer ??
                      ManagedPolicy.layerTest(opts?.managedPolicyDoc).pipe(Layer.orDie),
                  ),
                ),
              ),
            );

          const makeOrdinarySession = (id: string, subject: string) =>
            Effect.gen(function* () {
              const issuedAt = yield* DateTime.now;
              const sessionId = AuthSessionId.make(id);
              yield* authSessions.create({
                sessionId,
                subject,
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                method: "browser-session-cookie",
                client: {
                  label: subject,
                  ipAddress: null,
                  userAgent: null,
                  deviceType: "unknown",
                  os: null,
                  browser: null,
                },
                issuedAt,
                expiresAt: DateTime.add(issuedAt, { seconds: 600 }),
              });
              return {
                audience: "ordinary" as const,
                sessionId,
                principal: subject,
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              } satisfies ThreadTasksAuthority;
            });

          const parentId = ThreadId.make("thread:issued-recovery-parent");
          yield* createThread(parentId);
          const owner = { environmentId: envId, threadId: parentId };

          const enqueueComposer = (
            operationId: ThreadTaskRequestId,
            requestId: ThreadTaskRequestId,
            authority: ThreadTasksAuthority,
            ordinalSeed: number,
          ) =>
            stopStore.insertOperation({
              operationId,
              operationKind: "composer",
              selectionKind: "row",
              requestMethod: "composerStop",
              threadId: parentId,
              destinationEnvironmentId: envId,
              principal: authority.principal,
              audience: "ordinary",
              canonicalRequestDigest: digest,
              targets: [
                {
                  ordinal: 0,
                  rowKey: rowKeyA,
                  action: "interruptTurn",
                  targetKind: "composer",
                  outcome: { state: "accepted" },
                  payloadJson: JSON.stringify({
                    version: 1,
                    kind: "composer",
                    owner,
                    authority,
                    request: {
                      version: 1,
                      kind: "composer",
                      requestId,
                      destinationEnvironmentId: EnvironmentId.make("env:disposable-peer"),
                      parentEnvironmentId: envId,
                      parentThreadId: parentId,
                      taskId: NodeId.make(`node:remote-task-${ordinalSeed}`),
                      childThreadId: ThreadId.make(`thread:peer-child-${ordinalSeed}`),
                      modeLimit: { runtimeMode: "full-access", interactionMode: "default" },
                      selection: {
                        kind: "capturedRun",
                        runId: RunId.make(`run:peer-captured-${ordinalSeed}`),
                      },
                    },
                  }),
                },
              ],
            });

          const openOutstanding = {
            state: "outstanding",
            reason: "awaiting_peer",
            canSend: false,
            canSettle: true,
          } as const;

          const baseWorker = yield* buildWorker();

          // 1. Early rejection — tighter local-only managed policy (exact review probe).
          const authPolicyEarly = yield* makeOrdinarySession(
            "sess:issued-policy-early",
            "one-time-token",
          );
          const opPolicyEarly = uuid(2440);
          yield* enqueueComposer(opPolicyEarly, uuid(2441), authPolicyEarly, 1);
          assert.isTrue(yield* baseWorker.runOnce);
          assert.strictEqual(remoteCalls, 1);
          const origPolicyEarly = Option.getOrThrow(yield* stopStore.getOperation(opPolicyEarly))
            .targets[0]!;
          assert.strictEqual(origPolicyEarly.phase, "issued");
          assert.isNotNull(origPolicyEarly.issuedAt);
          assert.deepStrictEqual(origPolicyEarly.outcome, { state: "accepted" });
          assert.strictEqual((yield* stopStore.reconcileAfterProcessLoss()).requeued, 1);

          const tightWorker = yield* buildWorker({
            managedPolicyDoc: {
              schemaVersion: 1,
              organization: "Local-only",
              limits: { clients: ["desktop", "local-browser"] },
            },
          });
          assert.isTrue(yield* tightWorker.runOnce);
          assert.strictEqual(remoteCalls, 1, "tighter policy blocks any further send");
          assert.isFalse(yield* tightWorker.hasWorkForDrain);
          const deniedPolicyEarly = Option.getOrThrow(yield* stopStore.getOperation(opPolicyEarly))
            .targets[0]!;
          assert.strictEqual(deniedPolicyEarly.phase, "issued");
          assert.strictEqual(deniedPolicyEarly.issuedAt, origPolicyEarly.issuedAt);
          assert.deepStrictEqual(deniedPolicyEarly.outcome, openOutstanding);
          yield* evidenceByOp.get(opPolicyEarly)!({
            state: "confirmed",
            disposition: "interrupted",
          });
          const settledPolicyEarly = Option.getOrThrow(yield* stopStore.getOperation(opPolicyEarly))
            .targets[0]!;
          assert.strictEqual(settledPolicyEarly.phase, "settled");
          assert.deepStrictEqual(settledPolicyEarly.outcome, {
            state: "confirmed",
            disposition: "interrupted",
          });

          // 2. Early rejection — session revocation.
          const authRevokeEarly = yield* makeOrdinarySession(
            "sess:issued-revoke-early",
            "one-time-token",
          );
          const opRevokeEarly = uuid(2442);
          yield* enqueueComposer(opRevokeEarly, uuid(2443), authRevokeEarly, 2);
          assert.isTrue(yield* baseWorker.runOnce);
          assert.strictEqual(remoteCalls, 2);
          const origRevokeEarly = Option.getOrThrow(yield* stopStore.getOperation(opRevokeEarly))
            .targets[0]!;
          assert.strictEqual((yield* stopStore.reconcileAfterProcessLoss()).requeued, 1);
          yield* authSessions.revoke({
            sessionId: authRevokeEarly.sessionId,
            revokedAt: yield* DateTime.now,
          });
          assert.isTrue(yield* baseWorker.runOnce);
          assert.strictEqual(remoteCalls, 2, "revocation blocks any further send");
          const deniedRevokeEarly = Option.getOrThrow(yield* stopStore.getOperation(opRevokeEarly))
            .targets[0]!;
          assert.strictEqual(deniedRevokeEarly.phase, "issued");
          assert.strictEqual(deniedRevokeEarly.issuedAt, origRevokeEarly.issuedAt);
          assert.deepStrictEqual(deniedRevokeEarly.outcome, openOutstanding);
          yield* evidenceByOp.get(opRevokeEarly)!({
            state: "ended",
            terminalStatus: "completed",
          });
          assert.deepStrictEqual(
            Option.getOrThrow(yield* stopStore.getOperation(opRevokeEarly)).targets[0]?.outcome,
            { state: "ended", terminalStatus: "completed" },
          );

          // 3. Early rejection — session expiry.
          const authExpireEarly = yield* makeOrdinarySession(
            "sess:issued-expire-early",
            "one-time-token",
          );
          const opExpireEarly = uuid(2444);
          yield* enqueueComposer(opExpireEarly, uuid(2445), authExpireEarly, 3);
          assert.isTrue(yield* baseWorker.runOnce);
          assert.strictEqual(remoteCalls, 3);
          const origExpireEarly = Option.getOrThrow(yield* stopStore.getOperation(opExpireEarly))
            .targets[0]!;
          assert.strictEqual((yield* stopStore.reconcileAfterProcessLoss()).requeued, 1);
          yield* TestClock.adjust("601 seconds");
          assert.isTrue(yield* baseWorker.runOnce);
          assert.strictEqual(remoteCalls, 3, "expiry blocks any further send");
          const deniedExpireEarly = Option.getOrThrow(yield* stopStore.getOperation(opExpireEarly))
            .targets[0]!;
          assert.strictEqual(deniedExpireEarly.phase, "issued");
          assert.strictEqual(deniedExpireEarly.issuedAt, origExpireEarly.issuedAt);
          assert.deepStrictEqual(deniedExpireEarly.outcome, openOutstanding);
          yield* evidenceByOp.get(opExpireEarly)!({
            state: "confirmed",
            disposition: "interrupted",
          });
          assert.deepStrictEqual(
            Option.getOrThrow(yield* stopStore.getOperation(opExpireEarly)).targets[0]?.outcome,
            { state: "confirmed", disposition: "interrupted" },
          );

          // 4a. Writer check (markIssued) — revocation winning between early check and markIssued.
          const authRevokeWriter = yield* makeOrdinarySession(
            "sess:issued-revoke-writer",
            "one-time-token",
          );
          const opRevokeWriter = uuid(2446);
          yield* enqueueComposer(opRevokeWriter, uuid(2447), authRevokeWriter, 4);
          assert.isTrue(yield* baseWorker.runOnce);
          assert.strictEqual(remoteCalls, 4);
          const origRevokeWriter = Option.getOrThrow(yield* stopStore.getOperation(opRevokeWriter))
            .targets[0]!;
          assert.strictEqual((yield* stopStore.reconcileAfterProcessLoss()).requeued, 1);

          let revokeWriterChecks = 0;
          const revokeWriterGate = yield* Deferred.make<void>();
          const revokeWriterRelease = yield* Deferred.make<void>();
          const revokeWriterWorker = yield* buildWorker({
            authSessionsOverride: {
              ...authSessions,
              getById: (req) =>
                authSessions.getById(req).pipe(
                  Effect.tap(() => {
                    if (req.sessionId !== authRevokeWriter.sessionId) return Effect.void;
                    revokeWriterChecks += 1;
                    if (revokeWriterChecks === 1) {
                      return Deferred.succeed(revokeWriterGate, undefined).pipe(
                        Effect.andThen(Deferred.await(revokeWriterRelease)),
                      );
                    }
                    return Effect.void;
                  }),
                ),
            },
          });
          const revokeWriterFiber = yield* revokeWriterWorker.runOnce.pipe(Effect.forkChild);
          yield* Deferred.await(revokeWriterGate);
          yield* authSessions.revoke({
            sessionId: authRevokeWriter.sessionId,
            revokedAt: yield* DateTime.now,
          });
          yield* Deferred.succeed(revokeWriterRelease, undefined);
          assert.isTrue(yield* Fiber.join(revokeWriterFiber));
          assert.strictEqual(remoteCalls, 4, "markIssued revocation blocks any further send");
          const deniedRevokeWriter = Option.getOrThrow(
            yield* stopStore.getOperation(opRevokeWriter),
          ).targets[0]!;
          assert.strictEqual(deniedRevokeWriter.phase, "issued");
          assert.strictEqual(deniedRevokeWriter.issuedAt, origRevokeWriter.issuedAt);
          assert.deepStrictEqual(deniedRevokeWriter.outcome, openOutstanding);
          yield* evidenceByOp.get(opRevokeWriter)!({
            state: "confirmed",
            disposition: "interrupted",
          });
          assert.deepStrictEqual(
            Option.getOrThrow(yield* stopStore.getOperation(opRevokeWriter)).targets[0]?.outcome,
            { state: "confirmed", disposition: "interrupted" },
          );

          // 4b. Writer check (markIssued) — expiry winning between early check and markIssued.
          const authExpireWriter = yield* makeOrdinarySession(
            "sess:issued-expire-writer",
            "one-time-token",
          );
          const opExpireWriter = uuid(2448);
          yield* enqueueComposer(opExpireWriter, uuid(2449), authExpireWriter, 5);
          assert.isTrue(yield* baseWorker.runOnce);
          assert.strictEqual(remoteCalls, 5);
          const origExpireWriter = Option.getOrThrow(yield* stopStore.getOperation(opExpireWriter))
            .targets[0]!;
          assert.strictEqual((yield* stopStore.reconcileAfterProcessLoss()).requeued, 1);

          let expireWriterChecks = 0;
          const expireWriterGate = yield* Deferred.make<void>();
          const expireWriterRelease = yield* Deferred.make<void>();
          const expireWriterWorker = yield* buildWorker({
            authSessionsOverride: {
              ...authSessions,
              getById: (req) =>
                authSessions.getById(req).pipe(
                  Effect.tap(() => {
                    if (req.sessionId !== authExpireWriter.sessionId) return Effect.void;
                    expireWriterChecks += 1;
                    if (expireWriterChecks === 1) {
                      return Deferred.succeed(expireWriterGate, undefined).pipe(
                        Effect.andThen(Deferred.await(expireWriterRelease)),
                      );
                    }
                    return Effect.void;
                  }),
                ),
            },
          });
          const expireWriterFiber = yield* expireWriterWorker.runOnce.pipe(Effect.forkChild);
          yield* Deferred.await(expireWriterGate);
          yield* TestClock.adjust("601 seconds");
          yield* Deferred.succeed(expireWriterRelease, undefined);
          assert.isTrue(yield* Fiber.join(expireWriterFiber));
          assert.strictEqual(remoteCalls, 5, "markIssued expiry blocks any further send");
          const deniedExpireWriter = Option.getOrThrow(
            yield* stopStore.getOperation(opExpireWriter),
          ).targets[0]!;
          assert.strictEqual(deniedExpireWriter.phase, "issued");
          assert.strictEqual(deniedExpireWriter.issuedAt, origExpireWriter.issuedAt);
          assert.deepStrictEqual(deniedExpireWriter.outcome, openOutstanding);
          yield* evidenceByOp.get(opExpireWriter)!({
            state: "confirmed",
            disposition: "interrupted",
          });
          assert.deepStrictEqual(
            Option.getOrThrow(yield* stopStore.getOperation(opExpireWriter)).targets[0]?.outcome,
            { state: "confirmed", disposition: "interrupted" },
          );

          // 4c. Writer check (markIssued) — tighter policy winning between early check and markIssued.
          const authPolicyWriter = yield* makeOrdinarySession(
            "sess:issued-policy-writer",
            "one-time-token",
          );
          const opPolicyWriter = uuid(2450);
          yield* enqueueComposer(opPolicyWriter, uuid(2451), authPolicyWriter, 6);
          assert.isTrue(yield* baseWorker.runOnce);
          assert.strictEqual(remoteCalls, 6);
          const origPolicyWriter = Option.getOrThrow(yield* stopStore.getOperation(opPolicyWriter))
            .targets[0]!;
          assert.strictEqual((yield* stopStore.reconcileAfterProcessLoss()).requeued, 1);

          const openPolicy = yield* ManagedPolicy.fromDocument("test", undefined).pipe(
            Effect.orDie,
          );
          const tightPolicy = yield* ManagedPolicy.fromDocument("test", {
            schemaVersion: 1,
            organization: "Local-only",
            limits: { clients: ["desktop", "local-browser"] },
          }).pipe(Effect.orDie);
          let activePolicyDoc = openPolicy.document;
          const switchablePolicyLayer = Layer.succeed(ManagedPolicy.ManagedPolicy, {
            ...openPolicy,
            get document() {
              return activePolicyDoc;
            },
          });
          let policyWriterChecks = 0;
          const policyWriterGate = yield* Deferred.make<void>();
          const policyWriterRelease = yield* Deferred.make<void>();
          const policyWriterWorker = yield* buildWorker({
            managedPolicyLayer: switchablePolicyLayer,
            authSessionsOverride: {
              ...authSessions,
              getById: (req) =>
                authSessions.getById(req).pipe(
                  Effect.tap(() => {
                    if (req.sessionId !== authPolicyWriter.sessionId) return Effect.void;
                    policyWriterChecks += 1;
                    if (policyWriterChecks === 1) {
                      return Deferred.succeed(policyWriterGate, undefined).pipe(
                        Effect.andThen(Deferred.await(policyWriterRelease)),
                      );
                    }
                    return Effect.void;
                  }),
                ),
            },
          });
          const policyWriterFiber = yield* policyWriterWorker.runOnce.pipe(Effect.forkChild);
          yield* Deferred.await(policyWriterGate);
          activePolicyDoc = tightPolicy.document;
          yield* Deferred.succeed(policyWriterRelease, undefined);
          assert.isTrue(yield* Fiber.join(policyWriterFiber));
          assert.strictEqual(remoteCalls, 6, "markIssued tighter policy blocks any further send");
          const deniedPolicyWriter = Option.getOrThrow(
            yield* stopStore.getOperation(opPolicyWriter),
          ).targets[0]!;
          assert.strictEqual(deniedPolicyWriter.phase, "issued");
          assert.strictEqual(deniedPolicyWriter.issuedAt, origPolicyWriter.issuedAt);
          assert.deepStrictEqual(deniedPolicyWriter.outcome, openOutstanding);
          yield* evidenceByOp.get(opPolicyWriter)!({
            state: "confirmed",
            disposition: "interrupted",
          });
          assert.deepStrictEqual(
            Option.getOrThrow(yield* stopStore.getOperation(opPolicyWriter)).targets[0]?.outcome,
            { state: "confirmed", disposition: "interrupted" },
          );

          // 4d. Control: never-issued composer target denied at markIssued still persists refused/policy_denied.
          const authNeverIssued = yield* makeOrdinarySession(
            "sess:never-issued-writer",
            "one-time-token",
          );
          const opNeverIssued = uuid(2452);
          yield* enqueueComposer(opNeverIssued, uuid(2453), authNeverIssued, 7);
          let neverIssuedChecks = 0;
          const neverIssuedGate = yield* Deferred.make<void>();
          const neverIssuedRelease = yield* Deferred.make<void>();
          const neverIssuedWorker = yield* buildWorker({
            authSessionsOverride: {
              ...authSessions,
              getById: (req) =>
                authSessions.getById(req).pipe(
                  Effect.tap(() => {
                    if (req.sessionId !== authNeverIssued.sessionId) return Effect.void;
                    neverIssuedChecks += 1;
                    if (neverIssuedChecks === 1) {
                      return Deferred.succeed(neverIssuedGate, undefined).pipe(
                        Effect.andThen(Deferred.await(neverIssuedRelease)),
                      );
                    }
                    return Effect.void;
                  }),
                ),
            },
          });
          const neverIssuedFiber = yield* neverIssuedWorker.runOnce.pipe(Effect.forkChild);
          yield* Deferred.await(neverIssuedGate);
          yield* authSessions.revoke({
            sessionId: authNeverIssued.sessionId,
            revokedAt: yield* DateTime.now,
          });
          yield* Deferred.succeed(neverIssuedRelease, undefined);
          assert.isTrue(yield* Fiber.join(neverIssuedFiber));
          assert.strictEqual(remoteCalls, 6);
          const refusedNeverIssued = Option.getOrThrow(yield* stopStore.getOperation(opNeverIssued))
            .targets[0]!;
          assert.strictEqual(refusedNeverIssued.phase, "settled");
          assert.isNull(refusedNeverIssued.issuedAt);
          assert.deepStrictEqual(refusedNeverIssued.outcome, {
            state: "refused",
            reason: "policy_denied",
          });

          // 5. Status-only receiver receipt read: settles when the peer link still authorizes
          //    reading, and leaves the issued target open when the read cannot settle yet,
          //    covering both early rejection and writer-check denial with zero additional sends.
          const authReadEarly = yield* makeOrdinarySession(
            "sess:issued-read-early",
            "one-time-token",
          );
          const opReadEarly = uuid(2454);
          yield* enqueueComposer(opReadEarly, uuid(2455), authReadEarly, 8);
          assert.isTrue(yield* baseWorker.runOnce);
          assert.strictEqual(remoteCalls, 7);
          const origReadEarly = Option.getOrThrow(yield* stopStore.getOperation(opReadEarly))
            .targets[0]!;
          assert.strictEqual((yield* stopStore.reconcileAfterProcessLoss()).requeued, 1);

          let readReceiptCalls = 0;
          let readReceiptResult: {
            readonly state: "confirmed";
            readonly disposition: "interrupted";
          } | null = null;
          const statusReadIssuer: ThreadTaskRemoteStopIssuer["Service"] = {
            issue: remoteIssuer.issue,
            readReceipt: () =>
              Effect.sync(() => {
                readReceiptCalls += 1;
                return readReceiptResult;
              }),
          };
          const tightReadWorker = yield* buildWorker({
            managedPolicyDoc: {
              schemaVersion: 1,
              organization: "Local-only",
              limits: { clients: ["desktop", "local-browser"] },
            },
            remoteIssuerOverride: statusReadIssuer,
          });
          // First recovery: readReceipt returns null (link cannot read) -> stays open.
          assert.isTrue(yield* tightReadWorker.runOnce);
          assert.strictEqual(remoteCalls, 7, "status-only read never re-sends");
          assert.strictEqual(readReceiptCalls, 1);
          const openAfterNullRead = Option.getOrThrow(yield* stopStore.getOperation(opReadEarly))
            .targets[0]!;
          assert.strictEqual(openAfterNullRead.phase, "issued");
          assert.strictEqual(openAfterNullRead.issuedAt, origReadEarly.issuedAt);
          assert.deepStrictEqual(openAfterNullRead.outcome, openOutstanding);

          // Second recovery: link authorizes read and returns terminal confirmation -> settles!
          assert.strictEqual((yield* stopStore.reconcileAfterProcessLoss()).requeued, 1);
          readReceiptResult = { state: "confirmed", disposition: "interrupted" };
          assert.isTrue(yield* tightReadWorker.runOnce);
          assert.strictEqual(remoteCalls, 7, "status-only read still never re-sends");
          assert.strictEqual(readReceiptCalls, 2);
          const settledByRead = Option.getOrThrow(yield* stopStore.getOperation(opReadEarly))
            .targets[0]!;
          assert.strictEqual(settledByRead.phase, "settled");
          assert.deepStrictEqual(settledByRead.outcome, {
            state: "confirmed",
            disposition: "interrupted",
          });

          // Writer-check denial also allows status-only readReceipt to settle without re-sending.
          const authReadWriter = yield* makeOrdinarySession(
            "sess:issued-read-writer",
            "one-time-token",
          );
          const opReadWriter = uuid(2456);
          yield* enqueueComposer(opReadWriter, uuid(2457), authReadWriter, 9);
          assert.isTrue(yield* baseWorker.runOnce);
          assert.strictEqual(remoteCalls, 8);
          assert.strictEqual((yield* stopStore.reconcileAfterProcessLoss()).requeued, 1);

          let readWriterChecks = 0;
          const readWriterGate = yield* Deferred.make<void>();
          const readWriterRelease = yield* Deferred.make<void>();
          const readWriterWorker = yield* buildWorker({
            remoteIssuerOverride: statusReadIssuer,
            authSessionsOverride: {
              ...authSessions,
              getById: (req) =>
                authSessions.getById(req).pipe(
                  Effect.tap(() => {
                    if (req.sessionId !== authReadWriter.sessionId) return Effect.void;
                    readWriterChecks += 1;
                    if (readWriterChecks === 1) {
                      return Deferred.succeed(readWriterGate, undefined).pipe(
                        Effect.andThen(Deferred.await(readWriterRelease)),
                      );
                    }
                    return Effect.void;
                  }),
                ),
            },
          });
          const readWriterFiber = yield* readWriterWorker.runOnce.pipe(Effect.forkChild);
          yield* Deferred.await(readWriterGate);
          yield* authSessions.revoke({
            sessionId: authReadWriter.sessionId,
            revokedAt: yield* DateTime.now,
          });
          yield* Deferred.succeed(readWriterRelease, undefined);
          assert.isTrue(yield* Fiber.join(readWriterFiber));
          assert.strictEqual(remoteCalls, 8, "markIssued denial with readReceipt never re-sends");
          assert.strictEqual(readReceiptCalls, 3);
          const settledByWriterRead = Option.getOrThrow(yield* stopStore.getOperation(opReadWriter))
            .targets[0]!;
          assert.strictEqual(settledByWriterRead.phase, "settled");
          assert.deepStrictEqual(settledByWriterRead.outcome, {
            state: "confirmed",
            disposition: "interrupted",
          });
        }).pipe(Effect.provide(layerWithAuth));
      }),
  );

  it.effect(
    "preserves receipts across soft delete while denying access, refusing unissued targets, and allowing previously issued evidence to settle without reviving the thread",
    () =>
      Effect.gen(function* () {
        const evidenceCallbacks = new Map<
          ThreadTaskRequestId,
          (evidence: ThreadTaskStopTerminalEvidence) => Effect.Effect<void, ThreadTasksError>
        >();
        const issuedEntered = yield* Deferred.make<void>();
        const tid = ThreadId.make("thread:soft-delete");
        const keyPending = "1".repeat(64) as ThreadTaskKey;
        const keyIssued = "2".repeat(64) as ThreadTaskKey;
        const makeBgCandidate = (k: ThreadTaskKey, inc: string) => {
          const fence = fixtureForceFence(tid, inc);
          const expectedGeneration = computeThreadTaskGeneration({
            destinationEnvironmentId: envId,
            threadId: tid,
            action: "forceStop",
            fence,
          });
          const selection = {
            kind: "row" as const,
            action: "forceStop" as const,
            locator: { kind: "run" as const, runId: fence.runId },
            expectedGeneration,
          };
          return {
            row: {
              key: k,
              kind: "run" as const,
              status: "running" as const,
              control: selection,
            },
            candidate: {
              rowKey: k,
              owner: { environmentId: envId, threadId: tid },
              kind: "row" as const,
              selection,
              fence,
            } satisfies ThreadTaskCandidate,
          };
        };
        const pendingItem = makeBgCandidate(keyPending, "pending-inc");
        const issuedItem = makeBgCandidate(keyIssued, "issued-inc");

        const harness = makeIntegrationHarness({
          extraCandidates: () =>
            Effect.succeed({
              rows: [pendingItem.row, issuedItem.row],
              candidates: [pendingItem.candidate, issuedItem.candidate],
            }),
          providerIssuer: {
            issue: ({ target, recordEvidence }) =>
              Effect.gen(function* () {
                evidenceCallbacks.set(target.operationId, recordEvidence);
                yield* Deferred.succeed(issuedEntered, undefined);
                return {
                  state: "outstanding" as const,
                  reason: "awaiting_provider" as const,
                  canSend: false,
                  canSettle: true,
                };
              }),
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const taskStop = yield* ThreadTaskStopService;
          const stopStore = yield* ThreadTaskStopStore;
          const stopWorker = yield* ThreadTaskStopWorker;
          const owner = { environmentId: envId, threadId: tid };

          yield* createThread(tid);
          yield* sendMessage(tid, "active", "start_immediately");
          yield* sendMessage(tid, "queued-for-settled", "queue_after_active");
          const tasksRead = yield* ThreadTasksService;
          const work0 = yield* tasksRead.readLocal({ owner, authority: defaultAuthority });
          const queuedCand = work0.candidates.find(
            (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
              c.kind === "row" && c.selection.action === "removeQueued",
          );
          if (queuedCand === undefined) return assert.fail("expected queued candidate");

          // Op 1: settled sync op.
          const opSettled = uuid(1401);
          yield* taskStop.apply({
            owner,
            authority: defaultAuthority,
            request: { threadId: tid, requestId: opSettled, selection: queuedCand.selection },
          });

          // Op 2: issued async op (run one worker step to issue it before delete).
          const opIssued = uuid(1402);
          yield* taskStop.apply({
            owner,
            authority: defaultAuthority,
            request: {
              threadId: tid,
              requestId: opIssued,
              selection: issuedItem.candidate.selection,
            },
          });
          assert.isTrue(yield* stopWorker.runOnce);
          yield* Deferred.await(issuedEntered);

          // Op 3: unissued pending async op (leave unclaimed before delete).
          const opUnissued = uuid(1403);
          yield* taskStop.apply({
            owner,
            authority: defaultAuthority,
            request: {
              threadId: tid,
              requestId: opUnissued,
              selection: pendingItem.candidate.selection,
            },
          });

          // Soft-delete the thread.
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("delete:soft-delete"),
            threadId: tid,
          });

          // Receipts survive in SQLite.
          assert.isTrue(Option.isSome(yield* stopStore.getOperation(opSettled)));
          assert.isTrue(Option.isSome(yield* stopStore.getOperation(opIssued)));
          assert.isTrue(Option.isSome(yield* stopStore.getOperation(opUnissued)));

          // Later apply (new AND replay of opSettled), read, and recent ALL reject with thread_not_found!
          const replayDeleted = yield* taskStop
            .apply({
              owner,
              authority: defaultAuthority,
              request: { threadId: tid, requestId: opSettled, selection: queuedCand.selection },
            })
            .pipe(Effect.flip);
          assert.strictEqual(replayDeleted.reason, "thread_not_found");

          const freshDeleted = yield* taskStop
            .apply({
              owner,
              authority: defaultAuthority,
              request: { threadId: tid, requestId: uuid(1404), selection: queuedCand.selection },
            })
            .pipe(Effect.flip);
          assert.strictEqual(freshDeleted.reason, "thread_not_found");

          const readDeleted = yield* taskStop
            .read({
              owner,
              authority: defaultAuthority,
              request: { threadId: tid, page: { kind: "history" } },
            })
            .pipe(Effect.flip);
          assert.strictEqual(readDeleted.reason, "thread_not_found");

          const recentDeleted = yield* taskStop
            .recent({ owner, authority: defaultAuthority })
            .pipe(Effect.flip);
          assert.strictEqual(recentDeleted.reason, "thread_not_found");

          // Worker claims unissued op3, refuses thread_deleted, and never retries it.
          assert.isTrue(yield* stopWorker.runOnce);
          assert.isFalse(yield* stopWorker.runOnce);
          const unissuedStored = yield* stopStore.getOperation(opUnissued);
          if (Option.isNone(unissuedStored)) return assert.fail("expected opUnissued");
          assert.deepStrictEqual(unissuedStored.value.targets[0]?.outcome, {
            state: "refused",
            reason: "thread_deleted",
          });

          // Previously issued op2 settles via captured evidence callback without reviving the thread!
          const callback = evidenceCallbacks.get(opIssued);
          if (callback === undefined) return assert.fail("expected captured evidence callback");
          yield* callback({ state: "confirmed", disposition: "cancelled" });
          const issuedStored = yield* stopStore.getOperation(opIssued);
          if (Option.isNone(issuedStored)) return assert.fail("expected opIssued");
          assert.isTrue(issuedStored.value.operation.settled);
          assert.deepStrictEqual(issuedStored.value.targets[0]?.outcome, {
            state: "confirmed",
            disposition: "cancelled",
          });
          assert.isFalse(yield* stopStore.isThreadLive(tid));
        }).pipe(Effect.provide(harness));
      }),
  );

  it.effect(
    "reconciles restart/process loss through ProviderRuntimeRecoveryService without reissuing local provider work and replays uncommitted local T3 child mutations",
    () =>
      Effect.gen(function* () {
        const harness = makeIntegrationHarness();
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const stopStore = yield* ThreadTaskStopStore;
          const stopWorker = yield* ThreadTaskStopWorker;
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;

          const parentId = ThreadId.make("thread:recovery-parent");
          yield* createThread(parentId);
          yield* sendMessage(parentId, "active", "start_immediately");
          const parentRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;
          const recoveryFollowup = yield* createQueuedFollowupDelegate(
            parentId,
            parentRun,
            "recovery",
          );
          const task = recoveryFollowup.task;
          const childId = recoveryFollowup.childId;
          const childRun = recoveryFollowup.queuedRun;
          const qg = Option.getOrElse(
            yield* stopStore.getRunQueueGeneration({ threadId: childId, runId: childRun.id }),
            () => "",
          );
          assert.isAbove(qg.length, 0);

          const localDelFence = {
            kind: "localDelegate" as const,
            taskId: task.id,
            child: { environmentId: envId, threadId: childId },
            runId: childRun.id,
            messageId: childRun.userMessageId,
            execution: {
              kind: "queue" as const,
              runId: childRun.id,
              messageId: childRun.userMessageId,
              attemptId: childRun.activeAttemptId,
              queueGeneration: qg,
              origin: "human" as const,
              held: false,
            },
          };
          const localDelTarget = {
            candidate: {
              rowKey: rowKeyA,
              owner: { environmentId: envId, threadId: parentId },
              kind: "row" as const,
              selection: {
                kind: "row" as const,
                action: "removeQueuedDelegate" as const,
                locator: { kind: "subagent" as const, taskId: task.id },
                expectedGeneration: genA,
              },
              fence: localDelFence,
            },
            disposition: "apply" as const,
          };

          const opRec = uuid(1501);
          yield* stopStore.insertOperation({
            operationId: opRec,
            threadId: parentId,
            operationKind: "tasks",
            selectionKind: "all",
            requestMethod: "applyThreadTaskAction",
            destinationEnvironmentId: envId,
            principal: "op-main",
            audience: "ordinary",
            canonicalRequestDigest: digest,
            targets: [
              // 0: issued local delegate interruptDelegatedTurn -> original_runtime_lost
              {
                ordinal: 0,
                rowKey: rowKeyA,
                action: "interruptDelegatedTurn",
                targetKind: "local_delegate",
                outcome: { state: "accepted" },
              },
              // 1: claimed-but-unissued provider target -> unissued_runtime_lost
              {
                ordinal: 1,
                rowKey: rowKeyB,
                action: "interruptTurn",
                targetKind: "provider",
                outcome: { state: "accepted" },
              },
              // 2: claimed T3-only local_delegate removeQueuedDelegate -> requeued & replayed!
              {
                ordinal: 2,
                rowKey: rowKeyA,
                action: "removeQueuedDelegate",
                targetKind: "local_delegate",
                outcome: { state: "accepted" },
                payloadJson: JSON.stringify({
                  version: 1,
                  kind: "tasks",
                  owner: { environmentId: envId, threadId: parentId },
                  authority: defaultAuthority,
                  target: localDelTarget,
                }),
              },
            ],
          });

          // Simulate crash across milestones:
          // - ordinal 0 passed markIssued (after issue -> original_runtime_lost)
          // - ordinal 1 claimed but never passed markIssued (after claim before issue -> unissued_runtime_lost)
          // - ordinal 2 claimed T3-only delegate removal (requeued & replayed)
          const c0 = yield* stopStore.claimNextTarget({ workerId: "crashed" });
          const c1 = yield* stopStore.claimNextTarget({ workerId: "crashed" });
          const c2 = yield* stopStore.claimNextTarget({ workerId: "crashed" });
          assert.isTrue(Option.isSome(c0) && Option.isSome(c1) && Option.isSome(c2));
          assert.strictEqual(
            yield* stopStore.markIssued({ operationId: opRec, ordinal: 0, workerId: "crashed" }),
            "issued",
          );

          const opUnissuedDelProvider = uuid(1502);
          yield* stopStore.insertOperation({
            operationId: opUnissuedDelProvider,
            threadId: parentId,
            operationKind: "tasks",
            selectionKind: "row",
            requestMethod: "applyThreadTaskAction",
            destinationEnvironmentId: envId,
            principal: "op-main",
            audience: "ordinary",
            canonicalRequestDigest: digest,
            targets: [
              {
                ordinal: 0,
                rowKey: rowKeyA,
                action: "interruptDelegatedTurn",
                targetKind: "local_delegate",
                outcome: { state: "accepted" },
              },
            ],
          });

          // Startup recovery reconciles both general outbox and isolated Tasks stop targets.
          yield* recovery.reconcile("startup");

          const recOp = yield* stopStore.getOperation(opRec);
          if (Option.isNone(recOp)) return assert.fail("expected opRec");
          // Issued interruptDelegatedTurn -> original_runtime_lost; claimed-before-issue provider -> unissued_runtime_lost.
          assert.deepStrictEqual(recOp.value.targets[0]?.outcome, {
            state: "outstanding",
            reason: "original_runtime_lost",
            canSend: false,
            canSettle: false,
          });
          assert.strictEqual(recOp.value.targets[1]?.phase, "settled");
          assert.deepStrictEqual(recOp.value.targets[1]?.outcome, {
            state: "failed",
            reason: "unissued_runtime_lost",
            retryable: false,
          });
          // Claimed T3-only local_delegate removeQueuedDelegate was requeued to pending!
          assert.strictEqual(recOp.value.targets[2]?.phase, "pending");

          const unissuedDel = yield* stopStore.getOperation(opUnissuedDelProvider);
          if (Option.isNone(unissuedDel)) return assert.fail("expected opUnissuedDelProvider");
          assert.deepStrictEqual(unissuedDel.value.targets[0]?.outcome, {
            state: "failed",
            reason: "unissued_runtime_lost",
            retryable: false,
          });

          // Running stopWorker now replays ONLY ordinal 2 through both locks!
          assert.isTrue(yield* stopWorker.runOnce);
          assert.isFalse(yield* stopWorker.runOnce);
          const afterReplay = yield* stopStore.getOperation(opRec);
          if (Option.isNone(afterReplay)) return assert.fail("expected afterReplay");
          assert.deepStrictEqual(afterReplay.value.targets[2]?.outcome, {
            state: "confirmed",
            disposition: "removed",
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadProjection(childId)).runs.find(
              (r) => r.id === childRun.id,
            )?.status,
            "cancelled",
          );
        }).pipe(Effect.provide(harness));
      }),
  );

  it.effect(
    "keeps uncertain post-issue failures non-terminal so late evidence settles them while keeping explicit definite failures terminal",
    () =>
      Effect.gen(function* () {
        const evidenceByOp = new Map<
          ThreadTaskRequestId,
          (evidence: ThreadTaskStopTerminalEvidence) => Effect.Effect<void, ThreadTasksError>
        >();
        const modeByOp = new Map<ThreadTaskRequestId, "throw" | "definite_fail">();
        const tid = ThreadId.make("thread:p2-4-uncertain-failure");
        const keyThrow = "5".repeat(64) as ThreadTaskKey;
        const keyDefinite = "6".repeat(64) as ThreadTaskKey;
        const keyRemote = "7".repeat(64) as ThreadTaskKey;

        const makeBg = (k: ThreadTaskKey, inc: string) => {
          const fence = fixtureForceFence(tid, inc);
          const selection = {
            kind: "row" as const,
            action: "forceStop" as const,
            locator: { kind: "run" as const, runId: fence.runId },
            expectedGeneration: computeThreadTaskGeneration({
              destinationEnvironmentId: envId,
              threadId: tid,
              action: "forceStop",
              fence,
            }),
          };
          return {
            row: {
              key: k,
              kind: "run" as const,
              status: "running" as const,
              control: selection,
            },
            candidate: {
              rowKey: k,
              owner: { environmentId: envId, threadId: tid },
              kind: "row" as const,
              selection,
              fence,
            } satisfies ThreadTaskCandidate,
          };
        };

        const throwBg = makeBg(keyThrow, "throw-inc");
        const definiteBg = makeBg(keyDefinite, "definite-inc");
        const remoteFence = {
          kind: "remoteDelegate" as const,
          taskId: NodeId.make("node:p2-4-remote"),
          child: {
            environmentId: EnvironmentId.make("env-peer-p2-4"),
            threadId: ThreadId.make("thread:peer-p2-4"),
          },
          selection: {
            kind: "nativeTurn" as const,
            runId: RunId.make("run:peer-p2-4"),
            expectedGeneration: "8".repeat(64) as ThreadTaskGeneration,
          },
        };
        const remoteSelection = {
          kind: "row" as const,
          action: "interruptRemoteDelegatedTurn" as const,
          locator: { kind: "subagent" as const, taskId: remoteFence.taskId },
          expectedGeneration: computeThreadTaskGeneration({
            destinationEnvironmentId: envId,
            threadId: tid,
            action: "interruptRemoteDelegatedTurn",
            fence: remoteFence,
          }),
        };

        const providerIssuer: ThreadTaskProviderStopIssuer["Service"] = {
          issue: ({ target, recordEvidence }) => {
            evidenceByOp.set(target.operationId, recordEvidence);
            if (modeByOp.get(target.operationId) === "definite_fail") {
              return Effect.succeed({
                state: "failed",
                reason: "request_rejected",
                retryable: false,
              } as const);
            }
            return Effect.fail(new ThreadTasksError({ reason: "unavailable" }));
          },
        };
        const remoteIssuer: ThreadTaskRemoteStopIssuer["Service"] = {
          issue: ({ target, recordEvidence }) => {
            evidenceByOp.set(target.operationId, recordEvidence);
            return Effect.die("peer transport closed after send");
          },
        };

        const harness = makeIntegrationHarness({
          providerIssuer,
          extraCandidates: () =>
            Effect.succeed({
              rows: [
                throwBg.row,
                definiteBg.row,
                {
                  key: keyRemote,
                  kind: "delegate" as const,
                  status: "running" as const,
                  control: remoteSelection,
                },
              ],
              candidates: [
                throwBg.candidate,
                definiteBg.candidate,
                {
                  rowKey: keyRemote,
                  owner: { environmentId: envId, threadId: tid },
                  kind: "row" as const,
                  selection: remoteSelection,
                  fence: remoteFence,
                },
              ],
            }),
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const stopStore = yield* ThreadTaskStopStore;
          const tasksRead = yield* ThreadTasksService;
          const authSessions = yield* AuthSessions.AuthSessionRepository;
          const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
          const stopService = yield* Effect.provide(
            ThreadTaskStopService,
            Layer.fresh(layerThreadTaskStopService).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                  Layer.succeed(ThreadTaskStopStore, stopStore),
                  Layer.succeed(ThreadTasksService, tasksRead),
                  Layer.succeed(ThreadTaskProviderStopIssuer, providerIssuer),
                  Layer.succeed(ThreadTaskRemoteStopIssuer, remoteIssuer),
                  Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                  Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                  ManagedPolicy.layerTest().pipe(Layer.orDie),
                ),
              ),
            ),
          );
          const stopWorker = yield* Effect.provide(
            ThreadTaskStopWorker,
            Layer.fresh(layerThreadTaskStopWorker).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                  Layer.succeed(ThreadTaskStopStore, stopStore),
                  Layer.succeed(ThreadTaskProviderStopIssuer, providerIssuer),
                  Layer.succeed(ThreadTaskRemoteStopIssuer, remoteIssuer),
                  Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                  Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                  ManagedPolicy.layerTest().pipe(Layer.orDie),
                ),
              ),
            ),
          );

          yield* createThread(tid);
          const owner = { environmentId: envId, threadId: tid };
          const opThrow = uuid(1510);
          const opDefinite = uuid(1511);
          const opRemoteThrow = uuid(1512);
          modeByOp.set(opThrow, "throw");
          modeByOp.set(opDefinite, "definite_fail");

          yield* stopService.apply({
            owner,
            authority: defaultAuthority,
            request: { threadId: tid, requestId: opThrow, selection: throwBg.candidate.selection },
          });
          yield* stopService.apply({
            owner,
            authority: defaultAuthority,
            request: {
              threadId: tid,
              requestId: opDefinite,
              selection: definiteBg.candidate.selection,
            },
          });
          yield* stopService.apply({
            owner,
            authority: defaultAuthority,
            request: { threadId: tid, requestId: opRemoteThrow, selection: remoteSelection },
          });

          while (yield* stopWorker.runOnce) {
            // drain all three
          }

          // 1. Unclassified provider failure after markIssued -> non-terminal outstanding!
          const throwStored = Option.getOrThrow(yield* stopStore.getOperation(opThrow));
          assert.isFalse(throwStored.operation.settled);
          assert.strictEqual(throwStored.targets[0]?.phase, "issued");
          assert.deepStrictEqual(throwStored.targets[0]?.outcome, {
            state: "outstanding",
            reason: "awaiting_provider",
            canSend: false,
            canSettle: true,
          });
          // Late terminal proof MUST still settle it!
          yield* evidenceByOp.get(opThrow)!({ state: "confirmed", disposition: "cancelled" });
          const throwSettled = Option.getOrThrow(yield* stopStore.getOperation(opThrow));
          assert.isTrue(throwSettled.operation.settled);
          assert.deepStrictEqual(throwSettled.targets[0]?.outcome, {
            state: "confirmed",
            disposition: "cancelled",
          });

          // 2. Unclassified remote failure after markIssued -> non-terminal outstanding!
          const remoteStored = Option.getOrThrow(yield* stopStore.getOperation(opRemoteThrow));
          assert.isFalse(remoteStored.operation.settled);
          assert.strictEqual(remoteStored.targets[0]?.phase, "issued");
          assert.deepStrictEqual(remoteStored.targets[0]?.outcome, {
            state: "outstanding",
            reason: "awaiting_peer",
            canSend: true,
            canSettle: true,
          });
          yield* evidenceByOp.get(opRemoteThrow)!({
            state: "confirmed",
            disposition: "interrupted",
          });
          const remoteSettled = Option.getOrThrow(yield* stopStore.getOperation(opRemoteThrow));
          assert.isTrue(remoteSettled.operation.settled);
          assert.deepStrictEqual(remoteSettled.targets[0]?.outcome, {
            state: "confirmed",
            disposition: "interrupted",
          });

          // 3. Explicit definite failure returned by issuer stays terminal and ignores late evidence.
          const defStored = Option.getOrThrow(yield* stopStore.getOperation(opDefinite));
          assert.isTrue(defStored.operation.settled);
          assert.strictEqual(defStored.targets[0]?.phase, "settled");
          assert.deepStrictEqual(defStored.targets[0]?.outcome, {
            state: "failed",
            reason: "request_rejected",
            retryable: false,
          });
          yield* evidenceByOp.get(opDefinite)!({ state: "confirmed", disposition: "cancelled" });
          const defAfterLate = Option.getOrThrow(yield* stopStore.getOperation(opDefinite));
          assert.deepStrictEqual(defAfterLate.targets[0]?.outcome, {
            state: "failed",
            reason: "request_rejected",
            retryable: false,
          });
        }).pipe(Effect.provide(harness));
      }),
  );

  it.effect(
    "bounds projection hydration to observed IDs and required fields on a long-lived thread with unrelated history",
    () =>
      Effect.gen(function* () {
        const tableRowsRead = new Map<string, number>();
        const capturedOutboxStartQueries: Array<{
          readonly sqlText: string;
          readonly params: ReadonlyArray<unknown>;
        }> = [];
        const capturedReleaseRunQueries: Array<{
          readonly sqlText: string;
          readonly params: ReadonlyArray<unknown>;
        }> = [];
        let counting = false;
        let captureReleaseRuns = false;
        let reactionSteerWait:
          | { readonly runId: RunId; readonly deferred: Deferred.Deferred<void> }
          | undefined;
        const harness = makeIntegrationHarness({
          wrapSql: (baseSql) =>
            new Proxy(baseSql, {
              apply(target, thisArg, argArray) {
                const stmt = Reflect.apply(target, thisArg, argArray);
                if (!Array.isArray(argArray[0])) return stmt;
                const [sqlText, params] = stmt.compile();
                if (
                  reactionSteerWait !== undefined &&
                  /^\s*SELECT\s+payload_json\s+FROM\s+orchestration_v2_projection_turn_items\b/i.test(
                    sqlText,
                  ) &&
                  params.includes(JSON.stringify([reactionSteerWait.runId])) &&
                  params.includes('["user_message"]') &&
                  params.includes('["pending"]')
                ) {
                  const targetDeferred = reactionSteerWait.deferred;
                  return Effect.tap(
                    stmt as Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
                    () => Deferred.succeed(targetDeferred, undefined),
                  );
                }
                if (!counting) return stmt;
                if (
                  captureReleaseRuns &&
                  /^\s*SELECT\b/i.test(sqlText) &&
                  sqlText.includes("FROM orchestration_v2_projection_runs")
                ) {
                  capturedReleaseRunQueries.push({ sqlText, params });
                }
                if (
                  sqlText.includes("FROM orchestration_v2_effect_outbox") &&
                  sqlText.includes("provider-turn.start")
                ) {
                  capturedOutboxStartQueries.push({ sqlText, params });
                }
                const match = sqlText.match(
                  /^\s*SELECT\s+payload_json\s+FROM\s+(orchestration_v2_projection_[a-z_]+)/i,
                );
                if (match === null) return stmt;
                const tableName = match[1]!;
                return Effect.tap(
                  stmt as Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
                  (rows) =>
                    Effect.sync(() => {
                      const count = Array.isArray(rows) ? rows.length : 0;
                      tableRowsRead.set(tableName, (tableRowsRead.get(tableName) ?? 0) + count);
                    }),
                );
              },
            }),
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const stopStore = yield* ThreadTaskStopStore;
          const tasksRead = yield* ThreadTasksService;
          const authSessions = yield* AuthSessions.AuthSessionRepository;
          const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;

          const tid = ThreadId.make("thread:p2-7-long-lived");
          const owner = { environmentId: envId, threadId: tid };
          yield* createThread(tid);

          // Seed 35 completed historical runs with user messages so full-thread hydration is unmistakable.
          const setupNow = yield* DateTime.now;
          for (let i = 0; i < 35; i += 1) {
            yield* sendMessage(tid, `historical-prompt-${i}`, "start_immediately");
            const proj = yield* orchestrator.getThreadProjection(tid);
            const run = proj.runs.at(-1)!;
            const attempt = proj.attempts.find((a) => a.id === run.activeAttemptId)!;
            while (true) {
              const claimed = yield* outbox.claimNext({ workerId: "p2-7-setup" });
              if (Option.isNone(claimed)) break;
              yield* outbox.succeed({ effectId: claimed.value.id, workerId: "p2-7-setup" });
            }
            const done = yield* eventSink.writeIfRunCurrent({
              threadId: tid,
              runId: run.id,
              activeAttemptId: attempt.id,
              expectedStatus: "starting",
              events: [
                {
                  id: EventId.make(`p2-7-hist-att-${i}`),
                  type: "run-attempt.updated",
                  threadId: tid,
                  runId: run.id,
                  occurredAt: setupNow,
                  payload: {
                    ...attempt,
                    status: "completed",
                    startedAt: setupNow,
                    completedAt: setupNow,
                  },
                },
                {
                  id: EventId.make(`p2-7-hist-run-${i}`),
                  type: "run.updated",
                  threadId: tid,
                  runId: run.id,
                  occurredAt: setupNow,
                  payload: {
                    ...run,
                    status: "completed",
                    startedAt: setupNow,
                    completedAt: setupNow,
                  },
                },
              ],
            });
            assert.isTrue(done.committed);
          }

          // Add active PR watch, pending initial start, and two queued follow-ups.
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("watch:p2-7"),
            threadId: tid,
            host: "github.com",
            repository: "pingdotgg/t3code",
            number: 207,
            watching: true,
            link: { url: "https://github.com/pingdotgg/t3code/pull/207", source: "agent" },
          });
          yield* sendMessage(tid, "active-pending-start", "start_immediately");
          yield* sendMessage(tid, "queued-1", "queue_after_active");
          yield* sendMessage(tid, "queued-2", "queue_after_active");

          const work0 = yield* tasksRead.readLocal({ owner, authority: defaultAuthority });
          const watchCand = work0.candidates.find(
            (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
              c.kind === "row" && c.selection.action === "unwatch",
          )!;
          const queueCands = work0.candidates.filter(
            (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
              c.kind === "row" && c.selection.action === "removeQueued",
          );
          const startCand = work0.candidates.find(
            (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
              c.kind === "row" && c.selection.action === "cancelStart",
          )!;
          assert.strictEqual(queueCands.length, 2);

          // Pause counting during the test fixture's readLocal so we measure ONLY the locked
          // commitThreadTaskStopPlan projection reads under the real Orchestrator!
          const instrumentedStop = yield* Effect.provide(
            ThreadTaskStopService,
            Layer.fresh(layerThreadTaskStopService).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                  Layer.succeed(ThreadTaskStopStore, stopStore),
                  Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                  Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                  ManagedPolicy.layerTest().pipe(Layer.orDie),
                  Layer.succeed(
                    ThreadTasksService,
                    ThreadTasksService.of({
                      readLocal: ({ owner: reqOwner, authority: reqAuthority }) =>
                        Effect.suspend(() => {
                          const wasCounting = counting;
                          counting = false;
                          return tasksRead
                            .readLocal({ owner: reqOwner, authority: reqAuthority })
                            .pipe(
                              Effect.ensuring(
                                Effect.sync(() => {
                                  counting = wasCounting;
                                }),
                              ),
                            );
                        }),
                      readSnapshot: () => Effect.die("unused"),
                      subscribe: () => Stream.empty,
                    }),
                  ),
                ),
              ),
            ),
          );

          const measureApply = (request: {
            readonly requestId: ThreadTaskRequestId;
            readonly selection: ApplyThreadTaskActionInputV1["selection"];
          }) =>
            Effect.gen(function* () {
              tableRowsRead.clear();
              counting = true;
              const result = yield* instrumentedStop
                .apply({
                  owner,
                  authority: defaultAuthority,
                  request: { threadId: tid, ...request },
                })
                .pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      counting = false;
                    }),
                  ),
                );
              return { result, counts: new Map(tableRowsRead) };
            });

          // 1. Single Unwatch: must load ZERO runs, messages, nodes, attempts, subagents, provider rows!
          const unwatchMeasured = yield* measureApply({
            requestId: uuid(2701),
            selection: watchCand.selection,
          });
          assert.strictEqual(unwatchMeasured.result.receipt.totals.confirmed, 1);
          assert.strictEqual(
            unwatchMeasured.counts.get("orchestration_v2_projection_runs") ?? 0,
            0,
          );
          assert.strictEqual(
            unwatchMeasured.counts.get("orchestration_v2_projection_messages") ?? 0,
            0,
          );
          assert.strictEqual(
            unwatchMeasured.counts.get("orchestration_v2_projection_nodes") ?? 0,
            0,
          );
          assert.strictEqual(
            unwatchMeasured.counts.get("orchestration_v2_projection_run_attempts") ?? 0,
            0,
          );
          assert.strictEqual(
            unwatchMeasured.counts.get("orchestration_v2_projection_subagents") ?? 0,
            0,
          );

          // 2. Single removeQueued: must load ONLY that 1 run + 1 message + 1 node + 1 attempt!
          const removeMeasured = yield* measureApply({
            requestId: uuid(2702),
            selection: queueCands[0]!.selection,
          });
          assert.strictEqual(removeMeasured.result.receipt.totals.confirmed, 1);
          assert.isAtMost(removeMeasured.counts.get("orchestration_v2_projection_runs") ?? 0, 1);
          assert.isAtMost(
            removeMeasured.counts.get("orchestration_v2_projection_messages") ?? 0,
            1,
          );
          assert.isAtMost(removeMeasured.counts.get("orchestration_v2_projection_nodes") ?? 0, 1);
          assert.isAtMost(
            removeMeasured.counts.get("orchestration_v2_projection_run_attempts") ?? 0,
            1,
          );

          // 3. Second independent removeQueued (resolve_missing_row): bounded to <= 1 run/message/attempt!
          const missingMeasured = yield* measureApply({
            requestId: uuid(2703),
            selection: queueCands[0]!.selection,
          });
          assert.strictEqual(missingMeasured.result.receipt.totals.ended, 1);
          assert.isAtMost(missingMeasured.counts.get("orchestration_v2_projection_runs") ?? 0, 1);
          assert.isAtMost(
            missingMeasured.counts.get("orchestration_v2_projection_messages") ?? 0,
            1,
          );
          assert.isAtMost(
            missingMeasured.counts.get("orchestration_v2_projection_run_attempts") ?? 0,
            1,
          );

          // 4. Single cancelStart: bounded to 1 run, 0 messages, <= 1 node/attempt/providerThread!
          const startMeasured = yield* measureApply({
            requestId: uuid(2704),
            selection: startCand.selection,
          });
          assert.strictEqual(startMeasured.result.receipt.totals.confirmed, 1);
          assert.isAtMost(startMeasured.counts.get("orchestration_v2_projection_runs") ?? 0, 1);
          assert.strictEqual(
            startMeasured.counts.get("orchestration_v2_projection_messages") ?? 0,
            0,
          );
          assert.isAtMost(startMeasured.counts.get("orchestration_v2_projection_nodes") ?? 0, 1);
          assert.isAtMost(
            startMeasured.counts.get("orchestration_v2_projection_run_attempts") ?? 0,
            1,
          );

          // 5. Second independent cancelStart (resolve_missing_row on ended start): bounded reads AND
          //    indexed covering outbox start-run lookup (never scanning the 35+ historical starts).
          capturedOutboxStartQueries.length = 0;
          const missingStartMeasured = yield* measureApply({
            requestId: uuid(2705),
            selection: startCand.selection,
          });
          assert.strictEqual(missingStartMeasured.result.receipt.totals.ended, 1);
          assert.isAtMost(
            missingStartMeasured.counts.get("orchestration_v2_projection_runs") ?? 0,
            1,
          );
          assert.strictEqual(
            missingStartMeasured.counts.get("orchestration_v2_projection_messages") ?? 0,
            0,
          );
          assert.isAtMost(
            missingStartMeasured.counts.get("orchestration_v2_projection_run_attempts") ?? 0,
            1,
          );
          assert.strictEqual(capturedOutboxStartQueries.length, 1);
          const sqlClient = yield* SqlClient.SqlClient;
          const missingStartPlan = yield* sqlClient.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${capturedOutboxStartQueries[0]!.sqlText}`,
            capturedOutboxStartQueries[0]!.params,
          );
          const missingStartPlanJoined = missingStartPlan.map((row) => row.detail).join(" | ");
          assert.isTrue(
            missingStartPlan.some(
              (row) =>
                row.detail.includes("SEARCH orchestration_v2_effect_outbox USING") &&
                row.detail.includes("orchestration_v2_effect_outbox_start_run_idx") &&
                row.detail.includes("thread_id=? AND <expr>=?"),
            ),
            `Expected exact index seek for missing-row cancelStart proof, got: ${missingStartPlanJoined}`,
          );

          // 6. Pruned outbox start row: unavailable generation proof must refuse with stale_generation.
          if (startCand.fence.kind !== "initialStart") {
            return assert.fail("expected initialStart fence");
          }
          yield* sqlClient`
            DELETE FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${tid} AND effect_id = ${startCand.fence.effectId}
          `;
          const prunedStartMeasured = yield* measureApply({
            requestId: uuid(2706),
            selection: startCand.selection,
          });
          assert.strictEqual(prunedStartMeasured.result.receipt.totals.refused, 1);
          const prunedStored = Option.getOrThrow(yield* stopStore.getOperation(uuid(2706)));
          assert.deepStrictEqual(prunedStored.targets[0]?.outcome, {
            state: "refused",
            reason: "stale_generation",
          });

          // 7. Later run completion on a long-history thread whose only held entry is a Tasks hold:
          //    releaseUnattendedHolds must filter for eligible automatic holds BEFORE loading thread history.
          yield* sendMessage(tid, "foreground-before-hold", "start_immediately");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:p2-7-unattended-held"),
            threadId: tid,
            messageId: MessageId.make("msg:p2-7-unattended-held"),
            text: "agent-queued-held-by-tasks",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const workBeforeHold = yield* tasksRead.readLocal({ owner, authority: defaultAuthority });
          const holdPlan = planThreadTasksStopAll({
            owner,
            audience: defaultAuthority.audience,
            work: workBeforeHold,
          });
          if (holdPlan.kind !== "ready") return assert.fail("expected ready hold plan");
          const holdAllResult = yield* instrumentedStop.apply({
            owner,
            authority: defaultAuthority,
            request: {
              threadId: tid,
              requestId: uuid(2707),
              selection: {
                kind: "all",
                actionSetStamp: holdPlan.stopAll.actionSetStamp,
              },
            },
          });
          assert.isAbove(
            holdAllResult.receipt.totals.confirmed,
            0,
            `holdAllResult=${JSON.stringify(holdAllResult.receipt)}`,
          );
          // Start and complete a subsequent agent run (which does NOT clear Tasks holds) while
          // measuring runs/messages read by the completion reactor's releaseUnattendedHolds.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:p2-7-later-agent"),
            threadId: tid,
            messageId: MessageId.make("msg:p2-7-later-agent"),
            text: "later-agent-run",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const projBeforeComplete = yield* orchestrator.getThreadProjection(tid);
          const heldTaskRuns = projBeforeComplete.runs.filter(
            (r) => r.status === "queued" && r.queueHoldReason === "tasks_stop",
          );
          assert.isAbove(heldTaskRuns.length, 0);
          const laterRun = projBeforeComplete.runs.find(
            (r) => r.userMessageId === MessageId.make("msg:p2-7-later-agent"),
          )!;
          const laterAttempt = projBeforeComplete.attempts.find(
            (a) => a.id === laterRun.activeAttemptId,
          )!;
          const completeNow = yield* DateTime.now;
          const reactionDone = yield* Deferred.make<void>();
          tableRowsRead.clear();
          capturedReleaseRunQueries.length = 0;
          reactionSteerWait = { runId: laterRun.id, deferred: reactionDone };
          captureReleaseRuns = true;
          counting = true;
          const completedLater = yield* eventSink.writeIfRunCurrent({
            threadId: tid,
            runId: laterRun.id,
            activeAttemptId: laterAttempt.id,
            expectedStatus: "starting",
            events: [
              {
                id: EventId.make("p2-7-later-att-done"),
                type: "run-attempt.updated",
                threadId: tid,
                runId: laterRun.id,
                occurredAt: completeNow,
                payload: {
                  ...laterAttempt,
                  status: "completed",
                  startedAt: completeNow,
                  completedAt: completeNow,
                },
              },
              {
                id: EventId.make("p2-7-later-run-done"),
                type: "run.updated",
                threadId: tid,
                runId: laterRun.id,
                occurredAt: completeNow,
                payload: {
                  ...laterRun,
                  status: "completed",
                  startedAt: completeNow,
                  completedAt: completeNow,
                },
              },
            ],
          });
          assert.isTrue(completedLater.committed);
          yield* Deferred.await(reactionDone);
          counting = false;
          captureReleaseRuns = false;
          reactionSteerWait = undefined;
          // Explicit-only queue: candidate query seeks thread/status index without statistics,
          // filters out tasks_stop in SQL, and returns 0 rows without hydrating history.
          const candidateQuery = capturedReleaseRunQueries.find(
            (entry) =>
              entry.sqlText.includes("SELECT payload_json FROM orchestration_v2_projection_runs") &&
              entry.sqlText.includes("status = 'queued'") &&
              entry.sqlText.includes("$.queueHeld"),
          );
          assert.isDefined(candidateQuery, "expected getHeldQueuedRuns candidate query");
          const candidatePlan = (yield* sqlClient.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${candidateQuery.sqlText}`,
            candidateQuery.params,
          )).map((row) => row.detail);
          assert.isTrue(
            candidatePlan.some((line) =>
              line.includes("orchestration_v2_projection_runs_thread_status_idx"),
            ),
            `expected thread_status_idx without statistics, got: ${candidatePlan.join(" | ")}`,
          );
          assert.isFalse(
            candidatePlan.some((line) =>
              line.includes("orchestration_v2_projection_runs_thread_ordinal_idx"),
            ),
            `must not walk thread_ordinal_idx, got: ${candidatePlan.join(" | ")}`,
          );
          assert.strictEqual(tableRowsRead.get("orchestration_v2_projection_runs") ?? 0, 0);
          assert.strictEqual(tableRowsRead.get("orchestration_v2_projection_messages") ?? 0, 0);
          const projAfterComplete = yield* orchestrator.getThreadProjection(tid);
          for (const heldRun of heldTaskRuns) {
            const after = projAfterComplete.runs.find((r) => r.id === heldRun.id);
            assert.strictEqual(after?.queueHeld, true);
            assert.strictEqual(after?.queueHoldReason, "tasks_stop");
          }

          // 8. Mixed queue (tasks_stop hold + automatic hold) on the same long-history thread:
          //    releaseUnattendedHolds must NOT hydrate all 40+ runs; it reads only the automatic
          //    candidate, the indexed latest executed run, and the candidate's message, releasing
          //    only the automatic sibling while preserving the Tasks hold.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:p2-7-mixed-complete"),
            threadId: tid,
            messageId: MessageId.make("msg:p2-7-mixed-complete"),
            text: "mixed-completing-agent-run",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:p2-7-mixed-auto"),
            threadId: tid,
            messageId: MessageId.make("msg:p2-7-mixed-auto"),
            text: "agent-queued-auto-hold",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const projBeforeMixed = yield* orchestrator.getThreadProjection(tid);
          const autoHeldRun = projBeforeMixed.runs.find(
            (r) => r.userMessageId === MessageId.make("msg:p2-7-mixed-auto"),
          )!;
          assert.strictEqual(autoHeldRun.status, "queued");
          assert.strictEqual(autoHeldRun.queueHeld, true);
          assert.strictEqual(autoHeldRun.queueHoldReason, "automatic");
          const mixedCompletingRun = projBeforeMixed.runs.find(
            (r) => r.userMessageId === MessageId.make("msg:p2-7-mixed-complete"),
          )!;
          const mixedCompletingAttempt = projBeforeMixed.attempts.find(
            (a) => a.id === mixedCompletingRun.activeAttemptId,
          )!;
          const mixedReactionDone = yield* Deferred.make<void>();
          tableRowsRead.clear();
          capturedReleaseRunQueries.length = 0;
          reactionSteerWait = { runId: mixedCompletingRun.id, deferred: mixedReactionDone };
          captureReleaseRuns = true;
          counting = true;
          const completedMixed = yield* eventSink.writeIfRunCurrent({
            threadId: tid,
            runId: mixedCompletingRun.id,
            activeAttemptId: mixedCompletingAttempt.id,
            expectedStatus: "starting",
            events: [
              {
                id: EventId.make("p2-7-mixed-att-done"),
                type: "run-attempt.updated",
                threadId: tid,
                runId: mixedCompletingRun.id,
                occurredAt: completeNow,
                payload: {
                  ...mixedCompletingAttempt,
                  status: "completed",
                  startedAt: completeNow,
                  completedAt: completeNow,
                },
              },
              {
                id: EventId.make("p2-7-mixed-run-done"),
                type: "run.updated",
                threadId: tid,
                runId: mixedCompletingRun.id,
                occurredAt: completeNow,
                payload: {
                  ...mixedCompletingRun,
                  status: "completed",
                  startedAt: completeNow,
                  completedAt: completeNow,
                },
              },
            ],
          });
          assert.isTrue(completedMixed.committed);
          yield* Deferred.await(mixedReactionDone);
          counting = false;
          captureReleaseRuns = false;
          reactionSteerWait = undefined;
          // At most 1 automatic held row + 1 latest-executed run row — NEVER all 40+ runs!
          assert.isAtMost(
            tableRowsRead.get("orchestration_v2_projection_runs") ?? 0,
            2,
            `mixed-queue release hydrated too many runs: ${tableRowsRead.get("orchestration_v2_projection_runs")}`,
          );
          assert.strictEqual(tableRowsRead.get("orchestration_v2_projection_messages") ?? 0, 1);
          const mixedLatestQuery = capturedReleaseRunQueries.find((entry) =>
            entry.sqlText.includes("completed_at IS NULL DESC"),
          );
          assert.isDefined(mixedLatestQuery, "expected indexed latest-executed run query");
          const mixedLatestPlan = (yield* sqlClient.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${mixedLatestQuery.sqlText}`,
            mixedLatestQuery.params,
          )).map((row) => row.detail);
          assert.isTrue(
            mixedLatestPlan.some((line) =>
              line.includes("orchestration_v2_projection_runs_last_executed_idx"),
            ),
            `expected last_executed_idx without statistics, got: ${mixedLatestPlan.join(" | ")}`,
          );
          assert.isFalse(
            mixedLatestPlan.some((line) =>
              line.includes("orchestration_v2_projection_runs_thread_ordinal_idx"),
            ),
            `must not walk thread_ordinal_idx, got: ${mixedLatestPlan.join(" | ")}`,
          );
          const failedWorktreeQuery = capturedReleaseRunQueries.find((entry) =>
            entry.sqlText.includes("$.workspacePreparation.type"),
          );
          assert.isDefined(failedWorktreeQuery, "expected failed-worktree existence check");
          const failedWorktreePlan = (yield* sqlClient.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${failedWorktreeQuery.sqlText}`,
            failedWorktreeQuery.params,
          )).map((row) => row.detail);
          assert.isTrue(
            failedWorktreePlan.some((line) =>
              line.includes("orchestration_v2_projection_runs_thread_status_idx"),
            ),
            `expected thread_status_idx for failed-worktree gate, got: ${failedWorktreePlan.join(" | ")}`,
          );
          const projAfterMixed = yield* orchestrator.getThreadProjection(tid);
          const autoAfterMixed = projAfterMixed.runs.find((r) => r.id === autoHeldRun.id);
          assert.strictEqual(autoAfterMixed?.queueHeld, false);
          for (const heldRun of heldTaskRuns) {
            const after = projAfterMixed.runs.find((r) => r.id === heldRun.id);
            assert.strictEqual(after?.queueHeld, true);
            assert.strictEqual(after?.queueHoldReason, "tasks_stop");
          }

          // 9. Failed-worktree gate preserved as a separate indexed existence check:
          //    when worktreePath is null and an earlier run failed worktree preparation,
          //    completing a later run does NOT release an automatic hold.
          const wtTid = ThreadId.make("thread:p2-7-failed-worktree");
          yield* createThread(wtTid);
          yield* sendMessage(wtTid, "failed-wt-run", "start_immediately");
          const wtProj0 = yield* orchestrator.getThreadProjection(wtTid);
          const wtFailedRun = wtProj0.runs[0]!;
          const wtFailedAttempt = wtProj0.attempts[0]!;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("p2-7-wt-fail-att"),
                type: "run-attempt.updated",
                threadId: wtTid,
                runId: wtFailedRun.id,
                occurredAt: completeNow,
                payload: {
                  ...wtFailedAttempt,
                  status: "failed",
                  startedAt: completeNow,
                  completedAt: completeNow,
                },
              },
              {
                id: EventId.make("p2-7-wt-fail-run"),
                type: "run.updated",
                threadId: wtTid,
                runId: wtFailedRun.id,
                occurredAt: completeNow,
                payload: {
                  ...wtFailedRun,
                  status: "failed",
                  workspacePreparation: { type: "worktree", baseRef: "main" },
                  startedAt: completeNow,
                  completedAt: completeNow,
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:p2-7-wt-queued"),
            threadId: wtTid,
            messageId: MessageId.make("msg:p2-7-wt-queued"),
            text: "wt-queued-auto-hold",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:p2-7-wt-later"),
            threadId: wtTid,
            messageId: MessageId.make("msg:p2-7-wt-later"),
            text: "wt-later-run",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          const wtProj1 = yield* orchestrator.getThreadProjection(wtTid);
          const wtQueuedRun = wtProj1.runs.find(
            (r) => r.userMessageId === MessageId.make("msg:p2-7-wt-queued"),
          )!;
          const wtLaterRun = wtProj1.runs.find(
            (r) => r.userMessageId === MessageId.make("msg:p2-7-wt-later"),
          )!;
          assert.strictEqual(wtQueuedRun.queueHeld, true);
          const wtLaterDoneAt = DateTime.add(completeNow, { seconds: 1 });
          const wtDone = yield* Deferred.make<void>();
          reactionSteerWait = { runId: wtLaterRun.id, deferred: wtDone };
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("p2-7-wt-later-run-done"),
                type: "run.updated",
                threadId: wtTid,
                runId: wtLaterRun.id,
                occurredAt: wtLaterDoneAt,
                payload: {
                  ...wtLaterRun,
                  status: "completed",
                  startedAt: wtLaterDoneAt,
                  completedAt: wtLaterDoneAt,
                },
              },
            ],
          });
          yield* Deferred.await(wtDone);
          reactionSteerWait = undefined;
          const wtProjAfter = yield* orchestrator.getThreadProjection(wtTid);
          assert.strictEqual(
            wtProjAfter.runs.find((r) => r.id === wtQueuedRun.id)?.queueHeld,
            true,
            "failed worktree setup must keep automatic holds paused while worktreePath is null",
          );
        }).pipe(Effect.provide(harness));
      }),
  );

  it.effect(
    "refuses a parent-side native stop without interrupting the child or suppressing its natural result",
    () =>
      Effect.gen(function* () {
        let issueCalls = 0;
        const extraRef = yield* Ref.make<{
          readonly rows: ReadonlyArray<ThreadTaskActiveWork["rows"][number]>;
          readonly candidates: ReadonlyArray<ThreadTaskCandidate>;
        }>({ rows: [], candidates: [] });

        const providerIssuer: ThreadTaskProviderStopIssuer["Service"] = {
          issue: () =>
            Effect.sync(() => {
              issueCalls++;
              return { state: "confirmed", disposition: "interrupted" } as const;
            }),
        };

        const harness = makeIntegrationHarness({
          extraCandidates: () => Ref.get(extraRef),
          providerIssuer,
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const taskStop = yield* ThreadTaskStopService;
          const stopStore = yield* ThreadTaskStopStore;
          const stopWorker = yield* ThreadTaskStopWorker;

          const parentId = ThreadId.make("thread:p2-9-parent");
          const owner = { environmentId: envId, threadId: parentId };
          yield* createThread(parentId);
          yield* sendMessage(parentId, "parent-turn", "start_immediately");
          const parentProj0 = yield* orchestrator.getThreadProjection(parentId);
          const parentRun0 = parentProj0.runs[0]!;
          const parentAttempt0 = parentProj0.attempts.find(
            (a) => a.id === parentRun0.activeAttemptId,
          )!;

          // Helper: create a delegated task whose child turn is genuinely running with a provider turn.
          const spawnRunningDelegate = (suffix: string) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "delegated_task.request",
                createdBy: "agent",
                creationSource: "mcp",
                commandId: CommandId.make(`delegate:p2-9:${suffix}`),
                parentThreadId: parentId,
                parentRunId: parentRun0.id,
                parentNodeId: parentRun0.rootNodeId!,
                task: `Task ${suffix}`,
                title: `Task ${suffix}`,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                completionWake: "always",
              });
              const parentProj = yield* orchestrator.getThreadProjection(parentId);
              const task = parentProj.subagents.at(-1)!;
              const childId = task.childThreadId!;
              const childProj = yield* orchestrator.getThreadProjection(childId);
              const childRun = childProj.runs[0]!;
              const childAttempt = childProj.attempts.find(
                (a) => a.id === childRun.activeAttemptId,
              )!;
              const providerTurnId = ProviderTurnId.make(`pturn:p2-9:${suffix}`);
              const now = yield* DateTime.now;
              while (true) {
                const c = yield* outbox.claimNext({ workerId: `p2-9-setup:${suffix}` });
                if (Option.isNone(c)) break;
                yield* outbox.succeed({ effectId: c.value.id, workerId: `p2-9-setup:${suffix}` });
              }
              const admitted = yield* eventSink.writeIfRunCurrent({
                threadId: childId,
                runId: childRun.id,
                activeAttemptId: childAttempt.id,
                expectedStatus: "starting",
                events: [
                  {
                    id: EventId.make(`p2-9-pturn:${suffix}`),
                    type: "provider-turn.updated",
                    threadId: childId,
                    runId: childRun.id,
                    occurredAt: now,
                    payload: {
                      id: providerTurnId,
                      providerThreadId: childRun.providerThreadId!,
                      nodeId: childRun.rootNodeId!,
                      runAttemptId: childAttempt.id,
                      nativeTurnRef: {
                        driver: ProviderDriverKind.make("codex"),
                        nativeId: `native-turn:${suffix}`,
                        strength: "strong",
                      },
                      ordinal: 1,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  },
                  {
                    id: EventId.make(`p2-9-att:${suffix}`),
                    type: "run-attempt.updated",
                    threadId: childId,
                    runId: childRun.id,
                    occurredAt: now,
                    payload: {
                      ...childAttempt,
                      status: "running",
                      providerTurnId,
                      startedAt: now,
                    },
                  },
                  {
                    id: EventId.make(`p2-9-run:${suffix}`),
                    type: "run.updated",
                    threadId: childId,
                    runId: childRun.id,
                    occurredAt: now,
                    payload: { ...childRun, status: "running", startedAt: now },
                  },
                ],
              });
              assert.isTrue(admitted.committed);

              const regKey = (
                suffix === "A" ? "a" : suffix === "B" ? "b" : suffix === "C" ? "c" : "d"
              ).repeat(64) as ThreadTaskKey;
              const fence = {
                kind: "localDelegate" as const,
                taskId: task.id,
                child: { environmentId: envId, threadId: childId },
                runId: childRun.id,
                messageId: childRun.userMessageId,
                execution: {
                  kind: "provider" as const,
                  handle: {
                    action: "interruptTurn" as const,
                    threadId: childId,
                    providerInstanceId: instanceId,
                    providerSessionId: ProviderSessionId.make(`sess:p2-9:${suffix}`),
                    providerThreadId: childRun.providerThreadId!,
                    runtimeIncarnation: `rt:p2-9:${suffix}`,
                    bindingIncarnation: `bind:p2-9:${suffix}`,
                    registrationKey: regKey,
                    incarnation: `inc:p2-9:${suffix}`,
                    runId: childRun.id,
                    attemptId: childAttempt.id,
                    providerTurnId,
                    nativeThreadId: `nt:p2-9:${suffix}`,
                    nativeTurnId: `native-turn:${suffix}`,
                  },
                },
              };
              const selection = {
                kind: "row" as const,
                action: "interruptDelegatedTurn" as const,
                locator: { kind: "subagent" as const, taskId: task.id },
                expectedGeneration: computeThreadTaskGeneration({
                  destinationEnvironmentId: envId,
                  threadId: parentId,
                  action: "interruptDelegatedTurn",
                  fence,
                }),
              };
              return { task, childId, childRun, regKey, fence, selection };
            });

          const delA = yield* spawnRunningDelegate("A");
          // Complete parent turn 0 so delegated completion wakes would otherwise queue on parent.
          const setupNow = yield* DateTime.now;
          const parentDone = yield* eventSink.writeIfRunCurrent({
            threadId: parentId,
            runId: parentRun0.id,
            activeAttemptId: parentAttempt0.id,
            expectedStatus: "starting",
            events: [
              {
                id: EventId.make("p2-9-parent-att-done"),
                type: "run-attempt.updated",
                threadId: parentId,
                runId: parentRun0.id,
                occurredAt: setupNow,
                payload: {
                  ...parentAttempt0,
                  status: "completed",
                  startedAt: setupNow,
                  completedAt: setupNow,
                },
              },
              {
                id: EventId.make("p2-9-parent-run-done"),
                type: "run.updated",
                threadId: parentId,
                runId: parentRun0.id,
                occurredAt: setupNow,
                payload: {
                  ...parentRun0,
                  status: "completed",
                  startedAt: setupNow,
                  completedAt: setupNow,
                },
              },
            ],
          });
          assert.isTrue(parentDone.committed);

          yield* Ref.set(extraRef, {
            rows: [delA].map((d) => ({
              key: d.regKey,
              kind: "delegate" as const,
              status: "running" as const,
              control: d.selection,
            })),
            candidates: [delA].map((d) => ({
              rowKey: d.regKey,
              owner,
              kind: "row" as const,
              selection: d.selection,
              fence: d.fence,
            })),
          });

          const opA = uuid(2901);
          yield* taskStop.apply({
            owner,
            authority: defaultAuthority,
            request: { threadId: parentId, requestId: opA, selection: delA.selection },
          });
          assert.isTrue(yield* stopWorker.runOnce);
          const storedA = Option.getOrThrow(yield* stopStore.getOperation(opA));
          assert.deepStrictEqual(storedA.targets[0]?.outcome, {
            state: "unsupported",
            reason: "phase_unsupported",
          });
          assert.strictEqual(issueCalls, 0);

          const finishChildRun = (
            childId: ThreadId,
            runId: RunId,
            answerText: string,
            tag: string,
          ) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const proj = yield* orchestrator.getThreadProjection(childId);
              const run = proj.runs.find((r) => r.id === runId)!;
              yield* eventSink.write({
                events: [
                  {
                    id: EventId.make(`p2-9-msg:${tag}`),
                    type: "message.updated",
                    threadId: childId,
                    runId,
                    occurredAt: now,
                    payload: {
                      id: MessageId.make(`msg:p2-9:${tag}`),
                      threadId: childId,
                      runId,
                      nodeId: null,
                      role: "assistant",
                      text: answerText,
                      attachments: [],
                      streaming: false,
                      createdBy: "agent",
                      creationSource: "server",
                      createdAt: now,
                      updatedAt: now,
                    },
                  },
                  {
                    id: EventId.make(`p2-9-done:${tag}`),
                    type: "run.updated",
                    threadId: childId,
                    runId,
                    occurredAt: now,
                    payload: { ...run, status: "completed", completedAt: now },
                  },
                ],
              });
            });

          yield* finishChildRun(delA.childId, delA.childRun.id, "Natural winner", "A");
          yield* orchestrator.recoverDelegatedTasks;
          const taskAfter = (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
            (task) => task.id === delA.task.id,
          );
          assert.strictEqual(taskAfter?.status, "completed");
          assert.strictEqual(taskAfter?.result, "Natural winner");
          assert.isUndefined(taskAfter?.cancelledRunId);
        }).pipe(Effect.scoped, Effect.provide(harness));
      }),
  );

  it.effect(
    "preserves canonical server queue delivery order in aggregate Stop all planning and receipt ordinals across reordered normal rows and a completion wake",
    () =>
      Effect.gen(function* () {
        const workRef = yield* Ref.make<ThreadTaskActiveWork | null>(null);
        const harness = makeIntegrationHarness({});

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const stopStore = yield* ThreadTaskStopStore;
          const authSessions = yield* AuthSessions.AuthSessionRepository;
          const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;

          const tid = ThreadId.make("thread:p3-1-queue-order");
          const owner = { environmentId: envId, threadId: tid };
          yield* createThread(tid);
          yield* sendMessage(tid, "parent-turn-0", "start_immediately");
          const proj0 = yield* orchestrator.getThreadProjection(tid);
          const run0 = proj0.runs[0]!;
          const att0 = proj0.attempts.find((a) => a.id === run0.activeAttemptId)!;

          // Spawn a delegate whose completion will create a genuine delegatedCompletion queued wake.
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("delegate:p3-1"),
            parentThreadId: tid,
            parentRunId: run0.id,
            parentNodeId: run0.rootNodeId!,
            task: "Wake producer",
            title: "Wake producer",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
          });
          const task = (yield* orchestrator.getThreadProjection(tid)).subagents[0]!;
          const childId = task.childThreadId!;
          const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;

          // Complete parent turn 0 and start parent turn 1 (admitted to running so Stop all skips initialStart).
          while (true) {
            const c = yield* outbox.claimNext({ workerId: "p3-1-drain-0" });
            if (Option.isNone(c)) break;
            yield* outbox.succeed({ effectId: c.value.id, workerId: "p3-1-drain-0" });
          }
          const t0 = yield* DateTime.now;
          const done0 = yield* eventSink.writeIfRunCurrent({
            threadId: tid,
            runId: run0.id,
            activeAttemptId: att0.id,
            expectedStatus: "starting",
            events: [
              {
                id: EventId.make("p3-1-att0-done"),
                type: "run-attempt.updated",
                threadId: tid,
                runId: run0.id,
                occurredAt: t0,
                payload: { ...att0, status: "completed", startedAt: t0, completedAt: t0 },
              },
              {
                id: EventId.make("p3-1-run0-done"),
                type: "run.updated",
                threadId: tid,
                runId: run0.id,
                occurredAt: t0,
                payload: { ...run0, status: "completed", startedAt: t0, completedAt: t0 },
              },
            ],
          });
          assert.isTrue(done0.committed);

          yield* sendMessage(tid, "parent-active-1", "start_immediately");
          const proj1 = yield* orchestrator.getThreadProjection(tid);
          const run1 = proj1.runs.find((r) => r.ordinal === 2)!;
          const att1 = proj1.attempts.find((a) => a.id === run1.activeAttemptId)!;
          while (true) {
            const c = yield* outbox.claimNext({ workerId: "p3-1-drain-1" });
            if (Option.isNone(c)) break;
            yield* outbox.succeed({ effectId: c.value.id, workerId: "p3-1-drain-1" });
          }
          const run1Admitted = yield* eventSink.writeIfRunCurrent({
            threadId: tid,
            runId: run1.id,
            activeAttemptId: att1.id,
            expectedStatus: "starting",
            events: [
              {
                id: EventId.make("p3-1-att1-run"),
                type: "run-attempt.updated",
                threadId: tid,
                runId: run1.id,
                occurredAt: t0,
                payload: { ...att1, status: "running", startedAt: t0 },
              },
              {
                id: EventId.make("p3-1-run1-run"),
                type: "run.updated",
                threadId: tid,
                runId: run1.id,
                occurredAt: t0,
                payload: { ...run1, status: "running", startedAt: t0 },
              },
            ],
          });
          assert.isTrue(run1Admitted.committed);

          // Queue 3 normal user messages, then reorder m3 ahead of m1 through the real orchestrator.
          yield* sendMessage(tid, "normal-m1", "queue_after_active");
          yield* sendMessage(tid, "normal-m2", "queue_after_active");
          yield* sendMessage(tid, "normal-m3", "queue_after_active");
          const projBeforeReorder = yield* orchestrator.getThreadProjection(tid);
          const runByText = (text: string) => {
            const msg = projBeforeReorder.messages.find((m) => m.text === text)!;
            return projBeforeReorder.runs.find((r) => r.userMessageId === msg.id)!;
          };
          const m1Run = runByText("normal-m1");
          const m2Run = runByText("normal-m2");
          const m3Run = runByText("normal-m3");
          yield* orchestrator.dispatch({
            type: "queued-run.reorder",
            commandId: CommandId.make("p3-1-reorder-m3-before-m1"),
            threadId: tid,
            runId: m3Run.id,
            beforeRunId: m1Run.id,
          });

          // Complete the delegate to materialize a genuine delegatedCompletion queued wake on parent.
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("p3-1-child-msg"),
                type: "message.updated",
                threadId: childId,
                runId: childRun.id,
                occurredAt: t0,
                payload: {
                  id: MessageId.make("msg:p3-1-child"),
                  threadId: childId,
                  runId: childRun.id,
                  nodeId: null,
                  role: "assistant",
                  text: "Delegate report",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
              {
                id: EventId.make("p3-1-child-done"),
                type: "run.updated",
                threadId: childId,
                runId: childRun.id,
                occurredAt: t0,
                payload: { ...childRun, status: "completed", completedAt: t0 },
              },
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;
          const projAfterRecover = yield* orchestrator.getThreadProjection(tid);
          const delivery = projAfterRecover.runs.find((r) => r.id === run0.id)?.delegatedCompletion
            ?.delivery;
          if (delivery === null || delivery === undefined) {
            return assert.fail("expected delegatedCompletion delivery");
          }
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("p3-1-wake-dispatch"),
            threadId: tid,
            messageId: delivery.messageId,
            text: `Delegated task ${delivery.taskIds.join(", ")} reached a terminal state.`,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: run0.id,
              generation: delivery.generation,
              taskIds: delivery.taskIds,
            },
          });

          // Also add a PR watch with a lexically tiny rowKey so we verify queues still group before watches.
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("p3-1-watch"),
            threadId: tid,
            host: "github.com",
            repository: "pingdotgg/t3code",
            number: 301,
            watching: true,
            link: { url: "https://github.com/pingdotgg/t3code/pull/301", source: "agent" },
          });

          const proj = yield* orchestrator.getThreadProjection(tid);
          const canonicalQueued = QueuedRunOrder.queuedRunsInDeliveryOrder(proj);
          assert.strictEqual(canonicalQueued.length, 4);
          const wakeRun = canonicalQueued.find((r) =>
            QueuedRunOrder.isAutomaticCompletionRun(proj, r),
          );
          assert.isDefined(wakeRun);
          const normalRunsInOrder = canonicalQueued.filter(
            (r) => !QueuedRunOrder.isAutomaticCompletionRun(proj, r),
          );
          assert.deepStrictEqual(
            normalRunsInOrder.map((r) => r.id),
            [m3Run.id, m1Run.id, m2Run.id],
          );

          // Assign opaque rowKeys in STRICTLY REVERSE lexical order of canonical server delivery order.
          const reverseQueueKeys = [
            "f".repeat(64) as ThreadTaskKey,
            "e".repeat(64) as ThreadTaskKey,
            "d".repeat(64) as ThreadTaskKey,
            "c".repeat(64) as ThreadTaskKey,
          ];
          const watchRowKey = "1".repeat(64) as ThreadTaskKey;
          const rows: Array<ThreadTaskActiveWork["rows"][number]> = [];
          const candidates: Array<ThreadTaskCandidate> = [];

          for (const [idx, run] of canonicalQueued.entries()) {
            const rowKey = reverseQueueKeys[idx]!;
            const isWake = QueuedRunOrder.isAutomaticCompletionRun(proj, run);
            const qg = Option.getOrThrow(
              yield* stopStore.getRunQueueGeneration({ threadId: tid, runId: run.id }),
            );
            const origin = isWake ? ("delegatedCompletion" as const) : ("human" as const);
            const fence = {
              kind: "queue" as const,
              runId: run.id,
              messageId: run.userMessageId,
              attemptId: run.activeAttemptId,
              queueGeneration: qg,
              origin,
              held: run.queueHeld === true,
            };
            const selection = {
              kind: "row" as const,
              action: "removeQueued" as const,
              locator: { kind: "run" as const, runId: run.id },
              expectedGeneration: computeThreadTaskGeneration({
                destinationEnvironmentId: envId,
                threadId: tid,
                action: "removeQueued",
                fence,
              }),
            };
            rows.push({
              key: rowKey,
              kind: "queue",
              status: run.queueHeld === true ? "held" : "waiting",
              origin,
              ordinal: run.ordinal,
              ...(run.queuePosition !== undefined ? { queuePosition: run.queuePosition } : {}),
              requestedAt: run.requestedAt,
              control: selection,
            });
            candidates.push({ rowKey, owner, kind: "row", selection, fence });
          }

          const pr = proj.thread.pullRequests![0]!;
          const prKey = { host: pr.host, repository: pr.repository, number: pr.number };
          const watchFence = {
            kind: "watch" as const,
            key: prKey,
            watchGeneration: pr.watch!.watchGeneration!,
          };
          const watchSel = {
            kind: "row" as const,
            action: "unwatch" as const,
            locator: { kind: "watch" as const, ...prKey },
            expectedGeneration: computeThreadTaskGeneration({
              destinationEnvironmentId: envId,
              threadId: tid,
              action: "unwatch",
              fence: watchFence,
            }),
          };
          rows.push({ key: watchRowKey, kind: "watch", control: watchSel });
          candidates.push({
            rowKey: watchRowKey,
            owner,
            kind: "row",
            selection: watchSel,
            fence: watchFence,
          });

          const work: ThreadTaskActiveWork = {
            owner,
            ownerAvailability: "complete",
            sources: [],
            rows,
            candidates,
            backgroundOwners: [],
          };
          yield* Ref.set(workRef, work);

          const plan = planThreadTasksStopAll({ owner, audience: "ordinary", work });
          if (plan.kind !== "ready") return assert.fail("expected ready Stop all plan");
          assert.deepStrictEqual(
            plan.targets.map((t) => t.candidate.rowKey),
            [...reverseQueueKeys, watchRowKey],
          );

          const stopService = yield* Effect.provide(
            ThreadTaskStopService,
            Layer.fresh(layerThreadTaskStopService).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                  Layer.succeed(ThreadTaskStopStore, stopStore),
                  Layer.succeed(AuthSessions.AuthSessionRepository, authSessions),
                  Layer.succeed(TeamHostEnrollments.TeamHostEnrollments, enrollments),
                  ManagedPolicy.layerTest().pipe(Layer.orDie),
                  Layer.succeed(
                    ThreadTasksService,
                    ThreadTasksService.of({
                      readLocal: () => Ref.get(workRef).pipe(Effect.map((w) => w ?? work)),
                      readSnapshot: () => Effect.die("unused"),
                      subscribe: () => Stream.empty,
                    }),
                  ),
                ),
              ),
            ),
          );

          const opId = uuid(3101);
          const applied = yield* stopService.apply({
            owner,
            authority: defaultAuthority,
            request: {
              threadId: tid,
              requestId: opId,
              selection: { kind: "all", actionSetStamp: plan.stopAll.actionSetStamp },
            },
          });
          assert.strictEqual(applied.receipt.totals.confirmed, 5);
          const page = yield* stopService.read({
            owner,
            authority: defaultAuthority,
            request: { threadId: tid, page: { kind: "targets", operationId: opId } },
          });
          if (page.kind !== "targets") return assert.fail("expected targets page");
          assert.deepStrictEqual(
            page.targets.map((t) => ({ ordinal: t.ordinal, rowKey: t.rowKey, action: t.action })),
            [
              ...canonicalQueued.map((run, idx) => ({
                ordinal: idx,
                rowKey: reverseQueueKeys[idx]!,
                action: QueuedRunOrder.isAutomaticCompletionRun(proj, run)
                  ? "removeQueued"
                  : "holdQueued",
              })),
              { ordinal: 4, rowKey: watchRowKey, action: "unwatch" },
            ],
          );

          // Underlying held normal runs keep their reordered canonical delivery order unchanged.
          const projAfter = yield* orchestrator.getThreadProjection(tid);
          assert.deepStrictEqual(
            QueuedRunOrder.queuedRunsInDeliveryOrder(projAfter).map((r) => r.id),
            [m3Run.id, m1Run.id, m2Run.id],
          );
        }).pipe(Effect.provide(harness));
      }),
  );

  // Note: this test runs head code on both sides and proves outbox table isolation on the
  // migration-119 schema (not a cross-version rollback binary proof, which cannot run the
  // baseline commit's migration runner/worker repeatably inside Vitest and stays a release gate).
  it.effect(
    "outbox table isolation: an outbox-only EffectWorker without ThreadTaskStopWorker drains unrelated effects on a migration-119 database and head reopen settles unissued Tasks targets without replay",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wp2a-table-isolation-" });
          const dbFile = path.join(dir, "statev2.sqlite");

          // Phase 1 (migration-119 store + outbox): persist a pending Tasks stop target AND an unrelated outbox effect.
          const newLayer = Layer.mergeAll(ThreadTaskStopStore.layer, EffectOutbox.layer).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: dbFile })),
          );

          const opId = uuid(1601);
          const unrelatedThread = ThreadId.make("thread:isolation-unrelated");
          const unrelatedEffectId = "effect:isolation:title-gen";
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const stopStore = yield* ThreadTaskStopStore;
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            const sql = yield* SqlClient.SqlClient;

            yield* stopStore.insertOperation({
              operationId: opId,
              threadId: unrelatedThread,
              operationKind: "tasks",
              selectionKind: "row",
              requestMethod: "applyThreadTaskAction",
              destinationEnvironmentId: envId,
              principal: "op-main",
              audience: "ordinary",
              canonicalRequestDigest: digest,
              targets: [
                {
                  ordinal: 0,
                  rowKey: rowKeyA,
                  action: "interruptTurn",
                  targetKind: "provider",
                  outcome: { state: "accepted" },
                },
              ],
            });

            yield* outbox.enqueue([
              {
                id: unrelatedEffectId,
                commandId: CommandId.make("cmd:isolation:title"),
                threadId: unrelatedThread,
                request: { type: "thread-title.generate", kind: { type: "regenerate" } },
              },
            ]);

            // Zero Tasks rows exist in the legacy outbox table.
            const outboxRows = yield* sql<{ readonly effect_id: string }>`
              SELECT effect_id FROM orchestration_v2_effect_outbox
            `;
            assert.deepStrictEqual(
              outboxRows.map((r) => r.effect_id),
              [unrelatedEffectId],
            );
          }).pipe(Effect.provide(newLayer));

          // Phase 2 (outbox-only EffectWorker without ThreadTaskStopStore/Worker):
          // drains unrelated general work through the real EffectWorker while leaving Tasks rows inert.
          const executedEffects = yield* Ref.make<ReadonlyArray<string>>([]);
          const outboxOnlyDb = NodeSqliteClient.layer({ filename: dbFile });
          const outboxOnlyOutbox = EffectOutbox.layer.pipe(Layer.provide(outboxOnlyDb));
          const outboxOnlyWorker = Layer.fresh(
            EffectWorker.layerWithOptions({ workerId: "outbox-only-worker" }),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                outboxOnlyOutbox,
                Layer.succeed(
                  EffectWorker.OrchestrationEffectExecutorV2,
                  EffectWorker.OrchestrationEffectExecutorV2.of({
                    execute: (effect) => Ref.update(executedEffects, (ids) => [...ids, effect.id]),
                  }),
                ),
              ),
            ),
          );
          const outboxOnlyLayer = Layer.mergeAll(outboxOnlyDb, outboxOnlyOutbox, outboxOnlyWorker);
          yield* Effect.gen(function* () {
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const sql = yield* SqlClient.SqlClient;

            yield* outbox.reconcileAfterProcessLoss;
            const drained = yield* worker.drain();
            assert.strictEqual(drained, 1);
            assert.deepStrictEqual(yield* Ref.get(executedEffects), [unrelatedEffectId]);
            const effectRow = yield* outbox.get(unrelatedEffectId);
            assert.strictEqual(Option.getOrThrow(effectRow).status, "succeeded");

            // Tasks stop target rows remain untouched at attempt 0.
            const targetRows = yield* sql<{
              readonly operation_id: string;
              readonly phase: string;
              readonly attempt_count: number;
            }>`
              SELECT operation_id, phase, attempt_count
              FROM orchestration_v2_thread_task_stop_targets
              WHERE operation_id = ${opId}
            `;
            assert.deepStrictEqual(targetRows, [
              { operation_id: opId, phase: "pending", attempt_count: 0 },
            ]);
          }).pipe(Effect.provide(outboxOnlyLayer));

          // Phase 3 (reopen with Tasks stop store): ordinary success stays intact and the unissued
          // Tasks target settles as unissued_runtime_lost without replay.
          const reopenLayer = Layer.mergeAll(ThreadTaskStopStore.layer, EffectOutbox.layer).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: dbFile })),
          );
          yield* Effect.gen(function* () {
            const stopStore = yield* ThreadTaskStopStore;
            const outbox = yield* EffectOutbox.EffectOutboxV2;

            const reconciled = yield* stopStore.reconcileAfterProcessLoss();
            assert.deepStrictEqual(reconciled, {
              settledUnissued: 1,
              markedLost: 0,
              requeued: 0,
            });
            assert.isFalse(yield* stopStore.hasWorkForDrain());
            const op = Option.getOrThrow(yield* stopStore.getOperation(opId));
            assert.isTrue(op.operation.settled);
            assert.strictEqual(op.targets[0]?.attemptCount, 0);
            assert.deepStrictEqual(op.targets[0]?.outcome, {
              state: "failed",
              reason: "unissued_runtime_lost",
              retryable: false,
            });
            const effectRow = yield* outbox.get(unrelatedEffectId);
            assert.strictEqual(Option.getOrThrow(effectRow).status, "succeeded");
          }).pipe(Effect.provide(reopenLayer));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});

it.effect("settles expired, disabled and abandoned composer targets without another issue", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const store = yield* ThreadTaskStopStore;
    const operationId = ThreadTaskRequestId.make("91f40000-0000-4000-8000-000000000001");
    yield* store.insertOperation({
      operationId,
      threadId,
      operationKind: "composer",
      selectionKind: "all",
      requestMethod: "composer.stop.send.v3",
      destinationEnvironmentId: envId,
      principal: defaultAuthority.principal,
      audience: "ordinary",
      canonicalRequestDigest: digest,
      targets: Array.from({ length: 4 }, (_, ordinal) => ({
        ordinal,
        rowKey: rowKeyA,
        action: "cancelRemoteDelegateStart" as const,
        targetKind: "composer" as const,
        outcome: { state: "accepted" as const },
        payloadJson: "{}",
      })),
    });
    const sent = Option.getOrThrow(yield* store.claimNextTarget({ workerId: "before-crash" }));
    assert.isTrue(yield* store.markComposerIssueIntent(sent.target));
    assert.isFalse(yield* store.markComposerIssueIntent(sent.target));

    const expired = Option.getOrThrow(
      yield* store.claimNextTarget({
        workerId: "before-crash",
        leaseDurationMs: 1,
      }),
    );
    assert.isTrue(yield* store.markComposerIssueIntent(expired.target));
    const claimedOnly = Option.getOrThrow(
      yield* store.claimNextTarget({ workerId: "before-crash" }),
    );
    assert.equal(claimedOnly.target.ordinal, 2);
    yield* TestClock.adjust(Duration.millis(1));
    assert.isTrue(Option.isNone(yield* store.claimNextTarget({ workerId: "other" })));
    assert.isFalse(
      yield* store.settleComposerTarget(expired.target, {
        state: "confirmed",
        disposition: "removed",
      }),
    );
    const remaining = Option.getOrThrow(yield* store.getOperation(operationId));
    assert.equal(remaining.targets[3]?.phase, "pending");
    assert.isTrue(
      Option.isNone(yield* store.claimNextTarget({ workerId: "gate-off", composer: "disabled" })),
    );
    const disabled = Option.getOrThrow(yield* store.getOperation(operationId));
    assert.deepInclude(disabled.targets[3], {
      phase: "settled",
      attemptCount: 0,
      issuedAt: null,
      outcome: REMOTE_COMPOSER_STOP_UNVERIFIED,
    });
    assert.deepEqual(yield* store.reconcileAfterProcessLoss(), {
      settledUnissued: 2,
      requeued: 0,
      markedLost: 0,
    });
    assert.isTrue(Option.isNone(yield* store.claimNextTarget({ workerId: "after-crash" })));
    const settled = Option.getOrThrow(yield* store.getOperation(operationId));
    assert.isTrue(settled.operation.settled);
    assert.deepEqual(
      settled.targets.map(({ phase, attemptCount, outcome }) => [
        phase,
        attemptCount,
        outcome.state,
      ]),
      [
        ["settled", 1, "failed"],
        ["settled", 1, "failed"],
        ["settled", 1, "failed"],
        ["settled", 0, "failed"],
      ],
    );
  }).pipe(Effect.provide(makeStoreLayer())),
);
