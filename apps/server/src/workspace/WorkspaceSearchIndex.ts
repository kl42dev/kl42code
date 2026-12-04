// @effect-diagnostics nodeBuiltinImport:off - readdir with file types avoids an lstat per child
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";

import type {
  DirItem,
  FileItem,
  FileFinder as FileFinderType,
  GrepCursor,
  MixedItem,
  Result,
  WatchEvent,
  WatchUnsubscribe,
} from "@ff-labs/fff-node";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type {
  ProjectEntry,
  ProjectEntryKind,
  ProjectListEntriesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PROJECT_FAVICON_EXTENSIONS, isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import { scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

import {
  makeServerInternalPathGuardForConfig,
  type ServerInternalPathGuard,
} from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { type IgnoreDecision, type IgnoreFile, parseIgnoreFile } from "./IgnorePatterns.ts";
import { nativeRealPath } from "./resolvedPaths.ts";

// fff-node's native library stays external; single-executables require disk packages instead of importing them.
const requireForFff = NodeModule.createRequire(import.meta.url);
const { FileFinder } = requireForFff("@ff-labs/fff-node") as typeof import("@ff-labs/fff-node");

// A glob intersects existing extension constraints; fff ORs bare `*.ext` constraints together.
const IMAGE_SEARCH_CONSTRAINT = `**/*.{${PROJECT_FAVICON_EXTENSIONS.map((extension) =>
  extension.slice(1).replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`),
).join(",")}}`;

// fff 0.11 disables filename fallback above this match count per base/overflow segment.
const FFF_FILENAME_FALLBACK_MAX_MATCHES = 15_000;

const WORKSPACE_INDEX_MAX_ENTRIES = 25_000;
const FALLBACK_SEARCH_MAX_VISITED = 250_000;
const WORKSPACE_INDEX_PAGE_SIZE = WORKSPACE_INDEX_MAX_ENTRIES + 2;
const WORKSPACE_INDEX_SCAN_TIMEOUT = "15 seconds";
const WORKSPACE_INDEX_SCAN_TIMEOUT_MS = 15_000;
export const WORKSPACE_INDEX_IDLE_TTL = "15 minutes";
const CONTENT_SEARCH_TIME_BUDGET_MS = 250;
const CONTENT_SEARCH_MAX_MATCHES_PER_FILE = 100;
const GIT_GREP_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
// fff's lineContent cap; matches past it are reported without ranges.
const CONTENT_LINE_MAX_LENGTH = 512;
const SYMLINK_SCAN_CONCURRENCY = 16;
// A scan no watcher can invalidate is reused this long, so typing does not rescan every folder.
const UNWATCHED_SYMLINK_SCAN_TTL_MS = 2_000;
// A rescan that outlasts this leaves the read on the previous scan.
const SYMLINK_RESCAN_WAIT = "5 millis";
// Each page is a synchronous native call; small pages let searches run between them.
const SYMLINK_DIRECTORY_PAGE_SIZE = 1_000;

export class WorkspaceSearchIndexCreateFailed extends Schema.TaggedError<WorkspaceSearchIndexCreateFailed>()(
  "WorkspaceSearchIndexCreateFailed",
  {
    cwd: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to create the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexScanTimedOut extends Schema.TaggedError<WorkspaceSearchIndexScanTimedOut>()(
  "WorkspaceSearchIndexScanTimedOut",
  {
    cwd: Schema.String,
    timeout: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace search index for '${this.cwd}' did not finish scanning within ${this.timeout}`;
  }
}

