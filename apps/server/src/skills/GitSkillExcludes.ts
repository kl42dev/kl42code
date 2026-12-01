// @effect-diagnostics-next-line nodeBuiltinImport:off -- Read inherited umask only when creating a missing info directory.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Cryptographic nonce for exclusive temporary exclude files.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  makeCheckSkillGitIgnore,
  makeListSkillGitTrackedPaths,
  type SkillGitIgnoreMatch,
  type SkillGitLocation,
} from "./skillGitIndex.ts";
import {
  expandCheckIgnorePaths,
  isCoveredBySkillExcludeRules,
  isReservedDirectorySlotPath,
  isValidExcludeEnvironmentId,
  isValidExcludeVerifyPath,
  isValidManagedLinkLeaf,
  planSkillExcludeEdit,
  SKILL_EXCLUDE_MAX_BYTES,
  SKILL_EXCLUDE_TEMP_PREFIX,
  SKILL_NEUTRAL_ROOT,
  SKILL_RESERVED_INDEX_GLOBS,
  type SkillExcludeRules,
} from "./skillGitPaths.ts";
import type { ProvedTarget } from "./SkillMutationTarget.ts";
import {
  isSkillTreeNativeError,
  openSkillTreeNative,
  SkillTreeNativeError,
  type SkillTreeNative,
  type SkillTreeStat,
} from "./skillTreeNative.ts";
import { holdDescriptor, sameIdentity, sameStat } from "./skillTreeObservation.ts";

/** @public Consumed by S2-C when the operation handlers land. */
export class GitSkillExcludeInvalidRuleError extends Schema.TaggedError<
  GitSkillExcludeInvalidRuleError,
  { readonly brand: unique symbol }
>()("GitSkillExcludeInvalidRuleError", {
  field: Schema.Literals(["environment-id", "managed-leaf", "verify-path"]),
}) {
  override get message(): string {
    return `Cannot represent ${this.field} as a literal anchored Git exclude rule.`;
  }
}

export type GitSkillExcludeTarget = Pick<ProvedTarget, "boundary" | "git">;
type OwnedGitTarget = {
  readonly boundary: ProvedTarget["boundary"];
  readonly git: Extract<ProvedTarget["git"], { readonly kind: "owned" }>;
};

export type GitSkillExcludeSyncInput = {
  readonly target: GitSkillExcludeTarget;
  readonly environmentId: EnvironmentId;
  readonly rules: SkillExcludeRules;
  readonly verifyPaths: ReadonlyArray<string>;
};

export type GitSkillExcludeVerifyInput = {
  readonly target: GitSkillExcludeTarget;
  readonly managedLinkLeaves?: ReadonlyArray<string>;
  readonly verifyPaths: ReadonlyArray<string>;
};

export type GitSkillExcludeObstruction = "negated" | "tracked" | "not-ignored";

const UnavailableStageSchema = Schema.Literals([
  "platform",
  "proof",
  "info-dir",
  "lock",
  "leftover",
  "exclude-file",
  "parse",
  "write",
  "verify",
]);

export type GitSkillExcludeUnavailableStage = typeof UnavailableStageSchema.Type;

export type GitSkillExcludeOutcome =
  | {
      readonly status: "no-git-directory";
      readonly reason: Extract<ProvedTarget["git"], { readonly kind: "none" }>["reason"];
    }
  | {
      readonly status: "effective";
      readonly changed: boolean;
      readonly blockPresent: boolean;
      readonly blockDigest: string | null;
    }
  | {
      readonly status: "ineffective";
      readonly changed: boolean;
      readonly blockPresent: boolean;
      readonly blockDigest: string | null;
      readonly name: string;
      readonly obstruction: GitSkillExcludeObstruction;
    }
  | {
      readonly status: "busy";
    }
  | {
      readonly status: "unavailable";
      readonly changed: boolean;
      readonly stage: GitSkillExcludeUnavailableStage;
    };

export type GitSkillExcludeVerifyOutcome =
  | {
      readonly status: "no-git-directory";
      readonly reason: Extract<ProvedTarget["git"], { readonly kind: "none" }>["reason"];
    }
  | { readonly status: "effective" }
  | {
      readonly status: "ineffective";
      readonly name: string;
      readonly obstruction: GitSkillExcludeObstruction;
    }
  | {
      readonly status: "unavailable";
      readonly stage: "platform" | "proof" | "info-dir" | "exclude-file" | "verify";
    };

