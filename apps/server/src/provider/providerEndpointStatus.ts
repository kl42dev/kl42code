// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 digest keeps raw --settings payloads off route evidence.
import * as NodeCrypto from "node:crypto";
import {
  resolveSettings as resolveClaudeSettings,
  type Settings as ClaudeSdkSettings,
} from "@anthropic-ai/claude-agent-sdk";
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
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";
import {
  CLAUDE_FIRST_PARTY_ENDPOINT,
  normalizeClaudeApiEndpoint,
} from "./claudeEndpointNormalization.ts";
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

export { CLAUDE_FIRST_PARTY_ENDPOINT };

export const ClaudeBypassSettings = Schema.StructWithRest(
  Schema.Struct({
    disableAutoMode: Schema.optionalKey(Schema.Literals(["disable", false])),
    permissions: Schema.optionalKey(
      Schema.StructWithRest(
        Schema.Struct({
          disableBypassPermissionsMode: Schema.optionalKey(Schema.Literals(["disable", false])),
          disableAutoMode: Schema.optionalKey(Schema.Literals(["disable", false])),
        }),
        [Schema.Record(Schema.String, Schema.Unknown)],
      ),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

export const decodeClaudeBypassSettings = Schema.decodeUnknownEffect(
  fromLenientJson(ClaudeBypassSettings),
);

export function claudeSdkBypassSettings(settings: typeof ClaudeBypassSettings.Type) {
  const { disableAutoMode, permissions, ...rest } = settings;
  const {
    disableBypassPermissionsMode,
    disableAutoMode: nestedAutoMode,
    ...permissionRest
  } = permissions ?? {};
  return {
    ...rest,
    ...(disableAutoMode === "disable" ? { disableAutoMode } : {}),
    ...(permissions
      ? {
          permissions: {
            ...permissionRest,
            ...(disableBypassPermissionsMode === "disable" ? { disableBypassPermissionsMode } : {}),
            ...(nestedAutoMode === "disable" ? { disableAutoMode: nestedAutoMode } : {}),
          },
        }
      : {}),
  };
}

// --settings travels to the SDK as options.settings, whose type only allows "disable".
// Shapes the schema rejects keep their current pass-through; resolveBypassAvailability
// already treats them as a bypass failure.
const decodeClaudeLaunchArgBypassSettingsOption = Schema.decodeUnknownOption(ClaudeBypassSettings);
export function claudeSdkLaunchArgSettings(settings: ClaudeSdkSettings): ClaudeSdkSettings {
  const decoded = decodeClaudeLaunchArgBypassSettingsOption(settings);
  return Option.isNone(decoded)
    ? settings
    : (claudeSdkBypassSettings(decoded.value) as ClaudeSdkSettings);
}

/** All non-first-party backend selector env vars recognized by the Claude Agent SDK. */
const CLAUDE_NON_FIRST_PARTY_BACKEND_ENV_VARS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_GATEWAY",
] as const;

/**
 * Claude Code 2.1.332 transport env vars that redirect the Anthropic inference client
 * over a Unix socket (`fetchOptions.unix`) while `account.apiProvider` still reports `"firstParty"`.
 */
const CLAUDE_RAW_UNIX_SOCKET_ENV_VAR = "ANTHROPIC_UNIX_SOCKET";
const CLAUDE_TRIMMED_UNIX_SOCKET_ENV_VAR = "CLAUDE_CODE_RUNNER_MODEL_SOCKET";

/**
 * Claude Code 2.1.332 host-orchestration env vars that cause `strippedSettingsEnv`
 * (`ve`, `Ie`, `withholdsEnvFrom`) to drop or withhold `flagSettings.env.ANTHROPIC_BASE_URL`.
 */
const CLAUDE_PIN_SUPPRESSING_TRUTHY_ENV_VARS = [
  "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
  "CLAUDE_CODE_REMOTE_TOOLS_PIN_STORED_LOGIN",
  "CLAUDE_CODE_REMOTE",
] as const;
const CLAUDE_PIN_SUPPRESSING_NON_EMPTY_ENV_VARS = ["CLAUDE_CODE_HOST_AUTH_ENV_VAR"] as const;
const CLAUDE_PIN_SUPPRESSING_DESKTOP_ENTRYPOINTS = new Set([
  "claude-desktop",
  "claude-desktop-3p",
  "local-agent",
]);
const CLAUDE_PIN_SUPPRESSING_ENVIRONMENT_KINDS = new Set(["byoc"]);

/**
 * Claude Code 2.1.332 CLI launch flags that inject `policySettings` above `flagSettings`,
 * alter setting sources or transport, or override autocompact directly on argv.
 */
const CLAUDE_IRRECONCILABLE_PIN_LAUNCH_FLAGS = [
  "managed-settings",
  "managed-settings-in-initialize",
  "setting-sources",
  "bare",
  "project-config-root",
  "forward-home-settings",
  "sdk-url",
  "attach-serve",
  "autocompact",
] as const;

function readEnvCaseInsensitive(
  record: Readonly<Record<string, unknown>> | undefined,
  name: string,
): unknown {
  if (record === undefined) return undefined;
  if (record[name] !== undefined) return record[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.toUpperCase() === upper && value !== undefined) return value;
  }
  return undefined;
}

/** Matches Claude Code 2.1.332 raw env truthiness (`!!process.env[k]` in `Ae` and `W`). */
function isRawPresentEnvString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

/** Matches Claude Code 2.1.332 trimmed `L.str()` accessor (e.g. `CLAUDE_CODE_RUNNER_MODEL_SOCKET`). */
function isTrimmedNonEmptyEnvString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

type ClaudeRouteEnvKey =
  | "ANTHROPIC_BASE_URL"
  | (typeof CLAUDE_NON_FIRST_PARTY_BACKEND_ENV_VARS)[number];

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalJsonValue(entry)]),
    );
  }
  return value;
}

