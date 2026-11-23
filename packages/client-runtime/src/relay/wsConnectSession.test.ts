import { describe, expect, it } from "@effect/vitest";
import type { WsConnectSessionLoadResult } from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import { managedRelaySessionAtom } from "./managedRelayState.ts";
import {
  createWsConnectSessionController,
  type WsConnectSessionStorage,
  wsConnectAccountAtom,
  wsConnectOriginAtom,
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
    const { controller, fetch, state, relaySession } = fixture(storage);
    fetch.mockResolvedValueOnce(error(401));

    await controller.refreshSession();

    expect(state()).toMatchObject({ account: null, error: "sessionExpired" });
    expect(relaySession()).toBeNull();
    expect(storage.clear).toHaveBeenCalledWith(origin, firstToken);

    // After clearing, further refreshes do not re-read storage or contact the relay.
    await controller.refreshSession();
    expect(storage.load).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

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
    const { controller, fetch, state, relaySession } = fixture(storage);
    fetch
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(error(401))
      .mockResolvedValueOnce(Response.json({ account: admin, expiresAt }))
      .mockResolvedValueOnce(auth(admin, secondToken));

    // Offline restore stays signed out without wiping the stored token.
    await controller.refreshSession();
    expect(state()).toMatchObject({ account: null, pending: null, restoreStatus: "failed" });
    expect(relaySession()).toBeNull();
    expect(storage.save).not.toHaveBeenCalled();

    await controller.signIn(credentials);
    expect(state().error).toBe("invalidCredentials");

    await controller.refreshSession();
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
