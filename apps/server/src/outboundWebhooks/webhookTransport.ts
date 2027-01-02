import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";

import {
  parseOutboundWebhookNetworkEntry,
  type OutboundWebhookDeliveryError,
  type OutboundWebhookNetwork,
} from "@t3tools/contracts";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const REQUEST_TIMEOUT = "10 seconds";
const RESOLVE_TIMEOUT = "5 seconds";

export class WebhookAddressRejected extends Schema.TaggedError<WebhookAddressRejected>()(
  "WebhookAddressRejected",
  {
    reason: Schema.Literals(["unresolved", "plaintext", "link_local", "loopback", "private"]),
    host: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unresolved":
        return `${this.host} could not be resolved.`;
      case "plaintext":
        return `${this.host} is a public address, so its URL must use https.`;
      case "link_local":
        return `${this.host} is a link-local address, which webhooks can never reach.`;
      case "loopback":
        return `${this.host} is this machine, which webhooks are not allowed to reach.`;
      case "private":
        return `${this.host} is not a public address, and it is not on the allowed list.`;
    }
  }
}

const isWebhookAddressRejected = Schema.is(WebhookAddressRejected);

// The IANA special-purpose ranges that are not globally reachable. An IPv6 address must also be
// in global unicast (2000::/3), which leaves out every form that embeds an IPv4 address. Two
// lists, because a list checks an IPv4 address against its IPv4-mapped IPv6 rules too.
const notGlobalV4 = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  notGlobalV4.addSubnet(network, prefix, "ipv4");
}
const globalUnicastV6 = new NodeNet.BlockList();
globalUnicastV6.addSubnet("2000::", 3, "ipv6");
const notGlobalV6 = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  notGlobalV6.addSubnet(network, prefix, "ipv6");
}
const linkLocalV6 = new NodeNet.BlockList();
linkLocalV6.addSubnet("fe80::", 10, "ipv6");

const isGloballyRoutable = (address: string): boolean =>
  NodeNet.isIPv4(address)
    ? !notGlobalV4.check(address, "ipv4")
    : globalUnicastV6.check(address, "ipv6") && !notGlobalV6.check(address, "ipv6");