function digestClaudeLaunchSettings(settings: ClaudeSdkSettings | undefined): string | undefined {
  if (settings === undefined) return undefined;
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify(canonicalJsonValue(settings)))
    .digest("hex");
}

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

function normalizeLegacyClaudeApiEndpoint(baseUrl: unknown): string | null {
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

function normalizeClaudeRouteEndpoint(
  baseUrl: unknown,
  strictCustomEndpoint: boolean,
): string | null {
  const legacy = normalizeLegacyClaudeApiEndpoint(baseUrl);
  // Keep the base normalizer for first-party routes and non-Claude drivers (e.g. oMLX).
  if (!strictCustomEndpoint || legacy === CLAUDE_FIRST_PARTY_ENDPOINT) {
    return legacy;
  }
  return normalizeClaudeApiEndpoint(baseUrl);
}

function buildClaudeContextPolicyRoute(input: {
  readonly baseUrl: unknown;
  readonly apiProvider?: string | undefined;
  readonly nonFirstPartyBackendFlags?: ReadonlyArray<unknown>;
  readonly strictCustomEndpoint?: boolean;
}): ProviderContextPolicyRoute {
  return {
    normalizedEndpoint: normalizeClaudeRouteEndpoint(
      input.baseUrl,
      input.strictCustomEndpoint ?? true,
    ),
    ...(input.apiProvider === undefined ? {} : { apiProvider: input.apiProvider }),
    usesCloudBackendEnv: (input.nonFirstPartyBackendFlags ?? []).some(isClaudeEnvTruthy),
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
 * enclosing repository root's `.claude/settings.local.json`. Callers supply the resolved user
 * config directory (`homePath` for ordinary adapter lookups; workspace-resolved config dir for
 * route resolution).
 */
export const claudeWorkspaceSettingsFilesByPrecedence = Effect.fn(
  "claudeWorkspaceSettingsFilesByPrecedence",
)(function* (userConfigDirPath: string, cwd: string | null | undefined) {
  const path = yield* Path.Path;
  const localDirectory = cwd == null ? null : yield* claudeLocalSettingsDirectory(cwd);
  return [
    ...(cwd == null || localDirectory === null
      ? []
      : [
          path.join(localDirectory, ".claude", "settings.local.json"),
          ...(localDirectory === cwd ? [] : [path.join(cwd, ".claude", "settings.local.json")]),
          path.join(cwd, ".claude", "settings.json"),
        ]),
    path.join(userConfigDirPath, "settings.json"),
  ];
});

export type ClaudeRouteFlagSettings = {
  readonly apiKeyHelper?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly secretEnv?: Readonly<Record<string, string>>;
};

class ClaudeManagedSettingsResolveError extends Schema.TaggedError<
  ClaudeManagedSettingsResolveError,
  { readonly brand: unique symbol }
>()("ClaudeManagedSettingsResolveError", {
  cause: Schema.Defect(),
}) {}

export type ClaudeResolveSettings = typeof resolveClaudeSettings;

/**
 * Effective managed-settings tier via the Claude Agent SDK resolver, feeding the instance's
 * cached `remote-settings.json` as `serverManagedSettings` so snapshot and turn checks apply
 * the same policy source ordering (`remote > MDM > managed-settings.json`) and
 * `managedSourcesBehavior` (`first-wins` vs `merge`).
 */
export const readClaudeManagedContextSettings = Effect.fn("readClaudeManagedContextSettings")(
  function* (input: {
    readonly config: Pick<ClaudeSettings, "homePath">;
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | null | undefined;
    readonly resolveSettings?: ClaudeResolveSettings | undefined;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configDirPath = yield* resolveClaudeConfigDirPath(
      input.config,
      input.environment,
      input.cwd ?? undefined,
    );
    const remote = yield* fileSystem
      .readFileString(path.join(configDirPath, "remote-settings.json"))
      .pipe(
        Effect.flatMap(decodeClaudeBypassSettings),
        Effect.catchReason("PlatformError", "NotFound", () =>
          Effect.succeed({} as typeof ClaudeBypassSettings.Type),
        ),
      );
    const resolve = input.resolveSettings ?? resolveClaudeSettings;
    const resolved = yield* Effect.tryPromise({
      try: () =>
        resolve({
          ...(input.cwd == null ? {} : { cwd: input.cwd }),
          settingSources: [],
          serverManagedSettings: claudeSdkBypassSettings(remote) as ClaudeSdkSettings,
        }),
      catch: (cause) => new ClaudeManagedSettingsResolveError({ cause }),
    });
    return resolved.effective;
  },
);

export const readClaudeContextPolicyRoute = Effect.fn("readClaudeContextPolicyRoute")(
  function* (input: {
    readonly config: ClaudeSettings;
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | undefined;
    readonly apiProvider?: string | undefined;
    readonly launchSettings?: ClaudeSdkSettings | undefined;
    readonly providerFlagSettings?: ClaudeRouteFlagSettings | undefined;
    readonly managedEnv?: Readonly<Record<string, unknown>> | undefined;
    readonly resolveSettings?: ClaudeResolveSettings | undefined;
    readonly strictCustomEndpoint?: boolean | undefined;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let resolvedLaunchSettings: ClaudeSdkSettings | undefined;
    if ("launchSettings" in input) {
      resolvedLaunchSettings = input.launchSettings;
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
      resolvedLaunchSettings = launchSettingsResult.success;
    }
    const launchSettingsEnv = resolvedLaunchSettings?.env;
    const launchSettingsDigest = digestClaudeLaunchSettings(resolvedLaunchSettings);

    const readEnvFile = (filePath: string) =>
      fileSystem.readFileString(filePath).pipe(
        Effect.flatMap(decodeRouteSettingsEnv),
        Effect.map((settings) => settings.env),
        Effect.orElseSucceed(() => undefined),
      );

    const configDirPath = yield* resolveClaudeConfigDirPath(
      input.config,
      input.environment,
      input.cwd,
    );
    let managedEnv: Readonly<Record<string, unknown>>;
    if ("managedEnv" in input) {
      managedEnv = input.managedEnv ?? {};
    } else {
      const managedResult = yield* readClaudeManagedContextSettings({
        config: input.config,
        environment: input.environment,
        cwd: input.cwd,
        resolveSettings: input.resolveSettings,
      }).pipe(Effect.result);
      if (managedResult._tag === "Failure") {
        return {
          normalizedEndpoint: null,
          ...(input.apiProvider === undefined ? {} : { apiProvider: input.apiProvider }),
          usesCloudBackendEnv: false,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          ...(launchSettingsDigest === undefined ? {} : { launchSettingsDigest }),
        } satisfies ProviderContextPolicyRoute;
      }
      managedEnv = managedResult.success.env ?? {};
    }

    const providerFlags: ClaudeRouteFlagSettings | undefined =
      "providerFlagSettings" in input
        ? input.providerFlagSettings
        : yield* resolveClaudeEndpointFlags(input.config, input.environment);

    const settingsFiles = yield* claudeWorkspaceSettingsFilesByPrecedence(configDirPath, input.cwd);
    const workspaceEnvs: Array<Readonly<Record<string, unknown>>> = [];
    for (const settingsPath of settingsFiles) {
      const env = yield* readEnvFile(settingsPath);
      if (env !== undefined) workspaceEnvs.push(env);
    }

    const effective = (name: ClaudeRouteEnvKey): unknown => {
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
        nonFirstPartyBackendFlags: CLAUDE_NON_FIRST_PARTY_BACKEND_ENV_VARS.map(effective),
        ...(input.strictCustomEndpoint === undefined
          ? {}
          : { strictCustomEndpoint: input.strictCustomEndpoint }),
      }),
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(launchSettingsDigest === undefined ? {} : { launchSettingsDigest }),
    } satisfies ProviderContextPolicyRoute;
  },
);

/**
 * Checks whether a turn can safely pin a custom row's `ANTHROPIC_BASE_URL` in Claude Code's
 * `flagSettings` tier (`options.settings.env`). Returns the blocking CLI identifier when any
 * source outranks `flagSettings`, suppresses it, redirects the transport over a Unix socket,
 * or carries a launch flag T3 cannot reconcile with the pin.
 */
export const findClaudeCustomEndpointPinBlocker = Effect.fn("findClaudeCustomEndpointPinBlocker")(
  function* (input: {
    readonly config: Pick<ClaudeSettings, "homePath" | "launchArgs">;
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | undefined;
    readonly launchSettings?: ClaudeSdkSettings | undefined;
    readonly providerFlagSettings?: ClaudeRouteFlagSettings | undefined;
    readonly managedEnv: Readonly<Record<string, unknown>> | undefined;
  }) {
    const parsedFlags = parseCliArgs(input.config.launchArgs, claudeLaunchArgParseOptions).flags;
    for (const flag of CLAUDE_IRRECONCILABLE_PIN_LAUNCH_FLAGS) {
      if (flag in parsedFlags) return `--${flag}`;
    }
    // Check the effective value forwarded to the SDK; Claude Code 2.1.332 (`jn`) refuses `settings` with `--settings`.
    const initializeFields = parsedFlags["initialize-fields"];
    if (typeof initializeFields === "string" && initializeFields.split(",").includes("settings")) {
      return "--initialize-fields=settings";
    }

    // policySettings outranks flagSettings in Claude Code 2.1.332 (`applyConfigEnvironmentVariables`).
    if (readEnvCaseInsensitive(input.managedEnv, "ANTHROPIC_BASE_URL") !== undefined) {
      return "policySettings:ANTHROPIC_BASE_URL";
    }
    for (const selector of CLAUDE_NON_FIRST_PARTY_BACKEND_ENV_VARS) {
      if (isClaudeEnvTruthy(readEnvCaseInsensitive(input.managedEnv, selector))) {
        return `policySettings:${selector}`;
      }
    }

    const fileSystem = yield* FileSystem.FileSystem;
    const readEnvFile = (filePath: string) =>
      fileSystem.readFileString(filePath).pipe(
        Effect.flatMap(decodeRouteSettingsEnv),
        Effect.map((settings) => settings.env),
        Effect.orElseSucceed(() => undefined),
      );
    const configDirPath = yield* resolveClaudeConfigDirPath(
      input.config,
      input.environment,
      input.cwd,
    );
    const settingsFiles = yield* claudeWorkspaceSettingsFilesByPrecedence(configDirPath, input.cwd);
    const workspaceEnvs: Array<Readonly<Record<string, unknown>>> = [];
    for (const settingsPath of settingsFiles) {
      const env = yield* readEnvFile(settingsPath);
      if (env !== undefined) workspaceEnvs.push(env);
    }

    const allEnvTiers: ReadonlyArray<Readonly<Record<string, unknown>> | undefined> = [
      input.managedEnv,
      input.providerFlagSettings?.secretEnv,
      input.providerFlagSettings?.env,
      input.launchSettings?.env,
      ...workspaceEnvs,
      input.environment,
    ];

    // Unix-socket transport can come from launch process.env or any settings tier.
    if (
      allEnvTiers.some((tier) =>
        isRawPresentEnvString(readEnvCaseInsensitive(tier, CLAUDE_RAW_UNIX_SOCKET_ENV_VAR)),
      )
    ) {
      return CLAUDE_RAW_UNIX_SOCKET_ENV_VAR;
    }
    if (
      allEnvTiers.some((tier) =>
        isTrimmedNonEmptyEnvString(
          readEnvCaseInsensitive(tier, CLAUDE_TRIMMED_UNIX_SOCKET_ENV_VAR),
        ),
      )
    ) {
      return CLAUDE_TRIMMED_UNIX_SOCKET_ENV_VAR;
    }

    // Host-orchestration env vars cause Claude Code's `ve`/`Ie`/`withholdsEnvFrom` to drop flagSettings.
    for (const truthyVar of CLAUDE_PIN_SUPPRESSING_TRUTHY_ENV_VARS) {
      if (isClaudeEnvTruthy(readEnvCaseInsensitive(input.environment, truthyVar))) {
        return truthyVar;
      }
    }
    for (const nonEmptyVar of CLAUDE_PIN_SUPPRESSING_NON_EMPTY_ENV_VARS) {
      if (isRawPresentEnvString(readEnvCaseInsensitive(input.environment, nonEmptyVar))) {
        return nonEmptyVar;
      }
    }
    const envKind = readEnvCaseInsensitive(input.environment, "CLAUDE_CODE_ENVIRONMENT_KIND");
    if (typeof envKind === "string" && CLAUDE_PIN_SUPPRESSING_ENVIRONMENT_KINDS.has(envKind)) {
      return "CLAUDE_CODE_ENVIRONMENT_KIND";
    }
    const entrypoint = readEnvCaseInsensitive(input.environment, "CLAUDE_CODE_ENTRYPOINT");
    if (
      typeof entrypoint === "string" &&
      CLAUDE_PIN_SUPPRESSING_DESKTOP_ENTRYPOINTS.has(entrypoint.trim())
    ) {
      return "CLAUDE_CODE_ENTRYPOINT";
    }

    return undefined;
  },
);

const claudeDefaultHostname = "api.anthropic.com";
const codexDefaultHostname = "api.openai.com";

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

/** Whether the vendor's own API answers, so an account sign-in applies to the instance. */
export const usesVendorEndpoint = (status: ProviderEndpointStatus) =>
  status.instanceEndpoint === undefined &&
  (status.hostname === claudeDefaultHostname || status.hostname === codexDefaultHostname);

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
  if (input.managedBaseUrl !== undefined)
    return describeEndpoint(
      input.managedBaseUrl,
      "machine",
      claudeDefaultHostname,
      explicit ?? instanceVariable,
    );
  if (explicit !== undefined) return describeEndpoint(explicit, "instance", claudeDefaultHostname);
  if (input.homeBaseUrl !== undefined)
    return describeEndpoint(
      input.homeBaseUrl,
      "harnessHome",
      claudeDefaultHostname,
      instanceVariable,
    );
  return describeEndpoint(
    input.processBaseUrl,
    input.instanceBaseUrl ? "instance" : "machine",
    claudeDefaultHostname,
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
