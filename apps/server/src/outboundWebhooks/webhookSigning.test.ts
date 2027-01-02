import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";

import { formatSigningSecret, signedHeaders } from "./webhookSigning.ts";

it.effect("signs the published Standard Webhooks test vector", () =>
  Effect.gen(function* () {
    const key = yield* Effect.fromResult(Base64.decode("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"));
    const headers = yield* signedHeaders({
      key,
      id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
      timestampSeconds: 1614265330,
      body: '{"test": 2432232314}',
    });
    assert.deepStrictEqual(headers, {
      "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
      "webhook-timestamp": "1614265330",
      "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    });
    assert.equal(formatSigningSecret(key), "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw");
  }).pipe(Effect.provide(NodeCrypto.layer)),
);
