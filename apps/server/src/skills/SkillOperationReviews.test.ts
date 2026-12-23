import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import {
  SKILL_OPERATION_RESULT_MAX_BYTES,
  SkillOperationPreviewResult,
  SkillOperationRequestId,
  SkillOperationReviewId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Reviews from "./SkillOperationReviews.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const SESSION_A = AuthSessionId.make("session-a");
const SESSION_B = AuthSessionId.make("session-b");
const isWirePreview = Schema.is(SkillOperationPreviewResult);
const TARGET = SkillOperationTargetIdentity.make("skill:v1:target-a");
const REQ_1 = SkillOperationRequestId.make("request-1");
const REQ_2 = SkillOperationRequestId.make("request-2");
const FULL_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthFilesystemReadScope,
];

const baseContext = (
  overrides: Partial<Reviews.SkillOperationReviewContext> = {},
): Reviews.SkillOperationReviewContext => ({
  environmentId: ENV_A,
  sessionId: SESSION_A,
  authority: "ordinary",
  scopes: FULL_SCOPES,
  operationClass: "filesystem-and-library",
  ...overrides,
});

const baseIssue = (
  overrides: Partial<Reviews.SkillOperationReviewIssueInput> = {},
): Reviews.SkillOperationReviewIssueInput => ({
  ...baseContext(),
  action: "install-copy",
  evidence: {
    targetIdentity: TARGET,
    version: "v1",
    metadata: { leaf: "demo-skill", files: 2 },
  },
  ...overrides,
});

const withReviews = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(Layer.fresh(Reviews.layer)));

it.effect("issues random 32-hex ids, normalizes scopes, and isolates evidence from mutation", () =>
  withReviews(
    Effect.gen(function* () {
      const store = yield* Reviews.SkillOperationReviews;
      const mutableMeta: { leaf: string; tags: Array<string> } = {
        leaf: "demo",
        tags: ["a", "b"],
      };
      const first = yield* store.issue(
        baseIssue({
          scopes: [
            AuthFilesystemWriteScope,
            AuthFilesystemReadScope,
            AuthFilesystemWriteScope,
            AuthOrchestrationReadScope,
          ],
          evidence: { targetIdentity: TARGET, version: "rev-1", metadata: mutableMeta },
        }),
      );
      const second = yield* store.issue(baseIssue());

      assert.match(first.reviewId, /^[0-9a-f]{32}$/);
      assert.match(second.reviewId, /^[0-9a-f]{32}$/);
      assert.notStrictEqual(first.reviewId, second.reviewId);
      assert.deepStrictEqual(first.scopes, [
        AuthFilesystemReadScope,
        AuthFilesystemWriteScope,
        AuthOrchestrationReadScope,
      ]);

      // Mutating caller input does not alter stored review evidence.
      mutableMeta.leaf = "tampered";
      mutableMeta.tags.push("c");
      const peeked = yield* store.peek(
        first.reviewId,
        baseContext({
          scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope, AuthFilesystemWriteScope],
        }),
      );
      assert.deepStrictEqual(peeked.evidence.metadata, { leaf: "demo", tags: ["a", "b"] });
    }),
  ),
);

