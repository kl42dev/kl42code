// @effect-diagnostics nodeBuiltinImport:off - Owner-only secret files need O_NOFOLLOW, O_NONBLOCK, fstat, and fsync.
// Answers stay in the secret store behind one-use refs; orchestration records only request status.
// Consuming tools keep values out of transcripts, projections, clients and model context.
// A `file` request instead moves its value to an owner-only file for the agent's own shell.
// A secret the user pasted in chat goes straight to such a file, with no card.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  CommandId,
  SecretRef,
  SecretRequestError,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type SecretReference,
  type SecretRequestAnswerInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { SECRET_REQUEST_FILES_DIRNAME } from "../auth/serverInternalPaths.ts";
import { classifySecretStoreLayout } from "../auth/secretStoreLayout.ts";
import * as ServerConfig from "../config.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

const SECRET_REF_PREFIX = "secret-ref:";
const storeName = (ref: SecretRef) => `secret-request-${ref.slice(SECRET_REF_PREFIX.length)}`;
const REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
const SECRET_REF_TTL_MS = 24 * 60 * 60 * 1000;
const STORE_NAME_PATTERN = /^(secret-request-[0-9a-f]{32})\.bin$/;
const FILE_NAME_PATTERN = /^[0-9a-f]{32}(\.partial)?$/;
const LEGACY_SECRET_RECORD_PATTERN = /^[^/\\]+\.bin$/;
const LEGACY_UUID_TEMP_PATTERN =
  /^[^/\\]+\.bin\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;
const LEGACY_CODEX_LOCK_DIR_PATTERN = /^provider-auth-[0-9a-f]{64}\.bin\.lock$/;

const StoredSecret = Schema.fromJsonString(
  Schema.Struct({ projectId: Schema.String, value: Schema.String, savedAt: Schema.Number }),
);
const encodeStored = Schema.encodeEffect(StoredSecret);
const decodeStored = Schema.decodeUnknownOption(StoredSecret);

type SecretRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;
/** `undefined` names the value of a request without fields. */
type FieldName = string | undefined;
const fieldNames = (item: SecretRequestItem): ReadonlyArray<FieldName> =>
  item.fields?.map((field) => field.name) ?? [undefined];

/** The answer's value per field, or undefined when it does not answer exactly those fields. */
function answerValues(
  item: SecretRequestItem,
  answer: Exclude<SecretRequestAnswerInput["answer"], { readonly type: "decline" }>,
): ReadonlyArray<readonly [FieldName, string]> | undefined {
  if (item.fields === undefined)
    return "secret" in answer ? [[undefined, answer.secret]] : undefined;
  if (!("values" in answer)) return undefined;
  const { values } = answer;
  if (Object.keys(values).length !== item.fields.length) return undefined;
  const entries: Array<readonly [string, string]> = [];
  for (const field of item.fields) {
    const value = Object.hasOwn(values, field.name) ? values[field.name] : undefined;
    if (value === undefined) return undefined;
    entries.push([field.name, value]);
  }
  return entries;
}

const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

const currentPosixUid = (platform: NodeJS.Platform): bigint | undefined =>
  platform !== "win32" && typeof process.getuid === "function"
    ? BigInt(process.getuid())
    : undefined;

interface CheckedFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

type DeliveredSecretFileProbe =
  | { readonly status: "absent" }
  | { readonly status: "live"; readonly mtimeMs: number; readonly identity: CheckedFileIdentity }
  | { readonly status: "expired"; readonly mtimeMs: number; readonly identity: CheckedFileIdentity }
  | { readonly status: "unsafe"; readonly reason: "symlink" | "special_file" | "unreadable" };

const isValidSecretRecordBasename = (name: string): boolean => {
  const base = name.slice(0, -".bin".length);
  return base.length > 0 && base !== "." && base !== "..";
};

const isValidUuidTempBasename = (name: string): boolean => {
  if (!LEGACY_UUID_TEMP_PATTERN.test(name)) return false;
  const binIndex = name.lastIndexOf(".bin.");
  if (binIndex <= 0) return false;
  const base = name.slice(0, binIndex);
  return base !== "." && base !== "..";
};

const probeDirectoryNotSymlink = async (
  directoryPath: string,
): Promise<"absent" | "directory" | "symlink" | "special_file" | "unreadable"> => {
  try {
    const stat = await NodeFSP.lstat(directoryPath, { bigint: true });
    if (stat.isSymbolicLink()) return "symlink";
    if (stat.isDirectory()) return "directory";
    return "special_file";
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    return "unreadable";
  }
};

