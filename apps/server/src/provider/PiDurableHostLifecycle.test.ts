import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { hostSupported } from "@t3tools/provider-pi-durable/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import * as PiDurableHostLifecycle from "./PiDurableHostLifecycle.ts";

it.effect.skipIf(!hostSupported)(
  "only probes Pi Durable state once when shutting down an unused home",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const paths: ProviderHost.ProviderHostPaths = {
        cwd: "/fixture",
        baseDir: "/fixture",
        stateDir: "/fixture/userdata",
        providerStatusCacheDir: "/fixture/cache",
        attachmentsDir: "/fixture/userdata/attachments",
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* PiDurableHostLifecycle.PiDurableHostLifecycle;
          expect(calls).toEqual([]);
          yield* lifecycle.shutdown(
            Effect.sync(() => {
              calls.push("read shutdown intent");
              return "quit" as const;
            }),
          );
        }).pipe(Effect.provide(PiDurableHostLifecycle.layer)),
      ).pipe(
        Effect.provideService(ProviderHost.ProviderHost, {
          paths,
        } as ProviderHost.ProviderHost["Service"]),
        Effect.provide(
          Layer.mergeAll(
            Path.layer,
            FileSystem.layerNoop({
              exists: (path) =>
                Effect.sync(() => {
                  calls.push(`exists ${path}`);
                  return false;
                }),
            }),
          ),
        ),
      );
      expect(calls).toEqual(["exists /fixture/userdata/pd"]);
    }),
);

it.live.skipIf(!hostSupported)(
  "refuses to start a managed Linux host without an independent scope",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "pd-" });
      const stateDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(stateDir, { mode: 0o700 });
      const executable = yield* HostProcess.ExecutablePath;
      const paths: ProviderHost.ProviderHostPaths = {
        cwd: baseDir,
        baseDir,
        stateDir,
        providerStatusCacheDir: path.join(stateDir, "cache"),
        attachmentsDir: path.join(stateDir, "attachments"),
      };
      yield* Effect.gen(function* () {
        const lifecycle = yield* PiDurableHostLifecycle.PiDurableHostLifecycle;
        const failure = yield* lifecycle
          .startOrAttach({
            instanceId: ProviderInstanceId.make("pi-scope-test"),
            enabled: true,
            staged: {
              executable,
              entry: path.join(baseDir, "unavailable.mjs"),
              runtime: {
                pin: { id: "fixture", digest: "a".repeat(64) },
                piDurableVersion: "1.6.0",
                storage: { format: 2, writer: "1.6.0" },
              },
            },
          })
          .pipe(Effect.flip);
        expect(failure.code).toBe("independent-scope-unavailable");
      }).pipe(
        Effect.provide(PiDurableHostLifecycle.layer),
        Effect.provideService(ProviderHost.ProviderHost, {
          paths,
        } as ProviderHost.ProviderHost["Service"]),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {
          [SERVICE_LAUNCHER_CONTEXT_ENV]: "fixture",
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
