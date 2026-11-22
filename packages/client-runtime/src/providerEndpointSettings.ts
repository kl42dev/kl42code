import {
  parseProviderEndpointUrl,
  type ProviderEndpointCredentialKind,
  type ProviderEndpointStatus,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderInstanceMutation,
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

export type ProviderEndpointDraft = {
  readonly baseUrl: string;
  readonly credential: string;
  readonly credentialKind: ProviderEndpointCredentialKind;
  readonly ignoreMachineProviderVariables: boolean;
};

export function supportsProviderEndpointCredentialKind(driver: ProviderInstanceConfig["driver"]) {
  return driver === "claudeAgent";
}

export function providerEndpointMutation(
  instanceId: ProviderInstanceId,
  instance: ProviderInstanceConfig,
  draft: ProviderEndpointDraft,
  action: "save" | "clearCredential" | "clearEndpoint",
): { readonly mutation: ProviderInstanceMutation } | { readonly error: string } {
  const saved = readProviderEndpointSettings(instance);
  const baseUrl = action === "save" ? draft.baseUrl.trim() : saved.baseUrl;
  const credential = draft.credential.trim();
  const canChooseKind = supportsProviderEndpointCredentialKind(instance.driver);
  if (action === "save" && (baseUrl || credential) && !parseProviderEndpointUrl(baseUrl)) {
    return {
      error: msg("Enter an HTTP or HTTPS base URL without credentials, a query, or a fragment."),
    };
  }
  if (
    action === "save" &&
    baseUrl &&
    canChooseKind &&
    saved.credentialSet &&
    draft.credentialKind !== saved.credentialKind &&
    !credential
  ) {
    return { error: msg("Enter the credential again to change its type.") };
  }
  return {
    mutation: {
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
                : credential
                  ? {
                      credential: {
                        kind: canChooseKind ? draft.credentialKind : "apiKey",
                        value: Redacted.make(credential),
                      },
                    }
                  : {}),
            },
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
