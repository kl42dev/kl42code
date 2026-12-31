import { type AuthSessionId, type ProjectId } from "@t3tools/contracts";
import * as LibraryRpc from "@t3tools/contracts/libraryRpc";
import {
  buildAuthoredMcpPackageFiles,
  type LibraryPackageRevision,
  type LibrarySourceInspection,
} from "@t3tools/contracts/library";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { isScratchFolderRoot } from "../project/scratchFolderRoot.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as LibraryCheckoutSelection from "./LibraryCheckoutSelection.ts";
import { describeRevisionMcpDefinitions } from "./libraryMcpAdmission.ts";
import { checkPortableFiles } from "./libraryPortable.ts";
import { sha256Digest } from "./libraryRevision.ts";
import * as PackageLibrary from "./PackageLibrary.ts";

const decodeAuthorMcpPackageInput = Schema.decodeUnknownOption(
  LibraryRpc.LibraryAuthorMcpPackageInput,
  { onExcessProperty: "error" },
);
const utf8Encoder = new TextEncoder();

// The wire error deliberately contains no cause, source path, defect text or stored payload.
export const wireError = (error: {
  readonly _tag: string;
  readonly reason?: unknown;
  readonly actualGeneration?: number | undefined;
  readonly conflicts?: LibraryRpc.LibraryOperationError["conflicts"];
  readonly blockedMcp?: LibraryRpc.LibraryOperationError["blockedMcp"];
}) => {
  switch (error._tag) {
    case "LibraryPortableInvalidError":
      return new LibraryRpc.LibraryOperationError({ reason: "portable-invalid" });
    case "LibrarySourceChangedError":
      return new LibraryRpc.LibraryOperationError({ reason: "source-changed" });
    case "LibrarySelectionStaleError":
      return new LibraryRpc.LibraryOperationError({
        reason: "selection-stale",
        ...(error.actualGeneration === undefined
          ? {}
          : { actualGeneration: error.actualGeneration }),
      });
    case "LibrarySelectionConflictError":
      return new LibraryRpc.LibraryOperationError({
        reason: "conflict",
        ...(error.conflicts === undefined ? {} : { conflicts: error.conflicts }),
        ...(error.blockedMcp === undefined || error.blockedMcp.length === 0
          ? {}
          : { blockedMcp: error.blockedMcp }),
      });
    case "LibraryRevisionNotFoundError":
    case "LibraryRevisionCorruptError":
    case "LibraryComponentNotFoundError":
      return new LibraryRpc.LibraryOperationError({ reason: "revision-unavailable" });
    case "LibraryRepositoryLockError":
      return error.reason === "generation-stale" ||
        error.reason === "declaration-changed" ||
        error.reason === "write-in-progress"
        ? new LibraryRpc.LibraryOperationError({
            reason: "lock-changed",
            ...(error.actualGeneration === undefined
              ? {}
              : { actualGeneration: error.actualGeneration }),
          })
        : new LibraryRpc.LibraryOperationError({ reason: "lock-unwritable" });
    case "LibrarySourceInvalidError":
      return new LibraryRpc.LibraryOperationError({
        reason: error.reason === "unsupported-platform" ? "import-unsupported" : "source-invalid",
      });
    case "LibraryUnsafeEntryError":
    case "LibrarySourceLimitError":
    case "LibrarySensitiveFileError":
    case "LibraryManifestInvalidError":
    case "LibrarySourceReadError":
      return new LibraryRpc.LibraryOperationError({ reason: "source-invalid" });
    default:
      return new LibraryRpc.LibraryOperationError({ reason: "unavailable" });
  }
};

type Input<S extends { readonly Type: unknown }> = S["Type"];
type ResolveSkillCheckout = (input: {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
}) => Effect.Effect<
  | { readonly kind: "registered" | "worktree"; readonly cwd: string }
  | { readonly kind: "worktree-missing"; readonly registeredCwd: string },
  { readonly reason: "wrong-project" | "wrong-type" | "unreadable" | "unverified" }
>;

const checkoutUnavailable = () =>
  new LibraryRpc.LibraryOperationError({ reason: "checkout-unavailable" });

