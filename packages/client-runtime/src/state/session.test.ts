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
import { TEAM_HOST_PERMISSIONS, TeamHostEnrollmentId } from "@t3tools/contracts/teamHostAccess";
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
import { teamHostPrepared, teamHostTarget } from "../connection/teamHostTestFixtures.ts";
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
const TEAM_PREPARED = teamHostPrepared(
  teamHostTarget({ environmentId: TARGET.environmentId, profile: "viewer" }),
);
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
      auth: SESSION.auth,
      environment: { capabilities: { threadTaskActionsV1: true } },
    } as unknown as ServerConfig),
  }) as unknown as RpcSession;

const makeHarness = Effect.fn("TestSessionState.makeHarness")(function* (
  reply: (requestNumber: number) => Promise<Response>,
  prepared: PreparedConnection = PREPARED,
) {
  let requestCount = 0;
  const transport = yield* SubscriptionRef.make(Option.some(rpcSession()));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: prepared.target,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: transport,
    prepared: yield* SubscriptionRef.make(Option.some(prepared)),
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
  const mountTasks = Effect.fn("TestSessionState.mountTasks")(function* () {
    const permissions = createCommandPermissions(
      runtime,
      ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction,
    );
    const env = TARGET.environmentId;
    const permission = permissions.permissionAtom(env, REMOVE_QUEUED);
    yield* AtomRegistry.mount(registry, permission);
    return { permission, authorize: permissions.authorize(registry, env, REMOVE_QUEUED) };
  });
  return { registry, atom, transport, nextSettled, mountTasks };
});

const unreachable = () => Promise.reject(new TypeError("Network request failed"));

describe("environment session state", () => {
  it.effect("reads a shared environment's session from its lease without asking the host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(() => {
        throw new Error("The host refuses this endpoint for a team.");
      }, TEAM_PREPARED);
      const { permission, authorize } = yield* harness.mountTasks();
      expect(yield* harness.nextSettled()).toMatchObject({
        _tag: "Success",
        value: {
          auth: SESSION.auth,
          permissions: TEAM_HOST_PERMISSIONS.viewer,
          teamHost: { profile: "viewer", teamId: "team" },
        },
      });
      expect((yield* authorize.pipe(Effect.flip))._tag).toBe("EnvironmentAuthorizationError");
      expect(harness.registry.get(permission)).toBe(false);
    }),
  );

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
      const { registry, atom, transport, nextSettled, mountTasks } = yield* makeHarness(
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

      const { permission, authorize } = yield* mountTasks();
      const caller = yield* authorize.pipe(
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      );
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

  it.effect("keeps the live socket's Tasks grant after a transient HTTP refresh failure", () =>
    Effect.gen(function* () {
      const refreshStarted = Promise.withResolvers<void>();
      const response = Promise.withResolvers<Response>();
      const { registry, atom, nextSettled, mountTasks } = yield* makeHarness((requestNumber) => {
        if (requestNumber === 1) return Promise.resolve(Response.json(OPERATOR));
        refreshStarted.resolve();
        return response.promise;
      });
      expect(yield* nextSettled()).toMatchObject({ _tag: "Success", value: OPERATOR });
      const { permission, authorize } = yield* mountTasks();
      yield* authorize;
      expect(registry.get(permission)).toBe(true);

      registry.refresh(atom);
      yield* Effect.promise(() => refreshStarted.promise);
      expect(registry.get(permission)).toBe(true);
      yield* authorize;

      response.reject(new TypeError("Network request failed"));
      const result = yield* nextSettled();
      expect(result._tag).toBe("Failure");
      expect(sessionDeniesScope(result, "orchestration:operate")).toBe(false);
      const authorization = yield* authorize.pipe(Effect.isSuccess);
      expect({ enabled: registry.get(permission), authorization }).toEqual({
        enabled: true,
        authorization: true,
      });
    }),
  );

  it.effect.each([
    {
      revocation: "a credential rejection",
      reply: () => new Response(null, { status: 401 }),
      resultTag: "Failure",
    },
    {
      revocation: "an ended session",
      reply: () => Response.json({ ...OPERATOR, authenticated: false }),
      resultTag: "Success",
    },
    {
      revocation: "loss of the operate scope",
      reply: () => Response.json(SESSION),
      resultTag: "Success",
    },
    {
      revocation: "a viewer downgrade with the same scopes",
      reply: () =>
        Response.json({
          ...OPERATOR,
          teamHost: { enrollmentId: TeamHostEnrollmentId.make("team"), profile: "viewer" },
        } satisfies AuthSessionState),
      resultTag: "Success",
    },
  ])(
    "does not restore the Tasks grant after $revocation and a failed retry",
    ({ reply, resultTag }) =>
      Effect.gen(function* () {
        const retryStarted = Promise.withResolvers<void>();
        const retry = Promise.withResolvers<Response>();
        const { registry, atom, nextSettled, mountTasks } = yield* makeHarness((requestNumber) => {
          if (requestNumber === 2) return Promise.resolve(reply());
          if (requestNumber === 3) {
            retryStarted.resolve();
            return retry.promise;
          }
          return Promise.resolve(Response.json(OPERATOR));
        });
        expect(yield* nextSettled()).toMatchObject({ _tag: "Success", value: OPERATOR });
        const { permission, authorize } = yield* mountTasks();
        yield* authorize;
        expect(registry.get(permission)).toBe(true);

        registry.refresh(atom);
        expect((yield* nextSettled())._tag).toBe(resultTag);
        expect(registry.get(permission)).toBe(false);
        expect(yield* authorize.pipe(Effect.isSuccess)).toBe(false);

        if (resultTag === "Failure") {
          yield* TestClock.adjust("2 seconds");
        } else {
          registry.refresh(atom);
        }
        yield* Effect.promise(() => retryStarted.promise);
        expect(registry.get(permission)).toBe(false);
        expect(yield* authorize.pipe(Effect.isSuccess)).toBe(false);

        retry.reject(new TypeError("Network request failed"));
        expect((yield* nextSettled())._tag).toBe("Failure");
        expect(registry.get(permission)).toBe(false);
        expect(yield* authorize.pipe(Effect.isSuccess)).toBe(false);

        registry.refresh(atom);
        expect(yield* nextSettled()).toMatchObject({ _tag: "Success", value: OPERATOR });
        yield* authorize;
        expect(registry.get(permission)).toBe(true);
      }),
  );

  it.effect(
    "clears the Tasks grant on disconnect and failed lookup on the replacement socket",
    () =>
      Effect.gen(function* () {
        const { registry, transport, nextSettled, mountTasks } = yield* makeHarness(
          (requestNumber) =>
            requestNumber === 1 ? Promise.resolve(Response.json(OPERATOR)) : unreachable(),
        );
        expect(yield* nextSettled()).toMatchObject({ _tag: "Success", value: OPERATOR });
        const { permission, authorize } = yield* mountTasks();
        yield* authorize;
        expect(registry.get(permission)).toBe(true);

        yield* SubscriptionRef.set(transport, Option.none());
        const disabled = yield* AtomRegistry.toStream(registry, permission).pipe(
          Stream.filter((enabled) => !enabled),
          Stream.runHead,
        );
        expect(disabled).toEqual(Option.some(false));
        expect(yield* authorize.pipe(Effect.isSuccess)).toBe(false);

        yield* SubscriptionRef.set(transport, Option.some(rpcSession()));
        expect((yield* nextSettled())._tag).toBe("Failure");
        expect(registry.get(permission)).toBe(false);
        expect(yield* authorize.pipe(Effect.isSuccess)).toBe(false);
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
