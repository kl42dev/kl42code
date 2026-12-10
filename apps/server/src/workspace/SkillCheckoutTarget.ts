// @effect-diagnostics-next-line nodeBuiltinImport:off -- Snapshot ancestry digests are computed during the existing walk.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bounded streaming directory reads for Git worktree registrations.
import * as NodeFSP from "node:fs/promises";

import { type ProjectId, type TaskFolder } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { parseGitFile } from "../vcs/mainCheckout.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import { isWithinExactRoot, nativeRealPath } from "./resolvedPaths.ts";
import { TaskFolderStore } from "./TaskFolderStore.ts";

export const SKILL_CHECKOUT_MAX_PARENT_STEPS = 32;
export const SKILL_CHECKOUT_MAX_SYMLINK_STEPS = 32;
export const SKILL_CHECKOUT_MAX_PATH_SEGMENTS = 64;
export const SKILL_CHECKOUT_MAX_WORKTREE_REGISTRATIONS = 256;
export const SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES = 8 * 1024;
export const SKILL_TRACKED_FOLDERS_MAX = 64;
const MAX_PATH_WALK_STEPS = 128;

export class SkillCheckoutTargetError extends Schema.TaggedError<SkillCheckoutTargetError>()(
  "SkillCheckoutTargetError",
  {
    reason: Schema.Literals(["wrong-project", "wrong-type", "unreadable", "unverified"]),
    structuralReason: Schema.optionalKey(
      Schema.Literals(["registered-git-file", "subdirectory-worktree"]),
    ),
  },
) {
  override get message(): string {
    return "The requested checkout target could not be verified.";
  }
}

export interface ResolveSkillCheckoutInput {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
}

export type ResolvedSkillCheckout =
  | { readonly kind: "registered" | "worktree"; readonly cwd: string }
  | { readonly kind: "worktree-missing"; readonly registeredCwd: string };

export type BoundedPathResolution =
  | {
      readonly status: "found";
      readonly canonicalPath: string;
      readonly info: FileSystem.File.Info;
      readonly traversedLeafSymlink: boolean;
    }
  | {
      readonly status: "not-found";
      readonly canonicalLocation: string;
      readonly traversedLeafSymlink: boolean;
    }
  | { readonly status: "wrong-type" | "unreadable" | "exhausted" };

type ProofFailure = "exhausted" | "unreadable" | "wrong-project";
interface GitRepoInfo {
  readonly kind: "directory" | "gitfile" | "bare";
  readonly repoRoot: string;
  readonly gitDir: string;
  readonly commonDir: string;
}

class OpendirError extends Schema.TaggedError<OpendirError>()("OpendirError", {
  code: Schema.UndefinedOr(Schema.String),
}) {}

const failTarget = (reason: SkillCheckoutTargetError["reason"]) =>
  Effect.fail(new SkillCheckoutTargetError({ reason }));
const failStructural = (
  reason: SkillCheckoutTargetError["reason"],
  structuralReason: NonNullable<SkillCheckoutTargetError["structuralReason"]>,
) => Effect.fail(new SkillCheckoutTargetError({ reason, structuralReason }));
const mapProofError = (reason: ProofFailure) =>
  new SkillCheckoutTargetError({ reason: reason === "exhausted" ? "unverified" : reason });
const ignoreUnreadable = <A>(ef: Effect.Effect<A, "exhausted" | "unreadable">) =>
  ef.pipe(
    Effect.catchIf(
      (err) => err === "unreadable",
      () => Effect.succeed(null),
    ),
  );

function errnoCode(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  if ("code" in cause && typeof cause.code === "string") return cause.code;
  return PlatformError.isPlatformError(cause) ? errnoCode(cause.reason.cause) : undefined;
}

function splitSegments(value: string, path: Path.Path): Array<string> {
  return value.split(path.sep === "\\" ? /[\\/]+/u : /\/+/u).filter(Boolean);
}

const isContainedRelativePath = (path: Path.Path, relative: string) =>
  relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);

function persistedRelativeWithin(path: Path.Path, root: string, child: string): string | null {
  if (!path.isAbsolute(root) || !path.isAbsolute(child)) return null;
  const rel = path.relative(path.resolve(root), path.resolve(child));
  return isContainedRelativePath(path, rel) ? rel : null;
}

type WalkObservation = {
  readonly observe?: (info: FileSystem.File.Info) => void;
  readonly allowLink?: (link: string, leaf: boolean) => boolean;
};

