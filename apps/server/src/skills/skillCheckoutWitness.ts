import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { sameIdentity, type SkillTreeIdentity } from "./skillIdentity.ts";

const SKILL_CHECKOUT_WITNESS_JSON_BYTES_LIMIT = 8192;
export const SKILL_WITNESS_STRICT_SCHEMA = { onExcessProperty: "error" } as const;

const DecimalIdSchema = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9][0-9]{0,20})$/u));
const PathStringSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const CheckoutKeySchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));

const PathIdentitySchema = Schema.Struct({
  dev: DecimalIdSchema,
  ino: DecimalIdSchema,
});
export const SkillSerializedIdentitySchema = Schema.Struct({
  ...PathIdentitySchema.fields,
  birthtimeNs: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9][0-9]{0,27})$/u)),
  ),
});
export type SkillSerializedIdentity = typeof SkillSerializedIdentitySchema.Type;

export const SkillCheckoutRequestedDestinationSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("environment") }),
  Schema.Struct({ kind: Schema.Literal("registered"), projectId: ProjectId }),
  Schema.Struct({
    kind: Schema.Literal("checkout"),
    projectId: ProjectId,
    threadId: ThreadId,
  }),
]);
export type SkillCheckoutRequestedDestination = typeof SkillCheckoutRequestedDestinationSchema.Type;

export const SkillCheckoutWitnessGitSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("owned"),
    commonDirPath: PathStringSchema,
    commonDirIdentity: PathIdentitySchema,
    gitDirPath: PathStringSchema,
    gitDirIdentity: PathIdentitySchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("none"),
    reason: Schema.Literals(["environment", "no-repository", "task-folder"]),
  }),
]);
export type SkillCheckoutWitnessGit = typeof SkillCheckoutWitnessGitSchema.Type;

export const SkillCheckoutWitnessSchema = Schema.Struct({
  version: Schema.Literal(1),
  requested: SkillCheckoutRequestedDestinationSchema,
  scope: Schema.Literals(["environment", "registered", "worktree"]),
  projectId: Schema.NullOr(ProjectId),
  checkoutKey: Schema.NullOr(CheckoutKeySchema),
  workspaceRoot: Schema.NullOr(PathStringSchema),
  rootKind: Schema.Literal(".agents/skills"),
  boundaryPath: PathStringSchema,
  boundaryIdentity: PathIdentitySchema,
  parentIdentities: Schema.Array(PathIdentitySchema).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(2),
  ),
  git: SkillCheckoutWitnessGitSchema,
});
export type SkillCheckoutWitness = typeof SkillCheckoutWitnessSchema.Type;

const StoredWitnessSchema = Schema.fromJsonString(SkillCheckoutWitnessSchema);
const encodeStoredWitness = Schema.encodeEffect(StoredWitnessSchema);
const decodeStoredWitness = Schema.decodeUnknownEffect(StoredWitnessSchema);

export function serializeSkillIdentity(identity: SkillTreeIdentity): SkillSerializedIdentity {
  return {
    dev: identity.dev.toString(),
    ino: identity.ino.toString(),
    ...(identity.birthtimeNs === undefined ? {} : { birthtimeNs: identity.birthtimeNs.toString() }),
  };
}

export function parseSkillIdentity(identity: SkillSerializedIdentity): SkillTreeIdentity {
  return {
    dev: BigInt(identity.dev),
    ino: BigInt(identity.ino),
    ...(identity.birthtimeNs === undefined ? {} : { birthtimeNs: BigInt(identity.birthtimeNs) }),
  };
}

export function matchesSerializedSkillIdentity(
  actual: SkillTreeIdentity,
  expected: SkillSerializedIdentity,
): boolean {
  return sameIdentity(serializeSkillIdentity(actual), expected);
}

