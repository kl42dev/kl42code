import { expect, it } from "@effect/vitest";
import { decodeEnvironmentTransfer } from "@t3tools/contracts";
import {
  environmentTransferRouteLabel,
  environmentTransferUnavailableReason,
  linkedEnvironmentTransferSummary,
  previewEnvironmentTransfer,
  prepareLinkedEnvironmentTransfer,
} from "./transfer.ts";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { BearerConnectionProfile, type ConnectionRoute } from "./catalog.ts";
import { BearerConnectionTarget, RelayConnectionTarget, SshConnectionTarget } from "./model.ts";
import { importEnvironmentTransfer } from "./transfer.ts";
import * as Effect from "effect/Effect";
import { ConnectionBlockedError, ConnectionTransientError } from "./model.ts";

it.effect("retains successes and skips duplicates while continuing after a rejected code", () =>
  Effect.gen(function* () {
    const entry = {
      environmentId: "one",
      label: "One",
      routes: [{ kind: "netbird", url: "http://100.80.1.1:3773" }],
      pairingCode: "fixture",
      expiresAt: "2099-11-09T12:05:00Z",
    };
    const transfer = decodeEnvironmentTransfer(
      JSON.stringify({
        version: 1,
        environments: [
          entry,
          entry,
          { ...entry, environmentId: "two" },
          { ...entry, environmentId: "three" },
          { ...entry, environmentId: "four" },
          { ...entry, environmentId: "expired", expiresAt: "1960-01-01T00:00:00Z" },
        ],
      }),
    );
    const redeemed: string[] = [];
    const results = yield* importEnvironmentTransfer(transfer, new Set(), (input) =>
      Effect.gen(function* () {
        redeemed.push(input.expectedEnvironmentId!);
        if (input.expectedEnvironmentId === "two")
          return yield* new ConnectionBlockedError({
            reason: "authentication",
            detail: "Rejected code",
          });
        if (input.expectedEnvironmentId === "four")
          return yield* new ConnectionTransientError({ reason: "network", detail: "No route" });
        return input.expectedEnvironmentId!;
      }),
    );
    expect(redeemed).toEqual(["one", "two", "three", "four"]);
    expect(results.map((row) => row.status)).toEqual([
      "imported",
      "duplicate",
      "code-rejected",
      "imported",
      "route-unavailable",
      "expired",
    ]);
  }),
);

it("previews duplicates and expiration without redeeming credentials", () => {
  const entry = {
    environmentId: "one",
    label: "One",
    routes: [{ kind: "netbird", url: "http://100.80.1.1:3773" }],
    pairingCode: "fixture",
    expiresAt: "2026-11-09T12:05:00Z",
  };
  const transfer = decodeEnvironmentTransfer(
    JSON.stringify({
      version: 1,
      environments: [entry, entry, { ...entry, environmentId: "two" }],
    }),
  );
  expect(
    previewEnvironmentTransfer(transfer, new Set(), Date.parse("2026-11-09T12:00:00Z")).map(
      (row) => row.status,
    ),
  ).toEqual(["ready", "duplicate", "ready"]);
  expect(
    previewEnvironmentTransfer(
      transfer,
      new Set([transfer.environments[0]!.environmentId]),
      Date.parse("2026-11-09T12:05:00Z"),
    ).map((row) => row.status),
  ).toEqual(["duplicate", "duplicate", "expired"]);
});

it("labels exported routes by the network a receiving device needs", () => {
  expect(
    [
      { kind: "lan", url: "http://192.168.0.111:3773" },
      { kind: "tailscale", url: "https://mac.tail1234.ts.net" },
      { kind: "netbird", url: "http://100.80.1.1:3773" },
      { kind: "other", url: "http://100.101.9.107:3773/" },
      { kind: "other", url: "https://box.ts.net" },
      { kind: "other", url: "https://t3.example.com" },
    ].map((route) => environmentTransferRouteLabel(route as never)),
  ).toEqual(["LAN", "Tailscale", "NetBird", "VPN", "Tailscale", "Public"]);
});

it("explains why an environment has no address to transfer", () => {
  const environmentId = EnvironmentId.make("desk");
  const loopback: ConnectionRoute = {
    target: new BearerConnectionTarget({ environmentId, label: "Desk", connectionId: "local" }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: "local",
        environmentId,
        label: "Desk",
        httpBaseUrl: "http://127.0.0.1:3773/",
        wsBaseUrl: "ws://127.0.0.1:3773/",
      }),
    ),
  };
  const ssh: ConnectionRoute = {
    target: new SshConnectionTarget({ environmentId, label: "Desk", connectionId: "ssh" }),
    profile: Option.none(),
  };
  const relay: ConnectionRoute = {
    target: new RelayConnectionTarget({ environmentId, label: "Desk" }),
    profile: Option.none(),
  };
  const reason = (first: ConnectionRoute, ...rest: ConnectionRoute[]) =>
    environmentTransferUnavailableReason({ ...first, alternateRoutes: rest, enabled: true });
  expect([reason(ssh, loopback), reason(relay), reason(loopback, relay)]).toEqual([
    "SSH or local only, no address to transfer",
    "T3 Connect only, no address to transfer",
    "Local or T3 Connect only, no address to transfer",
  ]);
});

it("filters saved environments from linked transfer results", () => {
  const entry = decodeEnvironmentTransfer(
    JSON.stringify({
      version: 1,
      environments: [
        {
          environmentId: "one",
          label: "One",
          routes: [{ kind: "other", url: "http://m5air.nb.dev.lukacin.com:3773" }],
          pairingCode: "first",
          expiresAt: "2099-01-01T00:00:00Z",
        },
      ],
    }),
  ).environments[0]!;
  const unavailable = {
    environmentId: EnvironmentId.make("offline"),
    label: "Offline",
    reason: "Unreachable",
  };
  const ipEntry = {
    ...entry,
    environmentId: EnvironmentId.make("two"),
    routes: [{ kind: "other" as const, url: "http://100.101.9.107:3773" }],
  };
  const result = prepareLinkedEnvironmentTransfer(
    {
      transfer: {
        version: 1,
        environments: [entry, ipEntry, { ...entry, environmentId: EnvironmentId.make("saved") }],
      },
      unavailable: [unavailable, { ...unavailable, environmentId: EnvironmentId.make("saved") }],
      excludedCount: 4,
    },
    new Set([EnvironmentId.make("saved")]),
  );
  expect(result.transfer?.environments).toEqual([entry, ipEntry]);
  expect(linkedEnvironmentTransferSummary(result)).toBe(
    "2 new, 6 already on this device, 1 unavailable",
  );
  expect(
    previewEnvironmentTransfer(result.transfer!, new Set(), Date.parse("2026-11-15T12:00:00Z")).map(
      (row) => row.status,
    ),
  ).toEqual(["ready", "ready"]);
  expect(result.unavailable).toEqual([unavailable]);
  expect(
    prepareLinkedEnvironmentTransfer(
      result,
      new Set([entry.environmentId, ipEntry.environmentId, unavailable.environmentId]),
    ),
  ).toEqual({ transfer: null, unavailable: [], excludedCount: 9 });
  // Older servers do not report what they skipped.
  expect(
    linkedEnvironmentTransferSummary(
      prepareLinkedEnvironmentTransfer({ transfer: null, unavailable: [] }, new Set()),
    ),
  ).toBe("0 new, 0 unavailable");
});
