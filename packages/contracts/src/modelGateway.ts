import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

const GatewayPreset = Schema.Literals(["kimi", "glm"]);
export type GatewayPreset = typeof GatewayPreset.Type;

const VendorKey = Schema.RedactedFromValue(
  Schema.Trim.check(Schema.isPattern(/^[\x21-\x7e]{1,4096}$/u)),
);

const invalidGatewayMutation = () =>
  Effect.fail(new SchemaIssue.InvalidValue({ message: "Invalid model gateway mutation." }));

// RPC schema failures are formatted before authorization or handler execution.
export const GatewayMutation = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("replaceVendorKey"),
    vendor: GatewayPreset,
    key: VendorKey,
  }),
  Schema.Struct({
    operation: Schema.Literal("clearVendorKey"),
    vendor: GatewayPreset,
  }),
]).pipe(Schema.catchDecoding(invalidGatewayMutation), Schema.catchEncoding(invalidGatewayMutation));
export type GatewayMutation = typeof GatewayMutation.Type;

export class GatewayConfigurationError extends Schema.TaggedError<
  GatewayConfigurationError,
  { readonly brand: unique symbol }
>()("GatewayConfigurationError", {
  reason: Schema.Literals([
    "credential-store-unavailable",
    "credential-write-failed",
    "settings-unavailable",
  ]),
}) {
  override get message() {
    return "Could not configure the model gateway.";
  }
}
