import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import type * as SchemaIssue from "effect/SchemaIssue";
import { Tool } from "effect/ai";

type Json = unknown;
type JsonObject = { [key: string]: Json };

const isNullSchema = (value: Json) =>
  Predicate.isObject(value) && value.type === "null" && Object.keys(value).length === 1;

const isBareAnyOf = (value: Json): value is { anyOf: Array<Json> } =>
  Predicate.isObject(value) && Array.isArray(value.anyOf) && Object.keys(value).length === 1;

// A `Schema.fromJsonString` fallback. Advertised beside object shapes, it invites stringified input.
const isJsonStringSchema = (value: Json) =>
  Predicate.isObject(value) &&
  value.type === "string" &&
  value.contentMediaType === "application/json";

const SAFE_INTEGER_BOUNDS: Record<string, number> = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};

// Gemini rejects function declarations whose enums hold anything but strings.
const isNonStringEnum = (key: string, value: Json) =>
  key === "enum" && Array.isArray(value) && value.some((item) => typeof item !== "string");

const tagOf = (branch: JsonObject, key: string): Json => {
  const property = Predicate.isObject(branch.properties) ? branch.properties[key] : undefined;
  return Predicate.isObject(property) && Array.isArray(property.enum) && property.enum.length === 1
    ? property.enum[0]
    : undefined;
};

/** One object for a tagged union of objects: each property once, the tag listing every value. */
const mergeTaggedObjects = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (branch): branch is JsonObject & { properties: JsonObject } =>
      Predicate.isObject(branch) &&
      branch.type === "object" &&
      Predicate.isObject(branch.properties),
  );
  if (objects.length !== branches.length) return undefined;
  const tag = Object.keys(objects[0]!.properties).find((key) => {
    const values = objects.map((object) => tagOf(object, key));
    return values.every((value) => value !== undefined) && new Set(values).size === values.length;
  });
  if (tag === undefined) return undefined;
  const properties: JsonObject = {
    [tag]: { type: "string", enum: objects.map((object) => tagOf(object, tag)) },
  };
  for (const object of objects) {
    for (const [name, property] of Object.entries(object.properties)) {
      if (name === tag) continue;
      const seen = properties[name];
      if (seen === undefined) properties[name] = property;
      else if (JSON.stringify(seen) !== JSON.stringify(property)) {
        const options = Predicate.isObject(seen) && isBareAnyOf(seen) ? seen.anyOf : [seen];
        if (!options.some((option) => JSON.stringify(option) === JSON.stringify(property)))
          properties[name] = { anyOf: [...options, property] };
      }
    }
  }
  const [first = [], ...others] = objects.map((object) =>
    Array.isArray(object.required) ? object.required : [],
  );
  const requiredByAll = first.filter(
    (name) => name !== tag && others.every((required) => required.includes(name)),
  );
  return { type: "object", properties, required: [tag, ...requiredByAll] };
};

const compact = (schema: Json, optional: boolean): Json => {
  if (Array.isArray(schema)) return schema.map((item) => compact(item, false));
  if (!Predicate.isObject(schema)) return schema;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  let result: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" && value === true) continue;
    if (SAFE_INTEGER_BOUNDS[key] === value) continue;
    if (isNonStringEnum(key, value)) continue;
    result[key] =
      key === "properties" && Predicate.isObject(value)
        ? Object.fromEntries(
            Object.entries(value).map(([name, property]) => [
              name,
              compact(property, !required.has(name)),
            ]),
          )
        : compact(value, false);
  }
  if (Array.isArray(result.anyOf)) {
    const branches = result.anyOf
      .flatMap((branch) => (isBareAnyOf(branch) ? branch.anyOf : [branch]))
      .filter((branch) => !(optional && isNullSchema(branch)) && !isJsonStringSchema(branch));
    const { anyOf: _anyOf, ...rest } = result;
    const only = branches.length === 1 ? branches[0] : mergeTaggedObjects(branches);
    result = Predicate.isObject(only) ? { ...only, ...rest } : { ...rest, anyOf: branches };
  }
  return result;
};

/**
 * Optional compact advertised JSON schemas for specific top-level parameters of a tool.
 * Affects only the advertised catalog schema; decoding still runs the tool's full schema.
 */
export const AdvertisedPropertySchemas = Context.Reference<Readonly<Record<string, JsonObject>>>(
  "t3/mcp/AdvertisedPropertySchemas",
  {
    defaultValue: () => ({}),
  },
);

/**
 * The input schema T3 advertises for a tool. Drops JSON noise that every thread pays for:
 * `additionalProperties: true`, safe-integer bounds, nested `anyOf`, JSON-string fallbacks, and
 * the `null` branch of optional properties. A tagged union of objects becomes one object.
 * Decoding still uses the full schema, so each tag's own required fields still apply.
 */
