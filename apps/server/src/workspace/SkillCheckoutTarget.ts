// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bounded streaming directory reads for Git worktree registrations.
import * as NodeFSP from "node:fs/promises";

import { type ProjectId, type TaskFolder } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { parseGitFile } from "../vcs/mainCheckout.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import { isWithinExactRoot, nativeRealPath } from "./resolvedPaths.ts";
import { TaskFolderStore } from "./TaskFolderStore.ts";

export const SKILL_CHECKOUT_MAX_PARENT_STEPS = 32;
export const SKILL_CHECKOUT_MAX_SYMLINK_STEPS = 32;
export const SKILL_CHECKOUT_MAX_WORKTREE_REGISTRATIONS = 256;
export const SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES = 8 * 1024;
export const SKILL_TRACKED_FOLDERS_MAX = 64;

export class SkillCheckoutTargetError extends Schema.TaggedError<SkillCheckoutTargetError>()(
  "SkillCheckoutTargetError",
  {
    reason: Schema.Literals(["wrong-project", "wrong-type", "unreadable", "unverified"]),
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
      readonly existingAncestor: string;
      readonly missingSegments: ReadonlyArray<string>;
      readonly canonicalLocation: string;
      readonly traversedLeafSymlink: boolean;
    }
  | { readonly status: "wrong-type" }
  | { readonly status: "unreadable" }
  | { readonly status: "exhausted" };

const failTarget = (reason: SkillCheckoutTargetError["reason"]) =>
  Effect.fail(new SkillCheckoutTargetError({ reason }));

function errnoCode(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  if ("code" in cause && typeof cause.code === "string") return cause.code;
  if (PlatformError.isPlatformError(cause)) {
    return errnoCode(cause.reason.cause);
  }
  return undefined;
}

function splitPathSegments(value: string, root: string): Array<string> {
  return value
    .slice(root.length)
    .split(/[\\/]+/u)
    .filter((segment) => segment.length > 0);
}

/**
 * Resolves an absolute path component-by-component with explicit caps on symlink hops and missing
 * ancestor depth so symlink loops or deep unmounted paths fail deterministically as `exhausted`.
 */
export const resolvePathBounded = Effect.fn("SkillCheckoutTarget.resolvePathBounded")(function* (
  targetPath: string,
  options?: {
    readonly maxSymlinks?: number;
    readonly maxMissingSteps?: number;
  },
): Effect.fn.Return<BoundedPathResolution, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const maxSymlinks = options?.maxSymlinks ?? SKILL_CHECKOUT_MAX_SYMLINK_STEPS;
  const maxMissingSteps = options?.maxMissingSteps ?? SKILL_CHECKOUT_MAX_PARENT_STEPS;

  if (!path.isAbsolute(targetPath)) {
    return { status: "unreadable" };
  }

  const normalized = path.resolve(targetPath);
  const parsedRoot = path.parse(normalized).root;
  let current = parsedRoot;
  const remaining = splitPathSegments(normalized, parsedRoot);
  let symlinksFollowed = 0;
  let traversedLeafSymlink = false;
  let leafInfo: FileSystem.File.Info | undefined;

  if (remaining.length === 0) {
    const rootInfo = yield* fileSystem.lstat(current).pipe(Effect.result);
    if (rootInfo._tag === "Failure") {
      return rootInfo.failure.reason._tag === "NotFound"
        ? {
            status: "not-found",
            existingAncestor: current,
            missingSegments: [],
            canonicalLocation: current,
            traversedLeafSymlink: false,
          }
        : { status: "unreadable" };
    }
    const real = yield* nativeRealPath(current).pipe(Effect.orElseSucceed(() => current));
    return {
      status: "found",
      canonicalPath: real,
      info: rootInfo.success,
      traversedLeafSymlink: false,
    };
  }

  while (remaining.length > 0) {
    const segment = remaining.shift()!;
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      current = path.dirname(current);
      leafInfo = undefined;
      continue;
    }

    const next = path.join(current, segment);
    const statResult = yield* fileSystem.lstat(next).pipe(Effect.result);
    if (statResult._tag === "Failure") {
      const failure = statResult.failure;
      const code = errnoCode(failure);
      if (code === "ELOOP") {
        return { status: "exhausted" };
      }
      if (code === "ENOTDIR") {
        return { status: "wrong-type" };
      }
      if (failure.reason._tag === "NotFound" || code === "ENOENT") {
        const missingSegments = [segment, ...remaining];
        if (
          missingSegments.length > maxMissingSteps ||
          missingSegments.some((part) => part === "..")
        ) {
          return { status: "exhausted" };
        }
        const realAncestor = yield* nativeRealPath(current).pipe(
          Effect.orElseSucceed(() => current),
        );
        return {
          status: "not-found",
          existingAncestor: realAncestor,
          missingSegments,
          canonicalLocation: path.join(realAncestor, ...missingSegments),
          traversedLeafSymlink,
        };
      }
      return { status: "unreadable" };
    }

    const info = statResult.success;
    if (info.type === "SymbolicLink") {
      symlinksFollowed += 1;
      if (symlinksFollowed > maxSymlinks) {
        return { status: "exhausted" };
      }
      if (remaining.length === 0) {
        traversedLeafSymlink = true;
      }
      const linkResult = yield* fileSystem.readLink(next).pipe(Effect.result);
      if (linkResult._tag === "Failure") {
        return { status: "unreadable" };
      }
      const linkTarget = linkResult.success;
      if (path.isAbsolute(linkTarget)) {
        const linkRoot = path.parse(linkTarget).root;
        current = linkRoot;
        remaining.unshift(...splitPathSegments(linkTarget, linkRoot));
      } else {
        const parts = linkTarget.split(/[\\/]+/u).filter((part) => part.length > 0);
        remaining.unshift(...parts);
      }
      leafInfo = undefined;
      continue;
    }

    if (remaining.length > 0 && info.type !== "Directory") {
      return { status: "wrong-type" };
    }

    current = next;
    leafInfo = info;
  }

  const finalInfo =
    leafInfo ??
    (yield* fileSystem.lstat(current).pipe(
      Effect.map((info) => info),
      Effect.orElseSucceed(() => undefined),
    ));
  if (finalInfo === undefined) {
    return { status: "unreadable" };
  }
  const real = yield* nativeRealPath(current).pipe(Effect.result);
  if (real._tag === "Failure") {
    return errnoCode(real.failure) === "ELOOP" ? { status: "exhausted" } : { status: "unreadable" };
  }
  return {
    status: "found",
    canonicalPath: real.success,
    info: finalInfo,
    traversedLeafSymlink,
  };
});

