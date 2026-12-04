import * as Schema from "effect/Schema";

const OpaqueId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));
export const SkillOperationId = OpaqueId.pipe(Schema.brand("SkillOperationId"));
export type SkillOperationId = typeof SkillOperationId.Type;

export const SkillPlacementId = OpaqueId.pipe(Schema.brand("SkillPlacementId"));
export type SkillPlacementId = typeof SkillPlacementId.Type;

/** @public */
export const SkillOperationReviewId = OpaqueId.pipe(Schema.brand("SkillOperationReviewId"));
export type SkillOperationReviewId = typeof SkillOperationReviewId.Type;

export const SkillOperationRequestId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9._:-]{1,128}$/u),
).pipe(Schema.brand("SkillOperationRequestId"));
export type SkillOperationRequestId = typeof SkillOperationRequestId.Type;

export const SkillOperationTargetIdentity = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1024),
  Schema.isPattern(/^[^\0]+$/u),
).pipe(Schema.brand("SkillOperationTargetIdentity"));
export type SkillOperationTargetIdentity = typeof SkillOperationTargetIdentity.Type;

export const SkillOperationKind = Schema.Literals([
  "install-link",
  "install-copy",
  "update",
  "unlink",
  "relink",
  "forget",
  "remove-copy",
  "setup",
  "add-to-library",
  "move",
  "move-into-library",
  "remove-local-revision",
  "apply-migration",
]);
export type SkillOperationKind = typeof SkillOperationKind.Type;

/** @public */
export const SkillOperationClass = Schema.Literals([
  "filesystem",
  "library",
  "filesystem-and-library",
]);
export type SkillOperationClass = typeof SkillOperationClass.Type;

/** @public */
export function skillOperationClass(kind: SkillOperationKind): SkillOperationClass {
  switch (kind) {
    case "add-to-library":
    case "remove-local-revision":
      return "library";
    case "move-into-library":
      return "filesystem-and-library";
    default:
      return "filesystem";
  }
}

export const SkillOperationFinishedStatus = Schema.Literals([
  "applied",
  "conflict",
  "partial",
  "repair-required",
]);
export type SkillOperationFinishedStatus = typeof SkillOperationFinishedStatus.Type;

/** @public */
export const SkillOperationStatus = Schema.Literals([
  "pending",
  ...SkillOperationFinishedStatus.literals,
  "retired",
]);
export type SkillOperationStatus = typeof SkillOperationStatus.Type;

/** @public */
export const SkillOperationStepState = Schema.Literals(["pending", "done"]);
export type SkillOperationStepState = typeof SkillOperationStepState.Type;

/** @public */
export const SkillOperationTargetOutcome = Schema.Struct({
  targetIdentity: SkillOperationTargetIdentity,
  status: SkillOperationFinishedStatus,
});
export type SkillOperationTargetOutcome = typeof SkillOperationTargetOutcome.Type;

export const SkillOperationRefusalReason = Schema.Literals([
  "invalid-plan",
  "target-conflict",
  "undo-capacity",
  "undo-unavailable",
  "invalid-transition",
  "request-conflict",
]);
export type SkillOperationRefusalReason = typeof SkillOperationRefusalReason.Type;
