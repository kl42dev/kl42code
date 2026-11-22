// @effect-diagnostics nodeBuiltinImport:off -- the subprocess fixture uses a disposable home and owns its child.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  hostSupported,
  isHostError,
  makeHostSupervisor,
  type HostLaunchHandle,
  type HostLaunchInput,
} from "@t3tools/provider-pi-durable/server";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import * as PiDurableHostLifecycle from "./PiDurableHostLifecycle.ts";

const live = it.live.skipIf(!hostSupported);
const instanceId = ProviderInstanceId.make("pi-lifecycle-test");
const runtime = {
  pin: { id: "fixture", digest: "a".repeat(64) },
  piDurableVersion: "1.6.0",
  storage: { format: 2, writer: "1.6.0" },
};
const fixtureEntry = NodeURL.fileURLToPath(
  new URL("../../../../packages/provider-pi-durable/src/host/main.ts", import.meta.url),
);

const makeTestPaths = Effect.fn("PiDurableHostLifecycleTest.makeTestPaths")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "pd-" });
  const stateDir = path.join(baseDir, "userdata");
  yield* fs.makeDirectory(stateDir, { mode: 0o700 });
  return {
    cwd: baseDir,
    baseDir,
    stateDir,
    providerStatusCacheDir: path.join(stateDir, "cache"),
    attachmentsDir: path.join(stateDir, "attachments"),
  } satisfies ProviderHost.ProviderHostPaths;
});

function hostFixture(executable: string) {
  const children: Array<HostLaunchHandle & { child: NodeChildProcess.ChildProcess }> = [];
  return {
    launch(input: HostLaunchInput) {
      const child = NodeChildProcess.spawn(executable, [fixtureEntry, JSON.stringify(input)], {
        cwd: input.paths.baseDir,
        detached: true,
        env: {},
        stdio: "ignore",
      });
      const pid = child.pid;
      const exit = new Promise<Awaited<HostLaunchHandle["exit"]>>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
        child.once("error", () => resolve({ code: null, signal: null }));
      });
      if (pid === undefined) throw new Error("Host fixture failed to spawn");
      const handle = { pid, child, exit };
      children.push(handle);
      return Promise.resolve(handle);
    },
    get childExit() {
      return children[0]?.exit;
    },
    async close() {
      for (const { child } of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      await Promise.all(children.map(({ exit }) => exit));
    },
  };
}

const managedEnvironment = { [SERVICE_LAUNCHER_CONTEXT_ENV]: "fixture" };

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

live("requires a shared independent scope to launch a managed Linux host", () =>
  Effect.gen(function* () {
    const paths = yield* makeTestPaths();
    const executable = yield* HostProcess.ExecutablePath;
    const sharedOptions: Array<boolean | undefined> = [];
    yield* Effect.gen(function* () {
      const lifecycle = yield* PiDurableHostLifecycle.PiDurableHostLifecycle;
      const failure = yield* lifecycle
        .startOrAttach({
          instanceId,
          enabled: true,
          staged: { executable, entry: fixtureEntry, runtime },
        })
        .pipe(Effect.flip);
      expect(failure.code).toBe("independent-scope-unavailable");
      expect(sharedOptions).toEqual([true]);
    }).pipe(
      Effect.provide(PiDurableHostLifecycle.layer),
      Effect.provideService(ProviderHost.ProviderHost, {
        paths,
      } as ProviderHost.ProviderHost["Service"]),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, managedEnvironment),
      Effect.provideService(AgentScope, {
        ...AgentScope.defaultValue(),
        wrap: ({ shared, command, args }) =>
          Effect.sync(() => {
            sharedOptions.push(shared);
            return { command, args };
          }),
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

live("attaches to a running Linux host without preparing a scope", () =>
  Effect.gen(function* () {
    const paths = yield* makeTestPaths();
    const executable = yield* HostProcess.ExecutablePath;
    const fixture = yield* Effect.acquireRelease(
      Effect.sync(() => hostFixture(executable)),
      (child) => Effect.promise(() => child.close()),
    );
    const supervisor = makeHostSupervisor(paths, instanceId);
    const running = yield* Effect.promise(() =>
      supervisor.startOrAttach({ enabled: true, runtime }, fixture.launch),
    );
    expect(running).toBeDefined();
    yield* Effect.promise(() => running!.detach());
    let wraps = 0;

    yield* Effect.gen(function* () {
      const lifecycle = yield* PiDurableHostLifecycle.PiDurableHostLifecycle;
      const attached = yield* lifecycle.startOrAttach({
        instanceId,
        enabled: true,
        staged: { executable, entry: fixtureEntry, runtime },
      });
      expect(attached?.epoch).toBe(running?.epoch);
      expect(wraps).toBe(0);
      yield* lifecycle.stop(instanceId, attached!.epoch);
      expect(yield* Effect.promise(async () => fixture.childExit)).toMatchObject({ code: 0 });
    }).pipe(
      Effect.provide(PiDurableHostLifecycle.layer),
      Effect.provideService(ProviderHost.ProviderHost, {
        paths,
      } as ProviderHost.ProviderHost["Service"]),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, managedEnvironment),
      Effect.provideService(AgentScope, {
        ...AgentScope.defaultValue(),
        wrap: ({ command, args }) =>
          Effect.sync(() => {
            wraps += 1;
            return { command, args };
          }),
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
for (const intent of ["quit", "detach", "update"] as const) {
  live(`stops a reachable host on clean ${intent} shutdown`, () =>
    Effect.gen(function* () {
      const paths = yield* makeTestPaths();
      const executable = yield* HostProcess.ExecutablePath;
      const fixture = yield* Effect.acquireRelease(
        Effect.sync(() => hostFixture(executable)),
        (child) => Effect.promise(() => child.close()),
      );
      const supervisor = makeHostSupervisor(paths, instanceId);
      const controller = yield* Effect.promise(() =>
        supervisor.startOrAttach({ enabled: true, runtime }, fixture.launch),
      );
      expect(controller).toBeDefined();

      yield* Effect.gen(function* () {
        const lifecycle = yield* PiDurableHostLifecycle.PiDurableHostLifecycle;
        yield* lifecycle.shutdown(Effect.succeed(intent));
        const found = yield* Effect.promise(() =>
          supervisor.status().catch((cause: unknown) => {
            if (isHostError(cause) && (cause.code === "closed" || cause.code === "unreachable"))
              return undefined;
            throw cause;
          }),
        );
        expect(found === undefined || found.status.phase === "stopping").toBe(true);
        expect(yield* Effect.promise(async () => fixture.childExit)).toMatchObject({ code: 0 });
        yield* Effect.promise(() => controller!.closed);
      }).pipe(
        Effect.provide(PiDurableHostLifecycle.layer),
        Effect.provideService(ProviderHost.ProviderHost, {
          paths,
        } as ProviderHost.ProviderHost["Service"]),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}
