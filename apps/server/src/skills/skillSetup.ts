// @effect-diagnostics-next-line nodeBuiltinImport:off -- Domain-separated SHA-256 digests for Setup claims, plans, and step images.
import * as NodeCrypto from "node:crypto";

import { ProjectId, type EnvironmentId } from "@t3tools/contracts";
import { LibraryContentDigest } from "@t3tools/contracts/library";
import * as SkillOps from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { sha256Digest } from "../library/libraryRevision.ts";
import * as Target from "./SkillMutationTarget.ts";
import type * as Tree from "./SkillMutationTree.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as WorkerMain from "./skillMutationWorkerMain.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import {
  decodeOperationEnvelope,
  isSqlError,
  SkillOperationExecutorError,
  type SkillJournalOperation,
  type SkillOperationObserver,
  type SkillOperationWorkerProof,
} from "./SkillOperationObservation.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import type { SkillTreeIdentity } from "./skillTreeObservation.ts";

export const SKILL_SETUP_CLAUDE_ALIAS_TARGET = "../.agents/skills" as const;

export const WORKTREE_PARENT_MISSING_GUIDANCE =
  "Worktree Setup is not supported. Commit a neutral skill under .agents/skills or create .agents/skills manually in this worktree.";

export const WORKTREE_SETUP_UNSUPPORTED_GUIDANCE =
  "Setup is only available for the registered project checkout or the environment root.";

const CLAUDE_TARGET_DIGEST = sha256Digest(SKILL_SETUP_CLAUDE_ALIAS_TARGET);
const STRICT_SCHEMA = { onExcessProperty: "error" } as const;
const SAFE_REASON_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

export type SkillRootFamily = "neutral" | "claude";

const SetupForwardStepKindSchema = Schema.Literals([
  "create-agents",
  "create-agents-skills",
  "create-claude",
  "create-claude-skills",
]);
export type SetupForwardStepKind = typeof SetupForwardStepKindSchema.Type;

const SetupUndoStepKindSchema = Schema.Literals([
  "remove-claude-skills",
  "remove-claude",
  "remove-agents-skills",
  "remove-agents",
]);
export type SetupUndoStepKind = typeof SetupUndoStepKindSchema.Type;

const DecimalIdSchema = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9][0-9]{0,20})$/u));

const SerializedIdentitySchema = Schema.Struct({
  dev: DecimalIdSchema,
  ino: DecimalIdSchema,
});
type SerializedIdentity = typeof SerializedIdentitySchema.Type;

const SetupDestinationSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("environment") }),
  Schema.Struct({ kind: Schema.Literal("registered"), projectId: ProjectId }),
]);
type SetupDestination = typeof SetupDestinationSchema.Type;

const SetupAliasReceiptRefSchema = Schema.Struct({
  identity: SerializedIdentitySchema,
  targetDigest: LibraryContentDigest,
});
type SetupAliasReceiptRef = typeof SetupAliasReceiptRefSchema.Type;

const SetupForwardInitialSchema = Schema.Struct({
  agents: Schema.NullOr(SerializedIdentitySchema),
  agentsSkills: Schema.NullOr(SerializedIdentitySchema),
  claude: Schema.NullOr(SerializedIdentitySchema),
  claudeSkills: Schema.NullOr(SetupAliasReceiptRefSchema),
});
type SetupForwardInitial = typeof SetupForwardInitialSchema.Type;

const SetupForwardPlanSchema = Schema.Struct({
  setupVersion: Schema.Literal(1),
  mode: Schema.Literal("forward"),
  destination: SetupDestinationSchema,
  boundaryIdentity: SerializedIdentitySchema,
  includeClaudeAlias: Schema.Boolean,
  initial: SetupForwardInitialSchema,
  steps: Schema.Array(SetupForwardStepKindSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4),
  ),
});
type SetupForwardPlan = typeof SetupForwardPlanSchema.Type;

const SetupUndoStepSpecSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("remove-claude-skills"),
    claudeParent: SerializedIdentitySchema,
    identity: SerializedIdentitySchema,
    targetDigest: LibraryContentDigest,
  }),
  Schema.Struct({
    kind: Schema.Literal("remove-claude"),
    identity: SerializedIdentitySchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("remove-agents-skills"),
    agentsParent: SerializedIdentitySchema,
    identity: SerializedIdentitySchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("remove-agents"),
    identity: SerializedIdentitySchema,
  }),
]);
type SetupUndoStepSpec = typeof SetupUndoStepSpecSchema.Type;

const SetupUndoExpectedParentsSchema = Schema.Struct({
  agents: Schema.NullOr(SerializedIdentitySchema),
  claude: Schema.NullOr(SerializedIdentitySchema),
});
type SetupUndoExpectedParents = typeof SetupUndoExpectedParentsSchema.Type;

const SetupUndoPlanSchema = Schema.Struct({
  setupVersion: Schema.Literal(1),
  mode: Schema.Literal("undo"),
  undoOfOpId: SkillOps.SkillOperationId,
  destination: SetupDestinationSchema,
  boundaryIdentity: SerializedIdentitySchema,
  includeClaude: Schema.Boolean,
  expectedParents: SetupUndoExpectedParentsSchema,
  steps: Schema.Array(SetupUndoStepSpecSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
});
type SetupUndoPlan = typeof SetupUndoPlanSchema.Type;

const SetupPersistedPlanSchema = Schema.Union([SetupForwardPlanSchema, SetupUndoPlanSchema]);
const decodeSetupPersistedPlanUnknown = Schema.decodeUnknownOption(SetupPersistedPlanSchema);
const decodeSetupForwardPlanUnknown = Schema.decodeUnknownOption(SetupForwardPlanSchema);
const decodeSetupPersistedPlan = (value: unknown) =>
  decodeSetupPersistedPlanUnknown(value, STRICT_SCHEMA);
const decodeSetupForwardPlan = (value: unknown) =>
  decodeSetupForwardPlanUnknown(value, STRICT_SCHEMA);

const PreconditionDigestSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const SetupForwardReviewMetadataSchema = Schema.Struct({
  setupReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("forward"),
  destination: SetupDestinationSchema,
  boundaryIdentity: SerializedIdentitySchema,
  workspaceRoot: Schema.NullOr(Schema.String),
  includeClaudeAlias: Schema.Boolean,
  initial: SetupForwardInitialSchema,
  steps: Schema.Array(SetupForwardStepKindSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4),
  ),
  preconditionDigest: PreconditionDigestSchema,
});
type SetupForwardReviewMetadata = typeof SetupForwardReviewMetadataSchema.Type;