it.effect("expires after five monotonic minutes even if the wall clock moves backwards", () =>
  Effect.gen(function* () {
    let wallMs = 1_000_000;
    let monoNs = 5_000_000_000n;
    const baseClock = yield* Clock.Clock;
    const manualClock: Clock.Clock = {
      ...baseClock,
      currentTimeMillisUnsafe: () => wallMs,
      currentTimeMillis: Effect.sync(() => wallMs),
      currentTimeNanosUnsafe: () => BigInt(wallMs) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(wallMs) * 1_000_000n),
      monotonicTimeNanosUnsafe: () => monoNs,
      monotonicTimeNanos: Effect.sync(() => monoNs),
    };

    yield* Effect.gen(function* () {
      const store = yield* Reviews.SkillOperationReviews;
      const review = yield* store.issue(baseIssue());
      assert.strictEqual(review.issuedAt, 1_000_000);
      assert.strictEqual(review.expiresAt, 1_000_000 + Reviews.SKILL_REVIEW_TTL_MS);

      // Roll the wall clock backwards while advancing monotonic time just short of five minutes.
      wallMs = 500_000;
      monoNs += BigInt(Reviews.SKILL_REVIEW_TTL_MS - 1) * 1_000_000n;
      const stillLive = yield* store.peek(review.reviewId, baseContext());
      assert.strictEqual(stillLive.reviewId, review.reviewId);

      // One more monotonic millisecond crosses five minutes despite the earlier wall clock.
      monoNs += 1_000_000n;
      const expired = yield* Effect.flip(store.peek(review.reviewId, baseContext()));
      assert.strictEqual(expired.reason, "expired");
      const claimExpired = yield* Effect.flip(store.claim(review.reviewId, REQ_1, baseContext()));
      assert.strictEqual(claimExpired.reason, "expired");
    }).pipe(
      Effect.provide(Layer.fresh(Reviews.layer)),
      Effect.provideService(Clock.Clock, manualClock),
    );
  }),
);

it.effect("expires at the earlier of five minutes and the source generation absolute expiry", () =>
  withReviews(
    Effect.gen(function* () {
      const store = yield* Reviews.SkillOperationReviews;
      const start = yield* Clock.currentTimeMillis;

      // Case 1: source generation expires at 60s (< 5 min).
      const shorter = yield* store.issue(
        baseIssue({
          sourceGeneration: {
            generationId: "a".repeat(32),
            expiresAt: start + 60_000,
            isCurrent: () => true,
          },
        }),
      );
      assert.strictEqual(shorter.expiresAt, start + 60_000);
      assert.strictEqual(shorter.sourceGenerationId, "a".repeat(32));

      // Case 2: source generation expires at 10 min (> 5 min), so the five-minute cap wins.
      const longer = yield* store.issue(
        baseIssue({
          sourceGeneration: {
            generationId: "b".repeat(32),
            expiresAt: start + 10 * 60_000,
            isCurrent: () => true,
          },
        }),
      );
      assert.strictEqual(longer.expiresAt, start + Reviews.SKILL_REVIEW_TTL_MS);

      yield* TestClock.adjust(Duration.millis(59_999));
      assert.strictEqual(
        (yield* store.peek(shorter.reviewId, baseContext())).reviewId,
        shorter.reviewId,
      );

      yield* TestClock.adjust(Duration.millis(1));
      assert.strictEqual(
        (yield* Effect.flip(store.peek(shorter.reviewId, baseContext()))).reason,
        "expired",
      );
      assert.strictEqual(
        (yield* Effect.flip(store.claim(shorter.reviewId, REQ_1, baseContext()))).reason,
        "expired",
      );
      assert.strictEqual(
        (yield* store.peek(longer.reviewId, baseContext())).reviewId,
        longer.reviewId,
      );

      // Advance to the five-minute mark: longer expires even though its generation still has five minutes left.
      yield* TestClock.adjust(Duration.millis(Reviews.SKILL_REVIEW_TTL_MS - 60_000 - 1));
      assert.strictEqual(
        (yield* store.peek(longer.reviewId, baseContext())).reviewId,
        longer.reviewId,
      );
      yield* TestClock.adjust(Duration.millis(1));
      assert.strictEqual(
        (yield* Effect.flip(store.peek(longer.reviewId, baseContext()))).reason,
        "expired",
      );

      // Issuing from an already-expired or ended generation is refused up front.
      const now = yield* Clock.currentTimeMillis;
      assert.strictEqual(
        (yield* Effect.flip(
          store.issue(
            baseIssue({
              sourceGeneration: {
                generationId: "c".repeat(32),
                expiresAt: now,
                isCurrent: () => true,
              },
            }),
          ),
        )).reason,
        "expired",
      );
      assert.strictEqual(
        (yield* Effect.flip(
          store.issue(
            baseIssue({
              sourceGeneration: {
                generationId: "d".repeat(32),
                expiresAt: now + 60_000,
                isCurrent: () => false,
              },
            }),
          ),
        )).reason,
        "generation-ended",
      );
    }),
  ),
);

