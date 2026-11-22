// @effect-diagnostics nodeBuiltinImport:off -- Bounded symlink-safe filesystem reads.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

const CONTEXT_FILES_MAX_FILES = 64;
const CONTEXT_FILES_MAX_DIRECTORY_ENTRIES = 1024;
const CONTEXT_FILES_MAX_ANCESTOR_DEPTH = 32;
const CONTEXT_FILES_MAX_GLOB_DEPTH = 8;
const CONTEXT_FILES_MAX_FILE_BYTES = 1024 * 1024;

export type ContextFileScope = "system" | "user" | "ancestor" | "cwd";
export type ContextFileSkipReason = "too-large" | "unreadable" | "outside-allowed-roots";

export type ContextFilePattern =
  | {
      readonly kind: "file";
      readonly relativePath: string;
    }
  | {
      readonly kind: "directory-glob";
      readonly directory: string;
      readonly extensions: ReadonlyArray<string>;
      readonly recursive: boolean;
    };

export type ContextFileRuleScope = "system" | "user" | "ancestors" | "nearest-ancestor" | "cwd";

export interface ContextFileRule {
  readonly scope: ContextFileRuleScope;
  /** For `user` rules: resolve relative to the user's home or the harness's config directory. */
  readonly base?: "home" | "config-dir";
  readonly pattern: ContextFilePattern;
  /** When set, only the highest-priority readable file claims the scope slot. */
  readonly slot?: "one-per-scope";
  readonly priority?: number;
  /** Empty files do not claim a `one-per-scope` slot. */
  readonly skipEmpty?: boolean;
}

export type ContextFileSizeLimit =
  | { readonly kind: "none" }
  | { readonly kind: "bytes"; readonly maxBytes: number; readonly behavior: "truncate" | "skip" }
  | { readonly kind: "unknown" };

export type ContextFilePrecedence = ReadonlyArray<ContextFileScope> | "unknown";

export interface DriverContextFilesDeclaration {
  /**
   * - `known`: paths, scopes, precedence, and size/truncation rules are confirmed in this repo.
   * - `partial`: core locations are confirmed, but some rules (such as limits or ordering) are not.
   * - `unknown`: no harness context-file loading specification is confirmed in this repo.
   */
  readonly status: "known" | "partial" | "unknown";
  readonly defaultUserConfigDir?: string;
  readonly systemRoots?: {
    readonly darwin?: ReadonlyArray<string>;
    readonly linux?: ReadonlyArray<string>;
    readonly win32?: ReadonlyArray<string>;
  };
  readonly rules: ReadonlyArray<ContextFileRule>;
  readonly precedence: ContextFilePrecedence;
  readonly sizeLimit: ContextFileSizeLimit;
}

export interface ProviderContextFilesInstanceConfig {
  readonly userConfigDir?: string | undefined;
}

export const UNKNOWN_CONTEXT_FILES_DECLARATION: DriverContextFilesDeclaration = {
  status: "unknown",
  rules: [],
  precedence: "unknown",
  sizeLimit: { kind: "unknown" },
};

export interface ResolvedContextFile {
  readonly path: string;
  readonly scope: ContextFileScope;
  readonly sizeBytes: number | null;
  readonly truncated: boolean;
  readonly skipped: boolean;
  readonly skipReason?: ContextFileSkipReason;
  readonly ruleUnknown: boolean;
}

export interface ResolvedContextFilesResult {
  readonly ruleUnknown: boolean;
  readonly truncated: boolean;
  readonly hostEntriesWithheld: boolean;
  readonly files: ReadonlyArray<ResolvedContextFile>;
}

export interface ResolveContextFilesLimits {
  readonly maxFiles?: number;
  readonly maxDirectoryEntries?: number;
  readonly maxAncestorDepth?: number;
  readonly maxGlobDepth?: number;
  readonly maxFileBytes?: number;
}

export interface ResolveContextFilesInput {
  readonly cwd: string;
  readonly projectRoot?: string | null | undefined;
  readonly homeDirectory: string;
  readonly platform: NodeJS.Platform;
  readonly declaration: DriverContextFilesDeclaration;
  readonly includeHostEntries?: boolean;
  readonly userConfigDir?: string | undefined;
  /** Overrides `declaration.systemRoots[platform]` when provided (for isolated testing). */
  readonly systemRoots?: ReadonlyArray<string> | undefined;
  readonly limits?: ResolveContextFilesLimits | undefined;
}

