// @effect-diagnostics nodeBuiltinImport:off -- a detached native host cannot use the scoped spawner's kill finalizer.
import * as NodeChildProcess from "node:child_process";

import type { ManagedProviderHost, ProviderInstanceId } from "@t3tools/contracts";
import {
  PI_DURABLE_CONTROL_DIRECTORY,
  type PiDurableHostStatus,
  type PiDurableVersionOffer,
} from "@t3tools/contracts/piDurableHost";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  HostError,
  isHostError,
  hostSupported,
  listHostInstances,
  emptyManagedHost,
  managedHostFromStatus,
  makeHostSupervisor,
  makePiDurableHostPeer,
  PI_DURABLE_CODING_OFFER,
  type PiDurablePeer,
  V1_OFFER,
  type HostController,
  type HostLaunchHandle,
  type HostLaunchInput,
} from "@t3tools/provider-pi-durable/server";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { isPiDurableRuntimeUnavailable } from "../../../../packages/provider-pi-durable/runtime/unavailable.ts";
import { ServiceLauncherStartupContext } from "../cloud/serviceLauncherClient.ts";
import { SERVICE_UNIT_ENV } from "../cloud/serviceProtocol.ts";
import type { ShutdownDisposition } from "../cloud/updateHandoff.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeAvailability from "./PiDurableRuntimeAvailability.ts";
import type { StagedPiDurableRuntime } from "./pinnedPiDurableRuntime.ts";

type Supervisor = ReturnType<typeof makeHostSupervisor>;

// D2 will let hosts survive detach and update once a replacement server can adopt them.
const STOP_HOSTS_ON_ALL_CLEAN_SHUTDOWNS = true;

export class PiDurableHostLifecycle extends Context.Service<
  PiDurableHostLifecycle,
  {
    readonly startOrAttach: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly enabled: boolean;
      readonly offer?: PiDurableVersionOffer;
      readonly requireIdle?: boolean;
    }) => Effect.Effect<HostController | undefined, HostError>;
    readonly connectNative: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly enabled: boolean;
      readonly expectedEpoch?: string;
    }) => Effect.Effect<PiDurablePeer, HostError>;
    readonly status: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<Awaited<ReturnType<Supervisor["status"]>>, HostError>;
    readonly stop: (
      instanceId: ProviderInstanceId,
      epoch: string,
    ) => Effect.Effect<Awaited<ReturnType<Supervisor["stop"]>>, HostError>;
    readonly discover: Effect.Effect<void>;
    readonly hosts: Effect.Effect<ReadonlyMap<ProviderInstanceId, ManagedProviderHost>>;
    readonly changes: Stream.Stream<void>;
    readonly shutdown: (intent: Effect.Effect<ShutdownDisposition>) => Effect.Effect<void>;
  }
>()("t3/provider/PiDurableHostLifecycle") {}

function spawnHost(
  command: string,
  args: ReadonlyArray<string>,
  input: HostLaunchInput,
  env: NodeJS.ProcessEnv,
): HostLaunchHandle {
  const child = NodeChildProcess.spawn(command, [...args, JSON.stringify(input)], {
    cwd: input.paths.baseDir,
    env,
    detached: true,
    stdio: "ignore",
  });
  const pid = child.pid;
  const exit: HostLaunchHandle["exit"] = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: null, signal: null }));
  });
  if (pid === undefined) throw new HostError({ code: "launch-failed" });
  child.unref();
  return { pid, exit };
}

function runtimeFailure(cause: unknown, fallback: "unreachable" | "launch-failed") {
  if (isHostError(cause)) return cause;
  if (isPiDurableRuntimeUnavailable(cause)) {
    if (cause.reason === "unsupported-target")
      return new HostError({ code: "unsupported-platform" });
    return new HostError({ code: "runtime-unavailable", runtimeUnavailableReason: cause.reason });
  }
  return new HostError({ code: fallback });
}