type BoundedMetadataRead =
  | { readonly status: "ok"; readonly text: string }
  | { readonly status: "not-found" }
  | { readonly status: "exhausted" }
  | { readonly status: "unreadable" };

const readBoundedGitMetadata = Effect.fn("SkillCheckoutTarget.readBoundedGitMetadata")(function* (
  filePath: string,
): Effect.fn.Return<BoundedMetadataRead, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const resolved = yield* resolvePathBounded(filePath);
  if (resolved.status === "not-found") return { status: "not-found" };
  if (resolved.status === "exhausted") return { status: "exhausted" };
  if (resolved.status !== "found" || resolved.info.type !== "File") return { status: "unreadable" };
  if (resolved.info.size > BigInt(SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES)) {
    return { status: "exhausted" };
  }
  const read = yield* Effect.gen(function* () {
    const handle = yield* fileSystem.open(resolved.canonicalPath, { flag: "r" });
    const stat = yield* handle.stat;
    if (stat.type !== "File") return { status: "unreadable" } as const;
    if (stat.size > BigInt(SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES)) {
      return { status: "exhausted" } as const;
    }
    const buffer = new Uint8Array(SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const n = yield* handle.read(buffer.subarray(offset));
      if (n === 0) break;
      offset += n;
    }
    if (offset > SKILL_CHECKOUT_MAX_GIT_METADATA_BYTES) {
      return { status: "exhausted" } as const;
    }
    return {
      status: "ok",
      text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(buffer.subarray(0, offset)),
    } as const;
  }).pipe(Effect.scoped, Effect.result);
  if (read._tag === "Failure") {
    return read.failure.reason._tag === "NotFound"
      ? { status: "not-found" }
      : { status: "unreadable" };
  }
  return read.success;
});

