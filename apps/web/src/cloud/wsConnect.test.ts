import {
  createWsConnectAddressController,
  createWsConnectSessionController,
  managedRelaySessionAtom,
  wsConnectAccountAtom,
  wsConnectAddressAtom,
  wsConnectOriginAtom,
} from "@t3tools/client-runtime/relay";
import { getConnectRegistryStore } from "@t3tools/client-runtime/state/connectRegistry";
import type { DesktopBridge } from "@t3tools/contracts";
import { WS_CONNECT_AUTH_PATHS } from "@t3tools/contracts/wsConnectAuth";
import { AtomRegistry } from "effect/reactivity";
import { assert, describe, expect, it, vi } from "vite-plus/test";

import {
  createDesktopWsConnectSessionStorage,
  createWebWsConnectAddressStorage,
} from "./wsConnect";

const origin = "https://connect.example.test";
const validToken = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const account = {
  userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
  username: "admin",
  role: "admin",
};
const signInResponse = () =>
  Response.json({ account, accessToken: validToken, expiresAt: "2030-01-01T00:10:00.000Z" });

describe("WS Connect address", () => {
  it.each([
    ["https://backend.example.test", "https://default.example.test", false],
    ["https://backend.example.test", "http://invalid.example.test", false],
    ["https://app.t3.codes", "https://default.example.test", true],
  ] as const)(
    "reads defaults only from the serving web origin (%s, %s)",
    async (pageOrigin, runtimeDefault, hosted) => {
      const location = new URL(`/settings/ws-connect?host=https://remote.example.test`, pageOrigin);
      const values = new Map([["t3code.wsConnectUrl", " https://OVERRIDE.example.test:443/ "]]);
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ wsConnectUrl: runtimeDefault }),
      );
      const storage = createWebWsConnectAddressStorage(
        Object.assign(new EventTarget(), {
          location,
          localStorage: {
            getItem: (key: string) => values.get(key) ?? null,
            setItem: (key: string, value: string) => values.set(key, value),
            removeItem: (key: string) => values.delete(key),
          },
        }),
        fetch,
      );
      const registry = AtomRegistry.make();
      const session = createWsConnectSessionController({ registry, fetch });
      const settings = createWsConnectAddressController({
        registry,
        session,
        storage,
        buildDefault: origin,
      });
      await settings.load();
      expect(registry.get(wsConnectOriginAtom)).toBe("https://override.example.test");
      if (hosted) expect(fetch).not.toHaveBeenCalled();
      else
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
          `${pageOrigin}/api/client-config`,
          expect.objectContaining({ credentials: "omit", redirect: "error" }),
        );
      await settings.change("", async () => true);
      expect(values.has("t3code.wsConnectUrl")).toBe(false);
      expect(registry.get(wsConnectOriginAtom)).toBe(
        hosted || runtimeDefault.startsWith("http:") ? origin : runtimeDefault,
      );
    },
  );

  it("validates before confirmation and signs out only after a confirmed address is saved", async () => {
    vi.useFakeTimers({ now: new Date("2030-01-01T00:00:00.000Z") });
    try {
      const next = "https://next.example.test";
      const registry = AtomRegistry.make();
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(signInResponse())
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      const session = createWsConnectSessionController({ registry, fetch });
      const save = vi.fn(async (_value: string | null) => {});
      const settings = createWsConnectAddressController({
        registry,
        session,
        buildDefault: origin,
        storage: { load: async () => ({ override: null, runtimeDefault: null }), save },
      });
      await settings.load();
      await session.signIn({ username: "admin", password: "fixture-password" });

      const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
      expect(await settings.change(`${next}/path`, confirm)).toBe("invalid");
      expect(await settings.change(`${next}\n`, confirm)).toBe("invalid");
      expect(await settings.change("\t", confirm)).toBe("invalid");
      expect(await settings.change(" ".repeat(2_049), confirm)).toBe("invalid");
      expect(confirm).not.toHaveBeenCalled();
      expect(await settings.change(next, confirm)).toBe("cancelled");
      expect(save).not.toHaveBeenCalled();
      save.mockRejectedValueOnce(new Error("write failed"));
      expect(await settings.change(next, confirm)).toBe("failed");
      expect(registry.get(wsConnectOriginAtom)).toBe(origin);
      expect(registry.get(wsConnectAccountAtom).account).not.toBeNull();

      expect(await settings.change(`${next}/`, confirm)).toBe("saved");
      expect(confirm).toHaveBeenLastCalledWith(origin, next);
      expect(save).toHaveBeenLastCalledWith(next);
      expect(registry.get(wsConnectAddressAtom)).toMatchObject({
        override: next,
        origin: next,
        source: "custom",
      });
      expect(registry.get(wsConnectAccountAtom).account).toBeNull();
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
        `${origin}/v1/ws-connect/auth/login`,
        `${origin}/v1/ws-connect/auth/logout`,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows another tab's relay address and drops the old session and its work", async () => {
    const key = "t3code.wsConnectUrl";
    const next = "https://next.example.test";
    const fallback = "https://default.example.test";
    const values = new Map([[key, origin]]);
    const localStorage = {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => values.set(name, value),
      removeItem: (name: string) => values.delete(name),
    };
    const page = Object.assign(new EventTarget(), {
      location: new URL("https://app.t3.codes"),
      localStorage,
    });
    const notify = (key: string | null, storageArea = localStorage) =>
      page.dispatchEvent(Object.assign(new Event("storage"), { key, storageArea }));
    const pendingUsers = Promise.withResolvers<Response>();
    const usersRequested = Promise.withResolvers<void>();
    const paths = WS_CONNECT_AUTH_PATHS;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === paths.login) return signInResponse();
      if (pathname === paths.users) {
        usersRequested.resolve();
        return pendingUsers.promise;
      }
      return new Response(null, { status: 204 });
    });
    const registry = AtomRegistry.make();
    const session = createWsConnectSessionController({ registry, fetch });
    const settings = createWsConnectAddressController({
      registry,
      session,
      buildDefault: fallback,
      storage: createWebWsConnectAddressStorage(page, fetch),
    });
    vi.useFakeTimers({ now: new Date("2030-01-01T00:00:00.000Z") });
    try {
      await settings.load();
      await session.signIn({ username: "admin", password: "fixture-password" });
      const managed = registry.get(managedRelaySessionAtom);
      assert(managed?.kind === "ws-connect");
      const store = getConnectRegistryStore(registry);
      const pageSnapshot = { items: [], nextCursor: null };
      store.patchActiveSlot(
        { id: managed.accountId, origin, teamAdmin: true, lifetime: managed.registryLifetime! },
        "private",
        { projects: pageSnapshot, packages: pageSnapshot },
      );
      const users = session.listUsers();
      const decision = Promise.withResolvers<boolean>();
      const pendingChange = settings.change("https://draft.example.test", () => decision.promise);
      try {
        await usersRequested.promise;
        localStorage.setItem(key, next);
        notify("unrelated-setting");
        notify(null, { ...localStorage });
        expect(registry.get(wsConnectOriginAtom)).toBe(origin);
        expect(registry.get(managedRelaySessionAtom) === managed).toBe(true);
        expect(registry.get(wsConnectAccountAtom).pending).toBe("listUsers");
        expect(store.getSpaceSnapshot("private").projects).toEqual(pageSnapshot);

        notify(key);
        expect(registry.get(wsConnectOriginAtom)).toBe(next);
        expect(registry.get(wsConnectAddressAtom)).toMatchObject({ override: next, origin: next });
        expect(registry.get(managedRelaySessionAtom)).toBeNull();
        expect(registry.get(wsConnectAccountAtom)).toMatchObject({ account: null, pending: null });
        expect(store.getSpaceSnapshot("private")).toMatchObject({ projects: null, packages: null });
      } finally {
        decision.resolve(true);
        pendingUsers.resolve(Response.json({ users: [] }));
        await users;
      }
      expect(await pendingChange).toBe("cancelled");
      expect(localStorage.getItem(key)).toBe(next);
      expect(registry.get(wsConnectAccountAtom).users).toBeNull();
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
        `${origin}${paths.login}`,
        `${origin}${paths.users}`,
        `${origin}${paths.logout}`,
      ]);

      localStorage.removeItem(key);
      notify(null);
      expect(registry.get(wsConnectAddressAtom)).toMatchObject({
        override: null,
        origin: fallback,
      });
    } finally {
      await session.setOrigin(null);
      registry.dispose();
      vi.useRealTimers();
    }
  });
});