const SetupUndoReviewMetadataSchema = Schema.Struct({
  setupReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("undo"),
  originalOpId: SkillOps.SkillOperationId,
  destination: SetupDestinationSchema,
  boundaryIdentity: SerializedIdentitySchema,
  workspaceRoot: Schema.NullOr(Schema.String),
  includeClaude: Schema.Boolean,
  expectedParents: SetupUndoExpectedParentsSchema,
  steps: Schema.Array(SetupUndoStepSpecSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  preconditionDigest: PreconditionDigestSchema,
});
type SetupUndoReviewMetadata = typeof SetupUndoReviewMetadataSchema.Type;

const decodeForwardReviewMetadataUnknown = Schema.decodeUnknownOption(
  SetupForwardReviewMetadataSchema,
);
const decodeUndoReviewMetadataUnknown = Schema.decodeUnknownOption(SetupUndoReviewMetadataSchema);
const decodeForwardReviewMetadata = (value: unknown) =>
  decodeForwardReviewMetadataUnknown(value, STRICT_SCHEMA);
const decodeUndoReviewMetadata = (value: unknown) =>
  decodeUndoReviewMetadataUnknown(value, STRICT_SCHEMA);

export type SetupRefusalReason =
  | Target.SkillMutationTargetError["reason"]
  | "worktree-setup-unsupported"
  | "unsupported-platform"
  | "claude-alias-unsupported"
  | "claude-alias-requires-owned-git"
  | "core-symlinks-disabled"
  | "claude-directory-conflict"
  | "claude-entry-conflict"
  | "claude-foreign-alias"
  | "claude-staged-conflict"
  | "session-capacity"
  | "total-capacity"
  | "invalid-evidence"
  | "expired"
  | "generation-ended";

export type SkillSetupUndoRefusalReason =
  | Target.SkillMutationTargetError["reason"]
  | "undo-unavailable"
  | "already-undone"
  | "ownership-removed"
  | "parent-changed"
  | "alias-tracked-in-git"
  | "directory-not-empty"
  | "unsupported-platform"
  | "session-capacity"
  | "total-capacity"
  | "invalid-evidence"
  | "expired"
  | "generation-ended"
  | "worker-lost"
  | "result-undeliverable"
  | "io"
  | "storage-error";

export type SkillSetupPreviewInput = {
  readonly session: Target.SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly destination: Target.SkillMutationDestination;
  readonly includeClaudeAlias: boolean;
};

export type SkillSetupPreviewResult =
  | {
      readonly status: "ready";
      readonly reviewId: SkillOps.SkillOperationReviewId;
      readonly expiresAt: number;
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly projectId: ProjectId | null;
      readonly includeClaudeAlias: boolean;
      readonly claudeAliasSatisfiedByTracked: boolean;
      readonly steps: ReadonlyArray<SetupForwardStepKind>;
      readonly preconditionDigest: string;
    }
  | {
      readonly status: "already-satisfied";
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly projectId: ProjectId | null;
      readonly includeClaudeAlias: boolean;
      readonly claudeAliasSatisfiedByTracked: boolean;
    }
  | {
      readonly status: "refused";
      readonly reason: SetupRefusalReason;
      readonly guidance?: string;
    };

export type SkillSetupApplyInput = {
  readonly session: Target.SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly reviewId: SkillOps.SkillOperationReviewId;
  readonly requestId: SkillOps.SkillOperationRequestId;
  readonly checkLive?: Effect.Effect<boolean, SqlError.SqlError>;
};

export type SkillSetupUndoPreviewInput = {
  readonly session: Target.SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly opId: SkillOps.SkillOperationId;
};

export type SkillSetupUndoPreviewResult =
  | {
      readonly status: "ready";
      readonly reviewId: SkillOps.SkillOperationReviewId;
      readonly expiresAt: number;
      readonly originalOpId: SkillOps.SkillOperationId;
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly projectId: ProjectId | null;
      readonly steps: ReadonlyArray<SetupUndoStepKind>;
      readonly preconditionDigest: string;
    }
  | {
      readonly status: "refused";
      readonly reason: SkillSetupUndoRefusalReason;
    };

export type SkillSetupUndoApplyInput = SkillSetupApplyInput;

type ForwardEvaluation =
  | {
      readonly status: "refused";
      readonly reason: SetupRefusalReason;
      readonly guidance?: string;
    }
  | {
      readonly status: "already-satisfied";
      readonly proved: Target.ProvedSetupTarget;
      readonly claudeAliasSatisfiedByTracked: boolean;
    }
  | {
      readonly status: "ready";
      readonly proved: Target.ProvedSetupTarget;
      readonly destination: SetupDestination;
      readonly boundaryIdentity: SerializedIdentity;
      readonly initial: SetupForwardInitial;
      readonly steps: ReadonlyArray<SetupForwardStepKind>;
      readonly claudeAliasSatisfiedByTracked: boolean;
      readonly preconditionDigest: string;
    };

type OwnedSetupComponents = {
  readonly destination: SetupDestination;
  readonly boundaryIdentity: SerializedIdentity;
  readonly includeClaude: boolean;
  readonly ownedAgents: SerializedIdentity | null;
  readonly ownedAgentsSkills: SerializedIdentity | null;
  readonly ownedClaude: SerializedIdentity | null;
  readonly ownedClaudeAlias: SetupAliasReceiptRef | null;
  readonly expectedParents: SetupUndoExpectedParents;
};

type UndoEvaluation =
  | { readonly status: "refused"; readonly reason: SkillSetupUndoRefusalReason }
  | {
      readonly status: "ready";
      readonly original: SkillJournalOperation;
      readonly proved: Target.ProvedSetupTarget;
      readonly destination: SetupDestination;
      readonly boundaryIdentity: SerializedIdentity;
      readonly includeClaude: boolean;
      readonly expectedParents: SetupUndoExpectedParents;
      readonly steps: ReadonlyArray<SetupUndoStepSpec>;
      readonly preconditionDigest: string;
    };

function sha256Hex(input: string): string {
  return NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function serializeIdentity(identity: SkillTreeIdentity): SerializedIdentity {
  return {
    dev: identity.dev.toString(),
    ino: identity.ino.toString(),
  };
}

function parseIdentity(identity: SerializedIdentity): SkillTreeIdentity {
  return {
    dev: BigInt(identity.dev),
    ino: BigInt(identity.ino),
  };
}

function sameSerializedIdentity(
  left: SerializedIdentity | null,
  right: SerializedIdentity | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return left.dev === right.dev && left.ino === right.ino;
}

function matchesSerializedIdentity(
  actual: SkillTreeIdentity,
  expected: SerializedIdentity,
): boolean {
  return actual.dev.toString() === expected.dev && actual.ino.toString() === expected.ino;
}

function toWorkerSetupProof(proved: Target.ProvedSetupTarget): Target.ProvedSetupParents {
  return {
    boundary: proved.boundary,
    parents: proved.parents,
    targetIdentity: proved.targetIdentity,
  };
}

function sanitizeFinishReason(reason?: string): string | undefined {
  if (reason === undefined) {
    return undefined;
  }
  return SAFE_REASON_PATTERN.test(reason) ? reason : undefined;
}

export function skillLogicalRootKey(input: {
  readonly scope: "environment" | "registered" | "worktree";
  readonly projectId: ProjectId | null;
  readonly checkoutKey: string | null;
  readonly rootFamily: SkillRootFamily;
}): string {
  const hash = sha256Hex(
    JSON.stringify([
      "t3-skill-logical-root:v1",
      input.scope,
      input.projectId,
      input.checkoutKey,
      input.rootFamily,
    ]),
  );
  return `logical:v1:${input.rootFamily}:${hash}`;
}

export function skillPhysicalRootKey(input: {
  readonly boundaryIdentity: { readonly dev: bigint; readonly ino: bigint };
  readonly rootFamily: SkillRootFamily;
}): string {
  return `physical:v1:${input.rootFamily}:dev:${input.boundaryIdentity.dev.toString()}:ino:${input.boundaryIdentity.ino.toString()}`;
}

function touchesClaudeSteps(
  steps: ReadonlyArray<SetupForwardStepKind | SetupUndoStepKind>,
): boolean {
  return steps.some(
    (step) =>
      step === "create-claude" ||
      step === "create-claude-skills" ||
      step === "remove-claude" ||
      step === "remove-claude-skills",
  );
}

export function buildSetupClaims(
  proved: Target.ProvedSetupTarget,
  steps: ReadonlyArray<SetupForwardStepKind | SetupUndoStepKind>,
): ReadonlyArray<Journal.SkillOperationClaim> {
  const claims: Array<Journal.SkillOperationClaim> = [
    {
      logicalRootKey: skillLogicalRootKey({
        scope: proved.scope,
        projectId: proved.projectId,
        checkoutKey: proved.checkoutKey,
        rootFamily: "neutral",
      }),
      physicalRootKey: skillPhysicalRootKey({
        boundaryIdentity: proved.boundary.identity,
        rootFamily: "neutral",
      }),
      leafKey: null,
    },
  ];
  if (touchesClaudeSteps(steps)) {
    claims.push({
      logicalRootKey: skillLogicalRootKey({
        scope: proved.scope,
        projectId: proved.projectId,
        checkoutKey: proved.checkoutKey,
        rootFamily: "claude",
      }),
      physicalRootKey: skillPhysicalRootKey({
        boundaryIdentity: proved.boundary.identity,
        rootFamily: "claude",
      }),
      leafKey: null,
    });
  }
  return claims;
}

function setupStepImage(
  direction: "forward" | "undo",
  phase: "preimage" | "postimage",
  payload: unknown,
): string {
  return sha256Hex(`t3-skill-setup:v1\0${direction}\0${phase}\0${JSON.stringify(payload)}`);
}

function forwardStepImages(
  boundaryIdentity: SerializedIdentity,
  initial: SetupForwardInitial,
  step: SetupForwardStepKind,
): { readonly preimage: string; readonly postimage: string } {
  switch (step) {
    case "create-agents":
      return {
        preimage: setupStepImage("forward", "preimage", {
          component: "agents",
          boundary: boundaryIdentity,
          state: "absent",
        }),
        postimage: setupStepImage("forward", "postimage", {
          component: "agents",
          boundary: boundaryIdentity,
          state: "directory",
        }),
      };
    case "create-agents-skills":
      return {
        preimage: setupStepImage("forward", "preimage", {
          component: "agents-skills",
          boundary: boundaryIdentity,
          parentKnown: initial.agents ?? "from-step:agents",
          state: "absent",
        }),
        postimage: setupStepImage("forward", "postimage", {
          component: "agents-skills",
          boundary: boundaryIdentity,
          parentKnown: initial.agents ?? "from-step:agents",
          state: "directory",
        }),
      };
    case "create-claude":
      return {
        preimage: setupStepImage("forward", "preimage", {
          component: "claude",
          boundary: boundaryIdentity,
          state: "absent",
        }),
        postimage: setupStepImage("forward", "postimage", {
          component: "claude",
          boundary: boundaryIdentity,
          state: "directory",
        }),
      };
    case "create-claude-skills":
      return {
        preimage: setupStepImage("forward", "preimage", {
          component: "claude-skills",
          boundary: boundaryIdentity,
          parentKnown: initial.claude ?? "from-step:claude",
          state: "absent",
          targetDigest: CLAUDE_TARGET_DIGEST,
        }),
        postimage: setupStepImage("forward", "postimage", {
          component: "claude-skills",
          boundary: boundaryIdentity,
          parentKnown: initial.claude ?? "from-step:claude",
          state: "alias",
          targetDigest: CLAUDE_TARGET_DIGEST,
        }),
      };
  }
}

function undoStepImages(
  boundaryIdentity: SerializedIdentity,
  spec: SetupUndoStepSpec,
): { readonly preimage: string; readonly postimage: string } {
  switch (spec.kind) {
    case "remove-claude-skills":
      return {
        preimage: setupStepImage("undo", "preimage", {
          component: "claude-skills",
          boundary: boundaryIdentity,
          parent: spec.claudeParent,
          identity: spec.identity,
          targetDigest: spec.targetDigest,
        }),
        postimage: setupStepImage("undo", "postimage", {
          component: "claude-skills",
          boundary: boundaryIdentity,
          parent: spec.claudeParent,
          state: "absent",
        }),
      };
    case "remove-claude":
      return {
        preimage: setupStepImage("undo", "preimage", {
          component: "claude",
          boundary: boundaryIdentity,
          identity: spec.identity,
        }),
        postimage: setupStepImage("undo", "postimage", {
          component: "claude",
          boundary: boundaryIdentity,
          state: "absent",
        }),
      };
    case "remove-agents-skills":
      return {
        preimage: setupStepImage("undo", "preimage", {
          component: "agents-skills",
          boundary: boundaryIdentity,
          parent: spec.agentsParent,
          identity: spec.identity,
        }),
        postimage: setupStepImage("undo", "postimage", {
          component: "agents-skills",
          boundary: boundaryIdentity,
          parent: spec.agentsParent,
          state: "absent",
        }),
      };
    case "remove-agents":
      return {
        preimage: setupStepImage("undo", "preimage", {
          component: "agents",
          boundary: boundaryIdentity,
          identity: spec.identity,
        }),
        postimage: setupStepImage("undo", "postimage", {
          component: "agents",
          boundary: boundaryIdentity,
          state: "absent",
        }),
      };
  }
}

function forwardPreconditionDigest(input: {
  readonly destination: SetupDestination;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly boundaryIdentity: SerializedIdentity;
  readonly includeClaudeAlias: boolean;
  readonly initial: SetupForwardInitial;
  readonly steps: ReadonlyArray<SetupForwardStepKind>;
}): string {
  return sha256Hex(JSON.stringify(["t3-skill-setup-precondition:v1", input]));
}

function undoPreconditionDigest(input: {
  readonly originalOpId: SkillOps.SkillOperationId;
  readonly destination: SetupDestination;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly boundaryIdentity: SerializedIdentity;
  readonly includeClaude: boolean;
  readonly expectedParents: SetupUndoExpectedParents;
  readonly steps: ReadonlyArray<SetupUndoStepSpec>;
}): string {
  return sha256Hex(JSON.stringify(["t3-skill-setup-undo-precondition:v1", input]));
}

function evaluateForwardTarget(
  destination: Target.SkillMutationDestination,
  includeClaudeAlias: boolean,
  proved: Target.ProvedSetupTarget,
): ForwardEvaluation {
  if (destination.kind === "checkout" || proved.scope === "worktree") {
    if (proved.parents[1] === null) {
      return {
        status: "refused",
        reason: "parent-missing",
        guidance: WORKTREE_PARENT_MISSING_GUIDANCE,
      };
    }
    return {
      status: "refused",
      reason: "worktree-setup-unsupported",
      guidance: WORKTREE_SETUP_UNSUPPORTED_GUIDANCE,
    };
  }
  if (!proved.operationClasses.includes("filesystem")) {
    return { status: "refused", reason: "wrong-checkout" };
  }

  let needsClaudeParent = false;
  let needsClaudeAlias = false;
  let claudeAliasSatisfiedByTracked = false;

  if (includeClaudeAlias) {
    if (destination.kind === "environment") {
      return { status: "refused", reason: "claude-alias-unsupported" };
    }
    if (proved.git.kind !== "owned") {
      return { status: "refused", reason: "claude-alias-requires-owned-git" };
    }
    if (proved.claude === null || proved.claude.git.kind !== "checked") {
      return { status: "refused", reason: "unreadable" };
    }
    if (!proved.claude.git.coreSymlinks) {
      return { status: "refused", reason: "core-symlinks-disabled" };
    }

    const { alias, git, parent } = proved.claude;
    switch (alias.kind) {
      case "conflict-directory":
        return { status: "refused", reason: "claude-directory-conflict" };
      case "wrong-type":
        return { status: "refused", reason: "claude-entry-conflict" };
      case "foreign-link":
        return { status: "refused", reason: "claude-foreign-alias" };
      case "untracked-match":
        return {
          status: "refused",
          reason:
            git.indexStatus === "incompatible" ? "claude-staged-conflict" : "claude-foreign-alias",
        };
      case "tracked-match":
        claudeAliasSatisfiedByTracked = true;
        break;
      case "absent":
        if (git.indexStatus !== "absent" || git.headPresent) {
          return { status: "refused", reason: "claude-staged-conflict" };
        }
        needsClaudeParent = parent === null;
        needsClaudeAlias = true;
        break;
    }
  }

  const steps: Array<SetupForwardStepKind> = [];
  if (proved.parents[0] === null) {
    steps.push("create-agents");
  }
  if (proved.parents[1] === null) {
    steps.push("create-agents-skills");
  }
  if (needsClaudeParent) {
    steps.push("create-claude");
  }
  if (needsClaudeAlias) {
    steps.push("create-claude-skills");
  }

  if (steps.length === 0) {
    return {
      status: "already-satisfied",
      proved,
      claudeAliasSatisfiedByTracked,
    };
  }

  const boundaryIdentity = serializeIdentity(proved.boundary.identity);
  const trackedAliasRef: SetupAliasReceiptRef | null =
    includeClaudeAlias && proved.claude?.alias.kind === "tracked-match"
      ? {
          identity: serializeIdentity(proved.claude.alias.identity),
          targetDigest: CLAUDE_TARGET_DIGEST,
        }
      : null;
  const initial: SetupForwardInitial = {
    agents: proved.parents[0] ? serializeIdentity(proved.parents[0].identity) : null,
    agentsSkills: proved.parents[1] ? serializeIdentity(proved.parents[1].identity) : null,
    claude:
      includeClaudeAlias && proved.claude?.parent
        ? serializeIdentity(proved.claude.parent.identity)
        : null,
    claudeSkills: trackedAliasRef,
  };
  const setupDestination: SetupDestination =
    destination.kind === "environment"
      ? { kind: "environment" }
      : { kind: "registered", projectId: destination.projectId };
  const preconditionDigest = forwardPreconditionDigest({
    destination: setupDestination,
    targetIdentity: proved.targetIdentity,
    boundaryIdentity,
    includeClaudeAlias,
    initial,
    steps,
  });

  return {
    status: "ready",
    proved,
    destination: setupDestination,
    boundaryIdentity,
    initial,
    steps,
    claudeAliasSatisfiedByTracked,
    preconditionDigest,
  };
}

function extractOwnedComponents(operation: SkillJournalOperation): OwnedSetupComponents | null {
  if (operation.kind !== "setup" || operation.undoOfOpId !== null) {
    return null;
  }
  const envelopeOption = decodeOperationEnvelope(operation.planJson);
  if (Option.isNone(envelopeOption) || envelopeOption.value.direction !== "forward") {
    return null;
  }
  const planOption = decodeSetupForwardPlan(envelopeOption.value.plan);
  if (Option.isNone(planOption)) {
    return null;
  }
  const plan = planOption.value;
  if (plan.steps.length !== operation.steps.length) {
    return null;
  }

  let ownedAgents: SerializedIdentity | null = null;
  let ownedAgentsSkills: SerializedIdentity | null = null;
  let ownedClaude: SerializedIdentity | null = null;
  let ownedClaudeAlias: SetupAliasReceiptRef | null = null;
  let currentAgents = plan.initial.agents;
  let currentAgentsSkills = plan.initial.agentsSkills;
  let currentClaude = plan.initial.claude;
  let seenPending = false;

  for (let ordinal = 0; ordinal < operation.steps.length; ordinal += 1) {
    const step = operation.steps[ordinal]!;
    const stepKind = plan.steps[ordinal]!;
    if (step.state === "pending") {
      seenPending = true;
      continue;
    }
    if (seenPending || step.receipt === null || step.receipt.kind !== "setup") {
      return null;
    }
    const receipt = step.receipt;
    const parentAgents = receipt.parents[0] ?? null;
    const parentAgentsSkills = receipt.parents[1] ?? null;
    const parentClaude = receipt.parents[2] ?? null;
    if (stepKind === "create-agents") {
      if (receipt.alias !== null || receipt.parents.length !== 2 || parentAgents === null) {
        return null;
      }
      ownedAgents = parentAgents;
      currentAgents = ownedAgents;
    } else if (stepKind === "create-agents-skills") {
      if (
        receipt.alias !== null ||
        receipt.parents.length !== 2 ||
        currentAgents === null ||
        !sameSerializedIdentity(parentAgents, currentAgents) ||
        parentAgentsSkills === null
      ) {
        return null;
      }
      ownedAgentsSkills = parentAgentsSkills;
      currentAgentsSkills = ownedAgentsSkills;
    } else if (stepKind === "create-claude") {
      if (
        receipt.alias !== null ||
        receipt.parents.length !== 3 ||
        currentAgents === null ||
        currentAgentsSkills === null ||
        !sameSerializedIdentity(parentAgents, currentAgents) ||
        !sameSerializedIdentity(parentAgentsSkills, currentAgentsSkills) ||
        parentClaude === null
      ) {
        return null;
      }
      ownedClaude = parentClaude;
      currentClaude = ownedClaude;
    } else if (stepKind === "create-claude-skills") {
      if (
        receipt.alias === null ||
        receipt.alias.targetDigest !== CLAUDE_TARGET_DIGEST ||
        receipt.parents.length !== 3 ||
        currentAgents === null ||
        currentAgentsSkills === null ||
        currentClaude === null ||
        !sameSerializedIdentity(parentAgents, currentAgents) ||
        !sameSerializedIdentity(parentAgentsSkills, currentAgentsSkills) ||
        !sameSerializedIdentity(parentClaude, currentClaude)
      ) {
        return null;
      }
      ownedClaudeAlias = receipt.alias;
    }
  }

  if (
    ownedAgents === null &&
    ownedAgentsSkills === null &&
    ownedClaude === null &&
    ownedClaudeAlias === null
  ) {
    return null;
  }

  const touchesNeutral = ownedAgents !== null || ownedAgentsSkills !== null;
  const touchesClaude = ownedClaude !== null || ownedClaudeAlias !== null;

  return {
    destination: plan.destination,
    boundaryIdentity: plan.boundaryIdentity,
    includeClaude: touchesClaude,
    ownedAgents,
    ownedAgentsSkills,
    ownedClaude,
    ownedClaudeAlias,
    expectedParents: {
      agents: touchesNeutral ? (ownedAgents ?? plan.initial.agents) : null,
      claude: touchesClaude ? (ownedClaude ?? plan.initial.claude) : null,
    },
  };
}

function observeForwardSetupSteps(
  operation: SkillJournalOperation,
  plan: SetupForwardPlan,
  observation: Tree.SetupObservation,
): ReadonlyArray<string | null> | null {
  if (!matchesSerializedIdentity(observation.boundary, plan.boundaryIdentity)) {
    return null;
  }
  if (observation.agents.kind === "unexpected" || observation.agentsSkills.kind === "unexpected") {
    return null;
  }
  if (
    plan.includeClaudeAlias &&
    (observation.claude.kind === "unexpected" || observation.claudeSkills.kind === "unexpected")
  ) {
    return null;
  }

  // Verify pre-existing (non-step) components still match their reviewed identities.
  if (!plan.steps.includes("create-agents")) {
    if (
      plan.initial.agents === null ||
      observation.agents.kind !== "directory" ||
      !matchesSerializedIdentity(observation.agents.identity, plan.initial.agents)
    ) {
      return null;
    }
  }
  if (!plan.steps.includes("create-agents-skills") && plan.initial.agentsSkills !== null) {
    if (
      observation.agentsSkills.kind !== "directory" ||
      !matchesSerializedIdentity(observation.agentsSkills.identity, plan.initial.agentsSkills)
    ) {
      return null;
    }
  }
  if (
    plan.includeClaudeAlias &&
    !plan.steps.includes("create-claude") &&
    plan.initial.claude !== null
  ) {
    if (
      observation.claude.kind !== "directory" ||
      !matchesSerializedIdentity(observation.claude.identity, plan.initial.claude)
    ) {
      return null;
    }
  }
  if (
    plan.includeClaudeAlias &&
    !plan.steps.includes("create-claude-skills") &&
    plan.initial.claudeSkills !== null
  ) {
    if (
      observation.claudeSkills.kind !== "link" ||
      observation.claudeSkills.target !== SKILL_SETUP_CLAUDE_ALIAS_TARGET ||
      !matchesSerializedIdentity(
        observation.claudeSkills.identity,
        plan.initial.claudeSkills.identity,
      )
    ) {
      return null;
    }
  }

  let expectedAgents = plan.initial.agents;
  let expectedAgentsSkills = plan.initial.agentsSkills;
  let expectedClaude = plan.initial.claude;
  let seenPending = false;
  const observedImages: Array<string | null> = [];

  for (let ordinal = 0; ordinal < operation.steps.length; ordinal += 1) {
    const step = operation.steps[ordinal]!;
    const stepKind = plan.steps[ordinal]!;
    if (step.state === "done") {
      if (seenPending || step.receipt === null || step.receipt.kind !== "setup") {
        return null;
      }
      const receipt = step.receipt;
      const parentAgents = receipt.parents[0] ?? null;
      const parentAgentsSkills = receipt.parents[1] ?? null;
      const parentClaude = receipt.parents[2] ?? null;
      if (stepKind === "create-agents") {
        if (
          receipt.alias !== null ||
          receipt.parents.length !== 2 ||
          parentAgents === null ||
          parentAgentsSkills !== null ||
          observation.agents.kind !== "directory" ||
          !matchesSerializedIdentity(observation.agents.identity, parentAgents)
        ) {
          return null;
        }
        expectedAgents = parentAgents;
      } else if (stepKind === "create-agents-skills") {
        if (
          receipt.alias !== null ||
          receipt.parents.length !== 2 ||
          expectedAgents === null ||
          !sameSerializedIdentity(parentAgents, expectedAgents) ||
          parentAgentsSkills === null ||
          observation.agents.kind !== "directory" ||
          !matchesSerializedIdentity(observation.agents.identity, expectedAgents) ||
          observation.agentsSkills.kind !== "directory" ||
          !matchesSerializedIdentity(observation.agentsSkills.identity, parentAgentsSkills)
        ) {
          return null;
        }
        expectedAgentsSkills = parentAgentsSkills;
      } else if (stepKind === "create-claude") {
        if (
          receipt.alias !== null ||
          receipt.parents.length !== 3 ||
          expectedAgents === null ||
          expectedAgentsSkills === null ||
          !sameSerializedIdentity(parentAgents, expectedAgents) ||
          !sameSerializedIdentity(parentAgentsSkills, expectedAgentsSkills) ||
          parentClaude === null ||
          observation.claude.kind !== "directory" ||
          !matchesSerializedIdentity(observation.claude.identity, parentClaude)
        ) {
          return null;
        }
        expectedClaude = parentClaude;
      } else if (stepKind === "create-claude-skills") {
        if (
          receipt.alias === null ||
          receipt.alias.targetDigest !== CLAUDE_TARGET_DIGEST ||
          receipt.parents.length !== 3 ||
          expectedAgents === null ||
          expectedAgentsSkills === null ||
          expectedClaude === null ||
          !sameSerializedIdentity(parentAgents, expectedAgents) ||
          !sameSerializedIdentity(parentAgentsSkills, expectedAgentsSkills) ||
          !sameSerializedIdentity(parentClaude, expectedClaude) ||
          observation.claude.kind !== "directory" ||
          !matchesSerializedIdentity(observation.claude.identity, expectedClaude) ||
          observation.claudeSkills.kind !== "link" ||
          observation.claudeSkills.target !== SKILL_SETUP_CLAUDE_ALIAS_TARGET ||
          !matchesSerializedIdentity(observation.claudeSkills.identity, receipt.alias.identity)
        ) {
          return null;
        }
      }
      observedImages.push(step.postimage);
    } else {
      seenPending = true;
      if (stepKind === "create-agents") {
        if (observation.agents.kind !== "absent" || observation.agentsSkills.kind !== "absent") {
          return null;
        }
      } else if (stepKind === "create-agents-skills") {
        if (observation.agentsSkills.kind !== "absent") {
          return null;
        }
        if (
          expectedAgents !== null &&
          (observation.agents.kind !== "directory" ||
            !matchesSerializedIdentity(observation.agents.identity, expectedAgents))
        ) {
          return null;
        }
      } else if (stepKind === "create-claude") {
        if (observation.claude.kind !== "absent" || observation.claudeSkills.kind !== "absent") {
          return null;
        }
      } else if (stepKind === "create-claude-skills") {
        if (observation.claudeSkills.kind !== "absent") {
          return null;
        }
        if (
          expectedClaude !== null &&
          (observation.claude.kind !== "directory" ||
            !matchesSerializedIdentity(observation.claude.identity, expectedClaude))
        ) {
          return null;
        }
      }
      observedImages.push(step.preimage);
    }
  }

  return observedImages;
}

function observeUndoSetupSteps(
  operation: SkillJournalOperation,
  plan: SetupUndoPlan,
  observation: Tree.SetupObservation,
): ReadonlyArray<string | null> | null {
  if (!matchesSerializedIdentity(observation.boundary, plan.boundaryIdentity)) {
    return null;
  }
  if (observation.agents.kind === "unexpected" || observation.agentsSkills.kind === "unexpected") {
    return null;
  }
  if (
    plan.includeClaude &&
    (observation.claude.kind === "unexpected" || observation.claudeSkills.kind === "unexpected")
  ) {
    return null;
  }

  const removesAgents = plan.steps.some((step) => step.kind === "remove-agents");
  const removesClaude = plan.steps.some((step) => step.kind === "remove-claude");

  if (plan.expectedParents.agents !== null && !removesAgents) {
    if (
      observation.agents.kind !== "directory" ||
      !matchesSerializedIdentity(observation.agents.identity, plan.expectedParents.agents)
    ) {
      return null;
    }
  }
  if (plan.includeClaude && plan.expectedParents.claude !== null && !removesClaude) {
    if (
      observation.claude.kind !== "directory" ||
      !matchesSerializedIdentity(observation.claude.identity, plan.expectedParents.claude)
    ) {
      return null;
    }
  }

  let seenPending = false;
  const observedImages: Array<string | null> = [];

  for (let ordinal = 0; ordinal < operation.steps.length; ordinal += 1) {
    const step = operation.steps[ordinal]!;
    const spec = plan.steps[ordinal]!;
    if (step.state === "done") {
      if (seenPending || step.receipt === null || step.receipt.kind !== "absent") {
        return null;
      }
      if (spec.kind === "remove-claude-skills") {
        if (observation.claudeSkills.kind !== "absent") {
          return null;
        }
        if (
          observation.claude.kind === "directory" &&
          !matchesSerializedIdentity(observation.claude.identity, spec.claudeParent)
        ) {
          return null;
        }
      } else if (spec.kind === "remove-claude") {
        if (observation.claude.kind !== "absent" || observation.claudeSkills.kind !== "absent") {
          return null;
        }
      } else if (spec.kind === "remove-agents-skills") {
        if (observation.agentsSkills.kind !== "absent") {
          return null;
        }
        if (
          observation.agents.kind === "directory" &&
          !matchesSerializedIdentity(observation.agents.identity, spec.agentsParent)
        ) {
          return null;
        }
      } else if (spec.kind === "remove-agents") {
        if (observation.agents.kind !== "absent" || observation.agentsSkills.kind !== "absent") {
          return null;
        }
      }
      observedImages.push(step.postimage);
    } else {
      seenPending = true;
      if (spec.kind === "remove-claude-skills") {
        if (
          observation.claude.kind !== "directory" ||
          !matchesSerializedIdentity(observation.claude.identity, spec.claudeParent) ||
          observation.claudeSkills.kind !== "link" ||
          observation.claudeSkills.target !== SKILL_SETUP_CLAUDE_ALIAS_TARGET ||
          !matchesSerializedIdentity(observation.claudeSkills.identity, spec.identity)
        ) {
          return null;
        }
      } else if (spec.kind === "remove-claude") {
        if (
          observation.claude.kind !== "directory" ||
          !matchesSerializedIdentity(observation.claude.identity, spec.identity)
        ) {
          return null;
        }
      } else if (spec.kind === "remove-agents-skills") {
        if (
          observation.agents.kind !== "directory" ||
          !matchesSerializedIdentity(observation.agents.identity, spec.agentsParent) ||
          observation.agentsSkills.kind !== "directory" ||
          !matchesSerializedIdentity(observation.agentsSkills.identity, spec.identity)
        ) {
          return null;
        }
      } else if (spec.kind === "remove-agents") {
        if (
          observation.agents.kind !== "directory" ||
          !matchesSerializedIdentity(observation.agents.identity, spec.identity)
        ) {
          return null;
        }
      }
      observedImages.push(step.preimage);
    }
  }

  return observedImages;
}

function createSetupObserver(
  target: Target.SkillMutationTarget["Service"],
  worker: Worker.SkillMutationWorker["Service"],
): SkillOperationObserver {
  return {
    proveTargets: Effect.fn("SkillSetup.observer.proveTargets")(
      function* (operation, rawInnerPlan) {
        if (operation.kind !== "setup") {
          return null;
        }
        const planOption = decodeSetupPersistedPlan(rawInnerPlan);
        if (Option.isNone(planOption)) {
          return null;
        }
        const plan = planOption.value;
        if (plan.steps.length !== operation.steps.length) {
          return null;
        }
        if (plan.mode === "forward" && operation.undoOfOpId !== null) {
          return null;
        }
        if (plan.mode === "undo" && operation.undoOfOpId !== plan.undoOfOpId) {
          return null;
        }
        const expectedProjectId =
          plan.destination.kind === "registered" ? plan.destination.projectId : null;
        if (operation.projectId !== expectedProjectId) {
          return null;
        }
        const boundaryIdentity = parseIdentity(plan.boundaryIdentity);
        const locator: Target.SetupRecoveryLocator =
          plan.destination.kind === "environment"
            ? {
                kind: "environment",
                boundaryIdentity,
                targetIdentity: operation.targetIdentity,
              }
            : {
                kind: "registered",
                projectId: plan.destination.projectId,
                boundaryIdentity,
                targetIdentity: operation.targetIdentity,
              };
        const proved = yield* Effect.result(target.proveSetupRecovery(locator));
        if (Result.isFailure(proved)) {
          return null;
        }
        return [proved.success] satisfies ReadonlyArray<SkillOperationWorkerProof>;
      },
    ),

    observeSteps: Effect.fn("SkillSetup.observer.observeSteps")(
      function* (operation, targets, rawInnerPlan) {
        if (targets.length !== 1) {
          return null;
        }
        const proof = targets[0]!;
        if ("rootKind" in proof) {
          return null;
        }
        const planOption = decodeSetupPersistedPlan(rawInnerPlan);
        if (Option.isNone(planOption)) {
          return null;
        }
        const plan = planOption.value;
        if (plan.steps.length !== operation.steps.length) {
          return null;
        }
        const includeClaude =
          plan.mode === "forward" ? plan.includeClaudeAlias : plan.includeClaude;
        const observed = yield* Effect.result(worker.observeSetup(proof, { includeClaude }));
        if (Result.isFailure(observed)) {
          return null;
        }
        return plan.mode === "forward"
          ? observeForwardSetupSteps(operation, plan, observed.success)
          : observeUndoSetupSteps(operation, plan, observed.success);
      },
    ),

    isSafePartialPrefix: (operation, completedSteps, rawInnerPlan) => {
      if (completedSteps <= 0 || completedSteps >= operation.steps.length) {
        return false;
      }
      return Option.isSome(decodeSetupPersistedPlan(rawInnerPlan));
    },

    buildFinishDetails: (_operation, status, _completedSteps, reason) => {
      const safeReason = sanitizeFinishReason(reason);
      return {
        version: 1,
        ...(safeReason !== undefined ? { reason: safeReason } : {}),
        targets: [
          {
            ordinal: 0,
            status,
            ...(safeReason !== undefined ? { reason: safeReason } : {}),
          },
        ],
      };
    },
  };
}

/** @public Registered in `SkillOperationExecutorConfig` by `layerLowerSkills`. */
export const makeSetupStartupObserver: Effect.Effect<
  SkillOperationObserver,
  never,
  Target.SkillMutationTarget | Worker.SkillMutationWorker
> = Effect.gen(function* () {
  const target = yield* Target.SkillMutationTarget;
  const worker = yield* Worker.SkillMutationWorker;
  return createSetupObserver(target, worker);
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const target = yield* Target.SkillMutationTarget;
  const reviews = yield* Reviews.SkillOperationReviews;
  const journal = yield* Journal.SkillOperationJournal;
  const worker = yield* Worker.SkillMutationWorker;
  const executor = yield* Executor.SkillOperationExecutor;
  const observer = createSetupObserver(target, worker);

  const composeCheckLive = (
    projectId: ProjectId | null,
    expectedWorkspaceRoot: string | null,
    callerCheckLive?: Effect.Effect<boolean, SqlError.SqlError>,
  ): Effect.Effect<boolean, SqlError.SqlError> | undefined => {
    if (projectId === null && callerCheckLive === undefined) {
      return undefined;
    }
    return Effect.gen(function* () {
      if (callerCheckLive !== undefined) {
        const callerLive = yield* callerCheckLive;
        if (!callerLive) {
          return false;
        }
      }
      if (projectId !== null) {
        const [row] = yield* sql<{ readonly workspaceRoot: string }>`
          SELECT workspace_root AS workspaceRoot
          FROM projection_projects
          WHERE project_id = ${projectId} AND deleted_at IS NULL
        `;
        if (row === undefined || row.workspaceRoot !== expectedWorkspaceRoot) {
          return false;
        }
      }
      return true;
    });
  };

  const evaluateUndoForOperation = Effect.fn("SkillSetup.evaluateUndo")(function* (
    session: Target.SkillMutationSession,
    originalOpId: SkillOps.SkillOperationId,
  ): Effect.fn.Return<UndoEvaluation, never> {
    const authResult = yield* Effect.result(Target.requireSkillMutationAuthority(session));
    if (Result.isFailure(authResult)) {
      return { status: "refused", reason: authResult.failure.reason };
    }
    if (!WorkerMain.isSupportedWorkerHost(platform, architecture)) {
      return { status: "refused", reason: "unsupported-platform" };
    }

    const undoRead = yield* Effect.result(journal.readUndo(originalOpId, "filesystem"));
    if (Result.isFailure(undoRead)) {
      const error = undoRead.failure;
      return {
        status: "refused",
        reason: isSqlError(error) ? "storage-error" : "undo-unavailable",
      };
    }

    const original = undoRead.success.operation;
    if (original.kind !== "setup" || original.undoOfOpId !== null) {
      return { status: "refused", reason: "undo-unavailable" };
    }
    if (original.undoneByOpId !== null) {
      return { status: "refused", reason: "already-undone" };
    }

    const owned = extractOwnedComponents(original);
    if (owned === null) {
      return { status: "refused", reason: "undo-unavailable" };
    }

    const provedResult = yield* Effect.result(
      target.proveSetup(session, owned.destination, { includeClaude: owned.includeClaude }),
    );
    if (Result.isFailure(provedResult)) {
      return { status: "refused", reason: provedResult.failure.reason };
    }
    const proved = provedResult.success;
    if (
      proved.targetIdentity !== original.targetIdentity ||
      proved.projectId !== original.projectId ||
      !matchesSerializedIdentity(proved.boundary.identity, owned.boundaryIdentity)
    ) {
      return { status: "refused", reason: "ownership-removed" };
    }

    if (owned.ownedClaudeAlias !== null) {
      if (proved.git.kind !== "owned" || proved.claude?.git.kind !== "checked") {
        return { status: "refused", reason: "ownership-removed" };
      }
      if (proved.claude.git.indexStatus !== "absent" || proved.claude.git.headPresent) {
        return { status: "refused", reason: "alias-tracked-in-git" };
      }
    }

    const observedResult = yield* Effect.result(
      worker.observeSetup(toWorkerSetupProof(proved), { includeClaude: owned.includeClaude }),
    );
    if (Result.isFailure(observedResult)) {
      const reason = observedResult.failure.reason;
      if (reason === "unsupported") {
        return { status: "refused", reason: "unsupported-platform" };
      }
      if (reason === "worker-lost" || reason === "result-undeliverable" || reason === "io") {
        return { status: "refused", reason };
      }
      return { status: "refused", reason: "changed" };
    }

    const observation = observedResult.success;
    if (!matchesSerializedIdentity(observation.boundary, owned.boundaryIdentity)) {
      return { status: "refused", reason: "ownership-removed" };
    }

    // Check pre-existing non-owned parents first so a changed parent gives a distinct reason.
    if (owned.ownedAgentsSkills !== null && owned.ownedAgents === null) {
      if (
        owned.expectedParents.agents === null ||
        observation.agents.kind !== "directory" ||
        !matchesSerializedIdentity(observation.agents.identity, owned.expectedParents.agents)
      ) {
        return { status: "refused", reason: "parent-changed" };
      }
    }
    if (owned.ownedClaudeAlias !== null && owned.ownedClaude === null) {
      if (
        owned.expectedParents.claude === null ||
        observation.claude.kind !== "directory" ||
        !matchesSerializedIdentity(observation.claude.identity, owned.expectedParents.claude)
      ) {
        return { status: "refused", reason: "parent-changed" };
      }
    }

    // Check exact presence and identity of every owned component.
    if (owned.ownedClaudeAlias !== null) {
      if (
        owned.expectedParents.claude === null ||
        observation.claude.kind !== "directory" ||
        !matchesSerializedIdentity(observation.claude.identity, owned.expectedParents.claude) ||
        observation.claudeSkills.kind !== "link" ||
        observation.claudeSkills.target !== SKILL_SETUP_CLAUDE_ALIAS_TARGET ||
        !matchesSerializedIdentity(
          observation.claudeSkills.identity,
          owned.ownedClaudeAlias.identity,
        )
      ) {
        return { status: "refused", reason: "ownership-removed" };
      }
    }
    if (owned.ownedClaude !== null) {
      if (
        observation.claude.kind !== "directory" ||
        !matchesSerializedIdentity(observation.claude.identity, owned.ownedClaude)
      ) {
        return { status: "refused", reason: "ownership-removed" };
      }
    }
    if (owned.ownedAgentsSkills !== null) {
      if (
        owned.expectedParents.agents === null ||
        observation.agents.kind !== "directory" ||
        !matchesSerializedIdentity(observation.agents.identity, owned.expectedParents.agents) ||
        observation.agentsSkills.kind !== "directory" ||
        !matchesSerializedIdentity(observation.agentsSkills.identity, owned.ownedAgentsSkills)
      ) {
        return { status: "refused", reason: "ownership-removed" };
      }
    }
    if (owned.ownedAgents !== null) {
      if (
        observation.agents.kind !== "directory" ||
        !matchesSerializedIdentity(observation.agents.identity, owned.ownedAgents)
      ) {
        return { status: "refused", reason: "ownership-removed" };
      }
    }

    // Refuse used directories before reservation when known.
    if (owned.ownedClaude !== null && observation.claude.kind === "directory") {
      const claudeUsed =
        owned.ownedClaudeAlias !== null
          ? observation.claude.hasOtherEntries
          : !observation.claude.empty;
      if (claudeUsed) {
        return { status: "refused", reason: "directory-not-empty" };
      }
    }
    if (owned.ownedAgentsSkills !== null && observation.agentsSkills.kind === "directory") {
      if (!observation.agentsSkills.empty) {
        return { status: "refused", reason: "directory-not-empty" };
      }
    }
    if (owned.ownedAgents !== null && observation.agents.kind === "directory") {
      const agentsUsed =
        owned.ownedAgentsSkills !== null
          ? observation.agents.hasOtherEntries
          : !observation.agents.empty;
      if (agentsUsed) {
        return { status: "refused", reason: "directory-not-empty" };
      }
    }

    // Pack reverse-order removal steps for owned components only.
    const steps: Array<SetupUndoStepSpec> = [];
    if (owned.ownedClaudeAlias !== null && owned.expectedParents.claude !== null) {
      steps.push({
        kind: "remove-claude-skills",
        claudeParent: owned.expectedParents.claude,
        identity: owned.ownedClaudeAlias.identity,
        targetDigest: CLAUDE_TARGET_DIGEST,
      });
    }
    if (owned.ownedClaude !== null) {
      steps.push({
        kind: "remove-claude",
        identity: owned.ownedClaude,
      });
    }
    if (owned.ownedAgentsSkills !== null && owned.expectedParents.agents !== null) {
      steps.push({
        kind: "remove-agents-skills",
        agentsParent: owned.expectedParents.agents,
        identity: owned.ownedAgentsSkills,
      });
    }
    if (owned.ownedAgents !== null) {
      steps.push({
        kind: "remove-agents",
        identity: owned.ownedAgents,
      });
    }

    const preconditionDigest = undoPreconditionDigest({
      originalOpId,
      destination: owned.destination,
      targetIdentity: proved.targetIdentity,
      boundaryIdentity: owned.boundaryIdentity,
      includeClaude: owned.includeClaude,
      expectedParents: owned.expectedParents,
      steps,
    });

    return {
      status: "ready",
      original,
      proved,
      destination: owned.destination,
      boundaryIdentity: owned.boundaryIdentity,
      includeClaude: owned.includeClaude,
      expectedParents: owned.expectedParents,
      steps,
      preconditionDigest,
    };
  });

  const previewSetup = Effect.fn("SkillSetup.previewSetup")(function* (
    input: SkillSetupPreviewInput,
  ): Effect.fn.Return<SkillSetupPreviewResult, never> {
    const authResult = yield* Effect.result(Target.requireSkillMutationAuthority(input.session));
    if (Result.isFailure(authResult)) {
      return { status: "refused", reason: authResult.failure.reason };
    }
    if (!WorkerMain.isSupportedWorkerHost(platform, architecture)) {
      return { status: "refused", reason: "unsupported-platform" };
    }

    const provedResult = yield* Effect.result(
      target.proveSetup(input.session, input.destination, {
        includeClaude: input.includeClaudeAlias,
      }),
    );
    if (Result.isFailure(provedResult)) {
      return { status: "refused", reason: provedResult.failure.reason };
    }

    const evaluated = evaluateForwardTarget(
      input.destination,
      input.includeClaudeAlias,
      provedResult.success,
    );
    if (evaluated.status === "refused") {
      return evaluated;
    }
    if (evaluated.status === "already-satisfied") {
      return {
        status: "already-satisfied",
        targetIdentity: evaluated.proved.targetIdentity,
        projectId: evaluated.proved.projectId,
        includeClaudeAlias: input.includeClaudeAlias,
        claudeAliasSatisfiedByTracked: evaluated.claudeAliasSatisfiedByTracked,
      };
    }

    const reviewMetadata: SetupForwardReviewMetadata = {
      setupReviewVersion: 1,
      mode: "forward",
      destination: evaluated.destination,
      boundaryIdentity: evaluated.boundaryIdentity,
      workspaceRoot: evaluated.proved.workspaceRoot,
      includeClaudeAlias: input.includeClaudeAlias,
      initial: evaluated.initial,
      steps: evaluated.steps,
      preconditionDigest: evaluated.preconditionDigest,
    };

    const issuedResult = yield* Effect.result(
      reviews.issue({
        environmentId: input.environmentId,
        sessionId: input.session.sessionId,
        authority: input.session.authority,
        scopes: input.session.scopes,
        operationClass: "filesystem",
        action: "setup",
        evidence: {
          targetIdentity: evaluated.proved.targetIdentity,
          version: evaluated.preconditionDigest,
          metadata: reviewMetadata,
        },
        sourceGeneration: null,
      }),
    );
    if (Result.isFailure(issuedResult)) {
      return { status: "refused", reason: issuedResult.failure.reason };
    }

    return {
      status: "ready",
      reviewId: issuedResult.success.reviewId,
      expiresAt: issuedResult.success.expiresAt,
      targetIdentity: evaluated.proved.targetIdentity,
      projectId: evaluated.proved.projectId,
      includeClaudeAlias: input.includeClaudeAlias,
      claudeAliasSatisfiedByTracked: evaluated.claudeAliasSatisfiedByTracked,
      steps: evaluated.steps,
      preconditionDigest: evaluated.preconditionDigest,
    };
  });

  const validateForwardAgainstReview = Effect.fn("SkillSetup.validateForwardReview")(function* (
    session: Target.SkillMutationSession,
    review: Reviews.SkillOperationReview,
  ) {
    if (review.action !== "setup") {
      return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
    }
    const metadataOption = decodeForwardReviewMetadata(review.evidence.metadata);
    if (Option.isNone(metadataOption)) {
      return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
    }
    const metadata = metadataOption.value;
    if (metadata.preconditionDigest !== review.evidence.version) {
      return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
    }

    const provedResult = yield* Effect.result(
      target.proveSetup(session, metadata.destination, {
        includeClaude: metadata.includeClaudeAlias,
      }),
    );
    if (Result.isFailure(provedResult)) {
      return yield* new SkillOperationExecutorError({ reason: "changed" });
    }

    const evaluated = evaluateForwardTarget(
      metadata.destination,
      metadata.includeClaudeAlias,
      provedResult.success,
    );
    if (
      evaluated.status !== "ready" ||
      evaluated.proved.targetIdentity !== review.evidence.targetIdentity ||
      evaluated.proved.workspaceRoot !== metadata.workspaceRoot ||
      evaluated.preconditionDigest !== metadata.preconditionDigest
    ) {
      return yield* new SkillOperationExecutorError({ reason: "changed" });
    }
    return { metadata, evaluated };
  });

  const applySetup = Effect.fn("SkillSetup.applySetup")(function* (input: SkillSetupApplyInput) {
    return yield* executor.execute({
      session: input.session,
      environmentId: input.environmentId,
      reviewId: input.reviewId,
      requestId: input.requestId,
      operationClass: "filesystem",
      direction: "forward",
      prepare: (review) => Effect.asVoid(validateForwardAgainstReview(input.session, review)),
      seal: Effect.fn("SkillSetup.applySetup.seal")(function* (claimedReview) {
        const { metadata, evaluated } = yield* validateForwardAgainstReview(
          input.session,
          claimedReview,
        );
        const { proved, destination, boundaryIdentity, initial, steps, preconditionDigest } =
          evaluated;
        const createdState: {
          agents: SkillTreeIdentity | null;
          agentsSkills: SkillTreeIdentity | null;
          claude: SkillTreeIdentity | null;
        } = {
          agents: initial.agents ? parseIdentity(initial.agents) : null,
          agentsSkills: initial.agentsSkills ? parseIdentity(initial.agentsSkills) : null,
          claude: initial.claude ? parseIdentity(initial.claude) : null,
        };

        const planSteps: Array<Executor.SkillOperationStep> = steps.map((stepKind) => {
          const { preimage, postimage } = forwardStepImages(boundaryIdentity, initial, stepKind);
          return {
            preimage,
            postimage,
            undo: null,
            run: Effect.fn("SkillSetup.applySetup.step")(function* () {
              const freshResult = yield* Effect.result(
                target.proveSetup(input.session, destination, {
                  includeClaude: metadata.includeClaudeAlias,
                }),
              );
              if (Result.isFailure(freshResult)) {
                return {
                  kind: "conflict",
                  reason: freshResult.failure.reason,
                } satisfies Executor.SkillOperationStepResult;
              }
              const fresh = freshResult.success;
              if (
                fresh.targetIdentity !== proved.targetIdentity ||
                !matchesSerializedIdentity(fresh.boundary.identity, boundaryIdentity)
              ) {
                return {
                  kind: "conflict",
                  reason: "changed",
                } satisfies Executor.SkillOperationStepResult;
              }

              const workerProof = toWorkerSetupProof(fresh);
              if (stepKind === "create-agents") {
                if (fresh.parents[0] !== null || fresh.parents[1] !== null) {
                  return {
                    kind: "conflict",
                    reason: "changed",
                  } satisfies Executor.SkillOperationStepResult;
                }
                const image = yield* worker.createSetupParent(workerProof, [null, null]);
                if (image[0] === null || image[1] !== null) {
                  return {
                    kind: "repair-required",
                    reason: "unexpected-setup-image",
                  } satisfies Executor.SkillOperationStepResult;
                }
                createdState.agents = image[0];
                return {
                  kind: "done",
                  receipt: {
                    version: 1,
                    kind: "setup",
                    parents: [serializeIdentity(image[0]), null],
                    alias: null,
                  },
                } satisfies Executor.SkillOperationStepResult;
              }

              if (stepKind === "create-agents-skills") {
                if (
                  createdState.agents === null ||
                  fresh.parents[0] === null ||
                  fresh.parents[1] !== null ||
                  fresh.parents[0].identity.dev !== createdState.agents.dev ||
                  fresh.parents[0].identity.ino !== createdState.agents.ino
                ) {
                  return {
                    kind: "conflict",
                    reason: "changed",
                  } satisfies Executor.SkillOperationStepResult;
                }
                const image = yield* worker.createSetupParent(workerProof, [
                  createdState.agents,
                  null,
                ]);
                if (image[0] === null || image[1] === null) {
                  return {
                    kind: "repair-required",
                    reason: "unexpected-setup-image",
                  } satisfies Executor.SkillOperationStepResult;
                }
                createdState.agentsSkills = image[1];
                return {
                  kind: "done",
                  receipt: {
                    version: 1,
                    kind: "setup",
                    parents: [serializeIdentity(image[0]), serializeIdentity(image[1])],
                    alias: null,
                  },
                } satisfies Executor.SkillOperationStepResult;
              }

              const claudeGitReady =
                fresh.git.kind === "owned" &&
                fresh.claude !== null &&
                fresh.claude.git.kind === "checked" &&
                fresh.claude.git.coreSymlinks &&
                fresh.claude.git.indexStatus === "absent" &&
                !fresh.claude.git.headPresent;

              if (stepKind === "create-claude") {
                if (
                  !claudeGitReady ||
                  createdState.agents === null ||
                  createdState.agentsSkills === null ||
                  fresh.parents[0] === null ||
                  fresh.parents[1] === null ||
                  fresh.parents[0].identity.dev !== createdState.agents.dev ||
                  fresh.parents[0].identity.ino !== createdState.agents.ino ||
                  fresh.parents[1].identity.dev !== createdState.agentsSkills.dev ||
                  fresh.parents[1].identity.ino !== createdState.agentsSkills.ino ||
                  fresh.claude?.parent !== null ||
                  fresh.claude?.alias.kind !== "absent"
                ) {
                  return {
                    kind: "conflict",
                    reason: "changed",
                  } satisfies Executor.SkillOperationStepResult;
                }
                const claudeIdentity = yield* worker.createSetupClaudeParent(workerProof, [
                  createdState.agents,
                  createdState.agentsSkills,
                ]);
                createdState.claude = claudeIdentity;
                return {
                  kind: "done",
                  receipt: {
                    version: 1,
                    kind: "setup",
                    parents: [
                      serializeIdentity(createdState.agents),
                      serializeIdentity(createdState.agentsSkills),
                      serializeIdentity(claudeIdentity),
                    ],
                    alias: null,
                  },
                } satisfies Executor.SkillOperationStepResult;
              }

              // create-claude-skills
              if (
                !claudeGitReady ||
                createdState.agents === null ||
                createdState.agentsSkills === null ||
                createdState.claude === null ||
                fresh.parents[0] === null ||
                fresh.parents[1] === null ||
                fresh.parents[0].identity.dev !== createdState.agents.dev ||
                fresh.parents[0].identity.ino !== createdState.agents.ino ||
                fresh.parents[1].identity.dev !== createdState.agentsSkills.dev ||
                fresh.parents[1].identity.ino !== createdState.agentsSkills.ino ||
                fresh.claude?.parent === null ||
                fresh.claude?.parent === undefined ||
                fresh.claude.parent.identity.dev !== createdState.claude.dev ||
                fresh.claude.parent.identity.ino !== createdState.claude.ino ||
                fresh.claude.alias.kind !== "absent"
              ) {
                return {
                  kind: "conflict",
                  reason: "changed",
                } satisfies Executor.SkillOperationStepResult;
              }
              const aliasLink = yield* worker.createSetupClaudeAlias(
                workerProof,
                [createdState.agents, createdState.agentsSkills],
                createdState.claude,
              );
              if (aliasLink.target !== SKILL_SETUP_CLAUDE_ALIAS_TARGET) {
                return {
                  kind: "repair-required",
                  reason: "unexpected-setup-alias",
                } satisfies Executor.SkillOperationStepResult;
              }
              return {
                kind: "done",
                receipt: {
                  version: 1,
                  kind: "setup",
                  parents: [
                    serializeIdentity(createdState.agents),
                    serializeIdentity(createdState.agentsSkills),
                    serializeIdentity(createdState.claude),
                  ],
                  alias: {
                    identity: serializeIdentity(aliasLink.identity),
                    targetDigest: CLAUDE_TARGET_DIGEST,
                  },
                },
              } satisfies Executor.SkillOperationStepResult;
            }),
          };
        });

        const persistedPlan: SetupForwardPlan = {
          setupVersion: 1,
          mode: "forward",
          destination,
          boundaryIdentity,
          includeClaudeAlias: metadata.includeClaudeAlias,
          initial,
          steps,
        };
        const checkLive = composeCheckLive(proved.projectId, proved.workspaceRoot, input.checkLive);
        return {
          kind: "setup",
          targetIdentity: proved.targetIdentity,
          preconditionDigest,
          operationClasses: proved.operationClasses,
          projectId: proved.projectId,
          claims: buildSetupClaims(proved, steps),
          plan: persistedPlan,
          steps: planSteps,
          ...(checkLive !== undefined ? { checkLive } : {}),
          observer,
        } satisfies Executor.SkillOperationSealedPlan;
      }),
    });
  });

  const previewUndoSetup = Effect.fn("SkillSetup.previewUndoSetup")(function* (
    input: SkillSetupUndoPreviewInput,
  ): Effect.fn.Return<SkillSetupUndoPreviewResult, never> {
    const evaluated = yield* evaluateUndoForOperation(input.session, input.opId);
    if (evaluated.status === "refused") {
      return evaluated;
    }

    const reviewMetadata: SetupUndoReviewMetadata = {
      setupReviewVersion: 1,
      mode: "undo",
      originalOpId: input.opId,
      destination: evaluated.destination,
      boundaryIdentity: evaluated.boundaryIdentity,
      workspaceRoot: evaluated.proved.workspaceRoot,
      includeClaude: evaluated.includeClaude,
      expectedParents: evaluated.expectedParents,
      steps: evaluated.steps,
      preconditionDigest: evaluated.preconditionDigest,
    };

    const issuedResult = yield* Effect.result(
      reviews.issue({
        environmentId: input.environmentId,
        sessionId: input.session.sessionId,
        authority: input.session.authority,
        scopes: input.session.scopes,
        operationClass: "filesystem",
        action: "undo-setup",
        evidence: {
          targetIdentity: evaluated.proved.targetIdentity,
          version: evaluated.preconditionDigest,
          metadata: reviewMetadata,
        },
        sourceGeneration: null,
      }),
    );
    if (Result.isFailure(issuedResult)) {
      return { status: "refused", reason: issuedResult.failure.reason };
    }

    return {
      status: "ready",
      reviewId: issuedResult.success.reviewId,
      expiresAt: issuedResult.success.expiresAt,
      originalOpId: input.opId,
      targetIdentity: evaluated.proved.targetIdentity,
      projectId: evaluated.proved.projectId,
      steps: evaluated.steps.map((step) => step.kind),
      preconditionDigest: evaluated.preconditionDigest,
    };
  });

  const validateUndoAgainstReview = Effect.fn("SkillSetup.validateUndoReview")(function* (
    session: Target.SkillMutationSession,
    review: Reviews.SkillOperationReview,
  ) {
    if (review.action !== "undo-setup") {
      return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
    }
    const metadataOption = decodeUndoReviewMetadata(review.evidence.metadata);
    if (Option.isNone(metadataOption)) {
      return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
    }
    const metadata = metadataOption.value;
    if (metadata.preconditionDigest !== review.evidence.version) {
      return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
    }

    const evaluated = yield* evaluateUndoForOperation(session, metadata.originalOpId);
    if (
      evaluated.status !== "ready" ||
      evaluated.proved.targetIdentity !== review.evidence.targetIdentity ||
      evaluated.proved.workspaceRoot !== metadata.workspaceRoot ||
      evaluated.preconditionDigest !== metadata.preconditionDigest
    ) {
      return yield* new SkillOperationExecutorError({ reason: "changed" });
    }
    return { metadata, evaluated };
  });

  const applyUndoSetup = Effect.fn("SkillSetup.applyUndoSetup")(function* (
    input: SkillSetupUndoApplyInput,
  ) {
    return yield* executor.execute({
      session: input.session,
      environmentId: input.environmentId,
      reviewId: input.reviewId,
      requestId: input.requestId,
      operationClass: "filesystem",
      direction: "undo",
      prepare: (review) => Effect.asVoid(validateUndoAgainstReview(input.session, review)),
      seal: Effect.fn("SkillSetup.applyUndoSetup.seal")(function* (claimedReview) {
        const { metadata, evaluated } = yield* validateUndoAgainstReview(
          input.session,
          claimedReview,
        );
        const {
          proved,
          destination,
          boundaryIdentity,
          includeClaude,
          expectedParents,
          steps,
          preconditionDigest,
        } = evaluated;

        const planSteps: Array<Executor.SkillOperationStep> = steps.map((spec) => {
          const { preimage, postimage } = undoStepImages(boundaryIdentity, spec);
          return {
            preimage,
            postimage,
            undo: null,
            run: Effect.fn("SkillSetup.applyUndoSetup.step")(function* () {
              const needsClaudeProof =
                spec.kind === "remove-claude-skills" || spec.kind === "remove-claude";
              const freshResult = yield* Effect.result(
                target.proveSetup(input.session, destination, {
                  includeClaude: needsClaudeProof,
                }),
              );
              if (Result.isFailure(freshResult)) {
                return {
                  kind: "conflict",
                  reason: freshResult.failure.reason,
                } satisfies Executor.SkillOperationStepResult;
              }
              const fresh = freshResult.success;
              if (
                fresh.targetIdentity !== proved.targetIdentity ||
                !matchesSerializedIdentity(fresh.boundary.identity, boundaryIdentity)
              ) {
                return {
                  kind: "conflict",
                  reason: "changed",
                } satisfies Executor.SkillOperationStepResult;
              }
              const workerProof = toWorkerSetupProof(fresh);

              if (spec.kind === "remove-claude-skills") {
                if (
                  fresh.git.kind !== "owned" ||
                  fresh.claude === null ||
                  fresh.claude.git.kind !== "checked" ||
                  fresh.claude.git.indexStatus !== "absent" ||
                  fresh.claude.git.headPresent
                ) {
                  return {
                    kind: "conflict",
                    reason: "alias-tracked-in-git",
                  } satisfies Executor.SkillOperationStepResult;
                }
                if (
                  fresh.claude.parent === null ||
                  !matchesSerializedIdentity(fresh.claude.parent.identity, spec.claudeParent)
                ) {
                  return {
                    kind: "conflict",
                    reason: "parent-changed",
                  } satisfies Executor.SkillOperationStepResult;
                }
                yield* worker.removeSetupClaudeAlias(
                  workerProof,
                  parseIdentity(spec.claudeParent),
                  {
                    kind: "link",
                    target: SKILL_SETUP_CLAUDE_ALIAS_TARGET,
                    identity: parseIdentity(spec.identity),
                  },
                );
                return {
                  kind: "done",
                  receipt: { version: 1, kind: "absent" },
                } satisfies Executor.SkillOperationStepResult;
              }

              if (spec.kind === "remove-claude") {
                if (
                  fresh.claude?.parent === null ||
                  fresh.claude?.parent === undefined ||
                  !matchesSerializedIdentity(fresh.claude.parent.identity, spec.identity)
                ) {
                  return {
                    kind: "conflict",
                    reason: "ownership-removed",
                  } satisfies Executor.SkillOperationStepResult;
                }
                yield* worker.removeSetupDirectory(
                  workerProof,
                  "claude",
                  parseIdentity(spec.identity),
                );
                return {
                  kind: "done",
                  receipt: { version: 1, kind: "absent" },
                } satisfies Executor.SkillOperationStepResult;
              }

              if (spec.kind === "remove-agents-skills") {
                if (
                  fresh.parents[0] === null ||
                  !matchesSerializedIdentity(fresh.parents[0].identity, spec.agentsParent)
                ) {
                  return {
                    kind: "conflict",
                    reason: "parent-changed",
                  } satisfies Executor.SkillOperationStepResult;
                }
                if (
                  fresh.parents[1] === null ||
                  !matchesSerializedIdentity(fresh.parents[1].identity, spec.identity)
                ) {
                  return {
                    kind: "conflict",
                    reason: "ownership-removed",
                  } satisfies Executor.SkillOperationStepResult;
                }
                yield* worker.removeSetupDirectory(
                  workerProof,
                  "agents-skills",
                  parseIdentity(spec.identity),
                );
                return {
                  kind: "done",
                  receipt: { version: 1, kind: "absent" },
                } satisfies Executor.SkillOperationStepResult;
              }

              // remove-agents
              if (
                fresh.parents[0] === null ||
                !matchesSerializedIdentity(fresh.parents[0].identity, spec.identity)
              ) {
                return {
                  kind: "conflict",
                  reason: "ownership-removed",
                } satisfies Executor.SkillOperationStepResult;
              }
              yield* worker.removeSetupDirectory(
                workerProof,
                "agents",
                parseIdentity(spec.identity),
              );
              return {
                kind: "done",
                receipt: { version: 1, kind: "absent" },
              } satisfies Executor.SkillOperationStepResult;
            }),
          };
        });

        const persistedPlan: SetupUndoPlan = {
          setupVersion: 1,
          mode: "undo",
          undoOfOpId: metadata.originalOpId,
          destination,
          boundaryIdentity,
          includeClaude,
          expectedParents,
          steps,
        };
        const checkLive = composeCheckLive(proved.projectId, proved.workspaceRoot, input.checkLive);
        return {
          kind: "setup",
          targetIdentity: proved.targetIdentity,
          preconditionDigest,
          operationClasses: proved.operationClasses,
          projectId: proved.projectId,
          claims: buildSetupClaims(
            proved,
            steps.map((step) => step.kind),
          ),
          related: { opId: metadata.originalOpId, purpose: "undo" },
          plan: persistedPlan,
          steps: planSteps,
          ...(checkLive !== undefined ? { checkLive } : {}),
          observer,
        } satisfies Executor.SkillOperationSealedPlan;
      }),
    });
  });

  return SkillSetup.of({
    previewSetup,
    applySetup,
    previewUndoSetup,
    applyUndoSetup,
  });
});

/** @public Consumed by S2-C placement facade and lower runtime. */
export class SkillSetup extends Context.Service<
  SkillSetup,
  {
    readonly previewSetup: (
      input: SkillSetupPreviewInput,
    ) => Effect.Effect<SkillSetupPreviewResult, never>;
    readonly applySetup: (
      input: SkillSetupApplyInput,
    ) => Effect.Effect<Executor.SkillOperationExecuteResult, Executor.SkillOperationExecutorError>;
    readonly previewUndoSetup: (
      input: SkillSetupUndoPreviewInput,
    ) => Effect.Effect<SkillSetupUndoPreviewResult, never>;
    readonly applyUndoSetup: (
      input: SkillSetupUndoApplyInput,
    ) => Effect.Effect<Executor.SkillOperationExecuteResult, Executor.SkillOperationExecutorError>;
  }
>()("t3/skills/skillSetup") {}

/** @public Provided in `layerLowerSkills`. */
export const layer = Layer.effect(SkillSetup, make);
