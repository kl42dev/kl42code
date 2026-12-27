import { CLI_NAME, PRODUCT_NAME } from "@t3tools/shared/brand";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { Command, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as SecretStoreAdmission from "../auth/SecretStoreAdmission.ts";
import {
  awaitServiceLauncherStop,
  ServiceLauncherHostProcess,
} from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { awaitLauncherLoss } from "../launcherWatch.ts";
import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as AutomaticPort from "./automaticPort.ts";
import { type CliServerFlags, resolveServerConfig, sharedServerCommandFlags } from "./config.ts";

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

type StopReason = "none" | "launcher-stop" | "launcher-loss";

const provideDefaultProcessRunner = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.serviceOption(ProcessRunner.ProcessRunner).pipe(
    Effect.flatMap((existing) =>
      Option.isSome(existing)
        ? effect.pipe(Effect.provideService(ProcessRunner.ProcessRunner, existing.value))
        : effect.pipe(Effect.provide(ProcessRunner.layer)),
    ),
  );

const runAdmittedPostShutdownReclaim = Effect.fn("server.runAdmittedPostShutdownReclaim")(
  function* (config: ServerConfig.ServerConfig["Service"]) {
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const files = DatabaseMaintenance.reclaimFiles(path, config.dbPath);
      if (!(yield* fs.exists(files.request))) {
        return;
      }

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ServerOwnership.acquireMaintenanceOwnership(config.serverRuntimeStatePath);
          yield* SecretStoreAdmission.acquireLayoutAdmission({
            baseDir: config.baseDir,
            stateDir: config.stateDir,
            mode: "exclusive",
            busyTimeoutMs: 250,
            createIfMissing: false,
          });
          if (!(yield* fs.exists(files.request))) {
            return;
          }
          yield* DatabaseMaintenance.runRequestedReclaim(config.dbPath).pipe(
            Effect.provide(DatabaseMaintenance.layer),
          );
        }),
      );
    }).pipe(
      provideDefaultProcessRunner,
      Effect.catchCause((cause) =>
        Effect.logWarning("Skipping post-shutdown database space reclamation", { cause }),
      ),
    );
  },
);

export const runServerLifecycle = Effect.fn("server.runServerLifecycle")(function* <E, R>(
  config: ServerConfig.ServerConfig["Service"],
  deps: {
    readonly runServer: Effect.Effect<void, E, R>;
    readonly awaitServiceLauncherStop?: Effect.Effect<void>;
    readonly awaitLauncherLoss?: Effect.Effect<void>;
  },
) {
  const readyRef = yield* Ref.make(false);
  const stopReasonRef = yield* Ref.make<StopReason>("none");
  const readiness = ServerRuntimeStartup.ServerReclaimReadiness.of({
    markReady: Ref.set(readyRef, true),
  });
  const awaitStop = deps.awaitServiceLauncherStop ?? awaitServiceLauncherStop();
  const awaitLoss = deps.awaitLauncherLoss ?? awaitLauncherLoss();

  const serverEffect = deps.runServer.pipe(
    Effect.provideService(ServerConfig.ServerConfig, config),
    Effect.provideService(ServerRuntimeStartup.ServerReclaimReadiness, readiness),
    Effect.mapError((error) =>
      typeof error === "object" &&
      error !== null &&
      "_tag" in error &&
      error._tag === "SecretStoreAdmissionError"
        ? SecretStoreAdmission.toServerMaintenanceError(
            error as unknown as SecretStoreAdmission.SecretStoreAdmissionError,
          )
        : error,
    ),
  );

  // Fork the server and stop/loss watchers explicitly so reclaim is decided from
  // the server fiber's complete Exit after all scoped finalizers finish.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const serverFiber = yield* Effect.forkChild(Effect.interruptible(serverEffect));
      const stopFiber = yield* Effect.forkChild(
        Effect.interruptible(
          awaitStop.pipe(Effect.andThen(Ref.set(stopReasonRef, "launcher-stop"))),
        ),
      );
      const lossFiber =
        config.mode === "desktop" && config.desktopBootstrapToken !== undefined
          ? yield* Effect.forkChild(
              Effect.interruptible(
                awaitLoss.pipe(Effect.andThen(Ref.set(stopReasonRef, "launcher-loss"))),
              ),
            )
          : undefined;

      const waitWatchers =
        lossFiber === undefined
          ? Fiber.await(stopFiber).pipe(Effect.asVoid)
          : Effect.raceFirst(
              Fiber.await(stopFiber).pipe(Effect.asVoid),
              Fiber.await(lossFiber).pipe(Effect.asVoid),
            );

      yield* restore(
        Effect.raceFirst(Fiber.await(serverFiber).pipe(Effect.asVoid), waitWatchers),
      ).pipe(Effect.exit);

      yield* Fiber.interrupt(stopFiber);
      if (lossFiber !== undefined) {
        yield* Fiber.interrupt(lossFiber);
      }
      yield* Fiber.interrupt(serverFiber);
      const serverExit = yield* Fiber.await(serverFiber);

      const ready = yield* Ref.get(readyRef);
      const stopReason = yield* Ref.get(stopReasonRef);
      const cleanShutdown = Exit.isFailure(serverExit) && Cause.hasInterruptsOnly(serverExit.cause);
      if (ready && cleanShutdown && stopReason !== "launcher-loss") {
        yield* runAdmittedPostShutdownReclaim(config);
      }
      return yield* serverExit;
    }),
  );
});