it.effect("ends immediately on generation eviction or release and never revives", () =>
  withReviews(
    Effect.gen(function* () {
      const store = yield* Reviews.SkillOperationReviews;
      const now = yield* Clock.currentTimeMillis;
      let current = true;
      const review = yield* store.issue(
        baseIssue({
          sourceGeneration: {
            generationId: "e".repeat(32),
            expiresAt: now + 60_000,
            isCurrent: () => current,
          },
        }),
      );
      assert.strictEqual(
        (yield* store.peek(review.reviewId, baseContext())).reviewId,
        review.reviewId,
      );

      current = false;
      assert.strictEqual(
        (yield* Effect.flip(store.peek(review.reviewId, baseContext()))).reason,
        "generation-ended",
      );
      assert.strictEqual(
        (yield* Effect.flip(store.claim(review.reviewId, REQ_1, baseContext()))).reason,
        "generation-ended",
      );

      // Even if a buggy predicate flipped back to true, the ended review never becomes valid again.
      current = true;
      assert.strictEqual(
        (yield* Effect.flip(store.peek(review.reviewId, baseContext()))).reason,
        "generation-ended",
      );

      // Claimed review drops its ended generation binding on the next sweep without keeping it referenced.
      let claimedAlive = true;
      let predicateCalls = 0;
      const claimedReview = yield* store.issue(
        baseIssue({
          sourceGeneration: {
            generationId: "1".repeat(32),
            expiresAt: now + 60_000,
            isCurrent: () => {
              predicateCalls += 1;
              return claimedAlive;
            },
          },
        }),
      );
      yield* store.claim(claimedReview.reviewId, REQ_1, baseContext());
      const callsAfterClaim = predicateCalls;
      claimedAlive = false;
      yield* store.issue(baseIssue());
      assert.strictEqual(predicateCalls, callsAfterClaim + 1);
      yield* store.issue(baseIssue());
      assert.strictEqual(predicateCalls, callsAfterClaim + 1);
      assert.strictEqual(
        (yield* Effect.flip(store.claim(claimedReview.reviewId, REQ_1, baseContext()))).reason,
        "generation-ended",
      );
      assert.strictEqual(predicateCalls, callsAfterClaim + 1);
    }),
  ),
);

it.effect(
  "returns identical mismatch refusals across session, scope, class, environment, and authority without leaking state",
  () =>
    withReviews(
      Effect.gen(function* () {
        const store = yield* Reviews.SkillOperationReviews;
        const now = yield* Clock.currentTimeMillis;
        let current = true;
        const review = yield* store.issue(
          baseIssue({
            scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
            sourceGeneration: {
              generationId: "f".repeat(32),
              expiresAt: now + 60_000,
              isCurrent: () => current,
            },
          }),
        );
        const ownerCtx = baseContext({
          scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
        });
        const mismatchedContexts = [
          baseContext({ sessionId: SESSION_B, scopes: ownerCtx.scopes }),
          baseContext({ scopes: [AuthOrchestrationReadScope] }), // narrowed
          baseContext({ scopes: FULL_SCOPES }), // widened
          baseContext({ operationClass: "filesystem", scopes: ownerCtx.scopes }),
          baseContext({ environmentId: ENV_B, scopes: ownerCtx.scopes }),
          baseContext({ authority: "peer-link", scopes: ownerCtx.scopes }),
        ];

        const assertIdenticalMismatch = Effect.fnUntraced(function* () {
          const messages = new Set<string>();
          for (const ctx of mismatchedContexts) {
            const peekErr = yield* Effect.flip(store.peek(review.reviewId, ctx));
            const claimErr = yield* Effect.flip(store.claim(review.reviewId, REQ_1, ctx));
            assert.strictEqual(peekErr.reason, "mismatch");
            assert.strictEqual(claimErr.reason, "mismatch");
            messages.add(peekErr.message);
            messages.add(claimErr.message);
          }
          assert.strictEqual(messages.size, 1);
        });

        // While live: every mismatched field yields the exact same refusal.
        yield* assertIdenticalMismatch();

        // After consumed: mismatched callers still only see mismatch, never consumed.
        yield* store.claim(review.reviewId, REQ_1, ownerCtx);
        yield* assertIdenticalMismatch();

        // After generation ends & expires: mismatched callers still only see mismatch.
        current = false;
        yield* TestClock.adjust(Duration.millis(60_000));
        yield* assertIdenticalMismatch();

        // Unknown review id returns unknown.
        assert.strictEqual(
          (yield* Effect.flip(store.peek(SkillOperationReviewId.make("0".repeat(32)), ownerCtx)))
            .reason,
          "unknown",
        );
      }),
    ),
);

