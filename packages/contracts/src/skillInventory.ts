import * as Schema from "effect/Schema";

import { ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES, ActivePromptSkillName } from "./activePrompts.ts";
import { NonNegativeInt, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { LibraryComponentId, LibraryPackageId, LibraryRevisionId } from "./library.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { SkillPlacementId } from "./skillOperations.ts";

export const SKILL_INVENTORY_ORIGINS = ["provider", "supplemental"] as const;
export const SKILL_INVENTORY_STATES = ["active"] as const;
export const SKILL_INVENTORY_PROVENANCES = [
  "built-in",
  "admin",
  "managed",
  "plugin",
  "account-synced",
  "trash",
  "workspace",
  "user",
  "neutral",
] as const;
export const SKILL_INVENTORY_DELIVERY_CHANNELS = [
  "native",
  "push",
  "pull",
  "planned-library",
] as const;
export const SKILL_INVENTORY_DISABLED_REASONS = [
  "provider-disabled",
  "shadowed",
  "invalid",
] as const;

export const SkillRowId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));
export type SkillRowId = typeof SkillRowId.Type;
export const SkillSnapshotId = SkillRowId;
export type SkillSnapshotId = typeof SkillSnapshotId.Type;
export const SkillCursor = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,512}$/u));
export type SkillCursor = typeof SkillCursor.Type;
const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const SmallTag = TrimmedNonEmptyString.check(Schema.isMaxLength(32));
const FileToken = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));

export const SkillInventoryTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("environment") }),
  Schema.Struct({ kind: Schema.Literal("project"), projectId: ProjectId }),
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
]);
export type SkillInventoryTarget = typeof SkillInventoryTarget.Type;
export const SkillInventoryInput = Schema.Struct({
  target: SkillInventoryTarget,
  cursor: Schema.optionalKey(SkillCursor),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 250 }))),
  refresh: Schema.optionalKey(Schema.Boolean),
  includePlacements: Schema.optionalKey(Schema.Boolean),
});
export type SkillInventoryInput = typeof SkillInventoryInput.Type;
export const SkillInventoryAlias = Schema.Struct({ aliasId: SkillRowId, rootId: SkillRowId });
export type SkillInventoryAlias = typeof SkillInventoryAlias.Type;
export const SkillInventoryObservation = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  nativeName: Label,
  pinKey: Schema.NullOr(Label),
  enabled: Schema.Boolean,
  observationKind: Schema.Literals(["native", "synthetic"]),
  provenance: SmallTag,
  disabledReason: Schema.optionalKey(SmallTag),
  deliveryChannels: Schema.Array(SmallTag).check(Schema.isMaxLength(4)),
  userInvocable: Schema.optionalKey(Schema.Boolean),
  userInvocationOnly: Schema.optionalKey(Schema.Boolean),
  listingOrder: NonNegativeInt,
  resolution: Schema.Literals(["winner", "disabled", "shadowed", "none"]),
  shadowedByCopyId: Schema.optionalKey(SkillRowId),
  foreignRank: Schema.optionalKey(NonNegativeInt),
});
export type SkillInventoryObservation = typeof SkillInventoryObservation.Type;
export const SkillInventoryPlacementSummary = Schema.Struct({
  placementId: SkillPlacementId,
  mode: Schema.Literals(["copy", "link"]),
  intent: Schema.Literals(["active", "unlinked"]),
  observation: Schema.Literals(["present", "missing", "conflict", "unverified"]),
  desiredRevisionId: LibraryRevisionId,
  realizedRevisionId: Schema.NullOr(LibraryRevisionId),
});
export type SkillInventoryPlacementSummary = typeof SkillInventoryPlacementSummary.Type;

