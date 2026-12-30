import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import {
  PersonalHostLabel,
  PersonalHostOrigin,
  PersonalHostOrigins,
} from "./personalHostAccess.ts";

const isOrigin = Schema.is(PersonalHostOrigin);
const isOrigins = Schema.is(PersonalHostOrigins);
const isLabel = Schema.is(PersonalHostLabel);

it.each([
  "https://mac.example.com",
  "https://mac.example.com:8443",
  "https://192.168.1.5:3773",
  "http://10.0.0.5:3773",
  "http://172.16.0.1",
  "http://172.31.255.254",
  "http://192.168.1.5:3773",
  "http://100.64.0.1:3773",
  "http://100.127.255.254:3773",
  "http://169.254.10.20",
  "http://mac.tailnet.ts.net:3773",
  "http://mac.local:3773",
  "http://mac.internal",
  "http://mac.lan",
  "http://mac.home.arpa",
  "http://studio:3773",
  "http://[fd7a:115c:a1e0::1]:3773",
  "http://[fc00::1]",
  "http://[fe80::1]",
  "http://[febf::1]",
])("accepts the origin %s", (origin) => {
  expect(isOrigin(origin)).toBe(true);
});

it.each([
  // Public plaintext
  "http://mac.example.com",
  "http://internal.example.com",
  "http://ts.net",
  "http://notts.net",
  "http://8.8.8.8",
  "http://172.15.0.1",
  "http://172.32.0.1",
  "http://100.63.0.1",
  "http://100.128.0.1",
  "http://[2606:4700::1111]",
  // Not an address a client can reach
  "http://*",
  "http://*.local",
  "https://*",
  "https://*.example.com",
  "http://mac.local:0",
  "https://example.com:0",
  // Loopback and wildcard, over either scheme
  "http://localhost:3773",
  "https://localhost",
  "https://localhost.",
  "https://app.localhost",
  "http://127.0.0.1:3773",
  "https://127.8.0.1",
  "http://[::1]:3773",
  "https://[::1]",
  "https://[::ffff:7f00:1]",
  "http://[::ffff:7fff:1]",
  "http://[::ffff:c0a8:101]",
  "http://0.0.0.0:3773",
  "https://0.0.0.0",
  "https://0.1.2.3",
  "https://[::]",
  "https://[::ffff:0:0]",
  // Ranges and names that are neither public nor private
  "http://192.0.2.1",
  "http://198.51.100.1",
  "http://203.0.113.1",
  "http://198.18.0.1",
  "http://192.0.0.1",
  "http://224.0.0.1",
  "http://239.255.255.250",
  "http://240.0.0.1",
  "http://255.255.255.255",
  "http://[ff02::1]",
  "http://[fec0::1]",
  "http://[2001:db8::1]",
  "http://[::7f00:1]",
  "http://mac.example",
  "http://mac.test",
  "http://mac.onion",
  // Not canonical
  "https://mac.example.com/",
  "https://mac.example.com/path",
  "https://mac.example.com?x=1",
  "https://mac.example.com#x",
  "https://user@mac.example.com",
  "https://MAC.example.com",
  "https://mac.example.com:443",
  "http://mac.local.",
  "http://192.168.1",
  "http://0x7f.1",
  "http://2130706433",
  "ws://192.168.1.5",
  "file:///etc/passwd",
  "null",
  "",
])("refuses the origin %s", (origin) => {
  expect(isOrigin(origin)).toBe(false);
});

it("bounds an enrollment to 1-8 unique origins", () => {
  const origins = Array.from({ length: 9 }, (_, index) => `https://mac-${index}.example.com`);
  expect(isOrigins([])).toBe(false);
  expect(isOrigins(origins.slice(0, 8))).toBe(true);
  expect(isOrigins(origins)).toBe(false);
  expect(isOrigins([origins[0], origins[0]])).toBe(false);
});

it.each([
  ["Studio Mac", true],
  ["李小龍 💻", true],
  ["x".repeat(128), true],
  ["x".repeat(129), false],
  ["   ", false],
  ["", false],
  ["line\nbreak", false],
  ["nul\u0000", false],
  ["override\u202e", false],
])("validates the label %j", (label, valid) => {
  expect(isLabel(label)).toBe(valid);
});
