// @effect-diagnostics-next-line nodeBuiltinImport:off -- Domain-separated SHA-256 digests for Setup plans and step images.
import * as NodeCrypto from "node:crypto";

import { ProjectId } from "@t3tools/contracts";
import { LibraryContentDigest } from "@t3tools/contracts/library";
import * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { sha256Digest } from "../library/libraryRevision.ts";
import * as Target from "./SkillMutationTarget.ts";
import type * as Tree from "./SkillMutationTree.ts";
import * as Worker from "./SkillMutationWorker.ts";
import type {
  SkillJournalOperation,
  SkillOperationObserver,
  SkillOperationWorkerProof,
} from "./SkillOperationObservation.ts";
import type { SkillTreeIdentity } from "./skillTreeObservation.ts";

export const SKILL_SETUP_CLAUDE_ALIAS_TARGET = "../.agents/skills" as const;
export const CLAUDE_TARGET_DIGEST = sha256Digest(SKILL_SETUP_CLAUDE_ALIAS_TARGET);
export const STRICT_SCHEMA = { onExcessProperty: "error" } as const;
const SAFE_REASON_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

export const SetupForwardStepKindSchema = Schema.Literals([
  "create-agents",
  "create-agents-skills",
  "create-claude",
  "create-claude-skills",
]);
export type SetupForwardStepKind = typeof SetupForwardStepKindSchema.Type;

export const SetupUndoStepKindSchema = Schema.Literals([
  "remove-claude-skills",
  "remove-claude",
  "remove-agents-skills",
  "remove-agents",
]);
export type SetupUndoStepKind = typeof SetupUndoStepKindSchema.Type;

export const PreconditionDigestSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const DecimalIdSchema = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9][0-9]{0,20})$/u));

export const SerializedIdentitySchema = Schema.Struct({
  dev: DecimalIdSchema,
  ino: DecimalIdSchema,
});
export type SerializedIdentity = typeof SerializedIdentitySchema.Type;

export const SetupDestinationSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("environment") }),
  Schema.Struct({ kind: Schema.Literal("registered"), projectId: ProjectId }),
]);
export type SetupDestination = typeof SetupDestinationSchema.Type;

export const SetupAliasReceiptRefSchema = Schema.Struct({
  identity: SerializedIdentitySchema,
  targetDigest: LibraryContentDigest,
});
export type SetupAliasReceiptRef = typeof SetupAliasReceiptRefSchema.Type;

export const SetupForwardInitialSchema = Schema.Struct({
  agents: Schema.NullOr(SerializedIdentitySchema),
  agentsSkills: Schema.NullOr(SerializedIdentitySchema),
  claude: Schema.NullOr(SerializedIdentitySchema),
  claudeSkills: Schema.NullOr(SetupAliasReceiptRefSchema),
});
export type SetupForwardInitial = typeof SetupForwardInitialSchema.Type;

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
export type SetupForwardPlan = typeof SetupForwardPlanSchema.Type;

