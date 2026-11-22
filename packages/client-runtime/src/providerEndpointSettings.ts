import type {
  ProviderEndpointCredentialKind,
  ProviderEndpointStatus,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ProviderInstanceMutation,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { msg } from "gt-i18n";

export const providerEndpointSettingKeys = [
  "endpointUrl",
  "endpointCredentialKind",
  "endpointCredential",
  "ignoreMachineProviderVariables",
] as const;

function instanceConfig(instance: ProviderInstanceConfig) {
  const config = instance.config;
  return config !== null && typeof config === "object" && !Array.isArray(config)
    ? (config as Readonly<Record<string, unknown>>)
    : {};
}

export function readProviderEndpointSettings(instance: ProviderInstanceConfig) {
  const config = instanceConfig(instance);
  const kind: ProviderEndpointCredentialKind =
    config.endpointCredentialKind === "token" ? "token" : "apiKey";
  return {
    baseUrl: typeof config.endpointUrl === "string" ? config.endpointUrl : "",
    credentialKind: kind,
    credentialSet:
      typeof config.endpointCredential === "string" && config.endpointCredential.length > 0,
    ignoreMachineProviderVariables:
      typeof config.ignoreMachineProviderVariables === "boolean"
        ? config.ignoreMachineProviderVariables
        : instance.driver === "codex" && config.setupMode === "managed",
  };
}

export function providerEndpointMutation(
  instanceId: ProviderInstanceId,
  instance: ProviderInstanceConfig,
  draft: {
    readonly baseUrl: string;
    readonly credential: string;
    readonly credentialKind: ProviderEndpointCredentialKind;
    readonly ignoreMachineProviderVariables: boolean;
  },
  action: "save" | "clearCredential" | "clearEndpoint",
): ProviderInstanceMutation {
  const saved = readProviderEndpointSettings(instance);
  const baseUrl = action === "save" ? draft.baseUrl.trim() : saved.baseUrl;
  return {
    operation: "upsert",
    instanceId,
    instance:
      action === "save" &&
      draft.ignoreMachineProviderVariables !== saved.ignoreMachineProviderVariables
        ? {
            ...instance,
            config: {
              ...instanceConfig(instance),
              ignoreMachineProviderVariables: draft.ignoreMachineProviderVariables,
            },
          }
        : instance,
    endpointUpdate:
      action === "clearEndpoint" || baseUrl === ""
        ? null
        : {
            baseUrl,
            ...(action === "clearCredential"
              ? { credential: null }
              : draft.credential.trim()
                ? {
                    credential: {
                      kind: draft.credentialKind,
                      value: Redacted.make(draft.credential.trim()),
                    },
                  }
                : {}),
          },
  };
}

export const providerEndpointSourceLabels: Readonly<
  Record<ProviderEndpointStatus["source"], string>
> = {
  instance: msg("This instance"),
  harnessHome: msg("Harness config folder"),
  machine: msg("Server machine"),
  vendorDefault: msg("Vendor default"),
};