describe("createDesktopWsConnectSessionStorage", () => {
  it("returns undefined in browser environments without a desktop bridge", () => {
    expect(createDesktopWsConnectSessionStorage(undefined)).toBeUndefined();
    expect(createDesktopWsConnectSessionStorage({})).toBeUndefined();
  });

  it("loads valid tokens and forwards redacted storage outcomes", async () => {
    const getWsConnectSession = vi
      .fn<NonNullable<DesktopBridge["getWsConnectSession"]>>()
      .mockResolvedValueOnce({ status: "ready", token: validToken })
      .mockResolvedValueOnce({ status: "ready", token: "not-a-valid-token" })
      .mockResolvedValueOnce({ status: "clearFailed" });
    const setWsConnectSession = vi
      .fn<NonNullable<DesktopBridge["setWsConnectSession"]>>()
      .mockResolvedValueOnce("saved")
      .mockResolvedValueOnce("launchOnly")
      .mockResolvedValueOnce("clearFailed");

    const storage = createDesktopWsConnectSessionStorage({
      getWsConnectSession,
      setWsConnectSession,
    });
    expect(storage).toBeDefined();

    expect(await storage!.load(origin)).toEqual({ status: "ready", token: validToken });
    expect(await storage!.load(origin)).toEqual({ status: "ready", token: null });
    expect(await storage!.load(origin)).toEqual({ status: "clearFailed" });

    await expect(storage!.save(origin, validToken)).resolves.toBe("saved");
    await expect(storage!.save(origin, validToken)).resolves.toBe("launchOnly");
    await expect(storage!.clear(origin, validToken)).resolves.toBe("clearFailed");

    expect(getWsConnectSession).toHaveBeenCalledWith(origin);
    expect(setWsConnectSession).toHaveBeenNthCalledWith(1, {
      operation: "save",
      origin,
      token: validToken,
    });
    expect(setWsConnectSession).toHaveBeenNthCalledWith(2, {
      operation: "save",
      origin,
      token: validToken,
    });
    expect(setWsConnectSession).toHaveBeenNthCalledWith(3, {
      operation: "clear",
      origin,
      token: validToken,
    });
  });

  it("keeps a sign-in for this launch when the desktop bridge refuses the save", async () => {
    vi.useFakeTimers({ now: new Date("2030-01-01T00:00:00.000Z") });
    const registry = AtomRegistry.make();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(signInResponse());
    const storage = createDesktopWsConnectSessionStorage({
      getWsConnectSession: async () => ({ status: "ready", token: null }),
      setWsConnectSession: async () => "launchOnly",
    });
    const controller = createWsConnectSessionController({ registry, origin, fetch, storage });

    try {
      await controller.signIn({ username: account.username, password: "fixture-password" });
      expect(registry.get(wsConnectAccountAtom)).toMatchObject({
        account,
        storageIssue: "launchOnly",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
