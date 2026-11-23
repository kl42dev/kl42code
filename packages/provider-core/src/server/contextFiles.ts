import type { ThreadContextFileApplicability } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import {
  ContextFilePaths,
  ContextPathBlocked,
  isContextPathBlocked,
  isWithinRoot,
  type ContextFilePath,
  type ContextFileRoot,
  type ContextPathFailure,
} from "./contextFilePaths.ts";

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

export type ContextFileRuleScope =
  | "system"
  | "user"
  | "ancestors"
  | "nearest-nonempty-directory"
  | "cwd";

export interface ContextFileRule {
  readonly scope: ContextFileRuleScope;
  /** For `user` rules: resolve relative to the user's home or the harness's config directory. */
  readonly base?: "home" | "config-dir";
  readonly pattern: ContextFilePattern;
  readonly applicability?: ThreadContextFileApplicability;
  readonly excludeDotDirectories?: boolean;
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
  /** The shared source of same-name rule links materialized in a provider's shadow home. */
  readonly sharedUserConfigDir?: string | undefined;
}

export const UNKNOWN_CONTEXT_FILES_DECLARATION: DriverContextFilesDeclaration = {
  status: "unknown",
  rules: [],
  precedence: "unknown",
  sizeLimit: { kind: "unknown" },
};

export function contextFileRuleNames(
  declaration: DriverContextFilesDeclaration,
): ReadonlyArray<string> {
  return Array.from(
    new Set(
      declaration.rules.flatMap(({ pattern }) =>
        pattern.kind === "file"
          ? [pattern.relativePath]
          : pattern.extensions.map(
              (extension) => `${pattern.directory}/${pattern.recursive ? "**/" : ""}*${extension}`,
            ),
      ),
    ),
  );
}

export interface ResolvedContextFile {
  readonly path: string;
  readonly scope: ContextFileScope;
  readonly sizeBytes: number | null;
  readonly applicability: ThreadContextFileApplicability;
  readonly truncated: boolean;
  readonly skipped: boolean;
  readonly skipReason?: ContextFileSkipReason;
  readonly ruleUnknown: boolean;
}

