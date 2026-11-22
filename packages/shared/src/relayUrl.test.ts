import { describe, expect, it } from "vite-plus/test";

import { isSecureRelayUrl, normalizeSecureRelayUrl, normalizeWsConnectUrl } from "./relayUrl.ts";

describe("normalizeSecureRelayUrl", () => {
  it("normalizes secure relay origins", () => {
    expect(normalizeSecureRelayUrl(" https://relay.example.test/// ")).toBe(
      "https://relay.example.test",
    );
    expect(normalizeSecureRelayUrl("https://relay.example.test:8443/")).toBe(
      "https://relay.example.test:8443",
    );
  });

  it.each([
    "http://relay.example.test",
    "https://user:password@relay.example.test",
    "https://relay.example.test/path",
  ])("rejects unsafe relay URL %s", (value) => {
    expect(normalizeSecureRelayUrl(value)).toBeNull();
    expect(isSecureRelayUrl(value)).toBe(false);
  });
});

describe("normalizeWsConnectUrl", () => {
  it.each([
    [" HTTPS://Relay.Example.Test:443/// ", "https://relay.example.test"],
    ["http://localhost:8940/", "http://localhost:8940"],
    ["http://127.0.0.2", "http://127.0.0.2"],
    ["http://[::1]:8940", "http://[::1]:8940"],
    ["https://[2001:db8::1]:8443", "https://[2001:db8::1]:8443"],
    ["https://bücher.example", "https://xn--bcher-kva.example"],
    ["https://relay.example.test".padEnd(2_048, "/"), "https://relay.example.test"],
    ["https://relay.example.test".padEnd(2_049, " "), null],
    [`https://${"ü.".repeat(300)}example.test`, null],
    ["\thttps://relay.example.test", null],
    ["https://relay.example.test\n", null],
    ["https://relay.example.test\u0000", null],
    ["https://relay.example.test/\u007f/", null],
    ["https://relay.example.test\u009f", null],
    ["https://relay.example.test:0", null],
    ["http://localhost:00", null],
    ["http://relay.example.test", null],
    ["http://0.0.0.0", null],
    ["http://localhost.example.test", null],
    ["https://@relay.example.test", null],
    ["https://user@relay.example.test", null],
    ["https://relay.example.test/path/..", null],
    ["https://relay.example.test/?", null],
    ["https://relay.example.test/#", null],
    ["https://relay.example.test\\", null],
    ["https:///relay.example.test", null],
    ["javascript:alert(1)", null],
    ["file:///tmp/relay", null],
  ])("normalizes %s to %s", (value, expected) => {
    expect(normalizeWsConnectUrl(value)).toBe(expected);
  });
});
