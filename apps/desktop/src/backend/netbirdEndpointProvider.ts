import * as NodeNet from "node:net";

import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { NetworkInterfaces } from "./DesktopNetworkInterfaces.ts";

const decodeStatus = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ netbirdIp: Schema.String })),
);

export const readNetbirdAddress = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const stdout = yield* spawner.string(
    ChildProcess.make("netbird", ["status", "--json"], { forceKillAfter: "500 millis" }),
  );
  const status = yield* decodeStatus(stdout);
  const address = status.netbirdIp.split("/")[0];
  return address && NodeNet.isIPv4(address) ? address : null;
}).pipe(
  Effect.timeout("3 seconds"),
  Effect.orElseSucceed(() => null),
);

export function resolveNetbirdAdvertisedEndpoints(input: {
  readonly port: number;
  readonly address: string | null;
  readonly networkInterfaces: NetworkInterfaces;
}) {
  if (
    !input.address ||
    !NodeNet.isIPv4(input.address) ||
    !Object.values(input.networkInterfaces).some((addresses) =>
      addresses?.some(
        (entry) =>
          !entry.internal &&
          entry.address === input.address &&
          (entry.family === "IPv4" || entry.family === 4),
      ),
    )
  )
    return [];

  const httpBaseUrl = `http://${input.address}:${input.port}`;
  return [
    createAdvertisedEndpoint({
      provider: { id: "netbird", label: "NetBird", kind: "private-network", isAddon: true },
      source: "desktop-addon",
      id: `netbird-ip:${httpBaseUrl}`,
      label: "NetBird IP",
      httpBaseUrl,
      reachability: "private-network",
      status: "available",
      description: "Reachable from devices on the same NetBird network.",
    }),
  ];
}
