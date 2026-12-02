// @effect-diagnostics nodeBuiltinImport:off -- the subprocess fixture uses a disposable home and owns its child.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as PiDurableServer from "@t3tools/provider-pi-durable/server";
import { vi } from "vite-plus/test";
import {
  ChatFileAttachment,
  ChatImageAttachment,
  DEFAULT_SERVER_SETTINGS,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  SecretProviderId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  hostSupported,
  isHostError,
  makeHostSupervisor,
  PI_DURABLE_CODING_OFFER,
  PI_DURABLE_DRIVER,
  type HostLaunchHandle,
  type HostLaunchInput,
} from "@t3tools/provider-pi-durable/server";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import { AgentScope, type AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ExitCode } from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import { parseNativeBindingId } from "../../../../packages/provider-pi-durable/src/server/nativeIds.ts";
import { openFixtureSession } from "../../../../packages/provider-pi-durable/src/testkit/adapterFixture.ts";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import { ServiceLauncherStartupContext } from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { EffectOutboxV2 } from "../orchestration-v2/EffectOutbox.ts";
import { OrchestrationEffectWorkerV2 } from "../orchestration-v2/EffectWorker.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProcessRunner } from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { PiDurableDriver } from "./Drivers/PiDurableDriver.ts";
import { preparePiDurableAttachments } from "./piDurableAttachments.ts";
import * as PiDurableHostLifecycle from "./PiDurableHostLifecycle.ts";
import * as PiDurableProviderManagement from "./PiDurableProviderManagement.ts";
import * as PiDurableRuntimeAvailability from "./PiDurableRuntimeAvailability.ts";
import { makePiDurableRuntimeResource } from "./testFixtures/piDurableRuntimeResource.ts";

vi.mock("node:fs/promises", { spy: true });
vi.mock("node:child_process", { spy: true });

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