function sameRequestedDestination(
  left: SkillCheckoutRequestedDestination,
  right: SkillCheckoutRequestedDestination,
): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  if (left.kind === "environment") {
    return true;
  }
  if (left.kind === "registered" && right.kind === "registered") {
    return left.projectId === right.projectId;
  }
  return (
    left.kind === "checkout" &&
    right.kind === "checkout" &&
    left.projectId === right.projectId &&
    left.threadId === right.threadId
  );
}

export function sameSkillCheckoutWitness(
  left: SkillCheckoutWitness,
  right: SkillCheckoutWitness,
): boolean {
  if (
    left.version !== right.version ||
    !sameRequestedDestination(left.requested, right.requested) ||
    left.scope !== right.scope ||
    left.projectId !== right.projectId ||
    left.checkoutKey !== right.checkoutKey ||
    left.workspaceRoot !== right.workspaceRoot ||
    left.rootKind !== right.rootKind ||
    left.boundaryPath !== right.boundaryPath ||
    !sameIdentity(left.boundaryIdentity, right.boundaryIdentity) ||
    left.parentIdentities.length !== right.parentIdentities.length ||
    !left.parentIdentities.every((parent, index) =>
      sameIdentity(parent, right.parentIdentities[index]!),
    ) ||
    left.git.kind !== right.git.kind
  ) {
    return false;
  }
  if (left.git.kind === "owned" && right.git.kind === "owned") {
    return (
      left.git.commonDirPath === right.git.commonDirPath &&
      sameIdentity(left.git.commonDirIdentity, right.git.commonDirIdentity) &&
      left.git.gitDirPath === right.git.gitDirPath &&
      sameIdentity(left.git.gitDirIdentity, right.git.gitDirIdentity)
    );
  }
  return (
    left.git.kind === "none" && right.git.kind === "none" && left.git.reason === right.git.reason
  );
}

export type SkillCheckoutWitnessCodecError =
  | { readonly reason: "invalid"; readonly cause?: unknown }
  | { readonly reason: "limit"; readonly bytes: number; readonly limitBytes: number };

export const encodeSkillCheckoutWitnessJson = Effect.fn(
  "skillCheckoutWitness.encodeSkillCheckoutWitnessJson",
)(function* (
  witness: SkillCheckoutWitness,
): Effect.fn.Return<string, SkillCheckoutWitnessCodecError> {
  const encoded = yield* encodeStoredWitness(witness, SKILL_WITNESS_STRICT_SCHEMA).pipe(
    Effect.mapError((cause): SkillCheckoutWitnessCodecError => ({
      reason: "invalid",
      cause,
    })),
  );
  const bytes = Buffer.byteLength(encoded, "utf8");
  if (bytes > SKILL_CHECKOUT_WITNESS_JSON_BYTES_LIMIT) {
    return yield* Effect.fail<SkillCheckoutWitnessCodecError>({
      reason: "limit",
      bytes,
      limitBytes: SKILL_CHECKOUT_WITNESS_JSON_BYTES_LIMIT,
    });
  }
  return encoded;
});

export const decodeSkillCheckoutWitnessJson = Effect.fn(
  "skillCheckoutWitness.decodeSkillCheckoutWitnessJson",
)(function* (
  rawJson: string,
): Effect.fn.Return<SkillCheckoutWitness, SkillCheckoutWitnessCodecError> {
  const bytes = Buffer.byteLength(rawJson, "utf8");
  if (bytes > SKILL_CHECKOUT_WITNESS_JSON_BYTES_LIMIT) {
    return yield* Effect.fail<SkillCheckoutWitnessCodecError>({
      reason: "limit",
      bytes,
      limitBytes: SKILL_CHECKOUT_WITNESS_JSON_BYTES_LIMIT,
    });
  }
  return yield* decodeStoredWitness(rawJson, SKILL_WITNESS_STRICT_SCHEMA).pipe(
    Effect.mapError((cause): SkillCheckoutWitnessCodecError => ({
      reason: "invalid",
      cause,
    })),
  );
});