// Covered by resolvePathBounded and the enclosing SkillCheckoutTarget spans.
const resolvePathWith = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  targetPath: string,
  observation?: WalkObservation,
): Effect.fn.Return<BoundedPathResolution> {
  if (!path.isAbsolute(targetPath)) return { status: "unreadable" };
  const normalized = path.resolve(targetPath);
  const parsedRoot = path.parse(normalized).root;
  const remaining = splitSegments(normalized.slice(parsedRoot.length), path);
  if (remaining.length > SKILL_CHECKOUT_MAX_PATH_SEGMENTS) return { status: "exhausted" };

  let current = parsedRoot;
  let symlinksFollowed = 0;
  let totalSteps = 0;
  let traversedLeafSymlink = false;
  let leafInfo: FileSystem.File.Info | undefined;

  while (remaining.length > 0) {
    if ((totalSteps += 1) > MAX_PATH_WALK_STEPS) return { status: "exhausted" };
    const segment = remaining.shift()!;
    if (segment === ".") continue;
    if (segment === "..") {
      current = path.dirname(current);
      leafInfo = undefined;
      continue;
    }

    const next = path.join(current, segment);
    const statResult = yield* fileSystem.lstat(next).pipe(Effect.result);
    if (statResult._tag === "Failure") {
      const code = errnoCode(statResult.failure);
      if (code === "ELOOP") return { status: "exhausted" };
      if (code === "ENOTDIR") return { status: "wrong-type" };
      if (statResult.failure.reason._tag !== "NotFound" && code !== "ENOENT") {
        return { status: "unreadable" };
      }
      const missing = [segment, ...remaining];
      if (missing.length > SKILL_CHECKOUT_MAX_PARENT_STEPS || missing.includes("..")) {
        return { status: "exhausted" };
      }
      const realAncestor = yield* nativeRealPath(current).pipe(Effect.orElseSucceed(() => current));
      return {
        status: "not-found",
        canonicalLocation: path.join(realAncestor, ...missing),
        traversedLeafSymlink,
      };
    }

    const info = statResult.success;
    observation?.observe?.(info);
    if (info.type === "SymbolicLink") {
      if (observation?.allowLink?.(next, remaining.length === 0) === false)
        return { status: "wrong-type" };
      if ((symlinksFollowed += 1) > SKILL_CHECKOUT_MAX_SYMLINK_STEPS) {
        return { status: "exhausted" };
      }
      if (remaining.length === 0) traversedLeafSymlink = true;
      const link = yield* fileSystem.readLink(next).pipe(Effect.result);
      if (link._tag === "Failure") return { status: "unreadable" };
      if (path.isAbsolute(link.success)) {
        const linkRoot = path.parse(link.success).root;
        const targetParts = splitSegments(link.success.slice(linkRoot.length), path);
        const curParts =
          linkRoot === parsedRoot ? splitSegments(current.slice(parsedRoot.length), path) : [];
        let shared = 0;
        while (shared < curParts.length && curParts[shared] === targetParts[shared]) shared += 1;
        current = shared === 0 ? linkRoot : path.join(linkRoot, ...curParts.slice(0, shared));
        remaining.unshift(...targetParts.slice(shared));
      } else {
        remaining.unshift(...splitSegments(link.success, path));
      }
      if (remaining.length > SKILL_CHECKOUT_MAX_PATH_SEGMENTS) return { status: "exhausted" };
      leafInfo = undefined;
      continue;
    }

    if (remaining.length > 0 && info.type !== "Directory") return { status: "wrong-type" };
    current = next;
    leafInfo = info;
  }

  if (leafInfo === undefined) {
    const rootStat = yield* fileSystem.lstat(current).pipe(Effect.result);
    if (rootStat._tag === "Failure") {
      return rootStat.failure.reason._tag === "NotFound"
        ? { status: "not-found", canonicalLocation: current, traversedLeafSymlink: false }
        : { status: "unreadable" };
    }
    leafInfo = rootStat.success;
  }
  const real = yield* nativeRealPath(current).pipe(Effect.result);
  if (real._tag === "Failure") {
    return errnoCode(real.failure) === "ELOOP" ? { status: "exhausted" } : { status: "unreadable" };
  }
  return { status: "found", canonicalPath: real.success, info: leafInfo, traversedLeafSymlink };
});

/**
 * Resolves an absolute path component-by-component with explicit caps on total path segments,
 * symlink hops, walk steps, and missing ancestor depth so pathological paths fail as `exhausted`.
 */
export const resolvePathBounded = Effect.fn("SkillCheckoutTarget.resolvePathBounded")(function* (
  targetPath: string,
  observation?: WalkObservation,
): Effect.fn.Return<BoundedPathResolution, never, FileSystem.FileSystem | Path.Path> {
  return yield* resolvePathWith(
    yield* FileSystem.FileSystem,
    yield* Path.Path,
    targetPath,
    observation,
  );
});

// The bounded walk already supplies the span.
export const resolveSkillPathAncestry = Effect.fnUntraced(function* (
  targetPath: string,
  guard?: { readonly dev: bigint; readonly ino: bigint; readonly discoveryAlias: string | null },
) {
  const hash = NodeCrypto.createHash("sha256");
  let complete = true;
  let belowBoundary = false;
  const resolved = yield* resolvePathBounded(targetPath, {
    allowLink: (link) => !belowBoundary || link === guard?.discoveryAlias,
    observe: (info) => {
      if (Option.isNone(info.ino)) complete = false;
      else {
        // The definition file has its own identity in the binding.
        if (info.type !== "File") hash.update(`${info.type}:${info.dev}:${info.ino.value}\0`);
        belowBoundary ||=
          guard !== undefined && info.dev === guard.dev && info.ino.value === guard.ino;
      }
    },
  });
  return {
    resolved,
    ancestry:
      resolved.status === "found" && complete && (guard === undefined || belowBoundary)
        ? hash.digest("hex")
        : null,
  };
});

const withOpenedDir = <A>(
  dirPath: string,
  use: (dir: Awaited<ReturnType<typeof NodeFSP.opendir>>) => Effect.Effect<A, OpendirError>,
) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => NodeFSP.opendir(dirPath),
      catch: (cause) => new OpendirError({ code: errnoCode(cause) }),
    }),
    use,
    (dir) => Effect.promise(() => dir.close()).pipe(Effect.ignore),
  );

