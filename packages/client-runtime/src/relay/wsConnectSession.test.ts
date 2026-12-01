import { describe, expect, it } from "@effect/vitest";
import type { WsConnectSessionLoadResult } from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import { managedRelaySessionAtom } from "./managedRelayState.ts";
import { WsConnectRequestError } from "./wsConnectHttp.ts";
import { wsConnectSettingsIssue } from "./wsConnectSettings.ts";
import { wsConnectIssueText } from "./wsConnectSettingsLabels.ts";
import {
  createWsConnectSessionController,
  type WsConnectSessionStorage,
  wsConnectAccountAtom,
  wsConnectInstallationAdminAtom,
  wsConnectOriginAtom,
  wsConnectSessionLoadingAtom,
  wsConnectSettingsCapabilitiesAtom,
  wsConnectSettingsSessionAtom,
} from "./wsConnectSession.ts";

const origin = "https://connect.example.test";
const admin = {
  userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
  username: "admin",
  role: "admin",
} as const;
const member = {
  userId: "c2c6cb77-1aad-4e71-93f3-879d4c247ac6",
  username: "member",
  role: "member",
} as const;
const expiresAt = "2030-01-01T00:10:00.000Z";
const firstToken = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const secondToken = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg";
const credentials = { username: "admin", password: "fixture-password 🔒 " };

function fixture(storage?: WsConnectSessionStorage) {
  const registry = AtomRegistry.make();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const controller = createWsConnectSessionController({ origin, registry, fetch, storage });
  return {
    registry,
    fetch,
    controller,
    state: () => registry.get(wsConnectAccountAtom),
    relaySession: () => registry.get(managedRelaySessionAtom),
  };
}

function auth(account: typeof admin | typeof member, accessToken: string) {
  return Response.json({ account, accessToken, expiresAt });
}

