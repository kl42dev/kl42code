import {
  LibraryComponentId,
  LibraryPackageId,
  type LibraryBlockedMcpReason,
  type LibraryRevisionId,
} from "@t3tools/contracts/library";
import { ProjectId, type ProviderDriverKind } from "@t3tools/contracts";
import type {
  ProviderLibraryMcpServer,
  ProviderLibraryRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as LibraryCheckoutSelection from "./LibraryCheckoutSelection.ts";
import { LibrarySelectionConflictError } from "./libraryErrors.ts";
import { collectBlockedMcpComponents } from "./libraryMcpAdmission.ts";
import * as LibraryProjection from "./LibraryProjection.ts";
import * as PackageLibrary from "./PackageLibrary.ts";
import type { LibraryProjectionHarness } from "./libraryProjectionPlan.ts";

const isLibrarySelectionConflictError = Schema.is(LibrarySelectionConflictError);
const MAX_BLOCKED_MCP_COMPONENTS_IN_MESSAGE = 3;

function blockedMcpReasonText(reason: LibraryBlockedMcpReason | undefined): string {
  switch (reason) {
    case "broker-required":
      return "requires MCP broker (off in this release)";
    case "definition-missing":
      return "MCP definition file missing";
    case "definition-too-large":
      return "MCP definition exceeds 64 KiB";
    case "definition-invalid":
      return "MCP definition invalid";
    default:
      return "MCP component blocked";
  }
}

function formatBlockedMcpLaunchMessage(
  harness: string,
  conflict: LibrarySelectionConflictError,
): string | null {
  const blocked = conflict.blockedMcp;
  if (blocked === undefined || blocked.length === 0) return null;
  const shown = blocked
    .slice(0, MAX_BLOCKED_MCP_COMPONENTS_IN_MESSAGE)
    .map((item) => `${item.packageId}/${item.componentId}`);
  const remaining = blocked.length - shown.length;
  const listed = remaining > 0 ? `${shown.join(", ")} and ${remaining} more` : shown.join(", ");
  const reasons = [...new Set(blocked.map((item) => blockedMcpReasonText(item.reason)))].join("; ");
  const repair =
    conflict.selectionSource === "repository"
      ? "Edit library.selection in t3.json and regenerate t3.library.lock.json."
      : conflict.selectionSource === "environment"
        ? "Remove the blocked component under Settings -> Projects -> Agent capabilities -> Local Library."
        : "Edit library.selection in t3.json and regenerate t3.library.lock.json, or remove the blocked component in Local Library.";
  return `Cannot start ${harness} session: Library MCP component(s) ${listed} are blocked (${reasons}). ${repair}`;
}

export class LibrarySessionPreparationError extends Schema.TaggedError<LibrarySessionPreparationError>()(
  "LibrarySessionPreparationError",
  {
    projectId: ProjectId,
    harness: Schema.String,
    stage: Schema.Literals(["selection", "revision", "projection"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (this.stage === "selection" && isLibrarySelectionConflictError(this.cause)) {
      const formatted = formatBlockedMcpLaunchMessage(this.harness, this.cause);
      if (formatted !== null) return formatted;
    }
    return `The project's Library selection could not be prepared for ${this.harness} (${this.stage}).`;
  }
}

/** A selected component has no safe route into this harness; nothing is loaded in its place. */
export class LibrarySessionComponentUnsupportedError extends Schema.TaggedError<LibrarySessionComponentUnsupportedError>()(
  "LibrarySessionComponentUnsupportedError",
  {
    projectId: ProjectId,
    harness: Schema.String,
    packageId: LibraryPackageId,
    componentId: LibraryComponentId,
    problem: Schema.String,
  },
) {
  override get message(): string {
    return `Library component ${this.packageId}/${this.componentId} cannot be loaded in ${this.harness}: ${this.problem}.`;
  }
}

export type LibrarySessionPreparationFailure =
  | LibrarySessionPreparationError
  | LibrarySessionComponentUnsupportedError;

/**
 * Turns the Library selection a session starts with into one harness's session input. Each call
 * re-resolves the selection, so callers pin the result for the life of what they launch.
 */
export class LibrarySessionPreparation extends Context.Service<
  LibrarySessionPreparation,
  {
    /** `undefined` means no Library delivery: no selection, or a provider without a Library route. */
    readonly prepare: (input: {
      readonly projectId: ProjectId;
      /** The checkout the session works in: its worktree, else the project root. */
      readonly cwd: string | null;
      readonly driver: ProviderDriverKind;
      /** The provider's launch environment; bare MCP commands resolve on its PATH. */
      readonly environment?: NodeJS.ProcessEnv;
    }) => Effect.Effect<ProviderLibraryRuntime | undefined, LibrarySessionPreparationFailure>;
  }
>()("t3/library/LibrarySessionPreparation") {}

const HARNESS_BY_DRIVER: Readonly<Record<string, LibraryProjectionHarness>> = {
  codex: "codex",
  claudeAgent: "claudeAgent",
  // oMLX sessions run Claude Code, so they load the Claude projection.
  omlx: "claudeAgent",
  omp: "omp",
};

const revisionKey = (ref: { readonly packageId: string; readonly revisionId: string }) =>
  `${ref.packageId}\u0000${ref.revisionId}`;

const make = Effect.gen(function* () {
  const library = yield* PackageLibrary.PackageLibrary;
  const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  // Content-addressed and never pruned here, so a live session's directory outlives selection changes.
  const stagingRoot = path.join(config.stateDir, "library", "projections");

  const prepare: LibrarySessionPreparation["Service"]["prepare"] = Effect.fn(
    "LibrarySessionPreparation.prepare",
  )(function* ({ projectId, cwd, driver, environment }) {
    const harness = HARNESS_BY_DRIVER[driver];
    if (harness === undefined) return undefined;
    const fail = (stage: LibrarySessionPreparationError["stage"]) => (cause: unknown) =>
      new LibrarySessionPreparationError({ projectId, harness, stage, cause });

    // A damaged or stale checkout lock fails here; it never falls back to another selection.
    const resolvedSelection =
      cwd === null
        ? {
            source: "environment" as const,
            locked: (yield* library
              .resolveProjectSelection({ projectId })
              .pipe(Effect.mapError(fail("selection")))).locked,
          }
        : yield* checkouts.resolveForSession({ projectId, cwd }).pipe(
            Effect.map((selection) =>
              selection.source === "none"
                ? { source: "none" as const, locked: [] as const }
                : { source: selection.source, locked: selection.locked },
            ),
            Effect.mapError(fail("selection")),
          );
    // Standing instructions are delivered by ActivePrompts, never staged as plugins.
    const locked = resolvedSelection.locked.filter((entry) => entry.kind !== "instructions");
    if (locked.length === 0) return undefined;
    const selectionSource =
      resolvedSelection.source === "repository"
        ? ("repository" as const)
        : ("environment" as const);

    // One verified handle per revision, held only for this call.
    const opened = new Map<string, PackageLibrary.LibraryOpenedRevision>();
    for (const entry of locked) {
      const key = revisionKey(entry);
      if (opened.has(key)) continue;
      opened.set(
        key,
        yield* library
          .openRevision({ packageId: entry.packageId, revisionId: entry.revisionId })
          .pipe(Effect.mapError(fail("revision"))),
      );
    }
    // Re-verify MCP admission on the exact already-opened handles before any staging or projection.
    const blockedMcp = yield* collectBlockedMcpComponents({
      candidates: locked.filter((entry) => entry.kind === "mcp-server"),
      resolveRevision: (ref) => opened.get(revisionKey(ref))!.revision,
      readDefinitionBytes: (ref, file) =>
        opened
          .get(revisionKey(ref))!
          .readFile(file.path)
          .pipe(Effect.mapError(fail("revision"))),
    });
    if (blockedMcp.length > 0) {
      return yield* fail("selection")(
        new LibrarySelectionConflictError({
          projectId,
          conflicts: [],
          blockedMcp,
          selectionSource,
        }),
      );
    }
    const handleFor = (ref: {
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
    }): Effect.Effect<
      PackageLibrary.LibraryOpenedRevision,
      LibraryProjection.LibraryProjectionSourceError
    > => {
      const handle = opened.get(revisionKey(ref));
      return handle === undefined
        ? Effect.fail(
            new LibraryProjection.LibraryProjectionSourceError({
              ...ref,
              path: null,
              cause: "The revision is not part of the resolved selection.",
            }),
          )
        : Effect.succeed(handle);
    };
    // Per-file reads share the prepare span; tracing each would only add noise.
    const reader = LibraryProjection.LibraryRevisionReader.of({
      getRevision: Effect.fnUntraced(function* (ref) {
        return (yield* handleFor(ref)).revision;
      }),
      readFile: Effect.fnUntraced(function* ({ path: filePath, ...ref }) {
        const handle = yield* handleFor(ref);
        return yield* handle.readFile(filePath).pipe(
          Effect.mapError(
            (cause) =>
              new LibraryProjection.LibraryProjectionSourceError({
                ...ref,
                path: filePath,
                cause,
              }),
          ),
        );
      }),
    });

    yield* fileSystem
      .makeDirectory(stagingRoot, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(fail("projection")));
    const prepared = yield* Effect.gen(function* () {
      const projection = yield* LibraryProjection.LibraryProjection;
      return yield* projection.prepare({ harness, locked, stagingRoot });
    }).pipe(
      Effect.provide(
        LibraryProjection.layer.pipe(
          Layer.provide(Layer.succeed(LibraryProjection.LibraryRevisionReader, reader)),
          Layer.provide(Layer.succeed(Path.Path, path)),
        ),
      ),
      Effect.mapError(fail("projection")),
    );

    for (const component of prepared.plan.components) {
      if (component.status !== "unsupported") continue;
      return yield* new LibrarySessionComponentUnsupportedError({
        projectId,
        harness,
        packageId: component.packageId,
        componentId: component.componentId,
        problem: component.problem ?? "unsupported",
      });
    }

    const activation = prepared.activation;
    // Claude takes only absolute commands; Codex resolves bare names on its own PATH.
    const resolveBareCommand =
      activation.harness === "claudeAgent"
        ? yield* Effect.gen(function* () {
            const resolveExecutable = yield* SpawnExecutableResolution;
            const platform = yield* HostProcess.Platform;
            const launchEnvironment = environment ?? (yield* HostProcess.Environment);
            return (command: string) => {
              const resolved = resolveExecutable(command, platform, launchEnvironment);
              return resolved !== undefined && path.isAbsolute(resolved) ? resolved : undefined;
            };
          })
        : undefined;
    const mcpServers: Array<ProviderLibraryMcpServer> = [];
    const definitions =
      activation.harness === "codex"
        ? activation.threadMcpServers
        : activation.harness === "claudeAgent"
          ? activation.mcpServers
          : [];
    for (const server of definitions) {
      const env: Record<string, string> = {};
      for (const entry of server.env) {
        // No implicit credential reads: a secret-bound value is refused, never resolved here.
        if (!("value" in entry)) {
          return yield* new LibrarySessionComponentUnsupportedError({
            projectId,
            harness,
            packageId: server.packageId,
            componentId: server.componentId,
            problem: "mcp-secret-unbound",
          });
        }
        env[entry.name] = entry.value;
      }
      // Package commands are already absolute paths inside the verified projection.
      const command =
        resolveBareCommand === undefined || path.isAbsolute(server.command)
          ? server.command
          : resolveBareCommand(server.command);
      if (command === undefined) {
        return yield* new LibrarySessionComponentUnsupportedError({
          projectId,
          harness,
          packageId: server.packageId,
          componentId: server.componentId,
          problem: "mcp-command-unresolved",
        });
      }
      mcpServers.push({
        name: server.name,
        command,
        args: [...server.args],
        cwd: server.cwd,
        env,
      });
    }

    switch (activation.harness) {
      case "codex":
        return activation.skillRoots.length === 0 && mcpServers.length === 0
          ? undefined
          : {
              harness: "codex",
              processKey: activation.processKey,
              skillRoots: [...activation.skillRoots],
              threadMcpServers: mcpServers,
            };
      case "claudeAgent":
        return activation.plugins.length === 0 && mcpServers.length === 0
          ? undefined
          : {
              harness: "claudeAgent",
              plugins: activation.plugins.map((plugin) => ({ ...plugin })),
              mcpServers,
            };
      case "omp":
        return activation.pluginDirs.length === 0
          ? undefined
          : { harness: "omp", pluginDirs: [...activation.pluginDirs] };
    }
  });

  return LibrarySessionPreparation.of({ prepare });
});

export const layer = Layer.effect(LibrarySessionPreparation, make);
