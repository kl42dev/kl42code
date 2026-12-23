// @effect-diagnostics-next-line nodeBuiltinImport:off -- Stable target and Git blob identities.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bounded 1-entry opendir readability probe for gone-checkout proofs (R-91).
import * as NodeFSP from "node:fs/promises";

import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  type AuthSessionId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { isPortablePathSegment } from "@t3tools/contracts/library";
import {
  SkillOperationTargetIdentity,
  type SkillOperationClass,
} from "@t3tools/contracts/skillOperations";
import type { TeamHostProfile } from "@t3tools/contracts/teamHostAccess";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { makeServerInternalPathGuard } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { foldSkillTreeEntryName } from "../library/librarySkillMaterializationPlan.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "../project/scratchFolderRoot.ts";
import { isWithinExactRoot, nativeRealPath } from "../workspace/resolvedPaths.ts";
import {
  makeListT3WorktreeCheckouts,
  makeResolveSkillCheckoutEvidence,
  type ResolvedSkillCheckout,
  SKILL_CHECKOUT_MAX_PARENT_STEPS,
  resolvePathBounded,
  resolveSkillPathAncestry,
} from "../workspace/SkillCheckoutTarget.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import {
  parseSkillIdentity,
  serializeSkillIdentity,
  type SkillCheckoutWitness,
} from "./skillCheckoutWitness.ts";
import {
  makeReadSkillGitCoreSymlinks,
  makeReadSkillGitHead,
  makeReadSkillGitIndex,
} from "./skillGitIndex.ts";
import {
  isSkillTreeNativeError,
  openSkillTreeNative,
  type SkillTreeNative,
} from "./skillTreeNative.ts";
import { holdDescriptor } from "./skillTreeObservation.ts";
import {
  pickSkillTreeIdentity,
  preferKnownIdentity,
  sameIdentity,
  type SkillTreeIdentity as Identity,
} from "./skillIdentity.ts";
import { skillLeafKey, skillProjectCheckoutKey } from "./skillOperationClaims.ts";

export class SkillMutationTargetError extends Schema.TaggedError<
  SkillMutationTargetError,
  { readonly brand: unique symbol }
>()("SkillMutationTargetError", {
  reason: Schema.Literals([
    "team-host",
    "route-forbidden",
    "scope-required",
    "target-unavailable",
    "scratch",
    "wrong-checkout",
    "checkout-fallback",
    "read-only-task",
    "unowned-repository",
    "registered-git-file",
    "subdirectory-worktree",
    "link-requires-owned-git",
    "alternate-parent",
    "parent-missing",
    "invalid-leaf",
    "symlink",
    "wrong-type",
    "protected",
    "changed",
    "unreadable",
  ]),
  parkReason: Schema.optional(Schema.Literals(["collision", "cross-device", "unsupported"])),
}) {
  override get message(): string {
    return "The skill mutation target could not be verified.";
  }
}

export type SkillMutationSession = {
  readonly sessionId: AuthSessionId;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly authority: "ordinary" | "peer-link" | TeamHostProfile;
};
export type SkillMutationDestination =
  | { readonly kind: "environment" }
  | { readonly kind: "registered"; readonly projectId: ProjectId }
  | { readonly kind: "checkout"; readonly projectId: ProjectId; readonly threadId: ThreadId };
type StatIdentity = { readonly dev: bigint; readonly ino: bigint | undefined };
export type SkillMutationSourceBinding = {
  readonly lexicalPath: string;
  readonly ancestry: string;
  readonly canonicalPath: string;
  readonly stat: StatIdentity;
  readonly logicalTargetKey: string;
  readonly verifiedCheckout: {
    readonly resolved: { readonly kind: ResolvedSkillCheckout["kind"] };
    readonly cwd: string;
    readonly identity: StatIdentity;
    readonly registration?: {
      readonly projectId: ProjectId;
      readonly path: string;
      readonly stat: StatIdentity;
    };
  } | null;
};

type Directory = { readonly path: string; readonly identity: Identity };
type Entry =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      readonly type: FileSystem.File.Info["type"];
      readonly identity: Identity;
      readonly linkTarget?: string;
    };
type Git =
  | { readonly kind: "owned"; readonly commonDir: Directory; readonly gitDir: Directory }
  | { readonly kind: "none"; readonly reason: "environment" | "no-repository" | "task-folder" };
type ProjectWideLink = "registered" | "t3-worktree" | "owned-realization-only" | "unavailable";
type SourceDefinition = { readonly name: string; readonly identity: Identity };
export type ProvedTarget = {
  readonly rootKind: RootKind;
  readonly boundary: Directory;
  readonly parents: ReadonlyArray<Directory>;
  readonly parent: Directory;
  readonly leaf: string;
  readonly entry: Entry;
  readonly sourceDefinition: SourceDefinition | null;
  readonly projectId: ProjectId | null;
  readonly checkoutKey: string | null;
  readonly scope?: "environment" | "registered" | "worktree";
  readonly workspaceRoot?: string | null;
  readonly checkoutWitness?: SkillCheckoutWitness;
  readonly git: Git;
  readonly projectWideLink: ProjectWideLink;
  readonly operationClasses: ReadonlyArray<SkillOperationClass>;
  readonly targetIdentity: SkillOperationTargetIdentity;
  readonly observedAt: string;
};

export type ProvedSetupParents = {
  readonly boundary: Directory;
  readonly parents: readonly [Directory | null, Directory | null];
  readonly targetIdentity: SkillOperationTargetIdentity;
};

const PARKED_ROOT = ".agents/skills-off";
type ParkParentChain = readonly [Directory | null, Directory | null];
export type ProvedParkParent = {
  readonly boundary: Directory;
  readonly parkedRoot: typeof PARKED_ROOT;
  readonly parkedParents: ParkParentChain;
  readonly targetIdentity: SkillOperationTargetIdentity;
  readonly observedAt: string;
};

type SkillParkLocation = {
  readonly destination: SkillMutationDestination;
  readonly originalRoot: RootKind;
  readonly leaf: string;
};
type SkillParkLocator = SkillParkLocation & {
  readonly boundary: Directory;
  readonly targetIdentity: SkillOperationTargetIdentity;
  readonly scope: "environment" | "registered" | "worktree";
  readonly locatorSeal: string;
};
export type ProvedParkEndpoints = SkillParkLocator & {
  readonly originalParents: ReadonlyArray<Directory | null>;
  readonly parkedRoot: typeof PARKED_ROOT;
  readonly parkedParents: ParkParentChain;
};
type ParkDirection = "park" | "restore";
export type ParkTreeMove = ProvedParkEndpoints & {
  readonly direction: ParkDirection;
  readonly sourceIdentity: Identity;
  readonly sourceDefinition: SourceDefinition;
  readonly observedAt: string;
};
export type ProvedParkMove = ParkTreeMove & { readonly contextSeal: string };
export type SkillParkMoveProofRequest =
  | {
      readonly direction: "park";
      readonly destination: SkillMutationDestination;
      readonly source: ProvedTarget;
    }
  | {
      readonly direction: ParkDirection;
      readonly recorded: ProvedParkEndpoints;
      readonly sourceIdentity: Identity;
    };

export type SetupClaudeAliasState =
  | { readonly kind: "absent" }
  | {
      readonly kind: "tracked-match";
      readonly identity: Identity;
      readonly target: "../.agents/skills";
    }
  | {
      readonly kind: "untracked-match";
      readonly identity: Identity;
      readonly target: "../.agents/skills";
    }
  | {
      readonly kind: "foreign-link";
      readonly identity: Identity;
      readonly target: string;
    }
  | {
      readonly kind: "conflict-directory";
      readonly identity: Identity;
    }
  | {
      readonly kind: "wrong-type";
      readonly type: FileSystem.File.Info["type"];
      readonly identity: Identity;
    }
  | {
      readonly kind: "case-conflict";
      readonly scope: "parent" | "alias";
      readonly identity: Identity;
    };

export type SetupClaudeGitState =
  | { readonly kind: "not-applicable" }
  | {
      readonly kind: "checked";
      readonly coreSymlinks: boolean;
      readonly indexStatus: "absent" | "matching-alias" | "incompatible";
      readonly headPresent: boolean;
    };

export type ProvedSetupClaude = {
  readonly parent: Directory | null;
  readonly alias: SetupClaudeAliasState;
  readonly git: SetupClaudeGitState;
};

export type ProvedSetupTarget = ProvedSetupParents & {
  readonly scope: "environment" | "registered" | "worktree";
  readonly projectId: ProjectId | null;
  readonly checkoutKey: string | null;
  readonly workspaceRoot: string | null;
  readonly git: Git;
  readonly operationClasses: ReadonlyArray<SkillOperationClass>;
  readonly observedAt: string;
  readonly claude: ProvedSetupClaude | null;
};

export type SetupRecoveryLocator =
  | {
      readonly kind: "environment";
      readonly boundaryIdentity: Identity;
      readonly targetIdentity: SkillOperationTargetIdentity;
    }
  | {
      readonly kind: "registered";
      readonly projectId: ProjectId;
      readonly boundaryIdentity: Identity;
      readonly targetIdentity: SkillOperationTargetIdentity;
    };

export type SetupClaudeSpellingCheck = {
  readonly boundary: Directory;
  readonly claudeParentIdentity: Identity;
  readonly claudeAliasIdentity: Identity | null;
};

export type VerifiedGoneCheckoutProof = {
  readonly kind: "verified-gone";
  readonly boundaryPath: string;
  readonly missingPath: string;
  readonly containingBoundary: Directory;
  readonly observedAt: string;
};

export type PresentUnregisteredCheckoutProof = {
  readonly kind: "present-unregistered";
  readonly boundaryPath: string;
  readonly boundary: Directory;
  readonly observedAt: string;
  /** When unregistered because an active worktree thread now points elsewhere, that raw thread path. */
  readonly repointedWorktreePath?: string;
};

export type RepairDestinationProof =
  | { readonly kind: "present"; readonly target: ProvedTarget }
  | VerifiedGoneCheckoutProof
  | PresentUnregisteredCheckoutProof;

