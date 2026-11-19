// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
  type LibraryLockedComponent,
  type LibraryPackageRevision,
} from "@t3tools/contracts/library";
import type { SecretReference } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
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
import {
  UnsafeStagingEntry,
  makeStagingTree,
  type ExpectedFile,
  type HeldDirectory,
  type StagingTree,
} from "./libraryProjectionStaging.ts";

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
      /** Paths that are not unique, portable package paths, or more files than a scan admits. */
      "file-table-invalid",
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
     * Materializes the plan under `<stagingRoot>/<harness>/<projection id>` in a caller-owned,
     * absolute, link-free `stagingRoot`; Linux and Darwin only. On success `directory` was, when
     * last checked, reached without links and held exactly the plan. Its namespace stays
     * writable by this user, so nothing is promised about the path once it is handed on.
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

const isUnsafeStagingEntry = Schema.is(UnsafeStagingEntry);
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

// The same bounds the source scan enforces on import.
const MAX_REVISION_FILES = 10_000;
const MAX_REVISION_BYTES = 256 * 1024 * 1024;
const decodeFileTable = Schema.decodeUnknownOption(
  Schema.Array(LibraryRevisionFile).check(Schema.isMaxLength(MAX_REVISION_FILES)),
);

/**
 * A reader's file table is untrusted until it is a bounded set of portable paths that no
 * case-insensitive volume would merge and where no file also names another file's directory.
 */
function isValidFileTable(files: unknown): files is ReadonlyArray<LibraryRevisionFile> {
  const decoded = decodeFileTable(files);
  if (decoded._tag === "None") return false;
  const folded = new Set<string>();
  let totalBytes = 0;
  for (const file of decoded.value) {
    const key = file.path.toLowerCase();
    if (folded.has(key)) return false;
    folded.add(key);
    totalBytes += file.size;
  }
  if (totalBytes > MAX_REVISION_BYTES) return false;
  for (const key of folded) {
    for (let slash = key.indexOf("/"); slash !== -1; slash = key.indexOf("/", slash + 1)) {
      if (folded.has(key.slice(0, slash))) return false;
    }
  }
  return true;
}