const probeDeliveredSecretFileAsync = async (
  filePath: string,
  nowMs: number,
  platform: NodeJS.Platform,
  options?: { readonly requireOwnerOnlyMode?: boolean },
): Promise<DeliveredSecretFileProbe> => {
  let before: NodeFS.BigIntStats;
  try {
    before = await NodeFSP.lstat(filePath, { bigint: true });
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "absent" };
    return { status: "unsafe", reason: "unreadable" };
  }
  if (before.isSymbolicLink()) return { status: "unsafe", reason: "symlink" };
  if (!before.isFile()) return { status: "unsafe", reason: "special_file" };

  const openFlags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(filePath, openFlags);
    const fdStat = await handle.stat({ bigint: true });
    if (!fdStat.isFile() || fdStat.dev !== before.dev || fdStat.ino !== before.ino) {
      return { status: "unsafe", reason: "special_file" };
    }
    const uid = currentPosixUid(platform);
    if (uid !== undefined && fdStat.uid !== uid) {
      return { status: "unsafe", reason: "special_file" };
    }
    if (platform !== "win32" && options?.requireOwnerOnlyMode !== false) {
      const modeBits = Number(fdStat.mode & 0o777n);
      if (modeBits !== 0o600) {
        return { status: "unsafe", reason: "special_file" };
      }
    }
    const mtimeMs = Number(fdStat.mtimeMs);
    const identity: CheckedFileIdentity = { dev: fdStat.dev, ino: fdStat.ino };
    return nowMs - mtimeMs <= SECRET_REF_TTL_MS
      ? { status: "live", mtimeMs, identity }
      : { status: "expired", mtimeMs, identity };
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "absent" };
    if (code === "ELOOP") return { status: "unsafe", reason: "symlink" };
    if (code === "ENXIO" || code === "EWOULDBLOCK" || code === "EISDIR") {
      return { status: "unsafe", reason: "special_file" };
    }
    return { status: "unsafe", reason: "unreadable" };
  } finally {
    await handle?.close().catch(() => {});
  }
};

const verifyReadableRegularFileAsync = async (
  filePath: string,
  platform: NodeJS.Platform,
): Promise<"ok" | "absent" | "symlink" | "special_file" | "unreadable"> => {
  let before: NodeFS.BigIntStats;
  try {
    before = await NodeFSP.lstat(filePath, { bigint: true });
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    return "unreadable";
  }
  if (before.isSymbolicLink()) return "symlink";
  if (!before.isFile()) return "special_file";

  const openFlags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(filePath, openFlags);
    const fdStat = await handle.stat({ bigint: true });
    if (!fdStat.isFile() || fdStat.dev !== before.dev || fdStat.ino !== before.ino) {
      return "special_file";
    }
    const uid = currentPosixUid(platform);
    if (uid !== undefined && fdStat.uid !== uid) {
      return "special_file";
    }
    return "ok";
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    if (code === "ELOOP") return "symlink";
    if (code === "ENXIO" || code === "EWOULDBLOCK" || code === "EISDIR") {
      return "special_file";
    }
    return "unreadable";
  } finally {
    await handle?.close().catch(() => {});
  }
};

const unlinkIfMatchesIdentityAsync = async (
  filePath: string,
  expected: CheckedFileIdentity,
): Promise<boolean> => {
  let current: NodeFS.BigIntStats;
  try {
    current = await NodeFSP.lstat(filePath, { bigint: true });
  } catch (cause) {
    if (errnoCodeOf(cause) === "ENOENT") return false;
    throw cause;
  }
  if (
    current.isSymbolicLink() ||
    !current.isFile() ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino
  ) {
    return false;
  }
  try {
    await NodeFSP.unlink(filePath);
    return true;
  } catch (cause) {
    if (errnoCodeOf(cause) === "ENOENT") return false;
    throw cause;
  }
};

const ensureOwnerOnlyDirectoryAsync = async (
  directoryPath: string,
  platform: NodeJS.Platform,
): Promise<void> => {
  const probe = await probeDirectoryNotSymlink(directoryPath);
  if (probe === "symlink" || probe === "special_file" || probe === "unreadable") {
    throw new Error(`Refusing unsafe secret files directory (${probe}): ${directoryPath}`);
  }
  if (probe === "absent") {
    await NodeFSP.mkdir(directoryPath, { recursive: true, mode: 0o700 });
  }
  const verified = await NodeFSP.lstat(directoryPath, { bigint: true });
  if (verified.isSymbolicLink() || !verified.isDirectory()) {
    throw new Error(`Secret files directory is not a genuine directory: ${directoryPath}`);
  }
  const uid = currentPosixUid(platform);
  if (uid !== undefined && verified.uid !== uid) {
    throw new Error(`Secret files directory is not owned by the current user: ${directoryPath}`);
  }
  if (platform !== "win32") {
    await NodeFSP.chmod(directoryPath, 0o700);
  }
};

