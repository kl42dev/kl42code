// @effect-diagnostics nodeBuiltinImport:off - Protected directory checks need lstat, O_NOFOLLOW,
// O_DIRECTORY, fchmod, fsync, and native realpath to verify exact on-disk names.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { SkillTreeNative } from "../skills/skillTreeNative.ts";

export class ProtectedDirectoryError extends Schema.TaggedError<
  ProtectedDirectoryError,
  { readonly brand: unique symbol }
>()("ProtectedDirectoryError", {
  directoryPath: Schema.String,
  reason: Schema.Literals([
    "not_directory",
    "symlink",
    "wrong_owner",
    "group_or_other_writable",
    "name_mismatch",
    "unreadable",
  ]),
  expectedName: Schema.String,
  actualName: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    if (this.reason === "name_mismatch") {
      return `Refusing to use protected directory "${this.directoryPath}": the existing on-disk name "${this.actualName ?? ""}" does not match "${this.expectedName}" exactly.`;
    }
    return `Refusing to use protected directory "${this.directoryPath}": it must be a directory owned by the current user, not writable by group or others, with the exact expected name "${this.expectedName}".`;
  }
}

export const isProtectedDirectoryError = Schema.is(ProtectedDirectoryError);

export interface EnsureProtectedDirectoryOptions {
  /** Fsync the parent directory when creating the directory for the first time. Default: false. */
  readonly syncParentOnCreate?: boolean | undefined;
}

export const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

const currentPosixUid = (platform: NodeJS.Platform): bigint | undefined =>
  platform === "win32" || typeof process.getuid !== "function"
    ? undefined
    : BigInt(process.getuid());

export function ensureProtectedDirectoryAt(
  native: SkillTreeNative,
  parent: number,
  name: string,
  fault?: (label: string) => void,
) {
  const uid = process.geteuid?.();
  const created = native.statAt(parent, name) === null;
  if (created) {
    native.mkdir(parent, name, 0o700);
    fault?.("directory:raw-create");
  }
  if (![...native.names(parent, { asciiOnly: true })].includes(name)) {
    throw new ProtectedDirectoryError({
      directoryPath: name,
      reason: "name_mismatch",
      expectedName: name,
    });
  }
  const observed = native.statAt(parent, name);
  const descriptor = native.openDirectory(parent, name);
  try {
    const stat = NodeFS.fstatSync(descriptor, { bigint: true });
    if (!stat.isDirectory() || stat.dev !== observed?.dev || stat.ino !== observed.ino) {
      throw new ProtectedDirectoryError({
        directoryPath: name,
        reason: "not_directory",
        expectedName: name,
      });
    }
    if (uid === undefined || stat.uid !== BigInt(uid)) {
      throw new ProtectedDirectoryError({
        directoryPath: name,
        reason: "wrong_owner",
        expectedName: name,
      });
    }
    if (created) native.chmod(descriptor, 0o700);
    else if ((stat.mode & 0o7777n) !== 0o700n) {
      throw new ProtectedDirectoryError({
        directoryPath: name,
        reason: "group_or_other_writable",
        expectedName: name,
      });
    }
    return descriptor;
  } catch (error) {
    native.close(descriptor);
    throw error;
  }
}

const fsyncParentDirectoryAsync = async (
  parentPath: string,
  platform: NodeJS.Platform,
): Promise<void> => {
  if (platform === "win32") return;
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(
      parentPath,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_DIRECTORY ?? 0),
    );
    await handle.sync();
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "EINVAL" || code === "ENOTSUP") return;
    throw cause;
  } finally {
    await handle?.close().catch(() => {});
  }
};

/**
 * Checks that an existing directory's native on-disk basename matches `NodePath.basename(directoryPath)`
 * byte for byte, rejecting case- or Unicode-folded look-alikes (such as APFS `ſecret-request-files`).
 */
export const verifyProtectedDirectoryNameAsync = async (
  directoryPath: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly actualName: string }> => {
  const expectedName = NodePath.basename(directoryPath);
  const resolved = await NodeFSP.realpath(directoryPath);
  const actualName = NodePath.basename(resolved);
  return actualName === expectedName ? { ok: true } : { ok: false, actualName };
};

/**
 * Ensures a lazily created protected server directory exists and is safe to use:
 * refuses symlinks, non-directories, wrong owners, existing group-/world-writable directories
 * (without tightening them), and existing look-alike directories whose native on-disk name does not
 * match the expected basename byte for byte.
 */
