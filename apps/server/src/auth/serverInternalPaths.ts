// @effect-diagnostics nodeBuiltinImport:off - Protected inode proof uses lstat and readdir without following links.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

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

const PROTECTED_STATE_SUBDIRECTORY_SET: ReadonlySet<string> = new Set(
  PROTECTED_STATE_SUBDIRECTORIES,
);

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

export interface ProtectedFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly nlink: bigint;
}

export interface ServerInternalPathGuard {
  /** True when `filePath` (lexically or canonically) falls in any protected root or artifact. */
  readonly isProtectedPath: (filePath: string) => Effect.Effect<boolean>;
  /**
   * True when an opened regular file's identity matches any protected file or cannot be proved
   * disjoint from owned protected trees on the same device.
   */
  readonly isProtectedFileIdentity: (info: ProtectedFileIdentity) => Effect.Effect<boolean>;
  /** Combined proof for a checked descriptor: path and inode must both be outside protected storage. */
  readonly isProtectedOpenedFile: (
    canonicalPath: string,
    info: ProtectedFileIdentity,
  ) => Effect.Effect<boolean>;
}

const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

const matchesLockInitTempPattern = (name: string): boolean => {
  const baseName = name.endsWith("-journal") ? name.slice(0, -"-journal".length) : name;
  return (
    SECRET_STORE_LOCK_TEMP_PATTERN.test(baseName) ||
    SECRET_STORE_WRITE_LOCK_TEMP_PATTERN.test(baseName)
  );
};

const matchesJournalOrSibling = (name: string, journalName: string): boolean =>
  name === journalName || name.startsWith(`${journalName}.`) || name.startsWith(`.${journalName}.`);

const isProtectedStateFileBasename = (name: string, ignoreCase: boolean): boolean => {
  const candidate = ignoreCase ? name.toLowerCase() : name;
  if (candidate.includes(".sqlite")) {
    return true;
  }
  if (PROTECTED_LOCK_FILENAMES.has(candidate)) {
    return true;
  }
  if (matchesLockInitTempPattern(candidate)) {
    return true;
  }
  if (matchesJournalOrSibling(candidate, SECRET_STORE_LAYOUT_JOURNAL_FILENAME)) {
    return true;
  }
  if (matchesJournalOrSibling(candidate, ENVIRONMENT_RESTORE_JOURNAL_FILENAME)) {
    return true;
  }
  return false;
};

const isBackupRollbackBasename = (name: string, ignoreCase: boolean): boolean => {
  const candidate = ignoreCase ? name.toLowerCase() : name;
  return (
    candidate.startsWith(BACKUP_ROLLBACK_PREFIX) && candidate.length > BACKUP_ROLLBACK_PREFIX.length
  );
};

const pathComponents = (path: Path.Path, value: string): ReadonlyArray<string> => {
  const anchor = path.parse(value).root;
  return [anchor, ...value.slice(anchor.length).split(path.sep).filter(Boolean)];
};

const isDirectChildOfResolvedRoot = (
  path: Path.Path,
  candidate: ResolvedPath,
  root: ResolvedPath,
  ignoreMissingCase: boolean,
  matchLeaf: (leaf: string, ignoreCase: boolean) => boolean,
): boolean => {
  const candidateParts = pathComponents(path, candidate.path);
  const rootParts = pathComponents(path, root.path);
  if (candidateParts.length !== rootParts.length + 1) {
    return false;
  }
  const existing = candidateParts.length - candidate.missing;
  for (let index = 0; index < rootParts.length; index += 1) {
    const expected = rootParts[index];
    const actual = candidateParts[index];
    if (actual === undefined || expected === undefined) {
      return false;
    }
    const matches =
      !ignoreMissingCase || index < existing
        ? actual === expected
        : actual.toLowerCase() === expected.toLowerCase();
    if (!matches) {
      return false;
    }
  }
  const leaf = candidateParts[rootParts.length];
  if (leaf === undefined) {
    return false;
  }
  const ignoreLeafCase = ignoreMissingCase && candidate.missing > 0;
  return matchLeaf(leaf, ignoreLeafCase);
};

