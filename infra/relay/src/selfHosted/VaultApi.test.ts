import { describe, expect, it } from "@effect/vitest";
import * as NetAddress from "effect/net/NetAddress";

import { decideVaultTransport, type VaultTransportInput } from "./VaultApi.ts";

const origin = "https://vault.example.test";
const otherOrigin = "https://other.example.test";
const proxy = NetAddress.ipFromStringUnsafe("127.0.0.1");
const forwarded = ["x-forwarded-proto", "https"];
const browser = [...forwarded, "Origin", origin];
const preflight = [...browser, "Access-Control-Request-Method", "PATCH"];
const baseline = {
  rawHeaders: browser,
  peer: "127.0.0.1",
  trustedProxy: proxy,
  allowedOrigins: [origin],
  method: "GET",
} satisfies VaultTransportInput;

describe("Vault transport admission", () => {
  it.each([
    ["no socket source", { rawHeaders: undefined }, "vault_unavailable"],
    ["missing actual peer", { peer: undefined }, "vault_unavailable"],
    ["absent trusted proxy", { trustedProxy: undefined }, "vault_unavailable"],
    ["invalid actual peer", { peer: "localhost" }, "vault_unavailable"],
    [
      "untrusted peer with spoofed headers",
      {
        peer: "127.0.0.2",
        rawHeaders: [...browser, "x-real-ip", "127.0.0.1", "forwarded", "proto=https"],
      },
      "vault_unavailable",
    ],
    ["missing protocol", { rawHeaders: ["Origin", origin] }, "vault_unavailable"],
    ["insecure protocol", { rawHeaders: ["x-forwarded-proto", "http"] }, "vault_unavailable"],
    ["non-exact protocol", { rawHeaders: ["x-forwarded-proto", "HTTPS"] }, "vault_unavailable"],
    [
      "combined protocol",
      { rawHeaders: ["x-forwarded-proto", "https, https"] },
      "vault_unavailable",
    ],
    [
      "duplicate mixed-case protocol",
      { rawHeaders: [...browser, "X-Forwarded-Proto", "https"] },
      "vault_unavailable",
    ],
    ["invalid raw pairs", { rawHeaders: [...browser, "Origin"] }, "vault_unavailable"],
    ["denied origin", { rawHeaders: [...forwarded, "origin", otherOrigin] }, "forbidden"],
    ["repeated origin", { rawHeaders: [...browser, "origin", origin] }, "forbidden"],
    ["noncanonical origin", { rawHeaders: [...forwarded, "origin", origin + "/"] }, "forbidden"],
    [
      "untrusted installed app",
      { rawHeaders: [...forwarded, "Origin", "t3code://app"] },
      "forbidden",
    ],
    [
      "explicit installed app",
      { rawHeaders: [...forwarded, "Origin", "t3code://app"], installedAppOrigin: "t3code://app" },
      { kind: "serve", origin: "t3code://app", preflight: false },
    ],
    ["browser method", {}, { kind: "serve", origin, preflight: false }],
    [
      "numeric mapped peer",
      { peer: "::ffff:127.0.0.1" },
      { kind: "serve", origin, preflight: false },
    ],
    [
      "native method",
      { rawHeaders: forwarded },
      { kind: "serve", origin: undefined, preflight: false },
    ],
    [
      "OPTIONS without origin",
      { method: "OPTIONS", rawHeaders: [...forwarded, "Access-Control-Request-Method", "GET"] },
      "forbidden",
    ],
    [
      "OPTIONS denied origin",
      {
        method: "OPTIONS",
        rawHeaders: [...forwarded, "Origin", otherOrigin, "Access-Control-Request-Method", "GET"],
      },
      "forbidden",
    ],
    [
      "OPTIONS bad protocol",
      { method: "OPTIONS", rawHeaders: [...preflight, "X-Forwarded-Proto", "https"] },
      "vault_unavailable",
    ],
    ["OPTIONS missing request method", { method: "OPTIONS", rawHeaders: browser }, "forbidden"],
    [
      "OPTIONS unrecognized request method",
      { method: "OPTIONS", rawHeaders: [...browser, "Access-Control-Request-Method", "DELETE"] },
      "forbidden",
    ],
    [
      "OPTIONS repeat request method",
      { method: "OPTIONS", rawHeaders: [...preflight, "access-control-request-method", "PATCH"] },
      "forbidden",
    ],
    [
      "OPTIONS unknown requested header",
      {
        method: "OPTIONS",
        rawHeaders: [...preflight, "Access-Control-Request-Headers", "authorization, dpop"],
      },
      "forbidden",
    ],
    [
      "OPTIONS repeated header occurrence",
      {
        method: "OPTIONS",
        rawHeaders: [
          ...preflight,
          "Access-Control-Request-Headers",
          "authorization",
          "Access-Control-Request-Headers",
          "content-type",
        ],
      },
      "forbidden",
    ],
    [
      "OPTIONS valid headers",
      {
        method: "OPTIONS",
        rawHeaders: [...preflight, "Access-Control-Request-Headers", "Authorization, content-type"],
      },
      { kind: "serve", origin, preflight: true },
    ],
    [
      "OPTIONS valid without requested headers",
      { method: "OPTIONS", rawHeaders: preflight },
      { kind: "serve", origin, preflight: true },
    ],
    [
      "unsupported actual method",
      { method: "DELETE" },
      { kind: "deny", code: "not_found", origin },
    ],
  ] satisfies ReadonlyArray<readonly [string, Partial<VaultTransportInput>, unknown]>)(
    "%s",
    (_scenario, input, expected) => {
      expect(decideVaultTransport({ ...baseline, ...input })).toEqual(
        typeof expected === "string"
          ? { kind: "deny", code: expected, origin: undefined }
          : expected,
      );
    },
  );
});