const fsyncDirectoryAsync = async (
  directoryPath: string,
  platform: NodeJS.Platform,
): Promise<void> => {
  if (platform === "win32") return;
  let handle: NodeFSP.FileHandle | undefined;
  try {
    const flags =
      NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_DIRECTORY ?? 0);
    handle = await NodeFSP.open(directoryPath, flags);
    await handle.sync();
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (
      code === "EINVAL" ||
      code === "EBADF" ||
      code === "EPERM" ||
      code === "EROFS" ||
      code === "EISDIR"
    ) {
      return;
    }
    throw cause;
  } finally {
    await handle?.close().catch(() => {});
  }
};

const removeStalePartialIfRegularAsync = async (partialPath: string): Promise<void> => {
  let stat: NodeFS.BigIntStats;
  try {
    stat = await NodeFSP.lstat(partialPath, { bigint: true });
  } catch (cause) {
    if (errnoCodeOf(cause) === "ENOENT") return;
    throw cause;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    // Leave non-regular obstacles intact so exclusive open rejects them cleanly.
    return;
  }
  await NodeFSP.unlink(partialPath);
};

interface LegacySecretsPreflightBlocker {
  readonly reason:
    | "live_legacy_delivery"
    | "unknown_artifact"
    | "symlink"
    | "special_file"
    | "non_empty_lease_dir"
    | "unreadable";
  readonly path: string;
}

interface LegacySecretsPreflightResult {
  readonly status: "ready" | "blocked";
  readonly blockers: ReadonlyArray<LegacySecretsPreflightBlocker>;
  readonly retiredExpiredFiles: ReadonlyArray<string>;
  readonly removedStaleTemps: ReadonlyArray<string>;
  readonly removedStaleLocks: ReadonlyArray<string>;
  readonly removedFilesDir: boolean;
}

/**
 * Offline L4 preflight for legacy `secrets/`: retires proved expired deliveries, sweeps known
 * stale UUID temps and empty lease dirs, and blocks on live legacy deliveries or unsafe entries.
 */
