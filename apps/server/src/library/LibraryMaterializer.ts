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
} from "./libraryProjectionStaging.ts";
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
const OWNER_DIR_MODE = 0o700;
const PUBLISHED_DIR_MODE = 0o500;
const PUBLISHED_FILE_MODE = 0o400;
const PUBLISHED_EXEC_MODE = 0o500;
const RECEIPT_FILE_MODE = 0o400;
const STAGING_DIR_PLACEHOLDER = ".staging-0000000000000000";
const RECEIPT_TMP_PLACEHOLDER = ".ready-tmp-0000000000000000";
const NON_REPLACEABLE_RECEIPT = new Set(["symlink", "not-file", "foreign-owner", "unreadable"]);

const maxAbsolutePathBytes = (platform: NodeJS.Platform) => (platform === "darwin" ? 1023 : 4095);

const isPackageId = Schema.is(LibraryPackageId);
const isRevisionId = Schema.is(LibraryRevisionId);
const isComponentId = Schema.is(LibraryComponentId);
const isUnsafeStagingEntry = Schema.is(UnsafeStagingEntry);
const textEncoder = new TextEncoder();
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

const refKey = (ref: LibraryMaterializeRef) =>
  `${ref.packageId}\u0000${ref.revisionId}\u0000${ref.componentId}`;

