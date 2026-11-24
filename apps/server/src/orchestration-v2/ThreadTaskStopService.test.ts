import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  THREAD_TASKS_MAX_FRAME_BYTES,
  ThreadId,
  ThreadTaskGeneration,
  ThreadTaskKey,
  ThreadTaskRequestId,
  ThreadTaskStopPageV1,
  threadTasksJsonBytes,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import { runMigrations } from "../persistence/Migrations.ts";
import {
  ThreadTaskStopStore,
  isTerminalThreadTaskOutcome,
  summarizeThreadTaskOperation,
} from "./ThreadTaskStopStore.ts";

const makeStoreLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  return Layer.provideMerge(ThreadTaskStopStore.layer, sqlite);
};

const envId = EnvironmentId.make("env-local");
const threadId = ThreadId.make("thread-stop-store");
const rowKeyA = "a".repeat(64) as ThreadTaskKey;
const rowKeyB = "b".repeat(64) as ThreadTaskKey;
const genA = "1".repeat(64) as ThreadTaskGeneration;
const digest = "f".repeat(64);
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as ThreadTaskRequestId;
const encodePage = Schema.encodeSync(ThreadTaskStopPageV1);

describe("ThreadTaskStopStore", () => {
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

        assert.isTrue(yield* store.markIssued({ operationId: op1, ordinal: 0, workerId: "w-1" }));

        // Terminal evidence arrives before acceptance return.
        const evidenceResult = yield* store.recordOutcome({
          operationId: op1,
          ordinal: 0,
          outcome: { state: "confirmed", disposition: "interrupted" },
          source: "evidence",
        });
        assert.isTrue(evidenceResult.updated);
        assert.isTrue(isTerminalThreadTaskOutcome(evidenceResult.currentOutcome));

        // Late acceptance cannot overwrite terminal evidence.
        const lateAcceptance = yield* store.recordOutcome({
          operationId: op1,
          ordinal: 0,
          outcome: {
            state: "outstanding",
            reason: "awaiting_provider",
            canSend: false,
            canSettle: true,
          },
          source: "acceptance",
        });
        assert.isFalse(lateAcceptance.updated);
        assert.deepStrictEqual(lateAcceptance.currentOutcome, {
          state: "confirmed",
          disposition: "interrupted",
        });

        // Follower settled automatically with the leader's evidence.
        const loadedFollower = yield* store.getOperation(op2);
        if (Option.isNone(loadedFollower)) return assert.fail("expected follower");
        assert.isTrue(loadedFollower.value.operation.settled);
        assert.deepStrictEqual(loadedFollower.value.targets[0]?.outcome, {
          state: "confirmed",
          disposition: "interrupted",
        });
      }).pipe(Effect.provide(makeStoreLayer())),
  );

  it.effect(
    "filters hidden Team Host schedules before counting/paging and honors 20-entry and 12 KiB budgets",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* ThreadTaskStopStore;

        // Schedule-only operation is visible to ordinary operators but hidden from Team Host.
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

        const teamRecent = yield* store.readRecentSummaries({
          threadId,
          audience: "trusted-operator",
        });
        assert.strictEqual(teamRecent.length, 20);
        assert.isFalse(teamRecent.some((s) => s.operationId === schedOp));

        const teamSchedErr = yield* store
          .readPage({
            threadId,
            audience: "trusted-operator",
            page: { kind: "targets", operationId: schedOp },
          })
          .pipe(Effect.flip);
        assert.strictEqual(teamSchedErr.reason, "receipt_not_found");

        const page1 = yield* store.readPage({
          threadId,
          audience: "trusted-operator",
          page: { kind: "history" },
        });
        if (page1.kind !== "history") return assert.fail("expected history page");
        assert.strictEqual(page1.receipts.length, 20);
        assert.isDefined(page1.cursor);
        assert.isAtMost(threadTasksJsonBytes(encodePage(page1)), THREAD_TASKS_MAX_FRAME_BYTES);

        const page2 = yield* store.readPage({
          threadId,
          audience: "trusted-operator",
          page: { kind: "history", cursor: page1.cursor },
        });
        if (page2.kind !== "history") return assert.fail("expected history page");
        assert.strictEqual(page2.receipts.length, 5);
        assert.isUndefined(page2.cursor);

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
    "reconciles process loss distinctly across pending, claimed, issued, and peer kinds",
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
            {
              ordinal: 0,
              rowKey: rowKeyA,
              action: "interruptTurn",
              targetKind: "provider",
              outcome: { state: "accepted" },
            },
            {
              ordinal: 1,
              rowKey: rowKeyB,
              action: "forceStop",
              targetKind: "force",
              outcome: { state: "accepted" },
            },
            {
              ordinal: 2,
              rowKey: rowKeyA,
              action: "cancelDelegateStart",
              targetKind: "local_delegate",
              outcome: { state: "accepted" },
            },
            {
              ordinal: 3,
              rowKey: rowKeyB,
              action: "interruptRemoteDelegatedTurn",
              targetKind: "remote_delegate",
              outcome: { state: "accepted" },
            },
          ],
        });

        // Claim ordinal 0 (provider) -> mark issued; claim ordinal 1 (force) -> leave claimed;
        // claim ordinal 2 (local_delegate) -> leave claimed; leave ordinal 3 pending.
        // Actually let's test unissued provider too by claiming 1,2,3 in order? Wait: order is 0,1,2,3.
        const c0 = yield* store.claimNextTarget({ workerId: "old" });
        if (Option.isNone(c0)) return assert.fail("expected c0");
        assert.strictEqual(c0.value.target.ordinal, 0);
        assert.isTrue(yield* store.markIssued({ operationId: op, ordinal: 0, workerId: "old" }));

        const c1 = yield* store.claimNextTarget({ workerId: "old" });
        if (Option.isNone(c1)) return assert.fail("expected c1");
        assert.strictEqual(c1.value.target.ordinal, 1);

        const c2 = yield* store.claimNextTarget({ workerId: "old" });
        if (Option.isNone(c2)) return assert.fail("expected c2");
        assert.strictEqual(c2.value.target.ordinal, 2);

        const c3 = yield* store.claimNextTarget({ workerId: "old" });
        if (Option.isNone(c3)) return assert.fail("expected c3");
        assert.strictEqual(c3.value.target.ordinal, 3);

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
          settledUnissued: 1,
          markedLost: 2,
          requeued: 2,
        });

        const afterOp = yield* store.getOperation(op);
        if (Option.isNone(afterOp)) return assert.fail("expected op");
        assert.deepStrictEqual(afterOp.value.targets[0]?.outcome, {
          state: "outstanding",
          reason: "original_runtime_lost",
          canSend: false,
          canSettle: false,
        });
        assert.deepStrictEqual(afterOp.value.targets[1]?.outcome, {
          state: "outstanding",
          reason: "original_runtime_lost",
          canSend: false,
          canSettle: false,
        });
        assert.strictEqual(afterOp.value.targets[2]?.phase, "pending");
        assert.strictEqual(afterOp.value.targets[3]?.phase, "pending");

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
});
