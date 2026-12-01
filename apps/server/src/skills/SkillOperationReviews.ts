// @effect-diagnostics-next-line nodeBuiltinImport:off -- Random 32-hex review identifiers.
import * as NodeCrypto from "node:crypto";

import type { AuthEnvironmentScope, AuthSessionId, EnvironmentId } from "@t3tools/contracts";
import {
  SkillOperationReviewId,
  type SkillOperationClass,
  type SkillOperationRequestId,
  type SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import type { TeamHostProfile } from "@t3tools/contracts/teamHostAccess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export const SKILL_REVIEW_TTL_MS = 5 * 60 * 1000;
export const SKILL_REVIEW_MAX_PER_SESSION = 8;
export const SKILL_REVIEW_MAX_TOTAL = 128;
export const SKILL_REVIEW_MAX_EVIDENCE_BYTES = 32 * 1024;
const TTL_NANOS = BigInt(SKILL_REVIEW_TTL_MS) * 1_000_000n;
const MAX_RETAINED_INACTIVE = 256;

export type SkillReviewGenerationBinding = {
  readonly generationId: string;
  readonly expiresAt: number;
  readonly isCurrent: () => boolean;
};
export type SkillOperationReviewEvidence = {
  readonly targetIdentity: SkillOperationTargetIdentity;
  readonly version: string;
  readonly metadata?: Schema.Json;
};
export type SkillOperationReviewContext = {
  readonly environmentId: EnvironmentId;
  readonly sessionId: AuthSessionId;
  readonly authority: "ordinary" | "peer-link" | TeamHostProfile;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly operationClass: SkillOperationClass;
};
export type SkillOperationReviewIssueInput = SkillOperationReviewContext & {
  readonly action: string;
  readonly evidence: SkillOperationReviewEvidence;
  readonly sourceGeneration?: SkillReviewGenerationBinding | null;
};
export type SkillOperationReview = Omit<SkillOperationReviewIssueInput, "sourceGeneration"> & {
  readonly reviewId: SkillOperationReviewId;
  readonly sourceGenerationId: string | null;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly claimedByRequestId: SkillOperationRequestId | null;
};
export type ClaimedSkillOperationReview = SkillOperationReview & {
  readonly claimedByRequestId: SkillOperationRequestId;
};

/** @public Consumed by S2-C when the operation handlers land. */
export class SkillOperationReviewIssueError extends Schema.TaggedError<
  SkillOperationReviewIssueError,
  { readonly brand: unique symbol }
>()("SkillOperationReviewIssueError", {
  reason: Schema.Literals([
    "session-capacity",
    "total-capacity",
    "invalid-evidence",
    "expired",
    "generation-ended",
  ]),
}) {
  override get message() {
    return `Could not issue the skill operation review (${this.reason}).`;
  }
}
/** @public Consumed by S2-C when the operation handlers land. */
export class SkillOperationReviewError extends Schema.TaggedError<
  SkillOperationReviewError,
  { readonly brand: unique symbol }
>()("SkillOperationReviewError", {
  reason: Schema.Literals(["unknown", "expired", "consumed", "generation-ended", "mismatch"]),
}) {
  override get message() {
    return `The skill operation review cannot be used (${this.reason}).`;
  }
}
/** @public Consumed by S2-C when the operation handlers land. */
export class SkillOperationReviews extends Context.Service<
  SkillOperationReviews,
  {
    readonly issue: (
      input: SkillOperationReviewIssueInput,
    ) => Effect.Effect<SkillOperationReview, SkillOperationReviewIssueError>;
    readonly peek: (
      reviewId: SkillOperationReviewId,
      context: SkillOperationReviewContext,
    ) => Effect.Effect<SkillOperationReview, SkillOperationReviewError>;
    readonly claim: (
      reviewId: SkillOperationReviewId,
      requestId: SkillOperationRequestId,
      context: SkillOperationReviewContext,
    ) => Effect.Effect<ClaimedSkillOperationReview, SkillOperationReviewError>;
    readonly release: (sessionId: AuthSessionId) => Effect.Effect<void>;
  }
>()("t3/skills/SkillOperationReviews") {}

type StoredReview = {
  readonly view: SkillOperationReview;
  readonly monotonicExpiresAt: bigint;
  sourceGeneration: SkillReviewGenerationBinding | null;
  deadReason: "expired" | "generation-ended" | null;
  claimed: ClaimedSkillOperationReview | null;
};

const normScopes = (s: ReadonlyArray<AuthEnvironmentScope>) =>
  Object.freeze([...new Set(s)].toSorted());
const isPlainJson = (v: unknown, d = 0): boolean => {
  if (d > 8) return false;
  if (v === null || typeof v === "boolean" || typeof v === "string") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v !== "object" || ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return false;
  const p: unknown = Object.getPrototypeOf(v);
  return (
    (Array.isArray(v) || p === Object.prototype || p === null) &&
    Object.values(v).every((x) => isPlainJson(x, d + 1))
  );
};
const freezeTree = <T>(v: T): T => {
  if (typeof v === "object" && v !== null) Object.values(Object.freeze(v)).forEach(freezeTree);
  return v;
};
const safeCurrent = (b: SkillReviewGenerationBinding) => {
  try {
    return b.isCurrent() === true;
  } catch {
    return false;
  }
};
const failIssue = (reason: SkillOperationReviewIssueError["reason"]) =>
  new SkillOperationReviewIssueError({ reason });

function sanitizeEvidence(ev: SkillOperationReviewEvidence): SkillOperationReviewEvidence | null {
  if (!ev.targetIdentity || !ev.version || (ev.metadata !== undefined && !isPlainJson(ev.metadata)))
    return null;
  const payload =
    ev.metadata === undefined
      ? { targetIdentity: ev.targetIdentity, version: ev.version }
      : { targetIdentity: ev.targetIdentity, version: ev.version, metadata: ev.metadata };
  const json = JSON.stringify(payload);
  return Buffer.byteLength(json, "utf8") > SKILL_REVIEW_MAX_EVIDENCE_BYTES
    ? null
    : freezeTree(JSON.parse(json) as SkillOperationReviewEvidence);
}
function matches(v: SkillOperationReview, ctx: SkillOperationReviewContext): boolean {
  if (
    v.environmentId !== ctx.environmentId ||
    v.sessionId !== ctx.sessionId ||
    v.authority !== ctx.authority ||
    v.operationClass !== ctx.operationClass
  )
    return false;
  const actual = normScopes(ctx.scopes);
  return v.scopes.length === actual.length && v.scopes.every((s, i) => s === actual[i]);
}
function lifetimeStatus(e: StoredReview, mono: bigint, epochMs: number) {
  if (e.deadReason !== null) return e.deadReason;
  const src = e.sourceGeneration;
  const reason =
    mono >= e.monotonicExpiresAt || (src !== null && epochMs >= src.expiresAt)
      ? ("expired" as const)
      : src !== null && !safeCurrent(src)
        ? ("generation-ended" as const)
        : null;
  if (reason !== null) {
    e.deadReason = reason;
    e.sourceGeneration = null;
  }
  return reason;
}

const make = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const reviews = new Map<SkillOperationReviewId, StoredReview>();
  const lookup = Effect.fnUntraced(function* (
    reviewId: SkillOperationReviewId,
    ctx: SkillOperationReviewContext,
    requestId?: SkillOperationRequestId,
  ) {
    const entry = reviews.get(reviewId);
    if (!entry) return yield* new SkillOperationReviewError({ reason: "unknown" });
    if (!matches(entry.view, ctx))
      return yield* new SkillOperationReviewError({ reason: "mismatch" });
    if (entry.claimed !== null && entry.claimed.claimedByRequestId !== requestId)
      return yield* new SkillOperationReviewError({ reason: "consumed" });
    const dead = lifetimeStatus(
      entry,
      clock.monotonicTimeNanosUnsafe(),
      clock.currentTimeMillisUnsafe(),
    );
    return dead === null ? entry : yield* new SkillOperationReviewError({ reason: dead });
  });

  return SkillOperationReviews.of({
    issue: Effect.fn("SkillOperationReviews.issue")(function* (input) {
      const evidence = sanitizeEvidence(input.evidence);
      if (!evidence || !input.action) return yield* failIssue("invalid-evidence");
      const src = input.sourceGeneration ? Object.freeze({ ...input.sourceGeneration }) : null;
      const mono = clock.monotonicTimeNanosUnsafe();
      const epochMs = clock.currentTimeMillisUnsafe();
      if (src && epochMs >= src.expiresAt) return yield* failIssue("expired");
      if (src && !safeCurrent(src)) return yield* failIssue("generation-ended");
      let liveSession = 0;
      let liveTotal = 0;
      const inactive: Array<SkillOperationReviewId> = [];
      for (const [id, entry] of reviews) {
        if (entry.claimed !== null || lifetimeStatus(entry, mono, epochMs) !== null)
          inactive.push(id);
        else {
          liveTotal += 1;
          if (entry.view.sessionId === input.sessionId) liveSession += 1;
        }
      }
      if (liveSession >= SKILL_REVIEW_MAX_PER_SESSION) return yield* failIssue("session-capacity");
      if (liveTotal >= SKILL_REVIEW_MAX_TOTAL) return yield* failIssue("total-capacity");
      let reviewId = SkillOperationReviewId.make(NodeCrypto.randomBytes(16).toString("hex"));
      while (reviews.has(reviewId))
        reviewId = SkillOperationReviewId.make(NodeCrypto.randomBytes(16).toString("hex"));
      const { environmentId, sessionId, authority, operationClass, action } = input;
      const ttlEnd = epochMs + SKILL_REVIEW_TTL_MS;
      const view: SkillOperationReview = Object.freeze({
        reviewId,
        environmentId,
        sessionId,
        authority,
        scopes: normScopes(input.scopes),
        operationClass,
        action,
        evidence,
        sourceGenerationId: src?.generationId ?? null,
        issuedAt: epochMs,
        expiresAt: src ? Math.min(ttlEnd, src.expiresAt) : ttlEnd,
        claimedByRequestId: null,
      });
      reviews.set(reviewId, {
        view,
        monotonicExpiresAt: mono + TTL_NANOS,
        sourceGeneration: src,
        deadReason: null,
        claimed: null,
      });
      for (let i = 0; i < inactive.length - MAX_RETAINED_INACTIVE; i += 1)
        reviews.delete(inactive[i]!);
      return view;
    }),
    peek: Effect.fn("SkillOperationReviews.peek")(function* (reviewId, context) {
      return (yield* lookup(reviewId, context)).view;
    }),
    claim: Effect.fn("SkillOperationReviews.claim")(function* (reviewId, requestId, context) {
      const e = yield* lookup(reviewId, context, requestId);
      return (e.claimed ??= Object.freeze({ ...e.view, claimedByRequestId: requestId }));
    }),
    release: Effect.fn("SkillOperationReviews.release")((sessionId) =>
      Effect.sync(() => {
        for (const [id, entry] of reviews)
          if (entry.view.sessionId === sessionId) reviews.delete(id);
      }),
    ),
  });
});
/** @public Consumed by S2-C when the operation handlers land. */
export const layer = Layer.effect(SkillOperationReviews, make);
