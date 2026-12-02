import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import {
  isWithinExactRoot,
  isWithinResolvedRoot,
  realPathThroughExisting,
  type ResolvedPath,
} from "../workspace/resolvedPaths.ts";
import { SECRET_STORE_LOCK_FILENAME, SECRET_STORE_LOCK_TEMP_PATTERN } from "./SecretStoreLock.ts";
import { SECRET_STORE_TRANSITION_DIR } from "./secretStoreLayout.ts";

export const SECRET_REQUEST_FILES_DIRNAME = "secret-request-files";
export const SERVER_LOCKS_DIRNAME = "locks";
const SECRET_STORE_V2_DIRNAME = "secrets-v2";
const SECRET_STORE_PLAN_TRANSITION_DIRNAME = ".secret-store-transition";
const BACKUP_RESTORE_DIRNAME = ".backup-restore";
const PRIVATE_KEYS_DIRNAME = "private-keys";
const BACKUP_ROLLBACK_PREFIX = "backup-rollback-";
const SECRET_STORE_WRITE_LOCK_FILENAME = "secret-store-write.lock";
const SECRET_STORE_WRITE_LOCK_TEMP_PATTERN =
  /^\.secret-store-write\.lock\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const SECRET_STORE_LAYOUT_JOURNAL_FILENAME = "secret-store-layout.json";
const ENVIRONMENT_RESTORE_JOURNAL_FILENAME = "environment-restore-journal.json";

const PROTECTED_STATE_SUBDIRECTORIES = [
  "secrets",
  SECRET_STORE_V2_DIRNAME,
  SECRET_STORE_PLAN_TRANSITION_DIRNAME,
  SECRET_STORE_TRANSITION_DIR,
  SECRET_REQUEST_FILES_DIRNAME,
  SERVER_LOCKS_DIRNAME,
  BACKUP_RESTORE_DIRNAME,
] as const;

const SQLITE_LOCK_SUFFIXES = ["", "-journal", "-wal", "-shm"] as const;
const PROTECTED_LOCK_FILENAMES: ReadonlySet<string> = new Set([
  ...SQLITE_LOCK_SUFFIXES.map((suffix) => `${SECRET_STORE_LOCK_FILENAME}${suffix}`),
  ...SQLITE_LOCK_SUFFIXES.map((suffix) => `${SECRET_STORE_WRITE_LOCK_FILENAME}${suffix}`),
]);

const PROTECTED_SEGMENT_MARKERS: ReadonlySet<string> = new Set([
  ...PROTECTED_STATE_SUBDIRECTORIES,
  PRIVATE_KEYS_DIRNAME,
  "undo",
]);

const STATE_FILE_EXCLUDE_GLOBS = [
  "*.sqlite*",
  `${SECRET_STORE_LOCK_FILENAME}*`,
  `.${SECRET_STORE_LOCK_FILENAME}.*.tmp*`,
  `${SECRET_STORE_WRITE_LOCK_FILENAME}*`,
  `.${SECRET_STORE_WRITE_LOCK_FILENAME}.*.tmp*`,
  `${SECRET_STORE_LAYOUT_JOURNAL_FILENAME}*`,
  `.${SECRET_STORE_LAYOUT_JOURNAL_FILENAME}.*`,
  `${ENVIRONMENT_RESTORE_JOURNAL_FILENAME}*`,
  `.${ENVIRONMENT_RESTORE_JOURNAL_FILENAME}.*`,
] as const;