// All internal proof helpers run inside SkillCheckoutTarget.resolve / resolveTrackedFolders spans.
function makeCheckoutProofs(fileSystem: FileSystem.FileSystem, path: Path.Path, strict = false) {
  const resolveBounded = (targetPath: string, observation?: WalkObservation) =>
    resolvePathWith(fileSystem, path, targetPath, observation);
  const resolveGitPath = (targetPath: string) =>
    strict
      ? resolvePathWith(fileSystem, path, targetPath, { allowLink: () => false })
      : resolveBounded(targetPath);
  const checkoutRootOfCommon = (common: string) =>
    path.basename(common).toLowerCase() === ".git" ? path.dirname(common) : common;
  const resolveGitPointer = Effect.fnUntraced(function* (target: string, root: string) {
    if (!strict) return yield* resolveBounded(target);
    const above = path.dirname(root);
    const prefix = yield* resolveBounded(above, {
      allowLink: (link) => !splitSegments(link, path).some((part) => part.toLowerCase() === ".git"),
    });
    if (prefix.status !== "found") return prefix;
    return yield* resolveGitPath(path.join(prefix.canonicalPath, path.relative(above, target)));
  });
  const failReason = <const R extends "exhausted" | "unreadable" | "wrong-project">(reason: R) =>
    Effect.fail(reason);
  const lstatExists = (target: string) =>
    fileSystem.lstat(target).pipe(
      Effect.as(true),
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.succeed(false),
      ),
      Effect.orElseSucceed(() => true),
    );
  const lstatDirectDir = (target: string) =>
    fileSystem.lstat(target).pipe(
      Effect.map((i) => i.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );
  const verifyReadableDir = (dirPath: string) =>
    withOpenedDir(dirPath, () => Effect.void).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const readGitMetadata = Effect.fnUntraced(function* (
    filePath: string,
  ): Effect.fn.Return<string | null, "exhausted" | "unreadable"> {
    const resolved = yield* resolveGitPath(filePath);
    if (resolved.status === "not-found") return null;
    if (resolved.status === "exhausted") return yield* failReason("exhausted");
    if (resolved.status !== "found" || resolved.info.type !== "File") {
      return yield* failReason("unreadable");
    }
    if (resolved.info.size > BigInt(SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES)) {
      return yield* failReason("exhausted");
    }
    return yield* Effect.gen(function* () {
      const handle = yield* fileSystem.open(resolved.canonicalPath, { flag: "r" });
      const stat = yield* handle.stat;
      if (
        stat.type !== "File" ||
        stat.dev !== resolved.info.dev ||
        Option.getOrUndefined(stat.ino) !== Option.getOrUndefined(resolved.info.ino)
      ) {
        return yield* failReason("unreadable");
      }
      if (stat.size > BigInt(SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES)) {
        return yield* failReason("exhausted");
      }
      const buffer = new Uint8Array(SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES);
      let offset = 0;
      while (offset < buffer.length) {
        const n = yield* handle.read(buffer.subarray(offset));
        if (n === 0) break;
        offset += n;
      }
      if (offset === buffer.length && (yield* handle.stat).size > BigInt(buffer.length)) {
        return yield* failReason("exhausted");
      }
      return new TextDecoder("utf-8", { ignoreBOM: true }).decode(buffer.subarray(0, offset));
    }).pipe(
      Effect.scoped,
      Effect.catch((err): Effect.Effect<string | null, "exhausted" | "unreadable"> =>
        err === "exhausted" || err === "unreadable"
          ? Effect.fail(err)
          : PlatformError.isPlatformError(err) && err.reason._tag === "NotFound"
            ? Effect.succeed(null)
            : failReason("unreadable"),
      ),
    );
  });

  const resolveCommonDir = Effect.fnUntraced(function* (
    gitDir: string,
  ): Effect.fn.Return<string, "exhausted" | "unreadable"> {
    const meta = yield* readGitMetadata(path.join(gitDir, "commondir"));
    if (meta === null) return gitDir;
    const trimmed = meta.trim();
    if (trimmed.length === 0) return yield* failReason("unreadable");
    const common = path.resolve(gitDir, trimmed);
    const resolved = yield* resolveGitPointer(common, checkoutRootOfCommon(common));
    if (resolved.status === "exhausted") return yield* failReason("exhausted");
    if (resolved.status !== "found" || resolved.info.type !== "Directory") {
      return yield* failReason("unreadable");
    }
    return resolved.canonicalPath;
  });

  const findNearestGitRepo = Effect.fnUntraced(function* (
    canonicalDir: string,
    exact = false,
  ): Effect.fn.Return<GitRepoInfo | null, "exhausted" | "unreadable"> {
    let current = canonicalDir;
    for (let step = 0; step <= SKILL_CHECKOUT_MAX_PARENT_STEPS; step += 1) {
      const entry = yield* resolveGitPath(path.join(current, ".git"));
      if (strict && entry.status === "wrong-type") return yield* failReason("unreadable");
      if (entry.status === "exhausted" || entry.status === "unreadable") {
        return yield* Effect.fail(entry.status);
      }
      if (entry.status === "found") {
        let kind: "directory" | "gitfile";
        let gitDir: string;
        if (entry.info.type === "Directory") {
          kind = "directory";
          gitDir = entry.canonicalPath;
        } else if (entry.info.type === "File") {
          const text = yield* readGitMetadata(entry.canonicalPath);
          if (text === null) return yield* failReason("unreadable");
          const parsed = parseGitFile(text, current, path);
          if (parsed === null) return strict ? yield* failReason("unreadable") : null;
          const parent = path.dirname(parsed);
          const resolvedGitDir = yield* path.basename(parent).toLowerCase() === "worktrees"
            ? resolveGitPointer(parsed, checkoutRootOfCommon(path.dirname(parent)))
            : resolveGitPath(parsed);
          if (resolvedGitDir.status === "exhausted") return yield* failReason("exhausted");
          if (resolvedGitDir.status !== "found" || resolvedGitDir.info.type !== "Directory")
            return strict ? yield* failReason("unreadable") : null;
          kind = "gitfile";
          gitDir = resolvedGitDir.canonicalPath;
        } else {
          return strict ? yield* failReason("unreadable") : null;
        }
        return { kind, repoRoot: current, gitDir, commonDir: yield* resolveCommonDir(gitDir) };
      }

      if (step === 0) {
        const readHead = readGitMetadata(path.join(current, "HEAD"));
        const head = strict ? null : yield* ignoreUnreadable(readHead);
        // A bare candidate has both entries; one stray `objects` or `refs` link is not a repository.
        const candidate =
          !strict ||
          ((yield* lstatExists(path.join(current, "objects"))) &&
            (yield* lstatExists(path.join(current, "refs"))));
        if (candidate && (strict || head?.trim())) {
          const objects = yield* resolveGitPath(path.join(current, "objects"));
          const refs =
            objects.status === "found" && objects.info.type === "Directory"
              ? yield* resolveGitPath(path.join(current, "refs"))
              : objects;
          if (refs.status === "exhausted") return yield* failReason("exhausted");
          if (strict && (refs.status === "wrong-type" || refs.status === "unreadable"))
            return yield* failReason("unreadable");
          if (
            refs.status === "found" &&
            refs.info.type === "Directory" &&
            (!strict || (yield* readHead)?.trim())
          ) {
            if (
              strict &&
              (!(yield* verifyReadableDir(path.join(current, "objects"))) ||
                !(yield* verifyReadableDir(refs.canonicalPath)))
            )
              return yield* failReason("unreadable");
            return {
              kind: "bare",
              repoRoot: current,
              gitDir: current,
              commonDir: yield* resolveCommonDir(current),
            };
          }
        }
      }
      const parent = path.dirname(current);
      if (exact || parent === current) return null;
      current = parent;
    }
    return yield* failReason("exhausted");
  });

  /** Shared Git worktree registration check for both existing and missing worktrees. */
  const readWorktreeRegistration = Effect.fnUntraced(function* (
    registrationDir: string,
    expectedCommonDir: string,
    allowMissingCheckout: boolean,
    requireT3Marker: boolean,
  ): Effect.fn.Return<string | null, "exhausted" | "unreadable"> {
    const worktreesDir = path.join(expectedCommonDir, "worktrees");
    if (
      path.dirname(registrationDir) !== worktreesDir ||
      !(yield* lstatDirectDir(worktreesDir)) ||
      !(yield* lstatDirectDir(registrationDir))
    ) {
      return null;
    }
    if (
      (!strict || allowMissingCheckout) &&
      (yield* ignoreUnreadable(resolveCommonDir(registrationDir))) !== expectedCommonDir
    ) {
      return null;
    }
    const readBacklink = readGitMetadata(path.join(registrationDir, "gitdir"));
    const backlink = yield* strict ? readBacklink : ignoreUnreadable(readBacklink);
    if (backlink === null || backlink.trim().length === 0) return null;

    const backlinkGitFile = path.resolve(registrationDir, backlink.trim());
    if (path.basename(backlinkGitFile) !== ".git") return null;
    const resolvedCheckout = yield* resolveBounded(
      path.dirname(backlinkGitFile),
      strict
        ? {
            allowLink: (link, leaf) =>
              !leaf && !splitSegments(link, path).some((part) => part.toLowerCase() === ".git"),
          }
        : undefined,
    );
    if (resolvedCheckout.status === "exhausted") return yield* failReason("exhausted");
    if (
      strict &&
      (resolvedCheckout.status === "wrong-type" || resolvedCheckout.status === "unreadable")
    )
      return yield* failReason("unreadable");
    const checkoutLoc =
      resolvedCheckout.status === "found"
        ? resolvedCheckout.canonicalPath
        : allowMissingCheckout &&
            resolvedCheckout.status === "not-found" &&
            !resolvedCheckout.traversedLeafSymlink
          ? resolvedCheckout.canonicalLocation
          : null;
    if (checkoutLoc === null) return null;

    if (requireT3Marker) {
      const marker = yield* resolveBounded(path.join(registrationDir, T3_WORKTREE_MARKER));
      if (marker.status === "exhausted") return yield* failReason("exhausted");
      if (marker.status !== "found" || marker.info.type !== "File" || marker.traversedLeafSymlink) {
        return null;
      }
    }
    return checkoutLoc;
  });

  const verifyExistingGitWorktree = Effect.fnUntraced(function* (
    canonicalWorktree: string,
    canonicalWorkspaceRoot: string,
    projectGit: GitRepoInfo | null,
  ): Effect.fn.Return<GitRepoInfo | null, ProofFailure> {
    const lookup = findNearestGitRepo(canonicalWorktree);
    const wtGit = yield* strict ? lookup : ignoreUnreadable(lookup);
    if (wtGit === null) return null;
    if (projectGit === null || wtGit.commonDir !== projectGit.commonDir) {
      return yield* failReason("wrong-project");
    }
    if (wtGit.kind !== "gitfile") return null;
    const projectSubdir = path.relative(projectGit.repoRoot, canonicalWorkspaceRoot);
    const wtSubdir = path.relative(wtGit.repoRoot, canonicalWorktree);
    if (wtSubdir.length > 0 && wtSubdir !== projectSubdir) return null;
    if (strict && (wtSubdir !== "" || projectSubdir !== "")) return null;
    return (yield* readWorktreeRegistration(wtGit.gitDir, projectGit.commonDir, false, false)) ===
      wtGit.repoRoot
      ? wtGit
      : null;
  });

  const listWorktreeRegistrations = Effect.fnUntraced(function* (worktreesDir: string) {
    const stat = yield* fileSystem.lstat(worktreesDir).pipe(Effect.result);
    if (stat._tag === "Failure") {
      return stat.failure.reason._tag === "NotFound" ? [] : yield* failReason("unreadable");
    }
    if (stat.success.type !== "Directory") return [];

    const listed = yield* withOpenedDir(worktreesDir, (dir) =>
      Effect.tryPromise({
        try: async () => {
          const names: Array<string> = [];
          for (let entry = await dir.read(); entry !== null; entry = await dir.read()) {
            if (names.length >= SKILL_CHECKOUT_MAX_WORKTREE_REGISTRATIONS) return null;
            names.push(entry.name);
          }
          return names;
        },
        catch: (cause) => new OpendirError({ code: errnoCode(cause) }),
      }),
    ).pipe(
      Effect.catch((err): Effect.Effect<ReadonlyArray<string> | null, "unreadable"> =>
        err.code === "ENOENT" ? Effect.succeed([]) : failReason("unreadable"),
      ),
    );
    if (listed === null) return yield* failReason("exhausted");
    return listed;
  });

  // The enumeration span is opened by makeListT3WorktreeCheckouts.
  const listT3WorktreeCheckouts = Effect.fnUntraced(function* (commonDir: string) {
    const worktreesDir = path.join(commonDir, "worktrees");
    const checkouts: string[] = [];
    for (const name of yield* listWorktreeRegistrations(worktreesDir)) {
      const registration = path.join(worktreesDir, name);
      const checkout = yield* ignoreUnreadable(
        readWorktreeRegistration(registration, commonDir, false, true),
      );
      if (checkout === null) continue;
      const git = yield* ignoreUnreadable(findNearestGitRepo(checkout, true));
      if (git?.kind === "gitfile" && git.gitDir === registration && git.commonDir === commonDir)
        checkouts.push(checkout);
    }
    return checkouts;
  });

  const verifyMissingGitWorktreeRegistration = Effect.fnUntraced(function* (
    canonicalMissingTarget: string,
    canonicalWorkspaceRoot: string,
    projectGit: GitRepoInfo | null,
  ): Effect.fn.Return<boolean, "exhausted" | "unreadable"> {
    if (projectGit === null) return false;
    const projectSubdir = path.relative(projectGit.repoRoot, canonicalWorkspaceRoot);
    const hasSubdir = projectSubdir.length > 0 && isContainedRelativePath(path, projectSubdir);
    const worktreesDir = path.join(projectGit.commonDir, "worktrees");
    const listed = yield* listWorktreeRegistrations(worktreesDir);
    for (const name of listed) {
      const reg = yield* readWorktreeRegistration(
        path.join(worktreesDir, name),
        projectGit.commonDir,
        true,
        true,
      );
      if (
        reg !== null &&
        (reg === canonicalMissingTarget ||
          (hasSubdir && path.join(reg, projectSubdir) === canonicalMissingTarget))
      ) {
        return true;
      }
    }
    return false;
  });

  const resolvePlacementDir = Effect.fnUntraced(function* (
    target: string,
    allowMissing: boolean,
  ): Effect.fn.Return<string | null, "exhausted"> {
    const resolved = yield* resolveBounded(target);
    if (resolved.status === "exhausted") return yield* Effect.fail("exhausted" as const);
    if (resolved.status === "found") {
      return !resolved.traversedLeafSymlink && (allowMissing || resolved.info.type === "Directory")
        ? resolved.canonicalPath
        : null;
    }
    return allowMissing && resolved.status === "not-found" && !resolved.traversedLeafSymlink
      ? resolved.canonicalLocation
      : null;
  });

  const verifyContainedPlacement = Effect.fnUntraced(function* (
    taskRoot: string,
    canonicalTaskRoot: string,
    childPath: string,
    allowMissing: boolean,
  ): Effect.fn.Return<string | null, "exhausted"> {
    const rel = persistedRelativeWithin(path, taskRoot, childPath);
    if (rel === null) return null;
    const loc = yield* resolvePlacementDir(childPath, allowMissing);
    const expected = rel.length === 0 ? canonicalTaskRoot : path.join(canonicalTaskRoot, rel);
    return loc !== null && loc === expected && isWithinExactRoot(path, loc, canonicalTaskRoot)
      ? loc
      : null;
  });

  const verifyTaskFolderRepoPlacement = Effect.fnUntraced(function* (
    taskRoot: string,
    canonicalTaskRoot: string,
    repositoryPath: string,
    worktreePath: string,
  ): Effect.fn.Return<
    { readonly placedCwd: string; readonly repoCanonical: string } | null,
    ProofFailure
  > {
    const placed = yield* verifyContainedPlacement(
      taskRoot,
      canonicalTaskRoot,
      worktreePath,
      false,
    );
    if (placed === null) return null;
    const repoRes = yield* resolveBounded(repositoryPath);
    if (repoRes.status === "exhausted") return yield* Effect.fail("exhausted" as const);
    if (repoRes.status !== "found" || repoRes.info.type !== "Directory") return null;
    const repoGit = yield* ignoreUnreadable(findNearestGitRepo(repoRes.canonicalPath));
    return (yield* verifyExistingGitWorktree(placed, repoRes.canonicalPath, repoGit))
      ? { placedCwd: placed, repoCanonical: repoRes.canonicalPath }
      : null;
  });

  const verifyTaskFolderForTarget = Effect.fnUntraced(function* (input: {
    readonly taskFolder: TaskFolder;
    readonly projectId: ProjectId;
    readonly canonicalWorkspaceRoot: string;
    readonly targetLocation: string;
    readonly targetTraversedLeafSymlink: boolean;
    readonly allowMissingLocation: boolean;
  }): Effect.fn.Return<
    { readonly kind: "matched" | "requires-git"; readonly canonicalTaskRoot: string } | null,
    ProofFailure
  > {
    if (input.taskFolder.projectId !== input.projectId) {
      return yield* Effect.fail("wrong-project" as const);
    }
    const projRoot = yield* resolveBounded(input.taskFolder.projectRoot);
    if (projRoot.status === "exhausted") return yield* Effect.fail("exhausted" as const);
    if (projRoot.status !== "found" || projRoot.canonicalPath !== input.canonicalWorkspaceRoot) {
      return yield* Effect.fail("wrong-project" as const);
    }

    const rootLoc = yield* resolvePlacementDir(input.taskFolder.root, input.allowMissingLocation);
    if (rootLoc === null) return null;
    const projLoc = yield* verifyContainedPlacement(
      input.taskFolder.root,
      rootLoc,
      input.taskFolder.projectPath,
      input.allowMissingLocation,
    );
    if (projLoc === null) return null;

    if (input.allowMissingLocation) {
      const matches =
        input.targetLocation === projLoc ||
        (!input.taskFolder.projectIsWorktree && input.targetLocation === rootLoc);
      return matches ? { kind: "matched", canonicalTaskRoot: rootLoc } : null;
    }
    if (input.taskFolder.projectIsWorktree) {
      return input.targetLocation === projLoc
        ? { kind: "requires-git", canonicalTaskRoot: rootLoc }
        : null;
    }
    if (
      input.targetTraversedLeafSymlink ||
      (input.targetLocation !== projLoc && (strict || input.targetLocation !== rootLoc))
    ) {
      return null;
    }
    if (!strict) {
      const gitAtTarget = yield* resolveBounded(path.join(input.targetLocation, ".git"));
      if (gitAtTarget.status === "exhausted") return yield* Effect.fail("exhausted" as const);
      if (gitAtTarget.status === "found") return yield* Effect.fail("wrong-project" as const);
    }

    if (input.taskFolder.repositories.length > 0) {
      let verifiedRepos = 0;
      for (const repo of input.taskFolder.repositories.slice(0, SKILL_TRACKED_FOLDERS_MAX)) {
        if (
          (yield* verifyTaskFolderRepoPlacement(
            input.taskFolder.root,
            rootLoc,
            repo.repositoryPath,
            repo.worktreePath,
          )) !== null
        ) {
          verifiedRepos += 1;
        }
      }
      if (verifiedRepos === 0) return null;
    }
    return { kind: "matched", canonicalTaskRoot: rootLoc };
  });

  const diagnoseSubdirectoryWorktree = Effect.fnUntraced(function* (
    canonicalWorktree: string,
    canonicalWorkspaceRoot: string,
  ): Effect.fn.Return<boolean> {
    const enclosing = yield* findNearestGitRepo(canonicalWorkspaceRoot, false).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (
      enclosing === null ||
      enclosing.kind === "bare" ||
      enclosing.repoRoot === canonicalWorkspaceRoot
    ) {
      return false;
    }
    const projectSubdir = path.relative(enclosing.repoRoot, canonicalWorkspaceRoot);
    if (projectSubdir.length === 0 || !isContainedRelativePath(path, projectSubdir)) {
      return false;
    }
    const wtGit = yield* findNearestGitRepo(canonicalWorktree, false).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (wtGit === null || wtGit.kind !== "gitfile" || wtGit.commonDir !== enclosing.commonDir) {
      return false;
    }
    const wtSubdir = path.relative(wtGit.repoRoot, canonicalWorktree);
    if (wtSubdir.length > 0 && wtSubdir !== projectSubdir) {
      return false;
    }
    const backlink = yield* readWorktreeRegistration(
      wtGit.gitDir,
      enclosing.commonDir,
      false,
      false,
    ).pipe(Effect.orElseSucceed(() => null));
    return backlink === wtGit.repoRoot;
  });

  return {
    resolveBounded,
    verifyReadableDir,
    findNearestGitRepo,
    verifyExistingGitWorktree,
    diagnoseSubdirectoryWorktree,
    verifyMissingGitWorktreeRegistration,
    listT3WorktreeCheckouts,
    verifyTaskFolderRepoPlacement,
    verifyTaskFolderForTarget,
  };
}

