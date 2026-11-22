import { describe, expect, it, vi } from "vite-plus/test";

import { createDesktopWsConnectSessionStorage } from "./wsConnect";

const origin = "https://connect.example.test";
const validToken = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

describe("createDesktopWsConnectSessionStorage", () => {
  it("returns undefined in browser environments without a desktop bridge", () => {
    expect(createDesktopWsConnectSessionStorage(origin, undefined)).toBeUndefined();
    expect(createDesktopWsConnectSessionStorage(origin, {})).toBeUndefined();
  });

  it("loads valid tokens, rejects malformed values, and tolerates unavailable safe storage", async () => {
    const getWsConnectSession = vi
      .fn<(origin: string) => Promise<string | null>>()
      .mockResolvedValueOnce(validToken)
      .mockResolvedValueOnce("not-a-valid-token")
      .mockResolvedValueOnce(null);
    const setWsConnectSession = vi
      .fn<(input: { readonly origin: string; readonly token: string | null }) => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const storage = createDesktopWsConnectSessionStorage(origin, {
      getWsConnectSession,
      setWsConnectSession,
    });
    expect(storage).toBeDefined();

    expect(await storage!.load()).toBe(validToken);
    expect(await storage!.load()).toBeNull();
    expect(await storage!.load()).toBeNull();

    await expect(storage!.save(validToken)).resolves.toBeUndefined();
    await expect(storage!.save(validToken)).resolves.toBeUndefined();
    await expect(storage!.save(null)).resolves.toBeUndefined();

    expect(getWsConnectSession).toHaveBeenCalledWith(origin);
    expect(setWsConnectSession).toHaveBeenNthCalledWith(1, { origin, token: validToken });
    expect(setWsConnectSession).toHaveBeenNthCalledWith(2, { origin, token: validToken });
    expect(setWsConnectSession).toHaveBeenNthCalledWith(3, { origin, token: null });
  });
});