function error(status: number) {
  return Response.json({ code: "untrusted", message: "echoed request" }, { status });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2030-01-01T00:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

describe("WS Connect account session", () => {
  it("reports startup as pending through address and saved session loading", async () => {
    const registry = AtomRegistry.make();
    const saved = Promise.withResolvers<WsConnectSessionLoadResult>();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const load = vi.fn(() => saved.promise);
    const controller = createWsConnectSessionController({
      registry,
      fetch,
      storage: {
        load,
        save: async () => "saved",
        clear: async () => "saved",
      },
    });
    expect(registry.get(wsConnectSessionLoadingAtom)).toBe(true);
    await controller.setOrigin(origin);
    expect(load).toHaveBeenCalledOnce();
    const restoring = controller.refreshSession();
    expect(registry.get(wsConnectSessionLoadingAtom)).toBe(true);
    saved.resolve({ status: "ready", token: null });
    await restoring;
    expect(registry.get(wsConnectSessionLoadingAtom)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    registry.dispose();
  });

  it("joins startup verification even if it answered before the first host refresh", async () => {
    const registry = AtomRegistry.make();
    const load = vi.fn(async () => ({ status: "ready" as const, token: firstToken }));
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ account: admin, expiresAt }));
    const controller = createWsConnectSessionController({
      registry,
      fetch,
      storage: {
        load,
        save: async () => "saved",
        clear: async () => "saved",
      },
    });
    const settled = Promise.withResolvers<void>();
    const stop = registry.subscribe(wsConnectSessionLoadingAtom, (loading) => {
      if (!loading) settled.resolve();
    });
    await controller.setOrigin(origin);
    expect(load).toHaveBeenCalledOnce();
    await settled.promise;
    await controller.refreshSession();
    expect(fetch).toHaveBeenCalledOnce();
    expect(registry.get(wsConnectAccountAtom).account).toEqual(admin);
    stop();
    registry.dispose();
  });

  it("publishes the first relay origin with settled readiness when storage is absent", async () => {
    const registry = AtomRegistry.make();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const controller = createWsConnectSessionController({ registry, fetch });
    const startup = Atom.make((get) => ({
      origin: get(wsConnectOriginAtom),
      loading: get(wsConnectSessionLoadingAtom),
    }));
    const publish = vi.fn();
    const stop = registry.subscribe(startup, publish);
    await controller.setOrigin(origin);

    expect(publish.mock.calls).toEqual([[{ origin, loading: false }]]);
    expect(fetch).not.toHaveBeenCalled();
    stop();
    registry.dispose();
  });

  it("keeps the sign-in wait duration and allows sign-in after it ends", async () => {
    const { controller, fetch, state } = fixture();
    fetch
      .mockResolvedValueOnce(
        Response.json({ code: "rate_limited" }, { status: 429, headers: { "retry-after": "42" } }),
      )
      .mockResolvedValueOnce(auth(admin, firstToken));

    await controller.signIn(credentials);
    expect(state()).toMatchObject({ error: "rateLimited", retryAfterSeconds: 42 });
    await controller.signIn(credentials);
    expect(fetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(42_000);
    expect(state()).toMatchObject({ error: null, retryAfterSeconds: null });
    await controller.signIn(credentials);
    expect(state().account).toEqual(admin);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.effect("ends the old account before activating a different relay", () =>
    Effect.gen(function* () {
      const next = "https://next.example.test";
      const pendingUsers = Promise.withResolvers<Response>();
      const oldLogout = Promise.withResolvers<Response>();
      const { controller, fetch, state, registry, relaySession } = fixture();
      fetch
        .mockResolvedValueOnce(auth(admin, firstToken))
        .mockReturnValueOnce(pendingUsers.promise)
        .mockReturnValueOnce(oldLogout.promise)
        .mockResolvedValueOnce(auth(member, secondToken));

      yield* Effect.promise(() => controller.signIn(credentials));
      const oldSession = relaySession();
      const listing = controller.listUsers();
      yield* Effect.promise(() => controller.setOrigin(`${next}/`));

      expect(registry.get(wsConnectOriginAtom)).toBe(next);
      expect(state()).toMatchObject({ account: null, pending: null, users: null });
      expect(relaySession()).toBeNull();
      if (oldSession?.kind === "ws-connect") {
        expect(yield* oldSession.readAccessToken()).toBeNull();
      }
      yield* Effect.promise(controller.refreshSession);
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
        `${origin}/v1/ws-connect/auth/login`,
        `${origin}/v1/ws-connect/admin/users`,
        `${origin}/v1/ws-connect/auth/logout`,
      ]);

      yield* Effect.promise(() => controller.signIn({ ...credentials, username: member.username }));
      pendingUsers.resolve(Response.json({ users: [{ ...admin, enabled: true }] }));
      oldLogout.resolve(error(503));
      yield* Effect.promise(() => listing);
      expect(state()).toMatchObject({ account: member, users: null, error: null });
      expect(relaySession()).toMatchObject({ registryOrigin: next });
      const [url, request] = fetch.mock.calls[3]!;
      expect(String(url)).toBe(`${next}/v1/ws-connect/auth/login`);
      expect(new Headers(request?.headers).has("authorization")).toBe(false);
    }),
  );

  it("discards a pending saved sign-in before saving a session for the new relay", async () => {
    const next = "https://next.example.test";
    const loading = Promise.withResolvers<WsConnectSessionLoadResult>();
    const loadStarted = Promise.withResolvers<void>();
    const storageOperations: string[] = [];
    const { controller, fetch, relaySession } = fixture({
      load: (relayOrigin) => {
        storageOperations.push(`load ${relayOrigin}`);
        loadStarted.resolve();
        return loading.promise;
      },
      forget: async () => {
        storageOperations.push("forget");
        return "saved";
      },
      save: async (relayOrigin) => {
        storageOperations.push(`save ${relayOrigin}`);
        return "saved";
      },
      clear: async () => "saved",
    });
    const restore = controller.refreshSession();
    await loadStarted.promise;
    const changed = controller.setOrigin(next);
    fetch.mockResolvedValueOnce(auth(member, secondToken));
    const login = controller.signIn(credentials);
    loading.resolve({ status: "ready", token: firstToken });
    await Promise.all([restore, changed, login]);

    expect(storageOperations).toEqual([`load ${origin}`, "forget", `save ${next}`]);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      `${next}/v1/ws-connect/auth/login`,
    ]);
    expect(relaySession()).toMatchObject({ registryOrigin: next });
  });

  it.effect(
    "posts only the supplied credentials and publishes the opaque session with a stable account ID",
    () =>
      Effect.gen(function* () {
        const { controller, fetch, state, relaySession } = fixture();
        fetch.mockResolvedValueOnce(auth(admin, firstToken));

        yield* Effect.promise(() => controller.signIn(credentials));

        expect(fetch).toHaveBeenCalledWith(`${origin}/v1/ws-connect/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(credentials),
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          signal: expect.any(AbortSignal),
        });
        expect(state()).toMatchObject({ account: admin, users: null });
        expect(JSON.stringify(state())).not.toContain(firstToken);
        const relay = relaySession();
        expect(relay).toMatchObject({
          accountId: admin.userId,
          registryOrigin: origin,
          registryRole: "admin",
        });
        expect(
          yield* relay?.kind === "ws-connect" ? relay.readAccessToken() : Effect.succeed(null),
        ).toBe(firstToken);
      }),
  );

  it("redacts malformed replies and distinguishes rejected credentials from request failures", async () => {
    const { controller, fetch, state } = fixture();
    fetch
      .mockResolvedValueOnce(error(401))
      .mockResolvedValueOnce(Response.json({ password: credentials.password }))
      .mockRejectedValueOnce(new Error(credentials.password));

    await controller.signIn(credentials);
    expect(state()).toMatchObject({ error: "invalidCredentials", account: null });
    await controller.signIn(credentials);
    expect(state()).toMatchObject({ error: "invalidResponse", account: null });
    await controller.signIn(credentials);
    expect(state()).toMatchObject({ error: "unavailable", account: null });
    expect(JSON.stringify(state())).not.toContain(credentials.password);
  });

  it.effect(
    "keeps a valid account on a wrong password and ignores rejection of its rotated token",
    () =>
      Effect.gen(function* () {
        const { controller, fetch, state, relaySession } = fixture();
        fetch.mockResolvedValueOnce(auth(admin, firstToken));
        yield* Effect.promise(() => controller.signIn(credentials));
        const previous = relaySession();
        const input = { currentPassword: credentials.password, newPassword: "different-password" };
        fetch.mockResolvedValueOnce(
          Response.json({ code: "invalid_credentials" }, { status: 401 }),
        );
        yield* Effect.promise(() => controller.changePassword(input));
        expect(state()).toMatchObject({ error: "currentPasswordIncorrect", account: admin });
        expect(relaySession()).toBe(previous);

        const rotation = Promise.withResolvers<Response>();
        fetch.mockReturnValueOnce(rotation.promise);
        const change = controller.changePassword(input);
        if (previous?.kind === "ws-connect") previous.onUnauthorized(firstToken);
        rotation.resolve(auth(admin, secondToken));
        yield* Effect.promise(() => change);
        if (previous?.kind === "ws-connect") previous.onUnauthorized(firstToken);

        expect(fetch).toHaveBeenLastCalledWith(
          `${origin}/v1/ws-connect/auth/password`,
          expect.objectContaining({
            headers: {
              authorization: `Bearer ${firstToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(input),
          }),
        );
        expect(state()).toMatchObject({ notice: "passwordChanged", account: admin, error: null });
        const next = relaySession();
        expect(previous).toMatchObject({
          kind: "ws-connect",
          registryLifetime: expect.any(Symbol),
        });
        if (previous?.kind === "ws-connect") {
          expect(next).toMatchObject({ registryLifetime: previous.registryLifetime });
        }
        expect(
          yield* next?.kind === "ws-connect" ? next.readAccessToken() : Effect.succeed(null),
        ).toBe(secondToken);
        expect(
          yield* previous?.kind === "ws-connect"
            ? previous.readAccessToken()
            : Effect.succeed(null),
        ).toBeNull();

        fetch.mockResolvedValueOnce(Response.json({ code: "invalid_session" }, { status: 401 }));
        yield* Effect.promise(() => controller.changePassword(input));
        expect(state()).toMatchObject({ account: null, error: "sessionExpired" });
        expect(relaySession()).toBeNull();
      }),
  );

  it("drops an old user's in-flight list after sign-out and a new login", async () => {
    const { controller, fetch, state } = fixture();
    fetch.mockResolvedValueOnce(auth(admin, firstToken));
    await controller.signIn(credentials);
    const list = Promise.withResolvers<Response>();
    fetch
      .mockReturnValueOnce(list.promise)
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(auth(member, secondToken));

    const pending = controller.listUsers();
    const logout = controller.signOut();
    expect(state()).toMatchObject({ account: null, users: null });
    await logout;
    await controller.signIn({ ...credentials, username: "member" });
    list.resolve(Response.json({ users: [{ ...admin, enabled: true }] }));
    await pending;
    await controller.listUsers();

    expect(state()).toMatchObject({ account: member, users: null, pending: null });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      `${origin}/v1/ws-connect/auth/logout`,
      expect.objectContaining({
        method: "POST",
        headers: { authorization: `Bearer ${firstToken}` },
      }),
    );
  });

  it("discards a login that replies after another account has signed in", async () => {
    const { controller, fetch, state, relaySession } = fixture();
    const firstLogin = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(firstLogin.promise).mockResolvedValueOnce(auth(member, secondToken));

    const pending = controller.signIn(credentials);
    await controller.signOut();
    await controller.signIn({ ...credentials, username: "member" });
    firstLogin.resolve(auth(admin, firstToken));
    await pending;

    expect(state().account).toEqual(member);
    expect(relaySession()?.accountId).toBe(member.userId);
  });

  it("posts admin mutations with the active bearer and keeps the user list in sync", async () => {
    const { controller, fetch, state } = fixture();
    const enabledMember = { ...member, enabled: true };
    const disabledMember = { ...member, enabled: false };
    const enabledAdmin = { ...admin, enabled: true };
    fetch
      .mockResolvedValueOnce(auth(admin, firstToken))
      .mockResolvedValueOnce(Response.json({ users: [enabledAdmin] }))
      .mockResolvedValueOnce(Response.json({ user: enabledMember }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ user: disabledMember }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ user: enabledMember }));

    await controller.signIn(credentials);
    await controller.listUsers();
    const create = { ...credentials, username: "member" };
    await controller.createUser(create);
    await controller.setUserEnabled(member.userId, false);
    expect(state().users).toEqual([enabledAdmin, disabledMember]);
    const newPassword = "reset-password";
    await controller.resetUserPassword(member.userId, { newPassword });
    await controller.setUserEnabled(member.userId, true);
    expect(state().users).toEqual([enabledAdmin, enabledMember]);
    expect(fetch.mock.calls.slice(1).map(([url, init]) => [url, init?.method, init?.body])).toEqual(
      [
        [`${origin}/v1/ws-connect/admin/users`, "GET", undefined],
        [`${origin}/v1/ws-connect/admin/users`, "POST", JSON.stringify(create)],
        [
          `${origin}/v1/ws-connect/admin/users/${member.userId}/status`,
          "POST",
          '{"enabled":false}',
        ],
        [
          `${origin}/v1/ws-connect/admin/users/${member.userId}/password`,
          "POST",
          JSON.stringify({ newPassword }),
        ],
        [`${origin}/v1/ws-connect/admin/users/${member.userId}/status`, "POST", '{"enabled":true}'],
      ],
    );
    expect(
      fetch.mock.calls.slice(1).map(([, init]) => new Headers(init?.headers).get("authorization")),
    ).toEqual(Array.from({ length: 5 }, () => `Bearer ${firstToken}`));
  });

  it("validates a stored token, updates profile permissions, and clears a revoked session", async () => {
    const storage = {
      load: vi.fn(async () => ({ status: "ready" as const, token: firstToken })),
      save: vi.fn(async (_origin: string, _token: string) => "saved" as const),
      clear: vi.fn(async (_origin: string, _token: string) => "saved" as const),
    };
    const { controller, fetch, state, relaySession } = fixture(storage);
    const updated = { ...admin, username: "renamed", role: "member" };
    fetch
      .mockResolvedValueOnce(Response.json({ account: admin, expiresAt }))
      .mockResolvedValueOnce(Response.json({ users: [{ ...admin, enabled: true }] }))
      .mockResolvedValueOnce(Response.json({ account: updated, expiresAt }))
      .mockResolvedValueOnce(error(401));

    expect(relaySession()).toBeNull();
    await controller.refreshSession();
    const restoredSession = relaySession();
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      `${origin}/v1/ws-connect/auth/session`,
      expect.objectContaining({
        method: "GET",
        headers: { authorization: `Bearer ${firstToken}` },
      }),
    );
    await controller.listUsers();
    await controller.refreshSession();
    expect(state()).toMatchObject({ account: updated, users: null });
    expect(relaySession()).not.toBe(restoredSession);
    expect(relaySession()).toMatchObject({ registryOrigin: origin, registryRole: "member" });
    await controller.refreshSession();
    expect(state()).toMatchObject({ account: null, error: "sessionExpired", users: null });
    expect(relaySession()).toBeNull();
    expect(storage.clear).toHaveBeenLastCalledWith(origin, firstToken);
  });

  it.each(["before", "after"] as const)(
    "keeps password actions and errors available when revalidation returns %s rotation",
    async (responseOrder) => {
      const { controller, fetch, state } = fixture();
      const input = { currentPassword: credentials.password, newPassword: "updated fixture pass" };
      const revalidation = Promise.withResolvers<Response>();
      const rotation = Promise.withResolvers<Response>();
      fetch
        .mockResolvedValueOnce(auth(admin, firstToken))
        .mockResolvedValueOnce(Response.json({ code: "invalid_credentials" }, { status: 401 }))
        .mockReturnValueOnce(revalidation.promise)
        .mockReturnValueOnce(rotation.promise);
      await controller.signIn(credentials);
      await controller.changePassword(input);

      const refresh = controller.refreshSession();
      const secondRefresh = controller.refreshSession();
      expect(state()).toMatchObject({ pending: null, error: "currentPasswordIncorrect" });

      const change = controller.changePassword(input);
      expect(state().pending).toBe("changePassword");
      expect(fetch).toHaveBeenCalledTimes(4);

      if (responseOrder === "before") {
        revalidation.resolve(error(401));
        await refresh;
        expect(state().account).toEqual(admin);
      }
      rotation.resolve(auth(admin, secondToken));
      await change;
      if (responseOrder === "after") revalidation.resolve(error(401));
      await Promise.all([refresh, secondRefresh]);

      expect(state()).toMatchObject({ account: admin, notice: "passwordChanged", error: null });
      fetch.mockResolvedValueOnce(Response.json({ users: [] }));
      await controller.listUsers();
      expect(fetch).toHaveBeenLastCalledWith(
        `${origin}/v1/ws-connect/admin/users`,
        expect.objectContaining({ headers: { authorization: `Bearer ${secondToken}` } }),
      );
    },
  );

  it("ignores a user list returned after revalidation removes the admin role", async () => {
    const { controller, fetch, state } = fixture();
    const list = Promise.withResolvers<Response>();
    const downgraded = { ...admin, role: "member" } as const;
    fetch
      .mockResolvedValueOnce(auth(admin, firstToken))
      .mockReturnValueOnce(list.promise)
      .mockResolvedValueOnce(Response.json({ account: downgraded, expiresAt }));

    await controller.signIn(credentials);
    const listing = controller.listUsers();
    await controller.refreshSession();
    list.resolve(Response.json({ users: [{ ...admin, enabled: true }] }));
    await listing;

    expect(state()).toMatchObject({ account: downgraded, users: null });
  });

  it("lets manual sign-in take precedence over an in-flight stored session check", async () => {
    const savedSession = Promise.withResolvers<Response>();
    const validationStarted = Promise.withResolvers<void>();
    const storage = {
      load: async () => ({ status: "ready" as const, token: firstToken }),
      save: vi.fn(async (_origin: string, _token: string) => "saved" as const),
      clear: vi.fn(async (_origin: string, _token: string) => "saved" as const),
    };
    const { controller, fetch, state, relaySession } = fixture(storage);
    fetch
      .mockImplementationOnce(() => {
        validationStarted.resolve();
        return savedSession.promise;
      })
      .mockResolvedValueOnce(auth(member, secondToken));

    const restore = controller.refreshSession();
    await validationStarted.promise;
    expect(state()).toMatchObject({ restoreStatus: "checking", pending: null });
    await controller.signIn({ ...credentials, username: "member" });
    savedSession.resolve(Response.json({ account: admin, expiresAt }));
    await restore;

    expect(state()).toMatchObject({ account: member, restoreStatus: null });
    expect(relaySession()?.accountId).toBe(member.userId);
    expect(storage.save).toHaveBeenLastCalledWith(origin, secondToken);
  });

  it("drops the stored token when sign-out wins the restore race", async () => {
    const load = Promise.withResolvers<string>();
    const storage = {
      load: async () => ({ status: "ready" as const, token: await load.promise }),
      save: vi.fn(async (_origin: string, _token: string) => "saved" as const),
      clear: vi.fn(async (_origin: string, _token: string) => "saved" as const),
    };
    const { controller, fetch, state, relaySession } = fixture(storage);

    const restore = controller.refreshSession();
    const signedOut = controller.signOut();
    load.resolve(firstToken);
    await Promise.all([restore, signedOut]);

    expect(fetch).not.toHaveBeenCalled();
    expect(state().account).toBeNull();
    expect(relaySession()).toBeNull();
    expect(storage.clear).toHaveBeenLastCalledWith(origin, firstToken);
  });

  it("expires a session even when the app is idle", async () => {
    const { controller, fetch, state, relaySession } = fixture();
    fetch.mockResolvedValueOnce(auth(admin, firstToken));
    await controller.signIn(credentials);

    await vi.advanceTimersByTimeAsync(600_000);

    expect(relaySession()).toBeNull();
    expect(state()).toMatchObject({ account: null, error: "sessionExpired" });
  });

  it("clears the saved token after a password change that could not be persisted", async () => {
    const save = vi
      .fn<WsConnectSessionStorage["save"]>()
      .mockResolvedValueOnce("saved")
      .mockResolvedValueOnce("launchOnly");
    const clear = vi.fn(async (_origin: string, _token: string) => "saved" as const);
    const storage = {
      load: async () => ({ status: "ready" as const, token: null }),
      save,
      clear,
    };
    const { controller, fetch, state } = fixture(storage);
    fetch
      .mockResolvedValueOnce(auth(admin, firstToken))
      .mockResolvedValueOnce(auth(admin, secondToken))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await controller.signIn(credentials);
    await controller.changePassword({
      currentPassword: credentials.password,
      newPassword: "new-fixture-password",
    });
    expect(state().storageIssue).toBe("launchOnly");
    await controller.signOut();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clear.mock.lastCall?.[1] === firstToken).toBe(true);
  });

  it("clears a refused restored token on startup without treating the user as signed in", async () => {
    const storage = {
      load: vi.fn(async () => ({ status: "ready" as const, token: firstToken })),
      save: vi.fn(async (_origin: string, _token: string) => "saved" as const),
      clear: vi.fn(async (_origin: string, _token: string) => "saved" as const),
    };
    const { controller, fetch, registry, state, relaySession } = fixture(storage);
    fetch.mockResolvedValueOnce(error(401));

    await controller.refreshSession();

    expect(state()).toMatchObject({ account: null, error: "sessionExpired" });
    expect(registry.get(wsConnectSessionLoadingAtom)).toBe(false);
    expect(relaySession()).toBeNull();
    expect(storage.clear).toHaveBeenCalledWith(origin, firstToken);

    // After clearing, further refreshes do not re-read storage or contact the relay.
    await controller.refreshSession();
    expect(storage.load).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["clearFailed", "launchOnly", "throw"] as const)(
    "ends restore loading when saved session storage reports %s",
    async (outcome) => {
      const { controller, fetch, registry, state } = fixture({
        load: async () => {
          if (outcome === "throw") throw new Error("storage is locked");
          return { status: outcome };
        },
        save: async () => "saved",
        clear: async () => "saved",
      });
      await controller.refreshSession();
      expect(state()).toMatchObject({
        account: null,
        pending: null,
        storageIssue: outcome === "throw" ? "readFailed" : outcome,
      });
      expect(registry.get(wsConnectSessionLoadingAtom)).toBe(false);
      expect(fetch).not.toHaveBeenCalled();
      registry.dispose();
    },
  );

  it("keeps a stored token across transient restore errors and clears it on sign-out, password rotation, or account disable", async () => {
    const restoredTokenCleared = Promise.withResolvers<void>();
    const storage = {
      load: vi.fn(async () => ({ status: "ready" as const, token: firstToken })),
      save: vi.fn(async (_origin: string, _token: string) => "saved" as const),
      clear: vi.fn(async (_origin: string, _token: string) => {
        restoredTokenCleared.resolve();
        return "saved" as const;
      }),
    };
    const { controller, fetch, registry, state, relaySession } = fixture(storage);
    fetch
      .mockResolvedValueOnce(error(500))
      .mockResolvedValueOnce(error(401))
      .mockResolvedValueOnce(Response.json({ account: admin, expiresAt }))
      .mockResolvedValueOnce(auth(admin, secondToken));

    expect(registry.get(wsConnectSessionLoadingAtom)).toBe(false);
    // A transient restore failure leaves the stored token available for Retry.
    await controller.refreshSession();
    expect(state()).toMatchObject({ account: null, pending: null, restoreStatus: "failed" });
    expect(registry.get(wsConnectSessionLoadingAtom)).toBe(false);
    expect(relaySession()).toBeNull();
    expect(storage.save).not.toHaveBeenCalled();

    await controller.signIn(credentials);
    expect(state().error).toBe("invalidCredentials");

    const retry = controller.refreshSession();
    expect(registry.get(wsConnectSessionLoadingAtom)).toBe(true);
    await retry;
    expect(registry.get(wsConnectSessionLoadingAtom)).toBe(false);
    expect(state()).toMatchObject({ account: admin, restoreStatus: null, error: null });
    expect(relaySession()?.accountId).toBe(admin.userId);

    // Password change replaces the persisted token with the rotated token.
    await controller.changePassword({
      currentPassword: credentials.password,
      newPassword: "new-rotated-password",
    });
    expect(storage.save).toHaveBeenLastCalledWith(origin, secondToken);

    // Revocation (for example, an admin disabling the account) clears persisted storage.
    const activeRelay = relaySession();
    if (activeRelay?.kind === "ws-connect") activeRelay.onUnauthorized(secondToken);
    await restoredTokenCleared.promise;
    expect(state()).toMatchObject({ account: null, error: "sessionExpired" });
    expect(relaySession()).toBeNull();
    expect(storage.clear).toHaveBeenLastCalledWith(origin, secondToken);

    // Sign-out clears persisted storage even if the relay logout request fails.
    fetch
      .mockResolvedValueOnce(auth(admin, firstToken))
      .mockRejectedValueOnce(new Error("logout offline"));
    await controller.signIn(credentials);
    expect(storage.save).toHaveBeenLastCalledWith(origin, firstToken);
    await controller.signOut();
    expect(state()).toMatchObject({ account: null, error: "logoutFailed" });
    expect(storage.clear).toHaveBeenLastCalledWith(origin, firstToken);
  });
});