it.effect("detaches only the exact held review and keeps it through inactive pruning (R-99j)", () =>
  withReviews(
    Effect.gen(function* () {
      const store = yield* Reviews.SkillOperationReviews;
      const now = yield* Clock.currentTimeMillis;
      const review = yield* store.issue(
        baseIssue({
          sourceGeneration: {
            generationId: "exact-generation",
            expiresAt: now + 60_000,
            isCurrent: () => true,
          },
        }),
      );
      const unused = yield* store.issue(baseIssue());
      assert.isUndefined(store.hold({ ...review }));
      const releaseHold = store.hold(review);
      assert.isDefined(releaseHold);
      if (releaseHold === undefined) throw new Error("Missing exact review hold");
      assert.strictEqual(yield* store.peek(review.reviewId, baseContext()), review);
      yield* store.release(SESSION_A);
      for (const id of [review.reviewId, unused.reviewId]) {
        assert.strictEqual((yield* Effect.flip(store.peek(id, baseContext()))).reason, "unknown");
      }
      const claimed = yield* store.claim(review.reviewId, REQ_1, baseContext(), releaseHold);
      for (let i = 0; i <= 256; i += 1) {
        const fresh = yield* store.issue(baseIssue());
        yield* store.claim(fresh.reviewId, REQ_2, baseContext());
      }
      const reconnect = yield* store.issue(baseIssue());
      for (let i = 1; i < Reviews.SKILL_REVIEW_MAX_PER_SESSION; i += 1) {
        yield* store.issue(baseIssue());
      }
      assert.strictEqual((yield* Effect.flip(store.issue(baseIssue()))).reason, "session-capacity");
      assert.strictEqual(
        yield* store.claim(review.reviewId, REQ_1, baseContext(), releaseHold),
        claimed,
      );
      assert.strictEqual(
        (yield* Effect.flip(store.claim(review.reviewId, REQ_2, baseContext(), releaseHold)))
          .reason,
        "consumed",
      );
      releaseHold();
      releaseHold();
      assert.strictEqual(
        (yield* Effect.flip(store.claim(review.reviewId, REQ_1, baseContext(), releaseHold)))
          .reason,
        "unknown",
      );
      assert.strictEqual(yield* store.peek(reconnect.reviewId, baseContext()), reconnect);
    }),
  ),
);

