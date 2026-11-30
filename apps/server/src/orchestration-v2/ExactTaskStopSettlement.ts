import type {
  ExactStopAdmission,
  NativeObservation,
  ZeroSend,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import {
  ThreadTaskStopStore,
  type ExactStopClaimHooks,
  type ExactStopClaimReservation,
  type ExactStopTargetKey,
  type ExactStopWrite,
} from "./ThreadTaskStopStore.ts";

const CAPACITY = 256;
const REPLY_DEADLINE_MS = 10_000;
const RETRY_DELAYS_MS = [50, 150, 500, 1_500, 5_000] as const;

const executionFailed = { state: "failed", reason: "execution_failed", retryable: true } as const;

/** The issuer owns the attempt permit. The adapter's observer outlives it after admission. */
export interface ExactStopAttempt {
  readonly admission: ExactStopAdmission;
  readonly admitted: () => boolean;
  readonly close: () => void;
}

/** The worker owns pre-admission exits; the dispatcher owns every provider receipt write. */
export interface ExactStopJob {
  readonly openAttempt: () => ExactStopAttempt;
  /** Close an unadmitted job with a definite outcome, or leave an admitted job armed. */
  readonly finish: (outcome?: ZeroSend) => void;
}

type JobState =
  | { readonly kind: "reserved" | "committing" | "claimed" | "uncertain_claim" }
  | { readonly kind: "zero_send"; readonly write: ExactStopWrite }
  | {
      readonly kind: "admitted";
      deadline: number | undefined;
      retireReply: (() => void) | undefined;
      replied: boolean;
      write: ExactStopWrite;
    };

interface Slot {
  readonly key: ExactStopTargetKey;
  readonly job: ExactStopJob;
  state: JobState;
  written?: ExactStopWrite;
  failures: number;
  due: number;
}

/** One instance per server, shared by the issuing layer, stop worker and shutdown coordinator. */
export class ExactTaskStopSettlement extends Context.Service<
  ExactTaskStopSettlement,
  Omit<ExactStopClaimHooks, "reserve"> & {
    readonly reserve: (
      key: ExactStopTargetKey,
    ) => (ExactStopClaimReservation & ExactStopJob) | undefined;
    readonly claimedJob: (key: ExactStopTargetKey) => ExactStopJob | undefined;
    readonly start: Effect.Effect<void>;
    readonly close: () => void;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ExactTaskStopSettlement") {}

const slotId = ({ operationId, ordinal }: ExactStopTargetKey) =>
  JSON.stringify([operationId, ordinal]);

export const makeExactTaskStopSettlement = Effect.gen(function* () {
  const store = yield* ThreadTaskStopStore;
  const clock = yield* Clock.Clock;
  const scope = yield* Scope.Scope;
  const wake = yield* Queue.sliding<void>(1);
  const drained = yield* Deferred.make<void>();
  const slots = new Map<string, Slot>();
  let started = false;
  let closed = false;
  let replyRetirementFailures = 0;
  let lastHealthLogAt = -Infinity;

  const signal = () => Queue.offerUnsafe(wake, undefined);
  const completeDrain = () => {
    if (closed && slots.size === 0) Deferred.doneUnsafe(drained, Effect.void);
  };
  const release = (slot: Slot) => {
    slots.delete(slotId(slot.key));
    completeDrain();
  };

  const retireReply = (state: Extract<JobState, { kind: "admitted" }>) => {
    const retire = state.retireReply;
    state.retireReply = undefined;
    try {
      retire?.();
    } catch {
      replyRetirementFailures++;
      signal();
    }
  };
  const reportReplyRetirementFailures = Effect.suspend(() => {
    const failures = replyRetirementFailures;
    if (failures === 0) return Effect.void;
    replyRetirementFailures = 0;
    return Effect.logError("thread-task-stop.exact-reply-retirement-failed", { failures });
  }).pipe(Effect.uninterruptible);
  const expireReply = (state: Extract<JobState, { kind: "admitted" }>, now: number) => {
    if (state.deadline === undefined || state.deadline > now) return;
    state.deadline = undefined;
    state.replied = true;
    state.write = { kind: "timeout_unverified" };
    retireReply(state);
  };

  const providerClaimsBlocked = () => {
    if (closed || slots.size >= CAPACITY) return true;
    if (slots.size === 0) return false;
    for (const { state } of slots.values()) {
      if (state.kind === "committing" || state.kind === "uncertain_claim") return true;
    }
    return false;
  };

  const reserve = (key: ExactStopTargetKey) => {
    const id = slotId(key);
    if (providerClaimsBlocked() || slots.has(id)) return undefined;
    const job: ExactStopJob = {
      finish: (outcome = executionFailed) => {
        if (slot.state.kind !== "claimed") return;
        slot.state = { kind: "zero_send", write: { kind: "zero_send", outcome } };
        signal();
      },
      openAttempt: () => {
        let open = true;
        let offered = false;
        let admitted = false;
        const admission: ExactStopAdmission = {
          offer: (enqueue, retirePendingReply) => {
            if (!open || offered || closed || slot.state.kind !== "claimed") return false;
            offered = true;
            if (!enqueue()) return false;
            const deadline = clock.currentTimeMillisUnsafe() + REPLY_DEADLINE_MS;
            admitted = true;
            slot.state = {
              kind: "admitted",
              deadline,
              retireReply: retirePendingReply,
              replied: false,
              write: { kind: "awaiting_provider" },
            };
            signal();
            return true;
          },
          observe: (event: NativeObservation) => {
            const state = slot.state;
            if (!admitted || state.kind !== "admitted") return;
            if (state.write.kind === "ended" || state.write.kind === "original_runtime_lost")
              return;
            if (event.kind === "terminal" || event.kind === "lost") {
              state.write =
                event.kind === "terminal"
                  ? { kind: "ended", status: event.status }
                  : { kind: "original_runtime_lost" };
              state.deadline = undefined;
              retireReply(state);
            } else {
              expireReply(state, clock.currentTimeMillisUnsafe());
              if (!state.replied) {
                state.replied = true;
                if (event.kind === "ack") state.deadline = undefined;
                retireReply(state);
              }
            }
            signal();
          },
        };
        return {
          admission,
          admitted: () => admitted,
          close: () => {
            open = false;
          },
        };
      },
    };
    const slot: Slot = { key, job, state: { kind: "reserved" }, failures: 0, due: 0 };
    slots.set(id, slot);
    const reservationPending = () =>
      (slot.state.kind === "reserved" || slot.state.kind === "committing") &&
      slots.get(id) === slot;

    return {
      ...job,
      rollback: () => {
        if (reservationPending()) release(slot);
      },
      beginCommit: () => {
        if (reservationPending()) slot.state = { kind: "committing" };
      },
      committed: () => {
        if (reservationPending()) slot.state = { kind: "claimed" };
      },
      uncertain: () => {
        if (!reservationPending()) return;
        slot.state = { kind: "uncertain_claim" };
        slot.due = clock.currentTimeMillisUnsafe() + RETRY_DELAYS_MS[0];
        signal();
      },
    };
  };

  // Dispatcher iterations share the scheduler's span and isolate failures per slot.
  const retry = Effect.fnUntraced(function* (slot: Slot) {
    const now = clock.currentTimeMillisUnsafe();
    const delayIndex = Math.min(slot.failures, RETRY_DELAYS_MS.length - 1);
    slot.due = now + RETRY_DELAYS_MS[delayIndex]!;
    slot.failures++;
    if (slot.failures >= RETRY_DELAYS_MS.length && now - lastHealthLogAt >= 5_000) {
      lastHealthLogAt = now;
      yield* Effect.logError("thread-task-stop.exact-settlement-retrying", {
        activeSlots: slots.size,
        failures: slot.failures,
      });
    }
  });

  const wait = (nextAt: number) =>
    nextAt === Infinity
      ? Queue.take(wake)
      : Queue.take(wake).pipe(
          Effect.timeoutOption(Math.max(0, nextAt - clock.currentTimeMillisUnsafe())),
          Effect.asVoid,
        );

  // Keep pending-reply retirement on the clock even while the one durable write is blocked.
  const replyDeadlines = Effect.forever(
    Effect.suspend(() => {
      const now = clock.currentTimeMillisUnsafe();
      let nextAt = Infinity;
      for (const { state } of slots.values()) {
        if (state.kind !== "admitted") continue;
        expireReply(state, now);
        nextAt = Math.min(nextAt, state.deadline ?? Infinity);
      }
      return reportReplyRetirementFailures.pipe(Effect.andThen(wait(nextAt)));
    }),
  );
  const withReplyDeadlines = <A>(persist: Effect.Effect<A>) =>
    Effect.raceFirst(persist, replyDeadlines).pipe(Effect.ensuring(Effect.sync(signal)));

  const run = Effect.forever(
    Effect.gen(function* () {
      let nextAt = Infinity;
      for (const slot of Array.from(slots.values())) {
        const now = clock.currentTimeMillisUnsafe();
        const state = slot.state;
        if (state.kind === "admitted") {
          expireReply(state, now);
          nextAt = Math.min(nextAt, state.deadline ?? Infinity);
        }

        if (state.kind === "uncertain_claim") {
          if (slot.due > now) {
            nextAt = Math.min(nextAt, slot.due);
            continue;
          }
          const result = yield* withReplyDeadlines(Effect.exit(store.readExactClaim(slot.key)));
          if (Exit.isFailure(result)) {
            yield* retry(slot);
            nextAt = Math.min(nextAt, slot.due);
            continue;
          }
          const recovered = result.value;
          if (
            Option.isSome(recovered) &&
            (recovered.value.phase === "claimed" || recovered.value.phase === "issued") &&
            recovered.value.outcomeState === "accepted"
          ) {
            slot.state = { kind: "claimed" };
            slot.failures = 0;
            slot.due = 0;
            slot.job.finish();
          } else {
            release(slot);
          }
          yield* store.notifyAvailable;
          continue;
        }

        if (state.kind !== "admitted" && state.kind !== "zero_send") continue;
        const write = state.write;
        if (write === slot.written) continue;
        if (slot.due > now) {
          nextAt = Math.min(nextAt, slot.due);
          continue;
        }
        const result = yield* withReplyDeadlines(
          Effect.exit(store.writeExactOutcome({ ...slot.key, write })),
        );
        if (Exit.isFailure(result)) {
          yield* retry(slot);
          nextAt = Math.min(nextAt, slot.due);
          continue;
        }
        slot.written = write;
        slot.failures = 0;
        slot.due = 0;
        if (
          write.kind === "ended" ||
          write.kind === "original_runtime_lost" ||
          write.kind === "zero_send"
        ) {
          release(slot);
          yield* store.notifyAvailable;
        }
      }

      yield* reportReplyRetirementFailures;
      yield* wait(nextAt);
    }),
  ).pipe(Effect.withSpan("ExactTaskStopSettlement.dispatch"));

  const start = Effect.suspend(() => {
    if (started || slots.size === 0) return Effect.void;
    started = true;
    return run.pipe(Effect.interruptible, Effect.forkIn(scope), Effect.asVoid);
  });

  return ExactTaskStopSettlement.of({
    reserve,
    providerClaimsBlocked,
    activeKeys: () => Array.from(slots.values(), (slot) => slot.key),
    claimedJob: (key) => slots.get(slotId(key))?.job,
    start,
    close: () => {
      closed = true;
      completeDrain();
    },
    drain: Deferred.await(drained).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.asVoid,
      Effect.interruptible,
    ),
  });
});