export const makeListT3WorktreeCheckouts = Effect.fn("SkillCheckoutTarget.listT3WorktreeCheckouts")(
  function* (commonDir: string) {
    const proofs = makeCheckoutProofs(yield* FileSystem.FileSystem, yield* Path.Path, true);
    return yield* proofs.listT3WorktreeCheckouts(commonDir);
  },
  Effect.catchIf(
    (reason) => reason === "exhausted",
    () => Effect.succeed("exhausted" as const),
  ),
);

export const makeResolveSkillCheckoutEvidence = Effect.fn(
  "SkillCheckoutTarget.makeResolveCheckoutEvidence",
)(function* (purpose: "inventory" | "mutation") {
  const forMutation = purpose !== "inventory";
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const taskFolderStore = yield* TaskFolderStore;
  const proofs = makeCheckoutProofs(fileSystem, path, forMutation);

  // Covered by SkillCheckoutTarget.resolve.
  const requireReadableDir = Effect.fnUntraced(function* (
    res: BoundedPathResolution,
  ): Effect.fn.Return<string, SkillCheckoutTargetError> {
    if (res.status === "exhausted") return yield* failTarget("unverified");
    if (res.status === "wrong-type") return yield* failTarget("wrong-type");
    if (res.status !== "found") return yield* failTarget("unreadable");
    if (res.info.type !== "Directory" || (forMutation && res.traversedLeafSymlink)) {
      return yield* failTarget("wrong-type");
    }
    if (!(yield* proofs.verifyReadableDir(res.canonicalPath))) {
      return yield* failTarget("unreadable");
    }
    return res.canonicalPath;
  });

  return Effect.fn("SkillCheckoutTarget.resolve")(function* (input: ResolveSkillCheckoutInput) {
    if (!path.isAbsolute(input.workspaceRoot)) return yield* failTarget("unverified");
    const rootPolicy: WalkObservation | undefined = forMutation
      ? { allowLink: (_, leaf) => !leaf }
      : undefined;
    const registered = yield* proofs.resolveBounded(input.workspaceRoot, rootPolicy);
    const registeredCwd = yield* requireReadableDir(registered);
    const resolution = (
      checkout: ResolvedSkillCheckout,
      git: GitRepoInfo | null = null,
      task = false,
    ) => ({ checkout, registered, git, task });
    const missing = () => resolution({ kind: "worktree-missing", registeredCwd });

    const projectGitForMutation = Effect.gen(function* () {
      const direct = yield* fileSystem.lstat(path.join(registeredCwd, ".git")).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
        Effect.mapError(() => new SkillCheckoutTargetError({ reason: "unreadable" })),
      );
      if (direct !== null && direct.type !== "Directory") {
        if (direct.type === "File") {
          return yield* failStructural("wrong-type", "registered-git-file");
        }
        return yield* failTarget("wrong-type");
      }
      const projectGit = yield* proofs
        .findNearestGitRepo(registeredCwd, true)
        .pipe(Effect.mapError(mapProofError));
      if (projectGit?.kind === "bare") {
        if (input.worktreePath === null || projectGit.commonDir !== registeredCwd)
          return yield* failTarget("wrong-type");
        return projectGit;
      }
      if (direct === null) return null;
      const gitDir = path.join(registeredCwd, ".git");
      if (projectGit?.commonDir !== gitDir || projectGit.gitDir !== gitDir) {
        return yield* failTarget("wrong-type");
      }
      return projectGit;
    });

    if (input.worktreePath === null) {
      return resolution(
        { kind: "registered", cwd: registeredCwd },
        forMutation ? yield* projectGitForMutation : null,
      );
    }
    if (
      !path.isAbsolute(input.worktreePath) ||
      path.resolve(input.worktreePath) !== input.worktreePath
    ) {
      return yield* failTarget("unverified");
    }

    let belowRegistered = false;
    const resolvedWorktree = yield* proofs.resolveBounded(
      input.worktreePath,
      forMutation && registered.status === "found"
        ? {
            observe: (info) => {
              belowRegistered ||=
                info.dev === registered.info.dev &&
                Option.isSome(info.ino) &&
                Option.contains(registered.info.ino, info.ino.value);
            },
            allowLink: (_, leaf) => !leaf && !belowRegistered,
          }
        : undefined,
    );
    const isMissing = resolvedWorktree.status === "not-found";
    const targetLocation = isMissing
      ? resolvedWorktree.traversedLeafSymlink
        ? yield* failTarget("wrong-type")
        : resolvedWorktree.canonicalLocation
      : yield* requireReadableDir(resolvedWorktree);

    const mutationGit = forMutation ? yield* projectGitForMutation : null;
    const taskFolder = yield* taskFolderStore
      .findContaining(targetLocation)
      .pipe(Effect.mapError(() => new SkillCheckoutTargetError({ reason: "unreadable" })));
    if (taskFolder !== null) {
      const matched = yield* proofs
        .verifyTaskFolderForTarget({
          taskFolder,
          projectId: input.projectId,
          canonicalWorkspaceRoot: registeredCwd,
          targetLocation,
          targetTraversedLeafSymlink:
            !isMissing &&
            resolvedWorktree.status === "found" &&
            resolvedWorktree.traversedLeafSymlink,
          allowMissingLocation: isMissing,
        })
        .pipe(Effect.mapError(mapProofError));
      if (matched?.kind === "matched") {
        if (mutationGit?.kind === "bare") return yield* failTarget("wrong-type");
        return isMissing
          ? missing()
          : resolution({ kind: "worktree", cwd: targetLocation }, null, true);
      }
    }

    const projectGit = forMutation
      ? mutationGit
      : yield* (
          isMissing
            ? proofs.findNearestGitRepo(registeredCwd)
            : ignoreUnreadable(proofs.findNearestGitRepo(registeredCwd))
        ).pipe(Effect.mapError(mapProofError));
    if (isMissing) {
      const ok = yield* proofs
        .verifyMissingGitWorktreeRegistration(targetLocation, registeredCwd, projectGit)
        .pipe(Effect.mapError(mapProofError));
      return ok ? missing() : yield* failTarget("unverified");
    }

    const git = yield* proofs
      .verifyExistingGitWorktree(targetLocation, registeredCwd, projectGit)
      .pipe(
        Effect.catchIf(
          (error) => forMutation && projectGit === null && error === "wrong-project",
          () =>
            Effect.gen(function* () {
              if (yield* proofs.diagnoseSubdirectoryWorktree(targetLocation, registeredCwd)) {
                return yield* failStructural("wrong-project", "subdirectory-worktree");
              }
              return yield* failTarget("wrong-project");
            }),
        ),
        Effect.mapError((error) => (typeof error === "string" ? mapProofError(error) : error)),
      );
    return git !== null
      ? resolution({ kind: "worktree", cwd: targetLocation }, git)
      : yield* failTarget("unverified");
  });
});