class ScanBudget {
  filesOpened = 0;
  directoryEntriesVisited = 0;
  readonly signal: AbortSignal;
  readonly maxFiles: number;
  readonly maxDirectoryEntries: number;

  constructor(signal: AbortSignal, maxFiles: number, maxDirectoryEntries: number) {
    this.signal = signal;
    this.maxFiles = maxFiles;
    this.maxDirectoryEntries = maxDirectoryEntries;
  }

  get exhausted() {
    return (
      this.filesOpened >= this.maxFiles || this.directoryEntriesVisited >= this.maxDirectoryEntries
    );
  }
}

const DEFAULT_SCOPE_ORDER: ReadonlyArray<ContextFileScope> = ["system", "user", "ancestor", "cwd"];

function isNodeErrno(error: unknown, codes: ReadonlyArray<string>): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

function isWithinRoot(path: Path.Path, candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function isOtherUserHome(path: Path.Path, candidate: string, realHome: string): boolean {
  const homeParent = path.dirname(realHome);
  if (homeParent === realHome) return false;
  const normalizedParent = homeParent.replaceAll("\\", "/");
  const isStandardMultiUserParent =
    normalizedParent === "/Users" ||
    normalizedParent === "/home" ||
    /^[a-zA-Z]:\/Users$/i.test(normalizedParent);
  if (!isStandardMultiUserParent) return false;
  return isWithinRoot(path, candidate, homeParent) && !isWithinRoot(path, candidate, realHome);
}

async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await NodeFSP.realpath(target);
  } catch {
    return null;
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(target);
    return true;
  } catch {
    return false;
  }
}

interface AncestorInfo {
  readonly dir: string;
  readonly depth: number;
}

interface WorkspaceWalk {
  readonly ancestors: ReadonlyArray<AncestorInfo>;
  readonly workspaceRoot: string;
  readonly hitDepthCap: boolean;
}