export interface ServerInternalPathGuard {
  /** True when a canonicalized path lies in any protected root or artifact (zero I/O). */
  readonly isProtectedCanonicalPath: (canonicalPath: string) => boolean;
  /** True when a pre-resolved path (with missing-tail count) lies in any protected root (zero I/O). */
  readonly isProtectedResolvedPath: (candidate: ResolvedPath) => boolean;
  /** True when `filePath` (lexically or canonically) falls in any protected root or artifact. */
  readonly isProtectedPath: (filePath: string) => Effect.Effect<boolean>;
  /** POSIX relative paths of static protected roots strictly beneath `canonicalRoot` (zero I/O). */
  readonly protectedSubpathsWithin: (canonicalRoot: string) => ReadonlyArray<string>;
  /** Git `:(exclude)` pathspecs for protected roots and artifacts beneath `canonicalRoot` (zero I/O). */
  readonly gitExcludePathspecsWithin: (canonicalRoot: string) => ReadonlyArray<string>;
}

const matchesLockInitTempPattern = (name: string): boolean => {
  const baseName = name.endsWith("-journal") ? name.slice(0, -"-journal".length) : name;
  return (
    SECRET_STORE_LOCK_TEMP_PATTERN.test(baseName) ||
    SECRET_STORE_WRITE_LOCK_TEMP_PATTERN.test(baseName)
  );
};

const matchesJournalOrSibling = (name: string, journalName: string): boolean =>
  name === journalName || name.startsWith(`${journalName}.`) || name.startsWith(`.${journalName}.`);

const normalizeForComparison = (value: string, foldCaseAndNfc: boolean): string =>
  foldCaseAndNfc ? value.normalize("NFC").toLowerCase() : value;

const isProtectedStateFileBasename = (name: string, foldCaseAndNfc: boolean): boolean => {
  const candidate = normalizeForComparison(name, foldCaseAndNfc);
  return (
    candidate.includes(".sqlite") ||
    PROTECTED_LOCK_FILENAMES.has(candidate) ||
    matchesLockInitTempPattern(candidate) ||
    matchesJournalOrSibling(candidate, SECRET_STORE_LAYOUT_JOURNAL_FILENAME) ||
    matchesJournalOrSibling(candidate, ENVIRONMENT_RESTORE_JOURNAL_FILENAME)
  );
};

const isBackupRollbackBasename = (name: string, foldCaseAndNfc: boolean): boolean => {
  const candidate = normalizeForComparison(name, foldCaseAndNfc);
  return (
    candidate.startsWith(BACKUP_ROLLBACK_PREFIX) && candidate.length > BACKUP_ROLLBACK_PREFIX.length
  );
};

const pathComponents = (path: Path.Path, value: string): ReadonlyArray<string> => {
  const anchor = path.parse(value).root;
  return [anchor, ...value.slice(anchor.length).split(path.sep).filter(Boolean)];
};

const matchesChildOfResolvedRoot = (
  path: Path.Path,
  candidate: ResolvedPath,
  root: ResolvedPath,
  foldCaseAndNfc: boolean,
  directOnly: boolean,
  matchChild: (segment: string, foldCaseAndNfc: boolean) => boolean,
): boolean => {
  const candidateParts = pathComponents(path, candidate.path);
  const rootParts = pathComponents(path, root.path);
  if (
    directOnly
      ? candidateParts.length !== rootParts.length + 1
      : candidateParts.length < rootParts.length + 1
  ) {
    return false;
  }
  for (let index = 0; index < rootParts.length; index += 1) {
    const expected = rootParts[index];
    const actual = candidateParts[index];
    if (actual === undefined || expected === undefined) return false;
    if (
      normalizeForComparison(actual, foldCaseAndNfc) !==
      normalizeForComparison(expected, foldCaseAndNfc)
    ) {
      return false;
    }
  }
  const segment = candidateParts[rootParts.length];
  if (segment === undefined) return false;
  return matchChild(segment, foldCaseAndNfc);
};

