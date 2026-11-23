import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as PreviewTunnel from "../preview/PreviewTunnel.ts";
import * as ModelGateway from "./ModelGateway.ts";
import { previewPortRefusal } from "./ModelGatewayPreviewPort.ts";

const make = Effect.gen(function* () {
  const gateway = yield* ModelGateway.ModelGateway;
  const tunnel = yield* PreviewTunnel.PreviewTunnel;
  const connect: PreviewTunnel.PreviewTunnel["Service"]["connect"] = Effect.fn(
    "PreviewTunnel.connectOutsideModelGateway",
  )(function* (input) {
    const { port } = input;
    const reserved = previewPortRefusal(gateway, port);
    const dialScope = yield* Scope.fork(yield* Effect.scope);
    return yield* Effect.gen(function* () {
      const upstream = yield* tunnel.connect(reserved ? { port, servedPort: port } : input);
      // First acquisition can bind during the dial. Refuse before the upgrade shares the socket.
      const refused = previewPortRefusal(gateway, port);
      if (refused) return yield* refused;
      return upstream;
    }).pipe(
      Scope.provide(dialScope),
      Effect.onError((cause) => Scope.close(dialScope, Exit.failCause(cause))),
    );
  });
  return PreviewTunnel.PreviewTunnel.of({ ...tunnel, connect });
});

export const layer = Layer.effect(PreviewTunnel.PreviewTunnel, make).pipe(
  Layer.provide(PreviewTunnel.layer),
);
