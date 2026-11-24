import { describe, expect, it } from "@effect/vitest";
import {
  type ApplyThreadTaskActionInputV1,
  type AuthSessionState,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import { createEnvironmentSessionAtoms, sessionDeniesScope } from "./session.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: "https://environment.example.test",
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
  target: TARGET,
};
const SESSION = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "t3_session",
  },
  scopes: ["orchestration:read"],
} satisfies AuthSessionState;

const OPERATOR = {
  ...SESSION,
  scopes: ["orchestration:read", "orchestration:operate"],
} satisfies AuthSessionState;
const REMOVE_QUEUED = {
  threadId: ThreadId.make("thread"),
  requestId: "e4aa22dd-247a-4512-87de-781c68355715",
  selection: {
    kind: "row",
    action: "removeQueued",
    locator: { kind: "run", runId: RunId.make("run") },
    expectedGeneration: "1".repeat(64),
  },
} satisfies ApplyThreadTaskActionInputV1;

const rpcSession = (): RpcSession =>
  ({
    closed: Effect.never,
    initialConfig: Effect.succeed({
      environment: { capabilities: { threadTaskActionsV1: true } },
    } as ServerConfig),
  }) as unknown as RpcSession;

const makeHarness = Effect.fn("TestSessionState.makeHarness")(function* (
  reply: (requestNumber: number) => Promise<Response>,
) {
  let requestCount = 0;
  const transport = yield* SubscriptionRef.make(Option.some(rpcSession()));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: transport,
    prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
      RpcHttp.layerRemoteHttpClient(async () => reply(++requestCount)),
      // The test's clock, so the retry wait moves with `TestClock.adjust`.
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    ),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const results = yield* Queue.unbounded<AsyncResult.AsyncResult<AuthSessionState, unknown>>();
  const atom = createEnvironmentSessionAtoms(runtime).sessionStateAtom(TARGET.environmentId);
  const unsubscribe = registry.subscribe(atom, (result) => Queue.offerUnsafe(results, result), {
    immediate: true,
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
  const nextSettled = Effect.fn("TestSessionState.nextSettled")(function* () {
    for (;;) {
      const result = yield* Queue.take(results);
      if (!result.waiting && result._tag !== "Initial") return result;
    }
  });
  return { runtime, registry, atom, transport, nextSettled };
});

const unreachable = () => Promise.reject(new TypeError("Network request failed"));

describe("environment session state", () => {
  it.effect("fetches permissions again when the connection is re-established", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) =>
        requestNumber === 1 ? unreachable() : Promise.resolve(Response.json(SESSION)),
      );
      expect((yield* harness.nextSettled())._tag).toBe("Failure");

      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));

      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: SESSION });
    }),
  );

  it.effect("rejects the prior socket's cached grant on first opening Tasks after reconnect", () =>
    Effect.gen(function* () {
      const refreshStarted = Promise.withResolvers<void>();
      const response = Promise.withResolvers<Response>();
      const { runtime, registry, atom, transport, nextSettled } = yield* makeHarness(
        (requestNumber) => {
          if (requestNumber === 1) return Promise.resolve(Response.json(OPERATOR));
          refreshStarted.resolve();
          return response.promise;
        },
      );
      expect(yield* nextSettled()).toMatchObject({ _tag: "Success", value: OPERATOR });
      yield* SubscriptionRef.set(transport, Option.none());
      yield* SubscriptionRef.set(transport, Option.some(rpcSession()));
      yield* Effect.promise(() => refreshStarted.promise);
      expect(registry.get(atom)).toMatchObject({
        _tag: "Success",
        waiting: true,
        value: OPERATOR,
      });

      const task = createCommandPermissions(
        runtime,
        ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction,
      );
      const env = TARGET.environmentId;
      const permission = task.permissionAtom(env, REMOVE_QUEUED);
      yield* AtomRegistry.mount(registry, permission);
      const caller = yield* task
        .authorize(registry, env, REMOVE_QUEUED)
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("6 seconds");
      const authorization = yield* Fiber.join(caller);
      expect({ enabled: registry.get(permission), authorization: authorization._tag }).toEqual({
        enabled: false,
        authorization: "Failure",
      });

      response.resolve(Response.json(SESSION));
      expect(yield* nextSettled()).toMatchObject({ _tag: "Success", value: SESSION });
      expect(registry.get(permission)).toBe(false);
    }),
  );

  it.effect("retries a failed permission check with backoff that restarts per connection", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) =>
        requestNumber <= 3 ? unreachable() : Promise.resolve(Response.json(SESSION)),
      );
      expect((yield* harness.nextSettled())._tag).toBe("Failure");

      yield* TestClock.adjust("2 seconds");
      expect((yield* harness.nextSettled())._tag).toBe("Failure");

      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      expect((yield* harness.nextSettled())._tag).toBe("Failure");

      yield* TestClock.adjust("2 seconds");
      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: SESSION });
    }),
  );

  // "Cannot control" must reflect the host's answer, not a lookup still pending or lost on the network.
  it.effect("denies a scope only once the host has answered without it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) => {
        if (requestNumber === 1) return Promise.resolve(Response.json(SESSION));
        if (requestNumber === 2) return unreachable();
        return Promise.resolve(new Response(null, { status: 401 }));
      });
      expect(sessionDeniesScope(AsyncResult.initial(), "orchestration:read")).toBe(false);

      const answered = yield* harness.nextSettled();
      expect(sessionDeniesScope(answered, "orchestration:read")).toBe(false);
      expect(sessionDeniesScope(answered, "orchestration:operate")).toBe(true);

      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      const networkFailure = yield* harness.nextSettled();
      expect(networkFailure._tag).toBe("Failure");
      expect(sessionDeniesScope(networkFailure, "orchestration:operate")).toBe(false);

      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      expect(sessionDeniesScope(yield* harness.nextSettled(), "orchestration:read")).toBe(true);
    }),
  );
});
