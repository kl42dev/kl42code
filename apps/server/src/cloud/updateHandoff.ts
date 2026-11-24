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
import * as Ref from "effect/Ref";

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
  {
    readonly read: Effect.Effect<ShutdownDisposition>;
    readonly updatePending: Effect.Effect<boolean>;
    readonly recordDesktopQuit: Effect.Effect<void>;
  }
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
  const explicitDesktopQuit = yield* Ref.make(false);
  const runtimeFile = (file: string) => path.join(config.baseDir, "runtime", file);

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

  const serviceStopping = yield* Effect.cached(
    Effect.suspend(() => fs.exists(runtimeFile(SERVICE_STOP_MARKER_FILE))).pipe(
      Effect.orElseSucceed(() => false),
    ),
  );
  // The tunnel finalizer and provider shutdown share the result of consuming the update marker.
  const updatePending = yield* Effect.cached(
    Effect.gen(function* () {
      if (yield* consumeDesktopMarker(runtimeFile(DESKTOP_UPDATE_RESTART_MARKER_FILE))) return true;
      if (!(yield* serviceUpdatePending(fs, runtimeFile(SERVICE_STATE_FILE)))) return false;
      return !(yield* serviceStopping);
    }),
  );
  const read = yield* Effect.cached(
    Effect.gen(function* (): Effect.fn.Return<ShutdownDisposition> {
      const updating = yield* updatePending;
      const quitMarker = yield* consumeDesktopMarker(
        runtimeFile(desktopQuitMarkerFile(process.pid)),
      );
      if (updating) return "update";
      return quitMarker ||
        (yield* Ref.get(explicitDesktopQuit)) ||
        (managed && (yield* serviceStopping))
        ? "quit"
        : "detach";
    }),
  );
  return ShutdownIntent.of({
    read,
    updatePending,
    recordDesktopQuit: Ref.set(explicitDesktopQuit, true),
  });
});

export const layerShutdownIntent = Layer.effect(ShutdownIntent, make);
