import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
  type LibraryLockedComponent,
  type LibraryPackageRevision,
  type LibraryRevisionFile,
} from "@t3tools/contracts/library";
import type { SecretReference } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { buildRevision, computeRevisionId, sha256Digest } from "./libraryRevision.ts";
import {
  PACKAGE_ROOT_PLACEHOLDER,
  inspectedFilePaths,
  planLibraryProjection,
  type LibraryMcpEnvEntry,
  type LibraryProjectionHarness,
  type LibraryProjectionPlan,
} from "./libraryProjectionPlan.ts";

export class LibraryProjectionSourceError extends Schema.TaggedError<LibraryProjectionSourceError>()(
  "LibraryProjectionSourceError",
  {
    packageId: LibraryPackageId,
    revisionId: LibraryRevisionId,
    path: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Library revision ${this.packageId}@${this.revisionId} could not be read for projection.`;
  }
}

export class LibraryProjectionContentError extends Schema.TaggedError<LibraryProjectionContentError>()(
  "LibraryProjectionContentError",
  {
    packageId: LibraryPackageId,
    revisionId: LibraryRevisionId,
    path: Schema.NullOr(Schema.String),
    reason: Schema.Literals([
      "record-mismatch",
      "manifest-missing",
      "manifest-invalid",
      "file-digest-mismatch",
    ]),
  },
) {
  override get message(): string {
    return `Library revision ${this.packageId}@${this.revisionId} failed verification: ${this.reason}.`;
  }
}

export class LibraryProjectionLockError extends Schema.TaggedError<LibraryProjectionLockError>()(
  "LibraryProjectionLockError",
  {
    packageId: LibraryPackageId,
    componentId: LibraryComponentId,
    reason: Schema.Literals([
      "duplicate-entry",
      "component-missing",
      "digest-mismatch",
      "metadata-mismatch",
      "closure-incomplete",
    ]),
  },
) {
  override get message(): string {
    return `Library lock entry ${this.packageId}/${this.componentId} is not exact: ${this.reason}.`;
  }
}

export class LibraryProjectionCollisionError extends Schema.TaggedError<LibraryProjectionCollisionError>()(
  "LibraryProjectionCollisionError",
  {
    harness: Schema.String,
    kind: Schema.String,
    nativeName: Schema.String,
  },
) {
  override get message(): string {
    return `Two selected ${this.kind} components would load as '${this.nativeName}' in ${this.harness}.`;
  }
}

export class LibraryProjectionStagingError extends Schema.TaggedError<LibraryProjectionStagingError>()(
  "LibraryProjectionStagingError",
  {
    operation: Schema.Literals(["validate-root", "write", "finalize", "verify-existing"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Library projection staging failed during ${this.operation}.`;
  }
}

/** A finished projection directory already exists with different content; it is left untouched. */
export class LibraryProjectionStagingConflictError extends Schema.TaggedError<LibraryProjectionStagingConflictError>()(
  "LibraryProjectionStagingConflictError",
  { directory: Schema.String },
) {
  override get message(): string {
    return "An existing library projection directory does not match its plan.";
  }
}

/**
 * Narrow read access to stored revisions. The projection re-verifies everything it receives, so
 * the provider-start integration can back this with the package library's blob store.
 */
export class LibraryRevisionReader extends Context.Service<
  LibraryRevisionReader,
  {
    readonly getRevision: (input: {
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
    }) => Effect.Effect<LibraryPackageRevision, LibraryProjectionSourceError>;
    readonly readFile: (input: {
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
      readonly path: string;
    }) => Effect.Effect<Uint8Array, LibraryProjectionSourceError>;
  }
>()("t3/library/LibraryProjection/LibraryRevisionReader") {}

/** A harness-neutral stdio MCP server with absolute paths; secrets stay references. */
export interface LibraryMcpServerDefinition {
  readonly name: string;
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Codex accepts it; Claude's stdio config has no cwd, so its paths are absolute anyway. */
  readonly cwd: string;
  readonly env: ReadonlyArray<LibraryMcpEnvEntry>;
}