export const LoadSkillTreeNative = Context.Reference<typeof openSkillTreeNative>(
  "t3/skills/GitSkillExcludes/LoadSkillTreeNative",
  { defaultValue: () => openSkillTreeNative },
);

export const BeforeGitExcludeRename = Context.Reference<
  (context: { readonly tempName: string }) => void
>("t3/skills/GitSkillExcludes/BeforeGitExcludeRename", {
  defaultValue: () => () => {},
});

/** @public Consumed by S2-C when the operation handlers land. */
export class GitSkillExcludes extends Context.Service<
  GitSkillExcludes,
  {
    readonly sync: (
      input: GitSkillExcludeSyncInput,
    ) => Effect.Effect<GitSkillExcludeOutcome, GitSkillExcludeInvalidRuleError>;
    readonly verify: (
      input: GitSkillExcludeVerifyInput,
    ) => Effect.Effect<GitSkillExcludeVerifyOutcome, GitSkillExcludeInvalidRuleError>;
  }
>()("t3/skills/GitSkillExcludes") {}

class StageFailure extends Schema.TaggedError<StageFailure, { readonly brand: unique symbol }>()(
  "GitSkillExcludesStageFailure",
  {
    stage: UnavailableStageSchema,
    changed: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    return `Git skill exclude operation unavailable (${this.stage}).`;
  }
}
const isStageFailure = Schema.is(StageFailure);

type HeldProof =
  | {
      readonly kind: "registered";
      readonly boundaryFd: number;
      readonly boundaryStat: SkillTreeStat;
      readonly commonDirFd: number;
      readonly commonStat: SkillTreeStat;
      readonly gitDirFd: number;
      readonly gitDirStat: SkillTreeStat;
    }
  | {
      readonly kind: "worktree";
      readonly boundaryFd: number;
      readonly boundaryStat: SkillTreeStat;
      readonly commonDirFd: number;
      readonly commonStat: SkillTreeStat;
      readonly worktreesFd: number;
      readonly worktreesStat: SkillTreeStat;
      readonly gitDirName: string;
      readonly gitDirFd: number;
      readonly gitDirStat: SkillTreeStat;
    };