export const advertisedJsonSchema = (tool: Tool.Any) => {
  const compacted = compact(Tool.getJsonSchema(tool), false);
  const overrides = Context.get(tool.annotations, AdvertisedPropertySchemas);
  if (
    Object.keys(overrides).length > 0 &&
    Predicate.isObject(compacted) &&
    Predicate.isObject(compacted.properties)
  ) {
    const properties = compacted.properties;
    return {
      ...compacted,
      properties: {
        ...properties,
        ...Object.fromEntries(
          Object.entries(overrides).filter(([key]) => Object.hasOwn(properties, key)),
        ),
      },
    } as ReturnType<typeof Tool.getJsonSchema>;
  }
  return compacted as ReturnType<typeof Tool.getJsonSchema>;
};

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;

const cutArgumentName = (text: string) => {
  if (text.length <= MAX_ARGUMENT_NAME_CHARS) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(MAX_ARGUMENT_NAME_CHARS - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? MAX_ARGUMENT_NAME_CHARS - 1 : MAX_ARGUMENT_NAME_CHARS)}…`;
};

/**
 * Rejects top-level arguments the advertised schema does not list, naming them. Nested objects stay lenient:
 * the advertised schema merges tagged unions, so strict decoding would reject keys agents were shown.
 */
const advertisedArgumentsOnly = (tool: Tool.Any) => {
  const { properties } = advertisedJsonSchema(tool);
  const accepted = new Set(Predicate.isObject(properties) ? Object.keys(properties) : []);
  const acceptedText = [...accepted].join(", ") || "none";
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((input) => {
      const unknown = Object.keys(input).filter((key) => !accepted.has(key));
      if (unknown.length === 0) return undefined;
      const named = unknown
        .slice(0, MAX_NAMED_ARGUMENTS)
        .map((key) => JSON.stringify(cutArgumentName(key)));
      const more =
        unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
      return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
    }),
  );
};

/** The top-level argument names a decode failure points at. */
const failingArguments = (
  issue: SchemaIssue.Issue,
  names = new Set<PropertyKey>(),
): Set<PropertyKey> => {
  switch (issue._tag) {
    case "Pointer":
      if (issue.path.length > 0) names.add(issue.path[0]!);
      return names;
    case "Composite":
    case "AnyOf":
      for (const inner of issue.issues) failingArguments(inner, names);
      return names;
    case "Filter":
    case "Encoding":
      return failingArguments(issue.issue, names);
    default:
      return names;
  }
};

// Only arguments that failed are rewritten: a string argument may legitimately hold the text "null".
const replaceFailedNullStrings = (
  input: Readonly<Record<string, unknown>>,
  failed: ReadonlySet<PropertyKey>,
): Record<string, unknown> | undefined => {
  const entries = Object.entries(input);
  const rewrite = (key: string, value: unknown) => value === "null" && failed.has(key);
  if (!entries.some(([key, value]) => rewrite(key, value))) return undefined;
  // Object.fromEntries defines own properties even for "__proto__", keeping unknown-key checks intact.
  return Object.fromEntries(
    entries.map(([key, value]) => [key, rewrite(key, value) ? null : value]),
  );
};

/**
 * Decodes tool arguments against the advertised top-level keys and the tool's JSON codec.
 * When decoding fails on top-level arguments whose value is the exact string `"null"`, retries
 * once with those arguments as JSON `null`; if the retry also fails, returns the first failure.
 */
export const advertisedParametersSchema = (tool: Tool.Any) => {
  const parametersSchema = tool.parametersSchema as Schema.Codec<unknown, unknown>;
  const base = advertisedArgumentsOnly(tool).pipe(
    Schema.decodeTo(Schema.toCodecJson(parametersSchema)),
  );
  const decodeBase = Schema.decodeUnknownEffect(base);
  const encodeBase = Schema.encodeUnknownEffect(base);
  return Schema.Record(Schema.String, Schema.Unknown).pipe(
    Schema.decodeTo(Schema.toType(parametersSchema), {
      decode: SchemaGetter.transformEffect((input, options) =>
        Effect.result(decodeBase(input, options)).pipe(
          Effect.flatMap((first) => {
            if (Result.isSuccess(first)) return Effect.succeed(first.success);
            const firstIssue = first.failure.issue;
            if (!Object.values(input).includes("null")) return Effect.fail(firstIssue);
            // The first failure may stop at one argument; the retry needs every argument that failed.
            return Effect.result(decodeBase(input, { ...options, errors: "all" })).pipe(
              Effect.flatMap((every) => {
                const rewritten = Result.isSuccess(every)
                  ? undefined
                  : replaceFailedNullStrings(input, failingArguments(every.failure.issue));
                if (rewritten === undefined) return Effect.fail(firstIssue);
                return Effect.result(decodeBase(rewritten, options)).pipe(
                  Effect.flatMap((second) =>
                    Result.isSuccess(second)
                      ? Effect.succeed(second.success)
                      : Effect.fail(firstIssue),
                  ),
                );
              }),
            );
          }),
        ),
      ),
      encode: SchemaGetter.transformEffect((value, options) =>
        encodeBase(value, options).pipe(Effect.mapError((error) => error.issue)),
      ),
    }),
  );
};
