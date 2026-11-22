// @effect-diagnostics nodeBuiltinImport:off -- both peers authenticate on a private Node socket.
import * as NodeCrypto from "node:crypto";
import {
  type PiDurableAgreement,
  PiDurableProtocolErrorCode,
  type PiDurableRuntimePin,
  type PiDurableVersionOffer,
} from "@t3tools/contracts/piDurableHost";
import * as Schema from "effect/Schema";

export const V1_OFFER: PiDurableVersionOffer = {
  management: [1],
  data: [{ major: 1, minor: 0, features: [] }],
};

const HostErrorCode = Schema.Union([
  PiDurableProtocolErrorCode,
  Schema.Literals([
    "auth-failed",
    "frame-limit",
    "invalid-frame",
    "unreachable",
    "timeout",
    "closed",
    "unsafe-path",
    "socket-path-too-long",
    "unsupported-platform",
    "unsupported-filesystem",
    "identity-mismatch",
    "starting-or-busy",
    "launch-failed",
    "independent-scope-unavailable",
  ]),
]);

export class HostError extends Schema.TaggedError<HostError, { readonly brand: unique symbol }>()(
  "PiDurableHostError",
  {
    code: HostErrorCode,
  },
) {
  override get message(): string {
    if (this.code === "socket-path-too-long") {
      return "Pi Durable's Unix socket path is too long. Use a shorter local T3 home.";
    }
    return `Pi Durable host: ${this.code}.`;
  }
}

export const isHostError = Schema.is(HostError);

export function negotiateVersions(
  client: PiDurableVersionOffer,
  host: PiDurableVersionOffer,
): PiDurableAgreement {
  const management = client.management.includes(1) && host.management.includes(1) ? 1 : null;
  const required = [...(client.requiredFeatures ?? []), ...(host.requiredFeatures ?? [])];
  const clientVersions = [...client.data].sort((a, b) => b.major - a.major || b.minor - a.minor);
  const hostVersions = [...host.data].sort((a, b) => b.major - a.major || b.minor - a.minor);
  let commonMajor = false;
  for (const left of clientVersions) {
    for (const right of hostVersions) {
      if (left.major !== right.major) continue;
      commonMajor = true;
      const features = left.features.filter((feature) => right.features.includes(feature)).sort();
      if (required.every((feature) => features.includes(feature))) {
        return {
          management,
          data: {
            state: "compatible",
            version: { major: left.major, minor: Math.min(left.minor, right.minor), features },
          },
        };
      }
    }
  }
  return {
    management,
    data: {
      state: "incompatible",
      reason: commonMajor ? "missing-required-feature" : "no-common-major",
    },
  };
}

interface Transcript {
  readonly instanceId: string;
  readonly epoch: string;
  readonly clientNonce: string;
  readonly hostNonce: string;
  readonly clientOffer: PiDurableVersionOffer;
  readonly hostOffer: PiDurableVersionOffer;
}

// Tuples keep the signed representation independent of object key order and optional fields.
const offerTuple = (offer: PiDurableVersionOffer) => [
  offer.management,
  offer.data.map(({ major, minor, features }) => [major, minor, features]),
  offer.requiredFeatures ?? [],
];

export function makeProof(
  key: Uint8Array,
  role: "host" | "client",
  transcript: Transcript,
): string {
  return NodeCrypto.createHmac("sha256", key)
    .update(
      JSON.stringify([
        "t3-pi-durable-management-1",
        role,
        transcript.instanceId,
        transcript.epoch,
        transcript.clientNonce,
        transcript.hostNonce,
        offerTuple(transcript.clientOffer),
        offerTuple(transcript.hostOffer),
      ]),
    )
    .digest("hex");
}

export function authenticateProof(
  key: Uint8Array,
  role: "host" | "client",
  transcript: Transcript,
  proof: string,
): boolean {
  const value = Buffer.from(proof, "hex");
  const expected = Buffer.from(makeProof(key, role, transcript), "hex");
  return value.length === expected.length && NodeCrypto.timingSafeEqual(value, expected);
}

export const sameRuntimePin = (left: PiDurableRuntimePin, right: PiDurableRuntimePin) =>
  left.id === right.id && left.digest === right.digest;
