import {
  parseProviderEndpointUrl,
  type ClaudeSettings,
  type CodexSettings,
  type ProviderEndpointStatus,
  type ProviderInstanceEnvironment,
} from "@t3tools/contracts";
import { deepMerge } from "@t3tools/shared/Struct";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { parse as parseToml } from "smol-toml";
import {
  codexExecLaunchArgs,
  resolveCodexInstanceEndpoint,
  resolveCodexLaunchArgs,
} from "./codexLaunchArgs.ts";
import { customClaudeApiEndpointHost, readClaudeSettingsEnv } from "./Drivers/ClaudeSkills.ts";
import {
  claudeEndpointFlagSettings,
  endpointCredentialValue,
} from "./providerProcessEnvironment.ts";

const httpUrl = (value: string | undefined) => {
  const url = URL.parse(value?.trim() ?? "");
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url : null;
};

function describeEndpoint(
  baseUrl: string | undefined,
  source: ProviderEndpointStatus["source"],
  defaultHostname: string,
  widerThan: string | undefined = undefined,
): ProviderEndpointStatus {
  const url = httpUrl(baseUrl);
  const expected = httpUrl(widerThan);
  return {
    hostname: url?.hostname ?? defaultHostname,
    source: url ? source : "vendorDefault",
    ...(expected !== null && expected.href !== url?.href
      ? { warning: "overriddenByWiderSetting" as const }
      : {}),
  };
}

function hasInstanceVariable(environment: ProviderInstanceEnvironment | undefined, name: string) {
  return environment?.some((variable) => variable.name.toUpperCase() === name) ?? false;
}

function withInstanceEndpointIdentity(
  status: ProviderEndpointStatus,
  baseUrl: string,
  config: Pick<ClaudeSettings, "endpointCredential">,
): ProviderEndpointStatus {
  return {
    ...status,
    instanceEndpoint: {
      host: new URL(baseUrl).host,
      hasCredential: endpointCredentialValue(config.endpointCredential) !== undefined,
    },
  };
}

const instanceEndpointWins = (baseUrl: string, managedBaseUrl: string | undefined) =>
  managedBaseUrl === undefined || httpUrl(managedBaseUrl)?.href === httpUrl(baseUrl)?.href;

export function claudeEndpointStatus(input: {
  readonly endpointUrl?: string | undefined;
  readonly launchBaseUrl?: string | undefined;
  readonly homeBaseUrl?: string | undefined;
  readonly managedBaseUrl?: string | undefined;
  readonly processBaseUrl?: string | undefined;
  readonly instanceBaseUrl?: boolean;
}): ProviderEndpointStatus {
  const explicit = input.endpointUrl ?? input.launchBaseUrl;
  const instanceVariable = input.instanceBaseUrl ? input.processBaseUrl : undefined;
  const defaultHostname = "api.anthropic.com";
  if (input.managedBaseUrl !== undefined)
    return describeEndpoint(
      input.managedBaseUrl,
      "machine",
      defaultHostname,
      explicit ?? instanceVariable,
    );
  if (explicit !== undefined) return describeEndpoint(explicit, "instance", defaultHostname);
  if (input.homeBaseUrl !== undefined)
    return describeEndpoint(input.homeBaseUrl, "harnessHome", defaultHostname, instanceVariable);
  return describeEndpoint(
    input.processBaseUrl,
    input.instanceBaseUrl ? "instance" : "machine",
    defaultHostname,
  );
}

export const readClaudeEndpointStatus = Effect.fn("readClaudeEndpointStatus")(function* (
  config: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
  instanceEnvironment: ProviderInstanceEnvironment | undefined,
  launchBaseUrl: string | undefined,
  cwd: string | undefined,
) {
  const managedBaseUrl = (yield* readClaudeSettingsEnv(config, cwd, environment, "managed"))
    .ANTHROPIC_BASE_URL;
  const homeBaseUrl = (yield* readClaudeSettingsEnv(config, cwd, environment, "home"))
    .ANTHROPIC_BASE_URL;
  const endpointUrl =
    config.endpointUrl && parseProviderEndpointUrl(config.endpointUrl)
      ? config.endpointUrl
      : undefined;
  const status = claudeEndpointStatus({
    endpointUrl,
    launchBaseUrl,
    homeBaseUrl,
    managedBaseUrl,
    processBaseUrl: environment.ANTHROPIC_BASE_URL,
    instanceBaseUrl: hasInstanceVariable(instanceEnvironment, "ANTHROPIC_BASE_URL"),
  });
  return endpointUrl && instanceEndpointWins(endpointUrl, managedBaseUrl)
    ? withInstanceEndpointIdentity(status, endpointUrl, config)
    : status;
});

