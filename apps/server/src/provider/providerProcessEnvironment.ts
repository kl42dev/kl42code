import {
  parseProviderEndpointUrl,
  type ClaudeSettings,
  type ProviderInstanceEnvironment,
} from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

export const CODEX_ENDPOINT_CREDENTIAL_VARIABLE = "T3CODE_CODEX_ENDPOINT_API_KEY";

interface EnvironmentRules {
  readonly prefixes: ReadonlyArray<string>;
  readonly names: ReadonlyArray<string>;
  readonly removeFromHost?: ReadonlyArray<string>;
  readonly defaults?: NodeJS.ProcessEnv;
  readonly managed?: ReadonlyArray<string>;
  readonly endpoint: ReadonlyArray<string>;
}

const rules = {
  codex: {
    prefixes: ["OPENAI_", "AZURE_OPENAI_"],
    names: [
      "ACCESS_TOKEN",
      "CODEX_API_KEY",
      "CODEX_BASE_URL",
      "CODEX_CHATGPT_BASE_URL",
      "T3CODE_CODEX_LAUNCH_ARGS",
      CODEX_ENDPOINT_CREDENTIAL_VARIABLE,
    ],
    managed: ["ACCESS_TOKEN", "OPENAI_API_KEY", "OPENAI_BASE_URL", "T3CODE_CODEX_LAUNCH_ARGS"],
    endpoint: [
      "ACCESS_TOKEN",
      "CODEX_API_KEY",
      "CODEX_BASE_URL",
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
      "T3CODE_CODEX_LAUNCH_ARGS",
      CODEX_ENDPOINT_CREDENTIAL_VARIABLE,
    ],
  },
  claudeAgent: {
    prefixes: ["ANTHROPIC_", "CLAUDE_CODE_USE_"],
    names: [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
      "CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS",
      "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
      "CLAUDE_CODE_SKIP_VERTEX_AUTH",
      "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
      "AWS_BEARER_TOKEN_BEDROCK",
    ],
    removeFromHost: [
      "CLAUDECODE",
      "CLAUDE_CODE_SESSION_ID",
      "CLAUDE_CODE_HOST_SESSION_ID",
      "CLAUDE_CODE_CHILD_SESSION",
      "CLAUDE_CODE_SESSION_ATTENDED",
      "CLAUDE_CODE_MESSAGING_SOCKET",
      "CLAUDE_CODE_MESSAGING_TOKEN",
      "CLAUDE_CODE_EXECPATH",
      "CLAUDE_CODE_DESKTOP_APP_VERSION",
      "CLAUDE_EFFORT",
      "CLAUDE_PID",
      "CLAUDE_AGENT_SDK_VERSION",
      "ELECTRON_RUN_AS_NODE",
    ],
    defaults: { CLAUDE_CODE_ENTRYPOINT: "t3-code" },
    endpoint: [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_CUSTOM_HEADERS",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
    ],
  },
} satisfies Record<string, EnvironmentRules>;

interface EndpointSettings {
  readonly endpointUrl?: string;
  readonly endpointCredential?: Redacted.Redacted<string>;
}

interface ProviderIsolationSettings {
  readonly ignoreMachineProviderVariables?: boolean;
  readonly setupMode?: "managed" | "existing";
}

export function providerMachineEnvironmentUnsets(
  driver: keyof typeof rules,
  config: ProviderIsolationSettings,
  host: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (!(config.ignoreMachineProviderVariables ?? config.setupMode === "managed")) return {};
  const rule: EnvironmentRules = rules[driver];
  const unsets: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(host)) {
    const name = key.toUpperCase();
    if (rule.names.includes(name) || rule.prefixes.some((prefix) => name.startsWith(prefix))) {
      // Undefined also unsets a variable in helpers that extend the parent environment.
      unsets[key] = undefined;
    }
  }
  return unsets;
}

export function endpointCredentialValue(credential: Redacted.Redacted<string> | undefined) {
  const value = credential === undefined ? undefined : Redacted.value(credential);
  return value && value !== "••••••" ? value : undefined;
}

export function redactEndpointCredential(text: string, credential: string | undefined): string {
  if (!credential) return text;
  const encoded = JSON.stringify(credential).slice(1, -1);
  return text.replaceAll(credential, "[REDACTED]").replaceAll(encoded, "[REDACTED]");
}

export function endpointDiagnosticRedactor(credential: string | undefined) {
  if (!credential) return undefined;
  const redact = <A>(value: A): A => {
    if (typeof value === "string") return redactEndpointCredential(value, credential) as A;
    if (Array.isArray(value)) return value.map(redact) as A;
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, field]) => [key, redact(field)]),
      ) as A;
    }
    return value;
  };
  return redact;
}

export function isolateEndpointEnvironment(
  driver: keyof typeof rules,
  config: EndpointSettings,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (!config.endpointUrl || !parseProviderEndpointUrl(config.endpointUrl)) return environment;
  const next = { ...environment };
  const selectors: ReadonlyArray<string> = rules[driver].endpoint;
  for (const key of Object.keys(next)) {
    if (selectors.includes(key.toUpperCase())) next[key] = undefined;
  }
  if (driver === "codex") {
    next[CODEX_ENDPOINT_CREDENTIAL_VARIABLE] = endpointCredentialValue(config.endpointCredential);
  }
  return next;
}

export function claudeEndpointFlagSettings(
  config: Pick<ClaudeSettings, "endpointUrl" | "endpointCredential" | "endpointCredentialKind">,
) {
  if (!config.endpointUrl || !parseProviderEndpointUrl(config.endpointUrl)) return undefined;
  const value = endpointCredentialValue(config.endpointCredential);
  const key =
    config.endpointCredentialKind === "token" ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY";
  return {
    apiKeyHelper: "",
    env: {
      ...Object.fromEntries(rules.claudeAgent.endpoint.map((name) => [name, ""])),
      ANTHROPIC_BASE_URL: config.endpointUrl,
    },
    ...(value === undefined ? {} : { secretEnv: { [key]: value } }),
  };
}

export const mergeProviderProcessEnvironment = Effect.fn("mergeProviderProcessEnvironment")(
  function* (
    driver: keyof typeof rules,
    config: EndpointSettings & ProviderIsolationSettings,
    instanceEnvironment: ProviderInstanceEnvironment | undefined,
    hostEnvironment?: NodeJS.ProcessEnv,
  ) {
    const host = hostEnvironment ?? (yield* HostProcess.Environment);
    const rule: EnvironmentRules = rules[driver];
    const managed = config.setupMode === "managed";
    const base = {
      ...host,
      ...rule.defaults,
      ...providerMachineEnvironmentUnsets(driver, config, host),
    };
    for (const key of Object.keys(host)) {
      if (rule.removeFromHost?.includes(key.toUpperCase())) delete base[key];
    }
    const environment = yield* mergeProviderInstanceEnvironment(instanceEnvironment, base);
    if (managed && rule.managed !== undefined) {
      for (const key of Object.keys(environment)) {
        if (rule.managed.includes(key.toUpperCase())) environment[key] = undefined;
      }
    }
    return isolateEndpointEnvironment(driver, config, environment);
  },
);