const matchesExactProtectedPath = (
  path: Path.Path,
  lexicalCandidate: string,
  stateDirPath: string,
  baseDirPath: string,
  secretsDirPath: string,
  foldCaseAndNfc: boolean,
): boolean => {
  if (isWithinExactRoot(path, lexicalCandidate, secretsDirPath, foldCaseAndNfc)) return true;
  for (const subdir of PROTECTED_STATE_SUBDIRECTORIES) {
    if (
      isWithinExactRoot(path, lexicalCandidate, path.join(stateDirPath, subdir), foldCaseAndNfc)
    ) {
      return true;
    }
  }
  if (
    isWithinExactRoot(
      path,
      lexicalCandidate,
      path.join(stateDirPath, "library", "undo"),
      foldCaseAndNfc,
    )
  ) {
    return true;
  }
  if (
    normalizeForComparison(path.dirname(lexicalCandidate), foldCaseAndNfc) ===
      normalizeForComparison(stateDirPath, foldCaseAndNfc) &&
    isProtectedStateFileBasename(path.basename(lexicalCandidate), foldCaseAndNfc)
  ) {
    return true;
  }
  if (
    isWithinExactRoot(
      path,
      lexicalCandidate,
      path.join(baseDirPath, PRIVATE_KEYS_DIRNAME),
      foldCaseAndNfc,
    )
  ) {
    return true;
  }
  const candidateParts = pathComponents(path, lexicalCandidate);
  const baseParts = pathComponents(path, baseDirPath);
  if (
    candidateParts.length > baseParts.length &&
    baseParts.every(
      (expected, index) =>
        normalizeForComparison(candidateParts[index] ?? "", foldCaseAndNfc) ===
        normalizeForComparison(expected, foldCaseAndNfc),
    )
  ) {
    const firstSegment = candidateParts[baseParts.length];
    if (firstSegment !== undefined && isBackupRollbackBasename(firstSegment, foldCaseAndNfc)) {
      return true;
    }
  }
  return false;
};

const relativePosixWithin = (
  path: Path.Path,
  canonicalRoot: string,
  target: string,
  foldCaseAndNfc: boolean,
): string | null => {
  const rootParts = pathComponents(path, canonicalRoot);
  const targetParts = pathComponents(path, target);
  if (targetParts.length < rootParts.length) return null;
  for (let index = 0; index < rootParts.length; index += 1) {
    if (
      normalizeForComparison(targetParts[index]!, foldCaseAndNfc) !==
      normalizeForComparison(rootParts[index]!, foldCaseAndNfc)
    ) {
      return null;
    }
  }
  if (targetParts.length === rootParts.length) return "";
  return targetParts.slice(rootParts.length).join("/");
};

const deduplicateResolvedRoots = (
  roots: ReadonlyArray<ResolvedPath>,
): ReadonlyArray<ResolvedPath> => {
  const seen = new Set<string>();
  const unique: Array<ResolvedPath> = [];
  for (const root of roots) {
    if (seen.has(root.path)) continue;
    seen.add(root.path);
    unique.push(root);
  }
  return unique;
};

/**
 * Builds the precomputed protected-root view once from explicit server directories.
 * Subsequent checks perform zero root discovery and zero directory reads.
 */
