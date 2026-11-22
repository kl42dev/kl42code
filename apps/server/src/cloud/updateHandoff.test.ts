import { desktopQuitMarkerFile, DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { SERVICE_LAUNCHER_CONTEXT_ENV, SERVICE_STOP_MARKER_FILE } from "./serviceProtocol.ts";
import { ShutdownIntent, layerShutdownIntent } from "./updateHandoff.ts";

const baseDir = "/fixture-home";
const runtimePath = (file: string) => `${baseDir}/runtime/${file}`;

it.effect.each([
  { marker: undefined, managed: false, intent: "detach" },
  { marker: runtimePath(SERVICE_STOP_MARKER_FILE), managed: false, intent: "detach" },
  { marker: runtimePath(SERVICE_STOP_MARKER_FILE), managed: true, intent: "quit" },
  { marker: runtimePath(desktopQuitMarkerFile(process.pid)), managed: false, intent: "quit" },
  { marker: runtimePath(DESKTOP_UPDATE_RESTART_MARKER_FILE), managed: false, intent: "update" },
] as const)(
  "shares the $intent result across shutdown consumers",
  ({ marker, managed, intent }) => {
    const files = new Set(marker ? [marker] : []);
    const noFiles = FileSystem.makeNoop({});
    return Effect.gen(function* () {
      const { read } = yield* ShutdownIntent;
      expect(yield* read).toBe(intent);
      files.clear();
      expect(yield* read).toBe(intent);
    }).pipe(
      Effect.provide(
        layerShutdownIntent.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerConfig.ServerConfig, {
                baseDir,
              } as ServerConfig.ServerConfig["Service"]),
              Path.layer,
              FileSystem.layerNoop({
                exists: (path) => Effect.sync(() => files.has(path)),
                stat: (path) =>
                  files.has(path)
                    ? Effect.succeed({
                        mtime: Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(0))),
                      } as FileSystem.File.Info)
                    : noFiles.stat(path),
                remove: (path) =>
                  Effect.sync(() => {
                    files.delete(path);
                  }),
              }),
            ),
          ),
        ),
      ),
      Effect.provideService(
        HostProcess.Environment,
        managed ? { [SERVICE_LAUNCHER_CONTEXT_ENV]: "fixture" } : {},
      ),
    );
  },
);