it.effect(
  "supports R-29 peek before busy refusal, atomic single-use claim bound to request id, and permanent session release",
  () =>
    withReviews(
      Effect.gen(function* () {
        const store = yield* Reviews.SkillOperationReviews;
        const review = yield* store.issue(baseIssue());

        // R-29: peek does not spend, so a refused admission ("busy") leaves the review claimable.
        let executorBusy = true;
        const attemptApply = (requestId: SkillOperationRequestId) =>
          Effect.gen(function* () {
            yield* store.peek(review.reviewId, baseContext());
            if (executorBusy) return "busy" as const;
            return yield* store.claim(review.reviewId, requestId, baseContext());
          });

        assert.strictEqual(yield* attemptApply(REQ_1), "busy");
        assert.strictEqual(
          (yield* store.peek(review.reviewId, baseContext())).claimedByRequestId,
          null,
        );

        executorBusy = false;
        const claimed = yield* attemptApply(REQ_1);
        assert.notStrictEqual(claimed, "busy");
        if (claimed !== "busy") {
          assert.strictEqual(claimed.claimedByRequestId, REQ_1);
        }

        // Same request id answers the same claimed review; another request id or peek sees consumed.
        const replayClaim = yield* store.claim(review.reviewId, REQ_1, baseContext());
        assert.deepStrictEqual(replayClaim, claimed);
        assert.strictEqual(
          (yield* Effect.flip(store.claim(review.reviewId, REQ_2, baseContext()))).reason,
          "consumed",
        );
        assert.strictEqual(
          (yield* Effect.flip(store.peek(review.reviewId, baseContext()))).reason,
          "consumed",
        );

        // Concurrent claims with distinct request ids under tight scheduler yields settle atomically:
        // exactly one owner with its own request id, the other consumed.
        for (const opBudget of [2, 1]) {
          const raced = yield* store.issue(baseIssue());
          const outcomes = yield* Effect.all(
            [
              Effect.result(store.claim(raced.reviewId, REQ_1, baseContext())).pipe(
                Effect.map((result) => ({ requestId: REQ_1, result })),
              ),
              Effect.result(store.claim(raced.reviewId, REQ_2, baseContext())).pipe(
                Effect.map((result) => ({ requestId: REQ_2, result })),
              ),
            ],
            { concurrency: 2 },
          ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, opBudget));
          const successes = outcomes.filter((o) => o.result._tag === "Success");
          const failures = outcomes.filter((o) => o.result._tag === "Failure");
          assert.lengthOf(successes, 1);
          assert.lengthOf(failures, 1);
          if (successes[0]!.result._tag === "Success") {
            assert.strictEqual(
              successes[0]!.result.success.claimedByRequestId,
              successes[0]!.requestId,
            );
          }
          if (failures[0]!.result._tag === "Failure") {
            assert.strictEqual(failures[0]!.result.failure.reason, "consumed");
          }
        }

        // Concurrent session release triggered on claim's generation check (armed after issue)
        // completes before the predicate returns and causes claim to settle with unknown.
        const now = yield* Clock.currentTimeMillis;
        const checked = yield* Deferred.make<void>();
        let armed = false;
        let released = false;
        let releasedBeforeReturn = false;
        const guarded = yield* store.issue(
          baseIssue({
            sourceGeneration: {
              generationId: "9".repeat(32),
              expiresAt: now + 60_000,
              isCurrent: () => {
                if (armed) {
                  armed = false;
                  Deferred.doneUnsafe(checked, Exit.void);
                  releasedBeforeReturn = released;
                }
                return true;
              },
            },
          }),
        );
        armed = true;
        const releaseFiber = yield* Effect.forkChild(
          Effect.gen(function* () {
            yield* Deferred.await(checked);
            yield* store.release(SESSION_A);
            released = true;
          }),
          { startImmediately: true },
        );
        assert.isUndefined(releaseFiber.pollUnsafe());
        const claimErr = yield* Effect.flip(store.claim(guarded.reviewId, REQ_1, baseContext()));
        yield* Fiber.join(releaseFiber);
        assert.isTrue(releasedBeforeReturn);
        assert.strictEqual(claimErr.reason, "unknown");
        assert.strictEqual(
          (yield* Effect.flip(store.peek(guarded.reviewId, baseContext()))).reason,
          "unknown",
        );

        // Releasing a session permanently drops its reviews without touching another session.
        const sessionAReview = yield* store.issue(baseIssue({ sessionId: SESSION_A }));
        const sessionBReview = yield* store.issue(baseIssue({ sessionId: SESSION_B }));
        yield* store.release(SESSION_A);
        assert.strictEqual(
          (yield* Effect.flip(store.peek(sessionAReview.reviewId, baseContext()))).reason,
          "unknown",
        );
        assert.strictEqual(
          (yield* Effect.flip(store.claim(sessionAReview.reviewId, REQ_1, baseContext()))).reason,
          "unknown",
        );
        assert.strictEqual(
          (yield* store.peek(sessionBReview.reviewId, baseContext({ sessionId: SESSION_B })))
            .reviewId,
          sessionBReview.reviewId,
        );
      }),
    ),
);