class SkillCheckoutOpendirError extends Schema.TaggedError<SkillCheckoutOpendirError>()(
  "SkillCheckoutOpendirError",
  {
    code: Schema.UndefinedOr(Schema.String),
  },
) {}

const verifyReadableDirectory = (directoryPath: string) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => NodeFSP.opendir(directoryPath),
      catch: (cause) => new SkillCheckoutOpendirError({ code: errnoCode(cause) }),
    }),
    () => Effect.void,
    (dir) => Effect.promise(() => dir.close()).pipe(Effect.ignore),
  ).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

type GitCommonDirResult =
  | {
      readonly status: "found";
      readonly repoRoot: string;
      readonly gitDir: string;
      readonly commonDir: string;
    }
  | { readonly status: "none" }
  | { readonly status: "exhausted" }
  | { readonly status: "unreadable" };

const resolveCommonDirFromGitDir = Effect.fn("SkillCheckoutTarget.resolveCommonDirFromGitDir")(
  function* (
    gitDir: string,
  ): Effect.fn.Return<
    | { readonly status: "found"; readonly commonDir: string }
    | { readonly status: "exhausted" }
    | { readonly status: "unreadable" },
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const path = yield* Path.Path;
    const commonMeta = yield* readBoundedGitMetadata(path.join(gitDir, "commondir"));
    if (commonMeta.status === "not-found") {
      return { status: "found", commonDir: gitDir };
    }
    if (commonMeta.status === "exhausted") return { status: "exhausted" };
    if (commonMeta.status !== "ok") return { status: "unreadable" };
    const trimmed = commonMeta.text.trim();
    if (trimmed.length === 0) return { status: "unreadable" };
    const resolved = yield* resolvePathBounded(path.resolve(gitDir, trimmed));
    if (resolved.status === "exhausted") return { status: "exhausted" };
    if (resolved.status !== "found" || resolved.info.type !== "Directory") {
      return { status: "unreadable" };
    }
    return { status: "found", commonDir: resolved.canonicalPath };
  },
);

const resolveProjectGitCommonDir = Effect.fn("SkillCheckoutTarget.resolveProjectGitCommonDir")(
  function* (
    canonicalWorkspaceRoot: string,
  ): Effect.fn.Return<GitCommonDirResult, never, FileSystem.FileSystem | Path.Path> {
    const path = yield* Path.Path;
    let current = canonicalWorkspaceRoot;
    for (let step = 0; step <= SKILL_CHECKOUT_MAX_PARENT_STEPS; step += 1) {
      const gitEntryPath = path.join(current, ".git");
      const entry = yield* resolvePathBounded(gitEntryPath);
      if (entry.status === "exhausted") return { status: "exhausted" };
      if (entry.status === "unreadable") return { status: "unreadable" };
      if (entry.status === "found") {
        let canonicalGitDir: string;
        if (entry.info.type === "Directory") {
          canonicalGitDir = entry.canonicalPath;
        } else if (entry.info.type === "File") {
          const meta = yield* readBoundedGitMetadata(entry.canonicalPath);
          if (meta.status === "exhausted") return { status: "exhausted" };
          if (meta.status !== "ok") return { status: "unreadable" };
          const parsed = parseGitFile(meta.text, current, path);
          if (parsed === null) return { status: "none" };
          const resolvedGitDir = yield* resolvePathBounded(parsed);
          if (resolvedGitDir.status === "exhausted") return { status: "exhausted" };
          if (resolvedGitDir.status !== "found" || resolvedGitDir.info.type !== "Directory") {
            return { status: "none" };
          }
          canonicalGitDir = resolvedGitDir.canonicalPath;
        } else {
          return { status: "none" };
        }
        const common = yield* resolveCommonDirFromGitDir(canonicalGitDir);
        if (common.status !== "found") return common;
        return {
          status: "found",
          repoRoot: current,
          gitDir: canonicalGitDir,
          commonDir: common.commonDir,
        };
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return { status: "none" };
      }
      current = parent;
    }
    return { status: "exhausted" };
  },
);