const make = Effect.gen(function* () {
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
    if (!isValidFileTable(record.files)) {
      return yield* new LibraryProjectionContentError({
        ...ref,
        path: null,
        reason: "file-table-invalid",
      });
    }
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
    new Map<string, ExpectedFile>(
      projection.roots.flatMap((root) =>
        root.files.map((file) => [
          `${root.pluginName}/${file.path}`,
          file.source.kind === "package"
            ? {
                size: file.source.file.size,
                sha256: file.source.file.sha256,
                executable: file.source.file.executable,
              }
            : {
                size: textEncoder.encode(file.source.contents).byteLength,
                sha256: sha256Digest(file.source.contents),
                executable: false,
              },
        ]),
      ),
    );

  const writePlan = Effect.fnUntraced(function* (
    tree: StagingTree,
    staging: HeldDirectory,
    projection: LibraryProjectionPlan,
  ) {
    const fail = (cause: unknown) =>
      new LibraryProjectionStagingError({ operation: "write", path: staging.path, cause });
    const directories = new Map<string, HeldDirectory>([["", staging]]);
    const directoryFor = Effect.fnUntraced(function* (segments: ReadonlyArray<string>) {
      let current = staging;
      for (let index = 0; index < segments.length; index += 1) {
        const key = segments.slice(0, index + 1).join("/");
        const known = directories.get(key);
        if (known !== undefined) {
          current = known;
          continue;
        }
        const parent = current;
        current = yield* Effect.tryPromise({
          try: () => tree.makeDirectory(parent, segments[index]!, "new"),
          catch: fail,
        });
        directories.set(key, current);
      }
      return current;
    });
    for (const root of projection.roots) {
      for (const file of root.files) {
        const bytes =
          file.source.kind === "generated"
            ? textEncoder.encode(file.source.contents)
            : yield* readVerified(root, file.source.file);
        const segments = [root.pluginName, ...file.path.split("/")];
        const parent = yield* directoryFor(segments.slice(0, -1));
        const executable = file.source.kind === "package" && file.source.file.executable;
        // Read-only copies keep the projected package immutable for the harness that loads it.
        yield* Effect.tryPromise({
          try: () => tree.writeFile(parent, segments.at(-1)!, bytes, executable ? 0o555 : 0o444),
          catch: fail,
        });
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
      const tree = makeStagingTree(yield* HostProcess.Platform, {
        executable: yield* HostProcess.ExecutablePath,
        isExecutable: yield* HostProcess.IsExecutable,
        environment: yield* HostProcess.Environment,
      });
      if (!path.isAbsolute(input.stagingRoot) || tree === null) {
        return yield* new LibraryProjectionStagingError({
          operation: "validate-root",
          path: input.stagingRoot,
        });
      }
      const stagingRoot = path.resolve(input.stagingRoot);
      const projection = yield* plan(input);
      const expected = expectedFiles(projection);
      const harnessPath = path.join(stagingRoot, projection.harness);
      const directoryName = projection.projectionId.slice("sha256:".length, "sha256:".length + 32);
      const directory = path.join(harnessPath, directoryName);
      const finish = (reused: boolean): LibraryPreparedProjection => ({
        plan: projection,
        directory,
        reused,
        activation: activationFor(projection, directory),
      });
      const step = <A>(
        operation: LibraryProjectionStagingError["operation"],
        at: string,
        run: () => Promise<A>,
      ) =>
        Effect.tryPromise({
          try: run,
          catch: (cause) => new LibraryProjectionStagingError({ operation, path: at, cause }),
        });
      const conflict = new LibraryProjectionStagingConflictError({ directory });

      // An existing projection is reused only if its own directory, reached without links, holds
      // exactly the plan; otherwise it is reported and left alone for any session using it.
      const reuseExisting = Effect.fnUntraced(function* (harness: HeldDirectory) {
        const existing = yield* Effect.tryPromise({
          try: async () => {
            const found = await tree.openExisting(harness, directoryName);
            if (found === null) return null;
            if (!(await tree.matches(found, expected))) {
              throw new UnsafeStagingEntry({ reason: "projection content differs from its plan" });
            }
            await tree.confirmPath(directory, found);
            return found;
          },
          catch: (cause) =>
            isUnsafeStagingEntry(cause)
              ? conflict
              : new LibraryProjectionStagingError({
                  operation: "verify-existing",
                  path: directory,
                  cause,
                }),
        });
        return existing !== null;
      });

      const build = Effect.fnUntraced(function* () {
        const root = yield* step("validate-root", stagingRoot, () => tree.openRoot(stagingRoot));
        const harness = yield* step("write", harnessPath, () =>
          tree.makeDirectory(root, projection.harness, "if-missing"),
        );
        if (yield* reuseExisting(harness)) return finish(true);

        const stagingName = `.staging-${NodeCrypto.randomBytes(8).toString("hex")}`;
        const staging = yield* step("write", harnessPath, () =>
          tree.makeDirectory(harness, stagingName, "new", 0o700),
        );
        yield* writePlan(tree, staging, projection);
        if (
          !(yield* step("finalize", directory, () =>
            tree.publish(harness, stagingName, directoryName),
          ))
        ) {
          // A concurrent prepare finished the same projection first; keep its directory.
          yield* step("finalize", directory, () => tree.discard());
          if (yield* reuseExisting(harness)) return finish(true);
          return yield* new LibraryProjectionStagingError({
            operation: "finalize",
            path: directory,
          });
        }
        // Success means the final path, walked without links, is the staging directory and holds
        // exactly the plan in entries this prepare created. A mismatch is reported and kept.
        yield* step("finalize", directory, async () => {
          await tree.confirmPath(directory, staging);
          const published = { ...staging, path: directory };
          if (!(await tree.matches(published, expected, { createdHere: true }))) {
            throw new UnsafeStagingEntry({ reason: "published projection differs from its plan" });
          }
        });
        return finish(false);
      });

      // Closing waits for any filesystem call an interruption abandoned, then removes what this
      // prepare created and did not publish.
      return yield* build().pipe(Effect.ensuring(Effect.promise(() => tree.close())));
    },
  );

  return LibraryProjection.of({ plan, prepare });
});

export const layer = Layer.effect(LibraryProjection, make);