describe("WS Connect upgraded settings", () => {
  const capabilities = () => Response.json({ accountAdminV2: true, teamsV1: true, auditV1: true });
  const password = "fixture-new-password";
  const code = "C".repeat(43);
  const ticket = "T".repeat(43);
  const invitation = {
    invitationId: "38f6e6df-5974-4f17-a645-1e576cff1cef",
    userId: member.userId,
    username: member.username,
    purpose: "activate",
    expiresAt,
    redeemedAt: null,
    ticketExpiresAt: null,
  };
  const teamId = "401b2509-bfdf-4a10-9634-3e897bc324f1";

  it.each(["sign-in failure", "activation failure", "aborted activation"] as const)(
    "settles %s after superseding a pending restore",
    async (outcome) => {
      const saved = Promise.withResolvers<WsConnectSessionLoadResult>();
      const { controller, fetch, registry, state } = fixture({
        load: () => saved.promise,
        save: async () => "saved",
        clear: async () => "saved",
      });
      if (outcome !== "sign-in failure") {
        fetch.mockResolvedValueOnce(capabilities());
        await controller.discoverSettings();
      }

      const restore = controller.refreshSession();
      expect(registry.get(wsConnectSessionLoadingAtom)).toBe(true);
      const abort = new AbortController();
      if (outcome === "aborted activation") {
        fetch.mockImplementationOnce(async () => {
          throw new DOMException("Aborted", "AbortError");
        });
      } else {
        fetch.mockResolvedValueOnce(error(401));
      }
      const attempt =
        outcome === "sign-in failure"
          ? controller.signIn(credentials)
          : controller.completeActivation(ticket, { newPassword: password }, abort.signal);
      expect(registry.get(wsConnectSessionLoadingAtom)).toBe(true);
      if (outcome === "aborted activation") abort.abort();
      const result = await attempt;
      const loadingAfterAttempt = registry.get(wsConnectSessionLoadingAtom);

      saved.resolve({ status: "ready", token: null });
      await restore;
      expect(state()).toMatchObject({ account: null, pending: null });
      if (outcome === "sign-in failure") expect(state().error).toBe("invalidCredentials");
      else if (outcome === "activation failure")
        expect(result).toMatchObject({ status: "error", issue: { code: "invalidInvitation" } });
      else expect(result).toMatchObject({ status: "stale" });
      expect(loadingAfterAttempt).toBe(false);
      expect(registry.get(wsConnectSessionLoadingAtom)).toBe(false);
      registry.dispose();
    },
  );

  it("hides and blocks both legacy account writes after discovering invitations", async () => {
    const { controller, fetch, registry } = fixture();
    fetch.mockResolvedValueOnce(capabilities()).mockResolvedValueOnce(auth(admin, firstToken));
    expect(await controller.discoverSettings()).toEqual({
      status: "ok",
      value: { accountAdminV2: true, teamsV1: true, auditV1: true },
    });
    await controller.signIn({ ...credentials, deviceLabel: "Desktop app" });
    await controller.createUser({ username: "member", password });
    await controller.resetUserPassword(member.userId, { newPassword: password });

    expect(registry.get(wsConnectSettingsCapabilitiesAtom).legacyWriteBlocked).toBe(true);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      `${origin}/v1/ws-connect/capabilities`,
      `${origin}/v1/ws-connect/auth/login`,
    ]);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toHaveProperty(
      "deviceLabel",
      "Desktop app",
    );
  });

  it("discovers the upgraded settings when a legacy write requires invitations", async () => {
    const { controller, fetch, registry } = fixture();
    fetch
      .mockResolvedValueOnce(error(404))
      .mockResolvedValueOnce(auth(admin, firstToken))
      .mockResolvedValueOnce(Response.json({ code: "invitation_required" }, { status: 409 }))
      .mockResolvedValueOnce(capabilities());

    expect(await controller.discoverSettings()).toEqual({ status: "ok", value: {} });
    await controller.signIn({ ...credentials, deviceLabel: "Desktop app" });
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).not.toHaveProperty("deviceLabel");
    await controller.createUser({ username: "member", password });
    expect(registry.get(wsConnectSettingsCapabilitiesAtom).legacyWriteBlocked).toBe(true);
    expect(registry.get(wsConnectSettingsCapabilitiesAtom).value).toEqual({
      accountAdminV2: true,
      teamsV1: true,
      auditV1: true,
    });
    await controller.resetUserPassword(member.userId, { newPassword: password });
    expect(fetch.mock.calls.slice(2).map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/v1/ws-connect/admin/users",
      "/v1/ws-connect/capabilities",
    ]);
  });

  it.each([404, 405, 501])(
    "returns to legacy settings when capabilities responds with %i",
    async (status) => {
      const { controller, fetch, registry } = fixture();
      fetch
        .mockResolvedValueOnce(capabilities())
        .mockResolvedValueOnce(auth(admin, firstToken))
        .mockResolvedValueOnce(error(status))
        .mockResolvedValueOnce(
          Response.json({ user: { ...member, enabled: true } }, { status: 201 }),
        );
      await controller.discoverSettings();
      await controller.signIn(credentials);
      expect(await controller.discoverSettings()).toEqual({ status: "ok", value: {} });
      const settings = registry.get(wsConnectSettingsSessionAtom)!;
      expect(await settings.listMyTeams()).toEqual({
        status: "error",
        issue: { code: "featureUnavailable" },
      });
      await controller.createUser({ username: member.username, password });

      expect(registry.get(wsConnectSettingsCapabilitiesAtom).value).toEqual({});
      expect(fetch.mock.calls[3]?.[0]).toBe(`${origin}/v1/ws-connect/admin/users`);
    },
  );

  it.each([
    { supported: false, issue: "featureUnavailable" },
    { supported: true, issue: "alreadyTeamMember" },
  ])("never retries an add as a role change ($supported)", async ({ supported, issue }) => {
    const { controller, fetch, registry } = fixture();
    fetch
      .mockResolvedValueOnce(
        Response.json({ teamsV1: true, ...(supported && { teamMemberAddOnlyV1: true }) }),
      )
      .mockResolvedValueOnce(auth(member, firstToken))
      .mockResolvedValueOnce(Response.json({ code: "already_team_member" }, { status: 409 }));
    await controller.discoverSettings();
    await controller.signIn(credentials);
    const settings = registry.get(wsConnectSettingsSessionAtom)!;
    expect(
      await settings.putTeamMember(teamId, admin.userId, { role: "member", addOnly: true }),
    ).toEqual({ status: "error", issue: { code: issue } });

    const writes = fetch.mock.calls.slice(2);
    expect(writes).toHaveLength(supported ? 1 : 0);
    if (supported) {
      const [url, init] = writes[0]!;
      expect([String(url), init?.method, JSON.parse(String(init?.body))]).toEqual([
        `${origin}/v1/ws-connect/teams/${teamId}/members/${admin.userId}`,
        "PUT",
        { role: "member", addOnly: true },
      ]);
    }
  });

  it("applies display-name edits and clears to the current account and cached users", async () => {
    const { controller, fetch, registry, state } = fixture();
    const displayName = "Ada Lovelace";
    const { role: _role, ...identity } = admin;
    const { role: _memberRole, ...memberIdentity } = member;
    const cachedAdmin = { ...admin, enabled: true };
    const cachedMember = { ...member, enabled: false };
    const memberDisplayName = "Mary Jackson";
    fetch
      .mockResolvedValueOnce(Response.json({ accountAdminV2: true, accountDisplayNameV1: true }))
      .mockResolvedValueOnce(auth(admin, firstToken))
      .mockResolvedValueOnce(Response.json({ users: [cachedAdmin, cachedMember] }))
      .mockResolvedValueOnce(Response.json({ account: { ...identity, displayName } }))
      .mockResolvedValueOnce(
        Response.json({ account: { ...memberIdentity, displayName: memberDisplayName } }),
      )
      .mockResolvedValueOnce(Response.json({ account: memberIdentity }))
      .mockResolvedValueOnce(Response.json({ account: identity }));
    await controller.discoverSettings();
    await controller.signIn(credentials);
    await controller.listUsers();
    const settings = registry.get(wsConnectSettingsSessionAtom)!;

    expect(await settings.setOwnDisplayName(displayName)).toMatchObject({ status: "ok" });
    expect(state().account).toEqual({ ...admin, displayName });
    expect.soft(state().users).toEqual([{ ...cachedAdmin, displayName }, cachedMember]);
    expect(await settings.setUserDisplayName(member.userId, memberDisplayName)).toMatchObject({
      status: "ok",
    });
    expect.soft(state().users).toEqual([
      { ...cachedAdmin, displayName },
      { ...cachedMember, displayName: memberDisplayName },
    ]);
    expect(state().account).toEqual({ ...admin, displayName });
    expect(await settings.setUserDisplayName(member.userId, "")).toMatchObject({ status: "ok" });
    expect.soft(state().users).toEqual([{ ...cachedAdmin, displayName }, cachedMember]);
    expect(await settings.setUserDisplayName(admin.userId, "")).toMatchObject({ status: "ok" });
    expect(state().account).toEqual(admin);
    expect.soft(state().users).toEqual([cachedAdmin, cachedMember]);
    expect(registry.get(wsConnectInstallationAdminAtom)).toBe(true);
    expect(
      fetch.mock.calls
        .slice(3)
        .map(([url, init]) => [
          new URL(String(url)).pathname,
          init?.method,
          JSON.parse(String(init?.body)),
        ]),
    ).toEqual([
      ["/v1/ws-connect/auth/display-name", "PATCH", { displayName }],
      [
        `/v1/ws-connect/admin/users/${member.userId}/display-name`,
        "PATCH",
        { displayName: memberDisplayName },
      ],
      [`/v1/ws-connect/admin/users/${member.userId}/display-name`, "PATCH", { displayName: "" }],
      [`/v1/ws-connect/admin/users/${admin.userId}/display-name`, "PATCH", { displayName: "" }],
    ]);
  });

  it.each([false, true])(
    "gates display-name writes before sending HTTP (%s)",
    async (supported) => {
      const { controller, fetch, registry } = fixture();
      fetch
        .mockResolvedValueOnce(Response.json({ accountDisplayNameV1: supported }))
        .mockResolvedValueOnce(auth(member, firstToken));
      await controller.discoverSettings();
      await controller.signIn(credentials);
      const settings = registry.get(wsConnectSettingsSessionAtom)!;
      if (!supported) {
        expect(await settings.setOwnDisplayName("Ada")).toEqual({
          status: "error",
          issue: { code: "featureUnavailable" },
        });
      }
      expect(await settings.setUserDisplayName(admin.userId, "Ada")).toEqual({
        status: "error",
        issue: { code: "accessDenied" },
      });
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it("cancels an older team read when a rename invalidates the list", async () => {
    const { controller, fetch, registry } = fixture();
    const started = Promise.withResolvers<AbortSignal | null | undefined>();
    const obsolete = Promise.withResolvers<Response>();
    const team = {
      id: teamId,
      name: "Research",
      archivedAt: null,
      legacyDefault: false,
      role: "admin",
    } as const;
    const renamed = { ...team, name: "Core" };
    fetch
      .mockResolvedValueOnce(capabilities())
      .mockResolvedValueOnce(auth(admin, firstToken))
      .mockImplementationOnce((_input, init) => {
        started.resolve(init?.signal);
        return obsolete.promise;
      })
      .mockResolvedValueOnce(Response.json({ team: renamed }))
      .mockResolvedValueOnce(Response.json({ teams: [renamed] }));
    await controller.discoverSettings();
    await controller.signIn(credentials);
    const settings = registry.get(wsConnectSettingsSessionAtom)!;
    const first = settings.listMyTeams();
    const signal = await started.promise;
    const result = await settings.renameTeam(team.id, renamed.name);
    const cancelledBeforeOldReply = signal?.aborted;
    obsolete.resolve(Response.json({ teams: [team] }));
    await first;
    expect(result).toMatchObject({ status: "ok" });
    expect(cancelledBeforeOldReply).toBe(true);
    expect(settings.getTeams().value?.teams.map(({ name }) => name)).toEqual(["Core"]);
    expect(fetch.mock.calls.slice(2).map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/v1/ws-connect/teams",
      `/v1/ws-connect/teams/${team.id}`,
      "/v1/ws-connect/teams",
    ]);
  });

  it("only persists the completed session during invitation sign-in", async () => {
    const save = vi.fn(async () => "saved" as const);
    const { controller, fetch, state } = fixture({
      load: async () => ({ status: "ready", token: null }),
      save,
      clear: async () => "saved",
    });
    fetch
      .mockResolvedValueOnce(capabilities())
      .mockResolvedValueOnce(Response.json({ purpose: "activate", ticket, expiresAt }))
      .mockResolvedValueOnce(auth(member, secondToken));
    await controller.discoverSettings();

    expect(await controller.redeemInvitation(code)).toMatchObject({ status: "ok" });
    expect(save).not.toHaveBeenCalled();
    expect(await controller.completeActivation(ticket, { newPassword: password })).toMatchObject({
      status: "ok",
    });
    expect(save.mock.calls).toEqual([[origin, secondToken]]);
    expect(state().account).toEqual(member);
    expect(
      fetch.mock.calls
        .slice(1)
        .map(([url, init]) => [url, new Headers(init?.headers).get("authorization"), init?.body]),
    ).toEqual([
      [`${origin}/v1/ws-connect/auth/activation/redeem`, `Bearer ${code}`, undefined],
      [
        `${origin}/v1/ws-connect/auth/activation/complete`,
        `Bearer ${ticket}`,
        JSON.stringify({ newPassword: password }),
      ],
    ]);
  });

  it("reports the wait and does not distinguish rejected invitation credentials", async () => {
    const { controller, fetch } = fixture();
    fetch
      .mockResolvedValueOnce(capabilities())
      .mockResolvedValueOnce(Response.json({ code: "invalid_invitation" }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ code: "invalid_activation_ticket" }, { status: 401 }))
      .mockResolvedValueOnce(
        Response.json({ code: "rate_limited" }, { status: 429, headers: { "retry-after": "42" } }),
      );
    await controller.discoverSettings();

    const invalid = { status: "error", issue: { code: "invalidInvitation" } };
    expect(await controller.redeemInvitation(code)).toEqual(invalid);
    expect(await controller.completeActivation(ticket, { newPassword: password })).toEqual(invalid);
    expect(await controller.redeemInvitation(code)).toEqual({
      status: "error",
      issue: { code: "rateLimited", retryAfterSeconds: 42 },
    });
  });

  it("returns the issued code only to the caller and keeps it out of saved and shared state", async () => {
    const save = vi.fn(async () => "saved" as const);
    const { controller, fetch, state, registry } = fixture({
      load: async () => ({ status: "ready", token: null }),
      save,
      clear: async () => "saved",
    });
    fetch
      .mockResolvedValueOnce(capabilities())
      .mockResolvedValueOnce(auth(admin, firstToken))
      .mockResolvedValueOnce(Response.json({ invitation, code }, { status: 201 }));
    await controller.discoverSettings();
    await controller.signIn(credentials);
    expect(
      await registry
        .get(wsConnectSettingsSessionAtom)
        ?.issueInvitation({ purpose: "activate", username: "member" }),
    ).toEqual({
      status: "ok",
      value: { invitation, code },
    });
    expect(JSON.stringify(state())).not.toContain(code);
    expect(save.mock.calls).toEqual([[origin, firstToken]]);
  });

  it.each(["signOut", "signOutEverywhere", "setOrigin"] as const)(
    "%s clears the settings session and discards late data and commands from it",
    async (action) => {
      const clear = vi.fn(async () => "saved" as const);
      const { controller, fetch, registry } = fixture({
        load: async () => ({ status: "ready", token: null }),
        save: async () => "saved",
        clear,
      });
      const late = Promise.withResolvers<Response>();
      fetch
        .mockResolvedValueOnce(capabilities())
        .mockResolvedValueOnce(auth(admin, firstToken))
        .mockReturnValueOnce(late.promise)
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(auth(member, secondToken));
      await controller.discoverSettings();
      await controller.signIn(credentials);
      const settings = registry.get(wsConnectSettingsSessionAtom)!;
      const listing = settings.listInvitations();

      if (action === "signOut") await controller.signOut();
      if (action === "signOutEverywhere") await settings.signOutEverywhere();
      if (action === "setOrigin") await controller.setOrigin("https://next.example.test");

      expect(registry.get(wsConnectSettingsSessionAtom)).toBeNull();
      expect(clear.mock.calls).toEqual([[origin, firstToken]]);
      if (action === "signOutEverywhere") {
        expect(fetch.mock.calls[3]?.[0]).toBe(`${origin}/v1/ws-connect/auth/logout-all`);
      }
      await controller.signIn({ ...credentials, username: "member" });
      late.resolve(Response.json({ pendingUsers: [], invitations: [invitation] }));
      expect(await listing).toEqual({ status: "stale" });
      expect(await settings.revokeInvitation(invitation.invitationId)).toEqual({ status: "stale" });
      expect(registry.get(wsConnectSettingsSessionAtom)?.key).not.toBe(settings.key);
      expect(fetch.mock.calls).toHaveLength(5);
    },
  );

  it("refreshes the account once when installation administration is refused", async () => {
    const { controller, fetch, registry, state, relaySession } = fixture();
    const demoted = { ...admin, role: "member" } as const;
    fetch
      .mockResolvedValueOnce(capabilities())
      .mockResolvedValueOnce(auth(admin, firstToken))
      .mockResolvedValueOnce(Response.json({ code: "admin_required" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ account: demoted, expiresAt }));
    await controller.discoverSettings();
    await controller.signIn(credentials);

    const oldSettings = registry.get(wsConnectSettingsSessionAtom)!;
    expect(await oldSettings.listUsers()).toEqual({
      status: "error",
      issue: { code: "accessDenied" },
    });
    expect(state()).toMatchObject({ account: demoted, notice: "accessChanged" });
    expect(relaySession()).toMatchObject({ registryRole: "member" });
    expect(registry.get(wsConnectSettingsSessionAtom)?.key).not.toBe(oldSettings.key);
    expect(await oldSettings.listInvitations()).toEqual({ status: "stale" });
    expect(fetch.mock.calls.slice(2).map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/v1/ws-connect/admin/users",
      "/v1/ws-connect/auth/session",
    ]);
  });

  it.each(["failed", "unchanged", "lost installation role"] as const)(
    "announces only a confirmed installation role loss after a %s refresh",
    async (outcome) => {
      const { controller, fetch, registry, state } = fixture();
      const entered = Promise.withResolvers<void>();
      const verification = Promise.withResolvers<Response>();
      const demoted = { ...admin, role: "member" } as const;
      fetch
        .mockResolvedValueOnce(capabilities())
        .mockResolvedValueOnce(auth(admin, firstToken))
        .mockResolvedValueOnce(Response.json({ code: "admin_required" }, { status: 403 }))
        .mockImplementationOnce(() => {
          entered.resolve();
          return verification.promise;
        });
      await controller.discoverSettings();
      await controller.signIn(credentials);

      const refused = registry.get(wsConnectSettingsSessionAtom)!.listUsers();
      await entered.promise;
      const noticeWhileChecking = state().notice;
      verification.resolve(
        outcome === "failed"
          ? Response.json({ code: "internal_error" }, { status: 503 })
          : Response.json({ account: outcome === "unchanged" ? admin : demoted, expiresAt }),
      );
      await refused;
      expect(noticeWhileChecking).toBeNull();
      expect(state()).toMatchObject(
        outcome === "lost installation role"
          ? { account: demoted, notice: "accessChanged" }
          : { account: admin, notice: null },
      );
      expect(registry.get(wsConnectInstallationAdminAtom)).toBe(
        outcome !== "lost installation role",
      );
      expect(fetch.mock.calls.slice(2).map(([url]) => new URL(String(url)).pathname)).toEqual([
        "/v1/ws-connect/admin/users",
        "/v1/ws-connect/auth/session",
      ]);
    },
  );

  it.each(["failed", "unchanged", "lost team role", "lost membership"] as const)(
    "announces only a confirmed team access loss after a %s refresh",
    async (outcome) => {
      const { controller, fetch, registry, state } = fixture();
      const team = {
        id: teamId,
        name: "Research",
        archivedAt: null,
        legacyDefault: false,
        role: "admin",
      } as const;
      const reply =
        outcome === "failed"
          ? Response.json({ code: "internal_error" }, { status: 503 })
          : Response.json({
              teams:
                outcome === "lost membership"
                  ? []
                  : [{ ...team, role: outcome === "lost team role" ? "member" : "admin" }],
            });
      fetch
        .mockResolvedValueOnce(capabilities())
        .mockResolvedValueOnce(auth(member, firstToken))
        .mockResolvedValueOnce(Response.json({ teams: [team] }))
        .mockResolvedValueOnce(Response.json({ code: "team_admin_required" }, { status: 403 }))
        .mockResolvedValueOnce(reply);
      await controller.discoverSettings();
      await controller.signIn(credentials);
      const settings = registry.get(wsConnectSettingsSessionAtom)!;
      expect(await settings.listMyTeams()).toMatchObject({ status: "ok" });
      expect(await settings.listTeamMembers(team.id)).toMatchObject({ status: "error" });
      expect(state()).toMatchObject({
        account: member,
        notice:
          outcome === "lost team role" || outcome === "lost membership" ? "accessChanged" : null,
      });
      expect(fetch.mock.calls.slice(2).map(([url]) => new URL(String(url)).pathname)).toEqual([
        "/v1/ws-connect/teams",
        `/v1/ws-connect/teams/${team.id}/members`,
        "/v1/ws-connect/teams",
      ]);
    },
  );

  it("refreshes a stale Library transfer preview without replaying the write", async () => {
    const { controller, fetch, registry } = fixture();
    const confirmation = "P".repeat(43);
    const preview = {
      library: {
        userId: member.userId,
        username: member.username,
        closedAt: expiresAt,
        disposition: "kept",
      },
      visibility: { teamId, name: "Research", audience: "active_team_members", memberCount: 3 },
      revisions: [],
      projects: [],
      placementsToUnlink: [],
      confirmation,
    };
    fetch
      .mockResolvedValueOnce(capabilities())
      .mockResolvedValueOnce(auth(admin, firstToken))
      .mockResolvedValueOnce(
        Response.json({ code: "closed_library_preview_stale" }, { status: 409 }),
      )
      .mockResolvedValueOnce(Response.json(preview));
    await controller.discoverSettings();
    await controller.signIn(credentials);

    const settings = registry.get(wsConnectSettingsSessionAtom)!;
    expect(await settings.transferLibrary(member.userId, teamId, "O".repeat(43))).toEqual({
      status: "ok",
      value: { outcome: "reviewAgain", preview },
    });
    const path = `${origin}/v1/ws-connect/admin/closed-libraries/${member.userId}/transfer/${teamId}`;
    expect(fetch.mock.calls.slice(2).map(([url, init]) => [url, init?.method])).toEqual([
      [path, "POST"],
      [`${path}/preview`, "GET"],
    ]);
  });

  it("decodes a closed Library deletion preview with a count of links", async () => {
    const { controller, fetch, registry } = fixture();
    const preview = {
      library: {
        userId: member.userId,
        username: member.username,
        closedAt: expiresAt,
        disposition: "kept",
      },
      revisions: 1,
      projects: 2,
      placementsToUnlink: 3,
      confirmation: "P".repeat(43),
    };
    fetch
      .mockResolvedValueOnce(capabilities())
      .mockResolvedValueOnce(auth(admin, firstToken))
      .mockResolvedValueOnce(Response.json(preview));
    await controller.discoverSettings();
    await controller.signIn(credentials);

    const settings = registry.get(wsConnectSettingsSessionAtom)!;
    expect(await settings.previewLibraryDelete(member.userId)).toEqual({
      status: "ok",
      value: preview,
    });
    expect(fetch.mock.calls[2]?.[0]).toBe(
      `${origin}/v1/ws-connect/admin/closed-libraries/${member.userId}/delete-preview`,
    );
  });

  it("scopes the action record route and cursor to the requested team and filters", async () => {
    const { controller, fetch, registry } = fixture();
    fetch
      .mockResolvedValueOnce(capabilities())
      .mockResolvedValueOnce(auth(member, secondToken))
      .mockResolvedValueOnce(Response.json({ events: [], nextCursor: null }));
    await controller.discoverSettings();
    await controller.signIn({ ...credentials, username: member.username });
    const settings = registry.get(wsConnectSettingsSessionAtom)!;
    expect(await settings.listAudit(null, {})).toMatchObject({
      status: "error",
      issue: { code: "accessDenied" },
    });
    await settings.listAudit(teamId, {
      cursor: "page_2",
      action: "team.rename",
      actorId: member.userId,
    });
    const url = new URL(String(fetch.mock.calls[2]?.[0]));
    expect(url.pathname).toBe(`/v1/ws-connect/teams/${teamId}/audit`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      cursor: "page_2",
      action: "team.rename",
      actorId: member.userId,
    });
  });
});

