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
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_STATE_FILE,
  SERVICE_STOP_MARKER_FILE,
} from "./serviceProtocol.ts";
import { ShutdownIntent, layerShutdownIntent, type ShutdownDisposition } from "./updateHandoff.ts";

const baseDir = "/fixture-home";
const runtimePath = (file: string) => `${baseDir}/runtime/${file}`;
const quit = runtimePath(desktopQuitMarkerFile(process.pid));
const update = runtimePath(DESKTOP_UPDATE_RESTART_MARKER_FILE);
const stop = runtimePath(SERVICE_STOP_MARKER_FILE);

it.effect.each<{
  name: string;
  markers?: string[];
  managed?: boolean;
  pendingUpdate?: boolean;
  markerAge?: number;
  quitRecorded?: boolean;
  intent: ShutdownDisposition;
}>([
  { name: "no markers", intent: "detach" },
  { name: "service stop outside the launcher", markers: [stop], intent: "detach" },
  { name: "managed stop", markers: [stop], managed: true, intent: "quit" },
  { name: "desktop quit marker", markers: [quit], intent: "quit" },
  { name: "desktop quit control", quitRecorded: true, intent: "quit" },
  { name: "desktop update", markers: [update], intent: "update" },
  {
    name: "desktop update takes precedence",
    markers: [update, quit, stop],
    managed: true,
    intent: "update",
  },
  {
    name: "desktop markers expire at the TTL",
    markers: [update, quit],
    markerAge: 60_000,
    intent: "detach",
  },
  {
    name: "desktop markers are fresh before the TTL",
    markers: [update],
    markerAge: 59_999,
    intent: "update",
  },
  {
    name: "pending service update takes precedence over quit",
    markers: [quit],
    managed: true,
    pendingUpdate: true,
    intent: "update",
  },
  {
    name: "managed stop takes precedence over pending service update",
    markers: [stop],
    managed: true,
    pendingUpdate: true,
    intent: "quit",
  },
])(
  "resolves and shares shutdown intent for $name",
  ({
    markers = [],
    managed = false,
    pendingUpdate = false,
    markerAge = 0,
    quitRecorded = false,
    intent,
  }) => {
    const files = new Set(markers);
    const statCalls: string[] = [];
    const noFiles = FileSystem.makeNoop({});
    return Effect.gen(function* () {
      const { read, updatePending, recordDesktopQuit } = yield* ShutdownIntent;
      if (quitRecorded) yield* recordDesktopQuit;
      expect(yield* updatePending).toBe(intent === "update");
      expect(statCalls).toEqual([update]);
      expect(yield* read).toBe(intent);
      expect(files.has(quit)).toBe(false);
      expect(files.has(update)).toBe(false);
      files.clear();
      expect(yield* read).toBe(intent);
      expect(statCalls).toEqual([update, quit]);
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
                  Effect.suspend(() => {
                    statCalls.push(path);
                    return files.has(path)
                      ? Effect.succeed({
                          mtime: Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(-markerAge))),
                        } as FileSystem.File.Info)
                      : noFiles.stat(path);
                  }),
                readFileString: (path) =>
                  pendingUpdate && path === runtimePath(SERVICE_STATE_FILE)
                    ? Effect.succeed('{"update":{"status":"pending"}}')
                    : noFiles.readFileString(path),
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