function readUmask(): number {
  const mask = NodeChildProcess.execFileSync("/bin/sh", ["-c", "umask"], {
    encoding: "utf8",
    env: {},
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!/^[0-7]{3,4}$/u.test(mask)) {
    throw new SkillTreeNativeError({ call: "umask", reason: "io" });
  }
  return Number.parseInt(mask, 8);
}

function holdProofDirectories(
  native: SkillTreeNative,
  target: OwnedGitTarget,
  path: Path.Path,
  scope: DisposableStack,
): HeldProof {
  const boundaryFd = holdDescriptor(native, native.openRoot(target.boundary.path), scope);
  const boundaryStat = native.stat(boundaryFd);
  if (boundaryStat.kind !== "directory" || !sameIdentity(boundaryStat, target.boundary.identity)) {
    throw new StageFailure({ stage: "proof" });
  }

  if (target.git.commonDir.path === target.git.gitDir.path) {
    if (target.git.commonDir.path !== path.join(target.boundary.path, ".git")) {
      throw new StageFailure({ stage: "proof" });
    }
    const commonDirFd = holdDescriptor(native, native.openDirectory(boundaryFd, ".git"), scope);
    const commonStat = native.stat(commonDirFd);
    if (
      commonStat.kind !== "directory" ||
      !sameIdentity(commonStat, target.git.commonDir.identity) ||
      !sameIdentity(commonStat, target.git.gitDir.identity)
    ) {
      throw new StageFailure({ stage: "proof" });
    }
    return {
      kind: "registered",
      boundaryFd,
      boundaryStat,
      commonDirFd,
      commonStat,
      gitDirFd: commonDirFd,
      gitDirStat: commonStat,
    };
  }

  const dotGit = native.statAt(boundaryFd, ".git");
  if (dotGit === null || dotGit.kind !== "file") {
    throw new StageFailure({ stage: "proof" });
  }
  const commonDirFd = holdDescriptor(native, native.openRoot(target.git.commonDir.path), scope);
  const commonStat = native.stat(commonDirFd);
  if (commonStat.kind !== "directory" || !sameIdentity(commonStat, target.git.commonDir.identity)) {
    throw new StageFailure({ stage: "proof" });
  }
  if (path.dirname(target.git.gitDir.path) !== path.join(target.git.commonDir.path, "worktrees")) {
    throw new StageFailure({ stage: "proof" });
  }
  const worktreesFd = holdDescriptor(native, native.openDirectory(commonDirFd, "worktrees"), scope);
  const worktreesStat = native.stat(worktreesFd);
  if (worktreesStat.kind !== "directory" || worktreesStat.dev !== commonStat.dev) {
    throw new StageFailure({ stage: "proof" });
  }
  const gitDirName = path.basename(target.git.gitDir.path);
  const gitDirFd = holdDescriptor(native, native.openDirectory(worktreesFd, gitDirName), scope);
  const gitDirStat = native.stat(gitDirFd);
  if (gitDirStat.kind !== "directory" || !sameIdentity(gitDirStat, target.git.gitDir.identity)) {
    throw new StageFailure({ stage: "proof" });
  }
  return {
    kind: "worktree",
    boundaryFd,
    boundaryStat,
    commonDirFd,
    commonStat,
    worktreesFd,
    worktreesStat,
    gitDirName,
    gitDirFd,
    gitDirStat,
  };
}

function openOrCreateInfoDir(
  native: SkillTreeNative,
  commonDirFd: number,
  commonStat: SkillTreeStat,
  scope: DisposableStack,
): { readonly infoFd: number; readonly infoStat: SkillTreeStat } {
  let infoFd: number;
  try {
    infoFd = holdDescriptor(native, native.openDirectory(commonDirFd, "info"), scope);
  } catch (error) {
    if (!isSkillTreeNativeError(error) || error.reason !== "missing") {
      throw new StageFailure({ stage: "info-dir" });
    }
    const mask = readUmask();
    let created = false;
    try {
      native.mkdir(commonDirFd, "info");
      created = true;
    } catch (mkdirError) {
      if (!isSkillTreeNativeError(mkdirError) || mkdirError.reason !== "exists") {
        throw new StageFailure({ stage: "info-dir" });
      }
    }
    try {
      infoFd = holdDescriptor(native, native.openDirectory(commonDirFd, "info"), scope);
    } catch {
      throw new StageFailure({ stage: "info-dir" });
    }
    const createdStat = native.stat(infoFd);
    if (createdStat.kind !== "directory" || createdStat.dev !== commonStat.dev) {
      throw new StageFailure({ stage: "info-dir" });
    }
    if (created) {
      if ((createdStat.mode & ~0o2000) !== 0o700) {
        throw new StageFailure({ stage: "info-dir" });
      }
      native.chmod(infoFd, (createdStat.mode & 0o2000) | (0o777 & ~mask));
      native.sync(infoFd);
      native.sync(commonDirFd);
    }
  }

  const infoStat = native.stat(infoFd);
  if (infoStat.kind !== "directory" || infoStat.dev !== commonStat.dev) {
    throw new StageFailure({ stage: "info-dir" });
  }
  const namedInfo = native.statAt(commonDirFd, "info");
  if (namedInfo === null || namedInfo.kind !== "directory" || !sameIdentity(namedInfo, infoStat)) {
    throw new StageFailure({ stage: "info-dir" });
  }
  return { infoFd, infoStat };
}

function recheckProofAndInfo(
  native: SkillTreeNative,
  target: OwnedGitTarget,
  held: HeldProof,
  infoStat: SkillTreeStat,
): boolean {
  try {
    using recheckScope = new DisposableStack();
    const boundaryCheckFd = holdDescriptor(
      native,
      native.openRoot(target.boundary.path),
      recheckScope,
    );
    if (
      !sameIdentity(native.stat(boundaryCheckFd), target.boundary.identity) ||
      !sameIdentity(native.stat(held.boundaryFd), target.boundary.identity)
    ) {
      return false;
    }
    if (held.kind === "registered") {
      const dotGit = native.statAt(held.boundaryFd, ".git");
      if (
        dotGit === null ||
        dotGit.kind !== "directory" ||
        !sameIdentity(dotGit, held.commonStat) ||
        !sameIdentity(native.stat(held.commonDirFd), target.git.commonDir.identity)
      ) {
        return false;
      }
    } else {
      const dotGit = native.statAt(held.boundaryFd, ".git");
      if (dotGit === null || dotGit.kind !== "file") return false;
      const commonCheckFd = holdDescriptor(
        native,
        native.openRoot(target.git.commonDir.path),
        recheckScope,
      );
      if (
        !sameIdentity(native.stat(commonCheckFd), target.git.commonDir.identity) ||
        !sameIdentity(native.stat(held.commonDirFd), target.git.commonDir.identity)
      ) {
        return false;
      }
      const worktrees = native.statAt(held.commonDirFd, "worktrees");
      if (
        worktrees === null ||
        worktrees.kind !== "directory" ||
        !sameIdentity(worktrees, held.worktreesStat)
      ) {
        return false;
      }
      const gitDir = native.statAt(held.worktreesFd, held.gitDirName);
      if (
        gitDir === null ||
        gitDir.kind !== "directory" ||
        !sameIdentity(gitDir, held.gitDirStat) ||
        !sameIdentity(native.stat(held.gitDirFd), target.git.gitDir.identity)
      ) {
        return false;
      }
    }
    const namedInfo = native.statAt(held.commonDirFd, "info");
    if (
      namedInfo === null ||
      namedInfo.kind !== "directory" ||
      namedInfo.dev !== held.commonStat.dev ||
      !sameIdentity(namedInfo, infoStat)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function cleanupLeftovers(native: SkillTreeNative, infoFd: number, infoStat: SkillTreeStat): void {
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const name of native.names(infoFd)) {
    if (seen.has(name)) throw new StageFailure({ stage: "leftover" });
    seen.add(name);
    if (name.startsWith(SKILL_EXCLUDE_TEMP_PREFIX)) {
      candidates.push(name);
    }
  }
  for (const name of candidates) {
    const stat = native.statAt(infoFd, name);
    if (stat === null || stat.kind !== "file" || stat.nlink !== 1 || stat.dev !== infoStat.dev) {
      throw new StageFailure({ stage: "leftover" });
    }
  }
  for (const name of candidates) {
    native.unlink(infoFd, name, "file");
    if (native.statAt(infoFd, name) !== null) throw new StageFailure({ stage: "leftover" });
  }
  if (candidates.length > 0) {
    native.sync(infoFd);
  }
}

function readExcludeFile(
  native: SkillTreeNative,
  infoFd: number,
  infoStat: SkillTreeStat,
): {
  readonly beforeStat: SkillTreeStat | null;
  readonly existingBytes: Uint8Array | null;
  readonly existingMode: number | null;
} {
  const beforeStat = native.statAt(infoFd, "exclude");
  if (beforeStat === null) {
    return { beforeStat: null, existingBytes: null, existingMode: null };
  }
  if (
    beforeStat.kind !== "file" ||
    beforeStat.nlink !== 1 ||
    beforeStat.dev !== infoStat.dev ||
    beforeStat.size < 0n ||
    beforeStat.size > BigInt(SKILL_EXCLUDE_MAX_BYTES)
  ) {
    throw new StageFailure({ stage: "exclude-file" });
  }
  using scope = new DisposableStack();
  const fd = holdDescriptor(native, native.openFile(infoFd, "exclude"), scope);
  const openedStat = native.stat(fd);
  if (!sameStat(beforeStat, openedStat)) {
    throw new StageFailure({ stage: "exclude-file" });
  }
  const size = Number(openedStat.size);
  const buffer = Buffer.allocUnsafe(size + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const read = native.read(fd, buffer.subarray(offset));
    if (read === 0) break;
    offset += read;
  }
  if (
    offset !== size ||
    !sameStat(openedStat, native.stat(fd)) ||
    !sameStat(openedStat, native.statAt(infoFd, "exclude"))
  ) {
    throw new StageFailure({ stage: "exclude-file" });
  }
  return {
    beforeStat: openedStat,
    existingBytes: buffer.subarray(0, size),
    existingMode: openedStat.mode & 0o777,
  };
}

type UnderLockResult =
  | {
      readonly status: "ok";
      readonly changed: boolean;
      readonly blockPresent: boolean;
      readonly blockDigest: string | null;
      readonly managedLeaves: ReadonlyArray<string>;
    }
  | { readonly status: "busy" }
  | {
      readonly status: "unavailable";
      readonly changed: boolean;
      readonly stage: GitSkillExcludeUnavailableStage;
    };

function applyUnderLock(params: {
  readonly load: typeof openSkillTreeNative;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly target: OwnedGitTarget;
  readonly environmentId: EnvironmentId;
  readonly rules: SkillExcludeRules;
  readonly path: Path.Path;
  readonly beforeRename: (context: { readonly tempName: string }) => void;
}): UnderLockResult {
  let stage: GitSkillExcludeUnavailableStage = "platform";
  let changed = false;
  try {
    using scope = new DisposableStack();
    const { native } = scope.use(params.load(params.platform, params.architecture));

    stage = "proof";
    const held = holdProofDirectories(native, params.target, params.path, scope);

    stage = "info-dir";
    const { infoFd, infoStat } = openOrCreateInfoDir(
      native,
      held.commonDirFd,
      held.commonStat,
      scope,
    );

    stage = "lock";
    try {
      native.flock(infoFd, "exclusive-nonblocking");
    } catch (error) {
      if (isSkillTreeNativeError(error) && error.reason === "busy") {
        return { status: "busy" };
      }
      throw new StageFailure({ stage: "lock" });
    }
    scope.defer(() => {
      try {
        native.flock(infoFd, "unlock");
      } catch {
        // Closing infoFd releases the kernel advisory lock.
      }
    });

    stage = "info-dir";
    if (!recheckProofAndInfo(native, params.target, held, infoStat)) {
      throw new StageFailure({ stage: "info-dir" });
    }

    stage = "leftover";
    cleanupLeftovers(native, infoFd, infoStat);

    stage = "exclude-file";
    const { beforeStat, existingBytes, existingMode } = readExcludeFile(native, infoFd, infoStat);

    stage = "parse";
    const plan = planSkillExcludeEdit({
      existing: existingBytes,
      environmentId: params.environmentId,
      rules: params.rules,
    });
    if (!plan.ok) {
      throw new StageFailure({ stage: "parse" });
    }
    if (!plan.changed || plan.nextBytes === null) {
      return {
        status: "ok",
        changed: false,
        blockPresent: plan.blockPresent,
        blockDigest: plan.blockDigest,
        managedLeaves: plan.managedLeaves,
      };
    }

    stage = "write";
    const tempName = `${SKILL_EXCLUDE_TEMP_PREFIX}${NodeCrypto.randomBytes(16).toString("hex")}`;
    let tempStat: SkillTreeStat;
    {
      using tempScope = new DisposableStack();
      const createMode = existingMode !== null ? 0o600 : 0o666;
      const tempFd = holdDescriptor(native, native.create(infoFd, tempName, createMode), tempScope);
      const initialTempStat = native.stat(tempFd);
      if (
        initialTempStat.kind !== "file" ||
        initialTempStat.nlink !== 1 ||
        initialTempStat.dev !== infoStat.dev
      ) {
        throw new StageFailure({ stage: "write" });
      }
      const nextBytes = Buffer.from(
        plan.nextBytes.buffer,
        plan.nextBytes.byteOffset,
        plan.nextBytes.byteLength,
      );
      for (let offset = 0; offset < nextBytes.byteLength;) {
        const written = native.write(tempFd, nextBytes.subarray(offset));
        if (written === 0) throw new SkillTreeNativeError({ call: "write", reason: "io" });
        offset += written;
      }
      if (existingMode !== null) {
        native.chmod(tempFd, existingMode);
      }
      native.sync(tempFd);
      tempStat = native.stat(tempFd);
      if (
        !sameIdentity(tempStat, initialTempStat) ||
        tempStat.kind !== "file" ||
        tempStat.nlink !== 1 ||
        tempStat.size !== BigInt(nextBytes.byteLength)
      ) {
        throw new StageFailure({ stage: "write" });
      }
    }

    params.beforeRename({ tempName });

    const preRenameOk =
      recheckProofAndInfo(native, params.target, held, infoStat) &&
      (beforeStat === null
        ? native.statAt(infoFd, "exclude") === null
        : sameStat(beforeStat, native.statAt(infoFd, "exclude"))) &&
      sameStat(tempStat, native.statAt(infoFd, tempName));
    if (!preRenameOk) {
      throw new StageFailure({ stage: "write" });
    }

    native.rename(infoFd, tempName, infoFd, "exclude", "plain");
    changed = true;
    native.sync(infoFd);

    return {
      status: "ok",
      changed: true,
      blockPresent: plan.blockPresent,
      blockDigest: plan.blockDigest,
      managedLeaves: plan.managedLeaves,
    };
  } catch (caught) {
    const error = caught instanceof SuppressedError ? (caught.error as unknown) : caught;
    if (isStageFailure(error)) {
      return {
        status: "unavailable",
        changed: (error.changed ?? false) || changed,
        stage: error.stage,
      };
    }
    return { status: "unavailable", changed, stage };
  }
}

function verifyMetadataSnapshot(params: {
  readonly load: typeof openSkillTreeNative;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly target: OwnedGitTarget;
  readonly path: Path.Path;
  readonly allowMissingInfo: boolean;
}): "ok" | "platform" | "proof" | "info-dir" | "exclude-file" {
  let stage: "platform" | "proof" | "info-dir" | "exclude-file" = "platform";
  try {
    using scope = new DisposableStack();
    const { native } = scope.use(params.load(params.platform, params.architecture));

    stage = "proof";
    const held = holdProofDirectories(native, params.target, params.path, scope);
    const indexStat = native.statAt(held.gitDirFd, "index");
    if (
      indexStat !== null &&
      (indexStat.kind !== "file" || indexStat.nlink !== 1 || indexStat.dev !== held.gitDirStat.dev)
    ) {
      return "proof";
    }

    stage = "info-dir";
    const namedInfo = native.statAt(held.commonDirFd, "info");
    if (namedInfo === null) {
      return params.allowMissingInfo ? "ok" : "info-dir";
    }
    const infoFd = holdDescriptor(native, native.openDirectory(held.commonDirFd, "info"), scope);
    const infoStat = native.stat(infoFd);
    if (
      infoStat.kind !== "directory" ||
      infoStat.dev !== held.commonStat.dev ||
      !sameIdentity(infoStat, namedInfo)
    ) {
      return "info-dir";
    }

    stage = "exclude-file";
    const excludeStat = native.statAt(infoFd, "exclude");
    if (excludeStat !== null) {
      if (
        excludeStat.kind !== "file" ||
        excludeStat.nlink !== 1 ||
        excludeStat.dev !== infoStat.dev ||
        excludeStat.size < 0n ||
        excludeStat.size > BigInt(SKILL_EXCLUDE_MAX_BYTES)
      ) {
        return "exclude-file";
      }
    }
    return "ok";
  } catch (caught) {
    const error = caught instanceof SuppressedError ? (caught.error as unknown) : caught;
    if (isStageFailure(error)) {
      if (
        error.stage === "platform" ||
        error.stage === "proof" ||
        error.stage === "info-dir" ||
        error.stage === "exclude-file"
      ) {
        return error.stage;
      }
      return "proof";
    }
    return stage;
  }
}

function hasNegatedAncestor(
  relativePath: string,
  byPath: ReadonlyMap<string, SkillGitIgnoreMatch>,
): boolean {
  const segments = relativePath.split("/");
  let prefix = "";
  for (let i = 0; i < segments.length - 1; i += 1) {
    prefix = prefix === "" ? segments[i]! : `${prefix}/${segments[i]!}`;
    const ancestor = byPath.get(prefix);
    if (ancestor !== undefined && ancestor.source !== "" && ancestor.pattern.startsWith("!")) {
      return true;
    }
  }
  return false;
}

function classifyIgnoreMatches(params: {
  readonly checkPaths: ReadonlyArray<string>;
  readonly matches: ReadonlyArray<SkillGitIgnoreMatch>;
  readonly blockPresent: boolean;
  readonly managedLeaves: ReadonlySet<string>;
}):
  | { readonly status: "effective" }
  | {
      readonly status: "ineffective";
      readonly name: string;
      readonly obstruction: GitSkillExcludeObstruction;
    }
  | { readonly status: "unavailable" } {
  const byPath = new Map<string, SkillGitIgnoreMatch>();
  for (const match of params.matches) {
    byPath.set(match.path, match);
  }
  for (const targetPath of params.checkPaths) {
    const match = byPath.get(targetPath);
    if (match === undefined) return { status: "unavailable" };
    if (match.source !== "" && match.pattern.startsWith("!")) {
      return { status: "ineffective", name: targetPath, obstruction: "negated" };
    }
    if (match.source === "") {
      const negated =
        hasNegatedAncestor(targetPath, byPath) ||
        (params.blockPresent && isCoveredBySkillExcludeRules(targetPath, params.managedLeaves));
      return {
        status: "ineffective",
        name: targetPath,
        obstruction: negated ? "negated" : "not-ignored",
      };
    }
    if (isReservedDirectorySlotPath(targetPath)) {
      const childPath = `${targetPath}/SKILL.md`;
      const childMatch = byPath.get(childPath);
      if (childMatch === undefined) return { status: "unavailable" };
      if (childMatch.source === "" || childMatch.pattern.startsWith("!")) {
        const negated =
          childMatch.pattern.startsWith("!") ||
          hasNegatedAncestor(childPath, byPath) ||
          (params.blockPresent && isCoveredBySkillExcludeRules(childPath, params.managedLeaves));
        return {
          status: "ineffective",
          name: targetPath,
          obstruction: negated ? "negated" : "not-ignored",
        };
      }
    }
  }
  return { status: "effective" };
}

function uniqueStrings(items: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const path = yield* Path.Path;
  const checkIgnore = yield* makeCheckSkillGitIgnore;
  const listTrackedPaths = yield* makeListSkillGitTrackedPaths;

  const verifyWithGit = Effect.fn("GitSkillExcludes.verifyWithGit")(function* (params: {
    readonly load: typeof openSkillTreeNative;
    readonly target: OwnedGitTarget;
    readonly checkReservedGlobs: boolean;
    readonly blockPresent: boolean;
    readonly managedLeaves: ReadonlyArray<string>;
    readonly verifyPaths: ReadonlyArray<string>;
    readonly allowMissingInfo: boolean;
  }): Effect.fn.Return<
    | { readonly status: "effective" }
    | {
        readonly status: "ineffective";
        readonly name: string;
        readonly obstruction: GitSkillExcludeObstruction;
      }
    | { readonly status: "unavailable" }
  > {
    const gitLocation: SkillGitLocation = {
      repoRoot: params.target.boundary.path,
      gitDir: params.target.git.gitDir.path,
      commonDir: params.target.git.commonDir.path,
    };
    const leafPaths = params.managedLeaves.map((leaf) => `${SKILL_NEUTRAL_ROOT}/${leaf}`);
    const checkPaths = uniqueStrings([...params.verifyPaths, ...leafPaths]);
    const globs = params.checkReservedGlobs ? SKILL_RESERVED_INDEX_GLOBS : [];
    const literals = uniqueStrings([...leafPaths, ...params.verifyPaths]);

    const trackedResult = yield* Effect.result(listTrackedPaths(gitLocation, { globs, literals }));
    if (trackedResult._tag === "Failure") {
      return { status: "unavailable" };
    }
    if (trackedResult.success.length > 0) {
      const postTracked = verifyMetadataSnapshot({
        load: params.load,
        platform,
        architecture,
        target: params.target,
        path,
        allowMissingInfo: params.allowMissingInfo,
      });
      if (postTracked !== "ok") return { status: "unavailable" };
      return {
        status: "ineffective",
        name: trackedResult.success[0]!,
        obstruction: "tracked",
      };
    }

    let ignoreOutcome:
      | { readonly status: "effective" }
      | {
          readonly status: "ineffective";
          readonly name: string;
          readonly obstruction: GitSkillExcludeObstruction;
        }
      | { readonly status: "unavailable" } = { status: "effective" };

    if (checkPaths.length > 0) {
      const expanded = expandCheckIgnorePaths(checkPaths);
      const ignoreResult = yield* Effect.result(checkIgnore(gitLocation, expanded));
      if (ignoreResult._tag === "Failure") {
        return { status: "unavailable" };
      }
      ignoreOutcome = classifyIgnoreMatches({
        checkPaths,
        matches: ignoreResult.success,
        blockPresent: params.blockPresent,
        managedLeaves: new Set(params.managedLeaves),
      });
    }

    const postSnapshot = verifyMetadataSnapshot({
      load: params.load,
      platform,
      architecture,
      target: params.target,
      path,
      allowMissingInfo: params.allowMissingInfo,
    });
    if (postSnapshot !== "ok") {
      return { status: "unavailable" };
    }
    return ignoreOutcome;
  });

  const sync: GitSkillExcludes["Service"]["sync"] = Effect.fn("GitSkillExcludes.sync")(
    function* (input) {
      if (input.target.git.kind === "none") {
        return { status: "no-git-directory", reason: input.target.git.reason };
      }
      if (!isValidExcludeEnvironmentId(input.environmentId)) {
        return yield* new GitSkillExcludeInvalidRuleError({ field: "environment-id" });
      }
      for (const leaf of input.rules.managedLinkLeaves) {
        if (!isValidManagedLinkLeaf(leaf)) {
          return yield* new GitSkillExcludeInvalidRuleError({ field: "managed-leaf" });
        }
      }
      for (const verifyPath of input.verifyPaths) {
        if (!isValidExcludeVerifyPath(verifyPath)) {
          return yield* new GitSkillExcludeInvalidRuleError({ field: "verify-path" });
        }
      }

      const load = yield* LoadSkillTreeNative;
      const beforeRename = yield* BeforeGitExcludeRename;
      const ownedTarget: OwnedGitTarget = {
        boundary: input.target.boundary,
        git: input.target.git,
      };

      const written = applyUnderLock({
        load,
        platform,
        architecture,
        target: ownedTarget,
        environmentId: input.environmentId,
        rules: input.rules,
        path,
        beforeRename,
      });
      if (written.status !== "ok") {
        return written;
      }

      const verified = yield* verifyWithGit({
        load,
        target: ownedTarget,
        checkReservedGlobs: written.blockPresent,
        blockPresent: written.blockPresent,
        managedLeaves: written.managedLeaves,
        verifyPaths: input.verifyPaths,
        allowMissingInfo: false,
      });
      if (verified.status === "unavailable") {
        return { status: "unavailable", changed: written.changed, stage: "verify" };
      }
      if (verified.status === "ineffective") {
        return {
          status: "ineffective",
          changed: written.changed,
          blockPresent: written.blockPresent,
          blockDigest: written.blockDigest,
          name: verified.name,
          obstruction: verified.obstruction,
        };
      }
      return {
        status: "effective",
        changed: written.changed,
        blockPresent: written.blockPresent,
        blockDigest: written.blockDigest,
      };
    },
  );

  const verify: GitSkillExcludes["Service"]["verify"] = Effect.fn("GitSkillExcludes.verify")(
    function* (input) {
      if (input.target.git.kind === "none") {
        return { status: "no-git-directory", reason: input.target.git.reason };
      }
      const managedLeaves = input.managedLinkLeaves ?? [];
      for (const leaf of managedLeaves) {
        if (!isValidManagedLinkLeaf(leaf)) {
          return yield* new GitSkillExcludeInvalidRuleError({ field: "managed-leaf" });
        }
      }
      for (const verifyPath of input.verifyPaths) {
        if (!isValidExcludeVerifyPath(verifyPath)) {
          return yield* new GitSkillExcludeInvalidRuleError({ field: "verify-path" });
        }
      }

      const load = yield* LoadSkillTreeNative;
      const ownedTarget: OwnedGitTarget = {
        boundary: input.target.boundary,
        git: input.target.git,
      };
      const preCheck = verifyMetadataSnapshot({
        load,
        platform,
        architecture,
        target: ownedTarget,
        path,
        allowMissingInfo: true,
      });
      if (preCheck !== "ok") {
        return { status: "unavailable", stage: preCheck };
      }

      const verified = yield* verifyWithGit({
        load,
        target: ownedTarget,
        checkReservedGlobs: true,
        blockPresent: false,
        managedLeaves,
        verifyPaths: input.verifyPaths,
        allowMissingInfo: true,
      });
      if (verified.status === "unavailable") {
        return { status: "unavailable", stage: "verify" };
      }
      return verified;
    },
  );

  return GitSkillExcludes.of({ sync, verify });
});

/** @public Consumed by S2-C when the operation handlers land. */
export const layer = Layer.effect(GitSkillExcludes, make);