type CandidateGitWorktreeCheck =
  | { readonly status: "verified" }
  | { readonly status: "wrong-project" }
  | { readonly status: "exhausted" }
  | { readonly status: "not-worktree" };

const verifyExistingGitWorktree = Effect.fn("SkillCheckoutTarget.verifyExistingGitWorktree")(
  function* (input: {
    readonly canonicalWorktree: string;
    readonly canonicalWorkspaceRoot: string;
    readonly projectGit: GitCommonDirResult;
  }): Effect.fn.Return<CandidateGitWorktreeCheck, never, FileSystem.FileSystem | Path.Path> {
    const path = yield* Path.Path;
    const candidateRoots: Array<string> = [input.canonicalWorktree];
    if (input.projectGit.status === "found") {
      const projectSubdir = path.relative(input.projectGit.repoRoot, input.canonicalWorkspaceRoot);
      if (
        projectSubdir.length > 0 &&
        !projectSubdir.startsWith("..") &&
        !path.isAbsolute(projectSubdir)
      ) {
        const suffix = `${path.sep}${projectSubdir}`;
        if (input.canonicalWorktree.endsWith(suffix)) {
          const ancestorRoot = input.canonicalWorktree.slice(
            0,
            input.canonicalWorktree.length - suffix.length,
          );
          if (ancestorRoot.length > 0) {
            candidateRoots.push(ancestorRoot);
          }
        }
      }
    }

    for (const wtRoot of candidateRoots) {
      const gitEntry = yield* resolvePathBounded(path.join(wtRoot, ".git"));
      if (gitEntry.status === "exhausted") return { status: "exhausted" };
      if (gitEntry.status !== "found" || gitEntry.info.type !== "File") continue;

      const meta = yield* readBoundedGitMetadata(gitEntry.canonicalPath);
      if (meta.status === "exhausted") return { status: "exhausted" };
      if (meta.status !== "ok") continue;

      const parsedGitDir = parseGitFile(meta.text, wtRoot, path);
      if (parsedGitDir === null) continue;
      const resolvedGitDir = yield* resolvePathBounded(parsedGitDir);
      if (resolvedGitDir.status === "exhausted") return { status: "exhausted" };
      if (resolvedGitDir.status !== "found" || resolvedGitDir.info.type !== "Directory") continue;

      const candidateCommon = yield* resolveCommonDirFromGitDir(resolvedGitDir.canonicalPath);
      if (candidateCommon.status === "exhausted") return { status: "exhausted" };
      if (candidateCommon.status !== "found") continue;

      if (input.projectGit.status === "exhausted") return { status: "exhausted" };
      if (
        input.projectGit.status !== "found" ||
        candidateCommon.commonDir !== input.projectGit.commonDir
      ) {
        return { status: "wrong-project" };
      }

      // Linked worktrees must be registered directly under `<commonDir>/worktrees/<name>` and carry a matching backlink.
      const expectedWorktreesDir = path.join(input.projectGit.commonDir, "worktrees");
      if (path.dirname(resolvedGitDir.canonicalPath) !== expectedWorktreesDir) {
        continue;
      }

      const backlinkMeta = yield* readBoundedGitMetadata(
        path.join(resolvedGitDir.canonicalPath, "gitdir"),
      );
      if (backlinkMeta.status === "exhausted") return { status: "exhausted" };
      if (backlinkMeta.status !== "ok") continue;
      const backlinkRaw = backlinkMeta.text.trim();
      if (backlinkRaw.length === 0) continue;

      const backlinkGitFile = path.resolve(resolvedGitDir.canonicalPath, backlinkRaw);
      if (path.basename(backlinkGitFile) !== ".git") continue;
      const resolvedBacklinkDir = yield* resolvePathBounded(path.dirname(backlinkGitFile));
      if (resolvedBacklinkDir.status === "exhausted") return { status: "exhausted" };
      if (resolvedBacklinkDir.status === "found" && resolvedBacklinkDir.canonicalPath === wtRoot) {
        return { status: "verified" };
      }
    }

    return { status: "not-worktree" };
  },
);

