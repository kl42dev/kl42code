// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import {
  createExclusiveFileInCheckedDirectory,
  statInCheckedDirectory,
} from "../assets/CheckedDirectory.ts";
import { openMediaFile, openWritableMediaFile, readMediaFileHeader } from "../assets/MediaFile.ts";
import { makeServerInternalPathGuard } from "../auth/serverInternalPaths.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";
import { toHostDrivePath } from "./hostDrivePath.ts";

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;

// NTFS reaches .git through trailing dots/spaces, stream suffixes and GIT~1; compare uppercased names.
const isGitMetadataName = (segment: string) => {
  const name = (segment.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return name === ".GIT" || name === "GIT~1";
};

export class WorkspaceFileSystemOperationError extends Schema.TaggedError<WorkspaceFileSystemOperationError>()(
  "WorkspaceFileSystemOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    operationPath: Schema.String,
    operation: Schema.Literals([
      "realpath-workspace-root",
      "realpath-target",
      "open",
      "stat",
      "read",
      "close",
      "make-directory",
      "write-file",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workspace file operation '${this.operation}' failed at '${this.operationPath}' for resolved path '${this.resolvedPath}' (requested as '${this.relativePath}' in '${this.workspaceRoot}').`;
  }
}

export class WorkspaceFilePathEscapeError extends Schema.TaggedError<WorkspaceFilePathEscapeError>()(
  "WorkspaceFilePathEscapeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedWorkspaceRoot: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' resolves outside workspace root '${this.workspaceRoot}'.`;
  }
}

export class WorkspacePathNotFileError extends Schema.TaggedError<WorkspacePathNotFileError>()(
  "WorkspacePathNotFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is not a file: ${this.resolvedPath}`;
  }
}

export class WorkspaceBinaryFileError extends Schema.TaggedError<WorkspaceBinaryFileError>()(
  "WorkspaceBinaryFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' is binary and cannot be previewed as text.`;
  }
}

export const WorkspaceFileSystemError = Schema.Union([
  WorkspaceFileSystemOperationError,
  WorkspaceFilePathEscapeError,
  WorkspacePathNotFileError,
  WorkspaceBinaryFileError,
]);
export type WorkspaceFileSystemError = typeof WorkspaceFileSystemError.Type;

export class WorkspaceFileSystem extends Context.Service<
  WorkspaceFileSystem,
  {
    readonly getMetadata: (
      input: FilesystemGetMetadataInput,
    ) => Effect.Effect<FilesystemGetMetadataResult>;

    readonly readFile: (
      input: ProjectReadFileInput,
    ) => Effect.Effect<
      ProjectReadFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /** Writes inside a known workspace only. */
    readonly writeFile: (
      input: ProjectWriteFileInput,
    ) => Effect.Effect<
      ProjectWriteFileResult,
      | WorkspaceFileSystemError
      | WorkspacePaths.WorkspacePathOutsideRootError
      | KnownWorkspaces.UnknownWorkspaceError
    >;
  }
>()("t3/workspace/WorkspaceFileSystem") {}

const UTF8_BOM = "\uFEFF";

async function handleStartsWithUtf8Bom(handle: NodeFSP.FileHandle): Promise<boolean> {
  try {
    const buffer = Buffer.alloc(3);
    const { bytesRead } = await handle.read(buffer, 0, 3, 0);
    return bytesRead === 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  } catch {
    return false;
  }
}

