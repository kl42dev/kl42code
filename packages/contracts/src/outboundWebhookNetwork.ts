import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OUTBOUND_WEBHOOK_NETWORK_MAX_ENTRIES = 32;

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/;

const parseIpv4 = (value: string): ReadonlyArray<number> | undefined => {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^(?:0|[1-9]\d{0,2})$/.test(part))) return;
  const bytes = parts.map(Number);
  return bytes.every((byte) => byte <= 255) ? bytes : undefined;
};

const parseIpv6 = (value: string): ReadonlyArray<number> | undefined => {
  const halves = value.split("::");
  if (halves.length > 2) return;
  const [head = [], tail = []] = halves.map((half) => (half === "" ? [] : half.split(":")));
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return;
  const groups = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return;
  return groups.flatMap((group) => {
    const number = Number.parseInt(group, 16);
    return [number >> 8, number & 0xff];
  });
};

export type OutboundWebhookNetworkEntry =
  | { readonly type: "hostname"; readonly hostname: string }
  | {
      readonly type: "network";
      readonly family: "ipv4" | "ipv6";
      readonly address: string;
      readonly prefix: number;
    };

/** One allowed destination: an exact hostname or address, or a CIDR range in canonical form. */
export function parseOutboundWebhookNetworkEntry(
  value: string,
): OutboundWebhookNetworkEntry | undefined {
  const [address = "", prefixText, ...rest] = value.split("/");
  if (rest.length > 0) return;
  const v4 = parseIpv4(address);
  const bytes = v4 ?? parseIpv6(address);
  if (bytes === undefined) {
    // A name that ends in a number is an address in a form `parseIpv4` does not read.
    return prefixText === undefined && HOSTNAME.test(address) && !/(?:^|\.)\d+$/.test(address)
      ? { type: "hostname", hostname: address }
      : undefined;
  }
  const bits = bytes.length * 8;
  if (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText)) return;
  const prefix = prefixText === undefined ? bits : Number(prefixText);
  if (prefix > bits || prefix < (v4 === undefined ? 32 : 8)) return;
  const hasHostBits = bytes.some((byte, index) => {
    const kept = Math.min(8, Math.max(0, prefix - index * 8));
    return (byte & (0xff >> kept)) !== 0;
  });
  if (hasHostBits) return;
  return { type: "network", family: v4 === undefined ? "ipv6" : "ipv4", address, prefix };
}

/** Lenient on read, so one bad line in a hand-edited file does not reset every setting. */
export const OutboundWebhookNetwork = Schema.Struct({
  allowLoopback: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  allowed: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type OutboundWebhookNetwork = typeof OutboundWebhookNetwork.Type;

export const OutboundWebhookNetworkPatch = Schema.Struct({
  allowLoopback: Schema.Boolean,
  allowed: Schema.Array(
    Schema.String.check(
      Schema.makeFilter(
        (value) =>
          parseOutboundWebhookNetworkEntry(value) !== undefined ||
          "Expected a hostname, an address or a CIDR range of at least /8 (IPv4) or /32 (IPv6).",
      ),
    ),
  ).check(Schema.isMaxLength(OUTBOUND_WEBHOOK_NETWORK_MAX_ENTRIES)),
});
