import * as Schema from "effect/Schema";

import {
  CommandId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const ContextTokenCount = PositiveInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

export const ContextPoint = Schema.Union([
  Schema.Struct({ unit: Schema.Literal("tokens"), value: ContextTokenCount }),
  Schema.Struct({
    unit: Schema.Literal("windowShare"),
    basisPoints: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 9_999 })),
  }),
]);
export type ContextPoint = typeof ContextPoint.Type;

const pointValue = (point: ContextPoint) =>
  point.unit === "tokens" ? point.value : point.basisPoints;

const Threshold = Schema.Struct({
  mode: Schema.Literal("threshold"),
  at: ContextPoint,
  backgroundAt: Schema.optionalKey(ContextPoint),
}).check(
  Schema.makeFilter(
    ({ at, backgroundAt }) =>
      backgroundAt === undefined ||
      (backgroundAt.unit === at.unit && pointValue(backgroundAt) < pointValue(at)),
    { expected: "a lower background point in the same unit" },
  ),
);

export const ContextPolicy = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("off") }),
  Threshold,
]);
export type ContextPolicy = typeof ContextPolicy.Type;

export const ThreadContextPolicy = Schema.Union([
  ContextPolicy,
  Schema.Struct({ mode: Schema.Literal("providerDefaults") }),
]);
export type ThreadContextPolicy = typeof ThreadContextPolicy.Type;

export function resolveContextPoint(
  point: ContextPoint,
  windowTokens: number | undefined,
): number | undefined {
  if (point.unit === "tokens") return point.value;
  if (windowTokens === undefined || !Number.isSafeInteger(windowTokens) || windowTokens < 1)
    return undefined;
  return Number((BigInt(windowTokens) * BigInt(point.basisPoints)) / 10_000n);
}

const DEFAULT_CONTEXT_RESCUE_ORDER = [
  "shake",
  "handoff",
  "snapcompact",
  "soft",
  "promotion",
] as const;
export const ContextRescueMethod = Schema.Literals(DEFAULT_CONTEXT_RESCUE_ORDER);
export type ContextRescueMethod = typeof ContextRescueMethod.Type;

export const ContextRescueOrder = Schema.Array(ContextRescueMethod).check(
  Schema.makeFilter(
    (order) =>
      new Set(order).size === DEFAULT_CONTEXT_RESCUE_ORDER.length &&
      order.length === DEFAULT_CONTEXT_RESCUE_ORDER.length,
    {
      expected: "each rescue method exactly once",
    },
  ),
);
export type ContextRescueOrder = typeof ContextRescueOrder.Type;

export const ContextPolicyCapability = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("none"),
    thresholds: Schema.Literal(0),
    canDisableRoutine: Schema.Literal(false),
  }),
  Schema.Struct({
    mode: Schema.Literals(["native", "t3"]),
    thresholds: Schema.Literals([0, 1, 2]),
    canDisableRoutine: Schema.Boolean,
    scope: Schema.Literals(["thread", "session", "process", "request"]),
    applies: Schema.Literals(["turnBoundary", "nextSession", "nextRequest"]),
    limits: Schema.optionalKey(
      Schema.Struct({
        minTokens: Schema.optionalKey(ContextTokenCount),
        maxTokens: Schema.optionalKey(ContextTokenCount),
        /** The resolved point plus this reserve must be strictly below the effective window. */
        windowReserveTokens: Schema.optionalKey(
          NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
        ),
      }),
    ),
    requiresSessionCheck: Schema.optionalKey(Schema.Boolean),
    nativeMayCompactEarlier: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type ContextPolicyCapability = typeof ContextPolicyCapability.Type;

export const ContextPolicyEffectiveKey = Schema.Union([
  Schema.Struct({ source: Schema.Literal("baseline") }),
  Schema.Struct({ source: Schema.Literal("thread"), revision: CommandId }),
  Schema.Struct({
    source: Schema.Literal("project"),
    projectId: ProjectId,
    revision: TrimmedNonEmptyString,
  }),
]);
export type ContextPolicyEffectiveKey = typeof ContextPolicyEffectiveKey.Type;

export const ContextPolicyBasis = Schema.Struct({
  modelSelection: ModelSelection,
  windowTokens: Schema.optionalKey(ContextTokenCount),
});
export type ContextPolicyBasis = typeof ContextPolicyBasis.Type;

export const ContextPolicyAttachment = Schema.Struct({
  providerSessionId: ProviderSessionId,
  providerThreadId: ProviderThreadId,
  nativeThreadId: TrimmedNonEmptyString,
  generation: TrimmedNonEmptyString,
});
export type ContextPolicyAttachment = typeof ContextPolicyAttachment.Type;

export const ContextPolicyTarget = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("defaults") }),
  Schema.Struct({ mode: Schema.Literal("off") }),
  Schema.Struct({
    mode: Schema.Literal("threshold"),
    atTokens: ContextTokenCount,
    backgroundAtTokens: Schema.optionalKey(ContextTokenCount),
  }).check(
    Schema.makeFilter(
      ({ atTokens, backgroundAtTokens }) =>
        backgroundAtTokens === undefined || backgroundAtTokens < atTokens,
      { expected: "a lower background token threshold" },
    ),
  ),
]);
export type ContextPolicyTarget = typeof ContextPolicyTarget.Type;

