import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import * as NetAddress from "effect/net/NetAddress";

export type VaultTransportInput = {
  readonly rawHeaders: ReadonlyArray<string> | undefined;
  readonly peer: string | undefined;
  readonly trustedProxy: NetAddress.IpAddress | undefined;
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly installedAppOrigin?: string | undefined;
  readonly method: string;
};

const allowedMethods: ReadonlyArray<string> = ["GET", "POST", "PUT", "PATCH"];
const allowedHeaders: ReadonlyArray<string> = ["authorization", "content-type"];

type TransportDecision =
  | { readonly kind: "serve"; readonly origin: string | undefined; readonly preflight: boolean }
  | {
      readonly kind: "deny";
      readonly code: "vault_unavailable" | "forbidden" | "not_found";
      readonly origin: string | undefined;
    };

export function decideVaultTransport(input: VaultTransportInput): TransportDecision {
  const { rawHeaders, peer, trustedProxy, allowedOrigins, installedAppOrigin, method } = input;
  const unavailable = { kind: "deny", code: "vault_unavailable", origin: undefined } as const;
  const forbidden = { kind: "deny", code: "forbidden", origin: undefined } as const;
  if (!rawHeaders || rawHeaders.length % 2 !== 0 || !peer || !trustedProxy) return unavailable;
  const actualPeer = NetAddress.ipFromString(peer);
  if (
    Result.isFailure(actualPeer) ||
    !Equal.equals(NetAddress.toCanonical(actualPeer.success), NetAddress.toCanonical(trustedProxy))
  ) {
    return unavailable;
  }

  const occurrences = new Map<string, Array<string>>();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!.toLowerCase();
    const value = rawHeaders[index + 1]!;
    const prior = occurrences.get(name);
    if (prior === undefined) occurrences.set(name, [value]);
    else prior.push(value);
  }
  const protocols = occurrences.get("x-forwarded-proto");
  if (protocols?.length !== 1 || protocols[0] !== "https") return unavailable;

  const origins = occurrences.get("origin");
  const origin = origins?.[0];
  if (origins !== undefined) {
    if (origins.length !== 1 || origin === undefined) return forbidden;
    const url = URL.parse(origin);
    const allowedWebOrigin =
      url?.protocol === "https:" && url.origin === origin && allowedOrigins.includes(origin);
    const allowedAppOrigin = origin === "t3code://app" && installedAppOrigin === origin;
    if (!allowedWebOrigin && !allowedAppOrigin) return forbidden;
  }

  if (method === "OPTIONS") {
    const requestedMethods = occurrences.get("access-control-request-method");
    const requestedHeaders = occurrences.get("access-control-request-headers");
    if (
      origin === undefined ||
      requestedMethods?.length !== 1 ||
      !allowedMethods.includes(requestedMethods[0]!) ||
      (requestedHeaders !== undefined &&
        (requestedHeaders.length !== 1 ||
          !requestedHeaders[0]!
            .split(",")
            .every((header) => allowedHeaders.includes(header.trim().toLowerCase()))))
    ) {
      return forbidden;
    }
    return { kind: "serve", origin, preflight: true };
  }
  if (!allowedMethods.includes(method)) return { kind: "deny", code: "not_found", origin };
  return { kind: "serve", origin, preflight: false };
}
