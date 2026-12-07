import { assert, it } from "@effect/vitest";
import { AuthFilesystemReadScope, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as Headers from "effect/http/Headers";
import * as Rpc from "effect/rpc/Rpc";
import { RequestId } from "effect/rpc/RpcMessage";

import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import { rpcRequestsTotal } from "./Metrics.ts";
import { RpcInstrumentation, rpcInstrumentationLayer } from "./RpcInstrumentation.ts";

it.effect("starts each RPC in its own trace, linked to the connection span", () =>
  Effect.gen(function* () {
    const middleware = yield* RpcInstrumentation;
    let rpcSpan: Tracer.Span | undefined;
    const handler = Effect.gen(function* () {
      rpcSpan = yield* Effect.currentSpan;
    }).pipe(Effect.orDie, Effect.asVoid);

    const connection = yield* Effect.gen(function* () {
      const span = yield* Effect.currentSpan;
      yield* middleware(handler as never, {
        client: new Rpc.ServerClient(0),
        requestId: RequestId(1),
        remoteParentSpan: undefined,
        rpc: Rpc.make(WS_METHODS.reviewGetDiffPreview),
        payload: {},
        headers: Headers.empty,
      });
      return span;
    }).pipe(Effect.withSpan("GET /ws"), Effect.orDie);

    assert.isDefined(rpcSpan);
    assert.equal(rpcSpan!.name, "ws.rpc.review.getDiffPreview");
    assert.isTrue(Option.isNone(rpcSpan!.parent));
    assert.notEqual(rpcSpan!.traceId, connection.traceId);
    assert.deepEqual(
      rpcSpan!.links.map((link) => link.span.spanId),
      [connection.spanId],
    );
  }).pipe(Effect.provide(rpcInstrumentationLayer)),
);

it.effect("uses static workspace spans for accepted and denied placement RPCs", () =>
  Effect.gen(function* () {
    const middleware = yield* RpcInstrumentation;
    const methods = [
      WS_METHODS.skillsPreviewOperation,
      WS_METHODS.skillsApplyOperation,
      WS_METHODS.skillsPreviewUndo,
      WS_METHODS.skillsApplyUndo,
      WS_METHODS.skillsListOperations,
    ];
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    for (const tag of methods) {
      for (const authorized of [true, false]) {
        const counter = Metric.value(
          Metric.withAttributes(rpcRequestsTotal, {
            method: tag,
            outcome: authorized ? "success" : "failure",
          }),
        );
        const { count } = yield* counter;
        const request = {
          client: new Rpc.ServerClient(0),
          requestId: RequestId(1),
          remoteParentSpan: undefined,
          rpc: Rpc.make(tag),
          payload: { path: "/fixture/path", scope: "fixture-scope" },
          headers: Headers.fromInput({ authorization: "Bearer fixture-credential" }),
        };
        const exit = yield* middleware(
          (authorized
            ? Effect.succeed("fixture reply")
            : Effect.fail(rpcAuthorizationError(AuthFilesystemReadScope))) as never,
          request,
        ).pipe(Effect.withTracer(tracer), Effect.exit);
        assert.equal(exit._tag, authorized ? "Success" : "Failure");
        assert.equal((yield* counter).count, count + 1);
        const span = spans.pop();
        assert.equal(span?.name, `ws.rpc.${tag}`);
        assert.deepEqual(Object.fromEntries(span?.attributes ?? []), {
          "rpc.transport": "websocket",
          "rpc.system": "effect-rpc",
          "rpc.method": tag,
          "rpc.aggregate": "workspace",
        });
      }
    }
  }).pipe(Effect.provide(rpcInstrumentationLayer)),
);
