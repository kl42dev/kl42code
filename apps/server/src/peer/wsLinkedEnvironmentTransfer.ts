import {
  AuthPairingCredentialResult,
  type EnvironmentId,
  type EnvironmentTransfer,
  type LinkedEnvironmentTransferInput,
  type LinkedEnvironmentTransferResult,
  type PeerLink,
  PeerLinkError,
} from "@t3tools/contracts";
import { isLocalLoopbackHost, normalizeHostname } from "@t3tools/shared/hostClassification";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";

import { LINKED_ENVIRONMENTS_OFF, type ResolvedPeerLink } from "./PeerLinks.ts";

const decodePairingCredential = Schema.decodeUnknownEffect(
  Schema.toCodecJson(AuthPairingCredentialResult),
);

/** WS: pairing codes and device-reachable routes for linked environments, to hand to another device. */
export const makeExportTransfer = (deps: {
  readonly enabled: Effect.Effect<boolean>;
  readonly links: Effect.Effect<ReadonlyArray<PeerLink>, PeerLinkError>;
  readonly resolve: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<ResolvedPeerLink, PeerLinkError>;
  /** Must not follow redirects: the pairing request carries the link's token. */
  readonly httpClient: HttpClient.HttpClient;
}) =>
  Effect.fn("PeerLinks.exportTransfer")(function* (
    input: LinkedEnvironmentTransferInput,
  ): Effect.fn.Return<LinkedEnvironmentTransferResult, PeerLinkError> {
    if (!(yield* deps.enabled))
      return yield* new PeerLinkError({ reason: "disabled", message: LINKED_ENVIRONMENTS_OFF });
    const excluded = new Set(input.excludeEnvironmentIds);
    const allLinks = yield* deps.links;
    const links = allLinks.filter((link) => !excluded.has(link.environmentId));
    const results = yield* Effect.forEach(
      links,
      (link, index) =>
        Effect.gen(function* () {
          const unavailable = (reason: string) => ({
            environmentId: link.environmentId,
            label: link.label,
            reason,
          });
          if (index >= 100)
            return { unavailable: unavailable("Pull up to 100 environments at a time.") };
          const routes = [...new Set(link.urls)]
            .flatMap((value) => {
              const url = URL.parse(value);
              if (
                !url ||
                !["http:", "https:"].includes(url.protocol) ||
                url.username ||
                url.password ||
                url.search ||
                url.hash ||
                url.pathname !== "/"
              )
                return [];
              const host = normalizeHostname(url.hostname);
              if (
                isLocalLoopbackHost(host) ||
                host.endsWith(".localhost") ||
                host === "0.0.0.0" ||
                host === "::" ||
                host.startsWith("::ffff:7f") ||
                host.startsWith("::ffff:127.")
              )
                return [];
              return [{ kind: "other" as const, url: url.origin }];
            })
            .slice(0, 16);
          if (!routes.length)
            return {
              unavailable: unavailable(
                "No direct address reachable from another device. Add a VPN or LAN route to this link.",
              ),
            };
          if (link.access !== "full-access")
            return {
              unavailable: unavailable(
                "Re-link with full access and sharing allowed on the target.",
              ),
            };
          const attempt = Effect.gen(function* () {
            const resolved = yield* deps.resolve(link.environmentId);
            return yield* Effect.gen(function* () {
              const response = yield* deps.httpClient.execute(
                HttpClientRequest.post(`${resolved.url}/api/auth/peer-pairing-token`).pipe(
                  HttpClientRequest.bearerToken(resolved.token),
                ),
              );
              if (response.status !== 200)
                return {
                  unavailable: unavailable(
                    response.status === 401 || response.status === 403
                      ? "Re-link with sharing allowed on the target environment."
                      : response.status === 404
                        ? "Update the linked environment to support device sharing."
                        : "The linked environment could not create a pairing code.",
                  ),
                };
              const code = yield* decodePairingCredential(yield* response.json);
              return {
                entry: {
                  environmentId: link.environmentId,
                  label: resolved.link.label,
                  routes,
                  pairingCode: code.credential,
                  expiresAt: DateTime.formatIso(code.expiresAt),
                } satisfies EnvironmentTransfer["environments"][number],
              };
            }).pipe(Effect.timeout(Duration.seconds(10)));
          });
          return yield* attempt.pipe(
            Effect.orElseSucceed(() => ({
              unavailable: unavailable(
                "The linked environment is unreachable, expired, or incompatible. Check its connection and re-link if needed.",
              ),
            })),
          );
        }),
      { concurrency: 8 },
    );
    const environments = results.flatMap((result) =>
      "entry" in result && result.entry ? [result.entry] : [],
    );
    const unavailable = results.flatMap((result) =>
      "unavailable" in result && result.unavailable ? [result.unavailable] : [],
    );
    const excludedCount = allLinks.length - links.length;
    yield* Effect.annotateCurrentSpan({
      "peer_links.transfer.returned_count": environments.length,
      "peer_links.transfer.unavailable_count": unavailable.length,
      "peer_links.transfer.excluded_count": excludedCount,
      "peer_links.transfer.returned_ids": environments.map((entry) => entry.environmentId),
      "peer_links.transfer.unavailable_ids": unavailable.map((entry) => entry.environmentId),
    });
    return {
      transfer: environments.length ? { version: 1, environments } : null,
      unavailable,
      excludedCount,
    };
  });
