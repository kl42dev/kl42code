import { EnvironmentId } from "@t3tools/contracts";
import * as LibraryRpc from "@t3tools/contracts/libraryRpc";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as LibraryPeerReceiver from "./LibraryPeerReceiver.ts";

const MAX_BODY_BYTES = 12 * 1024 * 1024;
const Import = Schema.Struct({
  ...LibraryRpc.LibraryPortableImportInput.fields,
  destinationEnvironmentId: EnvironmentId,
});
const decodeBody = Effect.fn("LibraryHttp.decodeBody")(function* <A>(schema: Schema.Decoder<A>) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (Number(request.headers["content-length"] ?? "0") > MAX_BODY_BYTES)
    return yield* new LibraryRpc.LibraryOperationError({ reason: "portable-invalid" });
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    Effect.flatMap(Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })),
    Effect.mapError(() => new LibraryRpc.LibraryOperationError({ reason: "portable-invalid" })),
  );
});
const response = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flatMap((body) =>
      HttpServerResponse.json(body, { headers: { "cache-control": "no-store" } }),
    ),
    Effect.catch(() => HttpServerResponse.json({ reason: "transfer-rejected" }, { status: 403 })),
  );
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const receiver = yield* LibraryPeerReceiver.LibraryPeerReceiver;
    return Layer.mergeAll(
      HttpRouter.add(
        "POST",
        "/api/library/portable/inspect",
        response(
          Effect.gen(function* () {
            yield* receiver.authorize(yield* HttpServerRequest.HttpServerRequest, "inspect");
            const input = yield* decodeBody(LibraryRpc.LibraryTransferInput);
            return yield* receiver.inspect(input);
          }),
        ),
      ),
      HttpRouter.add(
        "POST",
        "/api/library/portable/import",
        response(
          Effect.gen(function* () {
            yield* receiver.authorize(yield* HttpServerRequest.HttpServerRequest, "import");
            const input = yield* decodeBody(Import);
            return yield* receiver.import(input);
          }),
        ),
      ),
    );
  }),
);
