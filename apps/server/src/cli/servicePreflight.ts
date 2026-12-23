import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Command, Flag } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import { checkStartupLayoutReadOnly } from "../auth/SecretStoreAdmission.ts";
import { serviceLayoutMessage } from "../cloud/serviceLayoutAdmission.ts";
import { runServicePreflight } from "../cloud/servicePreflight.ts";
import { ServiceLauncherHostProcess } from "../cloud/serviceLauncherClient.ts";
import { SERVICE_PREFLIGHT_UPDATE_ID_ENV } from "../cloud/serviceUpdateFence.ts";
import { hostShellWord } from "./invocation.ts";

const preflightJson = (reply: unknown) => JSON.stringify(reply);

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  stateDir: Flag.String("state-dir").pipe(Flag.optional),
  liveDatabasePath: Flag.String("live-database-path").pipe(Flag.optional),
  launcherProtocol: Flag.Int("launcher-protocol"),
  allowOwnedCleanup: Flag.Boolean("allow-owned-cleanup").pipe(Flag.withDefault(false)),
  startupLayoutOnly: Flag.Boolean("startup-layout-only").pipe(Flag.withDefault(false)),
}).pipe(
  Command.unlisted,
  Command.withHandler(
    Effect.fn(function* ({
      databasePath,
      launcherProtocol,
      stateDir,
      allowOwnedCleanup,
      liveDatabasePath,
      startupLayoutOnly,
    }) {
      const environment = yield* HostProcess.Environment;
      const platform = yield* HostProcess.Platform;
      if (startupLayoutOnly) {
        const path = yield* Path.Path;
        const directory = Option.getOrElse(stateDir, () => path.dirname(databasePath));
        const startup = yield* checkStartupLayoutReadOnly(path.dirname(directory), directory).pipe(
          Effect.result,
        );
        const reply =
          startup._tag === "Success"
            ? { status: "ready", launcherProtocol }
            : {
                status: "blocked",
                reason: serviceLayoutMessage(
                  startup.failure.reason,
                  hostShellWord(platform, startup.failure.baseDir),
                ),
              };
        return yield* Console.log(preflightJson({ version: packageJson.version, ...reply }));
      }
      const launcher = yield* ServiceLauncherHostProcess;
      const reply = yield* Effect.sync(() =>
        runServicePreflight({
          databasePath,
          platform,
          launcherProtocol,
          allowOwnedCleanup,
          updateId: launcher.connected ? environment[SERVICE_PREFLIGHT_UPDATE_ID_ENV] : undefined,
          ...(Option.isNone(stateDir) ? {} : { stateDir: stateDir.value }),
          ...(Option.isNone(liveDatabasePath) ? {} : { liveDatabasePath: liveDatabasePath.value }),
        }),
      );
      yield* Console.log(preflightJson(reply));
    }),
  ),
);
