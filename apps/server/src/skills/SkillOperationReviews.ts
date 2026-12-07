// @effect-diagnostics-next-line nodeBuiltinImport:off -- Random 32-hex review identifiers.
import * as NodeCrypto from "node:crypto";

import type { AuthEnvironmentScope, AuthSessionId, EnvironmentId } from "@t3tools/contracts";
import {
  SkillOperationReviewId,
  type SkillOperationClass,
  type SkillOperationRequestId,
  type SkillOperationTargetIdentity,
  type SkillPlacementSourceWitness,
} from "@t3tools/contracts/skillOperations";
import type { TeamHostProfile } from "@t3tools/contracts/teamHostAccess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { isValidPlacementPreview, type placementPreview } from "./skillPlacementPreview.ts";

export const SKILL_REVIEW_TTL_MS = 5 * 60 * 1000;
export const SKILL_REVIEW_MAX_PER_SESSION = 8;
export const SKILL_REVIEW_MAX_TOTAL = 128;
export const SKILL_REVIEW_MAX_EVIDENCE_BYTES = 32 * 1024;
const TTL_NANOS = BigInt(SKILL_REVIEW_TTL_MS) * 1_000_000n;
const MAX_RETAINED_INACTIVE = 256;
// Hard map bound: SKILL_REVIEW_MAX_TOTAL (128 live) + MAX_RETAINED_INACTIVE (256 retained inactive) = 384 entries.

export type SkillInventoryPrivateBinding = {
  readonly snapshotId: SkillPlacementSourceWitness["snapshotId"];
  readonly isCurrent: () => boolean;
  readonly release: () => void;
};

export type SkillReviewGenerationBinding = {
  readonly generationId: string;
  readonly expiresAt: number;
  readonly isCurrent: () => boolean;
  readonly privateBinding?: SkillInventoryPrivateBinding | undefined;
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
  readonly canIssue?: (() => boolean) | undefined;
  readonly preview?: ReturnType<typeof placementPreview>;
};
export type SkillOperationReview = Omit<
  SkillOperationReviewIssueInput,
  "sourceGeneration" | "preview"
> & {
  readonly reviewId: SkillOperationReviewId;
  readonly sourceGenerationId: string | null;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly claimedByRequestId: SkillOperationRequestId | null;
};
export type ClaimedSkillOperationReview = SkillOperationReview & {
  readonly claimedByRequestId: SkillOperationRequestId;
};

type RevId = SkillOperationReviewId;
type ReqId = SkillOperationRequestId;
type Ctx = SkillOperationReviewContext;
type Review = SkillOperationReview;
type IssueOp = Effect.Effect<Review, SkillOperationReviewIssueError>;
type PeekOp = Effect.Effect<Review, SkillOperationReviewError>;
type ClaimOp = Effect.Effect<ClaimedSkillOperationReview, SkillOperationReviewError>;
type ReleaseOp = Effect.Effect<SkillInventoryPrivateBinding | undefined>;
type ReviewHold = () => void;
const { Literals } = Schema;
/** @public Consumed by S2-C when the operation handlers land. */
export class SkillOperationReviewIssueError extends Schema.TaggedError<
  SkillOperationReviewIssueError,
  { readonly brand: unique symbol }
