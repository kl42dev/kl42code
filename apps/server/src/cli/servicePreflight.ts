import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";

import { runServicePreflight } from "../cloud/servicePreflight.ts";
import { ServiceLauncherHostProcess } from "../cloud/serviceLauncherClient.ts";
import { SERVICE_PREFLIGHT_UPDATE_ID_ENV } from "../cloud/serviceUpdateFence.ts";

const preflightJson = (input: Parameters<typeof runServicePreflight>[0]) =>
  JSON.stringify(runServicePreflight(input));

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  stateDir: Flag.String("state-dir").pipe(Flag.optional),
  liveDatabasePath: Flag.String("live-database-path").pipe(Flag.optional),
  launcherProtocol: Flag.Int("launcher-protocol"),
  allowOwnedCleanup: Flag.Boolean("allow-owned-cleanup").pipe(Flag.withDefault(false)),
}).pipe(
  Command.unlisted,
  Command.withHandler(
    Effect.fn(function* ({
      databasePath,
      launcherProtocol,
      stateDir,
      allowOwnedCleanup,
      liveDatabasePath,
    }) {
      const environment = yield* HostProcess.Environment;
      const platform = yield* HostProcess.Platform;
      const launcher = yield* ServiceLauncherHostProcess;
      yield* Console.log(
        yield* Effect.sync(() =>
          preflightJson({
            databasePath,
            platform,
            launcherProtocol,
            allowOwnedCleanup,
            updateId: launcher.connected ? environment[SERVICE_PREFLIGHT_UPDATE_ID_ENV] : undefined,
            ...(Option.isNone(stateDir) ? {} : { stateDir: stateDir.value }),
            ...(Option.isNone(liveDatabasePath)
              ? {}
              : { liveDatabasePath: liveDatabasePath.value }),
          }),
        ),
      );
    }),
  ),
);