const fixtureRuntimeLayer = (executable: string, entry = fixtureEntry) =>
  PiDurableHostLifecycle.layer.pipe(
    Layer.provide(
      Layer.succeed(PiDurableRuntimeAvailability.PiDurableRuntimeAvailability, {
        resolve: Effect.succeed({ executable, entry, runtime }),
        verifyRetained: () => Promise.resolve(),
      }),
    ),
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

function hostFixture(executable: string, entry = fixtureEntry, args: string[] = []) {
  const children: Array<HostLaunchHandle & { child: NodeChildProcess.ChildProcess }> = [];
  return {
    launch(input: HostLaunchInput) {
      const child = NodeChildProcess.spawn(executable, [entry, JSON.stringify(input), ...args], {
        cwd: input.paths.baseDir,
        detached: true,
        env: {},
        stdio: ["ignore", "ignore", "inherit", "ipc"],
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
    get child() {
      return children[0]?.child;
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

const runtimeConfig = (
  { cwd, baseDir }: ProviderHost.ProviderHostPaths,
  devEnablePiDurable: boolean,
  providerResourcesDir?: string,
) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    ServerConfig.ServerConfig.pipe(
      Effect.map((config) => ({
        ...config,
        devEnablePiDurable,
        devUrl: devEnablePiDurable ? new URL("http://127.0.0.1:5173") : undefined,
        ...(providerResourcesDir === undefined ? {} : { providerResourcesDir }),
      })),
    ),
  ).pipe(Layer.provide(ServerConfig.layerTest(cwd, baseDir)));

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
        }).pipe(
          Effect.provide(
            PiDurableHostLifecycle.layer.pipe(
              Layer.provide(
                Layer.succeed(PiDurableRuntimeAvailability.PiDurableRuntimeAvailability, {
                  resolve: Effect.die("Unexpected runtime resolution"),
                  verifyRetained: () => Promise.reject(new Error("Unexpected retained runtime")),
                }),
              ),
            ),
          ),
        ),
      ).pipe(
        Effect.provide(SqlitePersistence.layerMemory),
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

it.effect.skipIf(!hostSupported)(
  "leaves a bare server usable when the product runtime is absent",
  () =>
    Effect.gen(function* () {
      const paths = yield* makeTestPaths();
      yield* Effect.gen(function* () {
        const lifecycle = yield* PiDurableHostLifecycle.PiDurableHostLifecycle;
        expect(yield* lifecycle.startOrAttach({ instanceId, enabled: false })).toBeUndefined();
        const failure = yield* lifecycle
          .startOrAttach({ instanceId, enabled: true })
          .pipe(Effect.flip);
        expect(failure).toMatchObject({
          code: "runtime-unavailable",
          runtimeUnavailableReason: "missing-resource",
        });
        expect(yield* lifecycle.status(instanceId)).toBeUndefined();
      }).pipe(
        Effect.provide(
          PiDurableHostLifecycle.layerWithRuntime.pipe(
            Layer.provide(runtimeConfig(paths, true)),
            Layer.provide(SqlitePersistence.layerMemory),
          ),
        ),
        Effect.provideService(ProviderHost.ProviderHost, {
          paths,
        } as ProviderHost.ProviderHost["Service"]),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, {}),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

for (const [candidate, reason] of [
  ["verified development runtime", undefined],
  ["verified product runtime", undefined],
  ["missing resource", "missing-resource"],
  ["wrong target", "wrong-target"],
  ["corrupted payload", "digest-mismatch"],
  ["build switch off", "missing-resource"],
  ["development switch off", "development-disabled"],
  ["unsupported server target", "unsupported-platform"],
] as const) {
  live(`shares launch availability for ${candidate} and can stop a host on another pin`, () =>
    Effect.gen(function* () {
      const paths = yield* makeTestPaths();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const executable = yield* HostProcess.ExecutablePath;
      const resource = yield* Effect.promise(() =>
        makePiDurableRuntimeResource(paths.baseDir, "pi-durable"),
      );
      if (candidate === "wrong target") {
        Object.assign(resource.manifest, { target: "linux-x64" });
      }
      const { directory, expectedDigest } = yield* Effect.promise(resource.publish);
      if (candidate === "corrupted payload") {
        yield* fs.writeFileString(path.join(directory, "host.mjs"), "export { };");
      }
      const bundled =
        candidate === "verified product runtime" ||
        candidate === "build switch off" ||
        candidate === "development switch off";
      const buildAnchor = bundled && candidate !== "build switch off" ? expectedDigest : undefined;
      const devResourceDir =
        candidate === "missing resource" || candidate === "verified product runtime"
          ? path.join(paths.baseDir, "absent")
          : directory;
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubGlobal("__T3CODE_PI_DURABLE_MANIFEST_SHA256__", buildAnchor)),
        () => Effect.sync(() => vi.unstubAllGlobals()),
      );
      const existingId = ProviderInstanceId.make("pi-existing");
      const host = yield* Effect.acquireRelease(
        Effect.sync(() => hostFixture(executable)),
        (child) => Effect.promise(() => child.close()),
      );
      const existing = yield* Effect.promise(() =>
        makeHostSupervisor(paths, existingId).startOrAttach(
          { enabled: true, runtime },
          host.launch,
        ),
      );
      if (existing === undefined) throw new Error("Missing fixture host");
      yield* Effect.promise(() => existing.detach());

      const config = {
        enabled: true,
        fullAccessOptIn: true,
        model: { vendor: "openai" },
        credential: { provider: SecretProviderId.make("fixture"), reference: "fixture" },
      } as const;
      const instance = { driver: PI_DURABLE_DRIVER, enabled: true, config };
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: { [instanceId]: instance, [existingId]: instance },
      };
      const describe = vi.fn<ProcessRunner["Service"]["run"]>(() =>
        Effect.succeed({
          code: ExitCode(0),
          stdout: JSON.stringify([
            {
              vendor: "openai",
              modelId: "offline",
              slug: "openai/offline",
              name: "Offline",
              isCustom: false,
              images: false,
              thinking: [],
              contextWindow: 1024,
              maxOutputTokens: 128,
            },
          ]),
          stderr: "",
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
      );
      const wrap = vi.fn<AgentScopeShape["wrap"]>(() =>
        Effect.succeed({ command: executable, args: [fixtureEntry] }),
      );
      using open = vi.spyOn(NodeFSP, "open");
      const runtimeReads = () =>
        open.mock.calls.filter(
          ([file]) =>
            typeof file === "string" &&
            (file.startsWith(directory + "/") || file.includes("/runtime/pi-durable/")),
        ).length;
      const stagedDir = path.join(
        yield* fs.realPath(paths.baseDir),
        "runtime",
        "pi-durable",
        "versions",
        expectedDigest,
      );

      yield* Effect.gen(function* () {
        const lifecycle = yield* PiDurableHostLifecycle.PiDurableHostLifecycle;
        const management = yield* PiDurableProviderManagement.PiDurableProviderManagement;
        const discovered = lifecycle.changes.pipe(
          Stream.filterEffect(() =>
            lifecycle.hosts.pipe(Effect.map((hosts) => hosts.has(existingId))),
          ),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        const discovery = yield* discovered;
        yield* lifecycle.discover;
        yield* Fiber.join(discovery);
        expect(runtimeReads()).toBe(0);
        const provider = yield* PiDurableDriver.create({
          instanceId,
          displayName: undefined,
          enabled: true,
          config,
          environment: [],
        });
        const snapshot = yield* provider.snapshot.getSnapshot;
        const started = yield* lifecycle
          .startOrAttach({ instanceId, enabled: true })
          .pipe(Effect.result);

        if (reason === undefined) {
          expect.soft(snapshot).toMatchObject({
            status: "ready",
            version: "1.6.0",
            models: [{ slug: "openai/offline" }],
          });
          expect
            .soft(describe.mock.calls.map(([input]) => [input.command, ...input.args]))
            .toEqual([
              [
                path.join(stagedDir, "bin/node"),
                path.join(stagedDir, "host.mjs"),
                "--describe-models",
              ],
            ]);
          expect
            .soft(wrap.mock.calls.map(([input]) => [input.command, ...input.args]))
            .toEqual([[path.join(stagedDir, "bin/node"), path.join(stagedDir, "host.mjs")]]);
          expect.soft(Result.isSuccess(started) && started.success !== undefined).toBe(true);
        } else {
          expect.soft(snapshot).toMatchObject({
            availability: "unavailable",
            managedHost: { reason },
            models: [],
          });
          expect.soft(describe).not.toHaveBeenCalled();
          expect.soft(wrap).not.toHaveBeenCalled();
          expect
            .soft(Result.isFailure(started) ? started.failure : undefined)
            .toMatchObject(
              reason === "unsupported-platform" || reason === "development-disabled"
                ? { code: reason }
                : { code: "runtime-unavailable", runtimeUnavailableReason: reason },
            );
          if (candidate === "build switch off" || candidate === "development switch off") {
            expect.soft(runtimeReads()).toBe(0);
          }
        }
        const launched = Result.isSuccess(started) ? started.success : undefined;
        if (launched !== undefined) {
          yield* lifecycle.stop(instanceId, launched.epoch);
          yield* Effect.promise(() => launched.closed);
        }
        const readsBeforeStatus = runtimeReads();
        expect(yield* lifecycle.status(existingId)).toMatchObject({
          status: { epoch: existing.epoch, phase: "idle" },
        });
        const stopped = yield* management.stop({
          instanceId: existingId,
          expectedEpoch: existing.epoch,
        });
        expect(stopped.host.phase).toBe("stopping");
        expect(yield* Effect.promise(async () => host.childExit)).toMatchObject({ code: 0 });
        expect(yield* lifecycle.status(existingId)).toBeUndefined();
        expect(runtimeReads()).toBe(readsBeforeStatus);
      }).pipe(
        Effect.provide(
          PiDurableProviderManagement.layer.pipe(
            Layer.provideMerge(PiDurableHostLifecycle.layerWithRuntime),
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provide([
              ServerSettingsService.layerTest(settings),
              Layer.mock(OrchestratorV2)({ withProviderQueuesHeld: (_id, stop) => stop }),
            ]),
            Layer.provideMerge(
              Layer.mergeAll(
                runtimeConfig(
                  paths,
                  candidate !== "development switch off",
                  bundled ? paths.baseDir : undefined,
                ),
                Layer.mock(ProviderHost.ProviderHost)({
                  paths,
                  settings: {
                    get: Effect.succeed(settings),
                    withSnapshot: (use) => use(settings),
                    changes: Stream.empty,
                    subscribe: Effect.succeed(Stream.empty),
                  },
                  shouldRunBackgroundWork: () => Effect.succeed(false),
                  awaitServerReady: Effect.never,
                  resolveAttachmentPath: () => null,
                }),
                Layer.mock(SecretResolver)({ read: () => Effect.succeed(["fixture"]) }),
                Layer.mock(ProcessRunner)({ run: describe }),
              ),
            ),
          ),
        ),
        Effect.provideService(AgentScope, { ...AgentScope.defaultValue(), wrap }),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(
          HostProcess.Architecture,
          candidate === "unsupported server target" ? "x64" : "arm64",
        ),
        Effect.provideService(HostProcess.Environment, {
          T3CODE_DEV_PI_DURABLE_RUNTIME_DIR: devResourceDir,
          T3CODE_DEV_PI_DURABLE_MANIFEST_SHA256: expectedDigest,
        }),
        Effect.provideService(HostProcess.IsExecutable, bundled),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto))),
  );
}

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
        })
        .pipe(Effect.flip);
      expect(failure.code).toBe("independent-scope-unavailable");
      expect(sharedOptions).toEqual([true]);
    }).pipe(
      Effect.provide(
        fixtureRuntimeLayer(executable).pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ),
      Effect.provideService(ProviderHost.ProviderHost, {
        paths,
      } as ProviderHost.ProviderHost["Service"]),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(ServiceLauncherStartupContext, "fixture"),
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

it.effect.each([false, true])("completes host Stop with an existing settings holder: %s", (held) =>
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const epoch = "00000000-0000-4000-8000-000000000001";
    const management = PiDurableProviderManagement.layer.pipe(
      Layer.provide([
        Layer.mock(PiDurableHostLifecycle.PiDurableHostLifecycle)({
          status: () =>
            Effect.succeed({
              status: {
                instanceId,
                epoch,
                runtime,
                offer: PiDurableServer.V1_OFFER,
                phase: "idle",
                work: { active: 0, background: 0, parked: 0 },
                controllerAttached: false,
              },
              agreement: {
                management: 1,
                data: { state: "incompatible", reason: "no-common-major" },
              },
            }),
          stop: () => Effect.succeed({ state: "stopped", holdQueue: false }),
        }),
        Layer.mock(OrchestratorV2)({
          withProviderQueuesHeld: (_id, stop) =>
            Effect.gen(function* () {
              if (held) return yield* stop;
              const acquired = yield* Deferred.make<void>();
              yield* settings
                .withSettingsSnapshot(() => Deferred.succeed(acquired, undefined))
                .pipe(Effect.interruptible, Effect.forkChild({ startImmediately: true }));
              expect(yield* Deferred.isDone(acquired)).toBe(true);
              return yield* stop;
            }),
        }),
      ]),
    );
    const result = yield* Effect.gen(function* () {
      const service = yield* PiDurableProviderManagement.PiDurableProviderManagement;
      const stop = service.stop({ instanceId, expectedEpoch: epoch });
      if (!held) return yield* stop;
      const acquired = yield* Deferred.make<void>();
      yield* settings
        .withSettingsSnapshot(() =>
          Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Effect.never)),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(acquired);
      const finished = yield* Deferred.make<void>();
      const stopping = yield* stop.pipe(
        Effect.tap(() => Deferred.succeed(finished, undefined)),
        Effect.forkChild({ startImmediately: true }),
      );
      expect(yield* Deferred.isDone(finished)).toBe(true);
      return yield* Fiber.join(stopping);
    }).pipe(Effect.provide(management));
    expect(result.host).toEqual(PiDurableServer.emptyManagedHost());
  }).pipe(
    Effect.provide(
      ServerSettingsService.layerTest({
        providerInstances: { [instanceId]: { driver: PI_DURABLE_DRIVER, enabled: true } },
      }),
    ),
  ),
);

live("keeps a pending start queued after Stop without launching another host epoch", () =>
  Effect.gen(function* () {
    const paths = yield* makeTestPaths();
    const executable = yield* HostProcess.ExecutablePath;
    const fixture = yield* Effect.acquireRelease(
      Effect.sync(() => hostFixture(executable)),
      (child) => Effect.promise(() => child.close()),
    );
    const oldHost = yield* Effect.promise(() =>
      makeHostSupervisor(paths, instanceId).startOrAttach(
        { enabled: true, runtime, offer: PI_DURABLE_CODING_OFFER },
        fixture.launch,
      ),
    );
    if (oldHost === undefined) throw new Error("Missing fixture host");
    const expectedEpoch = oldHost.epoch;
    yield* Effect.promise(() => oldHost.detach());

    yield* Effect.gen(function* () {
      const database = yield* SqlClient.SqlClient;
      const lifecycle = yield* PiDurableHostLifecycle.PiDurableHostLifecycle;
      using spawned = vi.spyOn(NodeChildProcess, "spawn");
      const epochs: string[] = [];
      const adapter = ProviderAdapterRegistry.layerSingle({
        instanceId,
        driver: PI_DURABLE_DRIVER,
        getCapabilities: () =>
          Effect.succeed(PiDurableServer.makePiDurableSessionRuntime.capabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: Effect.fn("PiDurableHostLifecycleTest.openSession")(function* (open) {
          const connected = yield* lifecycle
            .connectNative({ instanceId, enabled: true })
            .pipe(Effect.result);
          if (Result.isSuccess(connected)) epochs.push(connected.success.epoch);
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            providerSessionId: open.providerSessionId,
            driver: PI_DURABLE_DRIVER,
            cause: Result.isFailure(connected)
              ? connected.failure
              : "Fixture opened a replacement host",
          });
        }),
      });
      const settings = ServerSettingsService.layerTest({
        providerInstances: { [instanceId]: { driver: PI_DURABLE_DRIVER, enabled: true } },
      });
      const orchestration = ProviderReplayHarness.layerWithRegistry(
        { name: "pi-durable-pending-start", runtimePolicyOverride: { cwd: paths.cwd } },
        adapter,
        { databaseLayer: Layer.succeed(SqlClient.SqlClient, database), runEffectWorker: false },
      );
      yield* Effect.gen(function* () {
        const management = yield* PiDurableProviderManagement.PiDurableProviderManagement;
        const orchestrator = yield* OrchestratorV2;
        const worker = yield* OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutboxV2;
        const threadId = ThreadId.make("thread:pending-host-start");
        const commandId = CommandId.make("command:start-before-stop");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:create-before-stop"),
          threadId,
          projectId: ProjectId.make("project:pending-host-start"),
          title: "Pending host start",
          modelSelection: { instanceId, model: "fixture/model" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId: MessageId.make("message:start-before-stop"),
          text: "Queued before Stop",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const [start] = (yield* outbox.listByCommandId(commandId)).filter(
          ({ request }) => request.type === "provider-turn.start",
        );
        expect(start?.status).toBe("pending");

        expect((yield* management.stop({ instanceId, expectedEpoch })).host.phase).toBe("stopping");
        expect(yield* Effect.promise(async () => fixture.childExit)).toMatchObject({ code: 0 });
        yield* worker.drain();

        const { runs, turnItems } = yield* orchestrator.getThreadProjection(threadId);
        expect.soft(runs).toMatchObject([{ status: "queued", queueHeld: true, startedAt: null }]);
        expect.soft(turnItems.find((item) => item.type === "user_message")).toMatchObject({
          inputIntent: "queued_turn",
          status: "pending",
        });
        expect.soft(Option.getOrUndefined(yield* outbox.get(start!.id))?.status).toBe("cancelled");
        expect.soft(epochs).toEqual([]);
        expect.soft(yield* lifecycle.status(instanceId)).toBeUndefined();
        const connected = yield* lifecycle
          .connectNative({ instanceId, enabled: true })
          .pipe(Effect.result);
        if (Result.isSuccess(connected)) {
          const index = spawned.mock.calls.findLastIndex(
            ([command, args]) =>
              command === executable && Array.isArray(args) && args[0] === fixtureEntry,
          );
          const result = spawned.mock.results[index];
          if (result?.type === "return") {
            const child = result.value;
            const exited = new Promise<void>((resolve) => {
              if (child.exitCode !== null || child.signalCode !== null) resolve();
              else child.once("exit", () => resolve());
            });
            yield* lifecycle.stop(instanceId, connected.success.epoch);
            yield* Effect.promise(() => exited);
          }
        }
        expect(Result.isFailure(connected) ? connected.failure.code : "opened").toBe("stopping");
      }).pipe(
        Effect.provide(
          PiDurableProviderManagement.layer.pipe(
            Layer.provide(settings),
            Layer.provideMerge(orchestration),
          ),
        ),
      );
    }).pipe(
      Effect.provide(fixtureRuntimeLayer(executable)),
      Effect.provideService(ProviderHost.ProviderHost, {
        paths,
      } as ProviderHost.ProviderHost["Service"]),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePersistence.layerMemory))),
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
      });
      expect(attached?.epoch).toBe(running?.epoch);
      expect(wraps).toBe(0);
      yield* lifecycle.stop(instanceId, attached!.epoch);
      expect(yield* Effect.promise(async () => fixture.childExit)).toMatchObject({ code: 0 });
    }).pipe(
      Effect.provide(
        fixtureRuntimeLayer(executable).pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ),
      Effect.provideService(ProviderHost.ProviderHost, {
        paths,
      } as ProviderHost.ProviderHost["Service"]),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(ServiceLauncherStartupContext, "fixture"),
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
        Effect.provide(
          PiDurableHostLifecycle.layerWithRuntime.pipe(
            Layer.provide(ServerConfig.layerTest(paths.cwd, paths.baseDir)),
            Layer.provide(SqlitePersistence.layerMemory),
          ),
        ),
        Effect.provideService(ProviderHost.ProviderHost, {
          paths,
        } as ProviderHost.ProviderHost["Service"]),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}