const isWithinPrefixChildOfResolvedRoot = (
  path: Path.Path,
  candidate: ResolvedPath,
  root: ResolvedPath,
  ignoreMissingCase: boolean,
  matchChild: (segment: string, ignoreCase: boolean) => boolean,
): boolean => {
  const candidateParts = pathComponents(path, candidate.path);
  const rootParts = pathComponents(path, root.path);
  if (candidateParts.length < rootParts.length + 1) {
    return false;
  }
  const existing = candidateParts.length - candidate.missing;
  for (let index = 0; index < rootParts.length; index += 1) {
    const expected = rootParts[index];
    const actual = candidateParts[index];
    if (actual === undefined || expected === undefined) {
      return false;
    }
    const matches =
      !ignoreMissingCase || index < existing
        ? actual === expected
        : actual.toLowerCase() === expected.toLowerCase();
    if (!matches) {
      return false;
    }
  }
  const childSegment = candidateParts[rootParts.length];
  if (childSegment === undefined) {
    return false;
  }
  const ignoreChildCase = ignoreMissingCase && rootParts.length >= existing;
  return matchChild(childSegment, ignoreChildCase);
};

const matchesExactProtectedPath = (
  path: Path.Path,
  lexicalCandidate: string,
  stateDirPath: string,
  baseDirPath: string,
  secretsDirPath: string,
): boolean => {
  if (isWithinExactRoot(path, lexicalCandidate, secretsDirPath)) {
    return true;
  }
  for (const subdir of PROTECTED_STATE_SUBDIRECTORIES) {
    if (isWithinExactRoot(path, lexicalCandidate, path.join(stateDirPath, subdir))) {
      return true;
    }
  }
  if (isWithinExactRoot(path, lexicalCandidate, path.join(stateDirPath, "library", "undo"))) {
    return true;
  }
  if (
    path.dirname(lexicalCandidate) === stateDirPath &&
    isProtectedStateFileBasename(path.basename(lexicalCandidate), false)
  ) {
    return true;
  }
  if (isWithinExactRoot(path, lexicalCandidate, path.join(baseDirPath, PRIVATE_KEYS_DIRNAME))) {
    return true;
  }
  const relativeToBase = path.relative(baseDirPath, lexicalCandidate);
  if (
    relativeToBase !== "" &&
    relativeToBase !== ".." &&
    !relativeToBase.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativeToBase)
  ) {
    const firstSegment = relativeToBase.split(path.sep)[0];
    if (firstSegment !== undefined && isBackupRollbackBasename(firstSegment, false)) {
      return true;
    }
  }
  return false;
};

type ProtectedTreeScanResult = "matched" | "clean" | "uncertain";

async function scanDirectoryForIdentity(
  path: Path.Path,
  rootDir: string,
  target: ProtectedFileIdentity,
  failOnSymlinkChild: boolean,
): Promise<ProtectedTreeScanResult> {
  const stack: Array<string> = [rootDir];
  while (stack.length > 0) {
    const currentDir = stack.pop()!;
    let entries: Array<string>;
    try {
      entries = await NodeFSP.readdir(currentDir);
    } catch (cause) {
      const code = errnoCodeOf(cause);
      if (code === "ENOENT" || code === "ENOTDIR") {
        continue;
      }
      return "uncertain";
    }
    for (const entryName of entries) {
      const entryPath = path.join(currentDir, entryName);
      let stat: NodeFS.BigIntStats;
      try {
        stat = await NodeFSP.lstat(entryPath, { bigint: true });
      } catch (cause) {
        const code = errnoCodeOf(cause);
        if (code === "ENOENT" || code === "ENOTDIR") {
          continue;
        }
        return "uncertain";
      }
      if (stat.isSymbolicLink()) {
        if (failOnSymlinkChild) {
          return "uncertain";
        }
        continue;
      }
      if (stat.dev === target.dev && stat.ino === target.ino) {
        return "matched";
      }
      if (stat.isDirectory() && stat.dev === target.dev) {
        stack.push(entryPath);
      }
    }
  }
  return "clean";
}

async function inspectProtectedRootEntry(
  path: Path.Path,
  entryPath: string,
  target: ProtectedFileIdentity,
  failOnSymlinkChild: boolean,
): Promise<ProtectedTreeScanResult> {
  let stat: NodeFS.BigIntStats;
  try {
    stat = await NodeFSP.lstat(entryPath, { bigint: true });
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return "clean";
    }
    return "uncertain";
  }
  if (stat.isSymbolicLink()) {
    return "uncertain";
  }
  if (stat.dev === target.dev && stat.ino === target.ino) {
    return "matched";
  }
  if (stat.isDirectory() && stat.dev === target.dev) {
    return scanDirectoryForIdentity(path, entryPath, target, failOnSymlinkChild);
  }
  return "clean";
}