export const resolveClaudeEndpointFlags = Effect.fn("resolveClaudeEndpointFlags")(function* (
  config: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
) {
  const flags = claudeEndpointFlagSettings(config);
  if (flags === undefined) return undefined;
  const managed = (yield* readClaudeSettingsEnv(config, undefined, environment, "managed"))
    .ANTHROPIC_BASE_URL;
  // Managed Claude policy can change the destination. Keep the supplied credential on its own route.
  return instanceEndpointWins(flags.env.ANTHROPIC_BASE_URL, managed) ? flags : undefined;
});

export function isolatesClaudeHomeAccount(
  endpoint: Effect.Success<ReturnType<typeof resolveClaudeEndpointFlags>>,
): boolean {
  return (
    endpoint !== undefined &&
    (endpoint.secretEnv !== undefined ||
      customClaudeApiEndpointHost(endpoint.env.ANTHROPIC_BASE_URL) !== undefined)
  );
}

const codexDefaultHostname = "api.openai.com";
type TomlTable = Record<string, unknown>;
const asTable = (value: unknown): TomlTable =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as TomlTable) : {};

function readToml(text: string): TomlTable {
  try {
    return parseToml(text);
  } catch {
    return {};
  }
}

function codexLaunchRouting(home: TomlTable, launchArgs: string) {
  const args = codexExecLaunchArgs(launchArgs);
  let profile = typeof home.profile === "string" ? home.profile : undefined;
  let overrides: TomlTable = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (!["-c", "--config", "-p", "--profile"].includes(flag)) continue;
    const value = equals < 0 ? args[++index] : arg.slice(equals + 1);
    if (value === undefined) continue;
    if (flag === "-p" || flag === "--profile") {
      profile = value;
      continue;
    }
    const separator = value.indexOf("=");
    const parsed = readToml(value);
    // Codex interprets a CLI override whose value is not TOML as a bare string.
    overrides = deepMerge(
      overrides,
      Object.keys(parsed).length || separator < 0
        ? parsed
        : readToml(
            `${value.slice(0, separator)}=${JSON.stringify(value.slice(separator + 1).trim())}`,
          ),
    );
  }
  const selected =
    profile === undefined ? home : deepMerge(home, asTable(asTable(home.profiles)[profile]));
  return deepMerge(selected, overrides);
}

function codexRoute(config: TomlTable, processBaseUrl: string | undefined) {
  const id = typeof config.model_provider === "string" ? config.model_provider : "openai";
  if (id === "openai")
    return typeof config.openai_base_url === "string" ? config.openai_base_url : processBaseUrl;
  const baseUrl = asTable(asTable(config.model_providers)[id]).base_url;
  return typeof baseUrl === "string" ? baseUrl : undefined;
}

export const readCodexEndpointStatus = Effect.fn("readCodexEndpointStatus")(function* (
  config: Pick<CodexSettings, "endpointUrl" | "endpointCredential" | "setupMode" | "launchArgs">,
  homePath: string,
  environment: NodeJS.ProcessEnv,
  instanceEnvironment: ProviderInstanceEnvironment | undefined,
) {
  const endpoint = resolveCodexInstanceEndpoint(config);
  if (endpoint)
    return withInstanceEndpointIdentity(
      describeEndpoint(endpoint.baseUrl, "instance", codexDefaultHostname),
      endpoint.baseUrl,
      config,
    );
  if (config.setupMode === "managed")
    return describeEndpoint(undefined, "vendorDefault", codexDefaultHostname);

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.readFileString(path.join(homePath, "config.toml")).pipe(
    Effect.map(readToml),
    Effect.orElseSucceed(() => ({})),
  );
  const processBaseUrl = environment.OPENAI_BASE_URL;
  const instanceVariable = hasInstanceVariable(instanceEnvironment, "OPENAI_BASE_URL");
  const homeRoute = codexRoute(codexLaunchRouting(home, ""), undefined);
  const launch = resolveCodexLaunchArgs(config.launchArgs, environment);
  const effective = codexLaunchRouting(home, launch);
  const route = codexRoute(effective, processBaseUrl);
  if (codexRoute(effective, undefined) !== homeRoute) {
    const machineLaunch =
      !!environment.T3CODE_CODEX_LAUNCH_ARGS?.trim() &&
      !hasInstanceVariable(instanceEnvironment, "T3CODE_CODEX_LAUNCH_ARGS");
    return describeEndpoint(
      route,
      machineLaunch ? "machine" : "instance",
      codexDefaultHostname,
      machineLaunch
        ? codexRoute(
            codexLaunchRouting(home, config.launchArgs),
            instanceVariable ? processBaseUrl : undefined,
          )
        : undefined,
    );
  }
  return describeEndpoint(
    route,
    homeRoute !== undefined ? "harnessHome" : instanceVariable ? "instance" : "machine",
    codexDefaultHostname,
    homeRoute !== undefined && instanceVariable ? processBaseUrl : undefined,
  );
});