type MissingRegistrationCheck =
  | { readonly status: "verified" }
  | { readonly status: "exhausted" }
  | { readonly status: "unreadable" }
  | { readonly status: "not-found" };

const verifyMissingGitWorktreeRegistration = Effect.fn(
  "SkillCheckoutTarget.verifyMissingGitWorktreeRegistration",
)(function* (input: {
  readonly canonicalMissingTarget: string;
  readonly canonicalWorkspaceRoot: string;
  readonly projectGit: GitCommonDirResult;
}): Effect.fn.Return<MissingRegistrationCheck, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  if (input.projectGit.status === "exhausted") return { status: "exhausted" };
  if (input.projectGit.status === "unreadable") return { status: "unreadable" };
  if (input.projectGit.status !== "found") return { status: "not-found" };

  const projectSubdir = path.relative(input.projectGit.repoRoot, input.canonicalWorkspaceRoot);
  const hasSubdir =
    projectSubdir.length > 0 && !projectSubdir.startsWith("..") && !path.isAbsolute(projectSubdir);

  const registrationsDir = path.join(input.projectGit.commonDir, "worktrees");
  const registrationsEntry = yield* resolvePathBounded(registrationsDir);
  if (registrationsEntry.status === "not-found") return { status: "not-found" };
  if (registrationsEntry.status === "exhausted") return { status: "exhausted" };
  if (registrationsEntry.status !== "found" || registrationsEntry.info.type !== "Directory") {
    return { status: "unreadable" };
  }

  const listed = yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => NodeFSP.opendir(registrationsEntry.canonicalPath),
      catch: (cause) => new SkillCheckoutOpendirError({ code: errnoCode(cause) }),
    }),
    (dir) =>
      Effect.tryPromise({
        try: async () => {
          const names: Array<string> = [];
          while (true) {
            const entry = await dir.read();
            if (entry === null) break;
            if (names.length >= SKILL_CHECKOUT_MAX_WORKTREE_REGISTRATIONS) {
              return { exhausted: true as const, names: [] as ReadonlyArray<string> };
            }
            names.push(entry.name);
          }
          return { exhausted: false as const, names };
        },
        catch: (cause) => new SkillCheckoutOpendirError({ code: errnoCode(cause) }),
      }),
    (dir) => Effect.promise(() => dir.close()).pipe(Effect.ignore),
  ).pipe(Effect.result);

  if (listed._tag === "Failure") {
    return listed.failure.code === "ENOENT" ? { status: "not-found" } : { status: "unreadable" };
  }
  if (listed.success.exhausted) return { status: "exhausted" };

  for (const name of listed.success.names) {
    const gitDir = path.join(registrationsEntry.canonicalPath, name);
    const gitdirMeta = yield* readBoundedGitMetadata(path.join(gitDir, "gitdir"));
    if (gitdirMeta.status === "exhausted") return { status: "exhausted" };
    if (gitdirMeta.status !== "ok") continue;
    const rawGitFile = gitdirMeta.text.trim();
    if (rawGitFile.length === 0) continue;

    const registeredCheckout = path.dirname(path.resolve(gitDir, rawGitFile));
    const resolvedRegistered = yield* resolvePathBounded(registeredCheckout);
    if (resolvedRegistered.status === "exhausted") return { status: "exhausted" };
    const registeredLocation =
      resolvedRegistered.status === "found"
        ? resolvedRegistered.canonicalPath
        : resolvedRegistered.status === "not-found"
          ? resolvedRegistered.canonicalLocation
          : null;
    if (registeredLocation === null) continue;

    const matches =
      registeredLocation === input.canonicalMissingTarget ||
      (hasSubdir && path.join(registeredLocation, projectSubdir) === input.canonicalMissingTarget);
    if (!matches) continue;

    const marker = yield* resolvePathBounded(path.join(gitDir, T3_WORKTREE_MARKER));
    if (marker.status === "exhausted") return { status: "exhausted" };
    if (marker.status === "found" && marker.info.type === "File") {
      return { status: "verified" };
    }
  }

  return { status: "not-found" };
});

