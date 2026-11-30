// @effect-diagnostics nodeBuiltinImport:off -- generates unique staging directory names.
import * as NodeCrypto from "node:crypto";

import {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
  isPortablePackagePath,
  type LibraryContentDigest,
} from "@t3tools/contracts/library";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as PackageLibrary from "./PackageLibrary.ts";
import {
  UnsafeStagingEntry,
  makeStagingTree,
  type ExpectedFile,
  type HeldDirectory,
  type StagingLaunch,
  type StagingTree,
} from "./libraryProjectionStaging.ts";
import { sha256Digest } from "./libraryRevision.ts";
import {
  SKILL_MATERIALIZATION_LIMITS,
  planSkillMaterialization,
  type LibraryMaterializeRef,
} from "./librarySkillMaterializationPlan.ts";

export type { LibraryMaterializeRef } from "./librarySkillMaterializationPlan.ts";

const LibraryMaterializerErrorReasonSchema = Schema.Literals([
  "unsupported-platform",
  "revision-unavailable",
  "component-not-found",
  "not-skill",
  "unsupported-layout",
  "unsafe-path",
  "limit",
  "cache-conflict",
  "io",
]);
export type LibraryMaterializerErrorReason = typeof LibraryMaterializerErrorReasonSchema.Type;

export class LibraryMaterializerError extends Schema.TaggedError<LibraryMaterializerError>()(
  "LibraryMaterializerError",
  {
    // Plain strings so rejecting a malformed or non-portable ref never fails error construction.
    ref: Schema.Struct({
      packageId: Schema.String,
      revisionId: Schema.String,
      componentId: Schema.String,
    }),
    reason: LibraryMaterializerErrorReasonSchema,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to materialize library skill ${this.ref.packageId}/${this.ref.componentId}@${this.ref.revisionId}: ${this.reason}.`;
  }
}

export interface LibraryMaterializedSkill {
  readonly ref: LibraryMaterializeRef;
  readonly directory: string;
  readonly skillFile: string;
  readonly treeDigest: LibraryContentDigest;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly reused: boolean;
}

/**
 * Materializes one verified skill component of one Library revision into an immutable, owner-only
 * directory under `<stateDir>/library/materialized/v1/<packageId>/<revisionHex>/<componentId>/`.
 */
export class LibraryMaterializer extends Context.Service<
  LibraryMaterializer,
  {
    readonly materialize: (
      ref: LibraryMaterializeRef,
    ) => Effect.Effect<LibraryMaterializedSkill, LibraryMaterializerError>;
  }
>()("t3/library/LibraryMaterializer") {}

const MAX_EXECUTING = 2;
const MAX_QUEUED = 8;
const RECEIPT_MAX_BYTES = 256;
const OWNER_DIR_MODE = 0o700;
const PUBLISHED_DIR_MODE = 0o500;
const PUBLISHED_FILE_MODE = 0o400;
const PUBLISHED_EXEC_MODE = 0o500;
const RECEIPT_FILE_MODE = 0o400;

const isPackageId = Schema.is(LibraryPackageId);
const isRevisionId = Schema.is(LibraryRevisionId);
const isComponentId = Schema.is(LibraryComponentId);
const isUnsafeStagingEntry = Schema.is(UnsafeStagingEntry);
const textEncoder = new TextEncoder();
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

const refKey = (ref: LibraryMaterializeRef) =>
  `${ref.packageId}\u0000${ref.revisionId}\u0000${ref.componentId}`;

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
};

const errorCode = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

type CoalescedEntry = {
  readonly key: string;
  readonly ref: LibraryMaterializeRef;
  readonly platform: NodeJS.Platform;
  readonly launch: StagingLaunch;
  readonly done: Deferred.Deferred<LibraryMaterializedSkill, LibraryMaterializerError>;
  state: "queued" | "executing" | "settled";
  waiters: number;
  fiber: Fiber.Fiber<void, never> | null;
};

const make = Effect.gen(function* () {
  const library = yield* PackageLibrary.PackageLibrary;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serviceScope = yield* Scope.Scope;

  let closed = false;
  let executing = 0;
  const queued: Array<CoalescedEntry> = [];
  const inFlightByRef = new Map<string, CoalescedEntry>();

  yield* Scope.addFinalizer(
    serviceScope,
    Effect.sync(() => {
      closed = true;
      for (const entry of queued.splice(0)) {
        if (inFlightByRef.get(entry.key) === entry) inFlightByRef.delete(entry.key);
        entry.state = "settled";
        Deferred.doneUnsafe(entry.done, Exit.failCause(Cause.interrupt()));
      }
    }),
  );

  const fail = (
    ref: LibraryMaterializeRef,
    reason: LibraryMaterializerErrorReason,
    cause?: unknown,
  ) =>
    Effect.fail(
      cause === undefined
        ? new LibraryMaterializerError({ ref, reason })
        : new LibraryMaterializerError({ ref, reason, cause }),
    );

  // Per-call helpers share the materialize span; tracing every directory/file step only adds noise.
  const executeMaterialize = Effect.fnUntraced(function* (
    ref: LibraryMaterializeRef,
    platform: NodeJS.Platform,
    launch: StagingLaunch,
  ): Effect.fn.Return<LibraryMaterializedSkill, LibraryMaterializerError> {
    const opened = yield* library
      .openRevision({ packageId: ref.packageId, revisionId: ref.revisionId })
      .pipe(
        Effect.catchTags({
          LibraryRevisionNotFoundError: (cause) => fail(ref, "revision-unavailable", cause),
          LibraryRevisionCorruptError: (cause) => fail(ref, "revision-unavailable", cause),
          LibraryStorageError: (cause) => fail(ref, "io", cause),
        }),
      );

    const component = opened.revision.components.find((item) => item.id === ref.componentId);
    if (component === undefined) return yield* fail(ref, "component-not-found");
    if (component.kind !== "skill") return yield* fail(ref, "not-skill");
    if (!isPortablePackagePath(component.path)) return yield* fail(ref, "unsafe-path");

    const skillMdPath = `${component.path}/SKILL.md`;
    const skillMdFile = opened.revision.files.find((item) => item.path === skillMdPath);
    if (skillMdFile === undefined) return yield* fail(ref, "unsupported-layout");
    if (skillMdFile.size > SKILL_MATERIALIZATION_LIMITS.maxFileBytes) {
      return yield* fail(ref, "limit");
    }

    const readRevisionMember = Effect.fnUntraced(function* (memberPath: string) {
      return yield* opened.readFile(memberPath).pipe(
        Effect.catchTags({
          LibraryRevisionFileNotFoundError: (cause) => fail(ref, "revision-unavailable", cause),
          LibraryRevisionCorruptError: (cause) => fail(ref, "revision-unavailable", cause),
          LibraryStorageError: (cause) => fail(ref, "io", cause),
        }),
      );
    });

    const skillMdBytes = yield* readRevisionMember(skillMdFile.path);
    if (
      skillMdBytes.byteLength !== skillMdFile.size ||
      sha256Digest(skillMdBytes) !== skillMdFile.sha256
    ) {
      return yield* fail(ref, "revision-unavailable");
    }

    const skillMdText = yield* Effect.try({
      try: () => strictUtf8Decoder.decode(skillMdBytes),
      catch: (cause) => new LibraryMaterializerError({ ref, reason: "unsupported-layout", cause }),
    });

    const planned = planSkillMaterialization({
      revision: opened.revision,
      componentId: ref.componentId,
      skillMdText,
    });
    if (!planned.ok) return yield* fail(ref, planned.reason);
    const plan = planned.plan;

    if (!path.isAbsolute(config.stateDir)) return yield* fail(ref, "unsafe-path");
    const canonicalStateDir = yield* fileSystem
      .realPath(config.stateDir)
      .pipe(Effect.mapError((cause) => new LibraryMaterializerError({ ref, reason: "io", cause })));

    const tree = makeStagingTree(platform, launch);
    if (tree === null) return yield* fail(ref, "unsupported-platform");

    const revisionHex = ref.revisionId.slice("sha256:".length);
    const receiptName = `.ready.${ref.componentId}`;
    const expectedReceiptBytes = textEncoder.encode(`v1 ${plan.treeDigest}\n`);
    const expectedFiles = new Map<string, ExpectedFile>(
      plan.files.map((entry) => [
        entry.relativePath,
        {
          size: entry.descriptor.size,
          sha256: entry.descriptor.sha256,
          executable: entry.descriptor.executable,
        },
      ]),
    );

    const runStaging = <A>(run: () => Promise<A>) =>
      Effect.tryPromise({
        try: run,
        catch: (cause) =>
          new LibraryMaterializerError({
            ref,
            reason: isUnsafeStagingEntry(cause) ? "cache-conflict" : "io",
            cause,
          }),
      });

    const ensureOwnerOnlyDir = Effect.fnUntraced(function* (parent: HeldDirectory, name: string) {
      const directory = yield* runStaging(() =>
        tree.makeDirectory(parent, name, "if-missing", OWNER_DIR_MODE, { exactMode: true }),
      );
      const stat = yield* runStaging(() => tree.statDirectory(directory));
      if (stat.mode !== OWNER_DIR_MODE) return yield* fail(ref, "cache-conflict");
      return directory;
    });

    const matchOptions = (createdHere: boolean, directoryMode: number) => ({
      createdHere,
      directoryMode,
      fileModes: { regular: PUBLISHED_FILE_MODE, executable: PUBLISHED_EXEC_MODE },
      requireSingleLink: true,
      strictDirectories: true,
      maxEntriesPerDirectory: SKILL_MATERIALIZATION_LIMITS.maxFiles,
    });

    const verifyPublished = Effect.fnUntraced(function* (
      revisionDir: HeldDirectory,
      directory: string,
    ) {
      const receipt = yield* runStaging(() =>
        tree.readSmallFile(revisionDir, receiptName, {
          maxBytes: RECEIPT_MAX_BYTES,
          expectedMode: RECEIPT_FILE_MODE,
          requireSingleLink: true,
        }),
      );
      if (receipt.status === "invalid") return yield* fail(ref, "cache-conflict");

      const existing = yield* runStaging(() => tree.openExisting(revisionDir, ref.componentId));
      if (existing === null && receipt.status === "missing") return false;
      if (existing === null || receipt.status !== "ok") return yield* fail(ref, "cache-conflict");
      if (!bytesEqual(receipt.bytes, expectedReceiptBytes)) {
        return yield* fail(ref, "cache-conflict");
      }

      const validTree = yield* Effect.tryPromise({
        try: () => tree.matches(existing, expectedFiles, matchOptions(false, PUBLISHED_DIR_MODE)),
        catch: (cause) =>
          new LibraryMaterializerError({
            ref,
            reason:
              isUnsafeStagingEntry(cause) || errorCode(cause) === "ENOENT"
                ? "cache-conflict"
                : "io",
            cause,
          }),
      });
      if (!validTree) return yield* fail(ref, "cache-conflict");

      const confirmedReceipt = yield* runStaging(() =>
        tree.readSmallFile(revisionDir, receiptName, {
          maxBytes: RECEIPT_MAX_BYTES,
          expectedMode: RECEIPT_FILE_MODE,
          requireSingleLink: true,
        }),
      );
      if (
        confirmedReceipt.status !== "ok" ||
        confirmedReceipt.dev !== receipt.dev ||
        confirmedReceipt.ino !== receipt.ino ||
        !bytesEqual(confirmedReceipt.bytes, expectedReceiptBytes)
      ) {
        return yield* fail(ref, "cache-conflict");
      }

      yield* runStaging(() => tree.confirmPath(directory, existing));
      return true;
    });

    const stageAndPublish = Effect.fnUntraced(function* (
      activeTree: StagingTree,
      revisionDir: HeldDirectory,
      directory: string,
    ) {
      const stagingName = `.staging-${NodeCrypto.randomBytes(8).toString("hex")}`;
      const staging = yield* runStaging(() =>
        activeTree.makeDirectory(revisionDir, stagingName, "new", OWNER_DIR_MODE, {
          exactMode: true,
        }),
      );

      type StagedDir = {
        readonly dir: HeldDirectory;
        readonly parent: HeldDirectory;
        readonly name: string;
        readonly depth: number;
      };
      const dirsByKey = new Map<string, HeldDirectory>([["", staging]]);
      const subdirs: Array<StagedDir> = [];

      const ensureStagedParent = Effect.fnUntraced(function* (segments: ReadonlyArray<string>) {
        let current = staging;
        for (let index = 0; index < segments.length; index += 1) {
          const key = segments.slice(0, index + 1).join("/");
          const known = dirsByKey.get(key);
          if (known !== undefined) {
            current = known;
            continue;
          }
          const parent = current;
          const name = segments[index]!;
          current = yield* runStaging(() =>
            activeTree.makeDirectory(parent, name, "new", OWNER_DIR_MODE, { exactMode: true }),
          );
          dirsByKey.set(key, current);
          subdirs.push({ dir: current, parent, name, depth: index + 1 });
        }
        return current;
      });

      for (const { relativePath, descriptor } of plan.files) {
        const bytes =
          relativePath === "SKILL.md" ? skillMdBytes : yield* readRevisionMember(descriptor.path);
        if (bytes.byteLength !== descriptor.size || sha256Digest(bytes) !== descriptor.sha256) {
          return yield* fail(ref, "revision-unavailable");
        }
        const segments = relativePath.split("/");
        const parent = yield* ensureStagedParent(segments.slice(0, -1));
        const mode = descriptor.executable ? PUBLISHED_EXEC_MODE : PUBLISHED_FILE_MODE;
        yield* runStaging(() =>
          activeTree.writeFile(parent, segments.at(-1)!, bytes, mode, { fsync: true }),
        );
      }

      const stagedOk = yield* runStaging(() =>
        activeTree.matches(staging, expectedFiles, matchOptions(true, OWNER_DIR_MODE)),
      );
      if (!stagedOk) return yield* fail(ref, "cache-conflict");

      // Lock down subdirectories bottom-up while keeping the staging root 0700 until just before rename.
      for (const subdir of subdirs.toSorted((left, right) => right.depth - left.depth)) {
        yield* runStaging(() =>
          activeTree.chmodDirectory(subdir.parent, subdir.name, subdir.dir, PUBLISHED_DIR_MODE),
        );
        yield* runStaging(() => activeTree.fsyncDirectory(subdir.dir));
      }

      yield* runStaging(() =>
        activeTree.chmodDirectory(revisionDir, stagingName, staging, PUBLISHED_DIR_MODE),
      );
      yield* runStaging(() => activeTree.fsyncDirectory(staging));

      const renamed = yield* runStaging(() =>
        activeTree.publish(revisionDir, stagingName, ref.componentId, { noReplace: true }),
      );
      if (!renamed) {
        yield* runStaging(() => activeTree.discard());
        if (yield* verifyPublished(revisionDir, directory)) return true;
        return yield* fail(ref, "cache-conflict");
      }

      const published = yield* runStaging(() =>
        activeTree.openExisting(revisionDir, ref.componentId),
      );
      if (published === null || published.dev !== staging.dev || published.ino !== staging.ino) {
        return yield* fail(ref, "cache-conflict");
      }

      yield* runStaging(() => activeTree.fsyncDirectory(revisionDir));
      yield* Effect.tryPromise({
        try: () =>
          activeTree.writeFile(revisionDir, receiptName, expectedReceiptBytes, RECEIPT_FILE_MODE, {
            fsync: true,
            unpublished: false,
          }),
        catch: (cause) =>
          new LibraryMaterializerError({
            ref,
            reason:
              isUnsafeStagingEntry(cause) || errorCode(cause) === "EEXIST"
                ? "cache-conflict"
                : "io",
            cause,
          }),
      });
      yield* runStaging(() => activeTree.fsyncDirectory(revisionDir));

      const verified = yield* runStaging(() =>
        activeTree.matches(published, expectedFiles, matchOptions(true, PUBLISHED_DIR_MODE)),
      );
      if (!verified) return yield* fail(ref, "cache-conflict");

      const receipt = yield* runStaging(() =>
        activeTree.readSmallFile(revisionDir, receiptName, {
          maxBytes: RECEIPT_MAX_BYTES,
          expectedMode: RECEIPT_FILE_MODE,
          requireSingleLink: true,
        }),
      );
      if (receipt.status !== "ok" || !bytesEqual(receipt.bytes, expectedReceiptBytes)) {
        return yield* fail(ref, "cache-conflict");
      }
      yield* runStaging(() => activeTree.confirmPath(directory, published));
      return false;
    });

    const build = Effect.fnUntraced(function* (): Effect.fn.Return<
      LibraryMaterializedSkill,
      LibraryMaterializerError
    > {
      const stateRoot = yield* runStaging(() => tree.openRoot(canonicalStateDir));
      const libraryDir = yield* runStaging(() =>
        tree.makeDirectory(stateRoot, "library", "if-missing", OWNER_DIR_MODE),
      );
      const materializedDir = yield* ensureOwnerOnlyDir(libraryDir, "materialized");
      const v1Dir = yield* ensureOwnerOnlyDir(materializedDir, "v1");
      const packageDir = yield* ensureOwnerOnlyDir(v1Dir, ref.packageId);
      const revisionDir = yield* ensureOwnerOnlyDir(packageDir, revisionHex);

      const directory = path.join(revisionDir.path, ref.componentId);
      const skillFile = path.join(directory, "SKILL.md");
      const finish = (reused: boolean): LibraryMaterializedSkill => ({
        ref,
        directory,
        skillFile,
        treeDigest: plan.treeDigest,
        fileCount: plan.fileCount,
        totalBytes: plan.totalBytes,
        reused,
      });

      if (yield* verifyPublished(revisionDir, directory)) return finish(true);
      const reusedWinner = yield* stageAndPublish(tree, revisionDir, directory);
      return finish(reusedWinner);
    });

    return yield* build().pipe(Effect.ensuring(Effect.promise(() => tree.close())));
  });

  // Internal queue admission helper; each materialization already runs under materialize's span.
  const startEntry = Effect.fnUntraced(function* (entry: CoalescedEntry): Effect.fn.Return<void> {
    entry.state = "executing";
    executing += 1;
    const worker = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          restore(executeMaterialize(entry.ref, entry.platform, entry.launch)),
        );
        if (inFlightByRef.get(entry.key) === entry) inFlightByRef.delete(entry.key);
        entry.state = "settled";
        Deferred.doneUnsafe(entry.done, exit);
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            if (inFlightByRef.get(entry.key) === entry) inFlightByRef.delete(entry.key);
            if (entry.state !== "settled") {
              entry.state = "settled";
              Deferred.doneUnsafe(entry.done, Exit.failCause(Cause.interrupt()));
            }
            executing -= 1;
            if (closed) return Effect.void;
            const next = queued.shift();
            return next !== undefined ? startEntry(next) : Effect.void;
          }),
        ),
      ),
    );
    entry.fiber = yield* Effect.forkIn(worker, serviceScope);
    if (entry.waiters === 0) {
      yield* Effect.forkIn(Fiber.interrupt(entry.fiber), serviceScope);
    }
  });

  const materialize: LibraryMaterializer["Service"]["materialize"] = Effect.fn(
    "LibraryMaterializer.materialize",
  )(function* (ref) {
    const platform = yield* HostProcess.Platform;
    if (platform !== "linux" && platform !== "darwin") {
      return yield* fail(ref, "unsupported-platform");
    }
    if (
      !isPackageId(ref.packageId) ||
      !isRevisionId(ref.revisionId) ||
      !isComponentId(ref.componentId)
    ) {
      return yield* fail(ref, "unsafe-path");
    }
    const launch: StagingLaunch = {
      executable: yield* HostProcess.ExecutablePath,
      isExecutable: yield* HostProcess.IsExecutable,
      environment: yield* HostProcess.Environment,
    };

    const key = refKey(ref);
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let entry = inFlightByRef.get(key);
        if (entry !== undefined) {
          entry.waiters += 1;
        } else if (executing < MAX_EXECUTING) {
          entry = {
            key,
            ref,
            platform,
            launch,
            done: yield* Deferred.make<LibraryMaterializedSkill, LibraryMaterializerError>(),
            state: "executing",
            waiters: 1,
            fiber: null,
          };
          inFlightByRef.set(key, entry);
          yield* startEntry(entry);
        } else if (queued.length < MAX_QUEUED) {
          entry = {
            key,
            ref,
            platform,
            launch,
            done: yield* Deferred.make<LibraryMaterializedSkill, LibraryMaterializerError>(),
            state: "queued",
            waiters: 1,
            fiber: null,
          };
          inFlightByRef.set(key, entry);
          queued.push(entry);
        } else {
          return yield* fail(ref, "limit");
        }

        const active = entry;
        return yield* restore(Deferred.await(active.done)).pipe(
          Effect.onInterrupt(() =>
            Effect.suspend(() => {
              active.waiters -= 1;
              if (active.waiters > 0 || active.state === "settled") return Effect.void;
              if (inFlightByRef.get(active.key) === active) inFlightByRef.delete(active.key);
              if (active.state === "queued") {
                active.state = "settled";
                const index = queued.indexOf(active);
                if (index !== -1) queued.splice(index, 1);
                Deferred.doneUnsafe(active.done, Exit.failCause(Cause.interrupt()));
                return Effect.void;
              }
              return active.fiber !== null ? Fiber.interrupt(active.fiber) : Effect.void;
            }),
          ),
        );
      }),
    );
  });

  return LibraryMaterializer.of({ materialize });
});

export const layer = Layer.effect(LibraryMaterializer, make);