describe("WS Connect refusal messages", () => {
  it.each([
    ["invalid_input", "invalidInput"],
    ["request_too_large", "invalidInput"],
    ["invalid_credentials", "invalidCredentials"],
    ["invalid_session", "sessionExpired"],
    ["invalid_invitation", "invalidInvitation"],
    ["invalid_activation_ticket", "invalidInvitation"],
    ["invitation_not_applicable", "invitationNotApplicable"],
    ["invitation_required", "invitationRequired"],
    ["admin_required", "accessDenied"],
    ["user_not_found", "accountUnavailable"],
    ["username_taken", "usernameTaken"],
    ["admin_account_required", "resetRequiresMember"],
    ["user_disabled", "accountDisabled"],
    ["team_not_found", "teamUnavailable"],
    ["team_admin_required", "teamAdminRequired"],
    ["last_installation_admin", "lastInstallationAdmin"],
    ["last_team_admin", "lastTeamAdmin"],
    ["rate_limited", "rateLimited"],
    ["internal_error", "unavailable"],
    ["closed_libraries_unavailable", "closedLibrariesUnavailable"],
    ["closed_library_not_found", "closedLibraryUnavailable"],
    ["closed_library_disposed", "closedLibraryDisposed"],
    ["closed_library_preview_stale", "closedLibraryPreviewStale"],
    ["closed_library_project_collision", "closedLibraryProjectCollision"],
    ["closed_library_revision_collision", "closedLibraryRevisionCollision"],
    ["closed_library_unpublished_selection", "closedLibraryUnpublishedSelection"],
    ["registry_space_forbidden", "libraryAccessDenied"],
    ["registry_not_found", "libraryItemUnavailable"],
    ["registry_limit_exceeded", "libraryLimitReached"],
  ] as const)("maps %s to the safe message for %s", (code, expected) => {
    const issue = wsConnectSettingsIssue(new WsConnectRequestError({ status: 409, code }));
    expect(issue).toEqual({ code: expected });
    expect(wsConnectIssueText(issue)).not.toContain(code);
  });
});
