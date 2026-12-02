import { parseUnambiguousJson } from "@t3tools/contracts/library";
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

export function strictJsonDecoder<S extends Schema.Decoder<unknown>>(schema: S) {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
  return (input: string): Effect.Effect<S["Type"], Schema.SchemaError | LocalAuthError> => {
    const json = parseUnambiguousJson(input);
    return json.ok
      ? decode(json.value)
      : Effect.fail(new LocalAuthError({ code: "invalid_input" }));
  };
}

type BodyReadOptions = {
  readonly limit?: number | undefined;
  readonly allowMissingContentType?: boolean;
  readonly preserveBom?: boolean;
};

export const body = Effect.fn("wsConnect.http.jsonBody")(
  function* <A, E>(
    decode: (input: string) => Effect.Effect<A, E>,
    _timeout?: Duration.Input,
    options?: BodyReadOptions,
  ) {
    const {
      limit = AUTH_BODY_LIMIT,
      allowMissingContentType = false,
      preserveBom = false,
    } = options ?? {};
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"]) > limit) {
      return yield* new LocalAuthError({ code: "request_too_large" });
    }
    const contentType =
      request.headers["content-type"] ?? (allowMissingContentType ? "application/json" : "");
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
      return yield* new LocalAuthError({ code: "invalid_input" });
    }
    const bytes = new Uint8Array(limit);
    return yield* Effect.gen(function* () {
      const used = yield* Stream.runFoldEffect(
        request.stream,
        () => 0,
        (used, chunk) => {
          if (used + chunk.byteLength > limit) {
            return Effect.fail(new LocalAuthError({ code: "request_too_large" }));
          }
          bytes.set(chunk, used);
          return Effect.succeed(used + chunk.byteLength);
        },
      ).pipe(
        Effect.catchTags({
          HttpServerError: () => Effect.fail(new LocalAuthError({ code: "invalid_input" })),
        }),
      );
      const text = yield* Effect.try({
        try: () =>
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: preserveBom }).decode(
            bytes.subarray(0, used),
          ),
        catch: () => new LocalAuthError({ code: "invalid_input" }),
      });
      return yield* decode(text).pipe(
        Effect.mapError(() => new LocalAuthError({ code: "invalid_input" })),
      );
    }).pipe(Effect.ensuring(Effect.sync(() => bytes.fill(0))));
  },
  (read, _decode, duration = "10 seconds", _options?: BodyReadOptions) =>
    read.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () => Effect.fail(new LocalAuthError({ code: "invalid_input" })),
      }),
    ),
);
