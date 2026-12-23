import { assert, it } from "@effect/vitest";
import { ThreadTaskRequestId, ThreadTasksError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { makeExactTaskStopSettlement } from "./ExactTaskStopSettlement.ts";
import { ThreadTaskStopStore, type ExactStopWrite } from "./ThreadTaskStopStore.ts";

const key = (id: number) => ({
  operationId: ThreadTaskRequestId.make(
    `00000000-0000-4000-8000-${id.toString().padStart(12, "0")}`,
  ),
  ordinal: 0,
});
const fail = new ThreadTasksError({ reason: "unavailable" });

it.effect(
  "retains the first terminal proof through prolonged write failure and frees only on commit",
  () =>
    Effect.gen(function* () {
      const writes = yield* Queue.unbounded<ExactStopWrite>();
      const commit = yield* Deferred.make<void>();
      let remainingFailures = 7;
      const settlement = yield* makeExactTaskStopSettlement.pipe(
        Effect.provide(
          Layer.mock(ThreadTaskStopStore)({
            writeExactOutcome: (input) =>
              Queue.offer(writes, input.write).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    input.operationId !== key(1).operationId
                      ? Effect.void
                      : remainingFailures-- > 0
                        ? Effect.fail(fail)
                        : Deferred.await(commit),
                  ),
                ),
              ),
            notifyAvailable: Effect.void,
          }),
        ),
      );
      const first = settlement.reserve(key(1))!;
      first.committed();
      const attempt = first.openAttempt();
      assert.isTrue(attempt.admission.offer(() => true));
      attempt.admission.observe({ kind: "terminal", status: "interrupted" });
      attempt.admission.observe({ kind: "lost" });
      yield* settlement.start;
      const ended = { kind: "ended", status: "interrupted" } as const;
      assert.deepEqual(yield* Queue.take(writes), ended);

      const second = settlement.reserve(key(2))!;
      second.committed();
      second.finish({ state: "refused", reason: "thread_deleted" });
      assert.deepEqual(yield* Queue.take(writes), {
        kind: "zero_send",
        outcome: { state: "refused", reason: "thread_deleted" },
      });

      for (const delay of [50, 150, 500, 1500, 5000, 5000, 5000]) {
        yield* TestClock.adjust(delay);
        assert.deepEqual(yield* Queue.take(writes), ended);
      }
      assert.deepEqual(settlement.activeKeys(), [key(1)]);
      settlement.close();
      yield* Deferred.succeed(commit, undefined);
      yield* settlement.drain;
      assert.deepEqual(settlement.activeKeys(), []);
    }),
);

it.effect(
  "retires the reply at the deadline after rejection and accepts late terminal evidence",
  () =>
    Effect.gen(function* () {
      const writes = yield* Queue.unbounded<ExactStopWrite>();
      const settlement = yield* makeExactTaskStopSettlement.pipe(
        Effect.provide(
          Layer.mock(ThreadTaskStopStore)({
            writeExactOutcome: ({ write }) => Queue.offer(writes, write).pipe(Effect.asVoid),
            notifyAvailable: Effect.void,
          }),
        ),
      );
      const reservation = settlement.reserve(key(3))!;
      reservation.committed();
      const attempt = reservation.openAttempt();
      let retirements = 0;
      assert.isTrue(
        attempt.admission.offer(
          () => true,
          () => retirements++,
        ),
      );
      yield* settlement.start;
      assert.deepEqual(yield* Queue.take(writes), { kind: "awaiting_provider" });

      yield* TestClock.adjust(9000);
      attempt.admission.observe({ kind: "rejected" });
      assert.equal(retirements, 1);
      yield* TestClock.adjust(1000);
      assert.deepEqual(yield* Queue.take(writes), { kind: "timeout_unverified" });

      attempt.admission.observe({ kind: "ack" });
      attempt.admission.observe({ kind: "terminal", status: "completed" });
      assert.deepEqual(yield* Queue.take(writes), { kind: "ended", status: "completed" });
      assert.equal(retirements, 1);
    }),
);