const ContextPolicyPendingReason = Schema.Literals([
  "unknownWindow",
  "sessionCheck",
  "safeSession",
  "qualifiedUsage",
  "idleBoundary",
]);

const ContextPolicyParkedReason = Schema.Literals([
  "unsupportedThreshold",
  "unsupportedOff",
  "unsupportedBackground",
  "outOfRange",
  "collapsedPoints",
  "providerDisabled",
  "managedRestriction",
  "noConfiguredMethods",
  "pausedAfterAttempt",
]);

const ContextPolicyDeferred = Schema.Union([
  Schema.Struct({ status: Schema.Literal("pending"), reason: ContextPolicyPendingReason }),
  Schema.Struct({ status: Schema.Literal("parked"), reason: ContextPolicyParkedReason }),
]);

const ContextPolicyIdentity = {
  key: ContextPolicyEffectiveKey,
  /** An inherited/baseline choice can still be the result of a thread reset. */
  threadRevision: Schema.optionalKey(CommandId),
  basis: ContextPolicyBasis,
} as const;

export const ContextPolicySnapshot = Schema.Struct({
  ...ContextPolicyIdentity,
  policy: Schema.optionalKey(ThreadContextPolicy),
  capability: Schema.optionalKey(ContextPolicyCapability),
  resolution: Schema.Union([
    Schema.Struct({ status: Schema.Literal("ready"), target: ContextPolicyTarget }),
    ContextPolicyDeferred,
  ]),
});
export type ContextPolicySnapshot = typeof ContextPolicySnapshot.Type;

export function resolveContextPolicy(input: {
  readonly policy: ThreadContextPolicy | undefined;
  readonly capability: ContextPolicyCapability | undefined;
  readonly windowTokens: number | undefined;
  readonly sessionQualified: boolean;
  readonly editing?: boolean;
}): ContextPolicySnapshot["resolution"] {
  const { policy, capability, windowTokens, sessionQualified, editing } = input;
  if (policy === undefined || policy.mode === "providerDefaults")
    return { status: "ready", target: { mode: "defaults" } };
  if (
    capability === undefined ||
    capability.mode === "none" ||
    (policy.mode === "threshold" && capability.thresholds === 0)
  ) {
    return {
      status: "parked",
      reason: policy.mode === "off" ? "unsupportedOff" : "unsupportedThreshold",
    };
  }
  if (policy.mode === "off" && !capability.canDisableRoutine)
    return { status: "parked", reason: "unsupportedOff" };
  if (
    policy.mode === "threshold" &&
    editing === true &&
    policy.backgroundAt !== undefined &&
    capability.thresholds < 2
  )
    return { status: "parked", reason: "unsupportedBackground" };
  if (capability.requiresSessionCheck === true && !sessionQualified)
    return { status: "pending", reason: "sessionCheck" };
  if (policy.mode === "off") return { status: "ready", target: { mode: "off" } };

  const atTokens = resolveContextPoint(policy.at, windowTokens);
  const backgroundAtTokens =
    capability.thresholds === 2 && policy.backgroundAt !== undefined
      ? resolveContextPoint(policy.backgroundAt, windowTokens)
      : undefined;
  const {
    minTokens = 1,
    maxTokens = Number.MAX_SAFE_INTEGER,
    windowReserveTokens = 0,
  } = capability.limits ?? {};
  const upperBound =
    windowTokens === undefined
      ? maxTokens
      : Math.min(maxTokens, windowTokens - 1 - windowReserveTokens);
  if (
    (atTokens !== undefined && (atTokens < minTokens || atTokens > upperBound)) ||
    (backgroundAtTokens !== undefined && backgroundAtTokens < minTokens)
  )
    return { status: "parked", reason: "outOfRange" };
  if (atTokens === undefined || windowTokens === undefined)
    return { status: "pending", reason: "unknownWindow" };
  if (backgroundAtTokens !== undefined && backgroundAtTokens >= atTokens)
    return { status: "parked", reason: "collapsedPoints" };
  return {
    status: "ready",
    target: {
      mode: "threshold",
      atTokens,
      ...(backgroundAtTokens === undefined ? {} : { backgroundAtTokens }),
    },
  };
}

