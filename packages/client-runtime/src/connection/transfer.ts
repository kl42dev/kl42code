import * as Schema from "effect/Schema";
import type {
  EnvironmentId,
  EnvironmentTransfer,
  LinkedEnvironmentTransferResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import {
  ConnectionBlockedError,
  isLimitedTeamHost,
  ConnectionTransientError,
  type RuntimeConnectionTarget,
} from "./model.ts";
import type { PairingConnectionInput } from "./onboarding.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import { connectionRoutes, connectionRouteKind, routeHttpBaseUrl } from "./routes.ts";
import {
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";

const isTransientError = Schema.is(ConnectionTransientError);
const isBlockedError = Schema.is(ConnectionBlockedError);

export function environmentTransferRoutes(entry: ConnectionCatalogEntry<RuntimeConnectionTarget>) {
  return connectionRoutes(entry)
    .flatMap((route) => {
      if (isLimitedTeamHost(route.target)) return [];
      const url = routeHttpBaseUrl(route);
      const kind = connectionRouteKind(route);
      if (!url || kind === "loopback" || kind === "relay" || kind === "ssh") return [];
      return [
        {
          url,
          kind:
            kind === "tailnet"
              ? ("tailscale" as const)
              : kind === "lan"
                ? ("lan" as const)
                : ("other" as const),
        },
      ];
    })
    .filter(
      (route, index, routes) => routes.findIndex((other) => other.url === route.url) === index,
    );
}

/** Why an environment offers nothing to export, named by the only ways it can be reached. */
export function environmentTransferUnavailableReason(
  entry: ConnectionCatalogEntry,
  resolve: MFunctionType = mFallback,
): string {
  const kinds = new Set(connectionRoutes(entry).map(connectionRouteKind));
  const local = kinds.has("loopback");
  const relay = kinds.has("relay");
  if (kinds.has("ssh")) {
    if (local && relay)
      return resolve(msg("SSH or local or T3 Connect only, no address to transfer"));
    if (local) return resolve(msg("SSH or local only, no address to transfer"));
    if (relay) return resolve(msg("SSH or T3 Connect only, no address to transfer"));
    return resolve(msg("SSH only, no address to transfer"));
  }
  if (local && relay) return resolve(msg("Local or T3 Connect only, no address to transfer"));
  if (local) return resolve(msg("Local only, no address to transfer"));
  if (relay) return resolve(msg("T3 Connect only, no address to transfer"));
  return resolve(msg("No address to transfer"));
}

type EnvironmentTransferRoute = EnvironmentTransfer["environments"][number]["routes"][number];

/** "other" covers both VPN overlays (100.64.0.0/10, e.g. NetBird) and public hosts. */
export function environmentTransferRouteLabel(
  route: EnvironmentTransferRoute,
  resolve: MFunctionType = mFallback,
): string {
  switch (route.kind) {
    case "lan":
      return resolve(msg("LAN"));
    case "tailscale":
      return "Tailscale";
    case "netbird":
      return "NetBird";
    case "other": {
      const hostname = new URL(route.url).hostname;
      if (isTailnetHost(hostname)) return "Tailscale";
      if (isSharedAddressSpaceHost(hostname)) return resolve(msg("VPN"));
      return resolve(isPrivateNetworkHost(hostname) ? msg("LAN") : msg("Public"));
    }
  }
}

export type EnvironmentTransferStatus =
  | ReturnType<typeof previewEnvironmentTransfer>[number]["status"]
  | Effect.Success<ReturnType<typeof importEnvironmentTransfer>>[number]["status"];

/** `msg()` strings: pass each through the app's message resolver where it renders. */
export const environmentTransferStatusLabel: Record<EnvironmentTransferStatus, string> = {
  ready: msg("Ready"),
  duplicate: msg("Already saved"),
  expired: msg("Code expired"),
  imported: msg("Imported"),
  "code-rejected": msg("Code rejected"),
  "route-unavailable": msg("Address unreachable"),
  failed: msg("Failed"),
};

export const importEnvironmentTransfer = Effect.fn("connection.importEnvironmentTransfer")(
  function* <E, R>(
    transfer: EnvironmentTransfer,
    known: ReadonlySet<EnvironmentId>,
    register: (input: PairingConnectionInput) => Effect.Effect<EnvironmentId, E, R>,
  ) {
    const seen = new Set(known);
    return yield* Effect.forEach(
      transfer.environments,
      (entry) =>
        Effect.gen(function* () {
          if (seen.has(entry.environmentId))
            return { environmentId: entry.environmentId, status: "duplicate" as const };
          seen.add(entry.environmentId);
          const now = yield* Clock.currentTimeMillis;
          if (Date.parse(entry.expiresAt) <= now)
            return { environmentId: entry.environmentId, status: "expired" as const };
          // A lost exchange response may already have spent the code; never retry another route automatically.
          return yield* register({
            host: entry.routes[0]!.url,
            pairingCode: entry.pairingCode,
            expectedEnvironmentId: entry.environmentId,
          }).pipe(
            Effect.map(() => ({ environmentId: entry.environmentId, status: "imported" as const })),
            Effect.catch((error) =>
              Effect.succeed({
                environmentId: entry.environmentId,
                status: isTransientError(error)
                  ? ("route-unavailable" as const)
                  : isBlockedError(error) && error.reason === "authentication"
                    ? ("code-rejected" as const)
                    : ("failed" as const),
              }),
            ),
          );
        }),
      { concurrency: 1 },
    );
  },
);

export function previewEnvironmentTransfer(
  transfer: EnvironmentTransfer,
  known: ReadonlySet<EnvironmentId>,
  now: number,
) {
  const seen = new Set(known);
  return transfer.environments.map((entry, index) => {
    const status = seen.has(entry.environmentId)
      ? "duplicate"
      : Date.parse(entry.expiresAt) <= now
        ? "expired"
        : "ready";
    seen.add(entry.environmentId);
    return { entry, status, key: `${entry.environmentId}:${index}` } as const;
  });
}

export function prepareLinkedEnvironmentTransfer(
  result: LinkedEnvironmentTransferResult,
  known: ReadonlySet<EnvironmentId>,
): LinkedEnvironmentTransferResult {
  const returned = result.transfer?.environments ?? [];
  const environments = returned.filter((entry) => !known.has(entry.environmentId));
  const unavailable = result.unavailable.filter((entry) => !known.has(entry.environmentId));
  const savedSinceRequest =
    returned.length - environments.length + result.unavailable.length - unavailable.length;
  return {
    transfer: environments.length ? { version: 1, environments } : null,
    unavailable,
    ...(result.excludedCount === undefined
      ? {}
      : { excludedCount: result.excludedCount + savedSinceRequest }),
  };
}

/** What a pull found, so an empty result is never silent. */
export function linkedEnvironmentTransferSummary(
  result: LinkedEnvironmentTransferResult,
  resolve: MFunctionType = mFallback,
): string {
  const added = result.transfer?.environments.length ?? 0;
  const unavailable = result.unavailable.length;
  return result.excludedCount === undefined
    ? resolve(msg("{added} new, {unavailable} unavailable", { added, unavailable }))
    : resolve(
        msg("{added} new, {saved} already on this device, {unavailable} unavailable", {
          added,
          saved: result.excludedCount,
          unavailable,
        }),
      );
}