export interface ResolvedContextFilesResult {
  readonly ruleUnknown: boolean;
  readonly unavailableReason?: "unsupported-platform" | "blocked";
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

export interface ResolveContextFilesInput extends ProviderContextFilesInstanceConfig {
  readonly cwd: string;
  readonly projectRoot?: string | null | undefined;
  readonly homeDirectory: string;
  readonly platform: NodeJS.Platform;
  readonly declaration: DriverContextFilesDeclaration;
  readonly includeHostEntries?: boolean;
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

interface AncestorInfo {
  readonly dir: string;
  readonly depth: number;
}

interface WorkspaceWalk {
  readonly ancestors: ReadonlyArray<AncestorInfo>;
  readonly workspaceRoot: ContextFileRoot;
  readonly hitDepthCap: boolean;
}

function workspaceBase(path: Path.Path, cwd: string, projectRoot: string | null): string {
  return projectRoot !== null && isWithinRoot(path, cwd, projectRoot) ? projectRoot : cwd;
}

async function walkWorkspaceAncestors(input: {
  readonly path: Path.Path;
  readonly cwd: string;
  readonly fallbackRoot: ContextFileRoot;
  readonly home: ContextFileRoot;
  readonly files: ContextFilePaths;
  readonly maxAncestorDepth: number;
  readonly signal: AbortSignal;
}): Promise<WorkspaceWalk> {
  const { path, cwd, fallbackRoot, home, files, maxAncestorDepth, signal } = input;
  const walked: Array<AncestorInfo> = [];
  let current = cwd;
  let physical = path.join(fallbackRoot.path, path.relative(fallbackRoot.requested, cwd));
  let hitDepthCap = false;

  for (let depth = 0; !signal.aborted; depth += 1) {
    walked.push({ dir: current, depth });

    const root = { requested: current, path: physical };
    const git = await files.find(path.join(current, ".git"), [root]);
    if (typeof git !== "string" && (git.stat.isDirectory() || git.stat.isFile())) {
      return { ancestors: walked, workspaceRoot: root, hitDepthCap: false };
    }

    const parent = path.dirname(current);
    const physicalParent = path.dirname(physical);
    if (
      parent === current ||
      physicalParent === physical ||
      parent === home.requested ||
      physicalParent === home.path ||
      (parent === path.parse(parent).root && parent !== physicalParent)
    )
      break;
    if (depth >= maxAncestorDepth) {
      hitDepthCap = true;
      break;
    }
    current = parent;
    physical = physicalParent;
  }

  return {
    ancestors: walked.filter(({ dir }) => isWithinRoot(path, dir, fallbackRoot.requested)),
    workspaceRoot: fallbackRoot,
    hitDepthCap,
  };
}

interface CandidateRecord {
  readonly entry: ResolvedContextFile;
  readonly depth: number;
  readonly ruleIndex: number;
  readonly slotKey: string | null;
  readonly skipEmpty: boolean;
}

function skippedFile(
  scan: ContextScan,
  path: string,
  scope: ContextFileScope,
  skipReason: ContextFileSkipReason,
  sizeBytes: number | null = null,
): ResolvedContextFile {
  return {
    path,
    scope,
    ruleUnknown: scan.ruleUnknown,
    applicability: scan.applicability,
    sizeBytes,
    truncated: false,
    skipped: true,
    skipReason,
  };
}

interface ContextScan {
  readonly files: ContextFilePaths;
  readonly budget: ScanBudget;
  readonly ruleUnknown: boolean;
  readonly applicability: ThreadContextFileApplicability;
  readonly sizeLimit: ContextFileSizeLimit;
  readonly maxFileBytes: number;
}

async function inspectCandidateFile(
  scan: ContextScan,
  entry: ContextFilePath | ContextPathFailure,
  candidatePath: string,
  scope: ContextFileScope,
): Promise<ResolvedContextFile | null> {
  const { files, budget, ruleUnknown, applicability, sizeLimit, maxFileBytes } = scan;
  if (budget.signal.aborted || entry === "missing") return null;
  if (typeof entry === "string") return skippedFile(scan, candidatePath, scope, entry);
  if (!entry.stat.isFile() || budget.filesOpened >= budget.maxFiles) return null;

  budget.filesOpened += 1;
  const stat = await files.readFileStat(entry);
  if (budget.signal.aborted) return null;
  if (stat === null) return skippedFile(scan, candidatePath, scope, "unreadable");
  const sizeBytes = Number(stat.size);
  if (
    sizeBytes > maxFileBytes ||
    (sizeLimit.kind === "bytes" && sizeLimit.behavior === "skip" && sizeBytes > sizeLimit.maxBytes)
  ) {
    return skippedFile(scan, candidatePath, scope, "too-large", sizeBytes);
  }
  return {
    path: candidatePath,
    scope,
    sizeBytes,
    applicability,
    truncated:
      sizeLimit.kind === "bytes" &&
      sizeLimit.behavior === "truncate" &&
      sizeBytes > sizeLimit.maxBytes,
    skipped: false,
    ruleUnknown,
  };
}

async function fileInNonemptyDirectory(
  scan: ContextScan,
  directory: string,
  filename: string,
  allowedRoots: ReadonlyArray<ContextFileRoot>,
): Promise<ContextFilePath | ContextPathFailure | undefined> {
  const { files, budget } = scan;
  const parent = await files.find(directory, allowedRoots);
  if (parent === "missing") return undefined;
  if (typeof parent === "string") return parent;
  if (!parent.stat.isDirectory()) return undefined;

  try {
    return await files.readDirectory(parent, allowedRoots, async (stream, lookup) => {
      if (budget.signal.aborted || (await stream.read()) === null) return undefined;
      budget.directoryEntriesVisited += 1;
      return lookup(filename);
    });
  } catch (error) {
    if (isContextPathBlocked(error)) throw error;
    return "unreadable";
  }
}

async function scanDirectoryGlob(input: {
  readonly path: Path.Path;
  readonly directory: string;
  readonly extensions: ReadonlyArray<string>;
  readonly recursive: boolean;
  readonly scope: ContextFileScope;
  readonly allowedRoots: ReadonlyArray<ContextFileRoot>;
  readonly scan: ContextScan;
  readonly maxGlobDepth: number;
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
    scan,
    maxGlobDepth,
    shouldStop,
    onFile,
    onHitCap,
  } = input;
  const { files, budget } = scan;
  const visitedDirs = new Set<string>();
  const normalizedExts = extensions.map((ext) => ext.toLowerCase());

  const visit = async (
    directory: ContextFilePath,
    dirPath: string,
    depth: number,
  ): Promise<void> => {
    if (shouldStop() || visitedDirs.has(directory.path)) return;
    visitedDirs.add(directory.path);

    try {
      await files.readDirectory(directory, allowedRoots, async (stream, lookup) => {
        while (!shouldStop()) {
          const dirent = await stream.read();
          if (dirent === null || budget.signal.aborted) break;
          budget.directoryEntriesVisited += 1;

          const name = dirent.name;
          const matches = normalizedExts.some((ext) => name.toLowerCase().endsWith(ext));
          if (!matches && (!recursive || !(dirent.isDirectory() || dirent.isSymbolicLink()))) {
            continue;
          }
          const childPath = path.join(dirPath, name);
          const child = await lookup(name);
          if (child === "missing") throw new ContextPathBlocked();
          if (typeof child !== "string" && child.stat.isDirectory()) {
            if (!recursive) continue;
            if (depth >= maxGlobDepth) {
              onHitCap();
            } else {
              await visit(child, childPath, depth + 1);
            }
          } else if (matches) {
            const entry = await inspectCandidateFile(scan, child, childPath, scope);
            if (entry !== null) onFile(entry);
          }
        }
      });
    } catch (error) {
      if (isContextPathBlocked(error)) throw error;
      if (!shouldStop()) onFile(skippedFile(scan, dirPath, scope, "unreadable"));
    }
  };

  const root = await files.find(directory, allowedRoots);
  if (typeof root !== "string") {
    if (root.stat.isDirectory()) await visit(root, directory, 0);
  } else if (root !== "missing" && !shouldStop()) {
    onFile(skippedFile(scan, directory, scope, root));
  }
}

export const isContextFilesWorkspaceDirectory = Effect.fn("contextFiles.isWorkspaceDirectory")(
  function* (directory: string, projectRoot: string | null) {
    const path = yield* Path.Path;
    return yield* Effect.promise(async (signal) => {
      const files = new ContextFilePaths(path, signal);
      const cwd = path.resolve(directory);
      const root = await files.root(
        workspaceBase(path, cwd, projectRoot && path.resolve(projectRoot)),
      );
      return files.isWorkspaceDirectory(cwd, root);
    });
  },
);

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
  const empty = { ruleUnknown, truncated: false, hostEntriesWithheld, files: [] };
  const blocked = { ...empty, ruleUnknown: true, unavailableReason: "blocked" as const };
  if (input.declaration.rules.length === 0) return empty;
  const descriptorRelative = input.platform === "linux";
  // Only sessions with filesystem read may list context files without descriptor-relative lookups.
  if (!descriptorRelative && hostEntriesWithheld) {
    return { ...empty, ruleUnknown: true, unavailableReason: "unsupported-platform" };
  }