export class WorkspaceSearchIndexSearchFailed extends Schema.TaggedError<WorkspaceSearchIndexSearchFailed>()(
  "WorkspaceSearchIndexSearchFailed",
  {
    cwd: Schema.String,
    queryLength: Schema.Number,
    pageSize: Schema.Number,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Workspace search failed for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexRefreshFailed extends Schema.TaggedError<WorkspaceSearchIndexRefreshFailed>()(
  "WorkspaceSearchIndexRefreshFailed",
  {
    cwd: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to refresh the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndexDestroyFailed extends Schema.TaggedError<WorkspaceSearchIndexDestroyFailed>()(
  "WorkspaceSearchIndexDestroyFailed",
  {
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to destroy the workspace search index for '${this.cwd}'.`;
  }
}

export class WorkspaceSearchIndex extends Context.Service<
  WorkspaceSearchIndex,
  {
    readonly list: () => Effect.Effect<ProjectListEntriesResult, WorkspaceSearchIndexSearchFailed>;
    readonly search: (
      query: string,
      limit: number,
      kind?: ProjectEntryKind,
      imageOnly?: boolean,
    ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceSearchIndexSearchFailed>;
    readonly searchContents: (
      input: Omit<ProjectSearchContentsInput, "cwd">,
    ) => Effect.Effect<
      ProjectSearchContentsResult,
      WorkspaceSearchIndexScanTimedOut | WorkspaceSearchIndexSearchFailed
    >;
    readonly refresh: () => Effect.Effect<void, WorkspaceSearchIndexRefreshFailed>;
  }
>()("t3/workspace/WorkspaceSearchIndex") {}

// Only the host separator becomes `/`: on POSIX `\` is a file name character.
function toPosixPath(input: string, hostIsWindows: boolean): string {
  return hostIsWindows ? input.replaceAll("\\", "/") : input;
}

function trimDirectorySeparator(input: string): string {
  return input.endsWith("/") ? input.slice(0, -1) : input;
}

function parentPathOf(input: string): string | undefined {
  const separatorIndex = input.lastIndexOf("/");
  return separatorIndex === -1 ? undefined : input.slice(0, separatorIndex);
}

function toProjectEntry(item: MixedItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.item.relativePath, hostIsWindows));
  if (!normalizedPath) {
    return null;
  }

  return {
    path: normalizedPath,
    kind: item.type,
  };
}

function toFileEntry(item: FileItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.relativePath, hostIsWindows));
  return normalizedPath ? { path: normalizedPath, kind: "file" } : null;
}

function toDirectoryEntry(item: DirItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.relativePath, hostIsWindows));
  return normalizedPath ? { path: normalizedPath, kind: "directory" } : null;
}

function isLoneFuzzyPath(query: string): boolean {
  const trimmed = query.trim();
  return (
    !/\s/u.test(trimmed) &&
    (trimmed.startsWith("/") || (trimmed.endsWith("/") && !/^[*!\\]/u.test(trimmed)))
  );
}

type SearchPage<I> = { readonly items: ReadonlyArray<I>; readonly totalMatched: number };

function mapFileSearchResult(
  result: SearchPage<FileItem>,
  limit: number,
  hostIsWindows: boolean,
  imageOnly = false,
): ProjectSearchEntriesResult {
  const entries = result.items.flatMap((item) => {
    const entry = toFileEntry(item, hostIsWindows);
    return entry && (!imageOnly || isProjectFaviconPath(entry.path)) ? [entry] : [];
  });
  return {
    entries: entries.slice(0, limit),
    truncated: entries.length > limit || result.totalMatched > result.items.length,
  };
}

function mapDirectorySearchResult(
  result: SearchPage<DirItem>,
  limit: number,
  hostIsWindows: boolean,
): ProjectSearchEntriesResult {
  const entries = result.items.flatMap((item) => {
    const entry = toDirectoryEntry(item, hostIsWindows);
    return entry ? [entry] : [];
  });
  const rootDirectoryCount = result.items.some((item) => item.relativePath.length === 0) ? 1 : 0;
  return {
    entries: entries.slice(0, limit),
    truncated: result.totalMatched - rootDirectoryCount > limit,
  };
}

function mapMixedSearchResult(
  result: SearchPage<MixedItem>,
  limit: number,
  hostIsWindows: boolean,
): { readonly entries: ProjectEntry[]; readonly truncated: boolean } {
  const entries: ProjectEntry[] = [];
  for (const item of result.items) {
    const entry = toProjectEntry(item, hostIsWindows);
    if (entry) {
      entries.push(entry);
    }
    if (entries.length >= limit) {
      break;
    }
  }

  const rootDirectoryCount = result.items.some(
    (item) => item.type === "directory" && item.item.relativePath.length === 0,
  )
    ? 1
    : 0;
  return {
    entries,
    truncated: result.totalMatched - rootDirectoryCount > limit,
  };
}

const WORD_CHARACTER = /[\p{Letter}\p{Mark}\p{Number}_]/u;

function codePointAt(line: string, index: number): string | undefined {
  const codePoint = line.codePointAt(index);
  return codePoint === undefined ? undefined : String.fromCodePoint(codePoint);
}

function codePointBefore(line: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const previousCodeUnit = line.charCodeAt(index - 1);
  const previousIndex =
    previousCodeUnit >= 0xdc00 && previousCodeUnit <= 0xdfff ? index - 2 : index - 1;
  return codePointAt(line, previousIndex);
}

function buildContentSearchQuery(input: Omit<ProjectSearchContentsInput, "cwd">): {
  readonly searchQuery: string;
  readonly regexMode: boolean;
} {
  if (input.caseSensitive) {
    return { searchQuery: input.query, regexMode: input.useRegex };
  }
  return input.useRegex
    ? { searchQuery: `(?i)${input.query}`, regexMode: true }
    : { searchQuery: input.query.toLowerCase(), regexMode: false };
}

const ASCII_WORD = /^\w+$/;

// A whole-word search for an ASCII word asks fff for the word itself, so substring hits are dropped
// natively instead of filling pages with lines the JS check then discards. `-u` keeps `\b` and `i`
// to ASCII: plain search does not fold `ſ` or `K`, and any non-ASCII neighbour stays a candidate.
function buildWholeWordPattern(query: string, caseSensitive: boolean): string {
  return `(?${caseSensitive ? "" : "i"}-u)\\b${query}\\b`;
}

// fff's ranges for that pattern are not used: the JS word check decides, on every hit in the line.
function findWordRanges(
  line: string,
  word: string,
  caseSensitive: boolean,
): Array<{ readonly start: number; readonly end: number }> {
  // No `u` flag: with it, `i` would fold `ſ` and `K` onto ASCII letters.
  return Array.from(line.matchAll(new RegExp(word, caseSensitive ? "g" : "gi")), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

function mapContentMatchRanges(
  line: string,
  byteRanges: ReadonlyArray<readonly [number, number]>,
): Array<{ readonly start: number; readonly end: number }> {
  const lineBytes = Buffer.from(line);
  const toStringIndex = (byteOffset: number) => lineBytes.subarray(0, byteOffset).toString().length;
  return byteRanges.map(([startByte, endByte]) => ({
    start: toStringIndex(startByte),
    end: toStringIndex(endByte),
  }));
}

function escapeRegExp(input: string): string {
  return input.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

// Git before 2.55 reports wrong `--column` values for every match after a line's first, so
// later matches are found by their text, searching on from the end of the previous one.
function locateRegexMatches(
  line: string,
  matches: { readonly column: number; readonly texts: ReadonlyArray<string> } | undefined,
): Array<readonly [number, number]> {
  if (!matches) return [];
  const lineBytes = Buffer.from(line);
  const ranges: Array<readonly [number, number]> = [];
  let start = matches.column - 1;
  for (const text of matches.texts) {
    const textBytes = Buffer.from(text);
    if (ranges.length > 0) start = lineBytes.indexOf(textBytes, ranges.at(-1)![1]);
    if (start < 0) break;
    ranges.push([start, start + textBytes.length]);
  }
  return ranges;
}

// `git grep -z` records: NUL-separated fields, one record per line; a truncated last line is dropped.
function parseGitGrepRecords(
  stdout: string,
  fieldCount: number,
  truncated: boolean,
): Array<Array<string>> {
  const lines = stdout.split("\n");
  if (truncated || lines.at(-1) === "") lines.pop();
  const records: Array<Array<string>> = [];
  for (const line of lines) {
    const fields = line.split("\0");
    if (fields.length < fieldCount) continue;
    // Only the last field (the line or match text) can contain NUL bytes.
    records.push([...fields.slice(0, fieldCount - 1), fields.slice(fieldCount - 1).join("\0")]);
  }
  return records;
}

// Post-filter whole words: consuming boundary regexes swallow adjacent separators and widen ranges; \b misses punctuation edges.
function isWholeWordRange(
  line: string,
  range: { readonly start: number; readonly end: number },
): boolean {
  if (range.end <= range.start) return false;
  const isWord = (character: string | undefined) =>
    character !== undefined && WORD_CHARACTER.test(character);
  const leftIsBoundary =
    range.start === 0 ||
    !isWord(codePointBefore(line, range.start)) ||
    !isWord(codePointAt(line, range.start));
  const rightIsBoundary =
    range.end >= line.length ||
    !isWord(codePointAt(line, range.end)) ||
    !isWord(codePointBefore(line, range.end));
  return leftIsBoundary && rightIsBoundary;
}

function withDirectoryAncestors(entries: ReadonlyArray<ProjectEntry>): ProjectEntry[] {
  const entryByPath = new Map(entries.map((entry) => [entry.path, entry]));
  for (const entry of entries) {
    let parentPath = parentPathOf(entry.path);
    while (parentPath) {
      if (!entryByPath.has(parentPath)) {
        entryByPath.set(parentPath, { path: parentPath, kind: "directory" });
      }
      parentPath = parentPathOf(parentPath);
    }
  }
  return [...entryByPath.values()];
}

interface ScannedDirectory {
  readonly directory: string;
  readonly links: ReadonlyArray<ProjectEntry>;
  /** Every symlink in the folder, including ones dropped for leaving the workspace. */
  readonly linkPaths: ReadonlyArray<string>;
  /** A nested repository (or the workspace's own), whose ignore rules own what is below it. */
  readonly isRepository: boolean;
  readonly ignoreFile: string | undefined;
}

const joinEntryPath = (directory: string, name: string) =>
  directory ? `${directory}/${name}` : name;

/**
 * fff skips symlinks, and `followSymlinks` drops file links, dedupes folder links, and walks out
 * of the workspace. So links are read from the folders fff already indexed (ignore rules applied),
 * without descending into them, and kept only when they resolve inside the workspace.
 */
const scanDirectory = Effect.fn("WorkspaceSearchIndex.scanDirectory")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  root: string,
  directory: string,
  internalPathGuard: ServerInternalPathGuard | undefined,
) {
  const canonicalDir = directory === "" ? root : path.join(root, directory);
  if (internalPathGuard !== undefined && internalPathGuard.isProtectedCanonicalPath(canonicalDir)) {
    return {
      directory,
      links: [],
      linkPaths: [],
      isRepository: false,
      ignoreFile: undefined,
    } satisfies ScannedDirectory;
  }
  // Effect's readDirectory returns bare names; one lstat per child would cost far more.
  const children = yield* Effect.promise(() =>
    NodeFSP.readdir(path.join(cwd, directory), { withFileTypes: true }).catch(() => []),
  );
  const links: ProjectEntry[] = [];
  const linkPaths: string[] = [];
  let isRepository = false;
  let ignoreFile: string | undefined;
  for (const child of children) {
    if (
      internalPathGuard !== undefined &&
      internalPathGuard.isProtectedCanonicalPath(path.join(canonicalDir, child.name))
    ) {
      continue;
    }
    if (child.name === ".git") isRepository = true;
    if (child.name === ".ignore" && child.isFile()) {
      ignoreFile = yield* fileSystem
        .readFileString(path.join(cwd, directory, child.name))
        .pipe(Effect.orElseSucceed(() => undefined));
    }
    if (!child.isSymbolicLink()) continue;
    const entryPath = joinEntryPath(directory, child.name);
    linkPaths.push(entryPath);
    const absolutePath = path.join(cwd, entryPath);
    const target = yield* Effect.all([
      nativeRealPath(absolutePath),
      fileSystem.stat(absolutePath),
    ]).pipe(Effect.orElseSucceed(() => undefined));
    if (!target) continue;
    if (internalPathGuard !== undefined && internalPathGuard.isProtectedCanonicalPath(target[0])) {
      continue;
    }
    const relative = path.relative(root, target[0]);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      relative.split(path.sep).includes(".git") ||
      (target[1].type !== "Directory" && target[1].type !== "File")
    ) {
      continue;
    }
    links.push({ path: entryPath, kind: target[1].type === "Directory" ? "directory" : "file" });
  }
  return { directory, links, linkPaths, isRepository, ignoreFile } satisfies ScannedDirectory;
});

/** Whether `entryPath` is `directory` itself or below it. */
const isWithin = (entryPath: string, directory: string) =>
  directory === "" || entryPath.startsWith(`${directory}/`);

/**
 * fff reads `.ignore` files alongside git's rules, and like ripgrep the nearest one that matches
 * decides, ahead of any `.gitignore`. `ignoreFiles` is ordered deepest folder first.
 */
function decideByIgnoreFiles(
  entry: ProjectEntry,
  ignoreFiles: ReadonlyArray<{ readonly directory: string; readonly file: IgnoreFile }>,
): IgnoreDecision | undefined {
  for (const { directory, file } of ignoreFiles) {
    if (!isWithin(entry.path, directory) || entry.path === directory) continue;
    const relative = directory ? entry.path.slice(directory.length + 1) : entry.path;
    // Like git and ripgrep, a link is never a folder to a folder-only rule, whatever it targets.
    const decision = file.decide(relative, false);
    if (decision) return decision;
  }
  return undefined;
}

/** Places each symlink before the first index result that matches the query less closely. */
function mergeSymlinkMatches(
  indexed: ProjectSearchEntriesResult,
  linkPaths: ReadonlySet<string>,
  symlinks: ReadonlyArray<ProjectEntry>,
  query: string,
  limit: number,
): ProjectSearchEntriesResult {
  if (linkPaths.size === 0) return indexed;
  // fff's watcher indexes links created after its scan, under a kind of its own choosing, so a
  // path it already returned takes the link's kind (or drops out of a kind-filtered search).
  const symlinkByPath = new Map(symlinks.map((entry) => [entry.path, entry]));
  const score = (entry: ProjectEntry) =>
    scoreSubsequenceMatch(entry.path.toLowerCase(), query) ?? Number.POSITIVE_INFINITY;
  const indexedPaths = new Set(indexed.entries.map((entry) => entry.path));
  const pending = symlinks
    .flatMap((entry) => {
      const entryScore = score(entry);
      return Number.isFinite(entryScore) && !indexedPaths.has(entry.path)
        ? [{ entry, score: entryScore }]
        : [];
    })
    .toSorted((left, right) => left.score - right.score);
  const entries: ProjectEntry[] = [];
  let nextPending = 0;
  for (const indexedEntry of indexed.entries) {
    const entry = linkPaths.has(indexedEntry.path)
      ? symlinkByPath.get(indexedEntry.path)
      : indexedEntry;
    if (!entry) continue;
    const entryScore = score(entry);
    while (nextPending < pending.length && pending[nextPending]!.score < entryScore) {
      entries.push(pending[nextPending++]!.entry);
    }
    entries.push(entry);
  }
  for (; nextPending < pending.length; nextPending += 1) entries.push(pending[nextPending]!.entry);
  return {
    entries: entries.slice(0, limit),
    truncated: indexed.truncated || entries.length > limit,
  };
}

// fff applies .gitignore files only; Git also ignores paths from .git/info/exclude and the global excludes file.
const listGitIgnoredPaths = Effect.fn("WorkspaceSearchIndex.listGitIgnoredPaths")(function* (
  vcsProcess: VcsProcess.VcsProcess["Service"],
  cwd: string,
  hostIsWindows: boolean,
) {
  const result = yield* vcsProcess
    .runGit({
      operation: "WorkspaceSearchIndex.listGitIgnoredPaths",
      executionClass: "automatic",
      checkout: cwd,
      args: [
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
      ],
      cwd,
      allowNonZeroExit: true,
      timeoutMs: 10_000,
      maxOutputBytes: 16 * 1024 * 1024,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  if (!result || result.exitCode !== 0 || result.stdoutTruncated) return [];
  // Folders keep their trailing `/`.
  return result.stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => toPosixPath(entry, hostIsWindows));
});

function mixedItemPath(item: MixedItem): string {
  return item.item.relativePath;
}

function isIgnoredPath(
  ignoredPaths: ReadonlySet<string>,
  relativePath: string,
  hostIsWindows: boolean,
): boolean {
  if (ignoredPaths.size === 0) return false;
  let candidate: string | undefined = trimDirectorySeparator(
    toPosixPath(relativePath, hostIsWindows),
  );
  while (candidate) {
    if (ignoredPaths.has(candidate)) return true;
    candidate = parentPathOf(candidate);
  }
  return false;
}

const createFinder = Effect.fn("WorkspaceSearchIndex.createFinder")(function* (
  cwd: string,
  variant: WorkspaceSearchIndexVariant,
) {
  const result = yield* Effect.try({
    try: () =>
      FileFinder.create({
        basePath: cwd,
        disableMmapCache: true,
        // Content indexing costs CPU/memory; path-only consumers use the lightweight index.
        disableContentIndexing: variant !== "content",
        aiMode: false,
        followSymlinks: false,
      }),
    catch: (cause) =>
      new WorkspaceSearchIndexCreateFailed({
        cwd,
        reason: "FileFinder.create threw unexpectedly.",
        cause,
      }),
  });
  if (result.ok) return result.value;
  return yield* new WorkspaceSearchIndexCreateFailed({
    cwd,
    reason: result.error,
  });
});

const waitForIndexReady = Effect.fn("WorkspaceSearchIndex.waitForIndexReady")(function* <E>(
  cwd: string,
  finder: FileFinderType,
  onFailure: (input: { readonly reason: string; readonly cause?: unknown }) => E,
): Effect.fn.Return<void, E | WorkspaceSearchIndexScanTimedOut> {
  const result = yield* Effect.tryPromise({
    try: () => finder.waitForIndexReady(WORKSPACE_INDEX_SCAN_TIMEOUT_MS),
    catch: (cause) =>
      onFailure({
        reason: "FileFinder.waitForIndexReady rejected unexpectedly.",
        cause,
      }),
  });
  if (!result.ok) {
    return yield* Effect.fail(onFailure({ reason: result.error }));
  }
  if (!result.value) {
    return yield* new WorkspaceSearchIndexScanTimedOut({
      cwd,
      timeout: WORKSPACE_INDEX_SCAN_TIMEOUT,
    });
  }
});

export const make = Effect.fn("WorkspaceSearchIndex.make")(function* (
  cwd: string,
  variant: WorkspaceSearchIndexVariant = "paths",
  options?: {
    readonly fallbackMaxEntries?: number;
    readonly fallbackSearchMaxVisited?: number;
  },
) {
  const fallbackMaxEntries = options?.fallbackMaxEntries ?? WORKSPACE_INDEX_MAX_ENTRIES;
  const fallbackSearchMaxVisited = options?.fallbackSearchMaxVisited ?? FALLBACK_SEARCH_MAX_VISITED;
  const hostIsWindows = yield* HostProcess.isWindows;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsProcess = yield* VcsProcess.resolveOrMake;
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const internalPathGuard = Option.isSome(serverConfig)
    ? yield* makeServerInternalPathGuardForConfig(serverConfig.value)
    : undefined;
  const canonicalCwd = yield* Effect.promise(() =>
    NodeFSP.realpath(cwd).catch(() => path.resolve(cwd)),
  );
  if (
    internalPathGuard !== undefined &&
    (internalPathGuard.isProtectedCanonicalPath(canonicalCwd) ||
      (yield* internalPathGuard.isProtectedPath(cwd)))
  ) {
    return yield* new WorkspaceSearchIndexCreateFailed({
      cwd,
      reason: "Workspace root does not exist.",
    });
  }
  const protectedSubpaths =
    internalPathGuard === undefined ? [] : internalPathGuard.protectedSubpathsWithin(canonicalCwd);
  const protectedGitExcludes =
    internalPathGuard === undefined
      ? []
      : internalPathGuard.gitExcludePathspecsWithin(canonicalCwd);
  const isProtectedRelativePath = (relativePath: string): boolean => {
    if (internalPathGuard === undefined) return false;
    const posix = trimDirectorySeparator(toPosixPath(relativePath, hostIsWindows));
    if (posix === "") return false;
    return internalPathGuard.isProtectedCanonicalPath(path.join(canonicalCwd, ...posix.split("/")));
  };

  let directProtectedArtifactsAtRoot = false;
  const protectedGlobDirs = new Set<string>();
  for (const spec of protectedGitExcludes) {
    if (!spec.startsWith(":(glob,exclude)")) continue;
    const globPattern = spec.slice(":(glob,exclude)".length);
    const slashIndex = globPattern.lastIndexOf("/");
    if (slashIndex === -1) {
      directProtectedArtifactsAtRoot = true;
    } else {
      protectedGlobDirs.add(globPattern.slice(0, slashIndex));
    }
  }
  const protectedNativeCheckTargets = [...new Set([...protectedSubpaths, ...protectedGlobDirs])];

  /** The nearest `.ignore` with a pattern matching `relativePath` itself decides. */
  const makeIgnoreFileDecider = () => {
    const ignoreFiles = new Map<string, IgnoreFile | undefined>();
    const readIgnoreFile = Effect.fn("WorkspaceSearchIndex.readIgnoreFile")(function* (
      directory: string,
    ) {
      if (ignoreFiles.has(directory)) return ignoreFiles.get(directory);
      const contents = yield* fileSystem
        .readFileString(path.join(cwd, directory, ".ignore"))
        .pipe(Effect.option);
      const file = Option.isSome(contents) ? parseIgnoreFile(contents.value) : undefined;
      ignoreFiles.set(directory, file);
      return file;
    });
    return Effect.fn("WorkspaceSearchIndex.decideByIgnoreFile")(function* (
      relativePath: string,
      isFolder: boolean,
    ) {
      const segments = relativePath.split("/");
      for (let ancestor = segments.length - 1; ancestor >= 0; ancestor -= 1) {
        const directory = segments.slice(0, ancestor).join("/");
        const file = yield* readIgnoreFile(directory);
        const relative = directory ? relativePath.slice(directory.length + 1) : relativePath;
        const decision = file?.decide(relative, isFolder);
        if (decision) return decision;
      }
      return undefined;
    });
  };

  // Like ripgrep and fff, a `.ignore` that re-includes a path overrules Git's ignore rules for it.
  // Native fff is used only while every protected root beneath cwd stays ignored by those rules.
  const loadIgnoredState = Effect.fn("WorkspaceSearchIndex.loadIgnoredState")(function* () {
    const decide = makeIgnoreFileDecider();
    const ignored = new Set<string>();
    for (const entry of yield* listGitIgnoredPaths(vcsProcess, cwd, hostIsWindows)) {
      const relativePath = trimDirectorySeparator(entry);
      if ((yield* decide(relativePath, entry.endsWith("/"))) !== "included") {
        ignored.add(relativePath);
      }
    }
    if (protectedGitExcludes.length === 0) {
      return { ignoredPaths: ignored, canUseNativeIndex: true } as const;
    }
    if (directProtectedArtifactsAtRoot) {
      return { ignoredPaths: ignored, canUseNativeIndex: false } as const;
    }
    for (const target of protectedNativeCheckTargets) {
      if (!isIgnoredPath(ignored, target, hostIsWindows)) {
        return { ignoredPaths: ignored, canUseNativeIndex: false } as const;
      }
      const segments = target.split("/");
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const prefix = segments.slice(0, depth).join("/");
        if ((yield* decide(prefix, true)) === "included") {
          return { ignoredPaths: ignored, canUseNativeIndex: false } as const;
        }
      }
    }
    return { ignoredPaths: ignored, canUseNativeIndex: true } as const;
  });

  const indexScope = yield* Effect.scope;
  let activeFinder: FileFinderType | undefined;
  let unwatch: WatchUnsubscribe | undefined;
  let initialScanTimedOut = false;
  // The content index reads every file, which takes minutes where antivirus scans each open,
  // so content searches do not wait for it; git grep answers until it is ready.
  let contentIndexPending = false;
  let fallbackEntriesCache:
    | { readonly entries: ReadonlyArray<ProjectEntry>; readonly truncated: boolean }
    | undefined;

  const destroyNativeFinder = Effect.fn("WorkspaceSearchIndex.destroyNativeFinder")(function* () {
    unwatch?.();
    unwatch = undefined;
    const current = activeFinder;
    activeFinder = undefined;
    initialScanTimedOut = false;
    contentIndexPending = false;
    if (current === undefined) return;
    yield* Effect.try({
      try: () => current.destroy(),
      catch: (cause) => new WorkspaceSearchIndexDestroyFailed({ cwd, cause }),
    }).pipe(Effect.orDie);
  });
  yield* Effect.addFinalizer(() => destroyNativeFinder());

  const attachNativeFinder = Effect.fn("WorkspaceSearchIndex.attachNativeFinder")(function* () {
    const created = yield* createFinder(cwd, variant);
    activeFinder = created;
    initialScanTimedOut = false;
    contentIndexPending = variant === "content";
    if (variant === "paths") {
      yield* waitForIndexReady(
        cwd,
        created,
        ({ reason, cause }) =>
          new WorkspaceSearchIndexCreateFailed({
            cwd,
            reason,
            cause,
          }),
      ).pipe(
        Effect.catchTags({
          WorkspaceSearchIndexScanTimedOut: () =>
            Effect.sync(() => {
              initialScanTimedOut = true;
            }),
        }),
      );
    }
  });

  const initialIgnoredState = yield* loadIgnoredState();
  let ignoredPaths = initialIgnoredState.ignoredPaths;
  if (initialIgnoredState.canUseNativeIndex) {
    yield* attachNativeFinder();
  }

  // fff's isScanning takes the picker lock too, so progress is read off the JS thread.
  const isScanning = Effect.promise(async () => {
    const finder = activeFinder;
    if (finder === undefined) return false;
    try {
      const progress = await finder.getScanProgressAsync();
      return !progress.ok || progress.value.isScanning;
    } catch {
      return true;
    }
  });
  const hasIncompleteInitialScan = () =>
    activeFinder !== undefined && initialScanTimedOut ? isScanning : Effect.succeed(false);

  const isContentIndexReady = Effect.fn("WorkspaceSearchIndex.isContentIndexReady")(function* () {
    const finder = activeFinder;
    if (finder === undefined) return false;
    if (!contentIndexPending) return true;
    const progress = yield* Effect.promise(() =>
      finder.getScanProgressAsync().catch(() => undefined),
    );
    if (progress?.ok && !progress.value.isScanning && progress.value.isWarmupComplete) {
      contentIndexPending = false;
    }
    return !contentIndexPending;
  });

  const isNotGitRepositoryStderr = (stderr: string): boolean =>
    /not a git repository/i.test(stderr);

  const isGitBinaryMissing = (error: unknown): boolean => {
    if (typeof error !== "object" || error === null || !("_tag" in error)) return false;
    if ((error as { readonly _tag?: unknown })._tag !== "VcsProcessSpawnError") return false;
    const cause = (error as { readonly cause?: unknown }).cause;
    if (typeof cause !== "object" || cause === null) return false;
    if ("code" in cause && (cause as { readonly code?: unknown }).code === "ENOENT") return true;
    const reason = (cause as { readonly reason?: unknown }).reason;
    return (
      typeof reason === "object" &&
      reason !== null &&
      "_tag" in reason &&
      (reason as { readonly _tag?: unknown })._tag === "NotFound"
    );
  };

  const runGitGrep = Effect.fn("WorkspaceSearchIndex.runGitGrep")(function* (
    pattern: string,
    options: {
      readonly patternMode: "fixed" | "pcre" | "extended";
      readonly ignoreCase: boolean;
      readonly maxMatchesPerFile: number;
      readonly onlyMatching: boolean;
    },
  ) {
    return yield* vcsProcess
      .runGit({
        operation: "WorkspaceSearchIndex.gitGrep",
        executionClass: "automatic",
        checkout: cwd,
        args: [
          "-c",
          "core.quotePath=false",
          "-c",
          "core.fsmonitor=false",
          "grep",
          "--untracked",
          "--no-color",
          "-I",
          "-n",
          "-z",
          "-m",
          String(options.maxMatchesPerFile),
          ...(options.onlyMatching ? ["-o", "--column"] : []),
          ...(options.ignoreCase ? ["-i"] : []),
          options.patternMode === "pcre" ? "-P" : options.patternMode === "extended" ? "-E" : "-F",
          "-e",
          pattern,
          ...(protectedGitExcludes.length > 0 ? ["--", ".", ...protectedGitExcludes] : []),
        ],
        cwd,
        allowNonZeroExit: true,
        // Defender scanning fff's warmup reads slows git too; a late answer beats a failure.
        timeoutMs: 30_000,
        maxOutputBytes: GIT_GREP_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
        appendTruncationMarker: false,
      })
      .pipe(Effect.result);
  });

  // fff leaves out what `.ignore` files exclude, which git cannot evaluate; the nearest
  // `.ignore` that matches a path or one of its folders decides, as in decideByIgnoreFiles.
  const makeIgnoreFileFilter = () => {
    const decide = makeIgnoreFileDecider();
    return Effect.fn("WorkspaceSearchIndex.isExcludedByIgnoreFiles")(function* (
      relativePath: string,
    ) {
      const segments = relativePath.split("/");
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const candidate = segments.slice(0, depth).join("/");
        if ((yield* decide(candidate, depth < segments.length)) === "ignored") return true;
      }
      return false;
    });
  };

  type GitGrepSearchOutcome =
    | { readonly _tag: "ok"; readonly result: ProjectSearchContentsResult }
    | { readonly _tag: "unavailable" }
    | { readonly _tag: "failed"; readonly reason: string; readonly cause?: unknown };

  // fff's grep before its content index is ready opens every file itself, as slowly as the build.
  // Distinguishes non-Git / missing-git ("unavailable") from transient git grep failures/timeouts ("failed").
  const searchContentsWithGit = Effect.fn("WorkspaceSearchIndex.searchContentsWithGit")(function* (
    input: Omit<ProjectSearchContentsInput, "cwd">,
    allowExtendedRegexFallback: boolean,
  ): Effect.fn.Return<GitGrepSearchOutcome> {
    const options = {
      ignoreCase: !input.caseSensitive,
      maxMatchesPerFile: CONTENT_SEARCH_MAX_MATCHES_PER_FILE,
      onlyMatching: false,
    };
    const classifyGitFailure = (
      outcome: typeof result,
    ): Exclude<GitGrepSearchOutcome, { readonly _tag: "ok" }> | undefined => {
      if (outcome._tag === "Failure") {
        if (isGitBinaryMissing(outcome.failure)) {
          return { _tag: "unavailable" };
        }
        return {
          _tag: "failed",
          reason: outcome.failure.message,
          cause: outcome.failure,
        };
      }
      if (outcome.success.exitCode === 128 && isNotGitRepositoryStderr(outcome.success.stderr)) {
        return { _tag: "unavailable" };
      }
      if (outcome.success.exitCode > 1) {
        const detail = outcome.success.stderr.trim().split("\n")[0];
        return {
          _tag: "failed",
          reason: detail || `git grep exited with code ${outcome.success.exitCode}.`,
        };
      }
      return undefined;
    };

    let patternMode: "fixed" | "pcre" | "extended" = input.useRegex ? "pcre" : "fixed";
    let regexFallbackError: string | undefined;
    let result = yield* runGitGrep(input.query, { ...options, patternMode });
    if (
      patternMode === "pcre" &&
      result._tag === "Success" &&
      result.success.exitCode === 128 &&
      /USE_LIBPCRE|Perl-compatible/i.test(result.success.stderr)
    ) {
      if (!allowExtendedRegexFallback) return { _tag: "unavailable" };
      patternMode = "extended";
      result = yield* runGitGrep(input.query, { ...options, patternMode });
    }
    if (patternMode !== "fixed" && result._tag === "Success" && result.success.exitCode === 128) {
      if (isNotGitRepositoryStderr(result.success.stderr)) return { _tag: "unavailable" };
      // fff searches an invalid pattern as a literal and reports why.
      regexFallbackError = result.success.stderr.trim().split("\n")[0] || "Invalid regex";
      patternMode = "fixed";
      result = yield* runGitGrep(input.query, { ...options, patternMode });
    }
    const primaryFailure = classifyGitFailure(result);
    if (primaryFailure !== undefined) return primaryFailure;
    if (result._tag !== "Success") return { _tag: "unavailable" };

    const regexMode = patternMode !== "fixed";
    // Per line: the first match's byte column and every match's text, in order.
    const regexMatches = new Map<string, { readonly column: number; readonly texts: string[] }>();
    let rangesTruncated = false;
    if (regexMode) {
      // Ranges come from git too: running the user's pattern in JS could backtrack without bound.
      const ranges = yield* runGitGrep(input.query, {
        ...options,
        patternMode,
        onlyMatching: true,
      });
      // Without ranges, whole-word filtering would drop every hit and report no matches.
      const rangesFailure = classifyGitFailure(ranges);
      if (rangesFailure !== undefined) return rangesFailure;
      if (ranges._tag !== "Success") return { _tag: "unavailable" };
      rangesTruncated = ranges.success.stdoutTruncated;
      if (ranges.success.exitCode === 0) {
        for (const record of parseGitGrepRecords(
          ranges.success.stdout,
          4,
          ranges.success.stdoutTruncated,
        )) {
          const [relativePath, lineNumber, column, text] = record as [
            string,
            string,
            string,
            string,
          ];
          const key = `${relativePath}\0${lineNumber}`;
          const lineMatches = regexMatches.get(key);
          if (lineMatches) lineMatches.texts.push(text);
          else regexMatches.set(key, { column: Number(column), texts: [text] });
        }
      }
    }
    const literal = regexMode
      ? undefined
      : new RegExp(escapeRegExp(input.query), input.caseSensitive ? "gu" : "giu");

    const isExcludedByIgnoreFiles = makeIgnoreFileFilter();
    const matches: Array<ProjectSearchContentsResult["matches"][number]> = [];
    let rangesCutOff = false;
    for (const record of parseGitGrepRecords(
      result.success.stdout,
      3,
      result.success.stdoutTruncated,
    )) {
      const [relativePath, lineNumber, rawLine] = record as [string, string, string];
      if (isProtectedRelativePath(relativePath)) continue;
      if (yield* isExcludedByIgnoreFiles(relativePath)) continue;
      const key = `${relativePath}\0${lineNumber}`;
      // Lines past the cut-off of a truncated ranges run have no ranges; stop there instead.
      if (rangesTruncated && !regexMatches.has(key)) {
        rangesCutOff = true;
        break;
      }
      const lineContent = (rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine).slice(
        0,
        CONTENT_LINE_MAX_LENGTH,
      );
      const matchRanges = (
        literal
          ? Array.from(lineContent.matchAll(literal), (match) => ({
              start: match.index,
              end: match.index + match[0].length,
            }))
          : mapContentMatchRanges(
              lineContent,
              locateRegexMatches(lineContent, regexMatches.get(key)),
            )
      ).filter(
        (range) =>
          range.end <= lineContent.length &&
          (!input.wholeWord || isWholeWordRange(lineContent, range)),
      );
      if (input.wholeWord && matchRanges.length === 0) continue;
      matches.push({
        path: relativePath,
        lineNumber: Number(lineNumber),
        lineContent,
        matchRanges,
      });
      if (matches.length > input.limit) break;
    }
    return {
      _tag: "ok",
      result: {
        matches: matches.slice(0, input.limit),
        truncated: matches.length > input.limit || result.success.stdoutTruncated || rangesCutOff,
        ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
      },
    };
  });

  const walkFallbackEntries = Effect.fn("WorkspaceSearchIndex.walkFallbackEntries")(function* (
    onEntry: (entry: ProjectEntry) => boolean,
  ) {
    const decide = makeIgnoreFileDecider();
    let stoppedEarly = false;
    const queue: Array<string> = [""];

    while (queue.length > 0 && !stoppedEarly) {
      const directory = queue.shift()!;
      const canonicalDir =
        directory === "" ? canonicalCwd : path.join(canonicalCwd, ...directory.split("/"));
      if (
        internalPathGuard !== undefined &&
        internalPathGuard.isProtectedCanonicalPath(canonicalDir)
      ) {
        continue;
      }
      const dirPath = directory === "" ? cwd : path.join(cwd, ...directory.split("/"));
      const children = yield* Effect.promise(() =>
        NodeFSP.readdir(dirPath, { withFileTypes: true }).catch(() => []),
      );
      for (const child of children) {
        if (child.name === ".git") continue;
        const entryPath = joinEntryPath(directory, child.name);
        const childCanonical = path.join(canonicalDir, child.name);
        if (
          (internalPathGuard !== undefined &&
            internalPathGuard.isProtectedCanonicalPath(childCanonical)) ||
          isProtectedRelativePath(entryPath)
        ) {
          continue;
        }
        let emitted: ProjectEntry | undefined;
        if (child.isSymbolicLink()) {
          if (isIgnoredPath(ignoredPaths, entryPath, hostIsWindows)) continue;
          if ((yield* decide(entryPath, false)) === "ignored") continue;
          const absolutePath = path.join(cwd, ...entryPath.split("/"));
          const target = yield* Effect.all([
            nativeRealPath(absolutePath),
            fileSystem.stat(absolutePath),
          ]).pipe(Effect.orElseSucceed(() => undefined));
          if (!target) continue;
          if (
            internalPathGuard !== undefined &&
            internalPathGuard.isProtectedCanonicalPath(target[0])
          ) {
            continue;
          }
          const relative = path.relative(canonicalCwd, target[0]);
          if (
            relative === ".." ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative) ||
            relative.split(path.sep).includes(".git") ||
            (target[1].type !== "Directory" && target[1].type !== "File")
          ) {
            continue;
          }
          emitted = {
            path: entryPath,
            kind: target[1].type === "Directory" ? "directory" : "file",
          };
        } else if (child.isDirectory()) {
          if (isIgnoredPath(ignoredPaths, entryPath, hostIsWindows)) continue;
          if ((yield* decide(entryPath, true)) === "ignored") continue;
          emitted = { path: entryPath, kind: "directory" };
          queue.push(entryPath);
        } else if (child.isFile()) {
          if (isIgnoredPath(ignoredPaths, entryPath, hostIsWindows)) continue;
          if ((yield* decide(entryPath, false)) === "ignored") continue;
          emitted = { path: entryPath, kind: "file" };
        }
        if (emitted !== undefined && !isProtectedRelativePath(emitted.path)) {
          if (!onEntry(emitted)) {
            stoppedEarly = true;
            break;
          }
        }
      }
    }

    return stoppedEarly;
  });

  const scanFallbackEntries = Effect.fn("WorkspaceSearchIndex.scanFallbackEntries")(function* () {
    const entries: ProjectEntry[] = [];
    const truncated = yield* walkFallbackEntries((entry) => {
      if (entries.length >= fallbackMaxEntries) {
        return false;
      }
      entries.push(entry);
      return true;
    });

    const sorted = entries
      .filter((entry) => !isProtectedRelativePath(entry.path))
      .toSorted((left, right) => left.path.localeCompare(right.path));
    return { entries: sorted, truncated };
  });

  const getFallbackEntries = Effect.fn("WorkspaceSearchIndex.getFallbackEntries")(function* () {
    if (fallbackEntriesCache !== undefined) return fallbackEntriesCache;
    const scanned = yield* scanFallbackEntries();
    fallbackEntriesCache = scanned;
    return scanned;
  });

  const searchFallback = Effect.fn("WorkspaceSearchIndex.searchFallback")(function* (
    query: string,
    limit: number,
    kind: ProjectEntryKind | undefined,
    imageOnly: boolean | undefined,
  ): Effect.fn.Return<ProjectSearchEntriesResult> {
    const matchesKind = (entry: ProjectEntry): boolean => {
      if (isProtectedRelativePath(entry.path)) return false;
      if (imageOnly) return entry.kind === "file" && isProjectFaviconPath(entry.path);
      return kind === undefined || entry.kind === kind;
    };
    const normalized = query.trim().toLowerCase();
    if (normalized === "") {
      const scanned = yield* getFallbackEntries();
      const filtered = scanned.entries.filter(matchesKind);
      return {
        entries: filtered.slice(0, limit),
        truncated: scanned.truncated || filtered.length > limit,
      };
    }

    const tokens = normalized.split(/\s+/).filter(Boolean);
    const scoreEntry = (entry: ProjectEntry): number | null => {
      if (!matchesKind(entry)) return null;
      const lowerPath = entry.path.toLowerCase();
      let totalScore = 0;
      for (const token of tokens) {
        const tokenScore = scoreSubsequenceMatch(lowerPath, token);
        if (tokenScore === null) return null;
        totalScore += tokenScore;
      }
      return totalScore;
    };
    const compareScored = (
      left: { readonly entry: ProjectEntry; readonly score: number },
      right: { readonly entry: ProjectEntry; readonly score: number },
    ): number => left.score - right.score || left.entry.path.localeCompare(right.entry.path);

    const topScored: Array<{ readonly entry: ProjectEntry; readonly score: number }> = [];
    let matchedCount = 0;
    const considerEntry = (entry: ProjectEntry) => {
      const score = scoreEntry(entry);
      if (score === null) return;
      matchedCount += 1;
      if (limit <= 0) return;
      const candidate = { entry, score };
      if (topScored.length === limit && compareScored(candidate, topScored[limit - 1]!) >= 0) {
        return;
      }
      let lo = 0;
      let hi = topScored.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (compareScored(candidate, topScored[mid]!) < 0) hi = mid;
        else lo = mid + 1;
      }
      topScored.splice(lo, 0, candidate);
      if (topScored.length > limit) topScored.pop();
    };

    // Reuse the in-memory cache when it already holds the complete, un-truncated workspace.
    if (fallbackEntriesCache !== undefined && !fallbackEntriesCache.truncated) {
      for (const entry of fallbackEntriesCache.entries) {
        considerEntry(entry);
      }
      return {
        entries: topScored.map((item) => item.entry),
        truncated: matchedCount > limit,
      };
    }

    // Score matches during the walk so deep paths are not dropped by the breadth-first list cap.
    const collectForCache = fallbackEntriesCache === undefined;
    const cachedEntries: ProjectEntry[] = [];
    let visited = 0;
    const walkTruncated = yield* walkFallbackEntries((entry) => {
      if (visited >= fallbackSearchMaxVisited) {
        return false;
      }
      visited += 1;
      if (collectForCache && cachedEntries.length < fallbackMaxEntries) {
        cachedEntries.push(entry);
      }
      considerEntry(entry);
      return true;
    });
    if (collectForCache) {
      fallbackEntriesCache = {
        entries: cachedEntries.toSorted((left, right) => left.path.localeCompare(right.path)),
        truncated: walkTruncated || visited > fallbackMaxEntries,
      };
    }
    return {
      entries: topScored.map((item) => item.entry),
      truncated: walkTruncated || matchedCount > limit,
    };
  });

  const runSearch = Effect.fn("WorkspaceSearchIndex.runSearch")(function* <A>(
    query: string,
    pageSize: number,
    operation: "directorySearch" | "fileSearch" | "grep" | "mixedSearch",
    execute: () => Promise<Result<A>>,
  ): Effect.fn.Return<A, WorkspaceSearchIndexSearchFailed> {
    // fff's searches wait on its picker lock, which its watcher can hold for minutes.
    const result = yield* Effect.tryPromise({
      try: execute,
      catch: (cause) =>
        new WorkspaceSearchIndexSearchFailed({
          cwd,
          queryLength: query.length,
          pageSize,
          reason: `FileFinder.${operation} rejected unexpectedly.`,
          cause,
        }),
    });
    if (!result.ok) {
      return yield* new WorkspaceSearchIndexSearchFailed({
        cwd,
        queryLength: query.length,
        pageSize,
        reason: result.error,
      });
    }
    return result.value;
  });

  const root = canonicalCwd;

  const listIndexedDirectories = Effect.fn("WorkspaceSearchIndex.listIndexedDirectories")(
    function* () {
      const finder = activeFinder;
      if (finder === undefined) return [];
      const directories: string[] = [];
      // fff's pageIndex is an offset into the results, not a page number.
      for (let pageIndex = 0; ; pageIndex += SYMLINK_DIRECTORY_PAGE_SIZE) {
        const result = yield* Effect.promise(async () => {
          try {
            return await finder.directorySearchAsync("", {
              pageIndex,
              pageSize: SYMLINK_DIRECTORY_PAGE_SIZE,
            });
          } catch {
            return undefined;
          }
        });
        if (!result?.ok) return directories;
        for (const item of result.value.items) {
          const directory = trimDirectorySeparator(toPosixPath(item.relativePath, hostIsWindows));
          if (directory && !isProtectedRelativePath(directory)) directories.push(directory);
        }
        if (result.value.items.length < SYMLINK_DIRECTORY_PAGE_SIZE) return directories;
      }
    },
  );

  /** Ignore rules belong to the repository that owns a path, so each one answers for its own. */
  const listGitIgnored = Effect.fn("WorkspaceSearchIndex.listGitIgnored")(function* (
    repository: string,
    entries: ReadonlyArray<ProjectEntry>,
  ) {
    const relativePaths = entries.map((entry) =>
      repository ? entry.path.slice(repository.length + 1) : entry.path,
    );
    const repositoryCwd = path.join(cwd, repository);
    const result = yield* vcsProcess
      .runGit({
        operation: "WorkspaceSearchIndex.listGitIgnored",
        executionClass: "automatic",
        checkout: repositoryCwd,
        // fff applies ignore rules to tracked paths too, so the index is not consulted.
        args: ["-c", "core.fsmonitor=false", "check-ignore", "--no-index", "-z", "--stdin"],
        cwd: repositoryCwd,
        stdin: `${relativePaths.join("\0")}\0`,
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    // Exit 1 means nothing matched.
    if (result?.exitCode === 1) return [];
    if (result?.exitCode !== 0 || result.stdoutTruncated) {
      // Outside git no rules apply (git exits before reading stdin, so the cause is lost).
      // Any other failure hides the repository's links rather than leaking ones it ignores.
      const insideRepository = yield* vcsProcess
        .runGit({
          operation: "WorkspaceSearchIndex.listGitIgnored",
          executionClass: "automatic",
          checkout: repositoryCwd,
          args: ["rev-parse", "--git-dir"],
          cwd: repositoryCwd,
          timeoutMs: 10_000,
        })
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      return insideRepository ? entries.map((entry) => entry.path) : [];
    }
    return result.stdout
      .split("\0")
      .filter(Boolean)
      .map((relativePath) => (repository ? `${repository}/${relativePath}` : relativePath));
  });

  const scanSymlinkEntries = Effect.fn("WorkspaceSearchIndex.scanSymlinkEntries")(function* () {
    const indexComplete = !(yield* isScanning);
    const directories = yield* listIndexedDirectories();
    const scanned = yield* Effect.forEach(
      ["", ...directories],
      (directory) => scanDirectory(fileSystem, path, cwd, root, directory, internalPathGuard),
      { concurrency: SYMLINK_SCAN_CONCURRENCY },
    );
    const candidates = scanned.flatMap((directory) => directory.links);
    const linkPaths = new Set(scanned.flatMap((directory) => directory.linkPaths));
    if (candidates.length === 0) return { entries: candidates, linkPaths, indexComplete };

    const ignoreFiles = scanned
      .flatMap(({ directory, ignoreFile }) =>
        ignoreFile === undefined ? [] : [{ directory, file: parseIgnoreFile(ignoreFile) }],
      )
      .toSorted((left, right) => right.directory.length - left.directory.length);
    const decisions = new Map(
      candidates.map((entry) => [entry.path, decideByIgnoreFiles(entry, ignoreFiles)]),
    );
    const repositories = [
      "",
      ...scanned.flatMap(({ directory, isRepository }) =>
        isRepository && directory ? [directory] : [],
      ),
    ].toSorted((left, right) => right.length - left.length);
    const entriesByRepository = Map.groupBy(
      candidates.filter((entry) => decisions.get(entry.path) === undefined),
      (entry) =>
        repositories.find(
          (repository) => isWithin(entry.path, repository) && entry.path !== repository,
        ) ?? "",
    );
    const ignored = new Set(
      (yield* Effect.forEach(
        entriesByRepository,
        ([repository, entries]) => listGitIgnored(repository, entries),
        { concurrency: 4 },
      )).flat(),
    );
    return {
      entries: candidates.filter((entry) =>
        decisions.get(entry.path) === undefined
          ? !ignored.has(entry.path)
          : decisions.get(entry.path) === "included",
      ),
      linkPaths,
      indexComplete,
    };
  });

  // One scan runs at a time and outlives the reads that started it. Only the first read waits for
  // it in full: after that a change or expiry marks the result stale, and reads wait briefly for
  // the rescan before answering from the last finished one, so file churn cannot stall search.
  type SymlinkScan = Effect.Success<ReturnType<typeof scanSymlinkEntries>>;
  let lastSymlinkScan: SymlinkScan | undefined;
  let lastSymlinkScanExpiresAt: number | undefined;
  let pendingSymlinkScan: Deferred.Deferred<SymlinkScan> | undefined;
  let symlinkScanStale = false;
  let knownLinkPaths: ReadonlySet<string> = new Set();
  const invalidateSymlinkScan = () => {
    symlinkScanStale = true;
  };
  const isKnownLink = (absolutePath: string) =>
    [cwd, root].some((base) =>
      knownLinkPaths.has(toPosixPath(path.relative(base, absolutePath), hostIsWindows)),
    );
  const onWatchBatch = (events: ReadonlyArray<WatchEvent>) => {
    // fff reports a link replaced in place as `modified`, so edits to known links count too.
    const editsOnly = events.every(
      (event) =>
        event.kind === "modified" &&
        !/(^|[\\/])\.(git)?ignore$/.test(event.path) &&
        !isKnownLink(event.path),
    );
    if (!editsOnly) invalidateSymlinkScan();
  };
  // fff refuses subscriptions until its watcher is up, which can trail the initial scan, so
  // each read retries until one is in place. Subscribing waits on fff's picker lock, which its
  // watcher holds while it indexes a new folder, so it runs off the JS thread.
  const ensureWatching = Effect.fn("WorkspaceSearchIndex.ensureWatching")(function* () {
    const finder = activeFinder;
    if (finder === undefined) return false;
    if (unwatch) return true;
    const result = yield* Effect.promise(() =>
      finder.watchAsync(onWatchBatch).catch(() => undefined),
    );
    if (result?.ok) unwatch = result.value;
    return unwatch !== undefined;
  });
  const startSymlinkScan = Effect.fn("WorkspaceSearchIndex.startSymlinkScan")(function* () {
    symlinkScanStale = false;
    const done = yield* Deferred.make<SymlinkScan>();
    pendingSymlinkScan = done;
    yield* Effect.gen(function* () {
      // Subscribing before the scan starts means no change during it goes unseen.
      const watched = yield* ensureWatching();
      const result = yield* scanSymlinkEntries();
      lastSymlinkScan = result;
      knownLinkPaths = result.linkPaths;
      // Without a watcher, or before fff has seen every folder, the result is kept only briefly.
      lastSymlinkScanExpiresAt =
        watched && result.indexComplete
          ? undefined
          : (yield* Clock.currentTimeMillis) + UNWATCHED_SYMLINK_SCAN_TTL_MS;
      return result;
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          pendingSymlinkScan = undefined;
        }).pipe(Effect.andThen(Deferred.done(done, exit))),
      ),
      Effect.forkIn(indexScope),
    );
    return done;
  });
  const listSymlinkEntries = Effect.fn("WorkspaceSearchIndex.listSymlinkEntries")(function* () {
    if (
      lastSymlinkScanExpiresAt !== undefined &&
      (yield* Clock.currentTimeMillis) >= lastSymlinkScanExpiresAt
    ) {
      symlinkScanStale = true;
    }
    const pending =
      pendingSymlinkScan ??
      (lastSymlinkScan === undefined || symlinkScanStale ? yield* startSymlinkScan() : undefined);
    let result = lastSymlinkScan;
    if (pending && result === undefined) {
      result = yield* Deferred.await(pending);
    } else if (pending) {
      const fresh = yield* Deferred.await(pending).pipe(Effect.timeoutOption(SYMLINK_RESCAN_WAIT));
      if (Option.isSome(fresh)) result = fresh.value;
    }
    if (result === undefined)
      return yield* Effect.die("The symlink scan finished without a result.");
    return {
      // Protected paths are always dropped; Git's ignore rules hide links like searchVisible hides files.
      entries: result.entries.filter(
        (entry) =>
          !isProtectedRelativePath(entry.path) &&
          !isIgnoredPath(ignoredPaths, entry.path, hostIsWindows),
      ),
      linkPaths: result.linkPaths,
    };
  });

  // Grows the first page until hidden entries can no longer crowd visible ones out of it.
  const searchVisible = Effect.fn("WorkspaceSearchIndex.searchVisible")(function* <I, Metadata>(
    query: string,
    pageSize: number,
    operation: "directorySearch" | "fileSearch" | "mixedSearch",
    execute: (pageSize: number) => Promise<Result<SearchPage<I> & Metadata>>,
    pathOf: (item: I) => string,
  ): Effect.fn.Return<SearchPage<I> & Metadata, WorkspaceSearchIndexSearchFailed> {
    let size = pageSize;
    while (true) {
      const fetchSize = size;
      const result = yield* runSearch(query, fetchSize, operation, () => execute(fetchSize));
      if (ignoredPaths.size === 0 && internalPathGuard === undefined) return result;
      const items = result.items.filter((item) => {
        const relativePath = pathOf(item);
        return (
          !isProtectedRelativePath(relativePath) &&
          !isIgnoredPath(ignoredPaths, relativePath, hostIsWindows)
        );
      });
      if (
        items.length >= pageSize ||
        result.items.length >= result.totalMatched ||
        fetchSize >= WORKSPACE_INDEX_PAGE_SIZE
      ) {
        return {
          ...result,
          items,
          totalMatched: result.totalMatched - (result.items.length - items.length),
        };
      }
      size = Math.min(WORKSPACE_INDEX_PAGE_SIZE, fetchSize * 4);
    }
  });

  const refresh: WorkspaceSearchIndex["Service"]["refresh"] = Effect.fn(
    "WorkspaceSearchIndex.refresh",
  )(function* () {
    const nextIgnoredState = yield* loadIgnoredState();
    ignoredPaths = nextIgnoredState.ignoredPaths;
    fallbackEntriesCache = undefined;
    invalidateSymlinkScan();

    if (!nextIgnoredState.canUseNativeIndex) {
      // A protected root became unignored or re-included: drop native fff and stay on fallback.
      yield* destroyNativeFinder();
      return;
    }

    if (activeFinder === undefined) {
      yield* attachNativeFinder().pipe(
        Effect.mapError(
          (error) =>
            new WorkspaceSearchIndexRefreshFailed({
              cwd,
              reason: error.reason,
              cause: error.cause,
            }),
        ),
      );
      return;
    }

    const finder = activeFinder;
    // scanFiles waits on fff's picker lock, which its watcher can hold for seconds.
    const result = yield* Effect.tryPromise({
      try: () => finder.scanFilesAsync(),
      catch: (cause) =>
        new WorkspaceSearchIndexRefreshFailed({
          cwd,
          reason: "FileFinder.scanFilesAsync rejected unexpectedly.",
          cause,
        }),
    });
    if (!result.ok) {
      return yield* new WorkspaceSearchIndexRefreshFailed({
        cwd,
        reason: result.error,
      });
    }
    // A rescan that outlasts the wait keeps running, and the finder answers
    // from its previous index until it finishes, so the index stays usable.
    yield* waitForIndexReady(
      cwd,
      finder,
      ({ reason, cause }) =>
        new WorkspaceSearchIndexRefreshFailed({
          cwd,
          reason,
          cause,
        }),
    ).pipe(Effect.catchTags({ WorkspaceSearchIndexScanTimedOut: () => Effect.void }));
    const postScanIgnoredState = yield* loadIgnoredState();
    ignoredPaths = postScanIgnoredState.ignoredPaths;
    if (!postScanIgnoredState.canUseNativeIndex) {
      yield* destroyNativeFinder();
    }
  });

  const list: WorkspaceSearchIndex["Service"]["list"] = Effect.fn("WorkspaceSearchIndex.list")(
    function* () {
      const finder = activeFinder;
      if (finder === undefined) {
        const scanned = yield* getFallbackEntries();
        const entries = scanned.entries
          .filter((entry) => !isProtectedRelativePath(entry.path))
          .slice(0, fallbackMaxEntries);
        return {
          entries,
          truncated: scanned.truncated || entries.length < scanned.entries.length,
        };
      }
      const incompleteBeforeQuery = yield* hasIncompleteInitialScan();
      const result = yield* searchVisible(
        "",
        WORKSPACE_INDEX_PAGE_SIZE,
        "mixedSearch",
        (pageSize) => finder.mixedSearchAsync("", { pageSize }),
        mixedItemPath,
      );
      const mapped = mapMixedSearchResult(result, WORKSPACE_INDEX_MAX_ENTRIES, hostIsWindows);
      const symlinks = yield* listSymlinkEntries();
      // fff's watcher can index a link the scan rejected; only accepted links are listed.
      const indexed = mapped.entries.filter((entry) => !symlinks.linkPaths.has(entry.path));
      const sortedEntries = withDirectoryAncestors([...indexed, ...symlinks.entries])
        .filter((entry) => !isProtectedRelativePath(entry.path))
        .toSorted((left, right) => left.path.localeCompare(right.path));
      const entries = sortedEntries.slice(0, WORKSPACE_INDEX_MAX_ENTRIES);
      return {
        entries,
        truncated:
          incompleteBeforeQuery || mapped.truncated || entries.length < sortedEntries.length,
      };
    },
  );

  const searchNames = Effect.fn("WorkspaceSearchIndex.searchNames")(function* (
    query: string,
    limit: number,
    kind: ProjectEntryKind | undefined,
    imageOnly: boolean | undefined,
  ) {
    const finder = activeFinder;
    if (finder === undefined) {
      return yield* searchFallback(query, limit, kind, imageOnly);
    }
    const { entries: allSymlinks, linkPaths } = yield* listSymlinkEntries();
    const symlinks = allSymlinks.filter((entry) =>
      imageOnly
        ? entry.kind === "file" && isProjectFaviconPath(entry.path)
        : kind === undefined || entry.kind === kind,
    );
    // Index results that are filtered-out links get dropped in the merge, so fetch past them.
    const indexLimit = limit + linkPaths.size - symlinks.length;
    const pageSize = Math.max(1, indexLimit + 1);
    const merge = (indexed: ProjectSearchEntriesResult): ProjectSearchEntriesResult => {
      const merged = mergeSymlinkMatches(indexed, linkPaths, symlinks, query, limit);
      return {
        ...merged,
        entries: merged.entries.filter((entry) => !isProtectedRelativePath(entry.path)),
      };
    };
    if (kind === "file" || imageOnly) {
      const searchFiles = (fileQuery: string, size: number) =>
        searchVisible(
          query,
          size,
          "fileSearch",
          (fetchSize) => finder.fileSearchAsync(fileQuery, { pageSize: fetchSize }),
          (item: FileItem) => item.relativePath,
        );
      // Adding a constraint changes fff's lone-path parse; offset pages can skip tied matches.
      if (imageOnly && isLoneFuzzyPath(query)) {
        const result = yield* searchFiles(query, WORKSPACE_INDEX_PAGE_SIZE);
        return merge(mapFileSearchResult(result, indexLimit, hostIsWindows, true));
      }
      let result = yield* searchFiles(
        imageOnly ? `${query} ${IMAGE_SEARCH_CONSTRAINT}` : query,
        pageSize,
      );
      if (
        imageOnly &&
        query.trim() &&
        result.totalFiles > FFF_FILENAME_FALLBACK_MAX_MATCHES &&
        result.totalMatched > 0
      ) {
        const unfiltered = yield* runSearch(query, 1, "fileSearch", () =>
          finder.fileSearchAsync(query, { pageSize: 1 }),
        );
        if (unfiltered.totalMatched > FFF_FILENAME_FALLBACK_MAX_MATCHES) {
          result = yield* searchFiles(query, WORKSPACE_INDEX_PAGE_SIZE);
        }
      }
      return merge(mapFileSearchResult(result, indexLimit, hostIsWindows, imageOnly));
    }
    if (kind === "directory") {
      const result = yield* searchVisible(
        query,
        pageSize,
        "directorySearch",
        (size) => finder.directorySearchAsync(query, { pageSize: size }),
        (item) => item.relativePath,
      );
      return merge(mapDirectorySearchResult(result, indexLimit, hostIsWindows));
    }
    const result = yield* searchVisible(
      query,
      pageSize,
      "mixedSearch",
      (size) => finder.mixedSearchAsync(query, { pageSize: size }),
      mixedItemPath,
    );
    return merge(mapMixedSearchResult(result, indexLimit, hostIsWindows));
  });

  const search: WorkspaceSearchIndex["Service"]["search"] = Effect.fn(
    "WorkspaceSearchIndex.search",
  )(function* (rawQuery, limit, kind, imageOnly) {
    // fff parses any word containing "[" or "{" as a glob and has no escape for them; fuzzy
    // matching is subsequence-based, so dropping them still matches "[id]" and "a{b}" paths.
    // "{" is dropped only when the query finds nothing as a glob, so "*.{ts,tsx}" keeps working.
    const query = rawQuery.replaceAll("[", "");
    const incompleteBeforeQuery = yield* hasIncompleteInitialScan();
    let mapped = yield* searchNames(query, limit, kind, imageOnly);
    if (mapped.entries.length === 0 && query.includes("{")) {
      mapped = yield* searchNames(query.replaceAll("{", ""), limit, kind, imageOnly);
    }
    return {
      entries: mapped.entries.filter((entry) => !isProtectedRelativePath(entry.path)),
      truncated: incompleteBeforeQuery || mapped.truncated,
    };
  });

  const searchContents: WorkspaceSearchIndex["Service"]["searchContents"] = Effect.fn(
    "WorkspaceSearchIndex.searchContents",
  )(function* (input) {
    const finder = activeFinder;
    if (finder === undefined) {
      const gitResult = yield* searchContentsWithGit(input, true);
      if (gitResult._tag === "ok") return gitResult.result;
      if (gitResult._tag === "failed") {
        return yield* new WorkspaceSearchIndexSearchFailed({
          cwd,
          queryLength: input.query.length,
          pageSize: input.limit,
          reason: gitResult.reason,
          ...(gitResult.cause !== undefined ? { cause: gitResult.cause } : {}),
        });
      }
      return {
        matches: [],
        truncated: false,
        unavailableReason: "protected_root_without_git" as const,
      };
    }
    if (!(yield* isContentIndexReady())) {
      const gitResult = yield* searchContentsWithGit(input, false);
      if (gitResult._tag === "ok") return gitResult.result;
      yield* waitForIndexReady(
        cwd,
        finder,
        ({ reason, cause }) =>
          new WorkspaceSearchIndexSearchFailed({
            cwd,
            queryLength: input.query.length,
            pageSize: input.limit,
            reason,
            cause,
          }),
      );
      contentIndexPending = false;
    }
    // fff reads glob and path syntax out of a query even in regex mode, so only a bare word qualifies.
    const wholeWordPrefilter = input.wholeWord && !input.useRegex && ASCII_WORD.test(input.query);
    let { searchQuery, regexMode } = wholeWordPrefilter
      ? { searchQuery: buildWholeWordPattern(input.query, input.caseSensitive), regexMode: true }
      : buildContentSearchQuery(input);
    const deadline = performance.now() + CONTENT_SEARCH_TIME_BUDGET_MS;
    // Grep cursors advance per file; whole-word filtering needs enough raw candidates before advancing.
    const rawPageSize = input.wholeWord
      ? Math.max(input.limit, CONTENT_SEARCH_MAX_MATCHES_PER_FILE)
      : input.limit;
    const matches: Array<ProjectSearchContentsResult["matches"][number]> = [];
    let nextCursor: GrepCursor | null = null;
    let regexFallbackError: string | undefined;
    let retryLiterally = false;

    do {
      const remainingTimeBudgetMs = Math.max(1, Math.ceil(deadline - performance.now()));
      const result = yield* runSearch(input.query, input.limit, "grep", () =>
        finder.grepAsync(searchQuery, {
          mode: regexMode ? "regex" : "plain",
          smartCase: !input.caseSensitive && !regexMode,
          maxMatchesPerFile: Math.min(CONTENT_SEARCH_MAX_MATCHES_PER_FILE, rawPageSize),
          pageSize: rawPageSize,
          cursor: nextCursor,
          timeBudgetMs: remainingTimeBudgetMs,
        }),
      );
      // fff searches an invalid pattern as a literal, which would keep the `(?i)` prefix.
      retryLiterally = regexMode && !input.caseSensitive && result.regexFallbackError !== undefined;
      if (retryLiterally) {
        regexFallbackError = result.regexFallbackError;
        ({ searchQuery, regexMode } = buildContentSearchQuery({ ...input, useRegex: false }));
        continue;
      }

      for (const match of result.items) {
        if (
          isProtectedRelativePath(match.relativePath) ||
          isIgnoredPath(ignoredPaths, match.relativePath, hostIsWindows)
        ) {
          continue;
        }
        const matchRanges = (
          wholeWordPrefilter
            ? findWordRanges(match.lineContent, input.query, input.caseSensitive)
            : mapContentMatchRanges(match.lineContent, match.matchRanges)
        ).filter((range) => !input.wholeWord || isWholeWordRange(match.lineContent, range));
        // fff reports hits past its 512-char lineContent cap with no ranges, so whole words can't be verified there.
        if (input.wholeWord && matchRanges.length === 0) continue;
        matches.push({
          path: toPosixPath(match.relativePath, hostIsWindows),
          lineNumber: match.lineNumber,
          lineContent: match.lineContent,
          matchRanges,
        });
      }
      nextCursor = result.nextCursor;
      regexFallbackError ??= result.regexFallbackError;
    } while (
      retryLiterally ||
      (matches.length < input.limit && nextCursor !== null && performance.now() < deadline)
    );

    return {
      matches: matches.slice(0, input.limit),
      truncated: matches.length > input.limit || nextCursor !== null,
      ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
    };
  });

  return WorkspaceSearchIndex.of({ list, refresh, search, searchContents });
});

export const WORKSPACE_SEARCH_INDEX_VARIANTS = ["paths", "content"] as const;
export type WorkspaceSearchIndexVariant = (typeof WORKSPACE_SEARCH_INDEX_VARIANTS)[number];

export const workspaceSearchIndexKey = (cwd: string, variant: WorkspaceSearchIndexVariant) =>
  `${variant}\n${cwd}`;

function parseWorkspaceSearchIndexKey(key: string): {
  readonly cwd: string;
  readonly variant: WorkspaceSearchIndexVariant;
} {
  const separatorIndex = key.indexOf("\n");
  return {
    variant: key.slice(0, separatorIndex) as WorkspaceSearchIndexVariant,
    cwd: key.slice(separatorIndex + 1),
  };
}

/** @public */
export const layer = (key: string) => {
  const { cwd, variant } = parseWorkspaceSearchIndexKey(key);
  return Layer.effect(WorkspaceSearchIndex, make(cwd, variant));
};

export class WorkspaceSearchIndexMap extends LayerMap.Service<WorkspaceSearchIndexMap>()(
  "t3/workspace/WorkspaceSearchIndexMap",
  {
    lookup: layer,
    idleTimeToLive: WORKSPACE_INDEX_IDLE_TTL,
  },
) {}