export const ensureProtectedDirectoryAsync = async (
  directoryPath: string,
  platform: NodeJS.Platform,
  options?: EnsureProtectedDirectoryOptions,
): Promise<{ readonly created: boolean }> => {
  const expectedName = NodePath.basename(directoryPath);
  let created = false;

  let existing: NodeFS.BigIntStats | undefined;
  try {
    existing = await NodeFSP.lstat(directoryPath, { bigint: true });
  } catch (cause) {
    if (errnoCodeOf(cause) !== "ENOENT") {
      throw new ProtectedDirectoryError({
        directoryPath,
        reason: "unreadable",
        expectedName,
        cause,
      });
    }
  }

  if (existing !== undefined) {
    if (existing.isSymbolicLink()) {
      throw new ProtectedDirectoryError({ directoryPath, reason: "symlink", expectedName });
    }
    if (!existing.isDirectory()) {
      throw new ProtectedDirectoryError({ directoryPath, reason: "not_directory", expectedName });
    }
  } else {
    try {
      await NodeFSP.mkdir(directoryPath, { recursive: true, mode: 0o700 });
      created = true;
    } catch (cause) {
      if (errnoCodeOf(cause) !== "EEXIST") {
        throw cause;
      }
    }
  }

  let verified: NodeFS.BigIntStats;
  try {
    verified = await NodeFSP.lstat(directoryPath, { bigint: true });
  } catch (cause) {
    throw new ProtectedDirectoryError({
      directoryPath,
      reason: "unreadable",
      expectedName,
      cause,
    });
  }
  if (verified.isSymbolicLink()) {
    throw new ProtectedDirectoryError({ directoryPath, reason: "symlink", expectedName });
  }
  if (!verified.isDirectory()) {
    throw new ProtectedDirectoryError({ directoryPath, reason: "not_directory", expectedName });
  }

  let nameCheck: { readonly ok: true } | { readonly ok: false; readonly actualName: string };
  try {
    nameCheck = await verifyProtectedDirectoryNameAsync(directoryPath);
  } catch (cause) {
    throw new ProtectedDirectoryError({
      directoryPath,
      reason: "unreadable",
      expectedName,
      cause,
    });
  }
  if (!nameCheck.ok) {
    throw new ProtectedDirectoryError({
      directoryPath,
      reason: "name_mismatch",
      expectedName,
      actualName: nameCheck.actualName,
    });
  }

  const uid = currentPosixUid(platform);
  if (uid !== undefined && verified.uid !== uid) {
    throw new ProtectedDirectoryError({ directoryPath, reason: "wrong_owner", expectedName });
  }
  if (!created && platform !== "win32" && Number(verified.mode & 0o022n) !== 0) {
    // Keep the refusal; never silently tighten a directory another user or group could write.
    throw new ProtectedDirectoryError({
      directoryPath,
      reason: "group_or_other_writable",
      expectedName,
    });
  }

  if (platform !== "win32") {
    let handle: NodeFSP.FileHandle | undefined;
    try {
      handle = await NodeFSP.open(
        directoryPath,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_DIRECTORY ?? 0),
      );
      const fdStat = await handle.stat({ bigint: true });
      if (!fdStat.isDirectory() || fdStat.dev !== verified.dev || fdStat.ino !== verified.ino) {
        throw new ProtectedDirectoryError({ directoryPath, reason: "symlink", expectedName });
      }
      if (uid !== undefined && fdStat.uid !== uid) {
        throw new ProtectedDirectoryError({ directoryPath, reason: "wrong_owner", expectedName });
      }
      if (!created && Number(fdStat.mode & 0o022n) !== 0) {
        throw new ProtectedDirectoryError({
          directoryPath,
          reason: "group_or_other_writable",
          expectedName,
        });
      }
      try {
        await handle.chmod(0o700);
      } catch (cause) {
        const code = errnoCodeOf(cause);
        if (code === "ENOSYS" || code === "ENOTSUP") {
          await NodeFSP.chmod(directoryPath, 0o700);
        } else {
          throw cause;
        }
      }
    } catch (cause) {
      if (isProtectedDirectoryError(cause)) throw cause;
      const code = errnoCodeOf(cause);
      if (code === "ELOOP") {
        throw new ProtectedDirectoryError({
          directoryPath,
          reason: "symlink",
          expectedName,
          cause,
        });
      }
      if (code === "ENOTDIR") {
        throw new ProtectedDirectoryError({
          directoryPath,
          reason: "not_directory",
          expectedName,
          cause,
        });
      }
      throw cause;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  if (created && options?.syncParentOnCreate === true) {
    await fsyncParentDirectoryAsync(NodePath.dirname(directoryPath), platform);
  }
  return { created };
};

export const ensureProtectedDirectory = Effect.fn("ProtectedDirectory.ensure")(function* (
  directoryPath: string,
  options?: EnsureProtectedDirectoryOptions,
) {
  const platform = yield* HostProcess.Platform;
  return yield* Effect.tryPromise({
    try: () => ensureProtectedDirectoryAsync(directoryPath, platform, options),
    catch: (cause) =>
      isProtectedDirectoryError(cause)
        ? cause
        : new ProtectedDirectoryError({
            directoryPath,
            reason: "unreadable",
            expectedName: NodePath.basename(directoryPath),
            cause,
          }),
  });
});
