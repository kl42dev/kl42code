import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";

const SECRET_PREFIX = "whsec_";

export const formatSigningSecret = (key: Uint8Array) => `${SECRET_PREFIX}${Base64.encode(key)}`;

/**
 * Standard Webhooks headers. `key` is the secret's decoded bytes, not its `whsec_` text, and
 * `body` must be the exact text that is sent.
 */
export const signedHeaders = Effect.fn("webhookSigning.signedHeaders")(function* (input: {
  readonly key: Uint8Array;
  readonly id: string;
  readonly timestampSeconds: number;
  readonly body: string;
}) {
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, input.key);
  const tag = yield* mac.sign(
    key,
    new TextEncoder().encode(`${input.id}.${input.timestampSeconds}.${input.body}`),
  );
  return {
    "webhook-id": input.id,
    "webhook-timestamp": String(input.timestampSeconds),
    "webhook-signature": `v1,${Base64.encode(tag)}`,
  };
});