/**
 * What the per-provider wiring applies. Each scope is the narrowest the runtime proof showed
 * isolates revisions; none of them edits native configuration or credentials.
 */
export type LibraryProjectionActivation =
  | {
      readonly harness: "codex";
      /** `skills/extraRoots/set` is app-server wide: run a dedicated app-server per processKey. */
      readonly scope: "dedicated-app-server";
      readonly processKey: string;
      readonly skillRoots: ReadonlyArray<string>;
      /** Merged into `thread/start`/`thread/resume` config as `mcp_servers.<name>`. */
      readonly threadMcpServers: ReadonlyArray<LibraryMcpServerDefinition>;
    }
  | {
      readonly harness: "claudeAgent";
      readonly scope: "query";
      /** SDK `plugins`; MCP discovery is skipped because T3 passes `mcpServers` itself. */
      readonly plugins: ReadonlyArray<{
        readonly type: "local";
        readonly path: string;
        readonly skipMcpDiscovery: true;
      }>;
      readonly mcpServers: ReadonlyArray<LibraryMcpServerDefinition>;
    }
  | {
      readonly harness: "omp";
      /** `--plugin-dir` is process-owned; a different selection needs a new OMP process. */
      readonly scope: "process";
      readonly pluginDirs: ReadonlyArray<string>;
    };

export interface LibraryPreparedProjection {
  readonly plan: LibraryProjectionPlan;
  readonly directory: string;
  /** True when an identical, verified projection directory already existed. */
  readonly reused: boolean;
  readonly activation: LibraryProjectionActivation;
}

type PlanError =
  | LibraryProjectionSourceError
  | LibraryProjectionContentError
  | LibraryProjectionLockError
  | LibraryProjectionCollisionError;

/**
 * Turns an exact library lock into one harness's scoped inputs. Nothing here starts a provider,
 * a connector or any package content, and nothing writes outside the given staging root.
 */
export class LibraryProjection extends Context.Service<
  LibraryProjection,
  {
    /** Verifies the lock and decides per component; reads only, writes nothing. */
    readonly plan: (input: {
      readonly harness: LibraryProjectionHarness;
      readonly locked: ReadonlyArray<LibraryLockedComponent>;
      readonly secretBindings?: Readonly<Record<string, SecretReference>>;
    }) => Effect.Effect<LibraryProjectionPlan, PlanError>;
    /**
     * Materializes the plan under `<stagingRoot>/<harness>/<projection id>`, which the caller owns
     * (environment- or session-scoped). Identical plans share one immutable directory.
     */
    readonly prepare: (input: {
      readonly harness: LibraryProjectionHarness;
      readonly locked: ReadonlyArray<LibraryLockedComponent>;
      readonly stagingRoot: string;
      readonly secretBindings?: Readonly<Record<string, SecretReference>>;
    }) => Effect.Effect<
      LibraryPreparedProjection,
      PlanError | LibraryProjectionStagingError | LibraryProjectionStagingConflictError
    >;
  }