/** @public Consumed by S2-C when the operation handlers land. */
export class SkillMutationTarget extends Context.Service<
  SkillMutationTarget,
  {
    readonly proveDestination: (
      session: SkillMutationSession,
      destination: SkillMutationDestination,
      leaf: string,
      options?: { readonly observeLink: true },
    ) => Effect.Effect<ProvedTarget, SkillMutationTargetError>;
    readonly proveOwnedDestination: (
      session: SkillMutationSession,
      witness: SkillCheckoutWitness,
      leaf: string,
      expectedIdentity: Identity,
    ) => Effect.Effect<ProvedTarget, SkillMutationTargetError>;
    readonly proveProjectCheckout: (
      projectId: ProjectId,
      worktreePath: string,
      leaf: string,
    ) => Effect.Effect<ProvedTarget, SkillMutationTargetError>;
    readonly listProjectWorktrees: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<string> | "exhausted", SkillMutationTargetError>;
    readonly proveDestinationRecovery: (
      witness: SkillCheckoutWitness,
      targetIdentity: SkillOperationTargetIdentity,
      leaf: string,
    ) => Effect.Effect<ProvedTarget, SkillMutationTargetError>;
    readonly proveDestinationRecoveryOrGone: (
      witness: SkillCheckoutWitness,
      targetIdentity: SkillOperationTargetIdentity,
      leaf: string,
    ) => Effect.Effect<RepairDestinationProof, SkillMutationTargetError>;
    readonly proveRepairDestination: (
      session: SkillMutationSession,
      witness: SkillCheckoutWitness,
      targetIdentity: SkillOperationTargetIdentity,
      leaf: string,
    ) => Effect.Effect<RepairDestinationProof, SkillMutationTargetError>;
    readonly proveLinkPreflight: (
      proved: ProvedTarget,
    ) => Result.Result<void, SkillMutationTargetError>;
    readonly proveParkParent: (
      session: SkillMutationSession,
      target: SkillMutationDestination,
    ) => Effect.Effect<ProvedParkParent, SkillMutationTargetError>;
    readonly proveParkMove: (
      session: SkillMutationSession,
      request: SkillParkMoveProofRequest,
    ) => Effect.Effect<ProvedParkMove, SkillMutationTargetError>;
    readonly sameParkMove: (
      preview: ProvedParkMove,
      current: ProvedParkMove | Result.Result<ProvedParkMove, unknown>,
    ) => Result.Result<void, SkillMutationTargetError>;
    readonly proveParkEndpoints: (
      session: SkillMutationSession,
      location: SkillParkLocation,
    ) => Effect.Effect<ProvedParkEndpoints, SkillMutationTargetError>;
    readonly proveParkEndpointsRecovery: (
      locator: SkillParkLocator,
    ) => Effect.Effect<ProvedParkEndpoints, SkillMutationTargetError>;
    readonly proveSetupParents: (
      session: SkillMutationSession,
      destination: SkillMutationDestination,
    ) => Effect.Effect<ProvedSetupParents, SkillMutationTargetError>;
    readonly proveSetup: (
      session: SkillMutationSession,
      destination: SkillMutationDestination,
      options?: { readonly includeClaude?: boolean },
    ) => Effect.Effect<ProvedSetupTarget, SkillMutationTargetError>;
    readonly proveSetupRecovery: (
      locator: SetupRecoveryLocator,
    ) => Effect.Effect<ProvedSetupParents, SkillMutationTargetError>;
    readonly proveSetupClaudeSpelling: (
      input: SetupClaudeSpellingCheck,
    ) => Effect.Effect<void, SkillMutationTargetError>;
    /** Lower source proof invoked by SkillMutationSource with a binding read from SkillInventory. */
    readonly proveSourceBinding: (
      session: SkillMutationSession,
      binding: SkillMutationSourceBinding,
      checkoutIntent: SkillMutationDestination,
    ) => Effect.Effect<ProvedTarget, SkillMutationTargetError>;
    readonly sameTarget: (
      preview: ProvedTarget,
      current: ProvedTarget | Result.Result<ProvedTarget, unknown>,
    ) => Result.Result<void, SkillMutationTargetError>;
  }
>()("t3/skills/SkillMutationTarget") {}

const NEUTRAL = ".agents/skills";
const CLAUDE = ".claude/skills";
const CLAUDE_TARGET = "../.agents/skills";
const SOURCE_ROOTS = {
  environment: [NEUTRAL, CLAUDE, ".config/opencode/skills", ".gemini/config/skills"],
  project: [NEUTRAL, CLAUDE, ".opencode/skills"],
} as const;
type RootKind = (typeof SOURCE_ROOTS)[keyof typeof SOURCE_ROOTS][number];
const ALL_CLASSES: ReadonlyArray<SkillOperationClass> = [
  "filesystem",
  "library",
  "filesystem-and-library",
];
const FILESYSTEM: ReadonlyArray<SkillOperationClass> = ["filesystem"];

const portableLeaf = (leaf: string) => !leaf.includes("/") && isPortablePathSegment(leaf);
const refuse = (reason: SkillMutationTargetError["reason"]) =>
  new SkillMutationTargetError({ reason });
const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify(value, (_, field: unknown) =>
        typeof field === "bigint" ? field.toString() : field,
      ),
    )
    .digest("hex");

const sameTarget = <T extends Pick<ProvedTarget, "targetIdentity" | "observedAt">>(
  preview: T,
  current: T | Result.Result<T, unknown>,
): Result.Result<void, SkillMutationTargetError> => {
  const proved = "_tag" in current ? (Result.isSuccess(current) ? current.success : null) : current;
  return proved?.targetIdentity === preview.targetIdentity &&
    proved.observedAt === preview.observedAt
    ? Result.succeed(undefined)
    : Result.fail(refuse("changed"));
};

const isTargetError = Schema.is(SkillMutationTargetError);
function refusePark(parkReason: NonNullable<SkillMutationTargetError["parkReason"]>) {
  return new SkillMutationTargetError({
    reason: parkReason === "unsupported" ? "target-unavailable" : "changed",
    parkReason,
  });
}

export function isSkillParkLeaf(leaf: string) {
  const key = foldSkillTreeEntryName(leaf);
  return portableLeaf(leaf) && key !== ".git" && !key.startsWith(".t3-skill-");
}

export function isSkillParkOriginalRoot(
  destination: SkillMutationDestination["kind"],
  root: string,
): root is RootKind {
  const roots = destination === "environment" ? SOURCE_ROOTS.environment : SOURCE_ROOTS.project;
  return roots.some((allowed) => root === allowed);
}

export function uniqueParkName(native: SkillTreeNative, fd: number, requested: string) {
  const key = foldSkillTreeEntryName(requested);
  let found: string | null = null;
  for (const name of native.names(fd)) {
    if (foldSkillTreeEntryName(name) !== key) continue;
    if (found !== null) throw refusePark("collision");
    found = name;
  }
  return found;
}

function holdParkDirectory(
  native: SkillTreeNative,
  scope: DisposableStack,
  parent: number,
  name: string,
  device: bigint,
  expected?: Identity,
) {
  const named = native.statAt(parent, name);
  if (named === null) throw refuse("changed");
  if (named.kind === "link") throw refuse("symlink");
  if (named.kind !== "directory") throw refuse("wrong-type");
  if (named.dev !== device) throw refusePark("cross-device");
  if (expected !== undefined && !sameIdentity(named, expected)) throw refuse("changed");
  const fd = holdDescriptor(native, native.openDirectory(parent, name), scope);
  const stat = native.stat(fd);
  if (stat.dev !== device) throw refusePark("cross-device");
  const namedIdentity = preferKnownIdentity<Identity>(named, expected ?? named);
  if (!sameIdentity(stat, namedIdentity)) throw refuse("changed");
  if (native.statAt(fd, ".git") !== null) throw refuse("unowned-repository");
  return {
    fd,
    identity: pickSkillTreeIdentity(preferKnownIdentity<Identity>(stat, namedIdentity)),
  };
}

export function holdParkChain(
  native: SkillTreeNative,
  scope: DisposableStack,
  root: number,
  boundary: Directory,
  rootKind: RootKind | typeof PARKED_ROOT,
  expected?: ReadonlyArray<Directory | null>,
) {
  const names = rootKind.split("/");
  if (expected !== undefined && expected.length !== names.length) throw refuse("changed");
  const parents: Array<Directory | null> = [];
  const descriptors: number[] = [];
  let path = boundary.path;
  let parent = root;
  let missing: string | null = null;
  for (const [index, name] of names.entries()) {
    path += "/" + name;
    const before = expected?.[index];
    let directory: Directory | null = null;
    if (missing === null) {
      const actual = uniqueParkName(native, parent, name);
      if (actual === null) {
        if (native.statAt(parent, name) !== null) throw refuse("changed");
        missing = name;
      } else {
        if (actual !== name) throw refusePark("collision");
        if (before === null) throw refuse("changed");
        const opened = holdParkDirectory(
          native,
          scope,
          parent,
          name,
          boundary.identity.dev,
          before?.identity,
        );
        directory = { path, identity: opened.identity };
        parent = opened.fd;
        descriptors.push(parent);
      }
    }
    if (before != null && directory === null) throw refuse("parent-missing");
    if (before !== undefined && !sameParkDirectory(before, directory)) throw refuse("changed");
    parents.push(directory);
  }
  return { parents, descriptors, parent, missing };
}

function sameParkDirectory(left: Directory | null, right: Directory | null) {
  return left === null || right === null
    ? left === right
    : left.path === right.path && sameIdentity(left.identity, right.identity);
}

export function holdParkEndpoints(
  native: SkillTreeNative,
  scope: DisposableStack,
  root: number,
  boundary: Directory,
  originalRoot: RootKind,
  expected?: ProvedParkEndpoints,
) {
  const original = holdParkChain(
    native,
    scope,
    root,
    boundary,
    originalRoot,
    expected?.originalParents,
  );
  const parked = holdParkChain(native, scope, root, boundary, PARKED_ROOT, expected?.parkedParents);
  if (originalRoot === NEUTRAL && !sameParkDirectory(original.parents[0]!, parked.parents[0]!))
    throw refuse("changed");
  return { original, parked };
}

function sameParkParents(
  left: ReadonlyArray<Directory | null>,
  right: ReadonlyArray<Directory | null>,
) {
  return (
    left.length === right.length && left.every((parent, i) => sameParkDirectory(parent, right[i]!))
  );
}

function parkMoveSeal(move: Omit<ProvedParkMove, "observedAt">) {
  return digest([
    move.contextSeal,
    move.targetIdentity,
    move.locatorSeal,
    move.direction,
    move.leaf,
    move.boundary,
    move.originalParents,
    move.parkedParents,
    move.sourceIdentity,
    move.sourceDefinition,
  ]);
}

const sameParkMove: SkillMutationTarget["Service"]["sameParkMove"] = (preview, current) => {
  const move = "_tag" in current ? (Result.isSuccess(current) ? current.success : null) : current;
  // An additional known birth time changes the evidence seal even when the two proofs still match.
  if (
    move === null ||
    move.targetIdentity !== preview.targetIdentity ||
    move.contextSeal !== preview.contextSeal ||
    move.observedAt !== parkMoveSeal(move) ||
    preview.observedAt !== parkMoveSeal(preview) ||
    !sameParkDirectory(preview.boundary, move.boundary) ||
    !sameParkParents(preview.originalParents, move.originalParents) ||
    !sameParkParents(preview.parkedParents, move.parkedParents) ||
    !sameIdentity(preview.sourceIdentity, move.sourceIdentity) ||
    !sameIdentity(preview.sourceDefinition.identity, move.sourceDefinition.identity)
  ) {
    return Result.fail(refuse("changed"));
  }
  return Result.succeed(undefined);
};