type TaskFolderMatchResult =
  | { readonly status: "matched"; readonly taskFolder: TaskFolder }
  | { readonly status: "wrong-project" }
  | { readonly status: "exhausted" }
  | { readonly status: "none" };

const matchTaskFolderForTarget = Effect.fn("SkillCheckoutTarget.matchTaskFolderForTarget")(
  function* (input: {
    readonly taskFolder: TaskFolder;
    readonly projectId: ProjectId;
    readonly canonicalWorkspaceRoot: string;
    readonly targetLocation: string;
    readonly allowMissingLocation: boolean;
  }): Effect.fn.Return<TaskFolderMatchResult, never, FileSystem.FileSystem | Path.Path> {
    if (input.taskFolder.projectId !== input.projectId) {
      return { status: "wrong-project" };
    }

    const resolvedProjectRoot = yield* resolvePathBounded(input.taskFolder.projectRoot);
    if (resolvedProjectRoot.status === "exhausted") return { status: "exhausted" };
    if (
      resolvedProjectRoot.status !== "found" ||
      resolvedProjectRoot.canonicalPath !== input.canonicalWorkspaceRoot
    ) {
      return { status: "wrong-project" };
    }

    // Covered by the enclosing matchTaskFolderForTarget span.
    const locationOf = Effect.fnUntraced(function* (candidate: string) {
      const resolved = yield* resolvePathBounded(candidate);
      if (resolved.status === "exhausted") return { exhausted: true as const, value: null };
      if (resolved.status === "found") {
        return { exhausted: false as const, value: resolved.canonicalPath };
      }
      if (
        input.allowMissingLocation &&
        resolved.status === "not-found" &&
        !resolved.traversedLeafSymlink
      ) {
        return { exhausted: false as const, value: resolved.canonicalLocation };
      }
      return { exhausted: false as const, value: null };
    });

    const projectPathLoc = yield* locationOf(input.taskFolder.projectPath);
    if (projectPathLoc.exhausted) return { status: "exhausted" };
    const rootLoc = yield* locationOf(input.taskFolder.root);
    if (rootLoc.exhausted) return { status: "exhausted" };

    if (
      (projectPathLoc.value !== null && projectPathLoc.value === input.targetLocation) ||
      (rootLoc.value !== null && rootLoc.value === input.targetLocation)
    ) {
      return { status: "matched", taskFolder: input.taskFolder };
    }

    return { status: "none" };
  },
);

/**
 * Verifies a registered project checkout or alternate thread worktree against either its recorded
 * task folder or the project's Git common directory, without any managed-root shortcut.
 */