export const makeServerInternalPathGuardForDirs = Effect.fn(
  "ServerInternalPaths.makeServerInternalPathGuardForDirs",
)(function* (dirs: {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly secretsDir?: string | undefined;
}) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  // On Darwin and Windows, fold case and normalize to NFC on every comparison so protection
  // never depends on caller spelling (case-variant siblings on case-sensitive APFS are over-protected).
  const foldCaseAndNfc = platform === "darwin" || platform === "win32";

  const resolve = (value: string) =>
    realPathThroughExisting(path, value).pipe(
      Effect.map((resolved): ResolvedPath => {
        if (resolved !== null) return resolved;
        const lexical = path.resolve(value);
        return { path: lexical, missing: lexical.split(path.sep).length };
      }),
    );

  const lexicalStateDir = path.resolve(dirs.stateDir);
  const lexicalBaseDir = path.resolve(dirs.baseDir);
  const lexicalSecretsDir = path.resolve(dirs.secretsDir ?? path.join(dirs.stateDir, "secrets"));

  const [stateDir, baseDir, secretsDir, stateSubdirs, skillUndoDir, privateKeysDir] =
    yield* Effect.all(
      [
        resolve(lexicalStateDir),
        resolve(lexicalBaseDir),
        resolve(lexicalSecretsDir),
        Effect.forEach(
          PROTECTED_STATE_SUBDIRECTORIES,
          (subdir) => resolve(path.join(lexicalStateDir, subdir)),
          { concurrency: "unbounded" },
        ),
        resolve(path.join(lexicalStateDir, "library", "undo")),
        resolve(path.join(lexicalBaseDir, PRIVATE_KEYS_DIRNAME)),
      ],
      { concurrency: "unbounded" },
    );

  const fileDescriptorRoots: ReadonlyArray<ResolvedPath> = [
    { path: path.resolve("/dev/fd"), missing: 0 },
    ...(platform === "linux"
      ? [
          { path: path.resolve("/proc/self/fd"), missing: 0 },
          { path: path.resolve("/proc/thread-self/fd"), missing: 0 },
        ]
      : []),
  ];

  const protectedDirectoryRoots = deduplicateResolvedRoots([
    secretsDir,
    ...stateSubdirs,
    ...PROTECTED_STATE_SUBDIRECTORIES.map((subdir) => ({
      path: path.join(stateDir.path, subdir),
      missing: stateDir.missing + 1,
    })),
    skillUndoDir,
    { path: path.join(stateDir.path, "library", "undo"), missing: stateDir.missing + 2 },
    privateKeysDir,
    { path: path.join(baseDir.path, PRIVATE_KEYS_DIRNAME), missing: baseDir.missing + 1 },
  ]);

  const staticRoots = deduplicateResolvedRoots([
    ...protectedDirectoryRoots,
    ...fileDescriptorRoots,
  ]);

  const isProtectedResolvedPath = (candidate: ResolvedPath): boolean => {
    for (const root of staticRoots) {
      if (isWithinResolvedRoot(path, candidate, root, foldCaseAndNfc ? "always" : false)) {
        return true;
      }
    }
    if (
      matchesChildOfResolvedRoot(
        path,
        candidate,
        stateDir,
        foldCaseAndNfc,
        true,
        isProtectedStateFileBasename,
      )
    ) {
      return true;
    }
    if (
      matchesChildOfResolvedRoot(
        path,
        candidate,
        baseDir,
        foldCaseAndNfc,
        false,
        isBackupRollbackBasename,
      )
    ) {
      return true;
    }
    return false;
  };

  const isProtectedCanonicalPath = (canonicalPath: string): boolean => {
    if (
      matchesExactProtectedPath(
        path,
        canonicalPath,
        lexicalStateDir,
        lexicalBaseDir,
        lexicalSecretsDir,
        foldCaseAndNfc,
      ) ||
      matchesExactProtectedPath(
        path,
        canonicalPath,
        stateDir.path,
        baseDir.path,
        secretsDir.path,
        foldCaseAndNfc,
      )
    ) {
      return true;
    }
    return isProtectedResolvedPath({ path: canonicalPath, missing: 0 });
  };

  const isProtectedPath = Effect.fn("ServerInternalPaths.isProtectedPath")(function* (
    filePath: string,
  ) {
    const lexical = path.resolve(filePath);
    if (
      matchesExactProtectedPath(
        path,
        lexical,
        lexicalStateDir,
        lexicalBaseDir,
        lexicalSecretsDir,
        foldCaseAndNfc,
      ) ||
      matchesExactProtectedPath(
        path,
        lexical,
        stateDir.path,
        baseDir.path,
        secretsDir.path,
        foldCaseAndNfc,
      )
    ) {
      return true;
    }

    const resolvedFile = yield* resolve(lexical);
    if (isProtectedResolvedPath(resolvedFile)) return true;

    const leafName = path.basename(lexical);
    if (isProtectedStateFileBasename(leafName, foldCaseAndNfc)) {
      const lexicalParent = path.dirname(lexical);
      if (lexicalParent !== lexical) {
        const resolvedParent = yield* resolve(lexicalParent);
        const throughParent = path.join(resolvedParent.path, leafName);
        if (
          matchesExactProtectedPath(
            path,
            throughParent,
            stateDir.path,
            baseDir.path,
            secretsDir.path,
            foldCaseAndNfc,
          ) ||
          matchesChildOfResolvedRoot(
            path,
            { path: throughParent, missing: resolvedParent.missing + 1 },
            stateDir,
            foldCaseAndNfc,
            true,
            isProtectedStateFileBasename,
          )
        ) {
          return true;
        }
      }
    }

    const parts = pathComponents(path, lexical);
    for (let index = 1; index < parts.length; index += 1) {
      const segment = parts[index]!;
      const normalizedSegment = normalizeForComparison(segment, foldCaseAndNfc);
      if (
        !PROTECTED_SEGMENT_MARKERS.has(normalizedSegment) &&
        !isBackupRollbackBasename(segment, foldCaseAndNfc)
      ) {
        continue;
      }
      const prefix = path.join(parts[0]!, ...parts.slice(1, index));
      const resolvedPrefix = yield* resolve(prefix);
      const throughPrefix = path.join(resolvedPrefix.path, segment);
      if (
        matchesExactProtectedPath(
          path,
          throughPrefix,
          stateDir.path,
          baseDir.path,
          secretsDir.path,
          foldCaseAndNfc,
        )
      ) {
        return true;
      }
    }

    return false;
  });

  const protectedSubpathsWithin = (canonicalRoot: string): ReadonlyArray<string> => {
    const normalizedRoot = path.resolve(canonicalRoot);
    const subpaths = new Set<string>();
    for (const root of protectedDirectoryRoots) {
      const rel = relativePosixWithin(path, normalizedRoot, root.path, foldCaseAndNfc);
      if (rel !== null && rel !== "") {
        subpaths.add(rel);
      }
    }
    return [...subpaths];
  };

  const gitExcludePathspecsWithin = (canonicalRoot: string): ReadonlyArray<string> => {
    const normalizedRoot = path.resolve(canonicalRoot);
    const specs = new Set<string>();
    for (const subpath of protectedSubpathsWithin(normalizedRoot)) {
      specs.add(`:(exclude,literal)${subpath}`);
    }
    const relStateDir = relativePosixWithin(path, normalizedRoot, stateDir.path, foldCaseAndNfc);
    if (relStateDir !== null) {
      const prefix = relStateDir === "" ? "" : `${relStateDir}/`;
      for (const glob of STATE_FILE_EXCLUDE_GLOBS) {
        specs.add(`:(glob,exclude)${prefix}${glob}`);
      }
    }
    const relBaseDir = relativePosixWithin(path, normalizedRoot, baseDir.path, foldCaseAndNfc);
    if (relBaseDir !== null) {
      const prefix = relBaseDir === "" ? "" : `${relBaseDir}/`;
      specs.add(`:(glob,exclude)${prefix}${BACKUP_ROLLBACK_PREFIX}*`);
    }
    return [...specs];
  };

  return {
    isProtectedCanonicalPath,
    isProtectedResolvedPath,
    isProtectedPath,
    protectedSubpathsWithin,
    gitExcludePathspecsWithin,
  } satisfies ServerInternalPathGuard;
});