export const runLegacySecretsPreflight = Effect.fn("SecretRequests.runLegacySecretsPreflight")(
  function* (input: { readonly secretsDir: string; readonly nowMs?: number }) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const platform = yield* HostProcess.Platform;
    return yield* Effect.promise(async (): Promise<LegacySecretsPreflightResult> => {
      const blockers: Array<LegacySecretsPreflightBlocker> = [];
      const retiredExpiredFiles: Array<string> = [];
      const removedStaleTemps: Array<string> = [];
      const removedStaleLocks: Array<string> = [];
      let removedFilesDir = false;

      const rootProbe = await probeDirectoryNotSymlink(input.secretsDir);
      if (rootProbe === "absent") {
        return {
          status: "ready",
          blockers,
          retiredExpiredFiles,
          removedStaleTemps,
          removedStaleLocks,
          removedFilesDir,
        };
      }
      if (rootProbe !== "directory") {
        blockers.push({ reason: rootProbe, path: input.secretsDir });
        return {
          status: "blocked",
          blockers,
          retiredExpiredFiles,
          removedStaleTemps,
          removedStaleLocks,
          removedFilesDir,
        };
      }

      let entries: ReadonlyArray<string>;
      try {
        entries = (await NodeFSP.readdir(input.secretsDir)).toSorted();
      } catch {
        blockers.push({ reason: "unreadable", path: input.secretsDir });
        return {
          status: "blocked",
          blockers,
          retiredExpiredFiles,
          removedStaleTemps,
          removedStaleLocks,
          removedFilesDir,
        };
      }

      for (const name of entries) {
        const entryPath = NodePath.join(input.secretsDir, name);
        let stat: NodeFS.BigIntStats;
        try {
          stat = await NodeFSP.lstat(entryPath, { bigint: true });
        } catch (cause) {
          if (errnoCodeOf(cause) === "ENOENT") continue;
          blockers.push({ reason: "unreadable", path: entryPath });
          continue;
        }

        if (stat.isSymbolicLink()) {
          blockers.push({ reason: "symlink", path: entryPath });
          continue;
        }

        if (name === "files") {
          if (!stat.isDirectory()) {
            blockers.push({ reason: "special_file", path: entryPath });
            continue;
          }
          let fileEntries: ReadonlyArray<string>;
          try {
            fileEntries = (await NodeFSP.readdir(entryPath)).toSorted();
          } catch {
            blockers.push({ reason: "unreadable", path: entryPath });
            continue;
          }
          let filesDirBlocked = false;
          for (const fileName of fileEntries) {
            const childPath = NodePath.join(entryPath, fileName);
            let childStat: NodeFS.BigIntStats;
            try {
              childStat = await NodeFSP.lstat(childPath, { bigint: true });
            } catch (cause) {
              if (errnoCodeOf(cause) === "ENOENT") continue;
              filesDirBlocked = true;
              blockers.push({ reason: "unreadable", path: childPath });
              continue;
            }
            if (childStat.isSymbolicLink()) {
              filesDirBlocked = true;
              blockers.push({ reason: "symlink", path: childPath });
              continue;
            }
            if (!childStat.isFile()) {
              filesDirBlocked = true;
              blockers.push({ reason: "special_file", path: childPath });
              continue;
            }
            if (!FILE_NAME_PATTERN.test(fileName)) {
              filesDirBlocked = true;
              blockers.push({ reason: "unknown_artifact", path: childPath });
              continue;
            }
            const probe = await probeDeliveredSecretFileAsync(childPath, nowMs, platform);
            if (probe.status === "absent") continue;
            if (probe.status === "live") {
              filesDirBlocked = true;
              blockers.push({ reason: "live_legacy_delivery", path: childPath });
              continue;
            }
            if (probe.status === "unsafe") {
              filesDirBlocked = true;
              blockers.push({ reason: probe.reason, path: childPath });
              continue;
            }
            try {
              if (await unlinkIfMatchesIdentityAsync(childPath, probe.identity)) {
                retiredExpiredFiles.push(childPath);
              }
            } catch {
              filesDirBlocked = true;
              blockers.push({ reason: "unreadable", path: childPath });
            }
          }
          if (!filesDirBlocked) {
            try {
              const remaining = await NodeFSP.readdir(entryPath);
              if (remaining.length === 0) {
                await NodeFSP.rmdir(entryPath);
                removedFilesDir = true;
              }
            } catch {
              blockers.push({ reason: "unreadable", path: entryPath });
            }
          }
          continue;
        }

        if (isValidUuidTempBasename(name)) {
          const check = await verifyReadableRegularFileAsync(entryPath, platform);
          if (check === "absent") continue;
          if (check !== "ok") {
            blockers.push({ reason: check, path: entryPath });
            continue;
          }
          try {
            if (await unlinkIfMatchesIdentityAsync(entryPath, { dev: stat.dev, ino: stat.ino })) {
              removedStaleTemps.push(entryPath);
            }
          } catch {
            blockers.push({ reason: "unreadable", path: entryPath });
          }
          continue;
        }

        if (LEGACY_CODEX_LOCK_DIR_PATTERN.test(name)) {
          if (!stat.isDirectory()) {
            blockers.push({ reason: "special_file", path: entryPath });
            continue;
          }
          let lockChildren: ReadonlyArray<string>;
          try {
            lockChildren = await NodeFSP.readdir(entryPath);
          } catch {
            blockers.push({ reason: "unreadable", path: entryPath });
            continue;
          }
          if (lockChildren.length > 0) {
            blockers.push({ reason: "non_empty_lease_dir", path: entryPath });
            continue;
          }
          try {
            await NodeFSP.rmdir(entryPath);
            removedStaleLocks.push(entryPath);
          } catch {
            blockers.push({ reason: "unreadable", path: entryPath });
          }
          continue;
        }

        if (LEGACY_SECRET_RECORD_PATTERN.test(name) && isValidSecretRecordBasename(name)) {
          const check = await verifyReadableRegularFileAsync(entryPath, platform);
          if (check !== "ok" && check !== "absent") {
            blockers.push({ reason: check, path: entryPath });
          }
          continue;
        }

        blockers.push({ reason: "unknown_artifact", path: entryPath });
      }

      return {
        status: blockers.length === 0 ? "ready" : "blocked",
        blockers,
        retiredExpiredFiles,
        removedStaleTemps,
        removedStaleLocks,
        removedFilesDir,
      };
    });
  },
);

export class SecretRequests extends Context.Service<
  SecretRequests,
  {
    readonly answer: (input: SecretRequestAnswerInput) => Effect.Effect<void, SecretRequestError>;
    readonly savedRef: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<Option.Option<SecretRef>>;
    readonly consume: (input: {
      readonly ref: SecretRef;
      readonly projectId: ProjectId;
    }) => Effect.Effect<string, SecretRequestError>;
    /** Moves a saved `file` request's values to owner-only files, one per field. */
    readonly saveToFile: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<
      { readonly file: string } | { readonly files: { readonly [name: string]: string } },
      SecretRequestError
    >;
    /** Writes a secret the user pasted in chat to an owner-only file and returns its path. */
    readonly savePasted: (input: {
      readonly threadId: ThreadId;
      /** The provider session's namespace, so two sessions' keys never share a file. */
      readonly requestNamespace: string;
      readonly requestKey: string;
      readonly value: string;
    }) => Effect.Effect<string, SecretRequestError>;
  }