>()("SkillOperationReviewIssueError", {
  reason: Literals([
    "session-capacity",
    "total-capacity",
    "invalid-evidence",
    "expired",
    "generation-ended",
    "preview-too-large",
    "placement-unavailable",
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
  reason: Literals(["unknown", "expired", "consumed", "generation-ended", "mismatch"]),
}) {
  override get message() {
    return `The skill operation review cannot be used (${this.reason}).`;
  }
}
/** @public Consumed by S2-C when the operation handlers land. */
export class SkillOperationReviews extends Context.Service<
  SkillOperationReviews,
  {
    readonly issue: (input: SkillOperationReviewIssueInput) => IssueOp;
    readonly peek: (reviewId: RevId, context: Ctx) => PeekOp;
    readonly claim: (reviewId: RevId, requestId: ReqId, context: Ctx, hold?: ReviewHold) => ClaimOp;
    readonly hold: (review: Review) => ReviewHold | undefined;
    readonly release: (sessionId: AuthSessionId) => ReleaseOp;
  }
>()("t3/skills/SkillOperationReviews") {}

type StoredReview = {
  readonly view: Review;
  readonly monoEnd: bigint;
  src: SkillReviewGenerationBinding | null;
  dead: "expired" | "generation-ended" | null;
  claimed: ClaimedSkillOperationReview | null;
  hold?: ReviewHold | undefined;
  detached?: true;
};

const normScopes = (s: ReadonlyArray<AuthEnvironmentScope>) =>
  Object.freeze([...new Set(s)].toSorted());
const newId = () => SkillOperationReviewId.make(NodeCrypto.randomBytes(16).toString("hex"));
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
const failUse = (reason: SkillOperationReviewError["reason"]) =>
  Effect.fail(new SkillOperationReviewError({ reason }));
function copyGen(source: SkillReviewGenerationBinding) {
  const { generationId, expiresAt, isCurrent, privateBinding } = source;
  return Object.freeze({ generationId, expiresAt, isCurrent, privateBinding });
}

function sanitizeEvidence(action: string, ev: SkillOperationReviewEvidence) {
  const { targetIdentity, version, metadata } = ev;
  if (!action || !targetIdentity || !version || (metadata !== undefined && !isPlainJson(metadata)))
    return null;
  const json = JSON.stringify(
    metadata === undefined ? { targetIdentity, version } : { targetIdentity, version, metadata },
  );
  const bytes = Buffer.byteLength(JSON.stringify(action), "utf8") + Buffer.byteLength(json, "utf8");
  return bytes > SKILL_REVIEW_MAX_EVIDENCE_BYTES
    ? null
    : freezeTree(JSON.parse(json) as SkillOperationReviewEvidence);
}
function matches(v: Review, ctx: Ctx): boolean {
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
  if (e.dead !== null) return e.dead;
  const reason =
    mono >= e.monoEnd || (e.src !== null && epochMs >= e.src.expiresAt)
      ? ("expired" as const)
      : e.src !== null && !safeCurrent(e.src)
        ? ("generation-ended" as const)
        : null;
  if (reason !== null) {
    e.dead = reason;
    e.src = null;
  }
  return reason;
}

const make = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const reviews = new Map<RevId, StoredReview>();
  const transition = (id: RevId, ctx: Ctx, reqId?: ReqId, hold?: ReviewHold) =>
    Effect.suspend(() => {
      const canUse = (entry: StoredReview) => (hold ? entry.hold === hold : !entry.detached);
      const e = reviews.get(id);
      if (!e || !canUse(e)) return failUse("unknown");
      if (!matches(e.view, ctx)) return failUse("mismatch");
      if (e.claimed !== null && e.claimed.claimedByRequestId !== reqId) return failUse("consumed");
      const mono = clock.monotonicTimeNanosUnsafe();
      const dead = lifetimeStatus(e, mono, clock.currentTimeMillisUnsafe());
      if (dead !== null) return failUse(dead);
      if (reviews.get(id) !== e || !canUse(e)) return failUse("unknown");
      if (reqId === undefined) return Effect.succeed(e.view);
      if (e.claimed !== null)
        return e.claimed.claimedByRequestId === reqId
          ? Effect.succeed(e.claimed)
          : failUse("consumed");
      return Effect.succeed((e.claimed = Object.freeze({ ...e.view, claimedByRequestId: reqId })));
    });

  return SkillOperationReviews.of({
    issue: Effect.fn("SkillOperationReviews.issue")(function* (input) {
      const evidence = sanitizeEvidence(input.action, input.evidence);
      if (!evidence) return yield* failIssue("invalid-evidence");
      const src = input.sourceGeneration ? copyGen(input.sourceGeneration) : null;
      const mono = clock.monotonicTimeNanosUnsafe();
      const epochMs = clock.currentTimeMillisUnsafe();
      if (src && epochMs >= src.expiresAt) return yield* failIssue("expired");
      if (src && !safeCurrent(src)) return yield* failIssue("generation-ended");
      let liveSession = 0;
      let liveTotal = 0;
      const inactive: Array<RevId> = [];
      for (const [id, entry] of reviews) {
        if (lifetimeStatus(entry, mono, epochMs) !== null || entry.claimed !== null)
          inactive.push(id);
        else {
          liveTotal += 1;
          if (entry.view.sessionId === input.sessionId) liveSession += 1;
        }
      }
      if (liveSession >= SKILL_REVIEW_MAX_PER_SESSION) return yield* failIssue("session-capacity");
      if (liveTotal >= SKILL_REVIEW_MAX_TOTAL) return yield* failIssue("total-capacity");
      let excess = inactive.length - MAX_RETAINED_INACTIVE;
      for (const id of inactive) {
        if (excess <= 0) break;
        if (!reviews.get(id)?.hold && reviews.delete(id)) excess -= 1;
      }
      let reviewId = newId();
      while (reviews.has(reviewId)) reviewId = newId();
      const { environmentId, sessionId, authority, operationClass, action } = input;
      const ttlEnd = epochMs + SKILL_REVIEW_TTL_MS;
      const view: Review = Object.freeze({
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
      if (input.preview !== undefined && !isValidPlacementPreview(input.preview(view)))
        return yield* failIssue("preview-too-large");
      if (input.canIssue?.() === false) return yield* failIssue("placement-unavailable");
      reviews.set(reviewId, { view, monoEnd: mono + TTL_NANOS, src, dead: null, claimed: null });
      return view;
    }),
    peek: Effect.fn("SkillOperationReviews.peek")((id, ctx) => transition(id, ctx)),
    claim: Effect.fn("SkillOperationReviews.claim")(
      (id, reqId, ctx, hold) => transition(id, ctx, reqId, hold) as ClaimOp,
    ),
    hold: (view) => {
      const entry = reviews.get(view.reviewId);
      if (entry?.view !== view || entry.hold || entry.claimed !== null) return undefined;
      const binding = entry.src?.privateBinding;
      const hold = () => {
        if (entry.hold !== hold) return;
        entry.hold = undefined;
        if (entry.detached && reviews.get(view.reviewId) === entry) {
          reviews.delete(view.reviewId);
          binding?.release();
        }
      };
      return (entry.hold = hold);
    },
    release: Effect.fn("SkillOperationReviews.release")((sessionId) =>
      Effect.sync(() => {
        let binding: SkillInventoryPrivateBinding | undefined;
        for (const [id, entry] of reviews) {
          if (entry.view.sessionId !== sessionId) continue;
          if (entry.hold) {
            entry.detached = true;
            binding = entry.src?.privateBinding;
          } else reviews.delete(id);
        }
        return binding;
      }),
    ),
  });
});
/** @public Consumed by S2-C when the operation handlers land. */
export const layer = Layer.effect(SkillOperationReviews, make);
