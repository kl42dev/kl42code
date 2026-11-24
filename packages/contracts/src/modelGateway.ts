import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const GatewayPreset = Schema.Literals(["kimi", "glm"]);
export type GatewayPreset = typeof GatewayPreset.Type;

const gatewayStatusFields = {
  preset: GatewayPreset,
  keyConfigured: Schema.Boolean,
};
const GatewayUnavailableReason = Schema.Literals([
  "disabled",
  "missing-key",
  "runtime-missing",
  "unsupported-version",
  "managed-endpoint",
  "managed-policy",
]);
export const GatewayStatus = Schema.Union([
  Schema.Struct({ ...gatewayStatusFields, readiness: Schema.Literal("ready") }),
  Schema.Struct({
    ...gatewayStatusFields,
    readiness: Schema.Literal("unavailable"),
    reason: GatewayUnavailableReason,
  }),
]);
export type GatewayStatus = typeof GatewayStatus.Type;

const GatewayHarness = Schema.Literals(["codex", "claudeAgent"]);
export const MODEL_GATEWAY_DRIVER = ProviderDriverKind.make("modelGateway");
export const MODEL_GATEWAY_INSTANCE_PREFIX = "model-gateway-";
export const isModelGatewayInstanceId = (id: ProviderInstanceId): boolean =>
  id.startsWith(MODEL_GATEWAY_INSTANCE_PREFIX);

const GatewayLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const GatewayPresetEntry = Schema.Struct({
  driver: Schema.Literal("modelGateway"),
  displayName: GatewayLabel,
  enabled: Schema.Boolean,
  config: Schema.Struct({
    version: Schema.Literal(1),
    harness: GatewayHarness,
    preset: GatewayPreset,
  }),
});
export const decodeGatewayPresetEntry = Schema.decodeUnknownOption(GatewayPresetEntry, {
  onExcessProperty: "error",
});
export type GatewayPresetEntry = typeof GatewayPresetEntry.Type;

const VendorKey = Schema.RedactedFromValue(
  Schema.Trim.check(Schema.isPattern(/^[\x21-\x7e]{1,4096}$/u)),
);

const invalidGatewayMutation = () =>
  Effect.fail(new SchemaIssue.InvalidValue({ message: "Invalid model gateway mutation." }));

// RPC schema failures are formatted before authorization or handler execution.
export const GatewayMutation = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("createPreset"),
    preset: GatewayPreset,
    harness: GatewayHarness,
    label: GatewayLabel,
    key: Schema.optionalKey(VendorKey),
  }),
  Schema.Struct({
    operation: Schema.Literal("setPresetEnabled"),
    instanceId: ProviderInstanceId,
    enabled: Schema.Boolean,
  }),
  Schema.Struct({
    operation: Schema.Literal("removePreset"),
    instanceId: ProviderInstanceId,
  }),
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

export const GatewayMutationResult = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
});
export type GatewayMutationResult = typeof GatewayMutationResult.Type;

export class GatewayConfigurationError extends Schema.TaggedError<
  GatewayConfigurationError,
  { readonly brand: unique symbol }
>()("GatewayConfigurationError", {
  reason: Schema.Literals([
    "credential-store-unavailable",
    "credential-write-failed",
    "settings-unavailable",
    "key-already-configured",
    "preset-not-found",
    "preset-policy-blocked",
    "insecure-transport",
  ]),
}) {
  override get message() {
    return "Could not configure the model gateway.";
  }
}