>()("t3/secrets/SecretRequests") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const resolver = yield* SecretResolver.SecretResolver;
  const platform = yield* HostProcess.Platform;
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);

  const stateDir = Option.map(serverConfigOption, (config) => config.stateDir);
  const filesDir = Option.match(stateDir, {
    onNone: () => undefined,
    onSome: (resolvedStateDir) => path.join(resolvedStateDir, SECRET_REQUEST_FILES_DIRNAME),
  });
  const legacySecretsDir = store.directory;
  const legacyFilesDir =
    legacySecretsDir === undefined ? undefined : path.join(legacySecretsDir, "files");

  const isLegacyV1Active = Effect.promise(async () => {
    if (legacySecretsDir === undefined || legacyFilesDir === undefined) return false;
    if (Option.isSome(stateDir)) {
      const classification = classifySecretStoreLayout(stateDir.value);
      if (classification.status !== "legacy") return false;
    }
    if ((await probeDirectoryNotSymlink(legacySecretsDir)) !== "directory") return false;
    return (await probeDirectoryNotSymlink(legacyFilesDir)) === "directory";
  });

  const mac = yield* Mac.Mac;
  // Keyed by the salt's hex text, as refs saved by earlier versions were.
  const refKey = yield* Mac.key(
    Mac.hmacSha256,
    new TextEncoder().encode(
      Hex.encode(yield* store.getOrCreateRandom("secret-request-salt", 32).pipe(Effect.orDie)),
    ),
  ).pipe(Effect.orDie);
  const refFor = (threadId: ThreadId, turnItemId: string, field?: string) =>
    mac
      .sign(
        refKey,
        new TextEncoder().encode(
          field === undefined
            ? `${threadId}\u0000${turnItemId}`
            : `${threadId}\u0000${turnItemId}\u0000${field}`,
        ),
      )
      .pipe(
        Effect.orDie,
        Effect.map((tag) => SecretRef.make(`${SECRET_REF_PREFIX}${Hex.encode(tag).slice(0, 32)}`)),
      );
  const removeAnswered = (threadId: ThreadId, item: SecretRequestItem) =>
    Effect.forEach(fieldNames(item), (field) =>
      refFor(threadId, item.id, field).pipe(Effect.flatMap((ref) => removeLogged(storeName(ref)))),
    );

  const readCardStatus = (targetThreadId: ThreadId, targetTurnItemId: string) =>
    threadManagement
      .getThreadRecords(targetThreadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((recorded) => {
          const card = recorded.turnItems.find((candidate) => candidate.id === targetTurnItemId);
          return card?.type === "secret_request" ? card.secretStatus : undefined;
        }),
      );

  const readReference = Effect.fn("SecretRequests.readReference")(function* (
    reference: SecretReference,
  ) {
    // The resolver keeps failed reads for the server's life; a retry after unlocking must re-read.
    yield* resolver.invalidate([reference]);
    const [value] = yield* resolver.read([reference]);
    if (value === undefined || value.trim() === "") {
      return yield* new SecretRequestError({
        reason: "reference_unreadable",
        provider: yield* resolver.label(reference.provider),
      });
    }
    return value;
  });

  // One answer at a time: fields are stored one by one, so two racing answers could otherwise
  // each keep some of their values on one card.
  const answerLock = yield* Semaphore.make(1);
  const answer: SecretRequests["Service"]["answer"] = Effect.fn("SecretRequests.answer")(function* (
    input,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
      "secret_request.answer": input.answer.type,
    });
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, ["runs", "turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    if (item?.type !== "secret_request" || item.runId === null || item.nodeId === null) {
      return yield* new SecretRequestError({ reason: "not_found" });
    }
    if (item.secretStatus !== "pending") {
      return yield* new SecretRequestError({ reason: "already_answered" });
    }
    const run = records.runs.find((candidate) => candidate.id === item.runId);
    if (run === undefined || ThreadManagementService.isTerminalRunStatus(run.status)) {
      return yield* new SecretRequestError({ reason: "agent_stopped" });
    }
    // Create before recording so racing answers cannot overwrite values or show saved before storage.
    // Existing values on pending cards finish earlier saves whose recording failed.
    const values =
      input.answer.type === "decline"
        ? undefined
        : input.answer.type === "reference" && item.fields === undefined
          ? [[undefined, yield* readReference(input.answer.reference)] as const]
          : (answerValues(item, input.answer) ??
            (yield* new SecretRequestError({ reason: "fields_mismatch" })));
    if (values !== undefined) {
      const savedAt = yield* Clock.currentTimeMillis;
      // Cleared when interrupted too, or a retry would keep these values beside its own.
      yield* Effect.forEach(values, ([field, value]) =>
        Effect.gen(function* () {
          const encoded = yield* encodeStored({
            projectId: records.thread.projectId,
            value,
            savedAt,
          }).pipe(Effect.orDie);
          yield* store
            .create(
              storeName(yield* refFor(input.threadId, item.id, field)),
              new TextEncoder().encode(encoded),
            )
            .pipe(
              Effect.catchIf(ServerSecretStore.isSecretAlreadyExistsError, () => Effect.void),
              Effect.mapError(
                (error) => new SecretRequestError({ reason: "store_failed", cause: error }),
              ),
            );
        }),
      ).pipe(Effect.onError(() => removeAnswered(input.threadId, item)));
    }
    const secretStatus = values === undefined ? "declined" : "saved";
    const dispatchRecord = threadManagement
      .dispatch({
        type: "secret_request.record",
        commandId: CommandId.make(`secret-request:${item.id}:${secretStatus}`),
        threadId: input.threadId,
        runId: item.runId,
        nodeId: item.nodeId,
        turnItemId: item.id,
        label: item.label,
        reason: item.reason,
        ...(item.url === undefined ? {} : { url: item.url }),
        ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
        ...(item.delivery === undefined ? {} : { delivery: item.delivery }),
        ...(item.fields === undefined ? {} : { fields: item.fields }),
        secretStatus,
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })));

    if (values === undefined) {
      yield* dispatchRecord;
      return;
    }

    // Settle storage against the recorded card status on error, interruption, or Stop race:
    // a card that committed as "saved" keeps its stored value even when result delivery fails.
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const dispatchExit = yield* Effect.exit(restore(dispatchRecord));
        const statusResult = yield* Effect.result(readCardStatus(input.threadId, item.id));
        if (statusResult._tag === "Success") {
          const cardStatus = statusResult.success;
          if (cardStatus === "saved") {
            if (Exit.isSuccess(dispatchExit)) return;
            return yield* dispatchExit;
          }
          // Card was not saved (still pending, cancelled, or declined): remove stored values.
          yield* removeAnswered(input.threadId, item);
          if (Exit.isFailure(dispatchExit)) {
            return yield* dispatchExit;
          }
          return yield* new SecretRequestError({ reason: "agent_stopped" });
        }
        // Unable to prove whether the card committed as saved; keep stored values intact.
        if (Exit.isFailure(dispatchExit)) {
          return yield* dispatchExit;
        }
        return yield* new SecretRequestError({
          reason: "record_failed",
          cause: statusResult.failure,
        });
      }),
    );
  }, answerLock.withPermits(1));

  const savedRef: SecretRequests["Service"]["savedRef"] = Effect.fn("SecretRequests.savedRef")(
    function* (input) {
      const ref = yield* refFor(input.threadId, input.turnItemId);
      const stored = yield* store.get(storeName(ref)).pipe(Effect.orElseSucceed(Option.none));
      return Option.map(stored, () => ref);
    },
  );

  const removeLogged = (name: string) =>
    store.remove(name).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not delete a secret request value", {
          errorTag: error._tag,
        }).pipe(Effect.as(false)),
      ),
    );

  // Serialize get/remove so concurrent consumers cannot read the same one-use ref.
  const consumeLock = yield* Semaphore.make(1);
  const consume: SecretRequests["Service"]["consume"] = (input) =>
    consumeRef(input).pipe(
      consumeLock.withPermits(1),
      Effect.tap(() => Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" })),
      Effect.tapError(() =>
        Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
      ),
      Effect.withSpan("SecretRequests.consume"),
    );

  /** A live ref's value, left in the store. */
  const readRef = Effect.fn("SecretRequests.readRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) {
    if (!REF_PATTERN.test(input.ref))
      return yield* new SecretRequestError({ reason: "invalid_ref" });
    const stored = yield* store
      .get(storeName(input.ref))
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })));
    const decoded = Option.flatMap(stored, (bytes) =>
      decodeStored(new TextDecoder().decode(bytes)),
    );
    if (Option.isNone(decoded) || decoded.value.projectId !== input.projectId) {
      return yield* new SecretRequestError({ reason: "ref_unavailable" });
    }
    if ((yield* Clock.currentTimeMillis) - decoded.value.savedAt > SECRET_REF_TTL_MS) {
      yield* removeLogged(storeName(input.ref));
      return yield* new SecretRequestError({ reason: "ref_expired" });
    }
    return decoded.value.value;
  });

  const consumeRef = Effect.fn("SecretRequests.consumeRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) {
    const value = yield* readRef(input);
    // One use: the value moves into whatever consumed it. If it cannot be
    // deleted, it is not handed out, so a ref is never used twice.
    if (!(yield* removeLogged(storeName(input.ref)))) {
      return yield* new SecretRequestError({ reason: "consume_failed" });
    }
    return value;
  });

  const writeSecretFile = (dir: string, file: string, value: string) => {
    const partial = `${file}.partial`;
    const bytes = new TextEncoder().encode(value);
    const openFlags =
      NodeFS.constants.O_CREAT |
      NodeFS.constants.O_EXCL |
      NodeFS.constants.O_WRONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0);

    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* Effect.tryPromise({
          try: async () => {
            await ensureOwnerOnlyDirectoryAsync(dir, platform);
            await removeStalePartialIfRegularAsync(partial);
          },
          catch: (cause) => new SecretRequestError({ reason: "store_failed", cause }),
        });

        let handle: NodeFSP.FileHandle | undefined;
        let partialIdentity: CheckedFileIdentity | undefined;
        let published = false;
        const cleanup = Effect.suspend(() =>
          Effect.promise(async () => {
            if (handle !== undefined) {
              const closingHandle = handle;
              handle = undefined;
              await closingHandle.close().catch(() => {});
            }
            if (!published && partialIdentity !== undefined) {
              const identityToClean = partialIdentity;
              await unlinkIfMatchesIdentityAsync(partial, identityToClean).catch(() => false);
            }
          }),
        );
        yield* Effect.gen(function* () {
          handle = yield* Effect.tryPromise({
            try: async () => {
              const opened = await NodeFSP.open(partial, openFlags, 0o600);
              const fdStat = await opened.stat({ bigint: true });
              partialIdentity = { dev: fdStat.dev, ino: fdStat.ino };
              if (platform !== "win32") {
                await opened.chmod(0o600);
              }
              return opened;
            },
            catch: (cause) => new SecretRequestError({ reason: "store_failed", cause }),
          });

          const activeHandle = handle;
          yield* restore(
            Effect.tryPromise({
              try: async () => {
                await activeHandle.writeFile(bytes);
                await activeHandle.sync();
              },
              catch: (cause) => new SecretRequestError({ reason: "store_failed", cause }),
            }),
          );

          handle = undefined;
          yield* Effect.tryPromise({
            try: () => activeHandle.close(),
            catch: (cause) => new SecretRequestError({ reason: "store_failed", cause }),
          });

          yield* restore(
            Effect.tryPromise({
              try: async () => {
                await NodeFSP.rename(partial, file);
                published = true;
                await fsyncDirectoryAsync(dir, platform);
              },
              catch: (cause) => new SecretRequestError({ reason: "store_failed", cause }),
            }),
          );
        }).pipe(Effect.ensuring(cleanup));
      }),
    );
  };

  const resolveExistingLegacyDelivery = Effect.fn("SecretRequests.resolveExistingLegacyDelivery")(
    function* (fileName: string, nowMs: number) {
      if (legacyFilesDir === undefined || !(yield* isLegacyV1Active)) {
        return undefined;
      }
      const legacyFile = path.join(legacyFilesDir, fileName);
      const probe = yield* Effect.promise(() =>
        probeDeliveredSecretFileAsync(legacyFile, nowMs, platform),
      );
      if (probe.status === "live") {
        return legacyFile;
      }
      if (probe.status === "unsafe") {
        return yield* new SecretRequestError({ reason: "store_failed" });
      }
      return undefined;
    },
  );

  const saveToFile: SecretRequests["Service"]["saveToFile"] = Effect.fn(
    "SecretRequests.saveToFile",
  )(function* (input) {
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    // Only a card that told the user the agent's commands can read the value may write it out.
    if (
      item?.type !== "secret_request" ||
      item.secretStatus !== "saved" ||
      item.delivery !== "file"
    ) {
      return yield* new SecretRequestError({ reason: "not_a_file_request" });
    }
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const projectId = records.thread.projectId;
    const deliver = Effect.fn("SecretRequests.deliverFile")(function* (field: FieldName) {
      const ref = yield* refFor(input.threadId, item.id, field);
      const fileName = ref.slice(SECRET_REF_PREFIX.length);
      const nowMs = yield* Clock.currentTimeMillis;

      // One use: the file counts as delivered only once the stored copy is gone. A retry with the
      // same clientRequestId gets the file the first call wrote and finishes that removal.
      const finishRemoveStored = (deliveredPath: string) =>
        removeLogged(storeName(ref)).pipe(
          Effect.flatMap((removed) =>
            removed
              ? Effect.succeed(deliveredPath)
              : new SecretRequestError({ reason: "consume_failed" }),
          ),
        );

      // When in V1, first honor a proved unexpired legacy path without copying it.
      const legacyPath = yield* resolveExistingLegacyDelivery(fileName, nowMs);
      if (legacyPath !== undefined) {
        return yield* finishRemoveStored(legacyPath);
      }

      const file = path.join(filesDir, fileName);
      const existing = yield* Effect.promise(() =>
        probeDeliveredSecretFileAsync(file, nowMs, platform),
      );
      if (existing.status === "live") {
        return yield* finishRemoveStored(file);
      }
      if (existing.status === "unsafe") {
        return yield* new SecretRequestError({ reason: "store_failed" });
      }
      if (existing.status === "expired") {
        yield* Effect.promise(() =>
          unlinkIfMatchesIdentityAsync(file, existing.identity).catch(() => false),
        );
      }

      // The stored value goes only after the file is durable on disk, so a failed write can retry.
      const value = yield* readRef({ ref, projectId });
      yield* writeSecretFile(filesDir, file, value);
      return yield* finishRemoveStored(file);
    });
    const { fields } = item;
    return yield* Effect.gen(function* () {
      if (fields === undefined) return { file: yield* deliver(undefined) };
      const files: Record<string, string> = {};
      for (const field of fields) files[field.name] = yield* deliver(field.name);
      return { files };
    }).pipe(consumeLock.withPermits(1));
  });

  const savePasted: SecretRequests["Service"]["savePasted"] = Effect.fn(
    "SecretRequests.savePasted",
  )(function* (input) {
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const ref = yield* refFor(
      input.threadId,
      `pasted\u0000${input.requestNamespace}\u0000${input.requestKey}`,
    );
    const fileName = ref.slice(SECRET_REF_PREFIX.length);
    const file = path.join(filesDir, fileName);
    // A retry with the same clientRequestId gets the file the first call wrote, unchanged, so a
    // command already holding that path never reads another value.
    return yield* Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const legacyPath = yield* resolveExistingLegacyDelivery(fileName, nowMs);
      if (legacyPath !== undefined) {
        return legacyPath;
      }
      const existing = yield* Effect.promise(() =>
        probeDeliveredSecretFileAsync(file, nowMs, platform),
      );
      if (existing.status === "live") {
        return file;
      }
      if (existing.status === "unsafe") {
        return yield* new SecretRequestError({ reason: "store_failed" });
      }
      if (existing.status === "expired") {
        yield* Effect.promise(() =>
          unlinkIfMatchesIdentityAsync(file, existing.identity).catch(() => false),
        );
      }
      yield* writeSecretFile(filesDir, file, input.value);
      return file;
    }).pipe(consumeLock.withPermits(1));
  });

  const sweepExpired = Effect.gen(function* () {
    if (store.directory === undefined) return;
    if ((yield* Effect.promise(() => probeDirectoryNotSymlink(store.directory!))) !== "directory") {
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    const names = (yield* fileSystem.readDirectory(store.directory)).flatMap((file) => {
      const match = STORE_NAME_PATTERN.exec(file);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    let removed = 0;
    for (const name of names) {
      const stored = yield* store.get(name).pipe(Effect.orElseSucceed(Option.none));
      const decoded = Option.flatMap(stored, (bytes) =>
        decodeStored(new TextDecoder().decode(bytes)),
      );
      if (Option.isSome(decoded) && now - decoded.value.savedAt <= SECRET_REF_TTL_MS) continue;
      if (yield* removeLogged(name)) removed += 1;
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_removed": removed });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret refs", cause)),
    Effect.withSpan("SecretRequests.sweepExpired"),
  );

  const sweepDirectoryExpiredFiles = (directory: string, nowMs: number) =>
    Effect.promise(async () => {
      if ((await probeDirectoryNotSymlink(directory)) !== "directory") return 0;
      let removed = 0;
      const names = await NodeFSP.readdir(directory);
      for (const name of names) {
        if (!FILE_NAME_PATTERN.test(name)) continue;
        const candidatePath = NodePath.join(directory, name);
        const probe = await probeDeliveredSecretFileAsync(candidatePath, nowMs, platform);
        if (probe.status !== "expired") continue;
        if (await unlinkIfMatchesIdentityAsync(candidatePath, probe.identity)) {
          removed += 1;
        }
      }
      return removed;
    });

  const sweepExpiredFiles = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    let removed = 0;
    if (filesDir !== undefined) {
      removed += yield* sweepDirectoryExpiredFiles(filesDir, now);
    }
    if (legacyFilesDir !== undefined && (yield* isLegacyV1Active)) {
      removed += yield* sweepDirectoryExpiredFiles(legacyFilesDir, now);
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_files_removed": removed });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret files", cause)),
    Effect.withSpan("SecretRequests.sweepExpiredFiles"),
  );
  const sweep = Effect.andThen(sweepExpired, sweepExpiredFiles);
  yield* sweep;
  yield* sweep.pipe(
    Effect.delay("1 hour"),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  return SecretRequests.of({ answer, savedRef, consume, saveToFile, savePasted });
});

export const layer = Layer.effect(SecretRequests, make);