export const ContextPolicyBinding = Schema.Struct({
  ...ContextPolicyIdentity,
  attachment: ContextPolicyAttachment,
  /** Monotonic per-session binding epoch; invalidations at or above this epoch fence stale writes. */
  epoch: Schema.optionalKey(PositiveInt),
  result: Schema.Union([
    Schema.Struct({ status: Schema.Literal("applied"), target: ContextPolicyTarget }),
    ContextPolicyDeferred,
    Schema.Struct({ status: Schema.Literal("failed"), reason: Schema.Literal("bindingFailed") }),
  ]),
  /** The attachment may still be using its previously confirmed native settings. */
  previousApplied: Schema.optionalKey(
    Schema.Struct({ ...ContextPolicyIdentity, target: ContextPolicyTarget }),
  ),
  claudeLaunch: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        state: Schema.Literal("confirmed"),
        modelSelection: ModelSelection,
        thresholdTokens: PositiveInt,
      }),
      Schema.Struct({
        state: Schema.Literal("retained"),
        modelSelection: Schema.NullOr(ModelSelection),
        thresholdTokens: Schema.NullOr(PositiveInt),
      }),
    ]),
  ),
});
export type ContextPolicyBinding = typeof ContextPolicyBinding.Type;

export const ContextPolicyBindingEpoch = Schema.Struct({
  attachment: ContextPolicyAttachment,
  /** Minimum binding epoch accepted for this attachment (clears advance it past invalidated epochs). */
  epoch: NonNegativeInt,
});
export type ContextPolicyBindingEpoch = typeof ContextPolicyBindingEpoch.Type;

export const ContextPolicyNegotiation = Schema.Struct({
  attachment: ContextPolicyAttachment,
  basis: ContextPolicyBasis,
  canCompact: Schema.Boolean,
});
export type ContextPolicyNegotiation = typeof ContextPolicyNegotiation.Type;

const ContextPolicyBoundary = Schema.Struct({
  runId: RunId,
  attemptId: RunAttemptId,
  providerTurnId: ProviderTurnId,
});

const ContextPolicyBoundaryIdentity = {
  boundary: ContextPolicyBoundary,
  attachment: ContextPolicyAttachment,
  basis: ContextPolicyBasis,
} as const;

export const ContextPolicyMeasurement = Schema.Struct({
  ...ContextPolicyBoundaryIdentity,
  quality: Schema.Literals(["exact", "lowerBound"]),
  source: Schema.Literals(["modelStep", "checkpoint", "session"]),
  nativeHeadId: Schema.optionalKey(TrimmedNonEmptyString),
  // The adapter qualifies ordering on this attachment, not by receipt time.
  sampleOrdinal: NonNegativeInt,
});
export type ContextPolicyMeasurement = typeof ContextPolicyMeasurement.Type;

export const ContextPolicyGate = Schema.Struct({
  ...ContextPolicyBoundaryIdentity,
  key: ContextPolicyEffectiveKey,
  disposition: Schema.Literals(["armed", "spent", "suppressed"]),
});
export type ContextPolicyGate = typeof ContextPolicyGate.Type;

export const ContextPolicyAutomaticCompaction = Schema.Struct({
  ...ContextPolicyBoundaryIdentity,
  key: ContextPolicyEffectiveKey,
  cause: Schema.Literal("threshold"),
});
export type ContextPolicyAutomaticCompaction = typeof ContextPolicyAutomaticCompaction.Type;
