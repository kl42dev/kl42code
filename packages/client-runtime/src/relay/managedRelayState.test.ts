import { EnvironmentId } from "@t3tools/contracts";
import {
  RelayAuthInvalidError,
  type RelayClientDeviceRecord,
  type RelayClientEnvironmentRecord,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, vi } from "vite-plus/test";

import { createCloudAccountService, type CloudAccountSource } from "./cloudAccountService.ts";
import * as ManagedRelay from "./managedRelay.ts";
import {
  createManagedRelayQueryManager,
  createManagedRelaySession,
  deregisterManagedRelayEnvironment,
  hostedManagedRelaySessionAtom,
  hostedManagedRelaySessionReadyAtom,
  ManagedRelaySessionError,
  managedRelaySessionAtom,
  setManagedRelaySession,
  withConnectRegistry,
} from "./managedRelayState.ts";

let registry = AtomRegistry.make();

const environment = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Main environment",
  endpoint: {
    httpBaseUrl: "https://environment.example.test",
    wsBaseUrl: "wss://environment.example.test",
    providerKind: "cloudflare_tunnel",
  },
  linkedAt: "2026-06-01T00:00:00.000Z",
} satisfies RelayClientEnvironmentRecord;

const device = {
  deviceId: "device-1",
  label: "Julius iPhone",
  platform: "ios",
  iosMajorVersion: 18,
  appVersion: null,
  notifications: {
    enabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
  liveActivities: {
    enabled: true,
  },
  updatedAt: "2026-06-01T00:00:00.000Z",
} satisfies RelayClientDeviceRecord;

function resetRegistry() {
  registry.dispose();
  registry = AtomRegistry.make();
}

function createClient(overrides?: Partial<ManagedRelay.ManagedRelayClient["Service"]>) {
  return ManagedRelay.ManagedRelayClient.of({
    relayUrl: "https://relay.example.test",
    listEnvironments: () => Effect.succeed([environment]),
    listDevices: () => Effect.succeed([device]),
    createEnvironmentLinkChallenge: () => Effect.die("unused"),
    linkEnvironment: () => Effect.die("unused"),
    unlinkEnvironment: () => Effect.die("unused"),
    getT3ChatLink: () => Effect.die("unused"),
    createT3ChatLinkRequest: () => Effect.die("unused"),
    unlinkT3Chat: () => Effect.die("unused"),
    getEnvironmentStatus: () =>
      Effect.succeed({
        environmentId: environment.environmentId,
        endpoint: environment.endpoint,
        status: "online",
        checkedAt: "2026-06-01T00:00:00.000Z",
      }),
    connectEnvironment: () => Effect.die("unused"),
    registerDevice: () => Effect.die("unused"),
    unregisterDevice: () => Effect.die("unused"),
    registerLiveActivity: () => Effect.die("unused"),
    getAgentActivitySnapshot: () => Effect.die("unused"),
    resetTokenCache: Effect.void,
    ...overrides,
  });
}

function setSession() {
  setManagedRelaySession(registry, {
    accountId: "account-1",
    readClerkToken: () => Promise.resolve("clerk-token"),
  });
}

function clerkToken(expiresAtSeconds: number): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  return `${encode({ alg: "RS256" })}.${encode({ exp: expiresAtSeconds })}.c2lnbmF0dXJl`;
}

function hostedProvider(
  prepare?: () => Promise<void>,
  cleanUp: () => Promise<void> = async () => {},
) {
  let emit: Parameters<CloudAccountSource["addListener"]>[0] | undefined;
  const source: CloudAccountSource = {
    addListener(listener) {
      emit = listener;
      return () => {
        emit = undefined;
      };
    },
  };
  const activated = Promise.withResolvers<string>();
  const service = createCloudAccountService<CloudAccountSource>({
    deactivate: () => setManagedRelaySession(registry, null),
    settleWithoutSession: () => setManagedRelaySession(registry, "settled"),
    detach: () => setManagedRelaySession(registry, null, { settled: false }),
    cleanUp,
    ...(prepare && { prepare }),
    activate: ({ accountId }) => {
      setManagedRelaySession(registry, { accountId, readClerkToken: async () => null });
      activated.resolve(accountId);
    },
  });
  return {
    service,
    attach: () => service.attach(source),
    publish: (id: string | null, client = "client_1") =>
      emit?.({ client: { id: client }, user: id ? { id } : null }),
    activated: activated.promise,
  };
}

