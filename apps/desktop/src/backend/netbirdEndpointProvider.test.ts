import { assert, describe, it } from "@effect/vitest";
import { resolveNetbirdAdvertisedEndpoints } from "./netbirdEndpointProvider.ts";

describe("NetBird endpoint identity", () => {
  it("advertises only the NetBird address present on a local external interface", () => {
    const networkInterfaces = {
      utun4: [
        { address: "100.101.102.103", family: "IPv4", internal: false },
        { address: "100.64.0.2", family: "IPv4", internal: false },
      ],
    };
    const resolve = (address: string | null) =>
      resolveNetbirdAdvertisedEndpoints({
        port: 3773,
        address,
        networkInterfaces,
      });
    assert.deepEqual(
      resolve("100.101.102.103").map((e) => e.httpBaseUrl),
      ["http://100.101.102.103:3773/"],
    );
    assert.deepEqual(resolve(null), []);
    assert.deepEqual(resolve("100.101.102.104"), []);
    assert.deepEqual(resolve("invalid"), []);
    assert.deepEqual(
      resolveNetbirdAdvertisedEndpoints({
        port: 3773,
        address: "127.0.0.1",
        networkInterfaces: { lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }] },
      }),
      [],
    );
  });
});
