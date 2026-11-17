import type { BrowserLinkTarget } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveLinkTarget } from "./browserLinkTarget";

const settings = vi.hoisted(() => ({ browserLinkTarget: "system" as BrowserLinkTarget }));

vi.mock("~/hooks/useSettings", () => ({
  ensureClientSettingsHydrated: vi.fn(async () => undefined),
  getClientSettings: () => settings,
}));

const click = { metaKey: false, ctrlKey: false };
const local = { event: click, canOpenInApp: true, environmentIsRemote: false };
const remote = { event: click, canOpenInApp: true, environmentIsRemote: true };
const loopback = "http://localhost:5173/";

describe("resolveLinkTarget", () => {
  it("leaves non-web schemes to the shell", () => {
    for (const url of ["mailto:someone@example.com", "vscode://file/x", "not a url"]) {
      expect(resolveLinkTarget({ url, ...remote, preference: "app" })).toBe("system");
    }
  });

  it.each([
    ["local loopback follows the system preference", { ...local, url: loopback }, "system"],
    [
      "local loopback follows the app preference",
      { ...local, url: loopback, preference: "app" },
      "app",
    ],
    ["remote loopback overrides the system preference", { ...remote, url: loopback }, "app"],
    ["remote IPv4 loopback", { ...remote, url: "http://127.0.0.1:3000/x" }, "app"],
    [
      "remote non-loopback follows the system preference",
      { ...remote, url: "https://example.com/" },
      "system",
    ],
    [
      "remote loopback without preview access",
      { ...remote, url: loopback, canOpenInApp: false },
      "system",
    ],
    [
      "remote loopback with cmd",
      { ...remote, url: loopback, event: { metaKey: true, ctrlKey: false } },
      "system",
    ],
    [
      "remote loopback with middle click",
      { ...remote, url: loopback, event: { ...click, button: 1 } },
      "system",
    ],
  ] as const)("%s", (_name, input, expected) => {
    expect(resolveLinkTarget({ preference: "system", ...input })).toBe(expected);
  });
});