const SpaceHint = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(256),
  Schema.makeFilter(
    (value) =>
      value.trim() === value &&
      !/\p{Cc}/u.test(value) &&
      new TextEncoder().encode(value).byteLength <= 256,
  ),
);
export const SkillInventoryCopyLineage = Schema.Struct({
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
  status: Schema.Literals(["hint", "changed"]),
  spaceHint: Schema.optionalKey(SpaceHint),
});
export type SkillInventoryCopyLineage = typeof SkillInventoryCopyLineage.Type;

export const SkillInventoryRow = Schema.Struct({
  copyId: SkillRowId,
  identityMode: Schema.Literals(["canonical", "lexical"]),
  kind: Schema.Literals(["file", "virtual"]),
  origin: SmallTag,
  state: SmallTag,
  provenance: SmallTag,
  name: Label,
  description: Schema.optionalKey(Label),
  protected: Schema.Boolean,
  aliases: Schema.Array(SkillInventoryAlias).check(Schema.isMaxLength(16)),
  aliasesTruncated: Schema.Boolean,
  observations: Schema.Array(SkillInventoryObservation).check(Schema.isMaxLength(8)),
  observationsTruncated: Schema.Boolean,
  placement: Schema.optionalKey(SkillInventoryPlacementSummary),
  copyLineage: Schema.optionalKey(SkillInventoryCopyLineage),
});
export type SkillInventoryRow = typeof SkillInventoryRow.Type;
export const SkillInventoryInstanceStatus = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  status: Schema.Literals(["held", "stale", "disabled", "unsupported", "unavailable"]),
});
export type SkillInventoryInstanceStatus = typeof SkillInventoryInstanceStatus.Type;
export const SkillInventoryPage = Schema.Struct({
  snapshotId: SkillSnapshotId,
  checkout: Schema.Literals(["environment", "registered", "worktree", "worktree-missing", "held"]),
  coverage: Schema.Literals(["held", "partial-no-fs-read", "partial-pending", "partial-truncated"]),
  instances: Schema.Array(SkillInventoryInstanceStatus).check(Schema.isMaxLength(64)),
  instancesTruncated: Schema.Boolean,
  rows: Schema.Array(SkillInventoryRow).check(Schema.isMaxLength(250)),
  nextCursor: Schema.NullOr(SkillCursor),
  placements: Schema.optionalKey(
    Schema.Array(SkillInventoryPlacementSummary).check(Schema.isMaxLength(64)),
  ),
  placementsTruncated: Schema.optionalKey(Schema.Boolean),
});
export type SkillInventoryPage = typeof SkillInventoryPage.Type;
export class SkillInventoryError extends Schema.TaggedError<SkillInventoryError>()(
  "SkillInventoryError",
  {
    reason: Schema.Literals([
      "target-unavailable",
      "cursor-invalid",
      "cursor-expired",
      "snapshot-changed",
      "io-error",
    ]),
  },
) {
  override get message(): string {
    return "Skills inventory could not be read.";
  }
}

export const SkillReadFileInput = Schema.Struct({
  target: SkillInventoryTarget,
  snapshotId: SkillSnapshotId,
  copyId: SkillRowId,
});
export type SkillReadFileInput = typeof SkillReadFileInput.Type;
export const SkillS0EditContext = Schema.Struct({
  instanceId: ProviderInstanceId,
  skillName: ActivePromptSkillName,
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  fileId: FileToken,
  revision: FileToken,
  canEdit: Schema.Boolean,
  canDelete: Schema.Boolean,
});
export type SkillS0EditContext = typeof SkillS0EditContext.Type;
export const SkillReadFileResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("found"),
    copyId: SkillRowId,
    content: Schema.String.check(Schema.isMaxLength(ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES)),
    truncated: Schema.Boolean,
    validUtf8: Schema.Boolean,
    byteLength: NonNegativeInt,
    s0EditContext: Schema.optionalKey(SkillS0EditContext),
  }),
  Schema.Struct({
    status: Schema.Literals(["missing", "virtual", "unreadable", "forbidden"]),
    copyId: SkillRowId,
  }),
]);
export type SkillReadFileResult = typeof SkillReadFileResult.Type;
