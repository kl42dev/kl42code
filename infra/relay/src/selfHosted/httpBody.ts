import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { LocalAuthError } from "./AuthErrors.ts";

const AUTH_BODY_LIMIT = 4 * 1024;
export const SHORT_BODY_DEADLINE = "2 seconds";

export const jsonDecoder = <S extends Schema.Decoder<unknown>>(schema: S) =>
  Schema.decodeEffect(Schema.fromJsonString(schema), { onExcessProperty: "error" });

type BodyReadOptions = {
  readonly limit?: number | undefined;
  readonly allowMissingContentType?: boolean;
};

export const body = Effect.fn("wsConnect.http.jsonBody")(
  function* <A>(
    decode: (input: string) => Effect.Effect<A, Schema.SchemaError>,
    _timeout?: Duration.Input,
    options?: BodyReadOptions,
  ) {
    const { limit = AUTH_BODY_LIMIT, allowMissingContentType = false } = options ?? {};
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"]) > limit) {
      return yield* new LocalAuthError({ code: "request_too_large" });
    }
    const contentType =
      request.headers["content-type"] ?? (allowMissingContentType ? "application/json" : "");
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
      return yield* new LocalAuthError({ code: "invalid_input" });
    }
    const { bytes, used } = yield* Stream.runFoldEffect(
      request.stream,
      () => ({ bytes: new Uint8Array(limit), used: 0 }),
      (state, chunk) => {
        if (state.used + chunk.byteLength > limit) {
          return Effect.fail(new LocalAuthError({ code: "request_too_large" }));
        }
        state.bytes.set(chunk, state.used);
        state.used += chunk.byteLength;
        return Effect.succeed(state);
      },
    ).pipe(
      Effect.catchTags({
        HttpServerError: () => Effect.fail(new LocalAuthError({ code: "invalid_input" })),
      }),
    );
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)),
      catch: () => new LocalAuthError({ code: "invalid_input" }),
    });
    bytes.fill(0);
    return yield* decode(text).pipe(
      Effect.mapError(() => new LocalAuthError({ code: "invalid_input" })),
    );
  },
  (read, _decode, duration = "10 seconds", _options?: BodyReadOptions) =>
    read.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () => Effect.fail(new LocalAuthError({ code: "invalid_input" })),
      }),
    ),
);