const cachedGuardsByConfig = new WeakMap<
  ServerConfig.ServerConfig["Service"],
  Map<NodeJS.Platform, ServerInternalPathGuard>
>();

/** Builds (and memoizes per `ServerConfig` instance) the prebuilt guard without requiring `ServerConfig` in `R`. */
export const makeServerInternalPathGuardForConfig = Effect.fn(
  "ServerInternalPaths.makeServerInternalPathGuardForConfig",
)(function* (config: ServerConfig.ServerConfig["Service"]) {
  const platform = yield* HostProcess.Platform;
  const byPlatform = cachedGuardsByConfig.get(config);
  const cached = byPlatform?.get(platform);
  if (cached !== undefined) return cached;
  const guard = yield* makeServerInternalPathGuardForDirs({
    baseDir: config.baseDir,
    stateDir: config.stateDir,
    secretsDir: config.secretsDir,
  });
  const next = byPlatform ?? new Map<NodeJS.Platform, ServerInternalPathGuard>();
  next.set(platform, guard);
  cachedGuardsByConfig.set(config, next);
  return guard;
});

/** Builds (and memoizes per `ServerConfig`) the single owner for server-internal protected paths. */
export const makeServerInternalPathGuard = Effect.flatMap(
  ServerConfig.ServerConfig,
  makeServerInternalPathGuardForConfig,
);