/** Without an IPv6 zone, and an IPv4-mapped IPv6 address as the IPv4 address it reaches. */
const normalizeAddress = (address: string): string => {
  const bare = address.replace(/%.*$/, "").toLowerCase();
  if (!NodeNet.isIPv6(bare)) return bare;
  const canonical = new URL(`http://[${bare}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (mapped === null) return canonical;
  return mapped
    .slice(1)
    .flatMap((group) => {
      const value = Number.parseInt(group, 16);
      return [value >> 8, value & 0xff];
    })
    .join(".");
};

type Decision = "public" | "allowed" | "link_local" | "loopback" | "private";

/** The one address rule, for the check before an attempt and for the lookup as it connects. */
const makeDecide = (network: OutboundWebhookNetwork) => {
  const hostnames = new Set<string>();
  // Two lists for the reason given above `notGlobalV4`.
  const networks = { ipv4: new NodeNet.BlockList(), ipv6: new NodeNet.BlockList() };
  for (const value of network.allowed) {
    const entry = parseOutboundWebhookNetworkEntry(value);
    if (entry?.type === "hostname") hostnames.add(entry.hostname);
    if (entry?.type === "network") {
      networks[entry.family].addSubnet(entry.address, entry.prefix, entry.family);
    }
  }
  return (hostname: string, rawAddress: string): Decision => {
    const address = normalizeAddress(rawAddress);
    const family = NodeNet.isIPv4(address) ? "ipv4" : "ipv6";
    // Cloud metadata services live here, so no list opens it.
    if (family === "ipv4" ? address.startsWith("169.254.") : linkLocalV6.check(address, "ipv6")) {
      return "link_local";
    }
    if (family === "ipv4" ? address.startsWith("127.") : address === "::1") {
      return network.allowLoopback ? "allowed" : "loopback";
    }
    if (hostnames.has(hostname) || networks[family].check(address, family)) return "allowed";
    return isGloballyRoutable(address) ? "public" : "private";
  };
};

/** Undefined when every address may be reached with this protocol. */
const rejectionOf = (
  decide: ReturnType<typeof makeDecide>,
  protocol: string,
  hostname: string,
  addresses: ReadonlyArray<string>,
): WebhookAddressRejected["reason"] | undefined => {
  if (addresses.length === 0) return "unresolved";
  for (const address of addresses) {
    const decision = decide(hostname, address);
    if (decision === "public" && protocol !== "https:") return "plaintext";
    if (decision !== "public" && decision !== "allowed") return decision;
  }
  return undefined;
};

const hostOf = (url: URL) =>
  url.hostname
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "")
    .toLowerCase();

const resolveAll = (host: string) =>
  Effect.callback<ReadonlyArray<NodeDns.LookupAddress>, Error>((resume) => {
    NodeDns.lookup(host, { all: true }, (error, addresses) =>
      resume(error === null ? Effect.succeed(addresses) : Effect.fail(error)),
    );
  });

const check = Effect.fn("webhookTransport.check")(function* (
  url: URL,
  network: OutboundWebhookNetwork,
) {
  const host = hostOf(url);
  const addresses =
    NodeNet.isIP(host) !== 0
      ? [host]
      : (yield* resolveAll(host).pipe(
          Effect.timeout(RESOLVE_TIMEOUT),
          Effect.mapError(
            (cause) => new WebhookAddressRejected({ reason: "unresolved", host, cause }),
          ),
        )).map((resolved) => resolved.address);
  const reason = rejectionOf(makeDecide(network), url.protocol, host, addresses);
  if (reason !== undefined) return yield* new WebhookAddressRejected({ reason, host });
});

/** Checks the addresses a connection is about to use, so DNS rebinding cannot pass `check`. */
export const makeLookup = (
  protocol: string,
  network: OutboundWebhookNetwork,
  resolve: (
    hostname: string,
    options: NodeDns.LookupAllOptions,
    callback: (error: NodeJS.ErrnoException | null, addresses: NodeDns.LookupAddress[]) => void,
  ) => void = NodeDns.lookup,
): NodeNet.LookupFunction => {
  const decide = makeDecide(network);
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, "");
      const host = hostname.replace(/\.$/, "").toLowerCase();
      const reason = rejectionOf(
        decide,
        protocol,
        host,
        addresses.map(({ address }) => address),
      );
      if (reason !== undefined) {
        return callback(new WebhookAddressRejected({ reason, host }), "");
      }
      if (options.all === true) return callback(null, addresses);
      const [first] = addresses;
      return callback(null, first!.address, first!.family);
    });
  };
};

const rejectionInCause = (error: unknown): WebhookAddressRejected | undefined => {
  let current = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth++) {
    if (isWebhookAddressRejected(current)) return current;
    current =
      Reflect.get(current, "reason") instanceof Object
        ? Reflect.get(current, "reason")
        : Reflect.get(current, "cause");
  }
  return undefined;
};

const rejectionError = (rejection: WebhookAddressRejected): OutboundWebhookDeliveryError =>
  rejection.reason === "unresolved" ? "unresolved_host" : "blocked_address";

export interface WebhookRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly network: OutboundWebhookNetwork;
}

/** What one attempt came to. The response body is never read: it could be an internal page. */
export type WebhookAttempt =
  | {
      readonly type: "response";
      readonly status: number;
      readonly retryAfter: string | undefined;
    }
  | { readonly type: "error"; readonly error: OutboundWebhookDeliveryError };

export class WebhookTransport extends Context.Service<
  WebhookTransport,
  {
    readonly check: (
      url: URL,
      network: OutboundWebhookNetwork,
    ) => Effect.Effect<void, WebhookAddressRejected>;
    /** Checks the address again, then sends once. Redirects come back as they are. */
    readonly send: (request: WebhookRequest) => Effect.Effect<WebhookAttempt>;
  }
>()("t3/outboundWebhooks/webhookTransport") {}

const send: WebhookTransport["Service"]["send"] = Effect.fn("webhookTransport.send")(
  function* (request) {
    const url = new URL(request.url);
    // Node never calls `lookup` for a literal address, so this is its only check.
    yield* check(url, request.network);
    // A client of its own: a kept-alive connection would outlive a narrower allowed list.
    const client = Context.get(
      yield* Layer.build(
        NodeHttpClient.layerNodeHttpOptions({
          lookup: makeLookup(url.protocol, request.network),
        }),
      ),
      HttpClient.HttpClient,
    );
    const response = yield* client.execute(
      HttpClientRequest.post(url, { headers: request.headers }).pipe(
        HttpClientRequest.bodyText(request.body, "application/json"),
      ),
    );
    return {
      type: "response",
      status: response.status,
      retryAfter: response.headers["retry-after"],
    } as const;
  },
  Effect.scoped,
  // The client span records url.full, which can carry the receiver's credential.
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  Effect.timeout(REQUEST_TIMEOUT),
  Effect.catch((error) => {
    const rejection = rejectionInCause(error);
    return Effect.succeed({
      type: "error",
      error:
        rejection !== undefined
          ? rejectionError(rejection)
          : error._tag === "TimeoutError"
            ? "timeout"
            : "network",
    } as const);
  }),
);

export const layer = Layer.succeed(WebhookTransport, { check, send });