describe("createManagedRelayQueryManager", () => {
  afterEach(resetRegistry);

  it("distinguishes an unobserved hosted account from a settled sign-out", () => {
    expect(registry.get(hostedManagedRelaySessionReadyAtom)).toBe(false);
    const installed = createManagedRelaySession({
      accountId: "account-1",
      readClerkToken: async () => null,
    });
    registry.set(managedRelaySessionAtom, installed);
    setManagedRelaySession(registry, "settled");
    expect(registry.get(hostedManagedRelaySessionReadyAtom)).toBe(true);
    expect(registry.get(hostedManagedRelaySessionAtom)).toBe(installed);
    setManagedRelaySession(registry, null);
    expect(registry.get(hostedManagedRelaySessionReadyAtom)).toBe(true);
    expect(registry.get(hostedManagedRelaySessionAtom)).toBeNull();
  });

  it("waits for the hosted provider to answer after a Strict Mode detach and reattach", async () => {
    const hosted = hostedProvider();
    hosted.attach()();
    const detach = hosted.attach();
    expect(hosted.service.getState()).toEqual({ _tag: "Unobserved" });
    expect(registry.get(hostedManagedRelaySessionReadyAtom)).toBe(false);
    expect(registry.get(managedRelaySessionAtom)).toBeNull();

    hosted.publish("account-1");
    await expect(hosted.activated).resolves.toBe("account-1");
    expect(registry.get(hostedManagedRelaySessionReadyAtom)).toBe(true);
    expect(registry.get(hostedManagedRelaySessionAtom)?.accountId).toBe("account-1");
    detach();
    expect(registry.get(hostedManagedRelaySessionReadyAtom)).toBe(false);
    expect(registry.get(managedRelaySessionAtom)).toBeNull();
  });

  it("ignores an offline placeholder and settles a failed first hosted activation", async () => {
    const failed = Promise.withResolvers<void>();
    const switching = Promise.withResolvers<void>();
    let fail = true;
    const hosted = hostedProvider(
      async () => {
        if (fail) {
          queueMicrotask(failed.resolve);
          throw new Error("account preparation failed");
        }
      },
      () => switching.promise,
    );
    const detach = hosted.attach();
    hosted.publish(null, "client_init");
    expect(hosted.service.getState()).toEqual({ _tag: "Unobserved" });
    expect(registry.get(hostedManagedRelaySessionReadyAtom)).toBe(false);

    hosted.publish("account-1");
    await failed.promise;
    expect(hosted.service.getState()._tag).toBe("Failed");
    expect(registry.get(hostedManagedRelaySessionReadyAtom)).toBe(true);
    expect(registry.get(managedRelaySessionAtom)).toBeNull();

    fail = false;
    hosted.publish("account-1");
    await hosted.activated;
    expect(registry.get(hostedManagedRelaySessionAtom)?.accountId).toBe("account-1");
    hosted.publish("account-2");
    expect(hosted.service.getState()).toEqual({ _tag: "Activating", accountId: "account-2" });
    expect(registry.get(hostedManagedRelaySessionReadyAtom)).toBe(true);
    expect(registry.get(managedRelaySessionAtom)).toBeNull();
    const active = Promise.withResolvers<void>();
    const stop = registry.subscribe(hostedManagedRelaySessionAtom, (session) => {
      if (session?.accountId === "account-2") active.resolve();
    });
    switching.resolve();
    await active.promise;
    expect(registry.get(hostedManagedRelaySessionReadyAtom)).toBe(true);
    stop();
    detach();
  });

  it.effect("logs a failed device listing once however many readers mount it", () =>
    Effect.gen(function* () {
      const logs: Array<unknown> = [];
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(
            ManagedRelay.ManagedRelayClient,
            createClient({
              listDevices: () =>
                Effect.fail(
                  new ManagedRelay.ManagedRelayRequestFailedError({
                    action: "list relay client devices",
                    cause: new Error("relay down"),
                  }),
                ),
            }),
          ),
          Logger.layer([Logger.make(({ message }) => logs.push(message))], {
            mergeWithExisting: false,
          }),
        ),
      );
      const manager = createManagedRelayQueryManager(runtime);
      setSession();
      const atom = manager.devicesAtom("account-1");

      const failed = Promise.withResolvers<void>();
      const readers = [0, 1].map(() =>
        registry.subscribe(
          atom,
          (result) => {
            if (result._tag === "Failure") failed.resolve();
          },
          { immediate: true },
        ),
      );
      yield* Effect.promise(() => failed.promise);
      for (const unsubscribe of readers) unsubscribe();

      expect(logs).toEqual([["[t3-cloud] Relay device listing failed"]]);
    }),
  );

  it.effect("rejects deregistration after the account changes", () =>
    Effect.gen(function* () {
      const unlinkEnvironment = vi.fn(() => Effect.succeed({ ok: true }));
      setSession();

      const error = yield* deregisterManagedRelayEnvironment(registry, {
        accountId: "previous-account",
        environmentId: environment.environmentId,
      }).pipe(
        Effect.provideService(ManagedRelay.ManagedRelayClient, createClient({ unlinkEnvironment })),
        Effect.flip,
      );

      expect(error).toBeInstanceOf(ManagedRelaySessionError);
      expect(unlinkEnvironment).not.toHaveBeenCalled();
    }),
  );

  it.effect("discards registry data returned after changing Connect accounts", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const client = createClient({
        registry: {} as NonNullable<ManagedRelay.ManagedRelayClient["Service"]["registry"]>,
      });
      setSession();
      const result = yield* withConnectRegistry(registry, "account-1", (_api, headers) =>
        Effect.gen(function* () {
          expect(headers.authorization).toBe("Bearer clerk-token");
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(proceed);
          return "previous account package metadata";
        }),
      ).pipe(
        Effect.provideService(ManagedRelay.ManagedRelayClient, client),
        Effect.result,
        Effect.forkChild,
      );
      yield* Deferred.await(entered);
      setManagedRelaySession(registry, {
        accountId: "account-2",
        readClerkToken: () => Promise.resolve("second-credential"),
      });
      yield* Deferred.succeed(proceed, undefined);
      expect(yield* Fiber.join(result)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ManagedRelaySessionError" },
      });
    }),
  );

  it.effect("only submits the WS Connect token to its issuing relay", () =>
    Effect.gen(function* () {
      const client = createClient({
        registry: {} as NonNullable<ManagedRelay.ManagedRelayClient["Service"]["registry"]>,
      });
      registry.set(managedRelaySessionAtom, {
        kind: "ws-connect",
        accountId: "account-1",
        registryOrigin: "https://relay.example.test",
        readAccessToken: () => Effect.succeed("opaque-token"),
        onUnauthorized: () => registry.set(managedRelaySessionAtom, null),
      });

      expect(registry.get(hostedManagedRelaySessionAtom)).toBeNull();
      const wrongRelay = { ...client, relayUrl: "https://other.example.test" };
      const request = vi.fn(() => Effect.void);
      const mismatch = yield* withConnectRegistry(registry, "account-1", request).pipe(
        Effect.provideService(ManagedRelay.ManagedRelayClient, wrongRelay),
        Effect.result,
      );
      expect(mismatch._tag).toBe("Failure");
      expect(request).not.toHaveBeenCalled();
      const error = yield* withConnectRegistry(registry, "account-1", (_api, headers) => {
        expect(headers.authorization).toBe("Bearer opaque-token");
        return Effect.fail(
          new RelayAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_bearer",
            traceId: "test-trace",
          }),
        );
      }).pipe(Effect.provideService(ManagedRelay.ManagedRelayClient, client), Effect.flip);

      expect(error).toBeInstanceOf(RelayAuthInvalidError);
      expect(registry.get(managedRelaySessionAtom)).toBeNull();
    }),
  );

  it.effect("deduplicates concurrent Clerk token reads and reuses the token until JWT expiry", () =>
    Effect.gen(function* () {
      const token = clerkToken(4_102_444_800);
      let resolveToken!: (value: string) => void;
      const readClerkToken = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveToken = resolve;
          }),
      );
      const session = createManagedRelaySession({
        accountId: "account-1",
        readClerkToken,
      });

      const readsFiber = yield* Effect.all([session.readClerkToken(), session.readClerkToken()], {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      expect(readClerkToken).toHaveBeenCalledTimes(1);

      resolveToken(token);
      expect(yield* Fiber.join(readsFiber)).toEqual([token, token]);
      expect(yield* session.readClerkToken()).toBe(token);
      expect(readClerkToken).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("replaces a Clerk token read that has not answered after 4 seconds", () =>
    Effect.gen(function* () {
      const token = clerkToken(4_102_444_800);
      const readClerkToken = vi
        .fn<() => Promise<string | null>>()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValue(token);
      const session = createManagedRelaySession({ accountId: "account-1", readClerkToken });

      const readsFiber = yield* Effect.all([session.readClerkToken(), session.readClerkToken()], {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("3999 millis");
      expect(readClerkToken).toHaveBeenCalledTimes(1);

      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(readsFiber)).toEqual([token, token]);
      expect(readClerkToken).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect("fails a Clerk token read that never answers after three tries", () =>
    Effect.gen(function* () {
      const readClerkToken = vi.fn(() => new Promise<string | null>(() => {}));
      const session = createManagedRelaySession({ accountId: "account-1", readClerkToken });

      const readFiber = yield* session.readClerkToken().pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("12 seconds");

      expect((yield* Fiber.join(readFiber)).message).toBe(
        "Timed out obtaining the T3 Connect session token.",
      );
      expect(readClerkToken).toHaveBeenCalledTimes(3);
    }),
  );

  it.effect("updates the token provider without replacing a same-account session", () =>
    Effect.gen(function* () {
      const firstRead = vi.fn(() => Promise.resolve<string | null>(null));
      setManagedRelaySession(registry, {
        accountId: "account-1",
        readClerkToken: firstRead,
      });
      const firstSession = registry.get(hostedManagedRelaySessionAtom);
      expect(firstSession).not.toBeNull();
      expect(yield* firstSession!.readClerkToken()).toBeNull();

      const secondRead = vi.fn(() => Promise.resolve<string | null>("refreshed-token"));
      setManagedRelaySession(registry, {
        accountId: "account-1",
        readClerkToken: secondRead,
      });

      expect(registry.get(managedRelaySessionAtom)).toBe(firstSession);
      expect(yield* firstSession!.readClerkToken()).toBe("refreshed-token");
      expect(firstRead).toHaveBeenCalledTimes(1);
      expect(secondRead).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("does not pin a refreshed session to an older pending token read", () =>
    Effect.gen(function* () {
      let resolveFirst!: (token: string) => void;
      setManagedRelaySession(registry, {
        accountId: "account-1",
        readClerkToken: () =>
          new Promise<string>((resolve) => {
            resolveFirst = resolve;
          }),
      });
      const session = registry.get(hostedManagedRelaySessionAtom);
      const firstRead = yield* session!.readClerkToken().pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      setManagedRelaySession(registry, {
        accountId: "account-1",
        readClerkToken: () => Promise.resolve("refreshed-token"),
      });

      expect(yield* session!.readClerkToken()).toBe("refreshed-token");
      resolveFirst("older-token");
      expect(yield* Fiber.join(firstRead)).toBe("older-token");
    }),
  );
});