/** Builds a check for the server's own state files, which client file reads do not serve. */
export const makeIsServerInternalPath = Effect.map(
  makeServerInternalPathGuard,
  (guard) => guard.isProtectedPath,
);

/**
 * Formats the server-internal protected path lines for the triage context file from the same
 * constants enforced by `makeServerInternalPathGuard`.
 */
export function describeProtectedTriagePaths(
  input: {
    readonly baseDir?: string | undefined;
    readonly stateDir: string;
    readonly secretsDir: string;
  },
  path: Pick<Path.Path, "join" | "dirname">,
): ReadonlyArray<string> {
  const baseDir = input.baseDir ?? path.dirname(input.stateDir);
  return [
    `- Secrets dir (NEVER read this): ${input.secretsDir}`,
    `- Secrets v2 store (NEVER read this): ${path.join(input.stateDir, SECRET_STORE_V2_DIRNAME)}`,
    `- Secret store transition dirs (NEVER read these): ${path.join(input.stateDir, SECRET_STORE_TRANSITION_DIR)}, ${path.join(input.stateDir, SECRET_STORE_PLAN_TRANSITION_DIRNAME)}`,
    `- Secret store journals and temp siblings (NEVER read these): ${path.join(input.stateDir, `${SECRET_STORE_LAYOUT_JOURNAL_FILENAME}*`)}, ${path.join(input.stateDir, `.${SECRET_STORE_LAYOUT_JOURNAL_FILENAME}.*`)}, ${path.join(input.stateDir, `${ENVIRONMENT_RESTORE_JOURNAL_FILENAME}*`)}, ${path.join(input.stateDir, `.${ENVIRONMENT_RESTORE_JOURNAL_FILENAME}.*`)}`,
    `- Secret store locks and SQLite/temp siblings (NEVER read these): ${path.join(input.stateDir, SECRET_STORE_LOCK_FILENAME)} (plus -journal/-wal/-shm and ${path.join(input.stateDir, `.${SECRET_STORE_LOCK_FILENAME}.*.tmp*`)}), ${path.join(input.stateDir, SECRET_STORE_WRITE_LOCK_FILENAME)} (plus -journal/-wal/-shm and ${path.join(input.stateDir, `.${SECRET_STORE_WRITE_LOCK_FILENAME}.*.tmp*`)})`,
    `- Delivered secret request files (NEVER read these): ${path.join(input.stateDir, SECRET_REQUEST_FILES_DIRNAME)}`,
    `- Server locks dir (NEVER read this): ${path.join(input.stateDir, SERVER_LOCKS_DIRNAME)}`,
    `- Backup restore staging dir (NEVER read this): ${path.join(input.stateDir, BACKUP_RESTORE_DIRNAME)}`,
    `- Skill undo store (NEVER read this): ${path.join(input.stateDir, "library", "undo")}`,
    `- Private keys dir (NEVER read this): ${path.join(baseDir, PRIVATE_KEYS_DIRNAME)}`,
    `- Backup rollback dirs (NEVER read these): ${path.join(baseDir, `${BACKUP_ROLLBACK_PREFIX}*`)}`,
  ];
}