export class LibraryManagement extends Context.Service<
  LibraryManagement,
  {
    readonly resolveProjectLock: (
      input: Input<typeof LibraryRpc.LibraryProjectInput>,
    ) => Effect.Effect<
      LibraryRpc.LibraryProjectSelection["locked"],
      LibraryRpc.LibraryOperationError
    >;
    readonly previewExport: (
      input: Input<typeof LibraryRpc.LibraryRevisionInput>,
    ) => Effect.Effect<LibraryRpc.LibraryInspectionView, LibraryRpc.LibraryOperationError>;
    readonly exportRevision: (
      input: Input<typeof LibraryRpc.LibraryExportInput>,
    ) => Effect.Effect<
      import("@t3tools/contracts/libraryPortable").LibraryPortableRevision,
      LibraryRpc.LibraryOperationError
    >;
    readonly importRevision: (
      input: Input<typeof LibraryRpc.LibraryPortableImportInput>,
    ) => Effect.Effect<LibraryRpc.LibraryImportView, LibraryRpc.LibraryOperationError>;
    readonly list: () => Effect.Effect<
      ReadonlyArray<LibraryRpc.LibraryPackageSummary>,
      LibraryRpc.LibraryOperationError
    >;
    readonly listSkillSummaries: (
      input: LibraryRpc.LibraryListSkillSummariesInput,
      sessionId: AuthSessionId,
    ) => Effect.Effect<LibraryRpc.LibrarySkillSummaryPage, LibraryRpc.LibraryOperationError>;
    readonly releaseSkillSummaryIndexes: (sessionId: AuthSessionId) => Effect.Effect<void>;
    readonly readRevision: (
      input: Input<typeof LibraryRpc.LibraryRevisionInput>,
    ) => Effect.Effect<LibraryRpc.LibraryRevisionView, LibraryRpc.LibraryOperationError>;
    readonly inspect: (
      input: Input<typeof LibraryRpc.LibraryDirectoryInput>,
    ) => Effect.Effect<LibraryRpc.LibraryInspectionView, LibraryRpc.LibraryOperationError>;
    readonly import: (
      input: Input<typeof LibraryRpc.LibraryImportInput>,
    ) => Effect.Effect<LibraryRpc.LibraryImportView, LibraryRpc.LibraryOperationError>;
    readonly getSelection: (
      input: Input<typeof LibraryRpc.LibraryProjectInput>,
    ) => Effect.Effect<LibraryRpc.LibraryProjectSelection, LibraryRpc.LibraryOperationError>;
    readonly previewSelection: (
      input: Input<typeof LibraryRpc.LibraryPreviewInput>,
    ) => Effect.Effect<LibraryRpc.LibrarySelectionPreview, LibraryRpc.LibraryOperationError>;
    readonly commitSelection: (
      input: Input<typeof LibraryRpc.LibraryCommitInput>,
    ) => Effect.Effect<LibraryRpc.LibraryProjectSelection, LibraryRpc.LibraryOperationError>;
    readonly supportsThreadCheckout?: true;
    readonly inspectCheckout: (
      input: LibraryRpc.LibraryInspectCheckoutInput,
    ) => Effect.Effect<LibraryRpc.LibraryCheckoutPin, LibraryRpc.LibraryOperationError>;
    /** Regenerates only the checkout's lock from its t3.json declaration; never edits t3.json. */
    readonly writeCheckoutLock: (
      input: Input<typeof LibraryRpc.LibraryCheckoutLockInput>,
    ) => Effect.Effect<LibraryRpc.LibraryCheckoutPin, LibraryRpc.LibraryOperationError>;
    /** Authors one verified portable broker MCP package into this environment's Library as data only. */
    readonly authorMcpPackage: (
      input: Input<typeof LibraryRpc.LibraryAuthorMcpPackageInput>,
    ) => Effect.Effect<LibraryRpc.LibraryImportView, LibraryRpc.LibraryOperationError>;
  }
>()("t3/library/LibraryManagement") {}

const inspectionView = (inspection: LibrarySourceInspection): LibraryRpc.LibraryInspectionView => {
  const revision: LibraryPackageRevision = inspection.revision;
  return {
    summary: {
      packageId: revision.packageId,
      revisionId: revision.revisionId,
      name: revision.manifest.name ?? null,
      version: revision.manifest.version ?? null,
      componentCount: revision.components.length,
      fileCount: revision.files.length,
      totalBytes: inspection.totalBytes,
      importedAt: null,
    },
    components: revision.components,
    files: revision.files,
    excluded: inspection.excluded,
    alreadyImported: inspection.alreadyImported,
    sameVersionRevisions: inspection.sameVersionRevisions,
  };
};