const bytesEqual = (left: Uint8Array, right: Uint8Array) =>
  left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);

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
  state: "queued" | "executing" | "cancelling" | "settled";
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
  const activeEntries = new Set<CoalescedEntry>();
  const inFlightByRef = new Map<string, CoalescedEntry>();

  const settleEntry = (
    entry: CoalescedEntry,
    exit: Exit.Exit<LibraryMaterializedSkill, LibraryMaterializerError>,
  ): CoalescedEntry | null => {
    if (entry.state === "settled") return null;
    const wasActive = activeEntries.delete(entry);
    if (wasActive) executing -= 1;
    if (inFlightByRef.get(entry.key) === entry) inFlightByRef.delete(entry.key);
    entry.state = "settled";
    Deferred.doneUnsafe(entry.done, exit);
    if (!wasActive || closed) return null;
    const next = queued.shift();
    if (next === undefined) return null;
    next.state = "executing";
    executing += 1;
    activeEntries.add(next);
    return next;
  };

  yield* Scope.addFinalizer(
    serviceScope,
    Effect.suspend(() => {
      closed = true;
      for (const entry of queued.splice(0)) {
        settleEntry(entry, Exit.failCause(Cause.interrupt()));
      }
      const fibers: Array<Fiber.Fiber<void, never>> = [];
      for (const entry of activeEntries) {
        if (entry.fiber !== null) {
          entry.state = "cancelling";
          fibers.push(entry.fiber);
        } else {
          settleEntry(entry, Exit.failCause(Cause.interrupt()));
        }
      }
      return fibers.length === 0 ? Effect.void : Fiber.interruptAll(fibers);
    }),
  );

  const fail = (
    ref: LibraryMaterializeRef,
    reason: LibraryMaterializerErrorReason,
    cause?: unknown,
  ) =>
    Effect.fail(
      new LibraryMaterializerError(cause === undefined ? { ref, reason } : { ref, reason, cause }),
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

    const skillMdFile = opened.revision.files.find(
      (item) => item.path === `${component.path}/SKILL.md`,
    );
    if (skillMdFile === undefined) return yield* fail(ref, "unsupported-layout");
    if (skillMdFile.size > SKILL_MATERIALIZATION_LIMITS.maxFileBytes) {
      return yield* fail(ref, "limit");
    }

    const readRevisionMember = (memberPath: string) =>
      opened.readFile(memberPath).pipe(
        Effect.catchTags({
          LibraryRevisionFileNotFoundError: (cause) => fail(ref, "revision-unavailable", cause),
          LibraryRevisionCorruptError: (cause) => fail(ref, "revision-unavailable", cause),
          LibraryStorageError: (cause) => fail(ref, "io", cause),
        }),
      );

    const skillMdBytes = yield* readRevisionMember(skillMdFile.path);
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

    const revisionHex = ref.revisionId.slice("sha256:".length);
    const receiptName = `.ready.${ref.componentId}`;
    const maxPathBytes = maxAbsolutePathBytes(platform);
    const revisionDirPath = path.join(
      canonicalStateDir,
      "library",
      "materialized",
      "v1",
      ref.packageId,
      revisionHex,
    );
    const publishedDirPath = `${revisionDirPath}/${ref.componentId}`;
    const stagingDirPath = `${revisionDirPath}/${STAGING_DIR_PLACEHOLDER}`;
    const exceedsPathLimit = (candidate: string) =>
      textEncoder.encode(candidate).byteLength > maxPathBytes;
    if (
      exceedsPathLimit(`${revisionDirPath}/${receiptName}`) ||
      exceedsPathLimit(`${revisionDirPath}/${RECEIPT_TMP_PLACEHOLDER}`) ||
      exceedsPathLimit(publishedDirPath) ||
      exceedsPathLimit(stagingDirPath) ||
      plan.files.some(
        ({ relativePath }) =>
          exceedsPathLimit(`${publishedDirPath}/${relativePath}`) ||
          exceedsPathLimit(`${stagingDirPath}/${relativePath}`),
      )
    ) {
      return yield* fail(ref, "limit");
    }

    const tree = makeStagingTree(platform, launch);
    if (tree === null) return yield* fail(ref, "unsupported-platform");

    const expectedReceiptBytes = textEncoder.encode(`v1 ${plan.treeDigest}\n`);
    const expectedFiles = new Map<string, ExpectedFile>(
      plan.files.map(({ relativePath, descriptor }) => [
        relativePath,
        { size: descriptor.size, sha256: descriptor.sha256, executable: descriptor.executable },
      ]),
    );

    const runStaging = <A>(
      run: () => Promise<A>,
      mapCode?: (code: string | undefined) => LibraryMaterializerErrorReason | undefined,
    ) =>
      Effect.tryPromise({
        try: run,
        catch: (cause) =>
          new LibraryMaterializerError({
            ref,
            reason:
              mapCode?.(errorCode(cause)) ??
              (isUnsafeStagingEntry(cause) ? "cache-conflict" : "io"),
            cause,
          }),
      });
    const runStagedCreate = <A>(run: () => Promise<A>) =>
      runStaging(run, (code) => (code === "EEXIST" ? "unsafe-path" : undefined));

    const conflictOnAccess = (code: string | undefined) =>
      code === "EACCES" || code === "EPERM" ? ("cache-conflict" as const) : undefined;
    const runVerify = <A>(run: () => Promise<A>) => runStaging(run, conflictOnAccess);

    const verifyTree = Effect.fnUntraced(function* (target: HeldDirectory, createdHere: boolean) {
      const valid = yield* runStaging(
        () =>
          tree.matches(target, expectedFiles, {
            createdHere,
            directoryMode: PUBLISHED_DIR_MODE,
            fileModes: { regular: PUBLISHED_FILE_MODE, executable: PUBLISHED_EXEC_MODE },
            requireSingleLink: true,
            strictDirectories: true,
            maxEntriesPerDirectory: SKILL_MATERIALIZATION_LIMITS.maxFiles,
          }),
        (code) => (code === "ENOENT" ? "cache-conflict" : conflictOnAccess(code)),
      );
      if (!valid) return yield* fail(ref, "cache-conflict");
    });

    const isExpectedReceipt = (receipt: Awaited<ReturnType<typeof tree.readSmallFile>>): boolean =>
      receipt.status === "ok" && bytesEqual(receipt.bytes, expectedReceiptBytes);

    const writeOrVerifyReceipt = Effect.fnUntraced(function* (
      revisionDir: HeldDirectory,
      replaceExisting: boolean,
    ) {
      const tmpName = `.ready-tmp-${NodeCrypto.randomBytes(8).toString("hex")}`;
      yield* runStaging(() =>
        tree.writeFile(revisionDir, tmpName, expectedReceiptBytes, RECEIPT_FILE_MODE, {
          fsync: true,
        }),
      );
      const renamed = yield* runStaging(() =>
        tree.publish(revisionDir, tmpName, receiptName, { noReplace: !replaceExisting }),
      );
      if (!renamed) {
        yield* runStaging(() => tree.discard());
        if (
          !isExpectedReceipt(yield* runVerify(() => tree.readSmallFile(revisionDir, receiptName)))
        ) {
          return yield* fail(ref, "cache-conflict");
        }
      }
      yield* runStaging(() => tree.fsyncDirectory(revisionDir));
    });

    const verifyPublishedOrAdopt = Effect.fnUntraced(function* (
      revisionDir: HeldDirectory,
      directory: string,
    ) {
      let existing = yield* runVerify(() => tree.openExisting(revisionDir, ref.componentId));
      const receipt = yield* runVerify(() => tree.readSmallFile(revisionDir, receiptName));
      if (existing === null) {
        if (receipt.status === "missing") return false;
        existing = yield* runVerify(() => tree.openExisting(revisionDir, ref.componentId));
        if (existing === null) return yield* fail(ref, "cache-conflict");
      }
      yield* verifyTree(existing, false);
      if (!isExpectedReceipt(receipt)) {
        if (receipt.status === "invalid" && NON_REPLACEABLE_RECEIPT.has(receipt.reason)) {
          return yield* fail(ref, "cache-conflict");
        }
        yield* runStaging(() => tree.fsyncDirectory(revisionDir));
        yield* writeOrVerifyReceipt(revisionDir, receipt.status !== "missing");
      }
      yield* runVerify(() => tree.confirmPath(directory, existing));
      return true;
    });

    const stageAndPublish = Effect.fnUntraced(function* (
      revisionDir: HeldDirectory,
      directory: string,
    ) {
      const stagingName = `.staging-${NodeCrypto.randomBytes(8).toString("hex")}`;
      const staging = yield* runStaging(() =>
        tree.makeDirectory(revisionDir, stagingName, "new", OWNER_DIR_MODE, { exactMode: true }),
      );
      const dirsByKey = new Map<string, HeldDirectory>([["", staging]]);
      const subdirs: Array<{
        readonly dir: HeldDirectory;
        readonly parent: HeldDirectory;
        readonly name: string;
        readonly depth: number;
      }> = [];

      for (const { relativePath, descriptor } of plan.files) {
        const bytes =
          relativePath === "SKILL.md" ? skillMdBytes : yield* readRevisionMember(descriptor.path);
        const segments = relativePath.split("/");
        let parent = staging;
        for (let index = 0; index < segments.length - 1; index += 1) {
          const key = segments.slice(0, index + 1).join("/");
          const known = dirsByKey.get(key);
          if (known !== undefined) {
            parent = known;
            continue;
          }
          const dirParent = parent;
          const name = segments[index]!;
          parent = yield* runStagedCreate(() =>
            tree.makeDirectory(dirParent, name, "new", OWNER_DIR_MODE, { exactMode: true }),
          );
          dirsByKey.set(key, parent);
          subdirs.push({ dir: parent, parent: dirParent, name, depth: index + 1 });
        }
        const mode = descriptor.executable ? PUBLISHED_EXEC_MODE : PUBLISHED_FILE_MODE;
        yield* runStagedCreate(() =>
          tree.writeFile(parent, segments.at(-1)!, bytes, mode, { fsync: true }),
        );
      }

      for (const subdir of subdirs.toSorted((left, right) => right.depth - left.depth)) {
        yield* runStaging(() =>
          tree.chmodDirectory(subdir.parent, subdir.name, subdir.dir, PUBLISHED_DIR_MODE),
        );
        yield* runStaging(() => tree.fsyncDirectory(subdir.dir));
      }
      yield* runStaging(() =>
        tree.chmodDirectory(revisionDir, stagingName, staging, PUBLISHED_DIR_MODE),
      );
      yield* runStaging(() => tree.fsyncDirectory(staging));
      yield* verifyTree(staging, true);

      const renamed = yield* runStaging(() =>
        tree.publish(revisionDir, stagingName, ref.componentId, { noReplace: true }),
      );
      if (!renamed) {
        yield* runStaging(() => tree.discard());
        if (yield* verifyPublishedOrAdopt(revisionDir, directory)) return true;
        return yield* fail(ref, "cache-conflict");
      }

      yield* runStaging(() => tree.fsyncDirectory(revisionDir));
      yield* writeOrVerifyReceipt(revisionDir, false);
      yield* runStaging(() => tree.confirmPath(directory, staging));
      return false;
    });

    return yield* Effect.gen(function* () {
      const stateRoot = yield* runStaging(() => tree.openRoot(canonicalStateDir));
      let revisionDir = yield* runStaging(() =>
        tree.makeDirectory(stateRoot, "library", "if-missing", OWNER_DIR_MODE),
      );
      for (const segment of ["materialized", "v1", ref.packageId, revisionHex]) {
        const parent = revisionDir;
        revisionDir = yield* runStaging(() =>
          tree.makeDirectory(parent, segment, "if-missing", OWNER_DIR_MODE, { exactMode: true }),
        );
        if ((yield* runStaging(() => tree.statDirectory(revisionDir))).mode !== OWNER_DIR_MODE) {
          return yield* fail(ref, "cache-conflict");
        }
      }

      const directory = path.join(revisionDir.path, ref.componentId);
      const reused =
        (yield* verifyPublishedOrAdopt(revisionDir, directory)) ||
        (yield* stageAndPublish(revisionDir, directory));
      return {
        ref,
        directory,
        skillFile: path.join(directory, "SKILL.md"),
        treeDigest: plan.treeDigest,
        fileCount: plan.fileCount,
        totalBytes: plan.totalBytes,
        reused,
      } satisfies LibraryMaterializedSkill;
    }).pipe(Effect.ensuring(Effect.promise(() => tree.close())));
  });

  const claim = (
    key: string,
    ref: LibraryMaterializeRef,
    platform: NodeJS.Platform,
    launch: StagingLaunch,
  ):
    | { readonly action: "closed" }
    | { readonly action: "limit" }
    | { readonly action: "wait-cancelling"; readonly entry: CoalescedEntry }
    | { readonly action: "join"; readonly entry: CoalescedEntry }
    | { readonly action: "start"; readonly entry: CoalescedEntry } => {
    if (closed) return { action: "closed" };
    const existing = inFlightByRef.get(key);
    if (existing !== undefined) {
      if (existing.state === "cancelling") return { action: "wait-cancelling", entry: existing };
      existing.waiters += 1;
      return { action: "join", entry: existing };
    }
    const nextState =
      executing < MAX_EXECUTING ? "executing" : queued.length < MAX_QUEUED ? "queued" : null;
    if (nextState === null) return { action: "limit" };
    const entry: CoalescedEntry = {
      key,
      ref,
      platform,
      launch,
      done: Deferred.makeUnsafe<LibraryMaterializedSkill, LibraryMaterializerError>(),
      state: nextState,
      waiters: 1,
      fiber: null,
    };
    inFlightByRef.set(key, entry);
    if (nextState === "executing") {
      executing += 1;
      activeEntries.add(entry);
      return { action: "start", entry };
    }
    queued.push(entry);
    return { action: "join", entry };
  };

  const isEntryCancelling = (entry: CoalescedEntry): boolean =>
    closed || entry.state === "cancelling";

  // Internal queue worker launcher; each materialization already runs under materialize's span.
  const launchEntry = Effect.fnUntraced(function* (entry: CoalescedEntry): Effect.fn.Return<void> {
    if (closed || entry.state !== "executing") {
      settleEntry(entry, Exit.failCause(Cause.interrupt()));
      return;
    }
    let workerExit: Exit.Exit<LibraryMaterializedSkill, LibraryMaterializerError> = Exit.failCause(
      Cause.interrupt(),
    );
    const worker = Effect.gen(function* () {
      if (closed || entry.state !== "executing") return;
      workerExit = yield* Effect.exit(
        Effect.interruptible(executeMaterialize(entry.ref, entry.platform, entry.launch)),
      );
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          const next = settleEntry(entry, workerExit);
          return next !== null ? launchEntry(next) : Effect.void;
        }),
      ),
    );
    const fiber = yield* Effect.forkDetach(worker, { uninterruptible: true });
    entry.fiber = fiber;
    if (isEntryCancelling(entry)) {
      yield* Effect.forkDetach(Fiber.interrupt(fiber));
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
        for (;;) {
          const claimed = yield* Effect.sync(() => claim(key, ref, platform, launch));
          if (claimed.action === "closed") return yield* Effect.interrupt;
          if (claimed.action === "limit") return yield* fail(ref, "limit");
          if (claimed.action === "wait-cancelling") {
            yield* restore(Effect.exit(Deferred.await(claimed.entry.done)));
            continue;
          }
          const active = claimed.entry;
          if (claimed.action === "start") yield* launchEntry(active);
          return yield* restore(Deferred.await(active.done)).pipe(
            Effect.onInterrupt(() =>
              Effect.suspend(() => {
                active.waiters -= 1;
                if (active.waiters > 0 || active.state === "settled") return Effect.void;
                if (active.state === "queued") {
                  const index = queued.indexOf(active);
                  if (index !== -1) queued.splice(index, 1);
                  settleEntry(active, Exit.failCause(Cause.interrupt()));
                  return Effect.void;
                }
                active.state = "cancelling";
                return active.fiber !== null ? Fiber.interrupt(active.fiber) : Effect.void;
              }),
            ),
          );
        }
      }),
    );
  });

  return LibraryMaterializer.of({ materialize });
});

export const layer = Layer.effect(LibraryMaterializer, make);
