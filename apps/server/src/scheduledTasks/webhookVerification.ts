import type { ScheduledTaskWebhookSignature } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Result from "effect/Result";

const utf8 = (value: string) => new TextEncoder().encode(value);

/** Compares hashes so the comparison does not leak either string's length. */
export const constantTimeEquals = Effect.fn("webhookVerification.constantTimeEquals")(function* (
  a: string,
  b: string,
) {
  const digest = yield* Digest.Digest;
  const [left, right] = yield* Effect.all([
    digest.digest(Digest.sha256, utf8(a)),
    digest.digest(Digest.sha256, utf8(b)),
  ]);
  return Mac.timingSafeEqual(left, right);
});

export const verifyWebhookSignature = Effect.fn("webhookVerification.verifyWebhookSignature")(
  function* (input: {
    readonly signature: ScheduledTaskWebhookSignature;
    readonly secret: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: Uint8Array;
  }) {
    const received = input.headers[input.signature.header.toLowerCase()];
    if (received === undefined) return false;
    const value = received.trim();
    const prefix = input.signature.prefix;
    if (prefix !== "" && !value.toLowerCase().startsWith(prefix.toLowerCase())) return false;
    const candidate = value.slice(prefix.length);
    const tag =
      input.signature.encoding === "hex"
        ? Hex.decode(candidate.toLowerCase())
        : Base64.decode(candidate);
    if (Result.isFailure(tag)) return false;
    const mac = yield* Mac.Mac;
    return yield* Mac.key(Mac.hmacSha256, utf8(input.secret)).pipe(
      Effect.flatMap((key) => mac.verify(key, tag.success, input.body)),
      Effect.orElseSucceed(() => false),
    );
  },
);

/** A signature in this header is checked as Standard Webhooks, not as an HMAC of the body alone. */
export const STANDARD_WEBHOOK_SIGNATURE_HEADER = "webhook-signature";
const STANDARD_WEBHOOK_TOLERANCE_MS = 5 * 60_000;

/**
 * Standard Webhooks: HMAC-SHA256 over `id.timestamp.body`, and a timestamp within five minutes
 * of `receivedAtMs`. That is when the request reached us, or the relay if it held it.
 */
export const verifyStandardWebhook = Effect.fn("webhookVerification.verifyStandardWebhook")(
  function* (input: {
    readonly secret: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: Uint8Array;
    readonly receivedAtMs: number;
  }) {
    const id = input.headers["webhook-id"];
    const timestamp = input.headers["webhook-timestamp"];
    const signatures = input.headers[STANDARD_WEBHOOK_SIGNATURE_HEADER];
    if (id === undefined || timestamp === undefined || signatures === undefined) return false;
    const seconds = /^\d+$/.test(timestamp) ? Number(timestamp) : Number.NaN;
    if (!(Math.abs(input.receivedAtMs - seconds * 1_000) <= STANDARD_WEBHOOK_TOLERANCE_MS)) {
      return false;
    }
    const secret = input.secret.startsWith("whsec_")
      ? Base64.decode(input.secret.slice("whsec_".length))
      : Result.succeed(utf8(input.secret));
    if (Result.isFailure(secret)) return false;
    const prefix = utf8(`${id}.${timestamp}.`);
    const signed = new Uint8Array(prefix.byteLength + input.body.byteLength);
    signed.set(prefix);
    signed.set(input.body, prefix.byteLength);
    const mac = yield* Mac.Mac;
    const key = yield* Mac.key(Mac.hmacSha256, secret.success).pipe(Effect.option);
    if (key._tag === "None") return false;
    // A sender that is rotating its secret signs with both and lists every signature.
    for (const candidate of signatures.trim().split(/\s+/)) {
      if (!candidate.startsWith("v1,")) continue;
      const tag = Base64.decode(candidate.slice("v1,".length));
      if (Result.isFailure(tag)) continue;
      const verified = yield* mac
        .verify(key.value, tag.success, signed)
        .pipe(Effect.orElseSucceed(() => false));
      if (verified) return true;
    }
    return false;
  },
);