export const makeResolveSkillCheckout = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolderStore = yield* TaskFolderStore;

  const provideFsPath = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  return Effect.fn("SkillCheckoutTarget.resolve")(function* (
    input: ResolveSkillCheckoutInput,
  ): Effect.fn.Return<ResolvedSkillCheckout, SkillCheckoutTargetError> {
    if (!path.isAbsolute(input.workspaceRoot)) {
      return yield* failTarget("unverified");
    }

    const resolvedRoot = yield* provideFsPath(resolvePathBounded(input.workspaceRoot));
    if (resolvedRoot.status === "exhausted") return yield* failTarget("unverified");
    if (resolvedRoot.status === "wrong-type") return yield* failTarget("wrong-type");
    if (resolvedRoot.status !== "found") return yield* failTarget("unreadable");
    if (resolvedRoot.info.type !== "Directory") return yield* failTarget("wrong-type");
    if (!(yield* verifyReadableDirectory(resolvedRoot.canonicalPath))) {
      return yield* failTarget("unreadable");
    }
    const canonicalWorkspaceRoot = resolvedRoot.canonicalPath;

    if (input.worktreePath === null) {
      return { kind: "registered", cwd: canonicalWorkspaceRoot };
    }

    if (
      !path.isAbsolute(input.worktreePath) ||
      path.resolve(input.worktreePath) !== input.worktreePath
    ) {
      return yield* failTarget("unverified");
    }

    const resolvedWorktree = yield* provideFsPath(resolvePathBounded(input.worktreePath));
    if (resolvedWorktree.status === "exhausted") return yield* failTarget("unverified");
    if (resolvedWorktree.status === "wrong-type") return yield* failTarget("wrong-type");
    if (resolvedWorktree.status === "unreadable") return yield* failTarget("unreadable");

    const taskFolder = yield* taskFolderStore
      .findContaining(input.worktreePath)
      .pipe(Effect.mapError(() => new SkillCheckoutTargetError({ reason: "unreadable" })));

    if (resolvedWorktree.status === "not-found") {
      if (resolvedWorktree.traversedLeafSymlink) {
        return yield* failTarget("wrong-type");
      }
      if (taskFolder !== null) {
        const matched = yield* provideFsPath(
          matchTaskFolderForTarget({
            taskFolder,
            projectId: input.projectId,
            canonicalWorkspaceRoot,
            targetLocation: resolvedWorktree.canonicalLocation,
            allowMissingLocation: true,
          }),
        );
        if (matched.status === "matched") {
          return { kind: "worktree-missing", registeredCwd: canonicalWorkspaceRoot };
        }
        if (matched.status === "wrong-project") return yield* failTarget("wrong-project");
        if (matched.status === "exhausted") return yield* failTarget("unverified");
      }

      const projectGit = yield* provideFsPath(resolveProjectGitCommonDir(canonicalWorkspaceRoot));
      const missingProof = yield* provideFsPath(
        verifyMissingGitWorktreeRegistration({
          canonicalMissingTarget: resolvedWorktree.canonicalLocation,
          canonicalWorkspaceRoot,
          projectGit,
        }),
      );
      if (missingProof.status === "verified") {
        return { kind: "worktree-missing", registeredCwd: canonicalWorkspaceRoot };
      }
      if (missingProof.status === "unreadable") return yield* failTarget("unreadable");
      return yield* failTarget("unverified");
    }

    if (resolvedWorktree.info.type !== "Directory") {
      return yield* failTarget("wrong-type");
    }
    if (!(yield* verifyReadableDirectory(resolvedWorktree.canonicalPath))) {
      return yield* failTarget("unreadable");
    }

    if (taskFolder !== null) {
      const matched = yield* provideFsPath(
        matchTaskFolderForTarget({
          taskFolder,
          projectId: input.projectId,
          canonicalWorkspaceRoot,
          targetLocation: resolvedWorktree.canonicalPath,
          allowMissingLocation: false,
        }),
      );
      if (matched.status === "matched") {
        return { kind: "worktree", cwd: resolvedWorktree.canonicalPath };
      }
      if (matched.status === "wrong-project") return yield* failTarget("wrong-project");
      if (matched.status === "exhausted") return yield* failTarget("unverified");
    }

    const projectGit = yield* provideFsPath(resolveProjectGitCommonDir(canonicalWorkspaceRoot));
    const gitProof = yield* provideFsPath(
      verifyExistingGitWorktree({
        canonicalWorktree: resolvedWorktree.canonicalPath,
        canonicalWorkspaceRoot,
        projectGit,
      }),
    );
    if (gitProof.status === "verified") {
      return { kind: "worktree", cwd: resolvedWorktree.canonicalPath };
    }
    if (gitProof.status === "wrong-project") return yield* failTarget("wrong-project");
    return yield* failTarget("unverified");
  });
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

