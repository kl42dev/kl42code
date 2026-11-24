import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import {
  parseProviderEndpointUrl,
  type ClaudeSettings,
  type CodexSettings,
  type ProviderEndpointStatus,
  type ProviderInstanceEnvironment,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { ProviderContextPolicyRoute } from "@t3tools/provider-core/server/snapshot";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { deepMerge } from "@t3tools/shared/Struct";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";
import {
  codexExecLaunchArgs,
  resolveCodexInstanceEndpoint,
  resolveCodexLaunchArgs,
} from "./codexLaunchArgs.ts";
import { claudeLocalSettingsDirectory } from "./Drivers/ClaudeHome.ts";
import {
  claudeLaunchArgParseOptions,
  customClaudeApiEndpointHost,
  readClaudeSettingsEnv,
  resolveClaudeConfigDirPath,
} from "./Drivers/ClaudeSkills.ts";
import {
  claudeEndpointFlagSettings,
  endpointCredentialValue,
} from "./providerProcessEnvironment.ts";

export const CLAUDE_FIRST_PARTY_ENDPOINT = "https://api.anthropic.com";

export class ClaudeSettingsLaunchArgError extends Schema.TaggedError<ClaudeSettingsLaunchArgError>()(
  "ClaudeSettingsLaunchArgError",
  {
    path: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Claude could not read the --settings launch argument${this.path === undefined ? "" : ` at ${this.path}`} as a JSON object. Fix it in the Claude launch arguments, then send the message again.`;
  }
}

const decodeClaudeLaunchArgSettings = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * Reads the --settings launch argument: a value starting with a brace is inline
 * JSON, anything else is a file path that expands a leading ~ and is otherwise
 * relative to the thread's cwd (the project or its worktree).
 * makeClaudeQueryOptions merges the result beneath T3's own settings.
 */
export const readClaudeLaunchArgSettings = Effect.fn("ClaudeAdapterV2.readLaunchArgSettings")(
  function* (input: {
    readonly settings: ClaudeSettings | undefined;
    readonly cwd: string | null;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
    if (input.settings === undefined) return undefined;
    const value = parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags
      .settings;
    if (value === undefined) return undefined;
    const trimmed = value?.trim() ?? "";
    if (trimmed.length === 0) return yield* new ClaudeSettingsLaunchArgError({});
    // The CLI also wants a closing brace, but then malformed JSON, secrets included, would
    // become the file path in the error message.
    if (trimmed.startsWith("{")) {
      return (yield* decodeClaudeLaunchArgSettings(trimmed).pipe(
        Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ cause })),
      )) as ClaudeSdkSettings;
    }
    const filePath = input.path.resolve(
      input.cwd ?? ".",
      expandHomePath(trimmed, yield* HostProcess.HomeDirectory),
    );
    return (yield* input.fileSystem.readFileString(filePath).pipe(
      Effect.flatMap(decodeClaudeLaunchArgSettings),
      Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ path: filePath, cause })),
    )) as ClaudeSdkSettings;
  },
);

// Claude Code's isEnvTruthy.
export function isClaudeEnvTruthy(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  return (
    typeof value === "string" && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase())
  );
}

/**
 * Full normalized effective endpoint (`scheme://host[:port][/path]`) without credentials,
 * query string, or fragment. Unset/empty resolves to Anthropic's default endpoint; invalid
 * URLs, non-http(s) schemes, or URLs with userinfo/query/fragment return `null`.
 */
function normalizeClaudeApiEndpoint(baseUrl: unknown): string | null {
  if (baseUrl === undefined) return CLAUDE_FIRST_PARTY_ENDPOINT;
  if (typeof baseUrl !== "string") return null;
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return CLAUDE_FIRST_PARTY_ENDPOINT;
  const url = URL.parse(trimmed);
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname.length === 0 ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    return null;
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${pathname}`;
}

function buildClaudeContextPolicyRoute(input: {
  readonly baseUrl: unknown;
  readonly apiProvider?: string | undefined;
  readonly useBedrock?: unknown;
  readonly useVertex?: unknown;
  readonly useFoundry?: unknown;
}): ProviderContextPolicyRoute {
  return {
    normalizedEndpoint: normalizeClaudeApiEndpoint(input.baseUrl),
    ...(input.apiProvider === undefined ? {} : { apiProvider: input.apiProvider }),
    usesCloudBackendEnv:
      isClaudeEnvTruthy(input.useBedrock) ||
      isClaudeEnvTruthy(input.useVertex) ||
      isClaudeEnvTruthy(input.useFoundry),
  };
}

/** Single route predicate shared by capability advertisement and turn-time application. */
export function isClaudeContextPolicyRouteQualified(input: {
  readonly route: ProviderContextPolicyRoute | undefined;
  readonly expectedEndpoint: string;
  readonly requireFirstPartyApiProvider?: boolean;
}): boolean {
  const { route } = input;
  if (route === undefined || route.usesCloudBackendEnv) return false;
  if (route.normalizedEndpoint !== input.expectedEndpoint) return false;
  if (input.requireFirstPartyApiProvider === true) {
    return route.apiProvider === "firstParty";
  }
  return route.apiProvider === undefined || route.apiProvider === "firstParty";
}

const decodeRouteSettingsEnv = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.Struct({
      env: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);

/**
 * Claude's workspace and user settings files in highest-to-lowest precedence order, including the
 * enclosing repository root's `.claude/settings.local.json`. Shared by snapshot and turn checks.
 */
export const claudeWorkspaceSettingsFilesByPrecedence = Effect.fn(
  "claudeWorkspaceSettingsFilesByPrecedence",
)(function* (
  config: Pick<ClaudeSettings, "homePath">,
  cwd: string | null | undefined,
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, environment, cwd ?? undefined);
  const localDirectory = cwd == null ? null : yield* claudeLocalSettingsDirectory(cwd);
  return [
    ...(cwd == null || localDirectory === null
      ? []
      : [
          path.join(localDirectory, ".claude", "settings.local.json"),
          ...(localDirectory === cwd ? [] : [path.join(cwd, ".claude", "settings.local.json")]),
          path.join(cwd, ".claude", "settings.json"),
        ]),
    path.join(configDirPath, "settings.json"),
  ];
});

type ClaudeRouteFlagSettings = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly secretEnv?: Readonly<Record<string, string | undefined>>;
};

export const readClaudeContextPolicyRoute = Effect.fn("readClaudeContextPolicyRoute")(
  function* (input: {
    readonly config: ClaudeSettings;
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | undefined;
    readonly apiProvider?: string | undefined;
    readonly launchSettings?: ClaudeSdkSettings | undefined;
    readonly providerFlagSettings?: ClaudeRouteFlagSettings | undefined;
    readonly managedEnv?: Readonly<Record<string, unknown>> | undefined;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let launchSettingsEnv: Readonly<Record<string, unknown>> | undefined;
    if ("launchSettings" in input) {
      launchSettingsEnv = input.launchSettings?.env;
    } else {
      const launchSettingsResult = yield* readClaudeLaunchArgSettings({
        settings: input.config,
        cwd: input.cwd ?? null,
        fileSystem,
        path,
      }).pipe(Effect.result);
      if (launchSettingsResult._tag === "Failure") {
        return {
          normalizedEndpoint: null,
          ...(input.apiProvider === undefined ? {} : { apiProvider: input.apiProvider }),
          usesCloudBackendEnv: false,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        } satisfies ProviderContextPolicyRoute;
      }
      launchSettingsEnv = launchSettingsResult.success?.env;
    }

    const readEnvFile = (filePath: string) =>
      fileSystem.readFileString(filePath).pipe(
        Effect.flatMap(decodeRouteSettingsEnv),
        Effect.map((settings) => settings.env),
        Effect.orElseSucceed(() => undefined),
      );

    const managedEnv: Readonly<Record<string, unknown>> =
      input.managedEnv !== undefined
        ? input.managedEnv
        : yield* Effect.gen(function* () {
            const configDirPath = yield* resolveClaudeConfigDirPath(
              input.config,
              input.environment,
              input.cwd,
            );
            const remoteEnv = yield* readEnvFile(path.join(configDirPath, "remote-settings.json"));
            const osManagedEnv = yield* readClaudeSettingsEnv(
              input.config,
              input.cwd,
              input.environment,
              "managed",
            );
            return { ...remoteEnv, ...osManagedEnv };
          });

    const providerFlags: ClaudeRouteFlagSettings | undefined =
      "providerFlagSettings" in input
        ? input.providerFlagSettings
        : yield* resolveClaudeEndpointFlags(input.config, input.environment);

    const settingsFiles = yield* claudeWorkspaceSettingsFilesByPrecedence(
      input.config,
      input.cwd,
      input.environment,
    );
    const workspaceEnvs: Array<Readonly<Record<string, unknown>>> = [];
    for (const settingsPath of settingsFiles) {
      const env = yield* readEnvFile(settingsPath);
      if (env !== undefined) workspaceEnvs.push(env);
    }

    const effective = (
      name:
        | "ANTHROPIC_BASE_URL"
        | "CLAUDE_CODE_USE_BEDROCK"
        | "CLAUDE_CODE_USE_VERTEX"
        | "CLAUDE_CODE_USE_FOUNDRY",
    ): unknown => {
      if (managedEnv[name] !== undefined) return managedEnv[name];
      if (providerFlags?.secretEnv?.[name] !== undefined) return providerFlags.secretEnv[name];
      if (providerFlags?.env?.[name] !== undefined) return providerFlags.env[name];
      if (launchSettingsEnv?.[name] !== undefined) return launchSettingsEnv[name];
      for (const settingsEnv of workspaceEnvs) {
        if (settingsEnv[name] !== undefined) return settingsEnv[name];
      }
      return input.environment[name];
    };
    return {
      ...buildClaudeContextPolicyRoute({
        baseUrl: effective("ANTHROPIC_BASE_URL"),
        ...(input.apiProvider === undefined ? {} : { apiProvider: input.apiProvider }),
        useBedrock: effective("CLAUDE_CODE_USE_BEDROCK"),
        useVertex: effective("CLAUDE_CODE_USE_VERTEX"),
        useFoundry: effective("CLAUDE_CODE_USE_FOUNDRY"),
      }),
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    } satisfies ProviderContextPolicyRoute;
  },
);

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