async function resolveDirectoryForIdentityScan(
  directoryPath: string,
): Promise<
  | { readonly status: "absent" }
  | { readonly status: "directory"; readonly canonicalPath: string }
  | { readonly status: "uncertain" }
> {
  try {
    await NodeFSP.lstat(directoryPath);
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "absent" };
    }
    return { status: "uncertain" };
  }
  let canonicalPath: string;
  try {
    canonicalPath = await NodeFSP.realpath(directoryPath);
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "absent" };
    }
    return { status: "uncertain" };
  }
  try {
    const stat = await NodeFSP.stat(canonicalPath, { bigint: true });
    return stat.isDirectory() ? { status: "directory", canonicalPath } : { status: "uncertain" };
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "absent" };
    }
    return { status: "uncertain" };
  }
}

/**
 * Builds the single owner for server-internal protected paths and opened-file identity checks
 * from explicit server directories (used by services that carry `ProviderHostPaths`).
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
  const ignoreMissingCase = platform === "darwin" || platform === "win32";

  const resolve = (value: string) =>
    realPathThroughExisting(path, value).pipe(
      Effect.map((resolved): ResolvedPath => {
        if (resolved !== null) {
          return resolved;
        }
        const lexical = path.resolve(value);
        return { path: lexical, missing: lexical.split(path.sep).length };
      }),
    );

  const lexicalStateDir = path.resolve(dirs.stateDir);
  const lexicalBaseDir = path.resolve(dirs.baseDir);
  const lexicalSecretsDir = path.resolve(dirs.secretsDir ?? path.join(dirs.stateDir, "secrets"));
  const fileDescriptorRoots: ReadonlyArray<ResolvedPath> = [
    { path: path.resolve("/dev/fd"), missing: 0 },
    ...(platform === "linux"
      ? [
          { path: path.resolve("/proc/self/fd"), missing: 0 },
          { path: path.resolve("/proc/thread-self/fd"), missing: 0 },
        ]
      : []),
  ];

  const isProtectedResolvedCandidate = (
    candidate: ResolvedPath,
    roots: {
      readonly stateDir: ResolvedPath;
      readonly baseDir: ResolvedPath;
      readonly secretsDir: ResolvedPath;
      readonly stateSubdirs: ReadonlyArray<ResolvedPath>;
      readonly skillUndoDir: ResolvedPath;
      readonly privateKeysDir: ResolvedPath;
    },
  ): boolean => {
    if (isWithinResolvedRoot(path, candidate, roots.secretsDir, ignoreMissingCase)) {
      return true;
    }
    for (const subdir of roots.stateSubdirs) {
      if (isWithinResolvedRoot(path, candidate, subdir, ignoreMissingCase)) {
        return true;
      }
    }
    if (isWithinResolvedRoot(path, candidate, roots.skillUndoDir, ignoreMissingCase)) {
      return true;
    }
    if (
      isDirectChildOfResolvedRoot(
        path,
        candidate,
        roots.stateDir,
        ignoreMissingCase,
        isProtectedStateFileBasename,
      )
    ) {
      return true;
    }
    if (isWithinResolvedRoot(path, candidate, roots.privateKeysDir, ignoreMissingCase)) {
      return true;
    }
    if (
      isWithinPrefixChildOfResolvedRoot(
        path,
        candidate,
        roots.baseDir,
        ignoreMissingCase,
        isBackupRollbackBasename,
      )
    ) {
      return true;
    }
    for (const fdRoot of fileDescriptorRoots) {
      if (isWithinResolvedRoot(path, candidate, fdRoot, ignoreMissingCase)) {
        return true;
      }
    }
    return false;
  };

  const isProtectedPath = Effect.fn("ServerInternalPaths.isProtectedPath")(function* (
    filePath: string,
  ) {
    const lexical = path.resolve(filePath);
    if (
      matchesExactProtectedPath(path, lexical, lexicalStateDir, lexicalBaseDir, lexicalSecretsDir)
    ) {
      return true;
    }

    const [resolvedFile, stateDir, baseDir, secretsDir] = yield* Effect.all(
      [
        resolve(filePath),
        resolve(lexicalStateDir),
        resolve(lexicalBaseDir),
        resolve(lexicalSecretsDir),
      ],
      { concurrency: "unbounded" },
    );

    if (matchesExactProtectedPath(path, lexical, stateDir.path, baseDir.path, secretsDir.path)) {
      return true;
    }

    const stateSubdirs: ReadonlyArray<ResolvedPath> = yield* Effect.forEach(
      PROTECTED_STATE_SUBDIRECTORIES,
      (subdir) => resolve(path.join(lexicalStateDir, subdir)),
      { concurrency: "unbounded" },
    );
    const [skillUndoDir, privateKeysDir] = yield* Effect.all(
      [
        resolve(path.join(lexicalStateDir, "library", "undo")),
        resolve(path.join(lexicalBaseDir, PRIVATE_KEYS_DIRNAME)),
      ],
      { concurrency: "unbounded" },
    );
    const resolvedRoots = {
      stateDir,
      baseDir,
      secretsDir,
      stateSubdirs,
      skillUndoDir,
      privateKeysDir,
    };

    if (isProtectedResolvedCandidate(resolvedFile, resolvedRoots)) {
      return true;
    }

    // Check the path through its canonicalized parent without following the leaf symlink, so a
    // symlink placed directly inside a protected directory or at a protected direct file is caught
    // even when reached through a host symlink such as /var -> /private/var.
    const lexicalParent = path.dirname(lexical);
    if (lexicalParent !== lexical) {
      const resolvedParent = yield* resolve(lexicalParent);
      const leafName = path.basename(lexical);
      const throughParent = path.join(resolvedParent.path, leafName);
      if (
        matchesExactProtectedPath(path, throughParent, stateDir.path, baseDir.path, secretsDir.path)
      ) {
        return true;
      }
      const parentCandidate: ResolvedPath = {
        path: throughParent,
        missing: resolvedParent.missing + 1,
      };
      if (
        isDirectChildOfResolvedRoot(
          path,
          parentCandidate,
          stateDir,
          false,
          isProtectedStateFileBasename,
        )
      ) {
        return true;
      }
    }

    // If a lexical ancestor matches a protected root name (for example a symlink placed AT
    // stateDir/secrets or baseDir/private-keys pointing outside), canonicalize the prefix right
    // before that segment to see whether traversal passed through a protected root.
    const parts = pathComponents(path, lexical);
    for (let index = 1; index < parts.length; index += 1) {
      const segment = parts[index]!;
      const isCandidateProtectedRootSegment =
        PROTECTED_SEGMENT_MARKERS.has(segment) || isBackupRollbackBasename(segment, false);
      if (!isCandidateProtectedRootSegment) {
        continue;
      }
      const prefix = path.join(parts[0]!, ...parts.slice(1, index));
      const resolvedPrefix = yield* resolve(prefix);
      const throughPrefix = path.join(resolvedPrefix.path, segment);
      if (
        matchesExactProtectedPath(path, throughPrefix, stateDir.path, baseDir.path, secretsDir.path)
      ) {
        return true;
      }
    }

    return false;
  });

  const isProtectedFileIdentity = Effect.fn("ServerInternalPaths.isProtectedFileIdentity")(
    function* (info: ProtectedFileIdentity) {
      if (info.ino === 0n) {
        return true;
      }
      if (info.nlink <= 1n) {
        return false;
      }

      return yield* Effect.promise(async () => {
        const stateResolution = await resolveDirectoryForIdentityScan(lexicalStateDir);
        if (stateResolution.status === "uncertain") {
          return true;
        }
        const baseResolution = await resolveDirectoryForIdentityScan(lexicalBaseDir);
        if (baseResolution.status === "uncertain") {
          return true;
        }

        const checkedRoots = new Set<string>();

        if (stateResolution.status === "directory") {
          const canonicalStateDir = stateResolution.canonicalPath;
          let stateEntries: Array<string>;
          try {
            stateEntries = await NodeFSP.readdir(canonicalStateDir);
          } catch (cause) {
            const code = errnoCodeOf(cause);
            if (code !== "ENOENT" && code !== "ENOTDIR") {
              return true;
            }
            stateEntries = [];
          }

          for (const entryName of stateEntries) {
            const lowerName = ignoreMissingCase ? entryName.toLowerCase() : entryName;
            const entryPath = path.join(canonicalStateDir, entryName);

            if (lowerName === "library") {
              const undoPath = path.join(entryPath, "undo");
              checkedRoots.add(undoPath);
              const scan = await inspectProtectedRootEntry(path, undoPath, info, false);
              if (scan !== "clean") {
                return true;
              }
              continue;
            }

            if (PROTECTED_STATE_SUBDIRECTORY_SET.has(lowerName)) {
              checkedRoots.add(entryPath);
              const scan = await inspectProtectedRootEntry(path, entryPath, info, false);
              if (scan !== "clean") {
                return true;
              }
              continue;
            }

            if (isProtectedStateFileBasename(entryName, ignoreMissingCase)) {
              const scan = await inspectProtectedRootEntry(path, entryPath, info, false);
              if (scan !== "clean") {
                return true;
              }
            }
          }
        }

        if (baseResolution.status === "directory") {
          const canonicalBaseDir = baseResolution.canonicalPath;
          let baseEntries: Array<string>;
          try {
            baseEntries = await NodeFSP.readdir(canonicalBaseDir);
          } catch (cause) {
            const code = errnoCodeOf(cause);
            if (code !== "ENOENT" && code !== "ENOTDIR") {
              return true;
            }
            baseEntries = [];
          }

          for (const entryName of baseEntries) {
            const lowerName = ignoreMissingCase ? entryName.toLowerCase() : entryName;
            if (
              lowerName === PRIVATE_KEYS_DIRNAME ||
              isBackupRollbackBasename(entryName, ignoreMissingCase)
            ) {
              const entryPath = path.join(canonicalBaseDir, entryName);
              checkedRoots.add(entryPath);
              const scan = await inspectProtectedRootEntry(path, entryPath, info, false);
              if (scan !== "clean") {
                return true;
              }
            }
          }
        }

        // Also scan secretsDir directly if it was configured outside stateDir/secrets.
        const defaultSecretsPath = path.join(lexicalStateDir, "secrets");
        if (lexicalSecretsDir !== defaultSecretsPath) {
          const secretsResolution = await resolveDirectoryForIdentityScan(lexicalSecretsDir);
          if (secretsResolution.status === "uncertain") {
            return true;
          }
          if (
            secretsResolution.status === "directory" &&
            !checkedRoots.has(secretsResolution.canonicalPath)
          ) {
            const scan = await inspectProtectedRootEntry(
              path,
              secretsResolution.canonicalPath,
              info,
              false,
            );
            if (scan !== "clean") {
              return true;
            }
          }
        }

        return false;
      });
    },
  );

  const isProtectedOpenedFile = Effect.fn("ServerInternalPaths.isProtectedOpenedFile")(function* (
    canonicalPath: string,
    info: ProtectedFileIdentity,
  ) {
    if (yield* isProtectedPath(canonicalPath)) {
      return true;
    }
    return yield* isProtectedFileIdentity(info);
  });

  return {
    isProtectedPath,
    isProtectedFileIdentity,
    isProtectedOpenedFile,
  } satisfies ServerInternalPathGuard;
});

/**
 * Builds the single owner for server-internal protected paths and opened-file identity checks.
 * Guarded surfaces must call this guard and `MediaFile` rather than duplicating path predicates.
 */