export const SetupUndoStepSpecSchema = Schema.Union([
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
export type SetupUndoStepSpec = typeof SetupUndoStepSpecSchema.Type;

export const SetupUndoExpectedParentsSchema = Schema.Struct({
  agents: Schema.NullOr(SerializedIdentitySchema),
  claude: Schema.NullOr(SerializedIdentitySchema),
});
export type SetupUndoExpectedParents = typeof SetupUndoExpectedParentsSchema.Type;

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
export type SetupUndoPlan = typeof SetupUndoPlanSchema.Type;

const SetupPersistedPlanSchema = Schema.Union([SetupForwardPlanSchema, SetupUndoPlanSchema]);
const decodeSetupPersistedPlanUnknown = Schema.decodeUnknownOption(SetupPersistedPlanSchema);
const decodeSetupForwardPlanUnknown = Schema.decodeUnknownOption(SetupForwardPlanSchema);
const decodeSetupUndoPlanUnknown = Schema.decodeUnknownOption(SetupUndoPlanSchema);

function decodeSetupPersistedPlan(value: unknown) {
  return decodeSetupPersistedPlanUnknown(value, STRICT_SCHEMA);
}

export function decodeSetupForwardPlan(value: unknown) {
  return decodeSetupForwardPlanUnknown(value, STRICT_SCHEMA);
}

export function decodeSetupUndoPlan(value: unknown) {
  return decodeSetupUndoPlanUnknown(value, STRICT_SCHEMA);
}

export function sha256Hex(input: string): string {
  return NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export function serializeIdentity(identity: SkillTreeIdentity): SerializedIdentity {
  return {
    dev: identity.dev.toString(),
    ino: identity.ino.toString(),
  };
}

export function parseIdentity(identity: SerializedIdentity): SkillTreeIdentity {
  return {
    dev: BigInt(identity.dev),
    ino: BigInt(identity.ino),
  };
}

export function sameSerializedIdentity(
  left: SerializedIdentity | null,
  right: SerializedIdentity | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return left.dev === right.dev && left.ino === right.ino;
}

export function matchesSerializedIdentity(
  actual: SkillTreeIdentity,
  expected: SerializedIdentity,
): boolean {
  return actual.dev.toString() === expected.dev && actual.ino.toString() === expected.ino;
}

export function toWorkerSetupProof(proved: Target.ProvedSetupTarget): Target.ProvedSetupParents {
  return {
    boundary: proved.boundary,
    parents: proved.parents,
    targetIdentity: proved.targetIdentity,
  };
}

export function touchesClaudeSetupSteps(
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

function sanitizeFinishReason(reason?: string): string | undefined {
  if (reason === undefined) {
    return undefined;
  }
  return SAFE_REASON_PATTERN.test(reason) ? reason : undefined;
}

function setupStepImage(
  direction: "forward" | "undo",
  phase: "preimage" | "postimage",
  payload: unknown,
): string {
  return sha256Hex(`t3-skill-setup:v1\0${direction}\0${phase}\0${JSON.stringify(payload)}`);
}

export function forwardStepImages(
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

export function undoStepImages(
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

export type InterpretedForwardStep =
  | {
      readonly ordinal: number;
      readonly stepKind: "create-agents";
      readonly state: "done";
      readonly createdIdentity: SerializedIdentity;
    }
  | {
      readonly ordinal: number;
      readonly stepKind: "create-agents-skills";
      readonly state: "done";
      readonly parentAgents: SerializedIdentity;
      readonly createdIdentity: SerializedIdentity;
    }
  | {
      readonly ordinal: number;
      readonly stepKind: "create-claude";
      readonly state: "done";
      readonly createdIdentity: SerializedIdentity;
    }
  | {
      readonly ordinal: number;
      readonly stepKind: "create-claude-skills";
      readonly state: "done";
      readonly parentClaude: SerializedIdentity;
      readonly createdAlias: SetupAliasReceiptRef;
    }
  | {
      readonly ordinal: number;
      readonly stepKind: SetupForwardStepKind;
      readonly state: "pending";
      readonly expectedAgents: SerializedIdentity | null;
      readonly expectedClaude: SerializedIdentity | null;
    };

export type ForwardReceiptPrefix = {
  readonly doneCount: number;
  readonly ownedAgents: SerializedIdentity | null;
  readonly ownedAgentsSkills: SerializedIdentity | null;
  readonly ownedClaude: SerializedIdentity | null;
  readonly ownedClaudeAlias: SetupAliasReceiptRef | null;
  readonly steps: ReadonlyArray<InterpretedForwardStep>;
};

/**
 * Single receipt-prefix interpreter for Forward Setup used by both Undo ownership extraction
 * and start-up recovery. Rejects non-contiguous prefixes, identity-chain drift, and malformed
 * receipts (including a non-null second parent on `create-agents`).
 */
export function interpretForwardReceiptPrefix(
  operation: SkillJournalOperation,
  plan: SetupForwardPlan,
): ForwardReceiptPrefix | null {
  if (plan.steps.length !== operation.steps.length) {
    return null;
  }

  let doneCount = 0;
  let ownedAgents: SerializedIdentity | null = null;
  let ownedAgentsSkills: SerializedIdentity | null = null;
  let ownedClaude: SerializedIdentity | null = null;
  let ownedClaudeAlias: SetupAliasReceiptRef | null = null;
  let currentAgents = plan.initial.agents;
  let currentAgentsSkills = plan.initial.agentsSkills;
  let currentClaude = plan.initial.claude;
  let seenPending = false;
  const interpretedSteps: Array<InterpretedForwardStep> = [];

  for (let ordinal = 0; ordinal < operation.steps.length; ordinal += 1) {
    const step = operation.steps[ordinal]!;
    const stepKind = plan.steps[ordinal]!;
    if (step.state === "pending") {
      seenPending = true;
      interpretedSteps.push({
        ordinal,
        stepKind,
        state: "pending",
        expectedAgents: currentAgents,
        expectedClaude: currentClaude,
      });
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
      if (
        receipt.alias !== null ||
        receipt.parents.length !== 2 ||
        parentAgents === null ||
        parentAgentsSkills !== null
      ) {
        return null;
      }
      ownedAgents = parentAgents;
      currentAgents = parentAgents;
      interpretedSteps.push({
        ordinal,
        stepKind,
        state: "done",
        createdIdentity: parentAgents,
      });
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
      currentAgentsSkills = parentAgentsSkills;
      interpretedSteps.push({
        ordinal,
        stepKind,
        state: "done",
        parentAgents: currentAgents,
        createdIdentity: parentAgentsSkills,
      });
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
      currentClaude = parentClaude;
      interpretedSteps.push({
        ordinal,
        stepKind,
        state: "done",
        createdIdentity: parentClaude,
      });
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
      interpretedSteps.push({
        ordinal,
        stepKind,
        state: "done",
        parentClaude: currentClaude,
        createdAlias: receipt.alias,
      });
    }
    doneCount += 1;
  }

  return {
    doneCount,
    ownedAgents,
    ownedAgentsSkills,
    ownedClaude,
    ownedClaudeAlias,
    steps: interpretedSteps,
  };
}

export type UndoReceiptPrefix = {
  readonly doneCount: number;
  readonly removedSteps: ReadonlyArray<SetupUndoStepSpec>;
  readonly remainingSteps: ReadonlyArray<SetupUndoStepSpec>;
};

/**
 * Single receipt-prefix interpreter for Undo Setup used by both remainder planning and
 * start-up recovery. Rejects non-contiguous prefixes and non-absence receipts.
 */
export function interpretUndoReceiptPrefix(
  operation: SkillJournalOperation,
  plan: SetupUndoPlan,
): UndoReceiptPrefix | null {
  if (plan.steps.length !== operation.steps.length) {
    return null;
  }

  const removedSteps: Array<SetupUndoStepSpec> = [];
  const remainingSteps: Array<SetupUndoStepSpec> = [];
  let seenPending = false;

  for (let ordinal = 0; ordinal < operation.steps.length; ordinal += 1) {
    const step = operation.steps[ordinal]!;
    const spec = plan.steps[ordinal]!;
    if (step.state === "pending") {
      seenPending = true;
      remainingSteps.push(spec);
      continue;
    }
    if (seenPending || step.receipt === null || step.receipt.kind !== "absent") {
      return null;
    }
    removedSteps.push(spec);
  }

  return {
    doneCount: removedSteps.length,
    removedSteps,
    remainingSteps,
  };
}

export function observeForwardSetupSteps(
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

  const interpreted = interpretForwardReceiptPrefix(operation, plan);
  if (interpreted === null) {
    return null;
  }

  const observedImages: Array<string | null> = [];
  for (const interpretedStep of interpreted.steps) {
    const step = operation.steps[interpretedStep.ordinal]!;
    if (interpretedStep.state === "done") {
      if (interpretedStep.stepKind === "create-agents") {
        if (
          observation.agents.kind !== "directory" ||
          !matchesSerializedIdentity(observation.agents.identity, interpretedStep.createdIdentity)
        ) {
          return null;
        }
      } else if (interpretedStep.stepKind === "create-agents-skills") {
        if (
          observation.agents.kind !== "directory" ||
          !matchesSerializedIdentity(observation.agents.identity, interpretedStep.parentAgents) ||
          observation.agentsSkills.kind !== "directory" ||
          !matchesSerializedIdentity(
            observation.agentsSkills.identity,
            interpretedStep.createdIdentity,
          )
        ) {
          return null;
        }
      } else if (interpretedStep.stepKind === "create-claude") {
        if (
          observation.claude.kind !== "directory" ||
          !matchesSerializedIdentity(observation.claude.identity, interpretedStep.createdIdentity)
        ) {
          return null;
        }
      } else if (interpretedStep.stepKind === "create-claude-skills") {
        if (
          observation.claude.kind !== "directory" ||
          !matchesSerializedIdentity(observation.claude.identity, interpretedStep.parentClaude) ||
          observation.claudeSkills.kind !== "link" ||
          observation.claudeSkills.target !== SKILL_SETUP_CLAUDE_ALIAS_TARGET ||
          !matchesSerializedIdentity(
            observation.claudeSkills.identity,
            interpretedStep.createdAlias.identity,
          )
        ) {
          return null;
        }
      }
      observedImages.push(step.postimage);
    } else {
      if (interpretedStep.stepKind === "create-agents") {
        if (observation.agents.kind !== "absent" || observation.agentsSkills.kind !== "absent") {
          return null;
        }
      } else if (interpretedStep.stepKind === "create-agents-skills") {
        if (observation.agentsSkills.kind !== "absent") {
          return null;
        }
        if (
          interpretedStep.expectedAgents !== null &&
          (observation.agents.kind !== "directory" ||
            !matchesSerializedIdentity(observation.agents.identity, interpretedStep.expectedAgents))
        ) {
          return null;
        }
      } else if (interpretedStep.stepKind === "create-claude") {
        if (observation.claude.kind !== "absent" || observation.claudeSkills.kind !== "absent") {
          return null;
        }
      } else if (interpretedStep.stepKind === "create-claude-skills") {
        if (observation.claudeSkills.kind !== "absent") {
          return null;
        }
        if (
          interpretedStep.expectedClaude !== null &&
          (observation.claude.kind !== "directory" ||
            !matchesSerializedIdentity(observation.claude.identity, interpretedStep.expectedClaude))
        ) {
          return null;
        }
      }
      observedImages.push(step.preimage);
    }
  }

  return observedImages;
}

export function observeUndoSetupSteps(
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

  const interpreted = interpretUndoReceiptPrefix(operation, plan);
  if (interpreted === null) {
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

  const observedImages: Array<string | null> = [];
  for (let ordinal = 0; ordinal < operation.steps.length; ordinal += 1) {
    const step = operation.steps[ordinal]!;
    const spec = plan.steps[ordinal]!;
    if (ordinal < interpreted.doneCount) {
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

export function createSetupObserver(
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
        const observation = observed.success;
        if (includeClaude && observation.claude.kind === "directory") {
          const claudeAliasIdentity =
            observation.claudeSkills.kind !== "absent" &&
            observation.claudeSkills.kind !== "unexpected"
              ? observation.claudeSkills.identity
              : null;
          const spelling = yield* Effect.result(
            target.proveSetupClaudeSpelling({
              boundary: proof.boundary,
              claudeParentIdentity: observation.claude.identity,
              claudeAliasIdentity,
            }),
          );
          if (Result.isFailure(spelling)) {
            return null;
          }
        }
        return plan.mode === "forward"
          ? observeForwardSetupSteps(operation, plan, observation)
          : observeUndoSetupSteps(operation, plan, observation);
      },
    ),

    isSafePartialPrefix: (operation, completedSteps, rawInnerPlan) => {
      if (completedSteps <= 0 || completedSteps >= operation.steps.length) {
        return false;
      }
      const planOption = decodeSetupPersistedPlan(rawInnerPlan);
      if (Option.isNone(planOption)) {
        return false;
      }
      const plan = planOption.value;
      const interpreted =
        plan.mode === "forward"
          ? interpretForwardReceiptPrefix(operation, plan)
          : interpretUndoReceiptPrefix(operation, plan);
      return interpreted !== null && interpreted.doneCount === completedSteps;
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