async function walkWorkspaceAncestors(input: {
  readonly path: Path.Path;
  readonly cwd: string;
  readonly realCwd: string;
  readonly realProjectRoot: string | null;
  readonly realHome: string;
  readonly maxAncestorDepth: number;
  readonly signal: AbortSignal;
}): Promise<WorkspaceWalk> {
  const { path, realCwd, realProjectRoot, realHome, maxAncestorDepth, signal } = input;
  const projectContainsCwd =
    realProjectRoot !== null &&
    !isOtherUserHome(path, realProjectRoot, realHome) &&
    isWithinRoot(path, realCwd, realProjectRoot);

  const walked: Array<AncestorInfo> = [];
  let current = realCwd;
  let depth = 0;
  let repoRoot: string | null = null;
  let reachedProjectRoot = false;
  let hitDepthCap = false;

  while (!signal.aborted) {
    if (isOtherUserHome(path, current, realHome)) break;
    // Never treat the user's home directory itself as a project ancestor.
    if (current === realHome && depth > 0) break;

    walked.push({ dir: current, depth });

    if (await pathExists(path.join(current, ".git"))) {
      repoRoot = current;
      break;
    }
    if (projectContainsCwd && current === realProjectRoot) {
      reachedProjectRoot = true;
      break;
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    if (depth >= maxAncestorDepth) {
      hitDepthCap = projectContainsCwd;
      break;
    }
    current = parent;
    depth += 1;
  }

  if (repoRoot !== null) {
    return { ancestors: walked, workspaceRoot: repoRoot, hitDepthCap: false };
  }
  if (reachedProjectRoot && realProjectRoot !== null) {
    return { ancestors: walked, workspaceRoot: realProjectRoot, hitDepthCap: false };
  }
  if (projectContainsCwd && realProjectRoot !== null) {
    return { ancestors: walked, workspaceRoot: realProjectRoot, hitDepthCap };
  }
  return {
    ancestors: [{ dir: realCwd, depth: 0 }],
    workspaceRoot: realCwd,
    hitDepthCap: false,
  };
}

interface CandidateRecord {
  readonly entry: ResolvedContextFile;
  readonly depth: number;
  readonly ruleIndex: number;
  readonly priority: number;
  readonly slotKey: string | null;
  readonly skipEmpty: boolean;
}

async function inspectCandidateFile(input: {
  readonly path: Path.Path;
  readonly candidatePath: string;
  readonly scope: ContextFileScope;
  readonly allowedRoots: ReadonlyArray<string>;
  readonly realHome: string;
  readonly ruleUnknown: boolean;
  readonly sizeLimit: ContextFileSizeLimit;
  readonly maxFileBytes: number;
  readonly budget: ScanBudget;
}): Promise<ResolvedContextFile | null> {
  const {
    path,
    candidatePath,
    scope,
    allowedRoots,
    realHome,
    ruleUnknown,
    sizeLimit,
    maxFileBytes,
    budget,
  } = input;

  if (budget.signal.aborted) return null;
  let linkStat: NodeFS.Stats;
  try {
    linkStat = await NodeFSP.lstat(candidatePath);
  } catch (error) {
    if (isNodeErrno(error, ["ENOENT", "ENOTDIR"])) return null;
    return {
      path: candidatePath,
      scope,
      sizeBytes: null,
      truncated: false,
      skipped: true,
      skipReason: "unreadable",
      ruleUnknown,
    };
  }

  if (budget.signal.aborted) return null;
  const isAllowed = (resolved: string) =>
    !isOtherUserHome(path, resolved, realHome) &&
    allowedRoots.some((root) => isWithinRoot(path, resolved, root));

  let realTarget: string;
  if (linkStat.isSymbolicLink()) {
    try {
      realTarget = await NodeFSP.realpath(candidatePath);
    } catch (error) {
      if (isNodeErrno(error, ["ENOENT", "ENOTDIR", "ELOOP"])) {
        try {
          if (budget.signal.aborted) return null;
          const target = await NodeFSP.readlink(candidatePath);
          const resolvedTarget = path.resolve(path.dirname(candidatePath), target);
          if (!isAllowed(resolvedTarget)) {
            return {
              path: candidatePath,
              scope,
              sizeBytes: null,
              truncated: false,
              skipped: true,
              skipReason: "outside-allowed-roots",
              ruleUnknown,
            };
          }
        } catch {
          // Fall through to unreadable/missing handling.
        }
        return null;
      }
      return {
        path: candidatePath,
        scope,
        sizeBytes: null,
        truncated: false,
        skipped: true,
        skipReason: "unreadable",
        ruleUnknown,
      };
    }
  } else {
    const resolvedParent = await realpathOrNull(path.dirname(candidatePath));
    if (resolvedParent === null) {
      return {
        path: candidatePath,
        scope,
        sizeBytes: null,
        truncated: false,
        skipped: true,
        skipReason: "unreadable",
        ruleUnknown,
      };
    }
    realTarget = path.join(resolvedParent, path.basename(candidatePath));
  }

  if (!isAllowed(realTarget)) {
    return {
      path: candidatePath,
      scope,
      sizeBytes: null,
      truncated: false,
      skipped: true,
      skipReason: "outside-allowed-roots",
      ruleUnknown,
    };
  }

  if (budget.signal.aborted) return null;
  let fileStat: NodeFS.Stats;
  try {
    fileStat = await NodeFSP.stat(realTarget);
  } catch (error) {
    if (isNodeErrno(error, ["ENOENT", "ENOTDIR"])) return null;
    return {
      path: candidatePath,
      scope,
      sizeBytes: null,
      truncated: false,
      skipped: true,
      skipReason: "unreadable",
      ruleUnknown,
    };
  }

  if (!fileStat.isFile()) return null;

  if (
    fileStat.size > maxFileBytes ||
    (sizeLimit.kind === "bytes" &&
      sizeLimit.behavior === "skip" &&
      fileStat.size > sizeLimit.maxBytes)
  ) {
    return {
      path: candidatePath,
      scope,
      sizeBytes: fileStat.size,
      truncated: false,
      skipped: true,
      skipReason: "too-large",
      ruleUnknown,
    };
  }

  if (budget.signal.aborted || budget.filesOpened >= budget.maxFiles) return null;
  budget.filesOpened += 1;
  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0);
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(realTarget, openFlags);
  } catch {
    return {
      path: candidatePath,
      scope,
      sizeBytes: fileStat.size,
      truncated: false,
      skipped: true,
      skipReason: "unreadable",
      ruleUnknown,
    };
  }

  try {
    if (budget.signal.aborted) return null;
    const openedStat = await handle.stat();
    if (!openedStat.isFile()) return null;
    if (
      openedStat.size > maxFileBytes ||
      (sizeLimit.kind === "bytes" &&
        sizeLimit.behavior === "skip" &&
        openedStat.size > sizeLimit.maxBytes)
    ) {
      return {
        path: candidatePath,
        scope,
        sizeBytes: openedStat.size,
        truncated: false,
        skipped: true,
        skipReason: "too-large",
        ruleUnknown,
      };
    }
    const truncated =
      sizeLimit.kind === "bytes" &&
      sizeLimit.behavior === "truncate" &&
      openedStat.size > sizeLimit.maxBytes;

    return {
      path: candidatePath,
      scope,
      sizeBytes: openedStat.size,
      truncated,
      skipped: false,
      ruleUnknown,
    };
  } catch {
    return {
      path: candidatePath,
      scope,
      sizeBytes: fileStat.size,
      truncated: false,
      skipped: true,
      skipReason: "unreadable",
      ruleUnknown,
    };
  } finally {
    await handle.close();
  }
}