const makeNativeTestHost = Effect.fn("PiDurableHostLifecycleTest.makeNativeTestHost")(function* (
  holdFirst = false,
  testPaths?: ProviderHost.ProviderHostPaths,
) {
  const paths = testPaths ?? (yield* makeTestPaths());
  const executable = yield* HostProcess.ExecutablePath;
  const entry = NodeURL.fileURLToPath(
    new URL(
      "../../../../packages/provider-pi-durable/src/testkit/adapterHost.fixture.ts",
      import.meta.url,
    ),
  );
  const host = yield* Effect.acquireRelease(
    Effect.sync(() => hostFixture(executable, entry, holdFirst ? ["hold-first"] : [])),
    (child) => Effect.promise(() => child.close()),
  );
  const supervisor = makeHostSupervisor(paths, instanceId);
  const controller = yield* Effect.promise(() =>
    supervisor.startOrAttach(
      { enabled: true, runtime, offer: PI_DURABLE_CODING_OFFER },
      host.launch,
    ),
  );
  if (controller === undefined) throw new Error("Missing fixture controller");
  const epoch = controller.epoch;
  yield* Effect.promise(() => controller.detach());

  const hostLayer = Layer.succeed(ProviderHost.ProviderHost, {
    paths,
  } as ProviderHost.ProviderHost["Service"]);
  const makeClient = Effect.fn("PiDurableHostLifecycleTest.makeClient")(function* () {
    const context = yield* Layer.build(
      fixtureRuntimeLayer(executable, entry).pipe(
        Layer.provide(hostLayer),
        Layer.provide(SqlitePersistence.layerMemory),
      ),
    );
    const lifecycle = yield* Effect.provide(PiDurableHostLifecycle.PiDurableHostLifecycle, context);
    const connect: Parameters<typeof openFixtureSession>[0] = (expectedEpoch) =>
      lifecycle.connectNative({
        enabled: true,
        instanceId,
        ...(expectedEpoch === undefined ? {} : { expectedEpoch }),
      });
    return connect;
  });
  const connect = yield* makeClient();
  const sessionOptions = {
    modelSelection: { instanceId, model: "offline" },
    runtimePolicy: { cwd: paths.baseDir, runtimeMode: "full-access", interactionMode: "default" },
  } as const;
  const child = host.child;
  if (child === undefined) throw new Error("Missing fixture process");
  const entered = holdFirst
    ? new Promise<void>((resolve, reject) => {
        child.once("message", (message) => {
          if (message === "model-entered") resolve();
          else reject(new Error("Unexpected fixture message"));
        });
        void host.childExit?.then(() =>
          reject(new Error("Fixture exited before entering the model")),
        );
      })
    : Promise.resolve();
  void entered.catch(() => {});
  return {
    connect,
    makeClient,
    sessionOptions,
    epoch,
    supervisor,
    entered,
    finish: () => child.send("finish"),
    kill: () => host.close(),
  };
});