it.effect("ignores repeated and stale reservation hooks without blocking provider claims", () =>
  Effect.gen(function* () {
    const settlement = yield* makeExactTaskStopSettlement.pipe(
      Effect.provide(Layer.mock(ThreadTaskStopStore)({})),
    );
    const rolledBack = settlement.reserve(key(4))!;
    rolledBack.beginCommit();
    rolledBack.beginCommit();
    assert.isTrue(settlement.providerClaimsBlocked());
    rolledBack.rollback();
    assert.isFalse(settlement.providerClaimsBlocked());

    const replacement = settlement.reserve(key(4))!;
    assert.isDefined(replacement);
    rolledBack.uncertain();
    rolledBack.rollback();
    assert.deepEqual(settlement.activeKeys(), [key(4)]);
    assert.isFalse(settlement.providerClaimsBlocked());

    replacement.beginCommit();
    replacement.beginCommit();
    replacement.committed();
    assert.isFalse(settlement.providerClaimsBlocked());
    replacement.rollback();
    assert.deepEqual(settlement.activeKeys(), [key(4)]);
  }),
);

it.effect.each([
  ["pending from committing", "pending", "accepted", true, [50]],
  ["pending from reserved", "pending", "accepted", false, [50]],
  ["already settled", "settled", "ended", true, [50]],
  ["already outstanding", "issued", "outstanding", true, [50]],
  ["outstanding after busy reads", "issued", "outstanding", true, [50, 50, 150, 500]],
] as const)(
  "pauses provider claims during recovery of %s without rewriting the receipt",
  ([, phase, outcomeState, beginCommit, delays]) =>
    Effect.gen(function* () {
      const notify = yield* Deferred.make<void>();
      const reads = yield* Queue.unbounded<ReturnType<typeof key>>();
      let attempts = 0;
      let writes = 0;
      const settlement = yield* makeExactTaskStopSettlement.pipe(
        Effect.provide(
          Layer.mock(ThreadTaskStopStore)({
            readExactClaim: (target) =>
              Queue.offer(reads, target).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    ++attempts < delays.length
                      ? Effect.fail(fail)
                      : Effect.succeedSome({ phase, outcomeState }),
                  ),
                ),
              ),
            writeExactOutcome: () =>
              Effect.sync(() => {
                writes++;
              }),
            notifyAvailable: Deferred.succeed(notify, undefined).pipe(Effect.asVoid),
          }),
        ),
      );
      const reservation = settlement.reserve(key(4))!;
      if (beginCommit) reservation.beginCommit();
      reservation.uncertain();
      yield* settlement.start;
      for (const delay of delays) {
        yield* TestClock.adjust(delay - 1);
        assert.deepEqual(yield* Queue.clear(reads), []);
        assert.isFalse(yield* Deferred.isDone(notify));
        assert.isTrue(settlement.providerClaimsBlocked());
        assert.isUndefined(settlement.reserve(key(2)));
        yield* TestClock.adjust(1);
        assert.deepEqual(yield* Queue.clear(reads), [key(4)]);
      }
      assert.isTrue(yield* Deferred.isDone(notify));
      assert.equal(writes, 0);
      assert.isFalse(settlement.providerClaimsBlocked());
      assert.deepEqual(settlement.activeKeys(), []);
      const next = settlement.reserve(key(2))!;
      next.beginCommit();
      assert.isTrue(settlement.providerClaimsBlocked());
      next.rollback();
      assert.isFalse(settlement.providerClaimsBlocked());
    }),
);

it.effect.each(["ack", "silence"] as const)("keeps the observation arm after %s", (reply) =>
  Effect.gen(function* () {
    const writes = yield* Queue.unbounded<ExactStopWrite>();
    const settlement = yield* makeExactTaskStopSettlement.pipe(
      Effect.provide(
        Layer.mock(ThreadTaskStopStore)({
          writeExactOutcome: ({ write }) => Queue.offer(writes, write).pipe(Effect.asVoid),
          notifyAvailable: Effect.void,
        }),
      ),
    );
    const reservation = settlement.reserve(key(6))!;
    reservation.committed();
    const attempt = reservation.openAttempt();
    let retirements = 0;
    assert.isTrue(
      attempt.admission.offer(
        () => true,
        () => retirements++,
      ),
    );
    yield* settlement.start;
    assert.deepEqual(yield* Queue.take(writes), { kind: "awaiting_provider" });
    if (reply === "ack") attempt.admission.observe({ kind: "ack" });
    yield* TestClock.adjust(10_000);
    if (reply === "silence") {
      assert.deepEqual(yield* Queue.take(writes), { kind: "timeout_unverified" });
      attempt.admission.observe({ kind: "rejected" });
    }
    assert.deepEqual(yield* Queue.clear(writes), []);
    assert.equal(retirements, 1);
    attempt.admission.observe({ kind: "lost" });
    attempt.admission.observe({ kind: "terminal", status: "completed" });
    assert.deepEqual(yield* Queue.take(writes), { kind: "original_runtime_lost" });
    assert.equal(retirements, 1);
  }),
);