async function scanDirectoryGlob(input: {
  readonly path: Path.Path;
  readonly directory: string;
  readonly extensions: ReadonlyArray<string>;
  readonly recursive: boolean;
  readonly scope: ContextFileScope;
  readonly allowedRoots: ReadonlyArray<string>;
  readonly realHome: string;
  readonly ruleUnknown: boolean;
  readonly sizeLimit: ContextFileSizeLimit;
  readonly maxFileBytes: number;
  readonly maxGlobDepth: number;
  readonly budget: ScanBudget;
  readonly shouldStop: () => boolean;
  readonly onFile: (entry: ResolvedContextFile) => void;
  readonly onHitCap: () => void;
}): Promise<void> {
  const {
    path,
    directory,
    extensions,
    recursive,
    scope,
    allowedRoots,
    realHome,
    ruleUnknown,
    sizeLimit,
    maxFileBytes,
    maxGlobDepth,
    budget,
    shouldStop,
    onFile,
    onHitCap,
  } = input;

  const isAllowed = (resolved: string) =>
    !isOtherUserHome(path, resolved, realHome) &&
    allowedRoots.some((root) => isWithinRoot(path, resolved, root));

  const visitedDirs = new Set<string>();
  const normalizedExts = extensions.map((ext) => ext.toLowerCase());

  const visit = async (dirPath: string, depth: number): Promise<void> => {
    if (shouldStop()) return;
    let dirLstat: NodeFS.Stats;
    try {
      dirLstat = await NodeFSP.lstat(dirPath);
    } catch (error) {
      if (isNodeErrno(error, ["ENOENT", "ENOTDIR"])) return;
      onFile({
        path: dirPath,
        scope,
        sizeBytes: null,
        truncated: false,
        skipped: true,
        skipReason: "unreadable",
        ruleUnknown,
      });
      return;
    }

    if (shouldStop()) return;
    const realDir = await realpathOrNull(dirPath);
    if (realDir === null) return;
    if (!isAllowed(realDir)) {
      onFile({
        path: dirPath,
        scope,
        sizeBytes: null,
        truncated: false,
        skipped: true,
        skipReason: "outside-allowed-roots",
        ruleUnknown,
      });
      return;
    }

    if (shouldStop()) return;
    let dirStat: NodeFS.Stats;
    try {
      dirStat = dirLstat.isSymbolicLink() ? await NodeFSP.stat(realDir) : dirLstat;
    } catch {
      return;
    }
    if (!dirStat.isDirectory()) return;
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    if (shouldStop()) return;
    let directory: NodeFS.Dir;
    try {
      directory = await NodeFSP.opendir(dirPath, { bufferSize: 1 });
    } catch {
      onFile({
        path: dirPath,
        scope,
        sizeBytes: null,
        truncated: false,
        skipped: true,
        skipReason: "unreadable",
        ruleUnknown,
      });
      return;
    }

    try {
      while (!shouldStop()) {
        const dirent = await directory.read();
        if (dirent === null || budget.signal.aborted) break;
        budget.directoryEntriesVisited += 1;
        const childPath = path.join(dirPath, dirent.name);
        if (dirent.isDirectory()) {
          if (!recursive) continue;
          if (depth >= maxGlobDepth) {
            onHitCap();
            continue;
          }
          await visit(childPath, depth + 1);
          continue;
        }

        if (dirent.isSymbolicLink()) {
          const realChild = await realpathOrNull(childPath);
          if (realChild === null || !isAllowed(realChild)) {
            onFile({
              path: childPath,
              scope,
              sizeBytes: null,
              truncated: false,
              skipped: true,
              skipReason: "outside-allowed-roots",
              ruleUnknown,
            });
            continue;
          }
          if (budget.signal.aborted) break;
          let targetStat: NodeFS.Stats | null = null;
          try {
            targetStat = await NodeFSP.stat(realChild);
          } catch {
            targetStat = null;
          }
          if (targetStat?.isDirectory()) {
            if (!recursive) continue;
            if (depth >= maxGlobDepth) {
              onHitCap();
              continue;
            }
            await visit(childPath, depth + 1);
            continue;
          }
        }

        const lowerName = dirent.name.toLowerCase();
        if (!normalizedExts.some((ext) => lowerName.endsWith(ext))) continue;

        const inspected = await inspectCandidateFile({
          path,
          candidatePath: childPath,
          scope,
          allowedRoots,
          realHome,
          ruleUnknown,
          sizeLimit,
          maxFileBytes,
          budget,
        });
        if (inspected !== null) {
          onFile(inspected);
        }
      }
    } catch {
      onFile({
        path: dirPath,
        scope,
        sizeBytes: null,
        truncated: false,
        skipped: true,
        skipReason: "unreadable",
        ruleUnknown,
      });
    } finally {
      await directory.close();
    }
  };

  await visit(directory, 0);
}

