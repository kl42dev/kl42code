// @effect-diagnostics nodeBuiltinImport:off - the test receiver is a real socket
import type * as NodeDns from "node:dns";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";
import type { OutboundWebhookNetwork } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { layer, makeLookup, WebhookTransport } from "./webhookTransport.ts";

const closed: OutboundWebhookNetwork = { allowLoopback: false, allowed: [] };
const allow = (...allowed: ReadonlyArray<string>) => ({ allowLoopback: false, allowed });
const loopback: OutboundWebhookNetwork = { allowLoopback: true, allowed: [] };

describe("webhookTransport", () => {
  it.effect.each([
    ["https://93.184.215.14/", closed, "ok"],
    ["http://93.184.215.14/", closed, "plaintext"],
    ["https://[2606:4700::1111]/", closed, "ok"],
    // Private networks, NetBird and Tailscale included, only when they are listed.
    ["http://192.168.1.20/", closed, "private"],
    ["http://192.168.1.20/", allow("192.168.1.0/24"), "ok"],
    ["http://192.168.1.20/", allow("10.0.0.0/8"), "private"],
    ["http://100.89.1.2/", closed, "private"],
    ["http://100.89.1.2/", allow("100.64.0.0/10"), "ok"],
    ["http://[fd00::5]/", closed, "private"],
    ["http://[fd00::5]/", allow("fd00::/32"), "ok"],
    ["http://127.0.0.1/", closed, "loopback"],
    ["http://127.0.0.1/", loopback, "ok"],
    ["http://127.0.0.1/", allow("127.0.0.0/8"), "loopback"],
    ["http://[::1]/", closed, "loopback"],
    // Other spellings of the same addresses.
    ["http://2130706433/", closed, "loopback"],
    ["http://[::ffff:127.0.0.1]/", closed, "loopback"],
    ["http://[::ffff:192.168.1.20]/", closed, "private"],
    ["https://[64:ff9b::7f00:1]/", closed, "private"],
    // Cloud metadata services. Nothing opens them.
    ["http://169.254.169.254/", allow("169.254.0.0/16"), "link_local"],
    ["http://[::ffff:169.254.169.254]/", allow("169.254.0.0/16", "::ffff:a9fe:a9fe"), "link_local"],
    ["http://[fe80::1]/", allow("fe80::/32"), "link_local"],
  ] as const)("%s with %o is %s", ([url, network, expected]) =>
    Effect.gen(function* () {
      const transport = yield* WebhookTransport;
      const result = yield* transport
        .check(new URL(url), network)
        .pipe(Effect.match({ onSuccess: () => "ok", onFailure: (error) => error.reason }));
      assert.equal(result, expected);
    }).pipe(Effect.provide(layer)),
  );

  const connect = (
    network: OutboundWebhookNetwork,
    protocol: string,
    ...addresses: ReadonlyArray<string>
  ) => {
    const answers: NodeDns.LookupAddress[] = addresses.map((address) => ({ address, family: 4 }));
    let result: unknown;
    makeLookup(protocol, network, (_host, _options, callback) => callback(null, answers))(
      "hooks.example",
      { all: true },
      (error, address) => {
        result = error ?? address;
      },
    );
    return result;
  };

  it("checks the address a name resolves to as it connects", () => {
    const rejected = { _tag: "WebhookAddressRejected" };
    assert.deepEqual(connect(closed, "https:", "93.184.215.14"), [
      { address: "93.184.215.14", family: 4 },
    ]);
    // The name answered with a public address when it was checked, and now with a private one.
    assert.include(connect(closed, "https:", "192.168.1.20"), { ...rejected, reason: "private" });
    assert.include(connect(closed, "https:", "93.184.215.14", "127.0.0.1"), {
      ...rejected,
      reason: "loopback",
    });
    // An allowed name may be private, but never link-local.
    assert.isArray(connect(allow("hooks.example"), "http:", "192.168.1.20"));
    assert.include(connect(allow("hooks.example"), "http:", "169.254.169.254"), {
      ...rejected,
      reason: "link_local",
    });
  });

  it.live("posts to this machine only when allowed, and never follows a redirect", () =>
    Effect.gen(function* () {
      const received: Array<{ url: string | undefined; id: unknown; body: string }> = [];
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const created = NodeHttp.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => (body += chunk));
            request.on("end", () => {
              received.push({ url: request.url, id: request.headers["webhook-id"], body });
              response.writeHead(request.url === "/moved" ? 302 : 200, { location: "/secret" });
              response.end("internal page");
            });
          });
          created.listen(0, "127.0.0.1", () => resume(Effect.succeed(created)));
        }),
        (created) =>
          Effect.callback<void>((resume) => void created.close(() => resume(Effect.void))),
      );
      const { port } = server.address() as NodeNet.AddressInfo;
      const transport = yield* WebhookTransport;
      const post = (host: string, path: string, network: OutboundWebhookNetwork) =>
        transport.send({
          url: `http://${host}:${port}${path}`,
          headers: { "webhook-id": "evt_1" },
          body: '{"a":1}',
          network,
        });

      const blocked = { type: "error", error: "blocked_address" } as const;
      assert.deepEqual(yield* post("127.0.0.1", "/hook", closed), blocked);
      assert.deepEqual(yield* post("localhost", "/hook", closed), blocked);
      assert.deepEqual(received, []);
      assert.include(yield* post("127.0.0.1", "/hook", loopback), { status: 200 });
      assert.include(yield* post("127.0.0.1", "/moved", loopback), { status: 302 });
      assert.deepEqual(received, [
        { url: "/hook", id: "evt_1", body: '{"a":1}' },
        { url: "/moved", id: "evt_1", body: '{"a":1}' },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