it.effect(
  "enforces per-session (8) and total (128) live capacity without evicting live reviews",
  () =>
    withReviews(
      Effect.gen(function* () {
        const store = yield* Reviews.SkillOperationReviews;
        const firstSessionIds: Array<SkillOperationReviewId> = [];
        for (let i = 0; i < Reviews.SKILL_REVIEW_MAX_PER_SESSION; i += 1) {
          const issued = yield* store.issue(baseIssue());
          firstSessionIds.push(issued.reviewId);
        }

        // 9th review for the same session is refused and evicts nothing.
        assert.strictEqual(
          (yield* Effect.flip(store.issue(baseIssue()))).reason,
          "session-capacity",
        );
        for (const id of firstSessionIds) {
          assert.strictEqual((yield* store.peek(id, baseContext())).reviewId, id);
        }

        // Fill remaining global capacity across additional sessions up to SKILL_REVIEW_MAX_TOTAL (128).
        const extraSessions =
          Reviews.SKILL_REVIEW_MAX_TOTAL / Reviews.SKILL_REVIEW_MAX_PER_SESSION - 1;
        const otherSessions = Array.from({ length: extraSessions }, (_, i) =>
          AuthSessionId.make(`cap-session-${i}`),
        );
        for (const sessionId of otherSessions) {
          for (let j = 0; j < Reviews.SKILL_REVIEW_MAX_PER_SESSION; j += 1) {
            yield* store.issue(baseIssue({ sessionId }));
          }
        }

        // 129th live review on a fresh session is refused with total-capacity and evicts nothing.
        const overflowSession = AuthSessionId.make("overflow-session");
        assert.strictEqual(
          (yield* Effect.flip(store.issue(baseIssue({ sessionId: overflowSession })))).reason,
          "total-capacity",
        );
        assert.strictEqual(
          (yield* store.peek(firstSessionIds[0]!, baseContext())).reviewId,
          firstSessionIds[0],
        );

        // Claiming one review frees a slot in both its session and the total budget.
        yield* store.claim(firstSessionIds[0]!, REQ_1, baseContext());
        const replacement = yield* store.issue(baseIssue({ sessionId: overflowSession }));
        assert.strictEqual(replacement.sessionId, overflowSession);
      }),
    ),
);

