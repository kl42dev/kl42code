import { expect, it } from "@effect/vitest";
import { ThreadContextPolicy } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

it("drops JSON noise, merges tagged unions, and keeps null where it is required", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.t3_theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

it("advertises the compact contextPolicy parameter while keeping exact ThreadContextPolicy decoder compatibility", () => {
  const configure = ThreadToolkit.tools.t3_thread_configure;
  const advertised = advertisedJsonSchema(configure) as {
    readonly properties: Readonly<Record<string, unknown>>;
  };
  const exactProperty = {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["off", "threshold", "providerDefaults"] },
      at: { type: "object" },
      backgroundAt: { type: "object" },
    },
    required: ["mode"],
  };
  expect(advertised.properties.contextPolicy).toEqual(exactProperty);
  expect(
    Buffer.byteLength(`,"contextPolicy":${JSON.stringify(advertised.properties.contextPolicy)}`),
  ).toBe(196);
  expect(Buffer.byteLength(JSON.stringify(configure.description))).toBe(452);

  const originalUnionDecode = Schema.decodeUnknownExit(
    Schema.toCodecJson(
      Schema.Struct({
        ...configure.parametersSchema.fields,
        contextPolicy: Schema.optional(Schema.NullOr(ThreadContextPolicy)),
      }),
    ),
  );
  const full = Schema.toCodecJson(configure.parametersSchema);
  const decode = Schema.decodeUnknownExit(full);
  const encode = Schema.encodeSync(full);
  const tokens = (value: number) => ({ unit: "tokens", value });
  const share = (basisPoints: number) => ({ unit: "windowShare", basisPoints });
  const threshold = (at: unknown, backgroundAt?: unknown) =>
    backgroundAt === undefined
      ? { mode: "threshold", at }
      : { mode: "threshold", at, backgroundAt };

  for (const [label, input, expected] of [
    ["omitted", {}, true],
    ["reset", { contextPolicy: null, modelSelection: null }, true],
    ["provider defaults", { contextPolicy: { mode: "providerDefaults" } }, true],
    ["token bound", { contextPolicy: threshold(tokens(Number.MAX_SAFE_INTEGER), tokens(1)) }, true],
    ["window share bounds", { contextPolicy: threshold(share(9_999), share(1)) }, true],
    ["zero tokens", { contextPolicy: threshold(tokens(0)) }, false],
    ["negative tokens", { contextPolicy: threshold(tokens(-1)) }, false],
    ["fractional tokens", { contextPolicy: threshold(tokens(1.1)) }, false],
    [
      "unsafe integer tokens",
      { contextPolicy: threshold(tokens(Number.MAX_SAFE_INTEGER + 1)) },
      false,
    ],
    ["basis points zero", { contextPolicy: threshold(share(0)) }, false],
    ["basis points 10k", { contextPolicy: threshold(share(10_000)) }, false],
    ["fractional basis points", { contextPolicy: threshold(share(5_000.1)) }, false],
    ["wrong unit", { contextPolicy: threshold(tokens(123), share(1)) }, false],
    ["background not lower", { contextPolicy: threshold(tokens(123), tokens(123)) }, false],
    ["background higher", { contextPolicy: threshold(tokens(123), tokens(124)) }, false],
    ["missing point", { contextPolicy: { mode: "threshold" } }, false],
    [
      "off with null placeholders",
      { contextPolicy: { mode: "off", at: null, backgroundAt: null } },
      true,
    ],
    ["off with irrelevant scalar point", { contextPolicy: { mode: "off", at: 123 } }, true],
  ] as const) {
    const prior = originalUnionDecode(input);
    const current = decode(input);
    expect(current._tag === "Success", label).toBe(expected);
    expect(current._tag, label).toBe(prior._tag);
    if (current._tag === "Success" && prior._tag === "Success") {
      expect(current.value, label).toEqual(prior.value);
      const roundtrip = decode(encode(current.value));
      expect(roundtrip._tag, `${label} roundtrip`).toBe("Success");
      if (roundtrip._tag === "Success") {
        expect(roundtrip.value, `${label} roundtrip`).toEqual(current.value);
      }
    }
  }
});