const make = Effect.fn("LibraryManagement.make")(function* (threadCheckout?: {
  readonly resolve: ResolveSkillCheckout;
  readonly projections: ProjectionStoreV2["Service"];
  readonly isScratchRoot: (workspaceRoot: string) => boolean;
}) {
  const library = yield* PackageLibrary.PackageLibrary;
  const projects = yield* ProjectService.ProjectService;
  const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
  const requireProject = Effect.fn("LibraryManagement.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(
        Effect.mapError(
          () => new LibraryRpc.LibraryOperationError({ reason: "project-unavailable" }),
        ),
      );
    if (Option.isNone(project))
      return yield* new LibraryRpc.LibraryOperationError({ reason: "project-unavailable" });
    return project.value;
  });
  const readRevision = Effect.fn("LibraryManagement.readRevision")(function* (
    input: Input<typeof LibraryRpc.LibraryRevisionInput>,
  ) {
    const { summary, revision } = yield* library.getRevision(input);
    const hasMcp = revision.components.some((component) => component.kind === "mcp-server");
    if (!hasMcp) {
      return { summary, components: revision.components };
    }
    // The label is optional metadata of a revision that already verified, so its read never fails the view.
    const mcpDefinitions = yield* library.openRevision(input).pipe(
      Effect.flatMap((opened) =>
        describeRevisionMcpDefinitions({
          revision: opened.revision,
          readDefinitionBytes: (file) =>
            opened.readFile(file.path).pipe(
              Effect.catchTags({
                LibraryRevisionFileNotFoundError: () => Effect.succeed(null),
                LibraryRevisionCorruptError: () => Effect.succeed(null),
              }),
            ),
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    return {
      summary,
      components: revision.components,
      ...(mcpDefinitions === undefined ? {} : { mcpDefinitions }),
    };
  }, Effect.mapError(wireError));
  return LibraryManagement.of({
    resolveProjectLock: Effect.fn("LibraryManagement.resolveProjectLock")(function* ({
      projectId,
    }) {
      const { workspaceRoot } = yield* requireProject(projectId);
      const selection = yield* checkouts
        .resolveForSession({ projectId, cwd: workspaceRoot })
        .pipe(Effect.mapError(wireError));
      return selection.source === "none" ? [] : selection.locked;
    }),
    previewExport: Effect.fn("LibraryManagement.previewExport")(function* (input) {
      yield* library.openRevision({ ...input, portable: true });
      const { revision, summary } = yield* library.getRevision(input);
      yield* checkPortableFiles(revision.files);
      yield* library.verifyRevision(input);
      return {
        summary,
        components: revision.components,
        files: revision.files,
        excluded: [],
        alreadyImported: true,
        sameVersionRevisions: [],
      };
    }, Effect.mapError(wireError)),
    exportRevision: Effect.fn("LibraryManagement.exportRevision")((input) =>
      library.exportPortable(input).pipe(Effect.mapError(wireError)),
    ),
    importRevision: Effect.fn("LibraryManagement.importRevision")(function* (input) {
      const result = yield* library.importPortable(input).pipe(Effect.mapError(wireError));
      const revision = yield* readRevision(result.revision);
      return { ...revision, repairedFileCount: result.repairedPaths.length };
    }),
    list: Effect.fn("LibraryManagement.list")(() =>
      library.listPackages().pipe(Effect.mapError(wireError)),
    ),
    listSkillSummaries: library.listSkillSummaries,
    releaseSkillSummaryIndexes: library.releaseSkillSummaryIndexes,
    readRevision,
    inspect: Effect.fn("LibraryManagement.inspect")((input) =>
      library.inspectDirectory(input).pipe(Effect.map(inspectionView), Effect.mapError(wireError)),
    ),
    import: Effect.fn("LibraryManagement.import")(function* (input) {
      const result = yield* library.importDirectory(input).pipe(Effect.mapError(wireError));
      const revision = yield* readRevision(result.revision);
      return { ...revision, repairedFileCount: result.repairedPaths.length };
    }),
    getSelection: Effect.fn("LibraryManagement.getSelection")(function* (input) {
      yield* requireProject(input.projectId);
      return yield* library.getProjectSelection(input).pipe(Effect.mapError(wireError));
    }),
    previewSelection: Effect.fn("LibraryManagement.previewSelection")(function* (input) {
      yield* requireProject(input.projectId);
      return yield* library.previewProjectSelection(input).pipe(Effect.mapError(wireError));
    }),
    commitSelection: Effect.fn("LibraryManagement.commitSelection")(function* (input) {
      yield* requireProject(input.projectId);
      return yield* library.applyProjectSelection(input).pipe(Effect.mapError(wireError));
    }),
    ...(threadCheckout === undefined ? {} : { supportsThreadCheckout: true as const }),
    inspectCheckout: Effect.fn("LibraryManagement.inspectCheckout")(function* ({
      projectId,
      threadId,
    }) {
      if (threadId === undefined) {
        const { workspaceRoot } = yield* requireProject(projectId);
        return yield* checkouts
          .inspectCheckout({ projectId, cwd: workspaceRoot })
          .pipe(Effect.mapError(wireError));
      }
      if (threadCheckout === undefined) return yield* checkoutUnavailable();
      const thread = yield* threadCheckout.projections
        .findThread(threadId)
        .pipe(Effect.mapError(checkoutUnavailable));
      if (
        thread === null ||
        thread.id !== threadId ||
        thread.deletedAt !== null ||
        thread.projectId !== projectId
      ) {
        return yield* checkoutUnavailable();
      }
      const { workspaceRoot, deletedAt } = yield* requireProject(projectId).pipe(
        Effect.mapError(checkoutUnavailable),
      );
      if (deletedAt !== null || threadCheckout.isScratchRoot(workspaceRoot))
        return yield* checkoutUnavailable();
      const checkout = yield* threadCheckout
        .resolve({ projectId, workspaceRoot, worktreePath: thread.worktreePath })
        .pipe(Effect.mapError(checkoutUnavailable));
      if (checkout.kind === "worktree-missing") {
        const saved = yield* library
          .getProjectSelection({ projectId })
          .pipe(Effect.mapError(wireError));
        return {
          applies: "none",
          status: "unavailable",
          selection: [],
          selectionDigest: null,
          lockGeneration: null,
          lockDigest: null,
          locked: [],
          environmentGeneration: saved.generation,
          checkoutState: "worktree-missing",
        } as const;
      }
      const pin = yield* checkouts
        .inspectCheckout({ projectId, cwd: checkout.cwd })
        .pipe(Effect.mapError(wireError));
      return { ...pin, checkoutState: "ready" } as const;
    }),
    writeCheckoutLock: Effect.fn("LibraryManagement.writeCheckoutLock")(function* (input) {
      const { workspaceRoot } = yield* requireProject(input.projectId);
      const target = { projectId: input.projectId, cwd: workspaceRoot };
      yield* checkouts
        .writeRepositoryLock({
          ...target,
          expectedGeneration: input.expectedGeneration,
          expectedSelectionDigest: input.expectedSelectionDigest,
        })
        .pipe(Effect.mapError(wireError));
      return yield* checkouts.inspectCheckout(target).pipe(Effect.mapError(wireError));
    }),
    authorMcpPackage: Effect.fn("LibraryManagement.authorMcpPackage")(function* (rawInput) {
      const validated = decodeAuthorMcpPackageInput(rawInput);
      if (Option.isNone(validated)) {
        return yield* new LibraryRpc.LibraryOperationError({ reason: "source-invalid" });
      }
      const authored = buildAuthoredMcpPackageFiles(validated.value);
      if (!authored.ok) {
        return yield* new LibraryRpc.LibraryOperationError({ reason: "source-invalid" });
      }
      const files: ReadonlyArray<PackageLibrary.LibrarySourceFile> = authored.files.map((entry) => {
        const bytes = utf8Encoder.encode(entry.contents);
        return {
          file: {
            path: entry.path,
            size: bytes.byteLength,
            executable: false,
            sha256: sha256Digest(bytes),
          },
          bytes,
        };
      });
      const mapAuthorError = (error: Parameters<typeof wireError>[0]) =>
        error._tag === "LibraryPortableInvalidError" || error._tag === "LibraryManifestInvalidError"
          ? new LibraryRpc.LibraryOperationError({ reason: "source-invalid" })
          : wireError(error);
      const inspected = yield* library
        .inspectFiles({ files })
        .pipe(Effect.mapError(mapAuthorError));
      const result = yield* library
        .importFiles({
          files,
          expectedRevisionId: inspected.revision.revisionId,
          source: { kind: "portable" },
        })
        .pipe(Effect.mapError(mapAuthorError));
      const revision = yield* readRevision(result.revision);
      return { ...revision, repairedFileCount: result.repairedPaths.length };
    }),
  });
});

export const layer = Layer.effect(LibraryManagement, make());

export const layerWithThreadCheckout = (resolve: ResolveSkillCheckout | undefined) =>
  Layer.effect(
    LibraryManagement,
    Effect.gen(function* () {
      if (resolve === undefined) return yield* make();
      const projections = yield* ProjectionStoreV2;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      return yield* make({
        resolve,
        projections,
        isScratchRoot: (workspaceRoot) =>
          isScratchFolderRoot(workspaceRoot, baseDir, path, platform),
      });
    }),
  );