it.effect(
  "checks the complete encoded preview with the issued token before using a review slot",
  () =>
    withReviews(
      Effect.gen(function* () {
        const store = yield* Reviews.SkillOperationReviews;
        const expiresAt = 12_345;
        const issue = baseIssue({
          operationClass: "filesystem",
          sourceGeneration: { generationId: "budget-test", expiresAt, isCurrent: () => true },
        });
        type Ready = Extract<SkillOperationPreviewResult, { kind: "ready" }>;
        type Token = Pick<Ready, "reviewId" | "expiresAt">;
        const target = {
          targetIdentity: SkillOperationTargetIdentity.make("skill:v1:" + "a".repeat(64)),
          label: "Copy",
          path: "/checkout/.agents/skills/copy",
          before: { entryKind: "absent", treeFingerprint: null },
          after: { entryKind: "directory", treeFingerprint: null },
          gitEffect: "stageable-copy",
          inverse: { available: true },
        } as const;
        const candidate = (token: Token, lastPath: string): Ready => ({
          reviewId: token.reviewId,
          expiresAt: token.expiresAt,
          kind: "ready",
          action: { kind: "install-copy" },
          operationClass: "filesystem",
          direction: "forward",
          readiness: [],
          undo: target.inverse,
          targets: [
            {
              ...target,
              after: {
                ...target.after,
                files: Array.from({ length: 64 }, (_, i) => ({
                  relativePath:
                    i === 63 ? lastPath : ("é".repeat(127) + "/").repeat(15) + "a".repeat(215),
                  bytes: 1,
                  executable: false,
                })),
              },
            },
          ],
        });
        const placeholder = { reviewId: SkillOperationReviewId.make("0".repeat(32)), expiresAt };
        const bytes = (a: Ready) => Buffer.byteLength(JSON.stringify(a));
        const pad = SKILL_OPERATION_RESULT_MAX_BYTES - bytes(candidate(placeholder, "a")) + 1;
        const filled =
          ("é".repeat(127) + "/").repeat(Math.floor((pad - 1) / 255)) +
          "a".repeat(((pad - 1) % 255) + 1);
        assert.strictEqual(bytes(candidate(placeholder, filled)), SKILL_OPERATION_RESULT_MAX_BYTES);

        let rejectedId: SkillOperationReviewId | undefined;
        const rejected = yield* Effect.result(
          store.issue({
            ...issue,
            preview: ({ reviewId, expiresAt }: Token) => {
              rejectedId = reviewId;
              return candidate({ reviewId, expiresAt }, filled + "a");
            },
          }),
        );
        assert.strictEqual(rejected._tag, "Failure");
        if (rejected._tag === "Failure")
          assert.strictEqual(rejected.failure.reason, "preview-too-large");
        assert.isDefined(rejectedId);
        assert.strictEqual((yield* Effect.flip(store.peek(rejectedId!, issue))).reason, "unknown");

        let closing = false;
        let closedId: SkillOperationReviewId | undefined;
        const closed = yield* Effect.result(
          store.issue({
            ...issue,
            canIssue: () => !closing,
            preview: (token: Token) => {
              closedId = token.reviewId;
              closing = true;
              return candidate(token, filled);
            },
          }),
        );
        assert.strictEqual(
          closed._tag === "Failure" && closed.failure.reason,
          "placement-unavailable",
        );
        assert.isDefined(closedId);
        assert.strictEqual((yield* Effect.flip(store.peek(closedId!, issue))).reason, "unknown");

        let checked: Ready | undefined;
        const accepted = yield* store.issue({
          ...issue,
          preview: ({ reviewId, expiresAt }: Token) =>
            (checked = candidate({ reviewId, expiresAt }, filled)),
        });
        assert.strictEqual(accepted.expiresAt, expiresAt);
        assert.strictEqual(
          (yield* store.peek(accepted.reviewId, issue)).reviewId,
          accepted.reviewId,
        );
        assert.deepStrictEqual(checked, candidate(accepted, filled));
        assert.isTrue(isWirePreview(checked));
        for (let i = 1; i < Reviews.SKILL_REVIEW_MAX_PER_SESSION; i += 1) {
          yield* store.issue(issue);
        }
        assert.strictEqual((yield* Effect.flip(store.issue(issue))).reason, "session-capacity");
      }),
    ),
);

it.effect("rejects tree bytes and oversized evidence", () =>
  withReviews(
    Effect.gen(function* () {
      const store = yield* Reviews.SkillOperationReviews;
      const reject = (input: Reviews.SkillOperationReviewIssueInput) =>
        Effect.flip(store.issue(input)).pipe(
          Effect.tap((err) =>
            Effect.sync(() => assert.strictEqual(err.reason, "invalid-evidence")),
          ),
        );

      yield* reject(
        baseIssue({
          evidence: {
            targetIdentity: TARGET,
            version: "v1",
            metadata: { bytes: new Uint8Array([1, 2, 3]) as unknown as string },
          },
        }),
      );
      yield* reject(
        baseIssue({
          evidence: {
            targetIdentity: TARGET,
            version: "v1",
            metadata: { buf: new ArrayBuffer(8) as unknown as string },
          },
        }),
      );
      yield* reject(
        baseIssue({
          evidence: {
            targetIdentity: TARGET,
            version: "v1",
            metadata: { blob: "x".repeat(Reviews.SKILL_REVIEW_MAX_EVIDENCE_BYTES + 1) },
          },
        }),
      );
      yield* reject(baseIssue({ action: "" }));
      yield* reject(baseIssue({ action: "a".repeat(Reviews.SKILL_REVIEW_MAX_EVIDENCE_BYTES + 1) }));
      yield* reject(
        baseIssue({
          action: "a".repeat(20 * 1024),
          evidence: {
            targetIdentity: TARGET,
            version: "v1",
            metadata: { blob: "x".repeat(16 * 1024) },
          },
        }),
      );
    }),
  ),
);