export const resolveContextFiles = Effect.fn("contextFiles.resolve")(function* (
  input: ResolveContextFilesInput,
): Effect.fn.Return<ResolvedContextFilesResult, never, Path.Path> {
  const path = yield* Path.Path;
  const maxDirectoryEntries = Math.max(
    1,
    input.limits?.maxDirectoryEntries ?? CONTEXT_FILES_MAX_DIRECTORY_ENTRIES,
  );
  const maxFiles = Math.max(1, input.limits?.maxFiles ?? CONTEXT_FILES_MAX_FILES);
  const maxAncestorDepth = Math.max(
    0,
    input.limits?.maxAncestorDepth ?? CONTEXT_FILES_MAX_ANCESTOR_DEPTH,
  );
  const maxGlobDepth = Math.max(0, input.limits?.maxGlobDepth ?? CONTEXT_FILES_MAX_GLOB_DEPTH);
  const maxFileBytes = Math.max(1, input.limits?.maxFileBytes ?? CONTEXT_FILES_MAX_FILE_BYTES);

  const ruleUnknown = input.declaration.status !== "known";
  const hostEntriesWithheld = input.includeHostEntries !== true;
  if (input.declaration.rules.length === 0) {
    return { ruleUnknown, truncated: false, hostEntriesWithheld, files: [] };
  }

  return yield* Effect.promise(async (signal): Promise<ResolvedContextFilesResult> => {
    const budget = new ScanBudget(signal, maxFiles, maxDirectoryEntries);
    const resolvedHome = path.resolve(input.homeDirectory);
    const realHome = (await realpathOrNull(resolvedHome)) ?? resolvedHome;

    if (signal.aborted) return { ruleUnknown, truncated: false, hostEntriesWithheld, files: [] };
    const resolvedCwd = path.resolve(input.cwd);
    const realCwd = await realpathOrNull(resolvedCwd);
    if (signal.aborted || realCwd === null || isOtherUserHome(path, realCwd, realHome)) {
      return { ruleUnknown, truncated: false, hostEntriesWithheld, files: [] };
    }

    const resolvedProjectRoot =
      input.projectRoot !== undefined && input.projectRoot !== null && input.projectRoot.length > 0
        ? path.resolve(input.projectRoot)
        : null;
    const realProjectRoot =
      resolvedProjectRoot === null ? null : await realpathOrNull(resolvedProjectRoot);

    const walk = await walkWorkspaceAncestors({
      path,
      cwd: resolvedCwd,
      realCwd,
      realProjectRoot,
      realHome,
      maxAncestorDepth,
      signal,
    });

    let hitCap = walk.hitDepthCap;
    const seenPaths = new Set<string>();
    const claimedSlots = new Set<string>();
    const records: Array<CandidateRecord> = [];

    const reachedLimit = () => budget.exhausted || records.length >= maxFiles;
    const shouldStop = () => signal.aborted || reachedLimit();
    const pushRecord = (record: CandidateRecord): boolean => {
      const normalized = path.resolve(record.entry.path);
      if (seenPaths.has(normalized)) return true;
      if (record.slotKey !== null && !record.entry.skipped) {
        if (record.skipEmpty && (record.entry.sizeBytes ?? 0) === 0) {
          return true;
        }
        if (claimedSlots.has(record.slotKey)) {
          return true;
        }
        claimedSlots.add(record.slotKey);
      }
      if (records.length >= maxFiles) {
        hitCap = true;
        return false;
      }
      seenPaths.add(normalized);
      records.push(record);
      return true;
    };

    const resolvedSystemRoots: ReadonlyArray<string> =
      input.systemRoots ??
      (input.platform === "darwin"
        ? (input.declaration.systemRoots?.darwin ?? [])
        : input.platform === "win32"
          ? (input.declaration.systemRoots?.win32 ?? [])
          : (input.declaration.systemRoots?.linux ?? []));

    const rawConfigDir =
      input.userConfigDir?.trim() ||
      (input.declaration.defaultUserConfigDir
        ? path.join(realHome, input.declaration.defaultUserConfigDir)
        : realHome);
    const resolvedConfigDir = path.resolve(rawConfigDir);
    const realConfigDir =
      hostEntriesWithheld || signal.aborted
        ? resolvedConfigDir
        : ((await realpathOrNull(resolvedConfigDir)) ?? resolvedConfigDir);
    const configDirAllowedRoots = isOtherUserHome(path, realConfigDir, realHome)
      ? []
      : isWithinRoot(path, realConfigDir, realHome)
        ? [realConfigDir, realHome]
        : [realConfigDir];

    const workspaceAllowedRoots = [walk.workspaceRoot];

    // Evaluate higher-priority rules first so `one-per-scope` slots resolve deterministically.
    const indexedRules = input.declaration.rules
      .map((rule, ruleIndex) => ({ rule, ruleIndex }))
      .toSorted(
        (a, b) => (b.rule.priority ?? 0) - (a.rule.priority ?? 0) || a.ruleIndex - b.ruleIndex,
      );

    for (const { rule, ruleIndex } of indexedRules) {
      if (shouldStop()) break;
      if (hostEntriesWithheld && (rule.scope === "user" || rule.scope === "system")) continue;
      const priority = rule.priority ?? 0;
      const skipEmpty = rule.skipEmpty === true;

      const targets: Array<{
        readonly baseDir: string;
        readonly scope: ContextFileScope;
        readonly depth: number;
        readonly allowedRoots: ReadonlyArray<string>;
        readonly slotKey: string | null;
      }> = [];

      if (rule.scope === "system") {
        for (const root of resolvedSystemRoots) {
          if (shouldStop()) break;
          const resolvedRoot = path.resolve(root);
          const realRoot = (await realpathOrNull(resolvedRoot)) ?? resolvedRoot;
          targets.push({
            baseDir: resolvedRoot,
            scope: "system",
            depth: -1,
            allowedRoots: [realRoot],
            slotKey: rule.slot === "one-per-scope" ? "system" : null,
          });
        }
      } else if (rule.scope === "user") {
        const useConfigDir = rule.base === "config-dir";
        targets.push({
          baseDir: useConfigDir ? resolvedConfigDir : realHome,
          scope: "user",
          depth: -1,
          allowedRoots: useConfigDir ? configDirAllowedRoots : [realHome],
          slotKey: rule.slot === "one-per-scope" ? "user" : null,
        });
      } else if (rule.scope === "cwd") {
        targets.push({
          baseDir: realCwd,
          scope: "cwd",
          depth: 0,
          allowedRoots: workspaceAllowedRoots,
          slotKey: rule.slot === "one-per-scope" ? "project:0" : null,
        });
      } else if (rule.scope === "ancestors" || rule.scope === "nearest-ancestor") {
        for (const ancestor of walk.ancestors) {
          targets.push({
            baseDir: ancestor.dir,
            scope: ancestor.depth === 0 ? "cwd" : "ancestor",
            depth: ancestor.depth,
            allowedRoots: workspaceAllowedRoots,
            slotKey: rule.slot === "one-per-scope" ? `project:${ancestor.depth}` : null,
          });
        }
      }

      for (const target of targets) {
        if (shouldStop()) break;
        if (isOtherUserHome(path, target.baseDir, realHome)) continue;
        if (target.slotKey !== null && claimedSlots.has(target.slotKey)) continue;
        if (rule.pattern.kind === "file") {
          const candidatePath = path.join(target.baseDir, rule.pattern.relativePath);
          const inspected = await inspectCandidateFile({
            path,
            candidatePath,
            scope: target.scope,
            allowedRoots: target.allowedRoots,
            realHome,
            ruleUnknown,
            sizeLimit: input.declaration.sizeLimit,
            maxFileBytes,
            budget,
          });
          if (inspected === null) continue;
          const ok = pushRecord({
            entry: inspected,
            depth: target.depth,
            ruleIndex,
            priority,
            slotKey: target.slotKey,
            skipEmpty,
          });
          if (!ok) break;
          if (rule.scope === "nearest-ancestor" && !inspected.skipped) {
            break;
          }
        } else {
          const globDir = path.join(target.baseDir, rule.pattern.directory);
          let matchedNonSkipped = false;
          await scanDirectoryGlob({
            path,
            directory: globDir,
            extensions: rule.pattern.extensions,
            recursive: rule.pattern.recursive,
            scope: target.scope,
            allowedRoots: target.allowedRoots,
            realHome,
            ruleUnknown,
            sizeLimit: input.declaration.sizeLimit,
            maxFileBytes,
            maxGlobDepth,
            budget,
            shouldStop,
            onFile: (entry) => {
              if (!entry.skipped) matchedNonSkipped = true;
              pushRecord({
                entry,
                depth: target.depth,
                ruleIndex,
                priority,
                slotKey: target.slotKey,
                skipEmpty,
              });
            },
            onHitCap: () => {
              hitCap = true;
            },
          });
          if (rule.scope === "nearest-ancestor" && matchedNonSkipped) {
            break;
          }
        }
      }
    }

    const precedenceOrder =
      input.declaration.precedence === "unknown"
        ? DEFAULT_SCOPE_ORDER
        : input.declaration.precedence;
    const scopeRank = (scope: ContextFileScope): number => {
      const idx = precedenceOrder.indexOf(scope);
      return idx === -1 ? precedenceOrder.length : idx;
    };

    records.sort((a, b) => {
      const rankDiff = scopeRank(a.entry.scope) - scopeRank(b.entry.scope);
      if (rankDiff !== 0) return rankDiff;
      // Farthest ancestor first so files closer to cwd appear later (higher precedence).
      if (a.entry.scope === "ancestor" && b.entry.scope === "ancestor") {
        const depthDiff = b.depth - a.depth;
        if (depthDiff !== 0) return depthDiff;
      }
      if (a.ruleIndex !== b.ruleIndex) return a.ruleIndex - b.ruleIndex;
      return a.entry.path.localeCompare(b.entry.path);
    });

    return {
      ruleUnknown,
      truncated: hitCap || reachedLimit(),
      hostEntriesWithheld,
      files: records.map(({ entry }) =>
        isWithinRoot(path, entry.path, realHome)
          ? { ...entry, path: `~/${path.relative(realHome, entry.path).split(path.sep).join("/")}` }
          : entry,
      ),
    };
  });
});