  return yield* Effect.promise(async (signal): Promise<ResolvedContextFilesResult> => {
    const budget = new ScanBudget(signal, maxFiles, maxDirectoryEntries);
    const files = new ContextFilePaths(path, signal, descriptorRelative);
    const home = path.resolve(input.homeDirectory);
    const cwd = path.resolve(input.cwd);
    const projectRoot = input.projectRoot ? path.resolve(input.projectRoot) : null;
    const fallbackRoot = await files.root(workspaceBase(path, cwd, projectRoot));
    if (!(await files.isWorkspaceDirectory(cwd, fallbackRoot)) || signal.aborted) return blocked;
    const homeRoot = await files.root(home);

    const walk = await walkWorkspaceAncestors({
      path,
      cwd,
      fallbackRoot,
      home: homeRoot,
      files,
      maxAncestorDepth,
      signal,
    });

    let hitCap = walk.hitDepthCap;
    const seenPaths = new Set<string>();
    const claimedSlots = new Set<string>();
    const records: Array<CandidateRecord> = [];

    const reachedLimit = () => budget.exhausted || records.length >= maxFiles;
    const shouldStop = () => signal.aborted || reachedLimit();
    const pushRecord = (record: CandidateRecord): void => {
      const normalized = path.resolve(record.entry.path);
      if (seenPaths.has(normalized)) return;
      if (record.slotKey !== null && !record.entry.skipped) {
        if (record.skipEmpty && (record.entry.sizeBytes ?? 0) === 0) {
          return;
        }
        if (claimedSlots.has(record.slotKey)) {
          return;
        }
        claimedSlots.add(record.slotKey);
      }
      if (records.length >= maxFiles) {
        hitCap = true;
        return;
      }
      seenPaths.add(normalized);
      records.push(record);
    };

    const resolvedSystemRoots: ReadonlyArray<string> =
      input.systemRoots ??
      (input.platform === "darwin"
        ? (input.declaration.systemRoots?.darwin ?? [])
        : input.platform === "win32"
          ? (input.declaration.systemRoots?.win32 ?? [])
          : (input.declaration.systemRoots?.linux ?? []));

    const defaultConfigDir = path.resolve(home, input.declaration.defaultUserConfigDir ?? ".");
    const configDir = path.resolve(input.userConfigDir?.trim() || defaultConfigDir);
    const sharedConfigDir = input.sharedUserConfigDir
      ? path.resolve(input.sharedUserConfigDir)
      : null;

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
      const scan: ContextScan = {
        files,
        budget,
        ruleUnknown,
        applicability: rule.applicability ?? "expected",
        sizeLimit: input.declaration.sizeLimit,
        maxFileBytes,
      };
      const skipEmpty = rule.skipEmpty === true;

      const targets: Array<{
        readonly baseDir: string;
        readonly scope: ContextFileScope;
        readonly depth: number;
        readonly allowedRoots: ReadonlyArray<ContextFileRoot>;
        readonly slotKey: string | null;
      }> = [];

      if (rule.scope === "system") {
        for (const root of resolvedSystemRoots) {
          if (shouldStop()) break;
          const resolvedRoot = path.resolve(root);
          targets.push({
            baseDir: resolvedRoot,
            scope: "system",
            depth: -1,
            allowedRoots: [await files.root(resolvedRoot)],
            slotKey: rule.slot === "one-per-scope" ? "system" : null,
          });
        }
      } else if (rule.scope === "user") {
        const useConfigDir = rule.base === "config-dir";
        targets.push({
          baseDir: useConfigDir ? configDir : home,
          scope: "user",
          depth: -1,
          allowedRoots: [
            await files.root(useConfigDir && configDir !== defaultConfigDir ? configDir : home),
          ],
          slotKey: rule.slot === "one-per-scope" ? "user" : null,
        });
      } else if (rule.scope === "cwd") {
        targets.push({
          baseDir: cwd,
          scope: "cwd",
          depth: 0,
          allowedRoots: workspaceAllowedRoots,
          slotKey: rule.slot === "one-per-scope" ? "project:0" : null,
        });
      } else {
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
        if (target.slotKey !== null && claimedSlots.has(target.slotKey)) continue;
        if (rule.excludeDotDirectories && path.basename(target.baseDir).startsWith(".")) continue;
        if (rule.pattern.kind === "file") {
          const candidatePath = path.join(target.baseDir, rule.pattern.relativePath);
          const nearestDirectory = rule.scope === "nearest-nonempty-directory";
          if (nearestDirectory && (target.baseDir === home || target.baseDir === homeRoot.path))
            continue;
          const projectedFile =
            target.scope === "user" && rule.base === "config-dir" && sharedConfigDir !== null
              ? {
                  root: await files.root(sharedConfigDir),
                  path: path.join(sharedConfigDir, rule.pattern.relativePath),
                }
              : undefined;
          const candidate = nearestDirectory
            ? await fileInNonemptyDirectory(
                scan,
                path.dirname(candidatePath),
                path.basename(candidatePath),
                target.allowedRoots,
              )
            : await files.find(candidatePath, target.allowedRoots, projectedFile);
          if (candidate === undefined) continue;
          const inspected = await inspectCandidateFile(
            scan,
            candidate,
            candidatePath,
            target.scope,
          );
          if (inspected !== null) {
            pushRecord({
              entry: inspected,
              depth: target.depth,
              ruleIndex,
              slotKey: target.slotKey,
              skipEmpty,
            });
          }
          if (nearestDirectory) break;
        } else {
          const globDir = path.join(target.baseDir, rule.pattern.directory);
          await scanDirectoryGlob({
            path,
            directory: globDir,
            extensions: rule.pattern.extensions,
            recursive: rule.pattern.recursive,
            scope: target.scope,
            allowedRoots: target.allowedRoots,
            scan,
            maxGlobDepth,
            shouldStop,
            onFile: (entry) => {
              pushRecord({
                entry,
                depth: target.depth,
                ruleIndex,
                slotKey: target.slotKey,
                skipEmpty,
              });
            },
            onHitCap: () => {
              hitCap = true;
            },
          });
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
      files: records.map(({ entry }) => {
        const homePath = isWithinRoot(path, entry.path, home) ? home : homeRoot.path;
        return isWithinRoot(path, entry.path, homePath)
          ? { ...entry, path: `~/${path.relative(homePath, entry.path).split(path.sep).join("/")}` }
          : entry;
      }),
    };
  }).pipe(
    Effect.catchDefect((error) =>
      isContextPathBlocked(error) ? Effect.succeed(blocked) : Effect.die(error),
    ),
  );
});
