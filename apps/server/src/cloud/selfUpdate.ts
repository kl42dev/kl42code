import { CLI_NAME, PRODUCT_NAME } from "@t3tools/shared/brand";
import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  ServerSelfUpdateError,
  type ServerSelfUpdateCapability,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
  type ServerUpdateCheckInput,
  type ServerUpdateCheckResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import {
  CLI_RELEASE_BASE_URL_ENV,
  cliReleaseChannelOf,
  crossesReleaseTrack,
} from "@t3tools/shared/cliRelease";

import packageJson from "../../package.json" with { type: "json" };
import { classifySecretStoreLayout } from "../auth/secretStoreLayout.ts";
import { hostShellWord } from "../cli/hostShellWord.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  ensurePinnedRuntimeInstalled,
  isUnpublishedRelease,
  pinnedRuntimePaths,
  prunePinnedRuntimes,
} from "./pinnedRuntime.ts";
import { bootServiceProgramOf, bootServiceUnitPath } from "./bootService.ts";
import { checkReleaseAvailability } from "./releaseAvailability.ts";
import * as RunningWork from "./runningWork.ts";
import { sealedServiceUpdateMessage } from "./serviceLayoutAdmission.ts";
import { runStagedServicePreflight } from "./servicePreflight.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { decodeServiceUnit, isExactServiceVersion } from "./serviceProtocol.ts";

export function resolveServerSelfUpdateCapability(input: {
  readonly desktopManaged: boolean;
  readonly launcherManaged: boolean;
}): ServerSelfUpdateCapability | null {
  if (input.desktopManaged) return "desktop-managed" as const;
  return input.launcherManaged ? ("boot-service" as const) : null;
}