it.effect("keeps review lifetime independent of SkillOperationJournal retention", () =>
  Effect.gen(function* () {
    const { stateDir, dbPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(stateDir, { recursive: true });
    const database = Layer.effectDiscard(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* runMigrations();
      }),
    ).pipe(
      Layer.provideMerge(
        NodeSqliteClient.layer({ filename: dbPath, writerWorker: false, readerWorker: false }),
      ),
    );
    const layer = Layer.mergeAll(
      Journal.layer.pipe(Layer.provide(database)),
      Layer.fresh(Reviews.layer),
    );

    yield* Effect.gen(function* () {
      const journal = yield* Journal.SkillOperationJournal;
      const store = yield* Reviews.SkillOperationReviews;

      // Issue a review and create a journal entry, then evict that journal entry past the 100-row cap.
      const review = yield* store.issue(baseIssue());
      const firstRow = yield* journal.reserve({
        issuerSessionId: SESSION_A,
        requestId: REQ_1,
        targetIdentity: TARGET,
        kind: "install-copy",
        preconditionDigest: "a".repeat(64),
        plan: { reviewId: review.reviewId },
        steps: [{ preimage: "absent", postimage: "copy", undo: null }],
      });
      yield* journal.finish(firstRow.operation.opId, "conflict");
      yield* TestClock.adjust(Duration.millis(1_000));
      for (let i = 0; i < 105; i += 1) {
        const { operation } = yield* journal.reserve({
          issuerSessionId: SESSION_A,
          requestId: SkillOperationRequestId.make(`evict-req-${i}`),
          targetIdentity: TARGET,
          kind: "install-copy",
          preconditionDigest: "b".repeat(64),
          plan: { index: i },
          steps: [{ preimage: "absent", postimage: "copy", undo: null }],
        });
        yield* journal.finish(operation.opId, "conflict");
      }

      // First journal row was evicted by retention, yet the live review is still valid.
      assert.isUndefined(yield* journal.findByRequest(SESSION_A, REQ_1));
      assert.strictEqual(
        (yield* store.peek(review.reviewId, baseContext())).reviewId,
        review.reviewId,
      );

      // Conversely, a retained journal row never extends a review past five minutes.
      const retainedReq = SkillOperationRequestId.make("retained-req");
      const retainedReview = yield* store.issue(baseIssue());
      const retainedRow = yield* journal.reserve({
        issuerSessionId: SESSION_A,
        requestId: retainedReq,
        targetIdentity: TARGET,
        kind: "install-copy",
        preconditionDigest: "c".repeat(64),
        plan: { reviewId: retainedReview.reviewId },
        steps: [{ preimage: "absent", postimage: "copy", undo: null }],
      });
      yield* journal.finish(retainedRow.operation.opId, "conflict");

      yield* TestClock.adjust(Duration.millis(Reviews.SKILL_REVIEW_TTL_MS));
      assert.isDefined(yield* journal.findByRequest(SESSION_A, retainedReq));
      assert.strictEqual(
        (yield* Effect.flip(store.peek(retainedReview.reviewId, baseContext()))).reason,
        "expired",
      );
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(
      Layer.provideMerge(
        ServerConfig.layerTest("/fixture", { prefix: "t3-skill-reviews-journal-" }),
        NodeServices.layer,
      ),
    ),
  ),
);
