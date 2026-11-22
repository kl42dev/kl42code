import {
  createWsConnectSessionController,
  wsConnectAccountAtom,
} from "@t3tools/client-runtime/relay";
import type { DesktopBridge } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { createDesktopWsConnectSessionStorage } from "./wsConnect";

const origin = "https://connect.example.test";
const validToken = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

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
    const account = {
      userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
      username: "admin",
      role: "admin",
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ accessToken: validToken, account, expiresAt: "2030-01-01T00:10:00.000Z" }),
      );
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
