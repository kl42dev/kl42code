import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  createGatewayRequestBudget,
  decodeGatewayRequestJson,
  decodeGatewayToolArguments,
  GatewayRequestBufferLimit,
} from "./gatewayRequestBody.ts";

it("bounds JSON depth and tokens without counting punctuation inside a string", () => {
  const decode = (text: string) => Result.isSuccess(decodeGatewayRequestJson(text));
  expect(decode("[".repeat(64) + "null" + "]".repeat(64))).toBe(true);
  expect(decode("[".repeat(65) + "null" + "]".repeat(65))).toBe(false);
  expect(decode("[" + "0,".repeat(49_999) + "0]")).toBe(false);
  expect(decode("[" + "0,".repeat(49_998) + "0]")).toBe(true);
  expect(decode(JSON.stringify({ text: '[{":}]'.repeat(100_000) }))).toBe(true);
});

it("rejects duplicate nested members with different JSON escapes", () => {
  expect(decodeGatewayRequestJson('{"source":{"data":"a","\\u0064ata":"b"}}')).toEqual(
    Result.fail({ code: "invalid-input" }),
  );
  expect(Result.isSuccess(decodeGatewayRequestJson('{"a":{"data":"a"},"b":{"data":"b"}}'))).toBe(
    true,
  );
});

it("refuses typed image parts in tool calls and preserves literal data URLs in text", () => {
  expect(
    decodeGatewayToolArguments(
      '{"nested":[{"type":"input_image","image_url":"data:image/png;base64,QUJD"}]}',
    ),
  ).toEqual(Result.fail({ code: "unsupported-image-placement" }));
  expect(
    Result.getOrThrow(decodeGatewayToolArguments('{"text":"data:image/png;base64,QUJD"}')),
  ).toEqual({
    text: "data:image/png;base64,QUJD",
  });
});

it.effect(
  "reserves four full preparations and headroom, and transfers each lease exactly once",
  () =>
    Effect.gen(function* () {
      const budget = createGatewayRequestBudget(yield* GatewayRequestBufferLimit);
      const max = 4 * 1024 * 1024;
      const reservations = Array.from({ length: 4 }, () => budget.reserve(max));
      expect(reservations.every((lease) => lease !== undefined)).toBe(true);
      const small = budget.reserve(8 * 1024);
      expect(small).toBeDefined();
      expect(budget.reserve(max)).toBeUndefined();
      small?.release();
      const written = reservations[0]?.transfer(max);
      expect(written).toBeDefined();
      expect(reservations[0]?.transfer(max)).toBeUndefined();
      reservations[0]?.release();
      // A full output buffer uses the small-body headroom while four preparations are held.
      const replacement = budget.reserve(max);
      expect(replacement).toBeDefined();
      expect(budget.reserve(8 * 1024)).toBeUndefined();
      written?.();
      written?.();
      expect(budget.reserve(8 * 1024)).toBeDefined();
      expect(budget.reserve(max)).toBeUndefined();
    }),
);