const make = Effect.gen(function* () {
  const { paths } = yield* ProviderHost.ProviderHost;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const agentScope = yield* AgentScope;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const runtimeAvailability = yield* RuntimeAvailability.PiDurableRuntimeAvailability;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const requiresScope =
    platform === "linux" &&
    ((yield* ServiceLauncherStartupContext) !== undefined ||
      environment[SERVICE_UNIT_ENV] !== undefined);
  const env = {
    PATH: "/usr/bin:/bin",
    ...(environment.XDG_RUNTIME_DIR === undefined
      ? {}
      : { XDG_RUNTIME_DIR: environment.XDG_RUNTIME_DIR }),
  };
  const controllers = new Set<HostController>();
  const nativePeers = new Map<
    ProviderInstanceId,
    { peer: PiDurablePeer; controller: HostController }
  >();
  const ownedEpochs = new Map<ProviderInstanceId, string>();
  const nativePeerLocks = yield* KeyedLock.make<ProviderInstanceId>();
  const supervisors = new Map<ProviderInstanceId, Supervisor>();
  const monitors = yield* FiberMap.make<ProviderInstanceId, void>();
  const hosts = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ManagedProviderHost>>(new Map());
  const changes = yield* Effect.acquireRelease(PubSub.unbounded<void>(), PubSub.shutdown);
  let closing = false;
  function supervisor(instanceId: ProviderInstanceId) {
    const current = supervisors.get(instanceId);
    if (current !== undefined) return current;
    const created = makeHostSupervisor(paths, instanceId);
    supervisors.set(instanceId, created);
    return created;
  }

  const publishHost = Effect.fn("PiDurableHostLifecycle.publishHost")(function* (
    instanceId: ProviderInstanceId,
    host: ManagedProviderHost,
  ) {
    const changed = yield* Ref.modify(hosts, (current) => {
      if (Equal.equals(current.get(instanceId), host)) return [false, current];
      return [true, new Map(current).set(instanceId, host)];
    });
    if (changed) yield* PubSub.publish(changes, undefined);
  });

  const monitor = (instanceId: ProviderInstanceId, replace: boolean) =>
    FiberMap.run(
      monitors,
      instanceId,
      Stream.callback<PiDurableHostStatus | undefined, HostError>((queue) =>
        Effect.tryPromise({
          try: (signal) =>
            supervisor(instanceId).watchStatus((next) => {
              Queue.offerUnsafe(queue, next);
            }, signal),
          catch: (cause) => (isHostError(cause) ? cause : new HostError({ code: "unreachable" })),
        }).pipe(
          Effect.matchEffect({
            onSuccess: () => Queue.end(queue),
            onFailure: (cause) => Queue.fail(queue, cause),
          }),
        ),
      ).pipe(
        Stream.runForEach((next) => {
          if (next === undefined) return publishHost(instanceId, emptyManagedHost());
          const host = managedHostFromStatus(next);
          const needsRecovery =
            host.phase === "running" && ownedEpochs.get(instanceId) !== next.epoch;
          return publishHost(
            instanceId,
            needsRecovery
              ? {
                  ...host,
                  phase: "recovery-required",
                  reason: "resume-required",
                  countsKnown: false,
                }
              : host,
          );
        }),
        Effect.catch((error) =>
          Ref.get(hosts).pipe(
            Effect.flatMap((current) => {
              const previous = current.get(instanceId);
              const reason =
                error.code === "unsafe-path" ||
                error.code === "unsupported-filesystem" ||
                error.code === "socket-path-too-long" ||
                error.code === "unsupported-platform"
                  ? error.code
                  : "host-unreachable";
              return publishHost(
                instanceId,
                previous?.epoch === undefined
                  ? emptyManagedHost(reason)
                  : { ...previous, phase: "recovery-required", reason, countsKnown: false },
              );
            }),
          ),
        ),
      ),
      { onlyIfMissing: !replace },
    ).pipe(Effect.asVoid);

  const discover = Effect.fn("PiDurableHostLifecycle.discover")(function* () {
    if (
      !hostSupported ||
      !(yield* fs
        .exists(path.join(paths.stateDir, PI_DURABLE_CONTROL_DIRECTORY))
        .pipe(Effect.orElseSucceed(() => false)))
    )
      return;
    const ids = yield* Effect.try({
      try: () => listHostInstances(paths),
      catch: () => new HostError({ code: "unreachable" }),
    }).pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(ids, (id) => monitor(id, false), { discard: true });
  });

  const requireAdmissionOpen = Effect.fn("PiDurableHostLifecycle.requireAdmissionOpen")(function* (
    instanceId: ProviderInstanceId,
  ) {
    if (closing) return yield* new HostError({ code: "stopping" });
    const hold = yield* projections
      .getProviderHostQueueHold(instanceId)
      .pipe(Effect.mapError(() => new HostError({ code: "unreachable" })));
    if (hold !== undefined) return yield* new HostError({ code: "stopping" });
  });

  const launchHost = Effect.fn("PiDurableHostLifecycle.launchHost")(function* (
    staged: StagedPiDurableRuntime,
    input: HostLaunchInput,
    signal: AbortSignal,
  ) {
    if (closing || signal.aborted) return yield* new HostError({ code: "stopping" });
    const launch = yield* agentScope.wrap({
      command: staged.executable,
      args: [staged.entry],
      name: "pi-durable",
      survivesRestart: true,
      shared: true,
      env,
    });
    if (requiresScope && launch.unit === undefined) {
      return yield* new HostError({ code: "independent-scope-unavailable" });
    }
    yield* requireAdmissionOpen(input.instanceId);
    if (signal.aborted) return yield* new HostError({ code: "stopping" });
    return yield* Effect.try({
      try: () => spawnHost(launch.command, launch.args, input, env),
      catch: () => new HostError({ code: "launch-failed" }),
    });
  });

  const startOrAttach = Effect.fn("PiDurableHostLifecycle.startOrAttach")(function* ({
    instanceId,
    enabled,
    offer,
    requireIdle,
  }: Parameters<PiDurableHostLifecycle["Service"]["startOrAttach"]>[0]) {
    if (!enabled) return undefined;
    yield* requireAdmissionOpen(instanceId);
    const staged = yield* runtimeAvailability.resolve;
    if (staged === "unsupported-platform" || staged === "development-disabled") {
      return yield* new HostError({ code: staged });
    }
    if (typeof staged === "string") {
      return yield* new HostError({
        code: "runtime-unavailable",
        runtimeUnavailableReason: staged,
      });
    }
    if (!path.isAbsolute(staged.executable) || !path.isAbsolute(staged.entry)) {
      return yield* new HostError({ code: "launch-failed" });
    }
    const runLaunch = Effect.runPromiseWith(yield* Effect.context<never>());
    const ownedEpoch = ownedEpochs.get(instanceId);
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const controller = await supervisor(instanceId).startOrAttach(
          {
            enabled,
            runtime: staged.runtime,
            verifyRetainedRuntime: runtimeAvailability.verifyRetained,
            ...(offer === undefined ? {} : { offer }),
            ...(requireIdle === undefined ? {} : { requireIdle }),
            ...(ownedEpoch === undefined ? {} : { ownedEpoch }),
          },
          (input) => runLaunch(launchHost(staged, input, signal), { signal }),
        );
        if (controller === undefined) return undefined;
        if (closing || signal.aborted) {
          controller.close();
          throw new HostError({ code: "stopping" });
        }
        controllers.add(controller);
        void controller.closed.then(() => controllers.delete(controller));
        return controller;
      },
      catch: (cause) => runtimeFailure(cause, "launch-failed"),
    });
  });

  const connectNative: PiDurableHostLifecycle["Service"]["connectNative"] = Effect.fn(
    "PiDurableHostLifecycle.connectNative",
  )(
    function* ({ instanceId, enabled, expectedEpoch }) {
      if (!enabled) return yield* new HostError({ code: "stopping" });
      yield* requireAdmissionOpen(instanceId);
      const current = nativePeers.get(instanceId);
      const host = supervisor(instanceId);
      if (current !== undefined && !current.peer.isClosed()) {
        if (expectedEpoch !== undefined) {
          if (expectedEpoch === current.peer.epoch) return current.peer;
          return yield* new HostError({ code: "stale-epoch" });
        }
        if (current.controller.admission === "open") return current.peer;
        yield* Effect.tryPromise({
          try: async () => {
            const found = await host.status();
            if (found?.status.epoch !== current.peer.epoch)
              throw new HostError({ code: "stale-epoch" });
            if (found.status.phase === "running") throw new HostError({ code: "resume-required" });
            if (found.status.phase !== "idle") throw new HostError({ code: "stopping" });
            await current.controller.detach();
          },
          catch: (cause) => (isHostError(cause) ? cause : new HostError({ code: "unreachable" })),
        });
      }
      const offer = PI_DURABLE_CODING_OFFER;
      const controller =
        expectedEpoch === undefined
          ? yield* startOrAttach({ instanceId, enabled, offer, requireIdle: true })
          : yield* Effect.tryPromise({
              try: () =>
                host.attachExisting(
                  runtimeAvailability.verifyRetained,
                  offer,
                  expectedEpoch,
                  ownedEpochs.get(instanceId) === expectedEpoch ? "current" : "existing-work",
                ),
              catch: (cause) => runtimeFailure(cause, "unreachable"),
            });
      if (controller === undefined) return yield* new HostError({ code: "unreachable" });
      if (closing) {
        controller.close();
        return yield* new HostError({ code: "stopping" });
      }
      const peer = yield* Effect.try({
        try: () => makePiDurableHostPeer(controller),
        catch: (cause) =>
          isHostError(cause) ? cause : new HostError({ code: "incompatible-data" }),
      });
      controllers.add(controller);
      if (controller.admission === "open") ownedEpochs.set(instanceId, peer.epoch);
      nativePeers.set(instanceId, { peer, controller });
      void peer.closed.then(() => {
        controllers.delete(controller);
        if (nativePeers.get(instanceId)?.peer === peer) nativePeers.delete(instanceId);
      });
      yield* monitor(instanceId, true);
      return peer;
    },
    (operation, input) => nativePeerLocks.withLock(input.instanceId, operation),
  );

  const status = Effect.fn("PiDurableHostLifecycle.status")((instanceId: ProviderInstanceId) =>
    Effect.tryPromise({
      try: () => supervisor(instanceId).status(),
      catch: (cause) => (isHostError(cause) ? cause : new HostError({ code: "unreachable" })),
    }),
  );

  const stop = Effect.fn("PiDurableHostLifecycle.stop")(function* (
    instanceId: ProviderInstanceId,
    epoch: string,
  ) {
    yield* monitor(instanceId, false);
    return yield* Effect.tryPromise({
      try: () => supervisor(instanceId).stop(epoch),
      catch: (cause) => (isHostError(cause) ? cause : new HostError({ code: "unreachable" })),
    });
  });

  const shutdown: PiDurableHostLifecycle["Service"]["shutdown"] = Effect.fn(
    "PiDurableHostLifecycle.shutdown",
  )(
    function* (intent) {
      if (closing) return;
      closing = true;
      if (!hostSupported) return;
      const hasState = yield* fs
        .exists(path.join(paths.stateDir, PI_DURABLE_CONTROL_DIRECTORY))
        .pipe(Effect.orElseSucceed(() => false));
      if (!hasState) return;
      const disposition = yield* intent;
      if (disposition !== "quit" && !STOP_HOSTS_ON_ALL_CLEAN_SHUTDOWNS) return;
      yield* Effect.tryPromise({
        try: async () => {
          const deadline = AbortSignal.timeout(4000);
          const ids = listHostInstances(paths);
          const results = await Promise.allSettled(
            ids.map(async (instanceId) => {
              const host = supervisor(instanceId);
              const found = await host.status(V1_OFFER, deadline);
              if (found) await host.stop(found.status.epoch, V1_OFFER, deadline);
            }),
          );
          return results.filter((result) => result.status === "rejected").length;
        },
        catch: () => new HostError({ code: "unreachable" }),
      }).pipe(
        Effect.tap((failures) =>
          failures > 0
            ? Effect.logWarning("Pi Durable hosts did not acknowledge shutdown", { failures })
            : Effect.void,
        ),
        Effect.catch(() => Effect.logWarning("Pi Durable host discovery failed during shutdown")),
      );
    },
    Effect.ensuring(
      Effect.sync(() => {
        for (const controller of controllers) controller.close();
        controllers.clear();
      }),
    ),
  );

  yield* Effect.addFinalizer(() => shutdown(Effect.succeed("detach")));
  return PiDurableHostLifecycle.of({
    startOrAttach,
    connectNative,
    status,
    stop,
    shutdown,
    discover: discover(),
    hosts: Ref.get(hosts),
    changes: Stream.fromPubSub(changes),
  });
});

export const layer = Layer.effect(PiDurableHostLifecycle, make).pipe(
  Layer.provide(ProjectionStore.layer),
);

export const layerWithRuntime = layer.pipe(Layer.provideMerge(RuntimeAvailability.layer));