live("runs an offline adapter turn and resumes settled history through the real host", () =>
  Effect.gen(function* () {
    const { connect, sessionOptions } = yield* makeNativeTestHost();
    const providerThread = yield* Effect.scoped(
      Effect.gen(function* () {
        const { runtime, input, turn, terminal } = yield* openFixtureSession(
          connect,
          sessionOptions,
        );
        const providerThread = yield* runtime.ensureThread(input);
        yield* runtime.startTurn(turn(providerThread));
        expect(Option.getOrThrow(yield* terminal(1))).toMatchObject({ status: "completed" });
        return providerThread;
      }),
    );

    const { runtime } = yield* openFixtureSession(connect, sessionOptions);
    expect(yield* runtime.resumeThread({ providerThread })).toMatchObject({
      id: providerThread.id,
      nativeThreadRef: providerThread.nativeThreadRef,
    });
    expect((yield* runtime.readThreadSnapshot({ providerThread })).messages).toMatchObject([
      { role: "assistant", text: "Fixture answer.", streaming: false },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

live("verifies the whole start request across a real host reconnect", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const paths = yield* makeTestPaths();
    const { connect, sessionOptions } = yield* makeNativeTestHost(false, paths);
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYqB4MAAJYAQwR6jz7AAAAAElFTkSuQmCC",
      "base64",
    );
    const image = ChatImageAttachment.make({
      type: "image",
      id: "fixture-image",
      name: "fixture.png",
      mimeType: "image/png",
      sizeBytes: bytes.length,
    });
    const file = ChatFileAttachment.make({
      type: "file",
      id: "fixture-file",
      name: "fixture.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
    });
    const attachmentPath = (attachment: typeof image | typeof file) =>
      resolveAttachmentPath({ attachmentsDir: paths.attachmentsDir, attachment });
    yield* fs.makeDirectory(paths.attachmentsDir, { mode: 0o700 });
    yield* fs.writeFile(attachmentPath(image)!, bytes);
    yield* fs.writeFileString(attachmentPath(file)!, "data");

    const execution = {
      cwd: paths.baseDir,
      environment: {},
      policy: {
        runtimeMode: "full-access",
        interactionMode: "default",
        fullAccessOptIn: true,
      },
    } as const;
    const open = () =>
      openFixtureSession(connect, sessionOptions, {
        resolveModel: ({ model }) => ({
          provider: "faux",
          modelId: model === "offline" ? "faux-1" : model,
        }),
        coding: {
          updatePolicy: () => Effect.void,
          prepareBinding: () => Effect.succeed(execution),
          withModelConfig: (_peer, _policy, use) =>
            use("f2063e70-d087-485a-ace9-8998640918af", execution),
          prepareAttachments: (message) =>
            preparePiDurableAttachments(message).pipe(
              Effect.provideService(ProviderHost.ProviderHost, {
                paths,
                resolveAttachmentPath: (attachment) =>
                  resolveAttachmentPath({ attachmentsDir: paths.attachmentsDir, attachment }),
              } as ProviderHost.ProviderHost["Service"]),
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            ),
          stageInstructions: () => Effect.succeed("65ec3842-90ca-4eea-9731-dff4d64a1b83"),
          stageToolImage: () => Promise.reject(new Error("Unexpected tool image")),
        },
      });
    using peerFactory = vi.spyOn(PiDurableServer, "makePiDurableHostPeer");
    const { first, lookup, receipt } = yield* Effect.scoped(
      Effect.gen(function* () {
        const { runtime, input, turn, terminal } = yield* open();
        const providerThread = yield* runtime.ensureThread(input);
        const peer = yield* connect();
        using requests = vi.spyOn(peer, "request");
        const initial = turn(providerThread);
        const first = {
          ...initial,
          message: { ...initial.message, attachments: [image, file] },
        };
        yield* runtime.startTurn(first);
        expect(Option.getOrThrow(yield* terminal(1))).toMatchObject({ status: "completed" });
        yield* runtime.startTurn(first);
        const lookup = requests.mock.calls.find(
          ([command]) => command.method === "lookup-admission",
        )?.[0];
        if (lookup?.method !== "lookup-admission") throw new Error("Missing admission lookup");
        const { receipt } = yield* Effect.promise(() => peer.request(lookup));
        expect(receipt).toMatchObject({ status: "done" });
        return { first, lookup, receipt };
      }),
    );

    yield* fs.remove(attachmentPath(image)!);
    yield* fs.remove(attachmentPath(file)!);
    const controller = peerFactory.mock.calls.at(-1)?.[0];
    if (controller === undefined) throw new Error("Missing real controller");
    yield* Effect.promise(async () => {
      await controller.detach();
      await controller.closed;
    });

    const { message } = first;
    const conflicts = [
      ["text", { ...first, message: { ...message, text: "Different prompt." } }],
      [
        "image",
        {
          ...first,
          message: { ...message, attachments: [{ ...image, id: "other-image" }, file] },
        },
      ],
      [
        "file metadata",
        {
          ...first,
          message: { ...message, attachments: [image, { ...file, sizeBytes: 5 }] },
        },
      ],
      ["model", { ...first, modelSelection: { ...first.modelSelection, model: "other-model" } }],
      ["run", { ...first, runId: RunId.make("other-run") }],
      ["attempt", { ...first, attemptId: RunAttemptId.make("other-attempt") }],
      [
        "message",
        { ...first, message: { ...message, messageId: MessageId.make("other-message") } },
      ],
    ] as const;
    const outcomes = yield* Effect.forEach(conflicts, ([field, candidate]) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { runtime } = yield* open();
          yield* runtime.resumeThread({ providerThread: first.providerThread });
          return [field, yield* Effect.result(runtime.startTurn(candidate))] as const;
        }),
      ),
    );
    expect(outcomes).toMatchObject(
      conflicts.map(([field]) => [
        field,
        {
          _tag: "Failure",
          failure: { _tag: "ProviderAdapterTurnStartError", cause: { code: "admission-conflict" } },
        },
      ]),
    );

    const reopened = yield* open();
    yield* reopened.runtime.resumeThread({ providerThread: first.providerThread });
    yield* reopened.runtime.startTurn(first);
    expect(Option.getOrThrow(yield* reopened.terminal(1))).toMatchObject({ status: "completed" });
    const peer = yield* connect();
    expect(yield* Effect.promise(() => peer.request(lookup))).toEqual({
      method: "lookup-admission",
      receipt,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

for (const finishBeforeReconnect of [false, true]) {
  live(
    finishBeforeReconnect
      ? "reconnects to an owned epoch after its last native turn has already finished"
      : "reconnects to an owned epoch with admission for a steer and later turns",
    () =>
      Effect.gen(function* () {
        const { connect, makeClient, sessionOptions, supervisor, epoch, entered, finish } =
          yield* makeNativeTestHost(true);
        using peerFactory = vi.spyOn(PiDurableServer, "makePiDurableHostPeer");
        const allowReconnect = yield* Deferred.make<void>();
        const reconnected =
          yield* Deferred.make<
            Result.Result<PiDurableServer.PiDurablePeer, PiDurableServer.HostError>
          >();
        const session = yield* openFixtureSession((expectedEpoch) => {
          if (expectedEpoch === undefined) return connect();
          return Deferred.await(allowReconnect).pipe(
            Effect.andThen(Effect.result(connect(expectedEpoch))),
            Effect.tap((result) => Deferred.succeed(reconnected, result)),
            Effect.flatMap(Effect.fromResult),
          );
        }, sessionOptions);
        const { runtime, input, turn, terminal } = session;
        const providerThread = yield* runtime.ensureThread(input);
        const controller = peerFactory.mock.calls.at(-1)?.[0];
        if (controller === undefined) throw new Error("Missing real controller");
        const first = turn(providerThread);
        yield* runtime.startTurn(first);
        const accepted = Option.getOrThrow(
          yield* runtime.events.pipe(
            Stream.filter((event) => event.type === "provider_turn.updated"),
            Stream.runHead,
          ),
        );
        yield* Effect.promise(() => entered);
        yield* Effect.promise(() => controller.detach());

        if (finishBeforeReconnect) {
          const connectOther = yield* makeClient();
          const observer = yield* connectOther(epoch);
          expect(peerFactory.mock.calls.at(-1)?.[0].admission).toBe("existing-work-only");
          expect(yield* Effect.flip(connectOther())).toMatchObject({ code: "resume-required" });
          yield* Effect.promise(async () => {
            const nativeId = providerThread.nativeThreadRef?.nativeId;
            const binding = nativeId == null ? undefined : parseNativeBindingId(nativeId);
            if (binding === undefined) throw new Error("Missing fixture binding");
            await observer.request({ method: "open", body: { binding } });
            const committed = Promise.withResolvers<void>();
            const subscriptionId = "fixture-observer";
            const unlisten = observer.onFeed((frame) => {
              if (
                frame.subscriptionId === subscriptionId &&
                frame.kind === "feed" &&
                frame.body.type === "commit" &&
                frame.body.receipts.some(
                  (receipt) =>
                    receipt.deliveryId === first.deliveryRequestId && receipt.status === "done",
                )
              )
                committed.resolve();
            });
            try {
              await observer.request({ method: "subscribe", body: { binding, subscriptionId } });
              finish();
              await committed.promise;
              expect((await supervisor.status())?.status.phase).toBe("idle");
            } finally {
              unlisten();
            }
          });
          expect(yield* connectOther()).not.toBe(observer);
          const promoted = peerFactory.mock.calls.at(-1)?.[0];
          expect(promoted?.admission).toBe("open");
          yield* Effect.promise(() => promoted!.detach());
        }

        yield* Deferred.succeed(allowReconnect, undefined);
        const attached = yield* Deferred.await(reconnected);
        expect(attached._tag).toBe("Success");
        if (!finishBeforeReconnect) {
          const result = yield* Effect.result(
            runtime.steerTurn({
              ...first,
              providerTurnId: accepted.providerTurn.id,
              deliveryRequestId: "fixture-steer",
            }),
          );
          expect(result._tag).toBe("Success");
          finish();
        }
        expect(Option.getOrThrow(yield* terminal(1))).toMatchObject({ status: "completed" });
        yield* runtime.startTurn(turn(providerThread, 2));
        expect(Option.getOrThrow(yield* terminal(2))).toMatchObject({ status: "completed" });

        const sibling = yield* openFixtureSession(connect, {
          ...sessionOptions,
          threadId: ThreadId.make("sibling"),
        });
        const siblingThread = yield* sibling.runtime.ensureThread(sibling.input);
        yield* sibling.runtime.startTurn(sibling.turn(siblingThread, 3));
        expect(Option.getOrThrow(yield* sibling.terminal(3))).toMatchObject({
          status: "completed",
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );
}

live("keeps a dead host's paused storage from blocking a fresh binding", () =>
  Effect.gen(function* () {
    const paths = yield* makeTestPaths();
    const providerThread = yield* Effect.scoped(
      Effect.gen(function* () {
        const { connect, sessionOptions, entered, kill } = yield* makeNativeTestHost(true, paths);
        const { runtime, input, turn } = yield* openFixtureSession(connect, sessionOptions);
        const providerThread = yield* runtime.ensureThread(input);
        yield* runtime.startTurn(turn(providerThread));
        yield* Effect.promise(() => entered);
        yield* Effect.promise(kill);
        return providerThread;
      }),
    );

    const { connect, sessionOptions, supervisor } = yield* makeNativeTestHost(false, paths);
    const { runtime, input, turn, terminal } = yield* openFixtureSession(connect, sessionOptions);
    const nativeId = providerThread.nativeThreadRef?.nativeId;
    const binding = nativeId == null ? undefined : parseNativeBindingId(nativeId);
    if (binding === undefined) throw new Error("Missing fixture binding");
    const peer = yield* connect();
    const duringProbe = yield* Effect.promise(async () => {
      await peer.request({ method: "open", body: { binding } });
      const { inspection } = await peer.request({
        method: "inspect",
        body: { binding, scope: "storage" },
      });
      expect(inspection.scheduling).toBe("paused");
      return (await supervisor.status())?.status;
    });
    const error = yield* Effect.flip(runtime.resumeThread({ providerThread }));
    expect(error).toMatchObject({
      _tag: "ProviderAdapterThreadInUseError",
      cause: { code: "resume-required" },
    });
    const afterRelease = yield* Effect.promise(() => supervisor.status());
    const idle = { phase: "idle", work: { active: 0, background: 0, parked: 0 } };
    expect([duringProbe, afterRelease?.status]).toMatchObject([idle, idle]);

    const fresh = yield* runtime.ensureThread(input);
    expect(fresh.nativeThreadRef?.nativeId).not.toBe(nativeId);
    yield* runtime.startTurn(turn(fresh));
    expect(Option.getOrThrow(yield* terminal(1))).toMatchObject({ status: "completed" });
  }).pipe(Effect.provide(NodeServices.layer)),
);

live("acknowledges a bound Stop while a sibling finishes on the same peer", () =>
  Effect.gen(function* () {
    const { connect, sessionOptions, entered, finish } = yield* makeNativeTestHost(true);
    const root = yield* openFixtureSession(connect, sessionOptions);
    const providerThread = yield* root.runtime.ensureThread(root.input);
    const first = root.turn(providerThread);
    yield* root.runtime.startTurn(first);
    yield* Effect.promise(() => entered);
    const peer = yield* connect();
    const nativeId = providerThread.nativeThreadRef?.nativeId;
    const binding = nativeId == null ? undefined : parseNativeBindingId(nativeId);
    if (binding === undefined) throw new Error("Missing fixture binding");

    const acknowledgement = yield* Effect.promise(async () => {
      const abortMarked = Promise.withResolvers<void>();
      const unlisten = peer.onFeed((frame) => {
        if (
          frame.kind === "feed" &&
          frame.binding.storageId === binding.storageId &&
          frame.body.type === "tasks" &&
          frame.body.graph.tasks.some(({ abortRequested }) => abortRequested)
        )
          abortMarked.resolve();
      });
      try {
        const deadline = new AbortController();
        using _rpcDeadline = vi
          .spyOn(AbortSignal, "timeout")
          .mockImplementationOnce(() => deadline.signal);
        const reply = peer
          .request({
            method: "abort",
            body: { binding, deliveryId: first.deliveryRequestId!, background: true },
          })
          .catch((cause: unknown) => cause);
        await abortMarked.promise;
        deadline.abort();
        return await reply;
      } finally {
        unlisten();
      }
    });
    expect(acknowledgement).toMatchObject({ method: "abort", confirmed: true });
    expect(peer.isClosed()).toBe(false);

    const sibling = yield* openFixtureSession(connect, {
      ...sessionOptions,
      threadId: ThreadId.make("stop-sibling"),
    });
    const siblingThread = yield* sibling.runtime.ensureThread(sibling.input);
    yield* sibling.runtime.startTurn(sibling.turn(siblingThread));
    expect(Option.getOrThrow(yield* sibling.terminal(1))).toMatchObject({ status: "completed" });
    expect(yield* connect()).toBe(peer);
    finish();
    expect(Option.getOrThrow(yield* root.terminal(1))).toMatchObject({ status: "interrupted" });
  }).pipe(Effect.provide(NodeServices.layer)),
);
