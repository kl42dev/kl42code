import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

interface EnvironmentRules {
  readonly prefixes: ReadonlyArray<string>;
  readonly names: ReadonlyArray<string>;
  readonly removeFromHost?: ReadonlyArray<string>;
  readonly defaults?: NodeJS.ProcessEnv;
  readonly managed?: ReadonlyArray<string>;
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
    ],
    managed: ["ACCESS_TOKEN", "OPENAI_API_KEY", "OPENAI_BASE_URL", "T3CODE_CODEX_LAUNCH_ARGS"],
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
  },
} satisfies Record<string, EnvironmentRules>;

export const mergeProviderProcessEnvironment = Effect.fn("mergeProviderProcessEnvironment")(
  function* (
    driver: keyof typeof rules,
    config: {
      readonly ignoreMachineProviderVariables?: boolean;
      readonly setupMode?: "managed" | "existing";
    },
    instanceEnvironment: ProviderInstanceEnvironment | undefined,
    hostEnvironment?: NodeJS.ProcessEnv,
  ) {
    const host = hostEnvironment ?? (yield* HostProcess.Environment);
    const rule: EnvironmentRules = rules[driver];
    const managed = config.setupMode === "managed";
    const isolate = config.ignoreMachineProviderVariables ?? managed;
    const base = { ...host, ...rule.defaults };
    for (const key of Object.keys(host)) {
      const name = key.toUpperCase();
      if (rule.removeFromHost?.includes(name)) delete base[key];
      if (
        isolate &&
        (rule.names.includes(name) || rule.prefixes.some((prefix) => name.startsWith(prefix)))
      ) {
        // Undefined also unsets a variable in package-manager helpers with extendEnv enabled.
        base[key] = undefined;
      }
    }
    const environment = yield* mergeProviderInstanceEnvironment(instanceEnvironment, base);
    if (managed && rule.managed !== undefined) {
      for (const key of Object.keys(environment)) {
        if (rule.managed.includes(key.toUpperCase())) environment[key] = undefined;
      }
    }
    return environment;
  },
);