>()("t3/library/LibraryProjection") {}

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const reader = yield* LibraryRevisionReader;

  // Per-file helpers share the plan/prepare span; tracing each file would only add noise.
  const readVerified = Effect.fnUntraced(function* (
    revision: { readonly packageId: LibraryPackageId; readonly revisionId: LibraryRevisionId },
    file: LibraryRevisionFile,
  ) {
    const bytes = yield* reader.readFile({ ...revision, path: file.path });
    if (bytes.byteLength !== file.size || sha256Digest(bytes) !== file.sha256) {
      return yield* new LibraryProjectionContentError({
        ...revision,
        path: file.path,
        reason: "file-digest-mismatch",
      });
    }
    return bytes;
  });

  // Rebuilds the record from its verified manifest bytes, so the components, closures and
  // exposed names used below never come from unauthenticated record metadata.
  const loadVerifiedRevision = Effect.fnUntraced(function* (ref: {
    readonly packageId: LibraryPackageId;
    readonly revisionId: LibraryRevisionId;
  }) {
    const record = yield* reader.getRevision(ref);
    if (
      record.packageId !== ref.packageId ||
      record.revisionId !== ref.revisionId ||
      computeRevisionId(record.files) !== ref.revisionId
    ) {
      return yield* new LibraryProjectionContentError({
        ...ref,
        path: null,
        reason: "record-mismatch",
      });
    }
    const manifestFile = record.files.find((file) => file.path === LIBRARY_PACKAGE_MANIFEST_FILE);
    if (manifestFile === undefined) {
      return yield* new LibraryProjectionContentError({
        ...ref,
        path: LIBRARY_PACKAGE_MANIFEST_FILE,
        reason: "manifest-missing",
      });
    }
    const manifestBytes = yield* readVerified(ref, manifestFile);
    const rebuilt = buildRevision({ files: record.files, manifestBytes });
    if (
      !rebuilt.ok ||
      rebuilt.revision.revisionId !== ref.revisionId ||
      rebuilt.revision.packageId !== ref.packageId
    ) {
      return yield* new LibraryProjectionContentError({
        ...ref,
        path: LIBRARY_PACKAGE_MANIFEST_FILE,
        reason: "manifest-invalid",
      });
    }
    return rebuilt.revision;
  });

  const plan: LibraryProjection["Service"]["plan"] = Effect.fn("LibraryProjection.plan")(
    function* ({ harness, locked, secretBindings }) {
      const byKey = new Map<string, LibraryLockedComponent>();
      for (const entry of locked) {
        const key = `${entry.packageId}\u0000${entry.componentId}`;
        if (byKey.has(key)) {
          return yield* new LibraryProjectionLockError({
            packageId: entry.packageId,
            componentId: entry.componentId,
            reason: "duplicate-entry",
          });
        }
        byKey.set(key, entry);
      }

      const revisions = new Map<LibraryRevisionId, LibraryPackageRevision>();
      for (const entry of locked) {
        if (revisions.has(entry.revisionId)) continue;
        revisions.set(entry.revisionId, yield* loadVerifiedRevision(entry));
      }

      const resolved: Array<{
        readonly entry: LibraryLockedComponent;
        readonly revision: LibraryPackageRevision;
      }> = [];
      for (const entry of locked) {
        const revision = revisions.get(entry.revisionId)!;
        const byId = new Map(revision.components.map((component) => [component.id, component]));
        const component = byId.get(entry.componentId);
        const lockError = (reason: LibraryProjectionLockError["reason"]) =>
          new LibraryProjectionLockError({
            packageId: entry.packageId,
            componentId: entry.componentId,
            reason,
          });
        if (component === undefined || revision.packageId !== entry.packageId) {
          return yield* lockError("component-missing");
        }
        if (component.digest !== entry.digest) return yield* lockError("digest-mismatch");
        if (component.kind !== entry.kind || component.exposedName !== entry.exposedName) {
          return yield* lockError("metadata-mismatch");
        }
        for (const memberId of component.closure) {
          const member = byKey.get(`${entry.packageId}\u0000${memberId}`);
          if (member === undefined || member.digest !== byId.get(memberId)!.digest) {
            return yield* lockError("closure-incomplete");
          }
        }
        resolved.push({ entry, revision });
      }

      const texts = new Map<string, string>();
      for (const { entry, revision } of resolved) {
        const component = revision.components.find((item) => item.id === entry.componentId)!;
        for (const filePath of inspectedFilePaths(revision, component)) {
          const key = `${revision.revisionId}\u0000${filePath}`;
          if (texts.has(key)) continue;
          const file = revision.files.find((item) => item.path === filePath)!;
          texts.set(key, textDecoder.decode(yield* readVerified(revision, file)));
        }
      }

      const result = planLibraryProjection({
        harness,
        locked: resolved,
        secretBindings: secretBindings ?? {},
        readText: (revisionId, filePath) => texts.get(`${revisionId}\u0000${filePath}`) ?? "",
      });
      if (!result.ok) {
        return yield* new LibraryProjectionCollisionError({
          harness,
          kind: result.failure.kind,
          nativeName: result.failure.nativeName,
        });
      }
      return result.plan;
    },
  );

  const expectedFiles = (projection: LibraryProjectionPlan) =>
    new Map(
      projection.roots.flatMap((root) =>
        root.files.map((file) => [
          `${root.pluginName}/${file.path}`,
          file.source.kind === "package"
            ? { sha256: file.source.file.sha256, executable: file.source.file.executable }
            : { sha256: sha256Digest(file.source.contents), executable: false },
        ]),
      ),
    );

  const verifyExisting = Effect.fnUntraced(function* (
    directory: string,
    projection: LibraryProjectionPlan,
  ) {
    const fail = (cause: unknown) =>
      new LibraryProjectionStagingError({ operation: "verify-existing", path: directory, cause });
    const expected = expectedFiles(projection);
    const entries = yield* fileSystem
      .readDirectory(directory, { recursive: true })
      .pipe(Effect.mapError(fail));
    let fileCount = 0;
    for (const relative of entries) {
      const portable = relative.split(path.sep).join("/");
      const absolute = path.join(directory, relative);
      const info = yield* fileSystem.lstat(absolute).pipe(Effect.mapError(fail));
      if (info.type === "Directory") continue;
      const want = expected.get(portable);
      if (info.type !== "File" || want === undefined) {
        return yield* new LibraryProjectionStagingConflictError({ directory });
      }
      const bytes = yield* fileSystem.readFile(absolute).pipe(Effect.mapError(fail));
      if (sha256Digest(bytes) !== want.sha256 || ((info.mode & 0o111) !== 0) !== want.executable) {
        return yield* new LibraryProjectionStagingConflictError({ directory });
      }
      fileCount += 1;
    }
    if (fileCount !== expected.size) {
      return yield* new LibraryProjectionStagingConflictError({ directory });
    }
  });

  const writePlan = Effect.fnUntraced(function* (
    directory: string,
    projection: LibraryProjectionPlan,
  ) {
    const fail = (cause: unknown) =>
      new LibraryProjectionStagingError({ operation: "write", path: directory, cause });
    for (const root of projection.roots) {
      for (const file of root.files) {
        const bytes =
          file.source.kind === "generated"
            ? textEncoder.encode(file.source.contents)
            : yield* readVerified(root, file.source.file);
        const target = path.join(directory, root.pluginName, ...file.path.split("/"));
        const executable = file.source.kind === "package" && file.source.file.executable;
        yield* fileSystem
          .makeDirectory(path.dirname(target), { recursive: true })
          .pipe(Effect.mapError(fail));
        yield* fileSystem.writeFile(target, bytes, { flag: "wx" }).pipe(Effect.mapError(fail));
        // Read-only copies keep the projected package immutable for the harness that loads it.
        yield* fileSystem.chmod(target, executable ? 0o555 : 0o444).pipe(Effect.mapError(fail));
      }
    }
  });

  const activationFor = (projection: LibraryProjectionPlan, directory: string) => {
    const rootDir = (pluginName: string) => path.join(directory, pluginName);
    const definitions = projection.mcpServers.map((server): LibraryMcpServerDefinition => {
      const root = rootDir(server.pluginName);
      return {
        name: server.name,
        packageId: server.packageId,
        revisionId: server.revisionId,
        componentId: server.componentId,
        command:
          server.command.kind === "bare"
            ? server.command.value
            : path.join(root, ...server.command.path.split("/")),
        args: server.args.map((arg) =>
          arg === PACKAGE_ROOT_PLACEHOLDER
            ? root
            : arg.startsWith(`${PACKAGE_ROOT_PLACEHOLDER}/`)
              ? path.join(root, ...arg.slice(PACKAGE_ROOT_PLACEHOLDER.length + 1).split("/"))
              : arg,
        ),
        cwd: root,
        env: server.env,
      };
    });
    switch (projection.harness) {
      case "codex":
        return {
          harness: "codex",
          scope: "dedicated-app-server",
          processKey: projection.projectionId,
          skillRoots: projection.roots
            .filter((root) => root.hasSkills)
            .map((root) => path.join(rootDir(root.pluginName), "skills")),
          threadMcpServers: definitions,
        } satisfies LibraryProjectionActivation;
      case "claudeAgent":
        return {
          harness: "claudeAgent",
          scope: "query",
          plugins: projection.roots
            .filter((root) => root.hasSkills)
            .map((root) => ({
              type: "local" as const,
              path: rootDir(root.pluginName),
              skipMcpDiscovery: true as const,
            })),
          mcpServers: definitions,
        } satisfies LibraryProjectionActivation;
      case "omp":
        return {
          harness: "omp",
          scope: "process",
          pluginDirs: projection.roots.map((root) => rootDir(root.pluginName)),
        } satisfies LibraryProjectionActivation;
    }
  };

  const prepare: LibraryProjection["Service"]["prepare"] = Effect.fn("LibraryProjection.prepare")(
    function* (input) {
      if (!path.isAbsolute(input.stagingRoot)) {
        return yield* new LibraryProjectionStagingError({
          operation: "validate-root",
          path: input.stagingRoot,
        });
      }
      const projection = yield* plan(input);
      const harnessDir = path.join(input.stagingRoot, projection.harness);
      const directory = path.join(
        harnessDir,
        projection.projectionId.slice("sha256:".length, "sha256:".length + 32),
      );
      const finish = (reused: boolean): LibraryPreparedProjection => ({
        plan: projection,
        directory,
        reused,
        activation: activationFor(projection, directory),
      });

      const exists = yield* fileSystem.exists(directory).pipe(
        Effect.mapError(
          (cause) =>
            new LibraryProjectionStagingError({
              operation: "verify-existing",
              path: directory,
              cause,
            }),
        ),
      );
      if (exists) {
        yield* verifyExisting(directory, projection);
        return finish(true);
      }

      const writeFailure = (cause: unknown) =>
        new LibraryProjectionStagingError({ operation: "write", path: harnessDir, cause });
      yield* fileSystem
        .makeDirectory(harnessDir, { recursive: true })
        .pipe(Effect.mapError(writeFailure));
      const staging = yield* fileSystem
        .makeTempDirectory({ directory: harnessDir, prefix: ".staging-" })
        .pipe(Effect.mapError(writeFailure));
      const discardStaging = fileSystem
        .remove(staging, { recursive: true, force: true })
        .pipe(Effect.ignore);

      const reused = yield* Effect.gen(function* () {
        yield* writePlan(staging, projection);
        const renamed = yield* fileSystem.rename(staging, directory).pipe(
          Effect.as(true),
          Effect.catch((cause) =>
            fileSystem.exists(directory).pipe(
              Effect.orElseSucceed(() => false),
              Effect.flatMap((raced) =>
                raced
                  ? Effect.succeed(false)
                  : Effect.fail(
                      new LibraryProjectionStagingError({
                        operation: "finalize",
                        path: directory,
                        cause,
                      }),
                    ),
              ),
            ),
          ),
        );
        if (renamed) return false;
        // A concurrent prepare finished the same projection first; keep its directory.
        yield* discardStaging;
        yield* verifyExisting(directory, projection);
        return true;
      }).pipe(Effect.onError(() => discardStaging));
      return finish(reused);
    },
  );

  return LibraryProjection.of({ plan, prepare });
});

export const layer = Layer.effect(LibraryProjection, make);