export class ServerSelfUpdate extends Context.Service<
  ServerSelfUpdate,
  {
    /** Whether `update` could get `targetVersion`, from its release source and without installing. */
    readonly check: (input: ServerUpdateCheckInput) => Effect.Effect<ServerUpdateCheckResult>;
    /** Whether a restart now would interrupt something; also true when that cannot be read. */
    readonly hasRunningWork: Effect.Effect<boolean>;
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    readonly commitDesktopUpdate: (
      requestId: string,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("t3/cloud/selfUpdate/ServerSelfUpdate") {}

/**
 * A server starting from the runtime its launcher settled on means runtimes left by earlier
 * updates can go. The boot service says so through its IPC context. The SSH launcher and the
 * install script's `t3` start this home's pinned runtime directly, without one.
 */
export const pruneRuntimesOnStart = Effect.fn("cloud.server_self_update.prune_on_start")(
  function* (input: { readonly baseDir: string; readonly managed: boolean }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const executablePath = yield* HostProcess.ExecutablePath;
    const { entryPath } = pinnedRuntimePaths(path, input.baseDir, packageJson.version, platform);
    // The executable path is resolved, so it names the real path of a symlinked T3 home.
    const realEntryPath = yield* fs.realPath(entryPath).pipe(Effect.orElseSucceed(() => entryPath));
    if (!input.managed && executablePath !== entryPath && executablePath !== realEntryPath) {
      return [];
    }
    const unitPath = yield* bootServiceUnitPath(input.baseDir);
    // A stopped service's unit still names the launcher runtime it will start.
    const unit =
      unitPath === undefined
        ? Option.none<string>()
        : yield* fs.readFile(unitPath).pipe(Effect.map(decodeServiceUnit), Effect.option);
    const program = Option.flatMapNullishOr(unit, bootServiceProgramOf);
    // The unit may name it through another spelling of a symlinked T3 home.
    const references = Option.isNone(program)
      ? []
      : [
          program.value,
          yield* fs.realPath(program.value).pipe(Effect.orElseSucceed(() => program.value)),
        ];
    const removed = yield* prunePinnedRuntimes({
      baseDir: input.baseDir,
      keep: [packageJson.version],
      references,
    });
    if (removed.length > 0) {
      yield* Effect.logInfo("Removed unused t3 runtimes.", { versions: removed });
    }
    return removed;
  },
);

/** The client checks this when planning; the host checks again because its database may have
 * moved on since (another client updated it). Stable and Nightly each build their own commits,
 * so crossing tracks needs the target release to know every migration this database holds. */
export function trackSwitchBlockReason(input: {
  readonly serverVersion: string;
  readonly targetVersion: string;
  readonly targetDatabaseMigration: number | undefined;
  /** Read only for a crossing; undefined when the database cannot be read. */
  readonly databaseMigration: () => number | undefined;
}): string | null {
  if (!crossesReleaseTrack(input.serverVersion, input.targetVersion)) return null;
  const databaseMigration = input.databaseMigration();
  if (input.targetDatabaseMigration === undefined || databaseMigration === undefined) {
    return `Cannot confirm this database works with t3@${input.targetVersion}. Switch tracks from Settings → About → Update track, which checks it first.`;
  }
  return input.targetDatabaseMigration < databaseMigration
    ? `This database has changes t3@${input.targetVersion} does not support yet; it stays on this release.`
    : null;
}

export const make = Effect.fn("cloud.server_self_update.make")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const desktopAppUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const runner = yield* ProcessRunner.ProcessRunner;
  const runningWork = yield* RunningWork.RunningWork;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const hostEnvironment = yield* HostProcess.Environment;
  const httpClient = yield* HttpClient.HttpClient;
  const mirror = managedUpdateMirror(policy.document);
  const releaseBaseUrl =
    mirror?.feedUrl ??
    Option.getOrUndefined(yield* Config.String(CLI_RELEASE_BASE_URL_ENV).pipe(Config.option));
  const inFlight = yield* Ref.make<{
    readonly request: string;
    readonly done: Deferred.Deferred<ServerSelfUpdateResult, ServerSelfUpdateError>;
  } | null>(null);

  yield* pruneRuntimesOnStart({ baseDir: serverConfig.baseDir, managed: launcher.managed }).pipe(
    Effect.forkScoped,
  );

  const capability: ServerSelfUpdateCapability | null =
    serverConfig.mode === "desktop" ? "desktop-managed" : launcher.managed ? "boot-service" : null;
  const failWith = (reason: string, cause?: unknown) =>
    cause === undefined
      ? new ServerSelfUpdateError({ reason })
      : new ServerSelfUpdateError({ reason, cause });

  /** Why this host would refuse the update before preparing anything. */
  const installRefusal = (
    input: Pick<ServerSelfUpdateInput, "targetVersion" | "targetDatabaseMigration" | "channel">,
  ): string | null => {
    const targetVersion = input.targetVersion.trim();
    const crossing = () =>
      trackSwitchBlockReason({
        serverVersion: packageJson.version,
        targetVersion: input.targetVersion,
        targetDatabaseMigration: input.targetDatabaseMigration,
        databaseMigration: () => databaseMigrationHead(serverConfig.dbPath),
      });
    const policyRefusal = managedUpdateRefusal(
      policy.document,
      capability === "boot-service" ? cliReleaseChannelOf(targetVersion) : undefined,
    );
    if (policyRefusal !== undefined) return policyRefusal;
    if (capability === "desktop-managed") {
      return (
        (input.channel === undefined ? null : crossing()) ??
        (desktopAppUpdate.available
          ? null
          : "This server is managed by the T3 Code desktop app on its machine; update the desktop app to update it.")
      );
    }
    if (capability === null || launcher.protocol === undefined) {
      return `Remote updates require the ${PRODUCT_NAME} background service. Run \`${CLI_NAME} service install\` on the server machine.`;
    }
    if (classifySecretStoreLayout(serverConfig.stateDir, serverConfig.baseDir).status === "v2") {
      return sealedServiceUpdateMessage(hostShellWord(platform, serverConfig.baseDir));
    }
    return (
      crossing() ??
      (isExactServiceVersion(targetVersion)
        ? null
        : `'${targetVersion}' is not an exact t3 version.`)
    );
  };

  /** Work that starts after this check is stopped by the restart and continued like any other. */
  const refuseWhenBusy = runningWork.present.pipe(
    Effect.matchEffect({
      onSuccess: (busy) =>
        busy
          ? new ServerSelfUpdateError({
              reason: "Work is running on this machine, so it was not restarted.",
              busy: true,
            })
          : Effect.void,
      onFailure: (cause) =>
        new ServerSelfUpdateError({
          reason: "Could not check what is running on this machine, so it was not restarted.",
          busy: true,
          cause,
        }),
    }),
    Effect.withSpan("cloud.server_self_update.refuse_when_busy"),
  );
  // A commit carries only its token, so the force that prepared it is remembered here.
  const forcedDesktopUpdates = new Set<string>();

  const check: ServerSelfUpdate["Service"]["check"] = Effect.fn("cloud.server_self_update.check")(
    function* (input) {
      const refusal = installRefusal(input);
      if (refusal !== null) return { status: "blocked", reason: refusal };
      // A desktop app picks the version from its own feed; nothing here can answer for it.
      if (capability === "desktop-managed") return { status: "unknown" };
      return yield* checkReleaseAvailability({
        fs,
        path,
        runner,
        httpClient,
        releaseBaseUrl,
        version: input.targetVersion.trim(),
        platform,
        arch,
      }).pipe(Effect.provideService(HostProcess.Environment, hostEnvironment));
    },
  );

  const update: ServerSelfUpdate["Service"]["update"] = Effect.fn(
    "cloud.server_self_update.update",
  )(function* (input, reportProgress = () => Effect.void, onHandoffAccepted = () => Effect.void) {
    const refusal = installRefusal(input);
    if (refusal !== null) return yield* failWith(refusal);
    if (capability === "desktop-managed") {
      const prepared = yield* desktopAppUpdate.run(
        reportProgress,
        input.channel === undefined
          ? undefined
          : { channel: input.channel, targetVersion: input.targetVersion },
      );
      // Without a token the app only saved its track, and nothing restarts.
      if (prepared.desktopUpdateToken !== undefined) {
        if (input.force === true) forcedDesktopUpdates.add(prepared.desktopUpdateToken);
        else yield* refuseWhenBusy;
      }
      return prepared;
    }
    // The target must accept the launcher that will run it, which can be older than this server.
    const launcherProtocol = launcher.protocol!;
    const targetVersion = input.targetVersion.trim();
    // The same request joins the running one, so a client that lost its connection learns how it ends.
    const request = `${targetVersion} ${input.stageOnly === true}`;
    const done = yield* Deferred.make<ServerSelfUpdateResult, ServerSelfUpdateError>();
    const running = yield* Ref.getAndUpdate(inFlight, (current) => current ?? { request, done });
    if (running !== null) {
      if (running.request === request) return yield* Deferred.await(running.done);
      return yield* failWith("A server update is already in progress.");
    }

    return yield* Effect.gen(function* () {
      yield* reportProgress("downloading");
      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir: serverConfig.baseDir,
        version: targetVersion,
        fs,
        path,
        runner,
        httpClient,
        platform,
        arch,
        releaseBaseUrl,
        requirePublishedRelease: mirror !== undefined,
        validate: (runtime) =>
          runStagedServicePreflight({
            runner,
            runtime,
            targetVersion,
            databasePath: serverConfig.dbPath,
            stateDir: serverConfig.stateDir,
            launcherProtocol,
          }),
      }).pipe(
        Effect.mapError((error) => {
          if (error._tag === "PinnedRuntimePreflightBlockedError") {
            return failWith(error.reason, error);
          }
          if (error.instructions !== undefined) return failWith(error.instructions, error);
          if (mirror !== undefined && isUnpublishedRelease(error)) {
            return failWith(
              `${mirror.organization}'s update mirror has no t3@${targetVersion} for this machine.`,
              error,
            );
          }
          const downloadFailure = [
            error.httpStatus === undefined ? undefined : `HTTP ${error.httpStatus}`,
            error.downloadHost === undefined ? undefined : `from ${error.downloadHost}`,
          ]
            .filter((part) => part !== undefined)
            .join(" ");
          return failWith(
            `Could not prepare t3@${targetVersion} while ${error.step}${downloadFailure ? ` (${downloadFailure})` : ""}.`,
            error,
          );
        }),
      );

      if (input.stageOnly === true) {
        yield* Ref.set(inFlight, null);
        return { targetVersion, method: "boot-service" as const };
      }
      yield* reportProgress("installing");
      if (input.force !== true) yield* refuseWhenBusy;
      const updateId = yield* Effect.uninterruptible(
        launcher.requestUpdate({ targetVersion, dbPath: serverConfig.dbPath }).pipe(
          Effect.mapError((error) =>
            failWith(
              error._tag === "ServiceLauncherRejectedError"
                ? error.reason
                : "Could not ask the service launcher to activate the prepared update.",
              error,
            ),
          ),
          // The launcher stops this server next; one from before its serving lock holds nothing
          // until the new server starts, so this marker is what an SSH launch waits on.
          Effect.tap(() =>
            DesktopUpdateMarker.publish(
              path.join(serverConfig.baseDir, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE),
            ).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.ignore({ log: true })),
          ),
          Effect.tap(() => onHandoffAccepted()),
        ),
      );

      yield* Effect.logInfo("Server update prepared; handing off to the service launcher.", {
        updateId,
        targetVersion,
        runtimePath: paths.entryPath,
      });
      return { targetVersion, method: "boot-service" as const, updateId };
    }).pipe(
      Effect.onError(() => Ref.set(inFlight, null)),
      Effect.onExit((exit) => Deferred.done(done, exit)),
    );
  });

  return ServerSelfUpdate.of({
    check,
    hasRunningWork: runningWork.present.pipe(Effect.orElseSucceed(() => true)),
    update,
    commitDesktopUpdate: Effect.fn("ServerSelfUpdate.commitDesktopUpdate")(
      function* (requestId, onHandoffAccepted) {
        if (!forcedDesktopUpdates.has(requestId)) yield* refuseWhenBusy;
        return yield* desktopAppUpdate.commit(requestId, onHandoffAccepted);
      },
    ),
  });
});

export const layer = Layer.effect(ServerSelfUpdate, make()).pipe(
  Layer.provide(ProcessRunner.layer),
);

// The update outlives client sockets; progress offers to a closed queue are ignored.
export const updateProgressStream = (
  selfUpdate: ServerSelfUpdate["Service"],
  input: ServerSelfUpdateInput,
) =>
  Stream.callback<ServerSelfUpdateProgressEvent, ServerSelfUpdateError>((queue) => {
    const offer = (event: ServerSelfUpdateProgressEvent) =>
      Queue.offer(queue, event).pipe(Effect.ignore);

    return selfUpdate
      .update(input, (stage) => offer({ type: "progress", stage }))
      .pipe(
        Effect.flatMap((result) => offer({ type: "complete", result })),
        Effect.catchTags({
          ServerSelfUpdateError: (error) => Queue.fail(queue, error).pipe(Effect.ignore),
        }),
        Effect.andThen(Queue.end(queue).pipe(Effect.ignore)),
        Effect.forkDetach,
      );
  });