/**
 * Resolves project-specific tracked folders strictly for an already-authorized checkout target,
 * applying verified task-folder repository placements when present and capping before canonicalizing.
 */
export const makeResolveSkillTrackedFolders = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolderStore = yield* TaskFolderStore;

  const provideFsPath = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  return Effect.fn("SkillCheckoutTarget.resolveTrackedFolders")(function* (
    input: ResolveSkillTrackedFoldersInput,
  ): Effect.fn.Return<ResolvedSkillTrackedFolders> {
    const cap = Math.max(
      0,
      Math.min(input.maxRoots ?? SKILL_TRACKED_FOLDERS_MAX, SKILL_TRACKED_FOLDERS_MAX),
    );
    let truncated = input.trackedFolders.length > cap;
    const boundedTracked = input.trackedFolders.slice(0, cap);

    const placementByRepo = new Map<string, string>();
    if (input.resolvedCheckout.kind === "worktree" && input.worktreePath !== null) {
      const resolvedRoot = yield* provideFsPath(resolvePathBounded(input.workspaceRoot));
      const taskFolder = yield* taskFolderStore
        .findContaining(input.worktreePath)
        .pipe(Effect.orElseSucceed(() => null));
      if (taskFolder !== null && resolvedRoot.status === "found") {
        const matched = yield* provideFsPath(
          matchTaskFolderForTarget({
            taskFolder,
            projectId: input.projectId,
            canonicalWorkspaceRoot: resolvedRoot.canonicalPath,
            targetLocation: input.resolvedCheckout.cwd,
            allowMissingLocation: false,
          }),
        );
        if (matched.status === "matched") {
          const canonicalTaskRoot = yield* provideFsPath(resolvePathBounded(taskFolder.root));
          if (canonicalTaskRoot.status === "found") {
            const boundedRepos = taskFolder.repositories.slice(0, cap);
            if (taskFolder.repositories.length > cap) truncated = true;
            for (const repo of boundedRepos) {
              if (!path.isAbsolute(repo.worktreePath) || !path.isAbsolute(repo.repositoryPath)) {
                continue;
              }
              const placed = yield* provideFsPath(resolvePathBounded(repo.worktreePath));
              if (
                placed.status === "found" &&
                placed.info.type === "Directory" &&
                isWithinExactRoot(path, placed.canonicalPath, canonicalTaskRoot.canonicalPath)
              ) {
                placementByRepo.set(path.resolve(repo.repositoryPath), placed.canonicalPath);
                const repoCanon = yield* provideFsPath(resolvePathBounded(repo.repositoryPath));
                if (repoCanon.status === "found") {
                  placementByRepo.set(repoCanon.canonicalPath, placed.canonicalPath);
                }
              }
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

    for (const folder of boundedTracked) {
      if (!path.isAbsolute(folder.path)) continue;
      const normalized = path.resolve(folder.path);
      const placed = placementByRepo.get(normalized);
      let resolvedDir: string | null = placed ?? null;
      if (resolvedDir === null) {
        const resolved = yield* provideFsPath(resolvePathBounded(normalized));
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
