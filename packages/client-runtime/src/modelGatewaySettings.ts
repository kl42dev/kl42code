import {
  decodeGatewayPresetEntry,
  EnvironmentAuthorizationError,
  GatewayConfigurationError,
  isManagedDriverAllowed,
  isModelGatewayInstanceId,
  MODEL_GATEWAY_DRIVER,
  ProviderDriverKind,
  ProviderInstanceId,
  type GatewayMutation,
  GatewayPreset,
  type GatewayStatus,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { EnvironmentRpcUnavailableError } from "./rpc/client.ts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./state/runtime.ts";

export type GatewayHarness = Extract<GatewayMutation, { operation: "createPreset" }>["harness"];
export type GatewaySetupStep = "create" | "conflict" | "replace" | "reuse";
const gatewayHarnesses = ["codex", "claudeAgent"] as const satisfies readonly GatewayHarness[];
export const gatewayVendors = GatewayPreset.literals;
export const gatewayHarnessNames: Record<GatewayHarness, string> = {
  codex: "Codex",
  claudeAgent: "Claude Code",
};
export const gatewayVendorNames: Record<GatewayPreset, string> = { kimi: "Kimi", glm: "GLM" };

export const gatewayPresetsTitle = msg("Gateway presets");
export const gatewayPresetRemovedMessage = msg("This preset no longer exists on the environment.");
export const addGatewayPresetLabel = msg("Add gateway preset");
export const gatewayUnsupportedMessage = msg(
  "This environment's version of T3 does not support gateway presets.",
);
export const gatewayReadOnlyMessage = msg(
  "This session needs permission to manage providers and change settings on this environment.",
);
export const gatewayCapabilitiesMessage = msg(
  "Text and client tools. Uses the vendor's default reasoning.",
);
export const gatewayLimitsMessage = msg("Images and application text generation are unavailable.");
export const gatewayImagesUnavailableMessage = msg("Images unavailable");
const gatewayImageBlockMessage = msg(
  "Gateway presets can't send images. Remove the images or choose another model.",
);
export const gatewayKeyProtectionMessage = msg(
  "An agent with full access on this machine can reach the vendor keys.",
);
export const gatewayKeyStorageMessage = msg(
  "The key is stored on {environment}. One key serves all presets for this vendor there. Clearing it stops all of them.",
);
export const gatewayKeyLabel = msg("Coding plan key");
export const gatewayKeySetMessage = msg("A key is set");
const gatewayKeyMissingMessage = msg("No key is set");
export const gatewayEndpointLabel = msg("T3 managed gateway");
export const gatewayOptionalKeyMessage = msg(
  "Leave the key blank to reuse a saved key or add one later.",
);
export const gatewayReplaceThenAddMessage = msg("Save the preset to use the replacement key.");
export const gatewayRemoveMessage = msg(
  "Removing this preset keeps its thread history and the shared vendor key.",
);
export const gatewayClearMessage = msg("Clear the {vendor} key on {environment}?");
export const gatewayClearImpactMessage = msg(
  "These presets will stop working until you add a new key.",
);

export type ModelGatewaySettingsAccess = "unsupported" | "read-only" | "editable";

export function modelGatewaySettingsAccess(
  capabilities: { readonly modelGatewayPresets?: boolean } | undefined,
  allowed: boolean,
): ModelGatewaySettingsAccess {
  if (capabilities?.modelGatewayPresets !== true) return "unsupported";
  return allowed ? "editable" : "read-only";
}

export function availableGatewayHarnesses(policy: ServerConfig["managedPolicy"]) {
  return gatewayHarnesses.filter((harness) =>
    isManagedDriverAllowed(policy, ProviderDriverKind.make(harness)),
  );
}

export function isGatewayProvider(provider: Pick<ServerProvider, "instanceId" | "gatewayStatus">) {
  return provider.gatewayStatus !== undefined || isModelGatewayInstanceId(provider.instanceId);
}

function isGatewayBlockedImageAttachment(attachment: {
  readonly type: string;
  readonly mimeType?: string | undefined;
}): boolean {
  return (
    attachment.type === "image" ||
    (attachment.type === "file" &&
      typeof attachment.mimeType === "string" &&
      /^image\//i.test(attachment.mimeType))
  );
}

export function gatewayImageBlockReason(
  instanceId: ProviderInstanceId,
  attachments: ReadonlyArray<{
    readonly type: string;
    readonly mimeType?: string | undefined;
  }>,
): string | undefined {
  return isModelGatewayInstanceId(instanceId) && attachments.some(isGatewayBlockedImageAttachment)
    ? gatewayImageBlockMessage
    : undefined;
}

export type GatewayPresetRow = {
  readonly instanceId: ProviderInstanceId;
  readonly harness: GatewayHarness;
  readonly vendor: GatewayPreset;
  readonly label: string;
  readonly enabled: boolean;
  readonly status: GatewayStatus | undefined;
};

export function gatewayPresetRows(
  instances: ServerSettings["providerInstances"] | undefined,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "gatewayStatus">>,
): readonly GatewayPresetRow[] {
  const live = new Map(
    providers.filter(isGatewayProvider).map((provider) => [provider.instanceId, provider]),
  );
  return Object.entries(instances ?? {}).flatMap(([id, instance]) => {
    if (instance.driver !== MODEL_GATEWAY_DRIVER) return [];
    const instanceId = ProviderInstanceId.make(id);
    if (!isModelGatewayInstanceId(instanceId)) return [];
    const decoded = decodeGatewayPresetEntry(instance);
    if (Option.isNone(decoded)) return [];
    const entry = decoded.value;
    const { harness, preset: vendor } = entry.config;
    const snapshot = live.get(instanceId);
    return [
      {
        instanceId,
        harness,
        vendor,
        label: entry.displayName,
        enabled: entry.enabled,
        status:
          snapshot?.driver === harness && snapshot.gatewayStatus?.preset === vendor
            ? snapshot.gatewayStatus
            : undefined,
      },
    ];
  });
}

export function gatewayVendorKeyConfigured(
  presets: readonly GatewayPresetRow[],
  vendor: GatewayPreset,
  configuredVendors?: readonly GatewayPreset[],
): boolean | undefined {
  let configured: boolean | undefined;
  for (const preset of presets) {
    if (preset.vendor !== vendor || preset.status === undefined) continue;
    if (preset.status.keyConfigured) return true;
    configured = false;
  }
  return configured ?? configuredVendors?.includes(vendor);
}

const waitingForStatus = msg("Waiting for the environment to report preset status.");

export function gatewayVendorRows(
  presets: readonly GatewayPresetRow[],
  configuredVendors?: readonly GatewayPreset[],
) {
  return gatewayVendors.flatMap((vendor) => {
    const vendorPresets = presets.filter((preset) => preset.vendor === vendor);
    const keyConfigured = gatewayVendorKeyConfigured(vendorPresets, vendor, configuredVendors);
    if (vendorPresets.length === 0 && keyConfigured !== true) return [];
    return [{ vendor, presets: vendorPresets, keyConfigured }];
  });
}

export function gatewayVendorKeyStatusMessage(keyConfigured: boolean | undefined): string {
  if (keyConfigured === undefined) return waitingForStatus;
  return keyConfigured ? gatewayKeySetMessage : gatewayKeyMissingMessage;
}

const unavailableMessages = {
  disabled: msg("Enable the preset to use it again."),
  "missing-key": msg("Add this vendor's coding plan key on this environment."),
  "runtime-missing": msg("Install a compatible harness on this environment."),
  "unsupported-version": msg("This harness version cannot run the preset."),
  "managed-endpoint": msg("Managed provider settings override the preset's endpoint."),
  "managed-policy": msg("This environment's policy prevents the preset from running."),
} satisfies Record<Extract<GatewayStatus, { readiness: "unavailable" }>["reason"], string>;

const unsupportedVersionMessages = {
  codex: msg("This harness version cannot run the preset. Use Codex 0.171.0-alpha.13."),
  claudeAgent: msg(
    "This harness version cannot run the preset. Use Claude Code 2.1.330 with Agent SDK 0.3.321.",
  ),
} satisfies Record<GatewayHarness, string>;

export function gatewayUnavailableMessage(
  status: GatewayStatus | undefined,
  harness: string | undefined,
): string {
  if (status?.readiness !== "unavailable") return waitingForStatus;
  if (
    status.reason === "unsupported-version" &&
    (harness === "codex" || harness === "claudeAgent")
  ) {
    return unsupportedVersionMessages[harness];
  }
  return unavailableMessages[status.reason];
}

export function gatewayPresetStatusMessage(preset: GatewayPresetRow): string {
  if (!preset.enabled) return unavailableMessages.disabled;
  if (preset.status?.readiness === "ready") {
    return msg("Ready. The environment has a key and a compatible harness.");
  }
  return preset.status?.reason === "disabled"
    ? waitingForStatus
    : gatewayUnavailableMessage(preset.status, preset.harness);
}

export function gatewaySetupShowsKey(step: GatewaySetupStep, keyConfigured: boolean | undefined) {
  return step === "replace" || (step === "create" && keyConfigured !== true);
}

export function gatewaySetupMutation(
  harness: GatewayHarness,
  vendor: GatewayPreset,
  step: GatewaySetupStep,
  enteredKey?: Redacted.Redacted<string>,
): Extract<GatewayMutation, { operation: "createPreset" | "replaceVendorKey" }> | undefined {
  if (step === "replace") {
    return enteredKey === undefined
      ? undefined
      : {
          operation: "replaceVendorKey",
          vendor,
          key: enteredKey,
        };
  }
  const key = step === "create" ? enteredKey : undefined;
  return {
    operation: "createPreset",
    harness,
    preset: vendor,
    label: `${gatewayHarnessNames[harness]} · ${gatewayVendorNames[vendor]}`,
    ...(key === undefined ? {} : { key }),
  };
}

export function takeGatewayKey(
  input: string,
  clear: () => void,
  required = false,
): { readonly key: Redacted.Redacted<string> | undefined } | { readonly error: string } {
  clear();
  const value = input.trim();
  if (!value && !required) return { key: undefined };
  return /^[\x21-\x7e]{1,4096}$/u.test(value)
    ? { key: Redacted.make(value) }
    : { error: msg("Enter a valid coding plan key.") };
}

type MutationErrorReason = GatewayConfigurationError["reason"];
const gatewayMutationMessages = {
  "credential-store-unavailable": msg(
    "This environment's key store is unavailable. Try again when it is available.",
  ),
  "credential-write-failed": msg("The environment could not save or clear the key. Try again."),
  "settings-unavailable": msg(
    "This environment's settings are unavailable. Reconnect and try again.",
  ),
  "key-already-configured": msg(
    "This environment already has a key for this vendor. Use the existing key or explicitly replace it.",
  ),
  "preset-not-found": gatewayPresetRemovedMessage,
  "preset-policy-blocked": msg("This environment's policy blocks this preset."),
  "insecure-transport": msg(
    "Connect over HTTPS, through a secure tunnel, or from the environment itself to save a key.",
  ),
} satisfies Record<MutationErrorReason, string>;

const isGatewayConfigurationError = Schema.is(GatewayConfigurationError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isUnavailableError = Schema.is(EnvironmentRpcUnavailableError);

export function gatewayMutationFailure(error: unknown): {
  readonly reason: MutationErrorReason | "read-only" | "unsupported" | "unknown";
  readonly message: string;
} {
  if (isGatewayConfigurationError(error)) {
    return { reason: error.reason, message: gatewayMutationMessages[error.reason] };
  }
  if (isAuthorizationError(error)) {
    return { reason: "read-only", message: gatewayReadOnlyMessage };
  }
  if (isUnavailableError(error) && error.i18nMessage?.[0] === gatewayUnsupportedMessage) {
    return { reason: "unsupported", message: gatewayUnsupportedMessage };
  }
  return {
    reason: "unknown",
    message: msg("Could not update gateway presets. Check the connection and try again."),
  };
}

export function gatewayMutationResult<A>(result: AtomCommandResult<A, unknown>) {
  if (result._tag === "Success") return { kind: "success", value: result.value } as const;
  if (isAtomCommandInterrupted(result)) return { kind: "interrupted" } as const;
  return { kind: "failure", ...gatewayMutationFailure(squashAtomCommandFailure(result)) } as const;
}