/** Verifies the checkout for inventory reads, including the registered fallback. */
export const makeResolveSkillCheckout = Effect.gen(function* () {
  const resolve = yield* makeResolveSkillCheckoutEvidence("inventory");
  return (
    input: ResolveSkillCheckoutInput,
  ): Effect.Effect<ResolvedSkillCheckout, SkillCheckoutTargetError> =>
    resolve(input).pipe(Effect.map((proof) => proof.checkout));
});

export interface ResolveSkillTrackedFoldersInput {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly resolvedCheckout: ResolvedSkillCheckout;
  readonly worktreePath: string | null;
  readonly trackedFolders: ReadonlyArray<{ readonly path: string }>;
  readonly maxRoots?: number;
}

export interface ResolvedSkillTrackedFolders {
  readonly directories: ReadonlyArray<string>;
  readonly truncated: boolean;
}

/** Resolves project tracked folders for an authorized checkout, applying verified task-folder placements. */
export const makeResolveSkillTrackedFolders = Effect.gen(function* () {
  const path = yield* Path.Path;
  const taskFolderStore = yield* TaskFolderStore;
  const proofs = makeCheckoutProofs(yield* FileSystem.FileSystem, path);

  return Effect.fn("SkillCheckoutTarget.resolveTrackedFolders")(function* (
    input: ResolveSkillTrackedFoldersInput,
  ): Effect.fn.Return<ResolvedSkillTrackedFolders> {
    const cap = Math.max(
      0,
      Math.min(input.maxRoots ?? SKILL_TRACKED_FOLDERS_MAX, SKILL_TRACKED_FOLDERS_MAX),
    );
    let truncated = input.trackedFolders.length > cap;
    const placementByRepo = new Map<string, string>();

    if (input.resolvedCheckout.kind === "worktree" && input.worktreePath !== null) {
      const resolvedRoot = yield* proofs.resolveBounded(input.workspaceRoot);
      const taskFolder = yield* taskFolderStore
        .findContaining(input.resolvedCheckout.cwd)
        .pipe(Effect.orElseSucceed(() => null));
      if (taskFolder !== null && resolvedRoot.status === "found") {
        const matched = yield* proofs
          .verifyTaskFolderForTarget({
            taskFolder,
            projectId: input.projectId,
            canonicalWorkspaceRoot: resolvedRoot.canonicalPath,
            targetLocation: input.resolvedCheckout.cwd,
            targetTraversedLeafSymlink: false,
            allowMissingLocation: false,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (matched !== null) {
          if (taskFolder.repositories.length > cap) truncated = true;
          for (const repo of taskFolder.repositories.slice(0, cap)) {
            const verified = yield* proofs
              .verifyTaskFolderRepoPlacement(
                taskFolder.root,
                matched.canonicalTaskRoot,
                repo.repositoryPath,
                repo.worktreePath,
              )
              .pipe(Effect.orElseSucceed(() => null));
            if (verified !== null) {
              placementByRepo.set(path.resolve(repo.repositoryPath), verified.placedCwd);
              placementByRepo.set(verified.repoCanonical, verified.placedCwd);
            }
          }
        }
      }
    }

    const checkoutCwd =
      input.resolvedCheckout.kind === "worktree-missing"
        ? input.resolvedCheckout.registeredCwd
        : input.resolvedCheckout.cwd;
    const seen = new Set<string>([checkoutCwd]);
    const directories: Array<string> = [];
    for (const folder of input.trackedFolders.slice(0, cap)) {
      if (!path.isAbsolute(folder.path)) continue;
      const normalized = path.resolve(folder.path);
      let resolvedDir: string | null = placementByRepo.get(normalized) ?? null;
      if (resolvedDir === null) {
        const resolved = yield* proofs.resolveBounded(normalized);
        if (resolved.status === "found" && resolved.info.type === "Directory") {
          resolvedDir = placementByRepo.get(resolved.canonicalPath) ?? resolved.canonicalPath;
        }
      }
      if (resolvedDir !== null && !seen.has(resolvedDir)) {
        seen.add(resolvedDir);
        directories.push(resolvedDir);
      }
    }
    return { directories, truncated };
  });
});