const runServerCommand = Effect.fn("server.runServerCommand")(function* (
  flags: CliServerFlags,
  options?: {
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
    readonly rejectRunningServer?: boolean;
  },
) {
  // Before config resolution, which claims a port and reads persisted settings.
  const { runServer } = yield* Effect.promise(() => import("../server.ts"));
  const logLevel = yield* GlobalFlag.LogLevel;
  const selectAutomaticPort = yield* provideDefaultProcessRunner(AutomaticPort.make);
  yield* Effect.gen(function* () {
    const config = yield* resolveServerConfig(flags, logLevel, {
      ...options,
      deferSecretStoreCleanup: true,
      selectAutomaticPort,
    });
    yield* runServerLifecycle(config, { runServer });
  }).pipe(
    Effect.catchTags({
      SecretStoreAdmissionError: (error) =>
        Effect.fail(SecretStoreAdmission.toServerMaintenanceError(error)),
    }),
    Effect.tapErrorTag("ServerSecretStoreMaintenanceError", (error) =>
      Effect.gen(function* () {
        const host = yield* ServiceLauncherHostProcess;
        if (!host.connected) return;
        yield* Effect.callback<void>((resume) => {
          const cleanup = () => host.off("disconnect", done);
          const done = () => {
            cleanup();
            resume(Effect.void);
          };
          host.on("disconnect", done);
          try {
            if (
              !host.connected ||
              !host.send({ type: "secret-store-maintenance", reason: error.reason }, done)
            ) {
              done();
            }
          } catch {
            done();
          }
          return Effect.sync(cleanup);
        }).pipe(Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.void }));
      }),
    ),
  );
});

export const runDefaultServerCommand = Effect.fn("server.runDefaultServerCommand")(function* (
  flags: CliServerFlags,
) {
  if (Option.isSome(flags.cwd)) {
    const cwd = flags.cwd.value.trim();
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const explicitPath =
      cwd === "." ||
      cwd === ".." ||
      cwd === "~" ||
      /[/\\]/.test(cwd) ||
      (platform === "win32" && /^[a-z]:/i.test(cwd));
    if (!explicitPath && (!(yield* fs.exists(cwd)) || (yield* fs.stat(cwd)).type !== "Directory")) {
      return yield* new CliError.UserError({
        cause: cwd,
        userMessage: `Unknown command ${yield* encodeCommand(cwd)}. Use "t3 --help" for commands or an explicit path such as "t3 ./my-project" for a new directory.`,
      });
    }
  }
  return yield* runServerCommand(flags, { rejectRunningServer: true });
});

export const startCommand = Command.make("start", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription(`Same as \`${CLI_NAME}\`.`),
  Command.unlisted,
  Command.withHandler((flags) => runServerCommand(flags, { rejectRunningServer: true })),
);

// Serve never bootstraps a project, so it does not offer the flag that asks for one.
const { autoBootstrapProjectFromCwd: _, ...serveCommandFlags } = sharedServerCommandFlags;

export const serveCommand = Command.make("serve", serveCommandFlags).pipe(
  Command.withShortDescription(`Run ${PRODUCT_NAME} in this terminal, with no browser.`),
  Command.withDescription(
    `Run ${PRODUCT_NAME} in this terminal without opening a browser, and print pairing details. The background service runs this. To set up access from your other devices, run \`${CLI_NAME} up\`.`,
  ),
  Command.withHandler((flags) =>
    runServerCommand(
      { ...flags, autoBootstrapProjectFromCwd: Option.none() },
      {
        startupPresentation: "headless",
        forceAutoBootstrapProjectFromCwd: false,
      },
    ),
  ),
);
