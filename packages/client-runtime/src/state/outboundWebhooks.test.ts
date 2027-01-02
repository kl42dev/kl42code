import { OutboundWebhookError } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  allowWebhookAddress,
  webhookAllowanceForError,
  webhookAllowanceForUrl,
} from "./outboundWebhooks.ts";

const closed = { allowLoopback: false, allowed: [] };
const loopback = { type: "loopback" };
const host = (name: string) => ({ type: "host", host: name });

it.each([
  ["https://hooks.slack.com/services/x", closed, undefined],
  ["http://localhost:3000/hook", closed, loopback],
  ["http://127.0.0.1/hook", closed, loopback],
  ["http://[::1]:3000/hook", closed, loopback],
  ["http://localhost:3000/hook", { allowLoopback: true, allowed: [] }, undefined],
  ["http://192.168.1.20/hook", closed, host("192.168.1.20")],
  ["http://172.32.0.1/hook", closed, undefined],
  ["http://100.89.1.2/hook", closed, host("100.89.1.2")],
  ["http://[fd00::5]/hook", closed, host("fd00::5")],
  ["http://NAS.local./hook", closed, host("nas.local")],
  ["http://nas/hook", closed, host("nas")],
  ["http://nas/hook", { allowLoopback: false, allowed: ["nas"] }, undefined],
  ["http://192.168.1.20/", { allowLoopback: false, allowed: ["192.168.0.0/16"] }, undefined],
  ["not a url", closed, undefined],
])("%s with %o needs %o", (url, network, expected) => {
  expect(webhookAllowanceForUrl(url, network)).toEqual(expected);
});

it("asks about a public name that the server found on a private network", () => {
  const url = "https://box.tailnet.ts.net/hook";
  const refused = new OutboundWebhookError({ reason: "address_blocked", message: "" });
  const allowance = webhookAllowanceForError(refused, url);
  expect(allowance).toEqual(host("box.tailnet.ts.net"));
  const network = { allowLoopback: false, allowed: ["nas"] };
  expect(allowWebhookAddress(network, allowance!)).toEqual({
    allowLoopback: false,
    allowed: ["nas", "box.tailnet.ts.net"],
  });
  // Allowing an address does not make plain http on the internet acceptable.
  const plaintext = new OutboundWebhookError({ reason: "plaintext_not_allowed", message: "" });
  expect(webhookAllowanceForError(plaintext, url)).toBeUndefined();
});