export const makeServerInternalPathGuard = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  return yield* makeServerInternalPathGuardForDirs({
    baseDir: config.baseDir,
    stateDir: config.stateDir,
    secretsDir: config.secretsDir,
  });
});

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
    `- Secret store journals and locks (NEVER read these): ${path.join(input.stateDir, SECRET_STORE_LAYOUT_JOURNAL_FILENAME)}, ${path.join(input.stateDir, ENVIRONMENT_RESTORE_JOURNAL_FILENAME)}, ${path.join(input.stateDir, SECRET_STORE_LOCK_FILENAME)}, ${path.join(input.stateDir, SECRET_STORE_WRITE_LOCK_FILENAME)}`,
    `- Delivered secret request files (NEVER read these): ${path.join(input.stateDir, SECRET_REQUEST_FILES_DIRNAME)}`,
    `- Server locks dir (NEVER read this): ${path.join(input.stateDir, SERVER_LOCKS_DIRNAME)}`,
    `- Backup restore staging dir (NEVER read this): ${path.join(input.stateDir, BACKUP_RESTORE_DIRNAME)}`,
    `- Skill undo store (NEVER read this): ${path.join(input.stateDir, "library", "undo")}`,
    `- Private keys dir (NEVER read this): ${path.join(baseDir, PRIVATE_KEYS_DIRNAME)}`,
    `- Backup rollback dirs (NEVER read these): ${path.join(baseDir, `${BACKUP_ROLLBACK_PREFIX}*`)}`,
  ];
}