it.effect("counts reserved, armed and write-pending slots toward admission capacity", () =>
  Effect.gen(function* () {
    const writing = yield* Deferred.make<void>();
    const commit = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    const settlement = yield* makeExactTaskStopSettlement.pipe(
      Effect.provide(
        Layer.mock(ThreadTaskStopStore)({
          writeExactOutcome: ({ write }) =>
            write.kind === "zero_send"
              ? Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(commit)))
              : Effect.void,
          notifyAvailable: Deferred.succeed(released, undefined).pipe(Effect.asVoid),
        }),
      ),
    );
    const armed = settlement.reserve(key(7))!;
    armed.committed();
    const attempt = armed.openAttempt();
    assert.isTrue(attempt.admission.offer(() => true));
    attempt.admission.observe({ kind: "ack" });
    const failed = settlement.reserve(key(8))!;
    failed.committed();
    failed.finish();
    yield* settlement.start;
    yield* Deferred.await(writing);

    for (let id = 9; id < 263; id++) assert.isDefined(settlement.reserve(key(id)));
    assert.equal(settlement.activeKeys().length, 256);
    assert.isTrue(settlement.providerClaimsBlocked());
    assert.isUndefined(settlement.reserve(key(263)));
    yield* Deferred.succeed(commit, undefined);
    yield* Deferred.await(released);
    assert.isDefined(settlement.reserve(key(263)));
    assert.equal(settlement.activeKeys().length, 256);
  }),
);

it.effect.each(["returns", "throws"] as const)(
  "retires the unanswered protocol reply while a receipt write is blocked and cleanup %s",
  (cleanup) =>
    Effect.gen(function* () {
      const logs: unknown[] = [];
      yield* Effect.gen(function* () {
        const writes = yield* Queue.unbounded<ExactStopWrite>();
        const commit = yield* Deferred.make<void>();
        const retirement = yield* Deferred.make<void>();
        const settlement = yield* makeExactTaskStopSettlement.pipe(
          Effect.provide(
            Layer.mock(ThreadTaskStopStore)({
              writeExactOutcome: ({ write }) =>
                Queue.offer(writes, write).pipe(
                  Effect.andThen(
                    write.kind === "awaiting_provider" ? Deferred.await(commit) : Effect.void,
                  ),
                ),
              notifyAvailable: Effect.void,
            }),
          ),
        );
        const reservation = settlement.reserve(key(5))!;
        reservation.committed();
        const attempt = reservation.openAttempt();
        assert.isTrue(
          attempt.admission.offer(
            () => true,
            () => {
              Deferred.doneUnsafe(retirement, Effect.void);
              if (cleanup === "throws") throw new Error("test reply cleanup failed");
            },
          ),
        );
        yield* settlement.start;
        assert.deepEqual(yield* Queue.take(writes), { kind: "awaiting_provider" });
        yield* TestClock.adjust(10_000);
        yield* Deferred.await(retirement);
        assert.deepEqual(yield* Queue.clear(writes), []);

        const other = settlement.reserve(key(6))!;
        other.committed();
        other.finish({ state: "refused", reason: "thread_deleted" });
        yield* Deferred.succeed(commit, undefined);
        yield* TestClock.adjust(0);
        assert.deepEqual(yield* Queue.clear(writes), [
          { kind: "timeout_unverified" },
          { kind: "zero_send", outcome: { state: "refused", reason: "thread_deleted" } },
        ]);
        assert.deepEqual(
          logs.filter(
            (message) =>
              Array.isArray(message) &&
              message[0] === "thread-task-stop.exact-reply-retirement-failed",
          ),
          cleanup === "throws"
            ? [["thread-task-stop.exact-reply-retirement-failed", { failures: 1 }]]
            : [],
        );
      }).pipe(
        Effect.provide(
          Logger.layer(
            [
              Logger.make(({ message }) => {
                logs.push(message);
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      );
    }),
);