async function writeAllToHandle(
  handle: NodeFSP.FileHandle,
  bytes: Uint8Array,
  needsTruncate: boolean,
): Promise<void> {
  if (needsTruncate) {
    await handle.truncate(0);
  }
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset, offset);
    if (bytesWritten <= 0) {
      throw new Error("Short write to workspace file descriptor.");
    }
    offset += bytesWritten;
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const guard = yield* makeServerInternalPathGuard;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const toHostPath = (requestedPath: string) =>
    toHostDrivePath(requestedPath).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  const metadataForPath = Effect.fnUntraced(function* (requestedPath: string) {
    const expandedPath = expandHomePath(
      yield* toHostPath(requestedPath),
      yield* HostProcess.HomeDirectory,
    );
    // Chips ask as soon as an agent's message renders, and touching a network
    // path makes Windows sign in to its host with the user's NTLM credentials.
    if (!path.isAbsolute(expandedPath) || isNetworkPath(expandedPath)) return null;
    const lexicalPath = path.resolve(expandedPath);
    if (guard.isProtectedCanonicalPath(lexicalPath)) return null;
    const canonicalPath = yield* Effect.promise(() =>
      NodeFSP.realpath(expandedPath).catch(() => null),
    );
    if (canonicalPath === null || guard.isProtectedCanonicalPath(canonicalPath)) {
      return null;
    }

    const inspectNonOpenedEntry = Effect.fnUntraced(function* (allowRegularFile: boolean) {
      const checked = yield* statInCheckedDirectory(canonicalPath, { guard }).pipe(
        Effect.orElseSucceed(() => ({ status: "refused" }) as const),
      );
      if (checked.status === "ok") {
        if (checked.stat.kind === "directory") return { kind: "directory" as const };
        if (checked.stat.kind === "file") {
          return allowRegularFile
            ? ({ kind: "file", byteLength: Number(checked.stat.size) } as const)
            : null;
        }
        return { kind: "other" as const };
      }
      if (checked.status !== "unsupported") return null;

      return yield* Effect.promise(async (): Promise<FilesystemEntryMetadata | null> => {
        try {
          if ((await NodeFSP.realpath(canonicalPath)) !== canonicalPath) return null;
          if (guard.isProtectedCanonicalPath(canonicalPath)) return null;
          const stat = await NodeFSP.lstat(canonicalPath, { bigint: true });
          if (stat.isSymbolicLink()) return null;
          if (stat.isDirectory()) return { kind: "directory" };
          if (stat.isFile()) {
            return allowRegularFile ? { kind: "file", byteLength: Number(stat.size) } : null;
          }
          return { kind: "other" };
        } catch {
          return null;
        }
      });
    });

    const wantsMime = path.extname(expandedPath) === "";
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const openedResult = yield* openMediaFile(canonicalPath, { guard }).pipe(Effect.result);
        if (openedResult._tag === "Failure") {
          const code =
            openedResult.failure.cause instanceof Error && "code" in openedResult.failure.cause
              ? (openedResult.failure.cause as { code?: unknown }).code
              : undefined;
          if (code === "EACCES" || code === "EPERM") {
            return yield* inspectNonOpenedEntry(true);
          }
          return null;
        }
        const opened = openedResult.success;
        if (opened === null) {
          return yield* inspectNonOpenedEntry(false);
        }
        const byteLength = Number(opened.info.size);
        let mimeType: string | undefined;
        if (wantsMime && byteLength > 0) {
          const header = yield* readMediaFileHeader(canonicalPath, opened, 512).pipe(
            Effect.orElseSucceed(() => new Uint8Array(0)),
          );
          mimeType = fileHeaderMimeType(header);
        }
        return {
          kind: "file",
          byteLength,
          ...(mimeType === undefined ? {} : { mimeType }),
        } satisfies FilesystemEntryMetadata;
      }),
    );
  });

  const getMetadata: WorkspaceFileSystem["Service"]["getMetadata"] = Effect.fn(
    "WorkspaceFileSystem.getMetadata",
  )(function* (input) {
    const paths = [...new Set(input.paths)];
    const entries = yield* Effect.forEach(paths, metadataForPath, { concurrency: 8 });
    const byPath = new Map(paths.map((value, index) => [value, entries[index] ?? null]));
    return { entries: input.paths.map((value) => byPath.get(value) ?? null) };
  });

  /** Both paths must already be real paths. */
  const isInsideRealRoot = (realWorkspaceRoot: string, realPath: string) => {
    const relative = path.relative(realWorkspaceRoot, realPath);
    return !(
      relative.startsWith(`..${path.sep}`) ||
      relative === ".." ||
      path.isAbsolute(relative)
    );
  };

  // Reject Git folders, including renamed bare repos whose config/hooks can execute; paths must be normalized.
  // Stop at linked worktrees' .git files since worktrees can sit inside bare repos.
  const isInGitFolder = async (absolutePath: string) => {
    if (absolutePath.split(path.sep).some(isGitMetadataName)) return true;
    for (let folder = path.dirname(absolutePath); ; folder = path.dirname(folder)) {
      const [head, commondir, objects, refs, dotGit] = await Promise.all(
        ["HEAD", "commondir", "objects", "refs", ".git"].map((name) =>
          NodeFSP.lstat(path.join(folder, name)).catch((error: NodeJS.ErrnoException) => {
            // Any other failure leaves the folder unknown, so the write is refused.
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
          }),
        ),
      );
      // Git recognizes HEAD with commondir or objects/refs as a repository.
      if (head && (commondir || (objects && refs))) return true;
      if (dotGit?.isFile() || path.dirname(folder) === folder) return false;
    }
  };

  const isProtectedOrDanglingTarget = Effect.fnUntraced(function* (candidatePath: string) {
    if (yield* guard.isProtectedPath(candidatePath)) return true;
    let cursor = candidatePath;
    for (let hops = 0; hops < 40; hops += 1) {
      const next = yield* Effect.promise(async () => {
        const tail: Array<string> = [];
        let ancestor = cursor;
        for (;;) {
          const stat = await NodeFSP.lstat(ancestor).catch(() => null);
          if (stat !== null) {
            if (!stat.isSymbolicLink()) return null;
            const linkTarget = await NodeFSP.readlink(ancestor).catch(() => null);
            if (linkTarget === null) return null;
            const resolvedLink = path.resolve(path.dirname(ancestor), linkTarget);
            return tail.length === 0 ? resolvedLink : path.join(resolvedLink, ...tail);
          }
          const parent = path.dirname(ancestor);
          if (parent === ancestor) return null;
          tail.unshift(path.basename(ancestor));
          ancestor = parent;
        }
      });
      if (next === null) return false;
      cursor = next;
      if (yield* guard.isProtectedPath(cursor)) return true;
    }
    return false;
  });

  /**
   * Workspace-relative paths must stay inside the root, symlinks included. An
   * absolute or `~/` path reads a host file in place, such as a report an agent
   * wrote to a temp directory; it gets no root check. A network path does, since
   * Windows signs in to its host with the user's NTLM credentials.
   */
  const resolveReadTarget = Effect.fn("WorkspaceFileSystem.resolveReadTarget")(function* (
    input: ProjectReadFileInput,
  ) {
    const requestedPath = input.relativePath;
    const hostPath =
      requestedPath.startsWith("~/") || requestedPath.startsWith("~\\")
        ? expandHomePath(requestedPath, yield* HostProcess.HomeDirectory)
        : yield* toHostPath(requestedPath);
    if (
      isNetworkPath(hostPath) &&
      !KnownWorkspaces.isWithinRoot(path, path.resolve(hostPath), path.resolve(input.cwd))
    ) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }
    if (path.isAbsolute(hostPath)) {
      // Native realpath hands Windows a `\\?\` path as written, `..` included,
      // so a network path must be the resolved one the check above approved.
      // Others keep POSIX `link/..` semantics, which resolving first would change.
      const absolutePath = isNetworkPath(hostPath) ? path.resolve(hostPath) : hostPath;
      const realTargetPath = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(absolutePath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: absolutePath,
            operationPath: absolutePath,
            operation: "realpath-target",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) => (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          (error) =>
            Effect.gen(function* () {
              if (
                !isNetworkPath(absolutePath) &&
                (yield* isProtectedOrDanglingTarget(absolutePath))
              ) {
                return input.allowMissing === true
                  ? null
                  : yield* new WorkspacePaths.WorkspacePathOutsideRootError({
                      workspaceRoot: input.cwd,
                      relativePath: input.relativePath,
                    });
              }
              return input.allowMissing === true ? null : yield* error;
            }),
        ),
      );
      if (realTargetPath !== null && guard.isProtectedCanonicalPath(path.resolve(absolutePath))) {
        return {
          relativePath: requestedPath,
          realTargetPath:
            input.allowMissing === true
              ? null
              : yield* new WorkspacePaths.WorkspacePathOutsideRootError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                }),
        };
      }
      return { relativePath: requestedPath, realTargetPath };
    }

    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });

    const realWorkspaceRoot = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    }).pipe(
      // Storage cleanup removes idle worktrees but keeps their path, so nothing below them exists.
      Effect.catchIf(
        (error) =>
          input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
        () => Effect.succeed(null),
      ),
    );
    if (realWorkspaceRoot === null) {
      return { relativePath: target.relativePath, realTargetPath: null };
    }
    const resolved = yield* Effect.tryPromise({
      try: async () => {
        let candidate = target.absolutePath;
        for (;;) {
          try {
            return {
              realTargetPath: path.join(
                await NodeFSP.realpath(candidate),
                path.relative(candidate, target.absolutePath),
              ),
              exists: candidate === target.absolutePath,
            };
          } catch (error) {
            if (!input.allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
            // Like writes, missing reads must check the nearest existing ancestor.
            // An existing entry that cannot resolve is a dangling link, not absence.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              (cause: NodeJS.ErrnoException) => {
                if (cause.code !== "ENOENT") throw cause;
                return false;
              },
            );
            if (exists || path.dirname(candidate) === candidate) throw error;
            candidate = path.dirname(candidate);
          }
        }
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    }).pipe(
      Effect.catchIf(
        (error) => (error.cause as NodeJS.ErrnoException).code === "ENOENT",
        (error) =>
          Effect.gen(function* () {
            if (yield* isProtectedOrDanglingTarget(target.absolutePath)) {
              if (input.allowMissing === true) {
                return { protectedMissing: true as const };
              }
              return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
              });
            }
            return yield* error;
          }),
      ),
    );
    if ("protectedMissing" in resolved) {
      return { relativePath: target.relativePath, realTargetPath: null };
    }
    if (guard.isProtectedCanonicalPath(resolved.realTargetPath)) {
      if (input.allowMissing === true) {
        return { relativePath: target.relativePath, realTargetPath: null };
      }
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }
    if (!isInsideRealRoot(realWorkspaceRoot, resolved.realTargetPath)) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: resolved.realTargetPath,
      });
    }
    return {
      relativePath: target.relativePath,
      realTargetPath: resolved.exists ? resolved.realTargetPath : null,
    };
  });

  const readFile: WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "WorkspaceFileSystem.readFile",
  )(function* (input) {
    const target = yield* resolveReadTarget(input);
    const absentResult = {
      relativePath: target.relativePath,
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    };
    const realTargetPath = target.realTargetPath;
    if (realTargetPath === null) return absentResult;
    if (guard.isProtectedCanonicalPath(realTargetPath)) {
      if (input.allowMissing === true) return absentResult;
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* openMediaFile(realTargetPath, { guard }).pipe(
          Effect.mapError(
            (error) =>
              new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "open",
                cause: error.cause,
              }),
          ),
          Effect.catchIf(
            (error) =>
              input.allowMissing === true &&
              (error.cause as NodeJS.ErrnoException).code === "ENOENT",
            () => Effect.succeed("absent" as const),
          ),
        );
        if (opened === "absent") return absentResult;
        if (opened === null) {
          const checked = yield* statInCheckedDirectory(realTargetPath, { guard }).pipe(
            Effect.orElseSucceed(() => ({ status: "refused" }) as const),
          );
          const nonFile =
            checked.status === "ok"
              ? checked.stat.kind !== "file"
              : checked.status === "unsupported"
                ? yield* Effect.promise(async () => {
                    try {
                      if ((await NodeFSP.realpath(realTargetPath)) !== realTargetPath) return false;
                      if (guard.isProtectedCanonicalPath(realTargetPath)) return false;
                      const stat = await NodeFSP.lstat(realTargetPath, { bigint: true });
                      return !stat.isFile() && !stat.isSymbolicLink();
                    } catch {
                      return false;
                    }
                  })
                : false;
          if (nonFile) {
            return yield* new WorkspacePathNotFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          }
          return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
          });
        }

        const size = Number(opened.info.size);
        const bytesToRead = Math.min(size, PROJECT_READ_FILE_MAX_BYTES);
        const buffer = Buffer.alloc(bytesToRead);
        let offset = 0;
        while (offset < bytesToRead) {
          const { bytesRead } = yield* Effect.tryPromise({
            try: () => opened.handle.read(buffer, offset, bytesToRead - offset, offset),
            catch: (cause) =>
              new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "read",
                cause,
              }),
          });
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        const fileBytes = buffer.subarray(0, offset);
        const truncated = size > PROJECT_READ_FILE_MAX_BYTES;
        const binaryFileError = () =>
          new WorkspaceBinaryFileError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
          });
        if (fileBytes.includes(0)) return yield* binaryFileError();
        // Fatal decoding rejects invalid UTF-8, since U+FFFD contents would corrupt the file on save.
        // Streaming decode drops a character the byte limit split, instead of rejecting it.
        const contents = yield* Effect.try({
          try: () =>
            new TextDecoder("utf-8", { fatal: true }).decode(fileBytes, { stream: truncated }),
          catch: binaryFileError,
        });
        return { relativePath: target.relativePath, contents, byteLength: size, truncated };
      }),
    );
  });

  // Resolve existing ancestors and reject dangling links so creation cannot follow symlinks outside root.
  const resolveWriteTarget = Effect.fn("WorkspaceFileSystem.resolveWriteTarget")(function* (
    input: ProjectWriteFileInput,
  ) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    const realWorkspaceRoot = yield* Effect.tryPromise({
      // Resolve `..` in cwd the way the relative path was resolved, before following links.
      try: () => NodeFSP.realpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    });

    // Split the host path, not the display relativePath: on POSIX `\` is a file name character.
    const segments = path.relative(input.cwd, target.absolutePath).split(path.sep);
    const resolvedWrite = yield* Effect.tryPromise({
      try: async () => {
        for (let depth = segments.length; depth > 0; depth--) {
          const candidate = path.join(realWorkspaceRoot, ...segments.slice(0, depth));
          try {
            const realCandidate = await NodeFSP.realpath(candidate);
            return {
              realTargetPath: path.join(realCandidate, ...segments.slice(depth)),
              existingParentPath: realCandidate,
              missing: segments.length - depth,
            };
          } catch (error) {
            // Only a missing entry is skipped; one that exists but cannot resolve is a dangling link.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              () => false,
            );
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || exists) throw error;
          }
        }
        return {
          realTargetPath: path.join(realWorkspaceRoot, ...segments),
          existingParentPath: realWorkspaceRoot,
          missing: segments.length,
        };
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    const realTargetPath = resolvedWrite.realTargetPath;
    // The path as named is checked too: a `.git/config` symlink resolves away the `.git`.
    const namedTargetPath = path.join(realWorkspaceRoot, ...segments);
    const inGitFolder = Effect.fn("WorkspaceFileSystem.inGitFolder")((checkedPath: string) =>
      Effect.tryPromise({
        try: () => isInGitFolder(checkedPath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: checkedPath,
            operation: "stat",
            cause,
          }),
      }),
    );
    const createsDirectlyInProtectedParent =
      resolvedWrite.missing > 0 &&
      (guard.isProtectedMutationParentPath(resolvedWrite.existingParentPath) ||
        guard.isProtectedMutationParentPath(path.dirname(realTargetPath)) ||
        guard.isProtectedMutationParentPath(
          path.join(
            realWorkspaceRoot,
            ...segments.slice(0, segments.length - resolvedWrite.missing),
          ),
        ));
    if (
      !isInsideRealRoot(realWorkspaceRoot, realTargetPath) ||
      (yield* inGitFolder(realTargetPath)) ||
      (yield* inGitFolder(namedTargetPath)) ||
      createsDirectlyInProtectedParent ||
      guard.isProtectedResolvedPath({ path: realTargetPath, missing: resolvedWrite.missing }) ||
      guard.isProtectedResolvedPath({ path: namedTargetPath, missing: resolvedWrite.missing })
    ) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: realTargetPath,
      });
    }
    return { relativePath: target.relativePath, realWorkspaceRoot, realTargetPath };
  });

  const writeFile: WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const target = yield* resolveWriteTarget(input);
    const realTargetPath = target.realTargetPath;

    const escapeError = (resolvedPath = realTargetPath) =>
      new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: target.realWorkspaceRoot,
        resolvedPath,
      });

    const writeError =
      (operation: "make-directory" | "write-file", operationPath: string) => (cause: unknown) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: realTargetPath,
          operationPath,
          operation,
          cause,
        });

    const overwriteExisting = () =>
      Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* openWritableMediaFile(realTargetPath, {
            mode: "existing",
            guard,
          }).pipe(
            Effect.mapError((error) => {
              const code =
                error.cause instanceof Error && "code" in error.cause
                  ? (error.cause as { code?: unknown }).code
                  : undefined;
              return code === "ENOENT"
                ? ("missing" as const)
                : writeError("write-file", realTargetPath)(error.cause);
            }),
          );
          if (opened === null) {
            return yield* escapeError();
          }
          // readFile decodes the BOM away, so an editor save preserves it when read authority exists.
          const keepsBom =
            opened.readable &&
            !input.contents.startsWith(UTF8_BOM) &&
            (yield* Effect.promise(() => handleStartsWithUtf8Bom(opened.handle)));
          const contents = keepsBom ? UTF8_BOM + input.contents : input.contents;
          const bytes = new TextEncoder().encode(contents);
          yield* Effect.tryPromise({
            try: () => writeAllToHandle(opened.handle, bytes, true),
            catch: writeError("write-file", realTargetPath),
          });
          return false;
        }),
      );

    const createMissing = Effect.gen(function* () {
      const bytes = new TextEncoder().encode(input.contents);
      const created = yield* createExclusiveFileInCheckedDirectory(realTargetPath, bytes, {
        guard,
        validatePath: (candidate) => isInsideRealRoot(target.realWorkspaceRoot, candidate),
        directoryMode: 0o777,
      }).pipe(Effect.mapError((error) => writeError("write-file", realTargetPath)(error.cause)));
      if (created.status === "created") return true;
      if (created.status === "exists") return "exists" as const;
      if (created.status === "refused") return yield* escapeError();

      // Fallback on Windows or when the native addon is unavailable.
      const fallbackParent = path.dirname(realTargetPath);
      if (guard.isProtectedMutationParentPath(fallbackParent)) {
        return yield* escapeError();
      }
      yield* fileSystem
        .makeDirectory(fallbackParent, { recursive: true })
        .pipe(Effect.mapError(writeError("make-directory", fallbackParent)));
      const realParent = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(fallbackParent),
        catch: writeError("make-directory", fallbackParent),
      });
      const realParentStat = yield* Effect.tryPromise({
        try: () => NodeFSP.lstat(realParent, { bigint: true }),
        catch: writeError("make-directory", realParent),
      });
      if (
        realParent !== fallbackParent ||
        !isInsideRealRoot(target.realWorkspaceRoot, realTargetPath) ||
        guard.isProtectedCanonicalPath(realTargetPath) ||
        guard.isProtectedMutationParentPath(realParent) ||
        guard.isProtectedMutationParentIdentity(realParentStat)
      ) {
        return yield* escapeError();
      }
      const fallbackResult = yield* Effect.tryPromise({
        try: async () => {
          let handle: NodeFSP.FileHandle;
          try {
            handle = await NodeFSP.open(
              realTargetPath,
              NodeFS.constants.O_WRONLY |
                NodeFS.constants.O_CREAT |
                NodeFS.constants.O_EXCL |
                (NodeFS.constants.O_NOFOLLOW ?? 0) |
                (NodeFS.constants.O_NONBLOCK ?? 0),
            );
          } catch (cause) {
            const code =
              cause instanceof Error && "code" in cause
                ? (cause as { code?: unknown }).code
                : undefined;
            if (code === "EEXIST") return "exists" as const;
            if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO") {
              return "refused" as const;
            }
            throw cause;
          }
          try {
            await writeAllToHandle(handle, bytes, false);
            return "created" as const;
          } finally {
            await handle.close().catch(() => undefined);
          }
        },
        catch: writeError("write-file", realTargetPath),
      });
      if (fallbackResult === "refused") return yield* escapeError();
      return fallbackResult === "created" ? true : ("exists" as const);
    });

    const created = yield* overwriteExisting().pipe(
      Effect.catchIf(
        (error): error is "missing" => error === "missing",
        () =>
          Effect.gen(function* () {
            const outcome = yield* createMissing;
            if (outcome !== "exists") return outcome;
            return yield* overwriteExisting().pipe(
              Effect.mapError((err) =>
                err === "missing"
                  ? writeError("write-file", realTargetPath)(new Error("Target disappeared"))
                  : err,
              ),
            );
          }),
      ),
    );

    // Editor autosave overwrites existing files, which leaves the indexed paths unchanged, and
    // fff's watcher applies the new contents on its own. A forced rescan re-walks the whole
    // workspace, and the save would wait for it.
    if (created) {
      yield* workspaceEntries.refresh(input.cwd);
    }
    return { relativePath: target.relativePath };
  });

  return WorkspaceFileSystem.of({ getMetadata, readFile, writeFile });
});

export const layer = Layer.effect(WorkspaceFileSystem, make);
