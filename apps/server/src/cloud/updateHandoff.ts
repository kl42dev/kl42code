import { DESKTOP_UPDATE_RESTART_MARKER_FILE, desktopQuitMarkerFile } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_STATE_FILE,
  SERVICE_STOP_MARKER_FILE,
  serviceStateHasPendingUpdate,
} from "./serviceProtocol.ts";

const DESKTOP_SHUTDOWN_MARKER_TTL = Duration.minutes(1);

export type ShutdownDisposition = "quit" | "update" | "detach";

export class ShutdownIntent extends Context.Service<
  ShutdownIntent,
  Effect.Effect<ShutdownDisposition>
>()("t3/cloud/updateHandoff/ShutdownIntent") {}

const serviceUpdatePending = Effect.fn("shutdownIntent.serviceUpdatePending")(function* (
  fs: FileSystem.FileSystem,
  file: string,
) {
  const text = yield* fs.readFileString(file).pipe(Effect.option);
  return Option.isSome(text) && serviceStateHasPendingUpdate(text.value);
});

export const pendingServiceUpdateExists = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* serviceUpdatePending(fs, path.join(config.baseDir, "runtime", SERVICE_STATE_FILE));
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const managed = env[SERVICE_LAUNCHER_CONTEXT_ENV] !== undefined;

  const consumeDesktopMarker = Effect.fn("shutdownIntent.consumeDesktopMarker")(function* (
    markerPath: string,
  ) {
    const marker = yield* fs.stat(markerPath).pipe(Effect.option);
    if (Option.isNone(marker)) return false;
    yield* fs.remove(markerPath).pipe(Effect.ignore);
    const now = yield* Clock.currentTimeMillis;
    return Option.match(marker.value.mtime, {
      onNone: () => false,
      onSome: (writtenAt) =>
        now - writtenAt.getTime() < Duration.toMillis(DESKTOP_SHUTDOWN_MARKER_TTL),
    });
  });

  // The tunnel finalizer and the provider shutdown path share the result of consuming the markers.
  return yield* Effect.cached(
    Effect.gen(function* (): Effect.fn.Return<ShutdownDisposition> {
      const runtimeDir = path.join(config.baseDir, "runtime");
      const desktopUpdate = yield* consumeDesktopMarker(
        path.join(runtimeDir, DESKTOP_UPDATE_RESTART_MARKER_FILE),
      );
      const desktopQuit = yield* consumeDesktopMarker(
        path.join(runtimeDir, desktopQuitMarkerFile(process.pid)),
      );
      if (desktopUpdate) return "update";
      const serviceStopping = yield* fs
        .exists(path.join(runtimeDir, SERVICE_STOP_MARKER_FILE))
        .pipe(Effect.orElseSucceed(() => false));
      if (
        !serviceStopping &&
        (yield* serviceUpdatePending(fs, path.join(runtimeDir, SERVICE_STATE_FILE)))
      ) {
        return "update";
      }
      return desktopQuit || (managed && serviceStopping) ? "quit" : "detach";
    }),
  );
});

export const layerShutdownIntent = Layer.effect(ShutdownIntent, make);
