import { expect, it } from "vite-plus/test";

import { parseOutboundWebhookNetworkEntry } from "./outboundWebhookNetwork.ts";

it.each([
  ["nas.local", "hostname"],
  ["192.168.1.20", "192.168.1.20/32"],
  ["100.64.0.0/10", "100.64.0.0/10"],
  ["fd00::5", "fd00::5/128"],
  ["fd00:1::/32", "fd00:1::/32"],
  // Too wide to be one network.
  ["0.0.0.0/0", undefined],
  ["fd00::/8", undefined],
  // Almost certainly a typo, or a form that other parsers read as another address.
  ["192.168.1.20/24", undefined],
  ["127.1", undefined],
  ["010.0.0.1", undefined],
  ["https://nas.local", undefined],
  ["*.local", undefined],
  ["", undefined],
])("reads %s as %s", (value, expected) => {
  const entry = parseOutboundWebhookNetworkEntry(value);
  expect(entry?.type === "network" ? `${entry.address}/${entry.prefix}` : entry?.type).toBe(
    expected,
  );
});