function parkPair(parents: ReadonlyArray<Directory | null>): ParkParentChain {
  return [parents[0]!, parents[1]!];
}

function parkProofError(error: unknown) {
  if (isTargetError(error)) return error;
  if (isSkillTreeNativeError(error)) {
    if (error.reason === "unsupported" || error.reason === "cross-device")
      return refusePark(error.reason);
    if (error.reason === "missing" || error.reason === "changed") return refuse("changed");
  }
  return refuse("unreadable");
}

const proveLinkPreflight: SkillMutationTarget["Service"]["proveLinkPreflight"] = (proved) =>
  proved.projectId !== null && proved.git.kind === "none"
    ? Result.fail(refuse("link-requires-owned-git"))
    : Result.succeed(undefined);

export const requireSkillMutationAuthority = (session: SkillMutationSession) => {
  if (session.authority === "viewer" || session.authority === "trusted-operator")
    return Effect.fail(refuse("team-host"));
  if (session.authority !== "ordinary") return Effect.fail(refuse("route-forbidden"));
  if (
    !session.scopes.includes(AuthOrchestrationReadScope) ||
    !session.scopes.includes(AuthFilesystemReadScope)
  )
    return Effect.fail(refuse("scope-required"));
  return Effect.void;
};

const snapshotKey = (intent: SkillMutationDestination) => {
  switch (intent.kind) {
    case "environment":
      return "environment";
    case "registered":
      return `project:${intent.projectId}`;
    case "checkout":
      return `thread:${intent.threadId}`;
  }
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const config = yield* ServerConfig.ServerConfig;
  const internalPathGuard = yield* makeServerInternalPathGuard;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const readIndex = yield* makeReadSkillGitIndex;
  const readHead = yield* makeReadSkillGitHead;
  const readCoreSymlinks = yield* makeReadSkillGitCoreSymlinks;
  const resolveCheckout = yield* makeResolveSkillCheckoutEvidence("mutation");
  const bounded = (p: string) =>
    resolvePathBounded(p).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  const lstat = (p: string) =>
    fs.lstat(p).pipe(
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.mapError(() => refuse("unreadable")),
    );
  const rejectNestedRepository = Effect.fn("SkillMutationTarget.rejectNestedRepository")(function* (
    p: string,
  ) {
    if ((yield* lstat(path.join(p, ".git"))) !== null) return yield* refuse("unowned-repository");
  });
  const realPath = (p: string) => nativeRealPath(p).pipe(Effect.mapError(() => refuse("changed")));
  const identity = (stat: FileSystem.File.Info) =>
    Option.isSome(stat.ino)
      ? Effect.succeed({ dev: stat.dev, ino: stat.ino.value })
      : Effect.fail(refuse("unreadable"));
  const directory = Effect.fn("SkillMutationTarget.directory")(function* (p: string) {
    const stat = yield* lstat(p);
    if (stat === null) return yield* refuse("parent-missing");
    if (stat.type === "SymbolicLink") return yield* refuse("symlink");
    if (stat.type !== "Directory") return yield* refuse("wrong-type");
    return { path: p, identity: yield* identity(stat) };
  });
  const rootDirectory = Effect.fn("SkillMutationTarget.rootDirectory")(function* (p: string) {
    const resolved = yield* bounded(p);
    if (resolved.status !== "found") return yield* refuse("target-unavailable");
    if (resolved.traversedLeafSymlink) return yield* refuse("symlink");
    if (path.dirname(resolved.canonicalPath) === resolved.canonicalPath)
      return yield* refuse("target-unavailable");
    return yield* directory(resolved.canonicalPath);
  });

  const registeredOrCheckout = Effect.fn("SkillMutationTarget.checkout")(function* (
    intent: Exclude<SkillMutationDestination, { kind: "environment" }>,
    binding?: SkillMutationSourceBinding,
    worktreePath?: string,
  ) {
    let namedCheckout = worktreePath ?? null;
    if (worktreePath === undefined && intent.kind === "checkout") {
      const thread = yield* threads
        .findThread(intent.threadId)
        .pipe(Effect.mapError(() => refuse("unreadable")));
      if (
        thread === null ||
        thread.id !== intent.threadId ||
        thread.deletedAt !== null ||
        thread.projectId !== intent.projectId
      )
        return yield* refuse("wrong-checkout");
      namedCheckout = thread.worktreePath;
    }
    const project = yield* projects
      .get(intent.projectId)
      .pipe(Effect.mapError(() => refuse("unreadable")));
    if (
      Option.isNone(project) ||
      project.value.deletedAt !== null ||
      project.value.projectId !== intent.projectId
    )
      return yield* refuse("target-unavailable");
    const workspaceRoot = project.value.workspaceRoot;
    const proof = yield* resolveCheckout({
      projectId: intent.projectId,
      workspaceRoot,
      worktreePath: namedCheckout,
    }).pipe(
      Effect.mapError((e) =>
        refuse(
          e.structuralReason !== undefined
            ? e.structuralReason
            : e.reason === "unreadable"
              ? "unreadable"
              : e.reason === "wrong-type" && namedCheckout === null
                ? "unowned-repository"
                : "wrong-checkout",
        ),
      ),
    );
    const checkout = proof.checkout;
    if (checkout.kind === "worktree-missing") return yield* refuse("checkout-fallback");
    if (proof.registered.status !== "found") return yield* refuse("target-unavailable");
    const registered = yield* directory(proof.registered.canonicalPath);
    if (path.dirname(registered.path) === registered.path)
      return yield* refuse("target-unavailable");
    const root = checkout.kind === "registered" ? registered : yield* directory(checkout.cwd);
    if (
      !sameIdentity(registered.identity, {
        dev: proof.registered.info.dev,
        ino: Option.getOrUndefined(proof.registered.info.ino),
      })
    )
      return yield* refuse("changed");
    const resolvedScratch = yield* bounded(scratchFolderRoot(config.baseDir, path));
    if (
      resolvedScratch.status === "found" &&
      (isWithinExactRoot(path, registered.path, resolvedScratch.canonicalPath) ||
        isWithinExactRoot(path, root.path, resolvedScratch.canonicalPath))
    )
      return yield* refuse("scratch");
    const expected = binding?.verifiedCheckout;
    if (
      binding !== undefined &&
      (expected?.registration?.projectId !== intent.projectId ||
        expected.registration.path !== registered.path ||
        !sameIdentity(registered.identity, expected.registration.stat) ||
        expected.resolved.kind !== checkout.kind ||
        expected.cwd !== checkout.cwd ||
        !sameIdentity(root.identity, expected.identity))
    )
      return yield* refuse("changed");

    // The active registered root proves this subset of the S0 workspace guard without a settings lookup.
    if (proof.task && !isWithinExactRoot(path, root.path, registered.path))
      return yield* refuse("read-only-task");
    if (proof.task) {
      let dir = root.path;
      for (let steps = 0; dir !== registered.path; steps += 1, dir = path.dirname(dir)) {
        if (steps === SKILL_CHECKOUT_MAX_PARENT_STEPS) return yield* refuse("unreadable");
        yield* rejectNestedRepository(dir);
      }
    }
    const git: Git =
      proof.git === null
        ? { kind: "none", reason: proof.task ? "task-folder" : "no-repository" }
        : {
            kind: "owned",
            commonDir: yield* directory(proof.git.commonDir),
            gitDir: yield* directory(proof.git.gitDir),
          };
    let projectWideLink: ProjectWideLink = "unavailable";
    if (git.kind === "owned") {
      if (checkout.kind === "registered") projectWideLink = "registered";
      else {
        const marker = yield* lstat(path.join(git.gitDir.path, T3_WORKTREE_MARKER));
        projectWideLink = marker?.type === "File" ? "t3-worktree" : "owned-realization-only";
      }
    }
    return {
      scope: checkout.kind,
      projectId: intent.projectId,
      checkoutKey: skillProjectCheckoutKey(checkout.kind, checkout.cwd),
      workspaceRoot,
      namedRoot: namedCheckout ?? workspaceRoot,
      root,
      registered,
      git,
      projectWideLink,
    };
  });

  const locateOwner = Effect.fn("SkillMutationTarget.locateOwner")(function* (
    intent: SkillMutationDestination,
    binding?: SkillMutationSourceBinding,
    worktreePath?: string,
  ) {
    if (intent.kind !== "environment")
      return yield* registeredOrCheckout(intent, binding, worktreePath);
    return {
      scope: "environment" as const,
      projectId: null,
      checkoutKey: null,
      workspaceRoot: null,
      namedRoot: home,
      root: yield* rootDirectory(home),
      registered: null,
      git: { kind: "none", reason: "environment" } as const,
      projectWideLink: "unavailable" as const,
    };
  });

  const protectedStatePath = Effect.fn("SkillMutationTarget.protectedStatePath")(function* () {
    const state = yield* bounded(config.stateDir);
    const statePath =
      state.status === "found"
        ? state.canonicalPath
        : state.status === "not-found"
          ? state.canonicalLocation
          : null;
    if (statePath === null) return yield* refuse("unreadable");
    return statePath;
  });
  const checkProtected = Effect.fn("SkillMutationTarget.checkProtected")(function* (
    candidate: string,
    statePath: string,
  ) {
    if (
      isWithinExactRoot(path, candidate, statePath) ||
      (yield* internalPathGuard.isProtectedPath(candidate))
    )
      return yield* refuse("protected");
  });
  const proveParents = Effect.fn("SkillMutationTarget.proveParents")(function* (
    root: Directory,
    kind: RootKind,
    allowMissing: boolean,
  ) {
    const statePath = yield* protectedStatePath();
    yield* checkProtected(root.path, statePath);
    let requestedParent = root.path;
    const parents: Array<Directory | null> = [];
    for (const component of kind.split("/")) {
      requestedParent = path.join(requestedParent, component);
      yield* checkProtected(requestedParent, statePath);
      const observed =
        parents.at(-1) === null
          ? null
          : yield* directory(requestedParent).pipe(
              Effect.catchIf(
                (error) => allowMissing && error.reason === "parent-missing",
                () => Effect.succeed(null),
              ),
            );
      if (observed !== null) yield* rejectNestedRepository(requestedParent);
      parents.push(observed);
    }
    return { requestedParent, parents, statePath };
  });

  const proveEntry = Effect.fn("SkillMutationTarget.proveEntry")(function* (
    owner: Effect.Success<ReturnType<typeof locateOwner>>,
    kind: RootKind,
    requestedLeaf: string,
    observeLink = false,
  ) {
    if (!portableLeaf(requestedLeaf.normalize("NFC"))) return yield* refuse("invalid-leaf");
    const walked = yield* proveParents(owner.root, kind, false);
    const { requestedParent, statePath } = walked;
    const parents = walked.parents.filter((parent) => parent !== null);
    const parent = yield* directory(yield* realPath(requestedParent));
    if (
      !isWithinExactRoot(path, parent.path, owner.root.path) ||
      !sameIdentity(parent.identity, parents.at(-1)!.identity)
    )
      return yield* refuse("changed");
    if (
      isWithinExactRoot(path, parent.path, statePath) ||
      (yield* internalPathGuard.isProtectedPath(parent.path))
    )
      return yield* refuse("protected");
    const requested = path.join(parent.path, requestedLeaf);
    const stat = yield* lstat(requested);
    if (stat?.type === "SymbolicLink") {
      if (!observeLink) return yield* refuse("symlink");
      const id = yield* identity(stat);
      const names = yield* fs
        .readDirectory(parent.path)
        .pipe(Effect.mapError(() => refuse("changed")));
      let leaf = requestedLeaf;
      if (!names.includes(requestedLeaf)) {
        const matches: string[] = [];
        for (const name of names) {
          const candidate = yield* lstat(path.join(parent.path, name));
          if (candidate?.type === "SymbolicLink" && sameIdentity(id, yield* identity(candidate)))
            matches.push(name);
        }
        if (matches.length !== 1) return yield* refuse("changed");
        leaf = matches[0]!;
      }
      if (!portableLeaf(leaf)) return yield* refuse("invalid-leaf");
      const actual = path.join(parent.path, leaf);
      const before = yield* lstat(actual);
      if (before?.type !== "SymbolicLink" || !sameIdentity(id, yield* identity(before)))
        return yield* refuse("changed");
      const linkTarget = yield* fs.readLink(actual).pipe(Effect.mapError(() => refuse("changed")));
      const current = yield* lstat(actual);
      if (current?.type !== "SymbolicLink" || !sameIdentity(id, yield* identity(current)))
        return yield* refuse("changed");
      return {
        parent,
        leaf,
        entry: { kind: "present", type: stat.type, identity: id, linkTarget } satisfies Entry,
        parents,
      };
    }
    if (yield* internalPathGuard.isProtectedPath(requested)) return yield* refuse("protected");
    const actual = stat === null ? requested : yield* realPath(requested);
    if (path.dirname(actual) !== parent.path) return yield* refuse("changed");
    const leaf = path.basename(actual);
    if (!portableLeaf(leaf)) return yield* refuse("invalid-leaf");
    if (stat === null) {
      const names = yield* fs
        .readDirectory(parent.path)
        .pipe(Effect.mapError(() => refuse("changed")));
      const targetKey = skillLeafKey(requestedLeaf);
      const colliding = names.filter((name) => skillLeafKey(name) === targetKey).toSorted();
      if (colliding.length === 0) {
        return { parent, leaf, entry: { kind: "absent" } satisfies Entry, parents };
      }
      const siblingName = colliding[0]!;
      const siblingStat = yield* lstat(path.join(parent.path, siblingName));
      if (siblingStat === null) {
        return yield* refuse("changed");
      }
      const siblingId = yield* identity(siblingStat);
      return {
        parent,
        leaf: portableLeaf(siblingName) ? siblingName : leaf,
        entry: { kind: "present", type: siblingStat.type, identity: siblingId } satisfies Entry,
        parents,
      };
    }
    const canonicalStat = actual === requested ? stat : yield* lstat(actual);
    const id = yield* identity(stat);
    if (
      canonicalStat?.type !== stat.type ||
      !sameIdentity(id, { dev: canonicalStat.dev, ino: Option.getOrUndefined(canonicalStat.ino) })
    )
      return yield* refuse("changed");
    if (stat.type === "Directory") yield* rejectNestedRepository(actual);
    return {
      parent,
      leaf,
      entry: { kind: "present", type: stat.type, identity: id } satisfies Entry,
      parents,
    };
  });

  const matchesClaudeAliasIndex = (stdout: string): boolean => {
    const oid = /^120000 ([0-9a-f]{40}|[0-9a-f]{64}) 0\t\.claude\/skills\0$/u.exec(stdout)?.[1];
    if (oid === undefined) {
      return false;
    }
    const expectedOid = NodeCrypto.createHash(oid.length === 40 ? "sha1" : "sha256")
      .update(`blob ${CLAUDE_TARGET.length}\0${CLAUDE_TARGET}`)
      .digest("hex");
    return oid === expectedOid;
  };

  const proveClaudeAlias = Effect.fn("SkillMutationTarget.proveClaudeAlias")(function* (
    owner: Effect.Success<ReturnType<typeof locateOwner>>,
    alias: string,
  ) {
    if (owner.git.kind !== "owned") return yield* refuse("symlink");
    const claudeParent = path.dirname(alias);
    const canonicalParent = yield* realPath(claudeParent);
    if (
      path.dirname(canonicalParent) !== owner.root.path ||
      path.basename(canonicalParent) !== ".claude"
    ) {
      return yield* refuse("symlink");
    }
    const parentEntries = yield* fs
      .readDirectory(canonicalParent)
      .pipe(Effect.mapError(() => refuse("symlink")));
    if (!parentEntries.includes("skills")) return yield* refuse("symlink");
    const literal = yield* fs.readLink(alias).pipe(Effect.mapError(() => refuse("symlink")));
    if (literal !== CLAUDE_TARGET) return yield* refuse("symlink");
    const stdout = yield* readIndex(
      {
        gitDir: owner.git.gitDir.path,
        commonDir: owner.git.commonDir.path,
        repoRoot: owner.root.path,
      },
      CLAUDE,
    ).pipe(Effect.mapError((e) => refuse(e === "unsafe-index" ? "symlink" : e)));
    if (!matchesClaudeAliasIndex(stdout)) return yield* refuse("symlink");
  });

  const buildCheckoutWitness = (
    requested: SkillMutationDestination,
    owner: Effect.Success<ReturnType<typeof locateOwner>>,
    rootKind: RootKind,
    parents: ReadonlyArray<Directory>,
  ): SkillCheckoutWitness | undefined => {
    if (rootKind !== NEUTRAL || parents.length !== 2) {
      return undefined;
    }
    return {
      version: 1,
      requested,
      scope: owner.scope,
      projectId: owner.projectId,
      checkoutKey: owner.checkoutKey,
      workspaceRoot: owner.workspaceRoot,
      rootKind: NEUTRAL,
      boundaryPath: owner.root.path,
      boundaryIdentity: serializeSkillIdentity(owner.root.identity),
      parentIdentities: [
        serializeSkillIdentity(parents[0]!.identity),
        serializeSkillIdentity(parents[1]!.identity),
      ],
      git:
        owner.git.kind === "owned"
          ? {
              kind: "owned",
              commonDirPath: owner.git.commonDir.path,
              commonDirIdentity: serializeSkillIdentity(owner.git.commonDir.identity),
              gitDirPath: owner.git.gitDir.path,
              gitDirIdentity: serializeSkillIdentity(owner.git.gitDir.identity),
            }
          : {
              kind: "none",
              reason: owner.git.reason,
            },
    };
  };

  const seal = (
    session: SkillMutationSession | undefined,
    intent: SkillMutationDestination,
    owner: Effect.Success<ReturnType<typeof locateOwner>>,
    rootKind: RootKind,
    observed: Pick<ProvedTarget, "parent" | "parents" | "leaf" | "entry">,
    sourceDefinition: SourceDefinition | null,
  ): ProvedTarget => {
    const { parent, leaf, entry, parents } = observed;
    const operationClasses =
      sourceDefinition === null
        ? entry.kind === "absent"
          ? FILESYSTEM
          : []
        : intent.kind === "checkout"
          ? FILESYSTEM
          : ALL_CLASSES;
    const { scope, projectId, checkoutKey, workspaceRoot, git, projectWideLink } = owner;
    const checkoutWitness = buildCheckoutWitness(intent, owner, rootKind, parents);
    return {
      rootKind,
      boundary: owner.root,
      parents,
      parent,
      leaf,
      entry,
      sourceDefinition,
      projectId,
      checkoutKey,
      scope,
      workspaceRoot,
      ...(checkoutWitness === undefined ? {} : { checkoutWitness }),
      git,
      projectWideLink,
      operationClasses,
      targetIdentity: SkillOperationTargetIdentity.make(
        `skill:v1:${digest([scope, projectId, checkoutKey, rootKind, leaf.normalize("NFC").toLowerCase()])}`,
      ),
      observedAt: digest([
        ...(session === undefined
          ? ["project-checkout:v1"]
          : [session.sessionId, session.authority, [...new Set(session.scopes)].sort()]),
        snapshotKey(intent),
        owner.root,
        owner.registered,
        parents,
        parent,
        leaf,
        entry,
        sourceDefinition,
        git,
        projectWideLink,
      ]),
    };
  };

  const rejectPersonalOverlap = Effect.fn("SkillMutationTarget.rejectPersonalOverlap")(function* (
    owner: Effect.Success<ReturnType<typeof locateOwner>>,
    kind: RootKind,
  ) {
    if (owner.scope === "environment" || !SOURCE_ROOTS.environment.some((root) => root === kind))
      return;
    const personal = yield* bounded(home);
    if (personal.status === "found" && personal.canonicalPath === owner.root.path)
      return yield* refuse("alternate-parent");
  });

  // Untraced: its one caller, the source proof, already opens SkillMutationTarget.proveSource.
  const proveSourceBinding: SkillMutationTarget["Service"]["proveSourceBinding"] =
    Effect.fnUntraced(function* (session, binding, intent) {
      yield* requireSkillMutationAuthority(session);
      if (intent.kind !== "environment" && binding.logicalTargetKey !== snapshotKey(intent))
        return yield* refuse("wrong-checkout");
      const owner = yield* locateOwner(intent, binding);
      if (
        intent.kind === "environment" &&
        !isWithinExactRoot(path, binding.canonicalPath, owner.root.path)
      )
        return yield* refuse("wrong-checkout");
      const lexicalRoot = [path.resolve(owner.namedRoot), owner.root.path].find((p) =>
        isWithinExactRoot(path, binding.lexicalPath, p),
      );
      if (lexicalRoot === undefined) return yield* refuse("alternate-parent");
      const relative = path.relative(lexicalRoot, binding.lexicalPath).split(path.sep);
      const file = relative.pop();
      const leaf = relative.pop();
      const roots = owner.scope === "environment" ? SOURCE_ROOTS.environment : SOURCE_ROOTS.project;
      const aliasKind = roots.find((kind) => kind === relative.join("/"));
      if (file?.toLowerCase() !== "skill.md" || leaf === undefined || aliasKind === undefined)
        return yield* refuse("alternate-parent");

      yield* rejectPersonalOverlap(owner, aliasKind);

      let claudeAlias = false;
      if (aliasKind === CLAUDE) {
        const claude = yield* directory(path.join(owner.root.path, ".claude"));
        yield* rejectNestedRepository(claude.path);
        const aliasPath = path.join(claude.path, "skills");
        if ((yield* lstat(aliasPath))?.type === "SymbolicLink") {
          yield* proveClaudeAlias(owner, aliasPath);
          claudeAlias = true;
        }
      }
      const rootKind = claudeAlias ? NEUTRAL : aliasKind;
      const observed = yield* proveEntry(owner, rootKind, leaf);
      if (observed.entry.kind !== "present" || observed.entry.type !== "Directory")
        return yield* refuse("changed");
      const directFile = path.join(observed.parent.path, observed.leaf, file);
      const stat = yield* lstat(directFile);
      if (stat?.type !== "File") return yield* refuse("changed");
      const id = yield* identity(stat);
      if (!sameIdentity(id, binding.stat)) return yield* refuse("changed");
      const { resolved, ancestry } = yield* resolveSkillPathAncestry(binding.lexicalPath, {
        ...owner.root.identity,
        discoveryAlias: claudeAlias ? path.join(owner.root.path, CLAUDE) : null,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (
        resolved.status !== "found" ||
        ancestry !== binding.ancestry ||
        resolved.canonicalPath !== binding.canonicalPath ||
        path.dirname(binding.canonicalPath) !== path.dirname(directFile)
      )
        return yield* refuse("changed");
      return seal(session, intent, owner, rootKind, observed, {
        name: path.basename(resolved.canonicalPath),
        identity: id,
      });
    });

  const proveDestination: SkillMutationTarget["Service"]["proveDestination"] = Effect.fn(
    "SkillMutationTarget.proveDestination",
  )(function* (session, destination, leaf, options) {
    yield* requireSkillMutationAuthority(session);
    if (!portableLeaf(leaf.normalize("NFC"))) return yield* refuse("invalid-leaf");
    const owner = yield* locateOwner(destination);
    yield* rejectPersonalOverlap(owner, NEUTRAL);
    const observed = yield* proveEntry(owner, NEUTRAL, leaf, options?.observeLink);
    return seal(session, destination, owner, NEUTRAL, observed, null);
  });

  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  type ParkOwner = Effect.Success<ReturnType<typeof locateOwner>>;
  const resolveParkOwner = Effect.fn("SkillMutationTarget.resolveParkOwner")(function* (
    destination: SkillMutationDestination,
    location?: SkillParkLocation,
  ) {
    const owner = yield* locateOwner(destination);
    // Every project park shares the neutral personal boundary at HOME, even a project-only legacy root.
    yield* rejectPersonalOverlap(owner, NEUTRAL);
    if (location !== undefined) {
      if (!isSkillParkLeaf(location.leaf)) return yield* refuse("invalid-leaf");
      if (!isSkillParkOriginalRoot(destination.kind, location.originalRoot))
        return yield* refuse("alternate-parent");
    }
    const statePath = yield* protectedStatePath();
    yield* checkProtected(owner.root.path, statePath);
    for (const kind of location === undefined
      ? [PARKED_ROOT]
      : [PARKED_ROOT, location.originalRoot]) {
      let candidate = owner.root.path;
      for (const component of kind.split("/")) {
        candidate = path.join(candidate, component);
        yield* checkProtected(candidate, statePath);
      }
      if (location !== undefined)
        yield* checkProtected(path.join(candidate, location.leaf), statePath);
    }
    return owner;
  });

  // Only fixed-chain metadata and immediate sibling names are inspected here. Member reads belong to the child.
  const atParkBoundary = <A>(
    owner: ParkOwner,
    inspect: (
      native: SkillTreeNative,
      scope: DisposableStack,
      root: number,
      boundary: Directory,
    ) => A,
  ) =>
    Effect.try({
      try: () => {
        using scope = new DisposableStack();
        const { native } = scope.use(openSkillTreeNative(platform, architecture));
        const fd = holdDescriptor(native, native.openRoot(owner.root.path), scope);
        const identity = pickSkillTreeIdentity(native.stat(fd));
        if (!sameIdentity(identity, owner.root.identity)) throw refuse("changed");
        return inspect(native, scope, fd, { path: owner.root.path, identity });
      },
      catch: parkProofError,
    });

  const parkTargetIdentity = (owner: ParkOwner, location?: SkillParkLocation) =>
    SkillOperationTargetIdentity.make(
      `skill:park:v1:${digest([
        owner.scope,
        owner.projectId,
        owner.checkoutKey,
        PARKED_ROOT,
        location?.originalRoot ?? null,
        location === undefined ? null : foldSkillTreeEntryName(location.leaf),
      ])}`,
    );
  const checkoutSeal = (owner: ParkOwner) =>
    digest([
      owner.scope,
      owner.projectId,
      owner.checkoutKey,
      owner.workspaceRoot,
      owner.registered,
      owner.root,
      owner.git,
    ]);

  const parkLocatorSeal = (owner: ParkOwner, location: SkillParkLocation) =>
    digest([
      checkoutSeal(owner),
      snapshotKey(location.destination),
      location.originalRoot,
      location.leaf,
    ]);

  const proveParkParent: SkillMutationTarget["Service"]["proveParkParent"] = Effect.fn(
    "SkillMutationTarget.proveParkParent",
  )(function* (session, destination) {
    yield* requireSkillMutationAuthority(session);
    const owner = yield* resolveParkOwner(destination);
    const { boundary, parkedParents } = yield* atParkBoundary(
      owner,
      (native, scope, root, boundary) => ({
        boundary,
        parkedParents: parkPair(holdParkChain(native, scope, root, boundary, PARKED_ROOT).parents),
      }),
    );
    return {
      boundary,
      parkedRoot: PARKED_ROOT,
      parkedParents,
      targetIdentity: parkTargetIdentity(owner),
      observedAt: digest([
        session.sessionId,
        session.authority,
        [...new Set(session.scopes)].sort(),
        snapshotKey(destination),
        checkoutSeal(owner),
        boundary,
        parkedParents,
      ]),
    };
  });

  const parkEndpoints = (
    location: SkillParkLocation,
    owner: ParkOwner,
    native: SkillTreeNative,
    scope: DisposableStack,
    root: number,
    boundary: Directory,
    expected?: ProvedParkEndpoints,
  ) => {
    const { original, parked } = holdParkEndpoints(
      native,
      scope,
      root,
      boundary,
      location.originalRoot,
      expected,
    );
    const proof: ProvedParkEndpoints = {
      destination: location.destination,
      originalRoot: location.originalRoot,
      leaf: location.leaf,
      boundary,
      parkedRoot: PARKED_ROOT,
      originalParents: original.parents,
      parkedParents: parkPair(parked.parents),
      targetIdentity: parkTargetIdentity(owner, location),
      scope: owner.scope,
      locatorSeal: parkLocatorSeal(owner, location),
    };
    return { original, parked, proof };
  };
  const requireParkLocator = (owner: ParkOwner, boundary: Directory, locator: SkillParkLocator) => {
    if (
      !sameParkDirectory(boundary, locator.boundary) ||
      owner.scope !== locator.scope ||
      parkLocatorSeal(owner, locator) !== locator.locatorSeal ||
      parkTargetIdentity(owner, locator) !== locator.targetIdentity
    )
      throw refuse("changed");
  };

  const proveParkEndpoints: SkillMutationTarget["Service"]["proveParkEndpoints"] = Effect.fn(
    "SkillMutationTarget.proveParkEndpoints",
  )(function* (session, location) {
    yield* requireSkillMutationAuthority(session);
    const owner = yield* resolveParkOwner(location.destination, location);
    return yield* atParkBoundary(
      owner,
      (native, scope, root, boundary) =>
        parkEndpoints(location, owner, native, scope, root, boundary).proof,
    );
  });
  const proveParkEndpointsRecovery: SkillMutationTarget["Service"]["proveParkEndpointsRecovery"] =
    Effect.fn("SkillMutationTarget.proveParkEndpointsRecovery")(function* (locator) {
      const registration =
        locator.scope === "registered" && locator.destination.kind === "checkout"
          ? { kind: "registered" as const, projectId: locator.destination.projectId }
          : locator.destination;
      const owner = yield* resolveParkOwner(registration, locator);
      return yield* atParkBoundary(owner, (native, scope, root, boundary) => {
        requireParkLocator(owner, boundary, locator);
        return parkEndpoints(locator, owner, native, scope, root, boundary).proof;
      });
    });
  const proveParkMove: SkillMutationTarget["Service"]["proveParkMove"] = Effect.fn(
    "SkillMutationTarget.proveParkMove",
  )(function* (session, request) {
    yield* requireSkillMutationAuthority(session);
    const location: SkillParkLocation =
      "recorded" in request
        ? request.recorded
        : {
            destination: request.destination,
            originalRoot: request.source.rootKind,
            leaf: request.source.leaf,
          };
    const owner = yield* resolveParkOwner(location.destination, location);
    return yield* atParkBoundary(owner, (native, scope, root, boundary) => {
      if ("recorded" in request) requireParkLocator(owner, boundary, request.recorded);
      else if (!sameParkDirectory(boundary, request.source.boundary)) throw refuse("changed");
      const { original, parked, proof } = parkEndpoints(
        location,
        owner,
        native,
        scope,
        root,
        boundary,
        "recorded" in request ? request.recorded : undefined,
      );
      if (original.missing !== null || parked.missing !== null) throw refuse("parent-missing");
      const [from, to] = request.direction === "park" ? [original, parked] : [parked, original];
      const { leaf } = location;
      if (
        uniqueParkName(native, to.parent, leaf) !== null ||
        native.statAt(to.parent, leaf) !== null
      )
        throw refusePark("collision");
      if (uniqueParkName(native, from.parent, leaf) !== leaf) throw refuse("changed");
      const source = holdParkDirectory(
        native,
        scope,
        from.parent,
        leaf,
        owner.root.identity.dev,
        "recorded" in request ? request.sourceIdentity : undefined,
      );
      const name = uniqueParkName(native, source.fd, "SKILL.md");
      if (name?.toLowerCase() !== "skill.md") throw refuse("changed");
      const named = native.statAt(source.fd, name);
      if (named?.kind === "link") throw refuse("symlink");
      if (named?.kind !== "file" || named.nlink !== 1) throw refuse("wrong-type");
      if (named.dev !== owner.root.identity.dev) throw refusePark("cross-device");
      const definitionFd = holdDescriptor(native, native.openFile(source.fd, name), scope);
      const stat = native.stat(definitionFd);
      if (stat.dev !== owner.root.identity.dev) throw refusePark("cross-device");
      if (stat.kind !== "file" || stat.nlink !== 1 || !sameIdentity(stat, named))
        throw refuse("changed");
      const sourceDefinition = {
        name,
        identity: pickSkillTreeIdentity(preferKnownIdentity(stat, named)),
      };
      if ("source" in request) {
        const reviewed = request.source;
        if (
          reviewed.entry.kind !== "present" ||
          reviewed.entry.type !== "Directory" ||
          !sameIdentity(reviewed.entry.identity, source.identity) ||
          !sameParkParents(reviewed.parents, original.parents) ||
          !sameParkDirectory(reviewed.parent, original.parents.at(-1)!) ||
          reviewed.sourceDefinition?.name !== name ||
          !sameIdentity(reviewed.sourceDefinition.identity, sourceDefinition.identity)
        )
          throw refuse("changed");
        // The ordinary source seal contains pathname evidence; the Park seal below binds the native observations.
        const current = seal(
          session,
          location.destination,
          owner,
          location.originalRoot,
          reviewed,
          reviewed.sourceDefinition,
        );
        if (Result.isFailure(sameTarget(reviewed, current))) throw refuse("changed");
      }
      const move = {
        ...proof,
        direction: request.direction,
        sourceIdentity: source.identity,
        sourceDefinition,
        contextSeal: digest([
          session.sessionId,
          session.authority,
          [...new Set(session.scopes)].sort(),
          snapshotKey(location.destination),
          proof.targetIdentity,
          proof.locatorSeal,
          leaf,
          request.direction,
          name,
        ]),
      };
      return { ...move, observedAt: parkMoveSeal(move) };
    });
  });

  const proveProjectCheckout: SkillMutationTarget["Service"]["proveProjectCheckout"] = Effect.fn(
    "SkillMutationTarget.proveProjectCheckout",
  )(function* (projectId, worktreePath, leaf) {
    if (!portableLeaf(leaf.normalize("NFC"))) return yield* refuse("invalid-leaf");
    const destination = { kind: "registered", projectId } as const;
    const owner = yield* locateOwner(destination, undefined, worktreePath);
    yield* rejectPersonalOverlap(owner, NEUTRAL);
    const observed = yield* proveEntry(owner, NEUTRAL, leaf, true);
    return seal(undefined, destination, owner, NEUTRAL, observed, null);
  });

  const listProjectWorktrees: SkillMutationTarget["Service"]["listProjectWorktrees"] = Effect.fn(
    "SkillMutationTarget.listProjectWorktrees",
  )(function* (projectId) {
    const { git } = yield* locateOwner({ kind: "registered", projectId });
    if (git.kind !== "owned") return yield* refuse("link-requires-owned-git");
    return yield* makeListT3WorktreeCheckouts(git.commonDir.path).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(() => refuse("unreadable")),
    );
  });

  const proveRecordedDestination = Effect.fn("SkillMutationTarget.proveRecordedDestination")(
    function* (
      witness: SkillCheckoutWitness,
      leaf: string,
      options?: { readonly resolveRegisteredRootByProject?: boolean },
    ) {
      if (!portableLeaf(leaf.normalize("NFC"))) return yield* refuse("invalid-leaf");
      // R-90 (A.29, narrowed to repair proofs): repair resolves a project's registered root through
      // the project regardless of what later happened to the requesting thread; forward operations
      // keep the strict requested-destination binding.
      const destination: SkillMutationDestination =
        options?.resolveRegisteredRootByProject === true &&
        witness.scope === "registered" &&
        witness.projectId !== null
          ? { kind: "registered", projectId: witness.projectId }
          : witness.requested;
      const worktreePath =
        witness.scope === "worktree" && witness.requested.kind === "registered"
          ? witness.boundaryPath
          : undefined;
      const owner = yield* locateOwner(destination, undefined, worktreePath);
      if (
        owner.scope !== witness.scope ||
        owner.projectId !== witness.projectId ||
        owner.checkoutKey !== witness.checkoutKey ||
        owner.workspaceRoot !== witness.workspaceRoot ||
        owner.root.path !== witness.boundaryPath ||
        !sameIdentity(owner.root.identity, parseSkillIdentity(witness.boundaryIdentity))
      ) {
        return yield* refuse("changed");
      }
      if (owner.git.kind !== witness.git.kind) {
        return yield* refuse("changed");
      }
      if (owner.git.kind === "owned" && witness.git.kind === "owned") {
        if (
          owner.git.commonDir.path !== witness.git.commonDirPath ||
          !sameIdentity(
            owner.git.commonDir.identity,
            parseSkillIdentity(witness.git.commonDirIdentity),
          ) ||
          owner.git.gitDir.path !== witness.git.gitDirPath ||
          !sameIdentity(owner.git.gitDir.identity, parseSkillIdentity(witness.git.gitDirIdentity))
        ) {
          return yield* refuse("changed");
        }
      } else if (
        owner.git.kind === "none" &&
        witness.git.kind === "none" &&
        owner.git.reason !== witness.git.reason
      ) {
        return yield* refuse("changed");
      }

      yield* rejectPersonalOverlap(owner, NEUTRAL);
      const observed = yield* proveEntry(owner, NEUTRAL, leaf, true);
      if (observed.parents.length !== witness.parentIdentities.length) {
        return yield* refuse("changed");
      }
      for (let index = 0; index < observed.parents.length; index += 1) {
        if (
          !sameIdentity(
            observed.parents[index]!.identity,
            parseSkillIdentity(witness.parentIdentities[index]!),
          )
        ) {
          return yield* refuse("changed");
        }
      }
      const targetIdentity = SkillOperationTargetIdentity.make(
        `skill:v1:${digest([owner.scope, owner.projectId, owner.checkoutKey, NEUTRAL, observed.leaf.normalize("NFC").toLowerCase()])}`,
      );
      const checkoutWitness = buildCheckoutWitness(
        witness.requested,
        owner,
        NEUTRAL,
        observed.parents,
      );
      return { destination, owner, observed, targetIdentity, checkoutWitness };
    },
  );

  const proveOwnedDestination: SkillMutationTarget["Service"]["proveOwnedDestination"] = Effect.fn(
    "SkillMutationTarget.proveOwnedDestination",
  )(function* (session, witness, leaf, expectedIdentity) {
    yield* requireSkillMutationAuthority(session);
    const { destination, owner, observed, targetIdentity, checkoutWitness } =
      yield* proveRecordedDestination(witness, leaf);
    // Occupied filesystem authority comes exclusively from matching store-recorded owned identity.
    const matchesOwnedCopyDirectory =
      observed.entry.kind === "present" &&
      observed.entry.type === "Directory" &&
      observed.leaf === leaf &&
      sameIdentity(observed.entry.identity, expectedIdentity);
    return {
      rootKind: NEUTRAL,
      boundary: owner.root,
      parents: observed.parents,
      parent: observed.parent,
      leaf: observed.leaf,
      entry: observed.entry,
      sourceDefinition: null,
      projectId: owner.projectId,
      checkoutKey: owner.checkoutKey,
      scope: owner.scope,
      workspaceRoot: owner.workspaceRoot,
      ...(checkoutWitness === undefined ? {} : { checkoutWitness }),
      git: owner.git,
      projectWideLink: owner.projectWideLink,
      operationClasses: matchesOwnedCopyDirectory ? FILESYSTEM : [],
      targetIdentity,
      observedAt: digest([
        "owned:v1",
        session.sessionId,
        session.authority,
        [...new Set(session.scopes)].sort(),
        snapshotKey(destination),
        owner.root,
        owner.registered,
        observed.parents,
        observed.parent,
        observed.leaf,
        observed.entry,
        owner.git,
        owner.projectWideLink,
      ]),
    } satisfies ProvedTarget;
  });

  // Untraced: shared recovery builder already covered by the enclosing traced proveDestinationRecovery / proveDestinationRecoveryOrGone spans.
  const buildRecoveredTarget = Effect.fnUntraced(function* (
    witness: SkillCheckoutWitness,
    expectedTargetIdentity: SkillOperationTargetIdentity,
    leaf: string,
    options?: { readonly resolveRegisteredRootByProject?: boolean },
  ) {
    const { destination, owner, observed, targetIdentity, checkoutWitness } =
      yield* proveRecordedDestination(witness, leaf, options);
    if (targetIdentity !== expectedTargetIdentity) {
      return yield* refuse("changed");
    }
    return {
      rootKind: NEUTRAL,
      boundary: owner.root,
      parents: observed.parents,
      parent: observed.parent,
      leaf: observed.leaf,
      entry: observed.entry,
      sourceDefinition: null,
      projectId: owner.projectId,
      checkoutKey: owner.checkoutKey,
      scope: owner.scope,
      workspaceRoot: owner.workspaceRoot,
      ...(checkoutWitness === undefined ? {} : { checkoutWitness }),
      git: owner.git,
      projectWideLink: owner.projectWideLink,
      operationClasses: observed.entry.kind === "absent" ? FILESYSTEM : [],
      targetIdentity,
      observedAt: digest([
        "recovery:v1",
        snapshotKey(destination),
        owner.root,
        owner.registered,
        observed.parents,
        observed.parent,
        observed.leaf,
        observed.entry,
        owner.git,
        owner.projectWideLink,
      ]),
    } satisfies ProvedTarget;
  });

  const proveDestinationRecovery: SkillMutationTarget["Service"]["proveDestinationRecovery"] =
    Effect.fn("SkillMutationTarget.proveDestinationRecovery")(
      function* (witness, expectedTargetIdentity, leaf) {
        return yield* buildRecoveredTarget(witness, expectedTargetIdentity, leaf);
      },
    );

  const GONE_CANDIDATE_REASONS = new Set<SkillMutationTargetError["reason"]>([
    "checkout-fallback",
    "target-unavailable",
    "wrong-checkout",
    "changed",
    // SkillCheckoutTarget maps a missing registered workspaceRoot to "unreadable";
    // verifyCheckoutGone still strictly refuses denied/unreadable probes via no-follow lstat + readDirectory.
    "unreadable",
  ]);

  const verifyNoFollowDirectoryOrMissing = Effect.fnUntraced(function* (
    targetPath: string,
    expectedIdentity: Identity,
  ): Effect.fn.Return<"missing" | "matched", SkillMutationTargetError> {
    const parsed = path.parse(targetPath);
    const segments = targetPath
      .slice(parsed.root.length)
      .split(path.sep)
      .filter((segment) => segment.length > 0);
    let current = parsed.root;
    let lastStat: FileSystem.File.Info | null = null;
    for (const segment of segments) {
      current = path.join(current, segment);
      const stat = yield* lstat(current);
      if (stat === null) {
        return "missing";
      }
      if (stat.type === "SymbolicLink" || stat.type !== "Directory") {
        return yield* refuse("changed");
      }
      lastStat = stat;
    }
    if (lastStat === null) {
      return yield* refuse("changed");
    }
    const id = yield* identity(lastStat);
    if (!sameIdentity(id, expectedIdentity)) {
      return yield* refuse("changed");
    }
    return "matched";
  });

  // Untraced: internal helper already covered by the enclosing traced proveDestinationRecoveryOrGone / verifyCheckoutGone spans.
  const checkRegistrationStatus = Effect.fnUntraced(function* (
    witness: SkillCheckoutWitness,
  ): Effect.fn.Return<
    {
      readonly status: "registered" | "unregistered" | "project-repointed";
      readonly repointedWorktreePath?: string;
    },
    SkillMutationTargetError
  > {
    if (witness.scope === "environment") {
      return { status: "registered" };
    }
    if (witness.projectId === null || witness.workspaceRoot === null) {
      return yield* refuse("target-unavailable");
    }
    const project = yield* projects
      .get(witness.projectId)
      .pipe(Effect.mapError(() => refuse("unreadable")));
    if (
      Option.isNone(project) ||
      project.value.deletedAt !== null ||
      project.value.projectId !== witness.projectId
    ) {
      return { status: "unregistered" };
    }
    if (project.value.workspaceRoot !== witness.workspaceRoot) {
      return { status: "project-repointed" };
    }
    // R-90 (A.29): for registered-root checkouts, the project is the registration; only worktrees depend on the thread.
    if (witness.scope === "worktree") {
      if (witness.requested.kind !== "checkout") {
        return yield* refuse("changed");
      }
      const thread = yield* threads
        .findThread(witness.requested.threadId)
        .pipe(Effect.mapError(() => refuse("unreadable")));
      if (
        thread === null ||
        thread.id !== witness.requested.threadId ||
        thread.deletedAt !== null ||
        thread.projectId !== witness.projectId
      ) {
        return { status: "unregistered" };
      }
      if (thread.worktreePath === null) {
        return { status: "unregistered" };
      }
      if (thread.worktreePath !== witness.boundaryPath) {
        // R-89 (A.29): a failed bounded lookup of the thread's worktree path refuses unreadable
        // rather than treating the lookup failure as an unregistered checkout.
        const resolvedWt = yield* bounded(thread.worktreePath);
        if (resolvedWt.status !== "found" && resolvedWt.status !== "not-found") {
          return yield* refuse("unreadable");
        }
        const resolvedPath =
          resolvedWt.status === "found" ? resolvedWt.canonicalPath : resolvedWt.canonicalLocation;
        if (resolvedPath !== witness.boundaryPath) {
          return { status: "unregistered", repointedWorktreePath: thread.worktreePath };
        }
      }
    }
    return { status: "registered" };
  });

  // Untraced: single-caller bounded readability probe (opendir + at most one read) inside the traced verifyCheckoutGone span.
  const verifyDirectoryReadableBounded = Effect.fnUntraced(function* (
    dirPath: string,
  ): Effect.fn.Return<void, SkillMutationTargetError> {
    yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => NodeFSP.opendir(dirPath, { bufferSize: 1 }),
        catch: () => refuse("unreadable"),
      }),
      (dir) =>
        Effect.tryPromise({
          try: () => dir.read(),
          catch: () => refuse("unreadable"),
        }).pipe(Effect.asVoid),
      (dir) => Effect.promise(() => dir.close()).pipe(Effect.ignore),
    );
  });

  const verifyCheckoutGone = Effect.fn("SkillMutationTarget.verifyCheckoutGone")(function* (
    witness: SkillCheckoutWitness,
    expectedTargetIdentity: SkillOperationTargetIdentity,
    leaf: string,
    originalFailureReason: SkillMutationTargetError["reason"],
  ): Effect.fn.Return<
    VerifiedGoneCheckoutProof | PresentUnregisteredCheckoutProof,
    SkillMutationTargetError
  > {
    if (!portableLeaf(leaf.normalize("NFC"))) {
      return yield* refuse("invalid-leaf");
    }
    const expectedIdentityFromWitness = SkillOperationTargetIdentity.make(
      `skill:v1:${digest([witness.scope, witness.projectId, witness.checkoutKey, NEUTRAL, leaf.normalize("NFC").toLowerCase()])}`,
    );
    if (expectedIdentityFromWitness !== expectedTargetIdentity) {
      return yield* refuse("changed");
    }
    if (
      !path.isAbsolute(witness.boundaryPath) ||
      path.normalize(witness.boundaryPath) !== witness.boundaryPath ||
      path.dirname(witness.boundaryPath) === witness.boundaryPath
    ) {
      return yield* refuse("target-unavailable");
    }

    const state = yield* bounded(config.stateDir);
    const statePath =
      state.status === "found"
        ? state.canonicalPath
        : state.status === "not-found"
          ? state.canonicalLocation
          : null;
    if (statePath === null) {
      return yield* refuse("unreadable");
    }
    if (
      isWithinExactRoot(path, witness.boundaryPath, statePath) ||
      (yield* internalPathGuard.isProtectedPath(witness.boundaryPath))
    ) {
      return yield* refuse("protected");
    }

    const registration = yield* checkRegistrationStatus(witness);
    const registrationStatus = registration.status;

    // Strict no-follow component-by-component walk from root to witness.boundaryPath.
    const parsed = path.parse(witness.boundaryPath);
    const rootPath = parsed.root;
    const segments = witness.boundaryPath
      .slice(rootPath.length)
      .split(path.sep)
      .filter((segment) => segment.length > 0);
    if (segments.length === 0) {
      return yield* refuse("target-unavailable");
    }
    const rootStat = yield* lstat(rootPath);
    if (rootStat === null || rootStat.type !== "Directory") {
      return yield* refuse("unreadable");
    }
    const rootIdentity = yield* identity(rootStat);

    let current = rootPath;
    const existingAncestors: Array<Directory> = [];
    let lastExistingDir: Directory | null = null;
    let missingPath: string | null = null;
    let missingName: string | null = null;

    for (const segment of segments) {
      const nextPath = path.join(current, segment);
      if (
        isWithinExactRoot(path, nextPath, statePath) ||
        (yield* internalPathGuard.isProtectedPath(nextPath))
      ) {
        return yield* refuse("protected");
      }
      const stat = yield* lstat(nextPath);
      if (stat === null) {
        missingPath = nextPath;
        missingName = segment;
        break;
      }
      if (stat.type === "SymbolicLink" || stat.type !== "Directory") {
        return yield* refuse("changed");
      }
      lastExistingDir = { path: nextPath, identity: yield* identity(stat) };
      existingAncestors.push(lastExistingDir);
      current = nextPath;
    }

    const recordedBoundaryIdentity = parseSkillIdentity(witness.boundaryIdentity);

    if (missingPath === null || missingName === null) {
      // R-90: recorded boundary is still present with its recorded identity, but the recorded
      // registration (thread or project) no longer resolves to it. Never looks inside the checkout.
      if (
        lastExistingDir !== null &&
        witness.scope !== "environment" &&
        (registrationStatus === "unregistered" || registrationStatus === "project-repointed") &&
        sameIdentity(lastExistingDir.identity, recordedBoundaryIdentity)
      ) {
        return {
          kind: "present-unregistered",
          boundaryPath: witness.boundaryPath,
          boundary: lastExistingDir,
          observedAt: digest([
            "present-unregistered:v1",
            witness.scope,
            witness.projectId,
            witness.checkoutKey,
            witness.boundaryPath,
            lastExistingDir,
          ]),
          ...(registration.repointedWorktreePath === undefined
            ? {}
            : { repointedWorktreePath: registration.repointedWorktreePath }),
        } satisfies PresentUnregisteredCheckoutProof;
      }
      // Boundary path still exists with a different inode (replacement) or active registration failed -> never gone.
      return yield* refuse(originalFailureReason === "unreadable" ? "unreadable" : "changed");
    }

    // Verify recorded registration or environment context for the gone branch.
    if (witness.scope === "environment") {
      const resolvedHome = yield* bounded(home);
      if (resolvedHome.status === "found") {
        return yield* refuse("changed");
      }
      if (resolvedHome.status !== "not-found") {
        return yield* refuse("unreadable");
      }
      if (resolvedHome.canonicalLocation !== witness.boundaryPath) {
        return yield* refuse("target-unavailable");
      }
    } else {
      if (registrationStatus === "project-repointed") {
        return yield* refuse("target-unavailable");
      }
      if (witness.scope === "worktree" && witness.git.kind === "owned") {
        yield* verifyNoFollowDirectoryOrMissing(
          witness.git.commonDirPath,
          parseSkillIdentity(witness.git.commonDirIdentity),
        );
      }
    }

    if (lastExistingDir === null) {
      // Absence directly under filesystem root cannot distinguish a detached mount from deletion.
      return yield* refuse("target-unavailable");
    }

    // R-91: every existing ancestor once on the recorded device must remain a real directory on
    // the recorded device (no cross-device hop or detached mount), and the last one must be on it.
    let enteredRecordedDevice = rootIdentity.dev === recordedBoundaryIdentity.dev;
    for (const ancestor of existingAncestors) {
      if (ancestor.identity.dev === recordedBoundaryIdentity.dev) {
        enteredRecordedDevice = true;
      } else if (enteredRecordedDevice) {
        return yield* refuse("target-unavailable");
      }
    }
    if (!enteredRecordedDevice || lastExistingDir.identity.dev !== recordedBoundaryIdentity.dev) {
      return yield* refuse("target-unavailable");
    }

    // R-91: bounded readability probe (open the last existing ancestor and read at most one entry)
    // catches execute-only (0o111) or denied (0o000) directories without unbounded readDirectory.
    yield* verifyDirectoryReadableBounded(lastExistingDir.path);

    const recheckMissing = yield* lstat(missingPath);
    if (recheckMissing !== null) {
      return yield* refuse("changed");
    }
    const recheckContaining = yield* lstat(lastExistingDir.path);
    if (
      recheckContaining === null ||
      recheckContaining.type !== "Directory" ||
      !sameIdentity(lastExistingDir.identity, yield* identity(recheckContaining))
    ) {
      return yield* refuse("changed");
    }

    return {
      kind: "verified-gone",
      boundaryPath: witness.boundaryPath,
      missingPath,
      containingBoundary: lastExistingDir,
      observedAt: digest([
        "verified-gone:v1",
        witness.scope,
        witness.projectId,
        witness.checkoutKey,
        witness.boundaryPath,
        missingPath,
        lastExistingDir,
      ]),
    } satisfies VerifiedGoneCheckoutProof;
  });

  const proveDestinationRecoveryOrGone: SkillMutationTarget["Service"]["proveDestinationRecoveryOrGone"] =
    Effect.fn("SkillMutationTarget.proveDestinationRecoveryOrGone")(
      function* (witness, expectedTargetIdentity, leaf) {
        const presentResult = yield* Effect.result(
          buildRecoveredTarget(witness, expectedTargetIdentity, leaf, {
            resolveRegisteredRootByProject: true,
          }),
        );
        if (Result.isSuccess(presentResult)) {
          return {
            kind: "present",
            target: presentResult.success,
          } satisfies RepairDestinationProof;
        }
        if (
          presentResult.failure.reason === "invalid-leaf" ||
          presentResult.failure.reason === "protected"
        ) {
          return yield* presentResult.failure;
        }
        if (!GONE_CANDIDATE_REASONS.has(presentResult.failure.reason)) {
          const regStatus = yield* Effect.result(checkRegistrationStatus(witness));
          if (
            Result.isFailure(regStatus) ||
            (regStatus.success.status !== "unregistered" &&
              regStatus.success.status !== "project-repointed")
          ) {
            return yield* presentResult.failure;
          }
        }
        return yield* verifyCheckoutGone(
          witness,
          expectedTargetIdentity,
          leaf,
          presentResult.failure.reason,
        );
      },
    );

  const proveRepairDestination: SkillMutationTarget["Service"]["proveRepairDestination"] =
    Effect.fn("SkillMutationTarget.proveRepairDestination")(
      function* (session, witness, expectedTargetIdentity, leaf) {
        yield* requireSkillMutationAuthority(session);
        return yield* proveDestinationRecoveryOrGone(witness, expectedTargetIdentity, leaf);
      },
    );

  const proveSetupParents: SkillMutationTarget["Service"]["proveSetupParents"] = Effect.fn(
    "SkillMutationTarget.proveSetupParents",
  )(function* (session, destination) {
    yield* requireSkillMutationAuthority(session);
    const owner = yield* locateOwner(destination);
    yield* rejectPersonalOverlap(owner, NEUTRAL);
    const { root, scope, projectId, checkoutKey } = owner;
    const { parents } = yield* proveParents(root, NEUTRAL, true);
    return {
      boundary: root,
      parents: [parents[0] ?? null, parents[1] ?? null],
      targetIdentity: SkillOperationTargetIdentity.make(
        `skill:v1:${digest([scope, projectId, checkoutKey, NEUTRAL, null])}`,
      ),
    };
  });

  const proveSetupClaude = Effect.fn("SkillMutationTarget.proveSetupClaude")(function* (
    owner: Effect.Success<ReturnType<typeof locateOwner>>,
    statePath: string,
  ): Effect.fn.Return<ProvedSetupClaude, SkillMutationTargetError> {
    if (owner.git.kind !== "owned") {
      return {
        parent: null,
        alias: { kind: "absent" },
        git: { kind: "not-applicable" },
      };
    }
    yield* rejectPersonalOverlap(owner, CLAUDE);
    const claudePath = path.join(owner.root.path, ".claude");
    const claudeSkillsPath = path.join(claudePath, "skills");
    if (
      isWithinExactRoot(path, claudePath, statePath) ||
      isWithinExactRoot(path, claudeSkillsPath, statePath) ||
      (yield* internalPathGuard.isProtectedPath(claudePath)) ||
      (yield* internalPathGuard.isProtectedPath(claudeSkillsPath))
    ) {
      return yield* refuse("protected");
    }
    const parent = yield* directory(claudePath).pipe(
      Effect.catchIf(
        (error) => error.reason === "parent-missing",
        () => Effect.succeed(null),
      ),
    );
    if (parent !== null) {
      yield* rejectNestedRepository(parent.path);
    }

    const gitLocation = {
      gitDir: owner.git.gitDir.path,
      commonDir: owner.git.commonDir.path,
      repoRoot: owner.root.path,
    };
    const coreSymlinks = yield* readCoreSymlinks(gitLocation).pipe(
      Effect.mapError(() => refuse("unreadable")),
    );
    const indexStdout = yield* readIndex(gitLocation, CLAUDE).pipe(
      Effect.mapError(() => refuse("unreadable")),
    );
    const headStdout = yield* readHead(gitLocation, CLAUDE).pipe(
      Effect.mapError(() => refuse("unreadable")),
    );
    const indexStatus =
      indexStdout === ""
        ? ("absent" as const)
        : matchesClaudeAliasIndex(indexStdout)
          ? ("matching-alias" as const)
          : ("incompatible" as const);
    const gitState: SetupClaudeGitState = {
      kind: "checked",
      coreSymlinks,
      indexStatus,
      headPresent: headStdout !== "",
    };

    let alias: SetupClaudeAliasState = { kind: "absent" };
    if (parent !== null) {
      const canonicalParent = yield* realPath(claudePath);
      if (path.dirname(canonicalParent) !== owner.root.path) {
        return yield* refuse("changed");
      }
      const canonicalParentStat = yield* lstat(canonicalParent);
      if (
        canonicalParentStat?.type !== "Directory" ||
        !sameIdentity(parent.identity, yield* identity(canonicalParentStat))
      ) {
        return yield* refuse("changed");
      }
      if (path.basename(canonicalParent) !== ".claude") {
        alias = { kind: "case-conflict", scope: "parent", identity: parent.identity };
      } else {
        const aliasStat = yield* lstat(claudeSkillsPath);
        if (aliasStat !== null) {
          const aliasId = yield* identity(aliasStat);
          const parentEntries = yield* fs
            .readDirectory(parent.path)
            .pipe(Effect.mapError(() => refuse("changed")));
          if (!parentEntries.includes("skills")) {
            alias = { kind: "case-conflict", scope: "alias", identity: aliasId };
          } else if (aliasStat.type === "SymbolicLink") {
            const literal = yield* fs
              .readLink(claudeSkillsPath)
              .pipe(Effect.mapError(() => refuse("changed")));
            const recheck = yield* lstat(claudeSkillsPath);
            if (
              recheck?.type !== "SymbolicLink" ||
              !sameIdentity(aliasId, yield* identity(recheck))
            ) {
              return yield* refuse("changed");
            }
            if (literal !== CLAUDE_TARGET) {
              alias = { kind: "foreign-link", identity: aliasId, target: literal };
            } else if (gitState.kind === "checked" && gitState.indexStatus === "matching-alias") {
              alias = { kind: "tracked-match", identity: aliasId, target: CLAUDE_TARGET };
            } else {
              alias = { kind: "untracked-match", identity: aliasId, target: CLAUDE_TARGET };
            }
          } else if (aliasStat.type === "Directory") {
            alias = { kind: "conflict-directory", identity: aliasId };
          } else {
            alias = { kind: "wrong-type", type: aliasStat.type, identity: aliasId };
          }
        }
      }
    }

    return { parent, alias, git: gitState };
  });

  const proveSetup: SkillMutationTarget["Service"]["proveSetup"] = Effect.fn(
    "SkillMutationTarget.proveSetup",
  )(function* (session, destination, options) {
    yield* requireSkillMutationAuthority(session);
    const owner = yield* locateOwner(destination);
    yield* rejectPersonalOverlap(owner, NEUTRAL);
    const { root, scope, projectId, checkoutKey, workspaceRoot, git } = owner;
    const walked = yield* proveParents(root, NEUTRAL, true);
    const parents: readonly [Directory | null, Directory | null] = [
      walked.parents[0] ?? null,
      walked.parents[1] ?? null,
    ];
    const isWorktree = destination.kind === "checkout" || scope === "worktree";
    const operationClasses = isWorktree ? [] : FILESYSTEM;
    const claude =
      options?.includeClaude && !isWorktree && destination.kind !== "environment"
        ? yield* proveSetupClaude(owner, walked.statePath)
        : null;
    const targetIdentity = SkillOperationTargetIdentity.make(
      `skill:v1:${digest([scope, projectId, checkoutKey, NEUTRAL, null])}`,
    );
    const observedAt = digest([
      session.sessionId,
      session.authority,
      [...new Set(session.scopes)].sort(),
      snapshotKey(destination),
      owner.root,
      owner.registered,
      parents,
      claude,
      git,
      operationClasses,
    ]);
    return {
      boundary: root,
      parents,
      targetIdentity,
      scope,
      projectId,
      checkoutKey,
      workspaceRoot,
      git,
      operationClasses,
      observedAt,
      claude,
    };
  });

  const proveSetupRecovery: SkillMutationTarget["Service"]["proveSetupRecovery"] = Effect.fn(
    "SkillMutationTarget.proveSetupRecovery",
  )(function* (locator) {
    const destination: SkillMutationDestination =
      locator.kind === "environment"
        ? { kind: "environment" }
        : { kind: "registered", projectId: locator.projectId };
    const owner = yield* locateOwner(destination);
    yield* rejectPersonalOverlap(owner, NEUTRAL);
    if (!sameIdentity(owner.root.identity, locator.boundaryIdentity)) {
      return yield* refuse("changed");
    }
    const targetIdentity = SkillOperationTargetIdentity.make(
      `skill:v1:${digest([owner.scope, owner.projectId, owner.checkoutKey, NEUTRAL, null])}`,
    );
    if (targetIdentity !== locator.targetIdentity) {
      return yield* refuse("changed");
    }
    const { parents } = yield* proveParents(owner.root, NEUTRAL, true);
    return {
      boundary: owner.root,
      parents: [parents[0] ?? null, parents[1] ?? null],
      targetIdentity,
    };
  });

  const proveSetupClaudeSpelling: SkillMutationTarget["Service"]["proveSetupClaudeSpelling"] =
    Effect.fn("SkillMutationTarget.proveSetupClaudeSpelling")(function* (input) {
      const boundaryStat = yield* lstat(input.boundary.path);
      if (
        boundaryStat?.type !== "Directory" ||
        !sameIdentity(input.boundary.identity, yield* identity(boundaryStat))
      ) {
        return yield* refuse("changed");
      }
      const claudePath = path.join(input.boundary.path, ".claude");
      const canonicalParent = yield* realPath(claudePath);
      if (
        path.dirname(canonicalParent) !== input.boundary.path ||
        path.basename(canonicalParent) !== ".claude"
      ) {
        return yield* refuse("changed");
      }
      const canonicalParentStat = yield* lstat(canonicalParent);
      if (
        canonicalParentStat?.type !== "Directory" ||
        !sameIdentity(input.claudeParentIdentity, yield* identity(canonicalParentStat))
      ) {
        return yield* refuse("changed");
      }
      if (input.claudeAliasIdentity !== null) {
        const parentEntries = yield* fs
          .readDirectory(canonicalParent)
          .pipe(Effect.mapError(() => refuse("changed")));
        if (!parentEntries.includes("skills")) {
          return yield* refuse("changed");
        }
        const aliasStat = yield* lstat(path.join(canonicalParent, "skills"));
        if (
          aliasStat === null ||
          !sameIdentity(input.claudeAliasIdentity, yield* identity(aliasStat))
        ) {
          return yield* refuse("changed");
        }
      }
    });

  return SkillMutationTarget.of({
    proveParkParent,
    proveParkMove,
    sameParkMove,
    proveParkEndpoints,
    proveParkEndpointsRecovery,
    proveDestination,
    proveOwnedDestination,
    proveProjectCheckout,
    listProjectWorktrees,
    proveDestinationRecovery,
    proveDestinationRecoveryOrGone,
    proveRepairDestination,
    proveLinkPreflight,
    proveSetupParents,
    proveSetup,
    proveSetupRecovery,
    proveSetupClaudeSpelling,
    proveSourceBinding,
    sameTarget,
  });
});

/** @public Consumed by S2-C when the operation handlers land. */
export const layer = Layer.effect(SkillMutationTarget, make);
