import * as NodeUtil from "node:util";
import {
  DEFAULT_SERVER_SETTINGS,
  type GetProjectHarnessPinsInput,
  ModelSelection,
  MODEL_GATEWAY_DRIVER,
  decodeGatewayPresetEntry,
  isModelGatewayInstanceId,
  type GatewayConfigurationError,
  type GatewayMutation,
  ProjectHarnessPinsError,
  type ProjectHarnessPinsLock,
  type ProjectHarnessPinsView,
  ProjectId,
  ProjectScript,
  keepUnknownOverrideKeys,
  ProjectSettingsOverrides,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ManagedProviderHostReason,
  defaultInstanceIdForDriver,
  isProviderDriverKind,
  ProviderDriverKind,
  ProviderInstanceId,
  parseProviderEndpointUrl,
  resolveEffectiveActivePromptSkills,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  ResponseStreamingMode,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  type SetProjectHarnessPinsInput,
  type SetProjectHarnessPinsResult,
  type ManagedPolicySummary,
  type McpServerName,
  type McpServerProjectOverride,
  type ContextRescueGeneratorChoice,
  type TextGeneratorConfig,
  textGeneratorForSelection,
  globalIdleCompaction,
  isSecretReference,
  type SecretReference,
  withIdleCompaction,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import { normalizeWsConnectUrl } from "@t3tools/shared/relayUrl";
import type { WsConnectClientConfig } from "@t3tools/contracts/wsConnectAuth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { hasHostRecord, supportsPiDurableHost } from "@t3tools/provider-pi-durable/server";
import { PI_DURABLE_CONTROL_DIRECTORY } from "@t3tools/contracts/piDurableHost";
import * as ServerConfig from "./config.ts";
import { type DeepPartial, deepMerge } from "@t3tools/shared/Struct";
import { withoutIncompleteProjectContextDefaults } from "@t3tools/shared/projectSettings";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import {
  applyServerSettingsPatch,
  deriveLegacyProjectOverrides,
  fallbackTextGenerationModelSelection,
  isModelSelectionProviderEnabled,
  setMcpServer,
} from "@t3tools/shared/serverSettings";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import { gatewayPresetDriver } from "./gateway/presetDriver.ts";
import {
  changesMcpServers,
  plainTextMcpCredentials,
  refusedMcpServer,
} from "./mcp/mcpServerWrites.ts";
import { isTeamHost } from "./mcp/teamHostMcp.ts";
import * as TeamHostEnrollments from "./persistence/TeamHostEnrollments.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import { knownDriverHasDefaultInstance, knownDriverLabels } from "./policy/managedProviders.ts";
import * as ManagedSettings from "./policy/managedSettings.ts";
import { isScratchFolderRoot } from "./project/scratchFolderRoot.ts";
import * as PiDurableRecovery from "./provider/PiDurableRecovery.ts";
import { secretProviderDefinitions } from "./secrets/secretProviderDefinitions.ts";
import { watchDirectoryReplacements } from "./watchDirectoryReplacements.ts";
import {
  readSecretFieldValues,
  sourceControlHostSecretName,
} from "./sourceControl/sourceControlHostSecrets.ts";

import {
  mapSettingsSecrets,
  mapSettingsSecretValues,
  withoutRemovedSecretProviderReferences,
  withoutRedirectedSecrets,
  SECRET_REDACTED,
  type SettingsSecret,
} from "./settingsSecrets.ts";

export {
  resolveReviewGuideModelSelection,
  resolveSourceControlWriterModelSelection,
} from "@t3tools/shared/serverSettings";

const encodeServerSettings = Schema.encodeEffect(ServerSettings);
const encodeServerSettingsJson = Schema.encodeUnknownEffect(fromJsonStringPretty(ServerSettings));
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function normalizeProjectSettingsOverrides(
  settings: ServerSettings,
  view: "stored" | "effective",
): ServerSettings {
  const entries = new Map(Object.entries(settings.projectSettingsOverrides));
  let changed = false;
  for (const [projectId, entry] of entries) {
    const next = view === "effective" ? withoutIncompleteProjectContextDefaults(entry) : entry;
    if (Object.values(next).every((value) => value === undefined)) {
      entries.delete(projectId);
      changed = true;
    } else if (next !== entry) {
      entries.set(projectId, next);
      changed = true;
    }
  }
  return changed
    ? { ...settings, projectSettingsOverrides: Object.fromEntries(entries) }
    : settings;
}

const applySettingsPatch = Effect.fn("serverSettings.applySettingsPatch")(function* (
  current: ServerSettings,
  patch: ServerSettingsPatch,
  clearingDeletedProjects = false,
) {
  const settings = applyServerSettingsPatch(current, patch);
  if (patch.projectContextDefaults === undefined) return settings;

  const entries = new Map(Object.entries(settings.projectSettingsOverrides));
  for (const [projectId, { contextPolicy, contextRescueOrder }] of Object.entries(
    patch.projectContextDefaults,
  )) {
    const entry = { ...entries.get(projectId) };
    // Automatic cleanup clears committed pairs so hand-edited values stay on disk.
    if (contextPolicy === null) {
      if (
        !clearingDeletedProjects ||
        (entry.contextPolicy !== undefined && entry.contextPolicyRevision !== undefined)
      ) {
        delete entry.contextPolicy;
        delete entry.contextPolicyRevision;
      }
    } else if (
      contextPolicy !== undefined &&
      (entry.contextPolicyRevision === undefined ||
        !Equal.equals(entry.contextPolicy, contextPolicy))
    ) {
      entry.contextPolicy = contextPolicy;
      entry.contextPolicyRevision = yield* randomUuidV4;
    }
    if (contextRescueOrder === null) {
      if (
        !clearingDeletedProjects ||
        (entry.contextRescueOrder !== undefined && entry.contextRescueOrderRevision !== undefined)
      ) {
        delete entry.contextRescueOrder;
        delete entry.contextRescueOrderRevision;
      }
    } else if (
      contextRescueOrder !== undefined &&
      (entry.contextRescueOrderRevision === undefined ||
        !Equal.equals(entry.contextRescueOrder, contextRescueOrder))
    ) {
      entry.contextRescueOrder = contextRescueOrder;
      entry.contextRescueOrderRevision = yield* randomUuidV4;
    }
    entries.set(projectId, entry);
  }
  return { ...settings, projectSettingsOverrides: Object.fromEntries(entries) };
});

// Conflicting flags resolve to false to preserve user disables.
const foldProviderInstanceEnabledFlags = (settings: ServerSettings): ServerSettings => {
  let changed = false;
  const providerInstances: Record<string, ProviderInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    const config = instance.config;
    // Leave malformed flags for driver schema validation rather than silently repairing them.
    if (
      config === null ||
      typeof config !== "object" ||
      Array.isArray(config) ||
      typeof (config as { readonly enabled?: unknown }).enabled !== "boolean"
    ) {
      providerInstances[instanceId] = instance;
      continue;
    }
    const { enabled: configEnabled, ...restConfig } = config as Record<string, unknown> & {
      readonly enabled: boolean;
    };
    const resolved =
      instance.enabled === false || configEnabled === false
        ? false
        : (instance.enabled ?? configEnabled);
    changed = true;
    providerInstances[instanceId] = {
      ...instance,
      enabled: resolved,
      config: restConfig,
    } satisfies ProviderInstanceConfig;
  }
  if (!changed) {
    return settings;
  }
  return {
    ...settings,
    providerInstances: providerInstances as ServerSettings["providerInstances"],
  };
};

const normalizeServerSettings = (
  settings: ServerSettings,
): Effect.Effect<ServerSettings, ServerSettingsError> =>
  encodeServerSettings(settings).pipe(
    Effect.flatMap(decodeServerSettings),
    Effect.map((settings) => normalizeProjectSettingsOverrides(settings, "stored")),
    Effect.map(foldProviderInstanceEnabledFlags),
    Effect.map((next) => withIdleCompaction(next, globalIdleCompaction(next))),
    Effect.map((next) => ({ ...next, ...deriveLegacyProjectOverrides(next) })),
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath: "<memory>",
          operation: "normalize",
          cause,
        }),
    ),
  );

export function redactServerSettingsForClient(
  settings: ServerSettings,
  client: { readonly secretReferences: boolean },
): ServerSettings {
  const redacted = mapSettingsSecrets(settings, (secret) =>
    secret.sensitive
      ? { value: "", redacted: secret.redacted || secret.value.length > 0 }
      : { value: secret.value, redacted: false },
  );
  // Older clients decode secret fields as strings and fail on a reference, so they see a saved secret.
  const shaped = client.secretReferences
    ? redacted
    : mapSettingsSecretValues(redacted, (value) =>
        isSecretReference(value) ? SECRET_REDACTED : value,
      );
  return { ...shaped, secretProviders: withoutUnknownSecretProviderConfigs(shaped) };
}

/** A client shown a reference as a saved secret sends that marker back; it keeps the reference. */
function withEchoedSecretReferences(current: ServerSettings, next: ServerSettings): ServerSettings {
  const references = new Map<string, SecretReference>();
  mapSettingsSecretValues(current, (value, secretName) => {
    if (isSecretReference(value)) references.set(secretName, value);
    return value;
  });
  if (references.size === 0) return next;
  return mapSettingsSecretValues(next, (value, secretName) =>
    value === SECRET_REDACTED ? (references.get(secretName) ?? value) : value,
  );
}

// A newer kind's config may hold credentials this build cannot recognize, so it never leaves the server.
function withoutUnknownSecretProviderConfigs(
  settings: ServerSettings,
): ServerSettings["secretProviders"] {
  return Object.fromEntries(
    Object.entries(settings.secretProviders).map(([id, entry]) => {
      if (secretProviderConfigGuards.has(entry.kind)) return [id, entry];
      const { config: _config, ...envelope } = entry;
      return [id, envelope];
    }),
  ) as ServerSettings["secretProviders"];
}

export function applyProviderInstanceMutation(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
): ServerSettings {
  const providerInstances = { ...settings.providerInstances };
  if (mutation.operation === "upsert" || mutation.operation === "create") {
    providerInstances[mutation.instanceId] = mutation.instance;
  } else {
    delete providerInstances[mutation.instanceId];
  }
  return { ...settings, providerInstances };
}

const updateProviderEndpoint = Effect.fn("serverSettings.updateProviderEndpoint")(function* (
  mutation: ProviderInstanceMutation,
  current: ServerSettings,
  settingsPath: string,
): Effect.fn.Return<ProviderInstanceMutation, ServerSettingsError> {
  if (mutation.operation === "remove" || mutation.endpointUpdate === undefined) return mutation;
  const { instance, instanceId, endpointUpdate } = mutation;
  const baseUrl =
    endpointUpdate === null ? undefined : parseProviderEndpointUrl(endpointUpdate.baseUrl);
  const credential = endpointUpdate?.credential;
  const value = credential == null ? undefined : Redacted.value(credential.value).trim();
  if (
    (instance.driver !== "codex" && instance.driver !== "claudeAgent") ||
    (endpointUpdate !== null && baseUrl === undefined) ||
    (value !== undefined && (!value || value === SECRET_REDACTED || /[\r\n\0]/u.test(value)))
  ) {
    return yield* new ServerSettingsError({
      settingsPath,
      providerInstanceId: instanceId,
      operation: "write-provider-endpoint",
    });
  }
  const {
    endpointUrl: _url,
    endpointCredential: _credential,
    endpointCredentialKind: _kind,
    ...config
  } = providerConfigRecord(instance.config);
  const previous = current.providerInstances[instanceId];
  const stored = providerConfigRecord(previous?.config);
  const storedUrl =
    typeof stored.endpointUrl === "string"
      ? parseProviderEndpointUrl(stored.endpointUrl)
      : undefined;
  const keepCredential =
    baseUrl !== undefined &&
    previous?.driver === instance.driver &&
    baseUrl.origin === storedUrl?.origin &&
    credential === undefined &&
    typeof stored.endpointCredential === "string" &&
    stored.endpointCredential.length > 0;
  return {
    ...mutation,
    instance: {
      ...instance,
      config: {
        ...config,
        ...(baseUrl === undefined ? {} : { endpointUrl: endpointUpdate?.baseUrl.trim() }),
        ...(credential != null
          ? { endpointCredentialKind: credential.kind, endpointCredential: value }
          : keepCredential
            ? {
                endpointCredentialKind: stored.endpointCredentialKind,
                endpointCredential: stored.endpointCredential,
              }
            : {}),
      },
    },
  };
});

function providerConfigRecord(config: unknown): Readonly<Record<string, unknown>> {
  return config !== null && typeof config === "object" && !Array.isArray(config)
    ? (config as Readonly<Record<string, unknown>>)
    : {};
}

function protectKeptEndpointCredentials(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  let providerInstances: Record<string, ProviderInstanceConfig> | undefined;
  for (const [id, instance] of Object.entries(next.providerInstances)) {
    if (instance.driver !== "codex" && instance.driver !== "claudeAgent") continue;
    const previousInstance = current.providerInstances[ProviderInstanceId.make(id)];
    const previous = providerConfigRecord(previousInstance?.config);
    const { endpointUrl, endpointCredential, endpointCredentialKind, ...rest } =
      providerConfigRecord(instance.config);
    if (
      !endpointCredential ||
      (endpointCredential !== SECRET_REDACTED && endpointCredential !== previous.endpointCredential)
    )
      continue;
    const before =
      typeof previous.endpointUrl === "string"
        ? parseProviderEndpointUrl(previous.endpointUrl)
        : undefined;
    const after =
      typeof endpointUrl === "string" ? parseProviderEndpointUrl(endpointUrl) : undefined;
    const keepCredential =
      previousInstance?.driver === instance.driver &&
      after !== undefined &&
      before?.origin === after.origin;
    if (keepCredential && previous.endpointCredentialKind === endpointCredentialKind) continue;
    providerInstances ??= { ...next.providerInstances };
    providerInstances[id] = {
      ...instance,
      config: {
        ...rest,
        ...(endpointUrl === undefined ? {} : { endpointUrl }),
        ...(keepCredential
          ? {
              endpointCredential,
              ...(previous.endpointCredentialKind === undefined
                ? {}
                : { endpointCredentialKind: previous.endpointCredentialKind }),
            }
          : {}),
      },
    };
  }
  return providerInstances === undefined ? next : { ...next, providerInstances };
}

const secretProviderConfigGuards = new Map(
  secretProviderDefinitions.definitions.map((definition) => [
    definition.kind as string,
    Schema.is(definition.configSchema),
  ]),
);

// Rejects a kind this server has not loaded rather than storing a config it cannot check.
function ensureSecretProviderWritesAllowed(
  patch: ServerSettingsPatch,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> {
  for (const [id, entry] of Object.entries(patch.secretProviders ?? {})) {
    if (entry === null) continue;
    const isConfig = secretProviderConfigGuards.get(entry.kind);
    const problem =
      isConfig === undefined
        ? `Unsupported secret provider kind: ${entry.kind}.`
        : isConfig(entry.config)
          ? undefined
          : `Invalid ${entry.kind} config for secret provider ${id}.`;
    if (problem !== undefined) {
      return Effect.fail(
        new ServerSettingsError({
          settingsPath,
          operation: "write-secret-provider",
          cause: new Error(problem),
        }),
      );
    }
  }
  return Effect.void;
}

function ensureProviderInstanceMutationAllowed(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> {
  if (
    mutation.operation === "create" &&
    Object.hasOwn(settings.providerInstances, mutation.instanceId)
  ) {
    return Effect.fail(
      new ServerSettingsError({
        settingsPath,
        operation: "create-provider-instance",
        providerInstanceId: mutation.instanceId,
      }),
    );
  }
  return Effect.void;
}

type PresetMutation = Extract<
  GatewayMutation,
  { operation: "createPreset" | "setPresetEnabled" | "removePreset" }
>;

type SettingsCommit = Effect.Effect<ServerSettings, ServerSettingsError>;
type GatewayPresetWrite<E> = {
  readonly afterCommit: Effect.Effect<void>;
  readonly commitWithKey?: (
    commit: SettingsCommit,
  ) => Effect.Effect<ServerSettings, ServerSettingsError | E>;
};

const applyGatewayPresetMutation = Effect.fn("serverSettings.applyGatewayPresetMutation")(
  function* (
    settings: ServerSettings,
    instanceId: ProviderInstanceId,
    mutation: PresetMutation,
    settingsPath: string,
  ) {
    const existing = settings.providerInstances[instanceId];
    if (mutation.operation === "createPreset") {
      const { preset, harness, label } = mutation;
      return yield* ensureProviderInstanceMutationAllowed(
        settings,
        { operation: "create", instanceId, instance: { driver: MODEL_GATEWAY_DRIVER } },
        settingsPath,
      ).pipe(
        Effect.as(
          applyProviderInstanceMutation(settings, {
            operation: "create",
            instanceId,
            instance: {
              driver: MODEL_GATEWAY_DRIVER,
              displayName: label,
              enabled: true,
              config: { version: 1, preset, harness },
            },
          }),
        ),
      );
    }
    if (
      existing === undefined ||
      !isModelGatewayInstanceId(instanceId) ||
      (mutation.operation === "setPresetEnabled" &&
        Option.isNone(decodeGatewayPresetEntry(existing))) ||
      existing.driver !== MODEL_GATEWAY_DRIVER
    )
      return yield* new ServerSettingsError({
        settingsPath,
        operation: "gateway-preset-not-found",
        providerInstanceId: instanceId,
      });
    return applyProviderInstanceMutation(
      settings,
      mutation.operation === "removePreset"
        ? { operation: "remove", instanceId }
        : { operation: "upsert", instanceId, instance: { ...existing, enabled: mutation.enabled } },
    );
  },
);

const ensureGatewayRowsUnchanged = Effect.fn("serverSettings.ensureGatewayRowsUnchanged")(
  function* (current: ServerSettings, next: ServerSettings, settingsPath: string) {
    if (current.providerInstances === next.providerInstances) return next;
    const ids = new Set([
      ...Object.keys(current.providerInstances),
      ...Object.keys(next.providerInstances),
    ]);
    for (const rawId of ids) {
      const id = ProviderInstanceId.make(rawId);
      const before = current.providerInstances[id];
      const after = next.providerInstances[id];
      if (
        (isModelGatewayInstanceId(id) ||
          before?.driver === MODEL_GATEWAY_DRIVER ||
          after?.driver === MODEL_GATEWAY_DRIVER) &&
        !Equal.equals(before, after)
      ) {
        return yield* new ServerSettingsError({
          settingsPath,
          operation: "write-gateway-provider",
          providerInstanceId: id,
        });
      }
    }
    return next;
  },
);

function restrictPiDurable(settings: ServerSettings, allowed: boolean): ServerSettings {
  if (allowed) return settings;
  const instances = Object.entries(settings.providerInstances);
  if (
    !instances.some(([, instance]) => instance.driver === "piDurable" && instance.enabled !== false)
  ) {
    return settings;
  }
  return {
    ...settings,
    providerInstances: Object.fromEntries(
      instances.map(([id, instance]) => [
        id,
        instance.driver === "piDurable" ? { ...instance, enabled: false } : instance,
      ]),
    ) as ServerSettings["providerInstances"],
  };
}

function refusedPiDurableWrite(
  current: ServerSettings,
  next: ServerSettings,
  reason: ManagedProviderHostReason,
  settingsPath: string,
  patch: ServerSettingsPatch,
  mutation: ProviderInstanceMutation | undefined,
) {
  const failure = (id: string) =>
    new ServerSettingsError({
      settingsPath,
      operation: "write-file",
      providerInstanceId: id,
      managedHostReason: reason,
    });
  for (const [id, instance] of Object.entries(next.providerInstances)) {
    if (instance.driver !== "piDurable") continue;
    const previous = current.providerInstances[id as ProviderInstanceId];
    const touched = mutation?.instanceId === id || Object.hasOwn(patch.providerInstances ?? {}, id);
    if (
      previous?.driver !== instance.driver ||
      (resolveProviderInstanceEnabled(instance) &&
        (touched || !resolveProviderInstanceEnabled(previous)))
    )
      return failure(id);
  }
  for (const [projectId, overrides] of Object.entries(next.projectSettingsOverrides)) {
    const patchedOverrides = patch.projectSettingsOverrides?.[projectId as ProjectId];
    for (const [id, override] of Object.entries(overrides?.providerInstances ?? {})) {
      if (
        override.enabled === true &&
        next.providerInstances[id as ProviderInstanceId]?.driver === "piDurable" &&
        (Object.hasOwn(patchedOverrides?.providerInstances ?? {}, id) ||
          current.projectSettingsOverrides[projectId as ProjectId]?.providerInstances?.[
            id as ProviderInstanceId
          ]?.enabled !== true)
      )
        return failure(id);
    }
  }
  return undefined;
}

interface RescueGeneratorSelectionInput {
  readonly projectId: ProjectId;
  readonly choice?: ContextRescueGeneratorChoice | undefined;
}

type ConfiguredRescueGenerator =
  | { readonly type: "unset" }
  | {
      readonly type: "unavailable";
      readonly reason:
        | "managed-policy"
        | "missing-generator"
        | "disabled-generator"
        | "invalid-selection";
    }
  | {
      readonly type: "configured";
      readonly selection: ModelSelection;
      readonly config: TextGeneratorConfig;
    };

const builtInProviderIds = new Set(
  knownDriverLabels().map(({ driver }) => defaultInstanceIdForDriver(driver)),
);
const decodeGeneratorId = Schema.decodeUnknownOption(ProviderInstanceId);

function configuredRescueGenerator(
  settings: ServerSettings,
  input: RescueGeneratorSelectionInput,
  standaloneDisallowed: boolean,
): ConfiguredRescueGenerator {
  const standalone = (selection: ModelSelection | undefined) =>
    selection !== undefined &&
    (textGeneratorForSelection(settings, selection.instanceId) !== undefined ||
      (!Object.hasOwn(settings.providerInstances, selection.instanceId) &&
        !builtInProviderIds.has(selection.instanceId)));
  const project = settings.projectSettingsOverrides[input.projectId]?.textGenerationModelSelection;
  const environment = settings.textGenerationModelSelection;
  const explicit =
    input.choice === undefined
      ? undefined
      : Option.getOrUndefined(decodeGeneratorId(input.choice.generatorId));
  if (input.choice !== undefined && explicit === undefined)
    return { type: "unavailable", reason: "invalid-selection" };

  const configured = project ?? environment;
  const selection =
    explicit !== undefined && input.choice !== undefined
      ? { instanceId: explicit, model: input.choice.model }
      : standalone(configured)
        ? configured
        : undefined;
  if (selection === undefined) return { type: "unset" };
  if (standaloneDisallowed) return { type: "unavailable", reason: "managed-policy" };
  const config = textGeneratorForSelection(settings, selection.instanceId);
  if (config === undefined) return { type: "unavailable", reason: "missing-generator" };
  if (!config.enabled) return { type: "unavailable", reason: "disabled-generator" };
  if (
    selection.model.length > 256 ||
    !/^[^\s\u0000-\u001f\u007f]+$/u.test(selection.model) ||
    (selection.options?.length ?? 0) !== 0
  ) {
    return { type: "unavailable", reason: "invalid-selection" };
  }
  return { type: "configured", selection, config };
}

const PROJECT_HARNESS_PINS_PAGE_SIZE = 32;
const SQL_IN_CHUNK_SIZE = 200;
const KNOWN_DRIVER_KINDS: ReadonlySet<ProviderDriverKind> = new Set(
  knownDriverLabels().map(({ driver }) => driver),
);

const compareAscii = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const samePinOverride = (
  left: ReadonlyArray<string> | null,
  right: ReadonlyArray<string> | null,
): boolean => {
  if (left === null || right === null) return left === right;
  return left.length === right.length && left.every((value, index) => value === right[index]);
};

function isOrderedSubsequence(
  proposed: ReadonlyArray<string>,
  baseline: ReadonlyArray<string>,
): boolean {
  let baselineIndex = 0;
  for (const item of proposed) {
    while (baselineIndex < baseline.length && baseline[baselineIndex]!.trim() !== item) {
      baselineIndex++;
    }
    if (baselineIndex >= baseline.length) return false;
    baselineIndex++;
  }
  return true;
}

function readDriverPinOverride(
  settings: ServerSettings,
  projectId: ProjectId,
  driver: ProviderDriverKind,
): ReadonlyArray<string> | null {
  const drivers = settings.projectSettingsOverrides[projectId]?.activePromptSkillsByDriver;
  return drivers !== undefined && Object.hasOwn(drivers, driver) ? [...drivers[driver]!] : null;
}

function effectiveInstanceDriver(
  instanceId: ProviderInstanceId,
  instance: ProviderInstanceConfig,
): ProviderDriverKind | undefined {
  if (instance.driver === MODEL_GATEWAY_DRIVER || isModelGatewayInstanceId(instanceId)) {
    if (!isModelGatewayInstanceId(instanceId) || instance.driver !== MODEL_GATEWAY_DRIVER) {
      return undefined;
    }
    const preset = decodeGatewayPresetEntry(instance);
    return Option.isSome(preset) ? gatewayPresetDriver(preset.value) : undefined;
  }
  return instance.driver;
}

function isDriverEligibleForProjectHarnessPins(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly driver: ProviderDriverKind;
  readonly isDriverAllowed: (driver: ProviderDriverKind) => boolean;
  readonly piDurableAllowed: boolean;
}): boolean {
  const { settings, projectId, driver, isDriverAllowed, piDurableAllowed } = input;
  if (!KNOWN_DRIVER_KINDS.has(driver)) return false;
  if (!isDriverAllowed(driver)) return false;
  if (driver === "piDurable" && !piDurableAllowed) return false;
  const defaultId = defaultInstanceIdForDriver(driver);
  const hasExplicitDefaultRow = Object.hasOwn(settings.providerInstances, defaultId);
  const providerInstances =
    !hasExplicitDefaultRow && knownDriverHasDefaultInstance(driver)
      ? {
          ...settings.providerInstances,
          [defaultId]: { driver } satisfies ProviderInstanceConfig,
        }
      : settings.providerInstances;
  const candidateSettings = {
    providerInstances,
    projectSettingsOverrides: settings.projectSettingsOverrides,
  };
  for (const [rawId, instance] of Object.entries(providerInstances)) {
    const instanceId = rawId as ProviderInstanceId;
    if (effectiveInstanceDriver(instanceId, instance) !== driver) continue;
    if (resolveProjectProviderInstanceEnabled(candidateSettings, projectId, instanceId)) {
      return true;
    }
  }
  return false;
}

function pageProjectHarnessPins(
  settings: ServerSettings,
  input: GetProjectHarnessPinsInput,
  lockedByPolicy: ProjectHarnessPinsLock | null,
): ProjectHarnessPinsView {
  const rawMap = settings.projectSettingsOverrides[input.projectId]?.activePromptSkillsByDriver;
  const sorted =
    rawMap === undefined
      ? []
      : Object.entries(rawMap)
          .map(([driver, skillNames]) => ({
            driver: ProviderDriverKind.make(driver),
            skillNames: [...skillNames],
          }))
          .sort((left, right) => compareAscii(left.driver, right.driver));
  const filtered =
    input.afterDriver === undefined
      ? sorted
      : sorted.filter((entry) => compareAscii(entry.driver, input.afterDriver!) > 0);
  const entries = filtered.slice(0, PROJECT_HARNESS_PINS_PAGE_SIZE);
  const nextDriver =
    filtered.length > PROJECT_HARNESS_PINS_PAGE_SIZE ? (entries.at(-1)?.driver ?? null) : null;
  return {
    projectId: input.projectId,
    entries,
    nextDriver,
    lockedByPolicy,
  };
}

function applyProjectHarnessPinUpdate(
  current: ServerSettings,
  input: SetProjectHarnessPinsInput,
): ServerSettings {
  const projectEntries = { ...current.projectSettingsOverrides };
  const existingEntry = projectEntries[input.projectId];
  const existingDrivers = { ...existingEntry?.activePromptSkillsByDriver };
  if (input.skillNames === null) {
    delete existingDrivers[input.driver];
  } else {
    existingDrivers[input.driver] = [...input.skillNames];
  }
  if (Object.keys(existingDrivers).length === 0) {
    if (existingEntry !== undefined) {
      const { activePromptSkillsByDriver: _removed, ...rest } = existingEntry;
      if (Object.values(rest).every((value) => value === undefined)) {
        delete projectEntries[input.projectId];
      } else {
        projectEntries[input.projectId] = rest;
      }
    }
  } else {
    projectEntries[input.projectId] = {
      ...existingEntry,
      activePromptSkillsByDriver: existingDrivers,
    };
  }
  return { ...current, projectSettingsOverrides: projectEntries };
}

function buildProjectHarnessPinsResult(
  committed: { readonly stored: ServerSettings; readonly effective: ServerSettings },
  input: Pick<SetProjectHarnessPinsInput, "projectId" | "driver">,
): SetProjectHarnessPinsResult {
  const configuredOverride = readDriverPinOverride(committed.stored, input.projectId, input.driver);
  const effectiveDriverOverride = readDriverPinOverride(
    committed.effective,
    input.projectId,
    input.driver,
  );
  return {
    projectId: input.projectId,
    driver: input.driver,
    configuredOverride,
    effectiveOverride:
      committed.effective.activePromptsEnabled && effectiveDriverOverride !== null
        ? effectiveDriverOverride
        : null,
  };
}

const validateAndApplyProjectHarnessPins = Effect.fn(
  "serverSettings.validateAndApplyProjectHarnessPins",
)(function* (input: {
  readonly current: ServerSettings;
  readonly effectiveCurrent: ServerSettings;
  readonly request: SetProjectHarnessPinsInput;
  readonly lockedByPolicy: ProjectHarnessPinsLock | null;
  readonly isDriverAllowed: (driver: ProviderDriverKind) => boolean;
  readonly piDurableAllowed: boolean;
}): Effect.fn.Return<ServerSettings, ProjectHarnessPinsError> {
  const { current, effectiveCurrent, request, lockedByPolicy, isDriverAllowed, piDurableAllowed } =
    input;
  if (request.skillNames !== null && lockedByPolicy !== null) {
    return yield* new ProjectHarnessPinsError({
      reason: "policy-locked",
      lockedByPolicy,
    });
  }
  if (
    request.skillNames !== null &&
    !isDriverEligibleForProjectHarnessPins({
      settings: effectiveCurrent,
      projectId: request.projectId,
      driver: request.driver,
      isDriverAllowed,
      piDurableAllowed,
    })
  ) {
    return yield* new ProjectHarnessPinsError({
      reason: "unsupported-driver",
      lockedByPolicy: null,
    });
  }
  const actualOverride = readDriverPinOverride(current, request.projectId, request.driver);
  if (!samePinOverride(actualOverride, request.expectedOverride)) {
    return yield* new ProjectHarnessPinsError({
      reason: "conflict",
      lockedByPolicy: null,
    });
  }
  if (request.skillNames !== null && !effectiveCurrent.activePromptsEnabled) {
    const projectDefaults =
      current.projectSettingsOverrides[request.projectId]?.defaultActivePromptSkills;
    const envDefaults = effectiveCurrent.defaultActivePromptSkills;
    const baseline =
      actualOverride ??
      resolveEffectiveActivePromptSkills({
        enabled: false,
        project: projectDefaults,
        environment: envDefaults.length > 0 ? envDefaults : undefined,
      }).configured;
    if (!isOrderedSubsequence(request.skillNames, baseline)) {
      return yield* new ProjectHarnessPinsError({
        reason: "paused-add",
        lockedByPolicy: null,
      });
    }
  }
  return applyProjectHarnessPinUpdate(current, request);
});

function cleanDeletedProjectOverrideEntry(
  entry: ProjectSettingsOverrides,
  keepWorktreeCleanup: boolean,
): ProjectSettingsOverrides | undefined {
  const next: Record<string, unknown> = {};
  if (keepWorktreeCleanup && entry.worktreeCleanup !== undefined) {
    // Keep cleanup policy for deleted threads; omitting providerInstances would preserve obsolete references.
    next.worktreeCleanup = entry.worktreeCleanup;
    next.providerInstances = {};
  }
  // Automatic cleanup clears committed pairs so hand-edited unstamped values stay on disk.
  if ((entry.contextPolicy === undefined) !== (entry.contextPolicyRevision === undefined)) {
    if (entry.contextPolicy !== undefined) next.contextPolicy = entry.contextPolicy;
    if (entry.contextPolicyRevision !== undefined) {
      next.contextPolicyRevision = entry.contextPolicyRevision;
    }
  }
  if (
    (entry.contextRescueOrder === undefined) !==
    (entry.contextRescueOrderRevision === undefined)
  ) {
    if (entry.contextRescueOrder !== undefined) next.contextRescueOrder = entry.contextRescueOrder;
    if (entry.contextRescueOrderRevision !== undefined) {
      next.contextRescueOrderRevision = entry.contextRescueOrderRevision;
    }
  }
  return Object.keys(next).length > 0 ? (next as ProjectSettingsOverrides) : undefined;
}

function stripLockedProjectDriverPins(settings: ServerSettings): ServerSettings {
  let changed = false;
  const entries = new Map<string, ProjectSettingsOverrides>();
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry.activePromptSkillsByDriver !== undefined) {
      changed = true;
      const { activePromptSkillsByDriver: _hidden, ...rest } = entry;
      if (Object.values(rest).some((value) => value !== undefined)) {
        entries.set(projectId, rest);
      }
    } else {
      entries.set(projectId, entry);
    }
  }
  return changed
    ? { ...settings, projectSettingsOverrides: Object.fromEntries(entries) }
    : settings;
}

const queryProjectDeletionStates = Effect.fn("serverSettings.queryProjectDeletionStates")(
  function* (sql: SqlClient.SqlClient, projectIds: ReadonlyArray<ProjectId>, settingsPath: string) {
    const states = new Map<ProjectId, string | null>();
    for (let index = 0; index < projectIds.length; index += SQL_IN_CHUNK_SIZE) {
      const chunk = projectIds.slice(index, index + SQL_IN_CHUNK_SIZE);
      const rows = yield* sql<{ readonly projectId: string; readonly deletedAt: string | null }>`
        SELECT project_id AS "projectId", deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE ${sql.in("project_id", chunk)}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          (cause) =>
            new ServerSettingsError({ settingsPath, operation: "read-project-settings", cause }),
        ),
      );
      for (const row of rows) {
        states.set(ProjectId.make(row.projectId), row.deletedAt);
      }
    }
    return states;
  },
);

const requireActiveNonScratchProject = Effect.fn("serverSettings.requireActiveNonScratchProject")(
  function* (input: {
    readonly sql: SqlClient.SqlClient;
    readonly projectId: ProjectId;
    readonly baseDir: string | undefined;
    readonly pathService: Path.Path | undefined;
    readonly platform: NodeJS.Platform;
  }) {
    const rows = yield* input.sql<{ readonly workspaceRoot: string }>`
      SELECT workspace_root AS "workspaceRoot"
      FROM projection_projects
      WHERE project_id = ${input.projectId} AND deleted_at IS NULL
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to verify project for project harness pins.", {
          projectId: input.projectId,
          cause,
        }),
      ),
      Effect.mapError(
        () =>
          new ProjectHarnessPinsError({
            reason: "settings-unavailable",
            lockedByPolicy: null,
          }),
      ),
    );
    const project = rows[0];
    if (project === undefined) {
      return yield* new ProjectHarnessPinsError({
        reason: "project-unavailable",
        lockedByPolicy: null,
      });
    }
    if (
      input.baseDir !== undefined &&
      input.pathService !== undefined &&
      isScratchFolderRoot(project.workspaceRoot, input.baseDir, input.pathService, input.platform)
    ) {
      return yield* new ProjectHarnessPinsError({
        reason: "project-unavailable",
        lockedByPolicy: null,
      });
    }
  },
);

function buildSweptProjectOverrides(
  current: ServerSettings,
  candidateIds: ReadonlyArray<ProjectId>,
  states: ReadonlyMap<ProjectId, string | null>,
): ServerSettings | undefined {
  let changed = false;
  const nextOverrides: Record<string, ProjectSettingsOverrides> = {
    ...current.projectSettingsOverrides,
  };
  for (const projectId of candidateIds) {
    const entry = nextOverrides[projectId];
    if (entry === undefined) continue;
    const hasRow = states.has(projectId);
    const deletedAt = states.get(projectId) ?? null;
    if (hasRow && deletedAt === null) continue;
    const cleaned = cleanDeletedProjectOverrideEntry(entry, hasRow);
    if (cleaned === undefined) {
      delete nextOverrides[projectId];
      changed = true;
    } else if (!NodeUtil.isDeepStrictEqual(entry, cleaned)) {
      nextOverrides[projectId] = cleaned;
      changed = true;
    }
  }
  return changed ? { ...current, projectSettingsOverrides: nextOverrides } : undefined;
}

export class ServerSettingsService extends Context.Service<
  ServerSettingsService,
  {
    readonly start: Effect.Effect<void, ServerSettingsError>;

    readonly ready: Effect.Effect<void, ServerSettingsError>;

    /** The administrator's policy as clients see it; absent when unmanaged. */
    readonly managedPolicy?: ManagedPolicySummary | undefined;

    readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;

    /** Fails where `getSettings` answers with defaults for a file it could not fully read. */
    readonly getCompleteSettings: Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly getProjectHarnessPins: (
      input: GetProjectHarnessPinsInput,
    ) => Effect.Effect<ProjectHarnessPinsView, ProjectHarnessPinsError>;

    readonly setProjectHarnessPins: (
      input: SetProjectHarnessPinsInput,
    ) => Effect.Effect<SetProjectHarnessPinsResult, ProjectHarnessPinsError>;

    readonly sweepDeletedProjectSettingsOverrides: (
      projectIds?: ReadonlyArray<ProjectId>,
    ) => Effect.Effect<void, ServerSettingsError>;

    readonly peekAgentToolSettings: (
      projectId: ProjectId | null,
    ) => Effect.Effect<ReturnType<typeof resolveAgentToolSettings> | undefined>;

    /** Resolve the committed standalone selection before metadata-provider fallback. */
    readonly readConfiguredRescueGenerator?: (
      input: RescueGeneratorSelectionInput,
    ) => Effect.Effect<ConfiguredRescueGenerator, ServerSettingsError>;
    readonly peekHasProjectContextPolicy: (
      projectId: ProjectId,
    ) => Effect.Effect<boolean | undefined>;

    readonly getWsConnectClientConfig: Effect.Effect<WsConnectClientConfig>;

    /** The precondition sees the same materialized, effective settings as getSettings. */
    readonly updateSettings: (
      patch: ServerSettingsPatch,
      precondition?: (current: ServerSettings) => boolean,
      options?: { readonly clearDeletedProjectContextDefaults?: true },
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    /**
     * Sets or removes (`null`) one MCP server on the environment, or on one project without
     * touching its other overrides.
     */
    readonly updateMcpServer: (
      projectId: ProjectId | undefined,
      name: McpServerName,
      server: McpServerProjectOverride | null,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly updateProviderInstance: (
      mutation: ProviderInstanceMutation,
      patch?: ServerSettingsPatch,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly updateGatewayPreset: (
      instanceId: ProviderInstanceId,
      mutation: PresetMutation,
      gateway: GatewayPresetWrite<GatewayConfigurationError>,
    ) => Effect.Effect<ServerSettings, ServerSettingsError | GatewayConfigurationError>;

    readonly withSettingsSnapshot: <A, E, R>(
      use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ServerSettingsError, R>;

    readonly streamChanges: Stream.Stream<ServerSettings>;

    /** Subscribe before reading a snapshot to retain changes before lazy stream startup. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
    readonly subscribeProjectContextPolicies: Effect.Effect<
      {
        readonly current: Effect.Effect<ProjectContextPolicySettings, ServerSettingsError>;
        readonly changes: Stream.Stream<ProjectContextPolicySettings>;
      },
      never,
      Scope.Scope
    >;
  }
>()("t3/serverSettings/ServerSettingsService") {
  static readonly layerTest = (
    overrides: DeepPartial<ServerSettings> = {},
    managedPolicy?: ManagedPolicySummary,
  ) => layerTest(overrides, managedPolicy);
}

export type ProjectContextPolicySettings = Pick<ServerSettings, "projectSettingsOverrides">;

const observeProjectContextPolicies = Effect.fn("serverSettings.observeProjectContextPolicies")(
  function* (
    current: Effect.Effect<ServerSettings, ServerSettingsError>,
    changes: PubSub.PubSub<ServerSettings>,
  ) {
    const subscription = yield* PubSub.subscribe(changes);
    const projectSettings = ({ projectSettingsOverrides }: ServerSettings) => ({
      projectSettingsOverrides,
    });
    return {
      current: current.pipe(Effect.map(projectSettings)),
      changes: Stream.fromSubscription(subscription).pipe(Stream.map(projectSettings)),
    };
  },
);

function selectAgentToolSettings(settings: ServerSettings) {
  return {
    linkedEnvironments: settings.linkedEnvironmentsEnabled,
    browser: settings.enableAgentBrowserAccess,
    devices: settings.enableAgentDeviceAccess,
    deviceSupport: settings.enableDeviceSupport,
    overrides: settings.projectSettingsOverrides,
  };
}

function selectProjectContextPolicyIds(settings: ServerSettings): ReadonlySet<ProjectId> {
  const ids = new Set<ProjectId>();
  for (const [projectId, override] of Object.entries(settings.projectSettingsOverrides)) {
    if (override.contextPolicy !== undefined && override.contextPolicyRevision !== undefined) {
      ids.add(projectId as ProjectId);
    }
  }
  return ids;
}

function resolveAgentToolSettings(
  settings: ReturnType<typeof selectAgentToolSettings>,
  projectId: ProjectId | null,
) {
  const overrides = projectId === null ? undefined : settings.overrides[projectId];
  return {
    linkedEnvironments: settings.linkedEnvironments,
    browser:
      projectId === null ? undefined : (overrides?.enableAgentBrowserAccess ?? settings.browser),
    devices:
      projectId === null
        ? undefined
        : settings.deviceSupport && (overrides?.enableAgentDeviceAccess ?? settings.devices),
  };
}

const makeWsConnectClientConfig = Effect.fn("serverSettings.wsConnectClientConfig")(function* (
  read: Effect.Effect<ServerSettings, ServerSettingsError>,
) {
  const env = yield* Config.option(Config.String("T3CODE_WS_CONNECT_URL")).pipe(
    Effect.orElseSucceed(Option.none),
  );
  const runtimeDefault = normalizeWsConnectUrl(Option.getOrElse(env, () => ""));
  return read.pipe(
    Effect.map((settings) => normalizeWsConnectUrl(settings.wsConnectUrl ?? "")),
    Effect.orElseSucceed(() => null),
    Effect.map((configured): WsConnectClientConfig => ({
      wsConnectUrl: configured ?? runtimeDefault,
    })),
  );
});

const makeTest = Effect.fn("serverSettings.makeTest")(function* (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
) {
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
  const configOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const platformOption = yield* Effect.serviceOption(HostProcess.Platform);
  const architectureOption = yield* Effect.serviceOption(HostProcess.Architecture);
  const testBaseDir = Option.isSome(configOption) ? configOption.value.baseDir : undefined;
  const testPlatform: NodeJS.Platform = Option.getOrElse(platformOption, () => "linux");
  const piDurableAllowed =
    Option.isSome(configOption) &&
    Option.isSome(platformOption) &&
    Option.isSome(architectureOption)
      ? supportsPiDurableHost(platformOption.value, architectureOption.value) &&
        configOption.value.devEnablePiDurable === true
      : true;
  const lockedPaths = managedPolicy?.lockedSettings ?? [];
  const allowedDrivers = managedPolicy?.limits?.providers?.allowedDrivers;
  const isDriverAllowed = (driver: ProviderDriverKind) =>
    allowedDrivers === undefined || allowedDrivers.includes(driver);

  const { automaticGitFetchInterval, providerHealthRefreshInterval, ...overridesForMerge } =
    overrides;
  const merged = deepMerge(DEFAULT_SERVER_SETTINGS, overridesForMerge);
  const initialSettings = yield* normalizeServerSettings({
    ...merged,
    ...(automaticGitFetchInterval !== undefined
      ? { automaticGitFetchInterval: automaticGitFetchInterval as Duration.Duration }
      : {}),
    ...(providerHealthRefreshInterval !== undefined
      ? { providerHealthRefreshInterval: providerHealthRefreshInterval as Duration.Duration }
      : {}),
  });
  const currentSettingsRef = yield* Ref.make<ServerSettings>(initialSettings);
  const writeSemaphore = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<ServerSettings>();
  const resolvePinsLock = (settings: ServerSettings) =>
    ManagedSettings.resolveProjectHarnessPinsLock({
      lockedPaths,
      activePromptsEnabled: settings.activePromptsEnabled,
      organization: managedPolicy?.organization,
    });
  const visibleProjectSettings = (settings: ServerSettings) => {
    const normalized = normalizeProjectSettingsOverrides(settings, "effective");
    return resolvePinsLock(normalized) !== null
      ? stripLockedProjectDriverPins(normalized)
      : normalized;
  };
  const toEffective = (settings: ServerSettings) =>
    visibleProjectSettings(resolveTextGenerationProvider(settings, isDriverAllowed));
  const getSettings = Ref.get(currentSettingsRef).pipe(Effect.map(toEffective));

  const updateTestSettings = <E = never, A = ServerSettings>(
    update: (current: ServerSettings) => Effect.Effect<ServerSettings, ServerSettingsError | E>,
    gateway?: GatewayPresetWrite<E>,
    resolveResult?: (committed: {
      readonly stored: ServerSettings;
      readonly effective: ServerSettings;
    }) => A,
  ): Effect.Effect<A, ServerSettingsError | E> =>
    writeSemaphore.withPermit(
      Ref.get(currentSettingsRef).pipe(
        Effect.flatMap(update),
        Effect.flatMap(normalizeServerSettings),
        Effect.flatMap((next) => {
          const commit = Ref.set(currentSettingsRef, next).pipe(
            Effect.andThen(PubSub.publish(changes, next)),
            Effect.as(next),
          );
          return (gateway?.commitWithKey?.(commit) ?? commit).pipe(
            Effect.tap(() => gateway?.afterCommit ?? Effect.void),
            Effect.map((stored) => {
              const effective = toEffective(stored);
              return resolveResult ? resolveResult({ stored, effective }) : (effective as A);
            }),
          );
        }),
      ),
    );

  const verifyTestProject = (projectId: ProjectId) =>
    Option.isSome(sqlOption)
      ? requireActiveNonScratchProject({
          sql: sqlOption.value,
          projectId,
          baseDir: testBaseDir,
          pathService: Option.getOrUndefined(pathOption),
          platform: testPlatform,
        })
      : Effect.void;

  return {
    managedPolicy,
    start: Effect.void,
    ready: Effect.void,
    getSettings,
    getCompleteSettings: getSettings,
    getProjectHarnessPins: (input) =>
      writeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          yield* verifyTestProject(input.projectId);
          const current = yield* Ref.get(currentSettingsRef);
          return pageProjectHarnessPins(current, input, resolvePinsLock(current));
        }),
      ),
    setProjectHarnessPins: (input) =>
      updateTestSettings<ProjectHarnessPinsError, SetProjectHarnessPinsResult>(
        (current) =>
          Effect.gen(function* () {
            yield* verifyTestProject(input.projectId);
            const effectiveCurrent = toEffective(current);
            return yield* validateAndApplyProjectHarnessPins({
              current,
              effectiveCurrent,
              request: input,
              lockedByPolicy: resolvePinsLock(effectiveCurrent),
              isDriverAllowed,
              piDurableAllowed,
            });
          }),
        undefined,
        (committed) => buildProjectHarnessPinsResult(committed, input),
      ).pipe(
        Effect.catchTags({
          ServerSettingsError: (error) =>
            Effect.logWarning("Failed to update test project harness pins.", {
              projectId: input.projectId,
              driver: input.driver,
              operation: error.operation,
              cause: error.cause,
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProjectHarnessPinsError({
                    reason: "settings-unavailable",
                    lockedByPolicy: null,
                  }),
                ),
              ),
            ),
        }),
      ),
    sweepDeletedProjectSettingsOverrides: (projectIds) =>
      writeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(currentSettingsRef);
          const rawIds = Object.keys(current.projectSettingsOverrides).map((id) =>
            ProjectId.make(id),
          );
          const candidateIds =
            projectIds === undefined
              ? rawIds
              : projectIds.filter((projectId) =>
                  Object.hasOwn(current.projectSettingsOverrides, projectId),
                );
          if (candidateIds.length === 0) return;
          const states = Option.isSome(sqlOption)
            ? yield* queryProjectDeletionStates(sqlOption.value, candidateIds, "test settings")
            : projectIds === undefined
              ? new Map(candidateIds.map((projectId) => [projectId, null] as const))
              : new Map(
                  candidateIds.map((projectId) => [projectId, "1970-01-01T00:00:00.000Z"] as const),
                );
          const swept = buildSweptProjectOverrides(current, candidateIds, states);
          if (swept === undefined) return;
          const next = yield* normalizeServerSettings(swept);
          yield* Ref.set(currentSettingsRef, next);
          yield* PubSub.publish(changes, next);
        }),
      ),
    peekAgentToolSettings: (projectId) =>
      Ref.get(currentSettingsRef).pipe(
        Effect.map((settings) =>
          resolveAgentToolSettings(selectAgentToolSettings(settings), projectId),
        ),
      ),
    readConfiguredRescueGenerator: (input) =>
      Ref.get(currentSettingsRef).pipe(
        Effect.map((settings) =>
          configuredRescueGenerator(
            settings,
            input,
            managedPolicy?.limits?.providers?.allowedDrivers !== undefined,
          ),
        ),
      ),
    peekHasProjectContextPolicy: (projectId) =>
      Ref.get(currentSettingsRef).pipe(
        Effect.map((settings) =>
          selectProjectContextPolicyIds(visibleProjectSettings(settings)).has(projectId),
        ),
      ),
    getWsConnectClientConfig: yield* makeWsConnectClientConfig(getSettings),
    updateSettings: (patch, precondition, options) =>
      updateTestSettings((currentSettings) =>
        precondition && !precondition(visibleProjectSettings(currentSettings))
          ? Effect.fail(
              new ServerSettingsError({ settingsPath: "test settings", operation: "write-file" }),
            )
          : applySettingsPatch(
              currentSettings,
              patch,
              options?.clearDeletedProjectContextDefaults,
            ).pipe(
              Effect.flatMap((candidate) =>
                ensureGatewayRowsUnchanged(currentSettings, candidate, "test settings"),
              ),
            ),
      ),
    updateMcpServer: (projectId, name, server) =>
      updateTestSettings((current) =>
        Effect.succeed(setMcpServer(current, projectId, name, server)),
      ),
    updateProviderInstance: (mutation, patch = {}) =>
      updateTestSettings((currentSettings) =>
        Effect.gen(function* () {
          yield* ensureProviderInstanceMutationAllowed(currentSettings, mutation, "test settings");
          const patched = yield* applySettingsPatch(currentSettings, patch);
          return yield* ensureGatewayRowsUnchanged(
            currentSettings,
            applyProviderInstanceMutation(
              patched,
              yield* updateProviderEndpoint(mutation, currentSettings, "<memory>"),
            ),
            "test settings",
          );
        }),
      ),
    updateGatewayPreset: (id, mutation, gateway) =>
      updateTestSettings(
        (current) => applyGatewayPresetMutation(current, id, mutation, "test settings"),
        gateway,
      ),
    withSettingsSnapshot: (use) =>
      writeSemaphore.withPermits(1)(getSettings.pipe(Effect.flatMap(use))),
    streamChanges: Stream.fromPubSub(changes).pipe(Stream.map(visibleProjectSettings)),
    subscribeChanges: PubSub.subscribe(changes).pipe(
      Effect.map((subscription) =>
        Stream.fromSubscription(subscription).pipe(Stream.map(visibleProjectSettings)),
      ),
    ),
    subscribeProjectContextPolicies: observeProjectContextPolicies(
      Ref.get(currentSettingsRef),
      changes,
    ),
  } satisfies ServerSettingsService["Service"];
});

/** Test settings; `managedPolicy` only tells consumers a policy applies, it does not lock values. */
export const layerTest = (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
) => Layer.effect(ServerSettingsService, makeTest(overrides, managedPolicy));

// Accept retired token delivery only on load so one old value cannot reset all settings.
const PersistedResponseStreamingMode = Schema.Union([
  ResponseStreamingMode,
  Schema.Literal("token"),
]).pipe(
  Schema.decodeTo(
    ResponseStreamingMode,
    SchemaTransformation.transform({
      decode: (mode) => (mode === "token" ? "paragraph" : mode),
      encode: (mode) => mode,
    }),
  ),
);
const PersistedServerSettings = Schema.Struct({
  ...ServerSettings.fields,
  responseStreamingMode: PersistedResponseStreamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
  ),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    keepUnknownOverrideKeys(
      Schema.Struct({
        ...ProjectSettingsOverrides.fields,
        responseStreamingMode: Schema.optionalKey(PersistedResponseStreamingMode),
      }),
    ),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
// Parse first and decode second, so a managed policy can fill its defaults in between.
const decodeSettingsFileJsonExit = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));
const decodePersistedServerSettingsExit = Schema.decodeUnknownExit(PersistedServerSettings);
const LegacyProviderSettingsJson = fromLenientJson(
  Schema.Struct({
    providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    bitbucket: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    github: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeLegacyProviderSettingsJsonExit = Schema.decodeUnknownExit(LegacyProviderSettingsJson);

const LEGACY_BITBUCKET_SECRET_NAMES: Readonly<Record<string, string>> = {
  accessToken: "bitbucket-access-token",
  apiToken: "bitbucket-api-token",
};
const legacyGitHubTokenSecretName = (host: string) =>
  `github-token-${Buffer.from(host.trim().toLowerCase(), "utf8").toString("base64url")}`;

function migrateLegacySourceControlSettings(
  settings: ServerSettings,
  legacy: {
    readonly bitbucket?: Readonly<Record<string, unknown>> | undefined;
    readonly github?: Readonly<Record<string, unknown>> | undefined;
  },
): {
  readonly settings: ServerSettings;
  readonly secretMoves: ReadonlyArray<{ readonly from: string; readonly to: string }>;
} {
  const sourceControlHosts = { ...settings.sourceControlHosts };
  const secretMoves: Array<{ readonly from: string; readonly to: string }> = [];
  if (legacy.bitbucket !== undefined && sourceControlHosts.bitbucket === undefined) {
    sourceControlHosts.bitbucket = legacy.bitbucket;
    for (const [field, from] of Object.entries(LEGACY_BITBUCKET_SECRET_NAMES)) {
      if (legacy.bitbucket[field] !== SECRET_REDACTED) continue;
      secretMoves.push({
        from,
        to: sourceControlHostSecretName({ kind: "bitbucket", field, serverHost: null }),
      });
    }
  }
  if (legacy.github !== undefined && sourceControlHosts.github === undefined) {
    sourceControlHosts.github = legacy.github;
    for (const [serverHost, value] of readSecretFieldValues(legacy.github.tokens)) {
      if (serverHost === null || value !== SECRET_REDACTED) continue;
      secretMoves.push({
        from: legacyGitHubTokenSecretName(serverHost),
        to: sourceControlHostSecretName({ kind: "github", field: "tokens", serverHost }),
      });
    }
  }
  return { settings: { ...settings, sourceControlHosts }, secretMoves };
}

const HISTORY_RESTORED_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set(
  ["cursor", "grok", "opencode"].map((driver) => ProviderDriverKind.make(driver)),
);

function migrateLegacyProviderSettings(
  settings: ServerSettings,
  legacyProviders: Readonly<Record<string, unknown>>,
  providerHistory: ReadonlyArray<{
    readonly providerName: string;
    readonly providerInstanceId: string | null;
  }>,
): ServerSettings {
  const usedProviders = new Set<string>(providerHistory.map(({ providerName }) => providerName));
  const usedProviderInstances = new Set<string>(
    providerHistory.map(
      ({ providerName, providerInstanceId }) => providerInstanceId ?? providerName,
    ),
  );

  const providerInstances: Record<ProviderInstanceId, ProviderInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.providerInstances) as Array<
    [ProviderInstanceId, ProviderInstanceConfig]
  >) {
    providerInstances[instanceId] =
      instance.enabled === undefined &&
      HISTORY_RESTORED_DRIVERS.has(instance.driver) &&
      usedProviderInstances.has(instanceId)
        ? { ...instance, enabled: true }
        : instance;
  }

  const legacyEntries = new Map(Object.entries(legacyProviders));
  for (const driver of HISTORY_RESTORED_DRIVERS) {
    if (!legacyEntries.has(driver)) legacyEntries.set(driver, {});
  }
  for (const [kind, blob] of legacyEntries) {
    if (!isProviderDriverKind(kind) || blob === null || typeof blob !== "object") continue;
    if (Array.isArray(blob)) continue;
    const driver = kind;
    const instanceId = defaultInstanceIdForDriver(driver);
    if (Object.hasOwn(providerInstances, instanceId)) continue;

    const { enabled: rawEnabled, ...config } = blob as Record<string, unknown>;
    const explicitEnabled = typeof rawEnabled === "boolean" ? rawEnabled : undefined;
    const enabled =
      explicitEnabled ??
      (HISTORY_RESTORED_DRIVERS.has(driver) && usedProviders.has(driver) ? true : undefined);
    const driverDefault = resolveProviderInstanceEnabled({ driver, config: {} });
    if (Object.keys(config).length === 0 && (enabled === undefined || enabled === driverDefault)) {
      continue;
    }
    providerInstances[instanceId] = {
      driver,
      ...(enabled === undefined ? {} : { enabled }),
      config,
    } satisfies ProviderInstanceConfig;
  }

  return {
    ...settings,
    providerInstances,
  };
}

const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");

function selectionSupportsTextGeneration(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  const driver = settings.providerInstances[selection.instanceId]?.driver;
  return driver !== ACP_REGISTRY_DRIVER && driver !== "piDurable";
}

type DriverAllowed = (driver: ProviderDriverKind) => boolean;
const anyDriver: DriverAllowed = () => true;

function resolveTextGenerationProvider(
  settings: ServerSettings,
  isDriverAllowed: DriverAllowed = anyDriver,
): ServerSettings {
  const selection = settings.textGenerationModelSelection;
  if (isModelGatewayInstanceId(selection.instanceId)) return settings;
  return isModelSelectionProviderEnabled(settings, selection) &&
    selectionSupportsTextGeneration(settings, selection) &&
    isDriverAllowed(
      settings.providerInstances[selection.instanceId]?.driver ??
        ProviderDriverKind.make(selection.instanceId),
    )
    ? settings
    : fallbackTextGenerationProvider(settings, isDriverAllowed);
}

function fallbackTextGenerationProvider(
  settings: ServerSettings,
  isDriverAllowed: DriverAllowed,
): ServerSettings {
  const fallback = fallbackTextGenerationModelSelection(
    settings.providerInstances,
    (instanceId, driver) =>
      // A default instance id can be configured with another driver.
      settings.providerInstances[instanceId]?.driver !== "piDurable" &&
      isDriverAllowed(settings.providerInstances[instanceId]?.driver ?? driver) &&
      resolveProviderInstanceEnabled(
        settings.providerInstances[instanceId] ?? { driver, config: {} },
      ),
    { defaultModelSelection: settings.defaultModelSelection },
  );
  return fallback === null ? settings : { ...settings, textGenerationModelSelection: fallback };
}

const ATOMIC_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "backgroundActivity",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "textGenerationModelSelection",
  "fallbackModelSelection",
  "pullRequestMergeMethod",
  // Empty by default, these hold one whole value, which a managed policy can default.
  ...Object.entries(DEFAULT_SERVER_SETTINGS).flatMap(([key, value]) =>
    value === null ? [key] : [],
  ),
]);

function stripDefaultServerSettings(current: unknown, defaults: unknown): unknown | undefined {
  if (Array.isArray(current) || Array.isArray(defaults)) {
    return Equal.equals(current, defaults) ? undefined : current;
  }

  if (
    current !== null &&
    defaults !== null &&
    typeof current === "object" &&
    typeof defaults === "object"
  ) {
    const currentRecord = current as Record<string, unknown>;
    const defaultsRecord = defaults as Record<string, unknown>;
    const next: Record<string, unknown> = {};

    for (const key of Object.keys(currentRecord)) {
      if (ATOMIC_SETTINGS_KEYS.has(key)) {
        if (!Equal.equals(currentRecord[key], defaultsRecord[key])) {
          next[key] = currentRecord[key];
        }
      } else {
        const stripped = stripDefaultServerSettings(currentRecord[key], defaultsRecord[key]);
        if (stripped !== undefined) {
          next[key] = stripped;
        }
      }
    }

    return Object.keys(next).length > 0 ? next : undefined;
  }

  return Object.is(current, defaults) ? undefined : current;
}

const decodeProjectScriptsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ProjectScript)),
);
const decodeModelSelectionJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(ModelSelection)),
);

interface LegacyProjectSettingsRow {
  readonly projectId: string;
  readonly defaultModelSelection: string | null;
  readonly defaultThreadEnvMode: string | null;
  readonly autoPull: number;
  readonly scripts: string;
}

// projectSettingsFolded prevents restarts from undoing later UI resets.
function foldLegacyProjectSettings(
  settings: ServerSettings,
  rows: ReadonlyArray<LegacyProjectSettingsRow>,
): ServerSettings {
  if (settings.projectSettingsFolded) return settings;
  if (
    rows.length === 0 &&
    Object.keys(settings.projectAgentBrowserAccessOverrides).length === 0 &&
    Object.keys(settings.projectAutoPullOverrides).length === 0 &&
    Object.keys(settings.projectScriptOverrides).length === 0
  ) {
    return settings;
  }
  const entries: Record<string, ProjectSettingsOverrides> = {
    ...settings.projectSettingsOverrides,
  };
  const set = <K extends keyof ProjectSettingsOverrides>(
    projectId: string,
    key: K,
    value: ProjectSettingsOverrides[K] | undefined,
  ) => {
    if (value === undefined) return;
    const entry = entries[projectId] ?? {};
    if (Object.hasOwn(entry, key)) return;
    entries[projectId] = { ...entry, [key]: value };
  };
  for (const [projectId, value] of Object.entries(settings.projectAgentBrowserAccessOverrides)) {
    set(projectId, "enableAgentBrowserAccess", value);
  }
  for (const [projectId, value] of Object.entries(settings.projectAutoPullOverrides)) {
    set(projectId, "defaultAutoPull", value);
  }
  // A stored null resets to machine defaults, so the project's aggregate scripts must not resurface.
  const resetScripts = new Set<string>();
  for (const [projectId, value] of Object.entries(settings.projectScriptOverrides)) {
    if (value === null) resetScripts.add(projectId);
    else set(projectId, "defaultProjectScripts", value);
  }
  for (const row of rows) {
    const model = decodeModelSelectionJson(row.defaultModelSelection ?? "null");
    if (Option.isSome(model) && model.value !== null) {
      set(row.projectId, "defaultModelSelection", model.value);
    }
    if (row.defaultThreadEnvMode === "local" || row.defaultThreadEnvMode === "worktree") {
      set(row.projectId, "defaultThreadEnvMode", row.defaultThreadEnvMode);
    }
    if (row.autoPull === 1) set(row.projectId, "defaultAutoPull", true);
    const scripts = decodeProjectScriptsJson(row.scripts);
    if (Option.isSome(scripts) && scripts.value.length > 0 && !resetScripts.has(row.projectId)) {
      set(row.projectId, "defaultProjectScripts", scripts.value);
    }
  }
  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(entries).filter(([, entry]) => Object.keys(entry).length > 0),
  );
  return {
    ...settings,
    projectSettingsOverrides,
    projectSettingsFolded: true,
    ...deriveLegacyProjectOverrides({ projectSettingsOverrides }),
  };
}

const make = Effect.gen(function* () {
  const piDurableRecovery = Option.getOrUndefined(
    yield* Effect.serviceOption(PiDurableRecovery.PiDurableRecovery),
  );
  const config = yield* ServerConfig.ServerConfig;
  const { settingsPath, devEnablePiDurable } = config;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const supportsHost = supportsPiDurableHost(platform, architecture);
  const piDurableGate = supportsHost
    ? devEnablePiDurable === true
      ? undefined
      : "development-disabled"
    : "unsupported-platform";
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const sql = yield* SqlClient.SqlClient;
  const teamHostEnrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
  const {
    settings: managed,
    providers: managedProviders,
    summary: managedPolicy,
  } = yield* ManagedPolicy.ManagedPolicy;
  // Locks are laid over every settings value that leaves this service, never persisted.
  const toEffective = (settings: ServerSettings) =>
    normalizeProjectSettingsOverrides(
      resolveTextGenerationProvider(
        protectKeptEndpointCredentials(
          settings,
          restrictPiDurable(
            managedProviders.applyLimits(managed.applyLocks(settings)),
            piDurableGate === undefined,
          ),
        ),
        managedProviders.isDriverAllowed,
      ),
      "effective",
    );
  const writeSemaphore = yield* Semaphore.make(1);
  const cacheKey = "settings" as const;
  const changesPubSub = yield* PubSub.unbounded<ServerSettings>();
  const startedRef = yield* Ref.make(false);
  const startedDeferred = yield* Deferred.make<void, ServerSettingsError>();
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  const emitChange = (settings: ServerSettings) =>
    PubSub.publish(changesPubSub, settings).pipe(Effect.asVoid);

  const readConfigExists = fs.exists(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "check-exists",
          cause,
        }),
    ),
  );

  const readRawConfig = fs.readFileString(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "read-file",
          cause,
        }),
    ),
  );

  // The file before this write, parsed; only read when policy defaults need it.
  const readStoredSettings = Effect.gen(function* () {
    if (!(yield* readConfigExists)) return undefined;
    const parsed = decodeSettingsFileJsonExit(yield* readRawConfig);
    return Exit.isSuccess(parsed) ? parsed.value : undefined;
  });

  const writeSettingsAtomically = Effect.fnUntraced(
    function* (settings: ServerSettings) {
      const stripped = stripDefaultServerSettings(settings, managed.defaults) ?? {};
      const sparseSettingsJson = yield* encodeServerSettingsJson(
        managed.keepStored === undefined
          ? stripped
          : managed.keepStored(stripped, settings, yield* readStoredSettings, (key) =>
              ATOMIC_SETTINGS_KEYS.has(key),
            ),
      );

      return yield* writeFileStringAtomically({
        filePath: settingsPath,
        contents: `${sparseSettingsJson}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
    },
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "write-file",
          cause,
        }),
    ),
  );

  const moveInlineSettingsSecrets = Effect.fn("serverSettings.moveInlineSettingsSecrets")(
    function* (settings: ServerSettings) {
      const pending: SettingsSecret[] = [];
      mapSettingsSecrets(settings, (secret) => {
        if (secret.kind === "field" && !secret.redacted && secret.value.length > 0) {
          pending.push(secret);
        }
        return secret;
      });
      const moved = new Set<string>();
      for (const secret of pending) {
        const stored = yield* secretStore
          .set(secret.secretName, textEncoder.encode(secret.value))
          .pipe(
            Effect.as(true),
            Effect.catch(() =>
              Effect.logWarning("failed to move a settings secret into the secret store").pipe(
                Effect.as(false),
              ),
            ),
          );
        if (stored) moved.add(secret.secretName);
      }
      if (moved.size === 0) return settings;
      return mapSettingsSecrets(settings, (secret) =>
        moved.has(secret.secretName) ? { value: "", redacted: true } : secret,
      );
    },
  );

  const loadSettingsFromDisk = Effect.gen(function* () {
    let settings = managed.defaults;
    let legacyProviders: Readonly<Record<string, unknown>> | undefined;
    let legacySourceControl: Parameters<typeof migrateLegacySourceControlSettings>[1] = {};
    let parseFailure = Option.none<unknown>();

    if (yield* readConfigExists) {
      const raw = yield* readRawConfig;
      const parsed = decodeSettingsFileJsonExit(raw);
      const decoded = Exit.isFailure(parsed)
        ? parsed
        : decodePersistedServerSettingsExit(managed.withDefaults(parsed.value));
      const legacySettings = decodeLegacyProviderSettingsJsonExit(raw);
      if (legacySettings._tag === "Success") {
        legacyProviders = legacySettings.value.providers;
        legacySourceControl = {
          bitbucket: legacySettings.value.bitbucket,
          github: legacySettings.value.github,
        };
      }
      if (decoded._tag === "Failure" || legacySettings._tag === "Failure") {
        const failure = decoded._tag === "Failure" ? decoded : legacySettings;
        // The file may hold an opt-out we can no longer read; never resume threads on a guess.
        settings = {
          ...managed.defaults,
          continueThreadsAfterServerUpdate: false,
          usageHistoryRetentionDays: "unlimited",
        };
        if (failure._tag === "Failure") {
          parseFailure = Option.some(Cause.squash(failure.cause));
          yield* Effect.logWarning("failed to parse settings.json, using defaults", {
            path: settingsPath,
            issues: Cause.pretty(failure.cause),
            cause: failure.cause,
          });
        }
      } else {
        settings = decoded.value;
      }
    }
    // Settings saved by a server that kept the mode in `compactIdleThreads` move
    // it to `idleCompaction`, so that switch goes to clients as a boolean. The
    // defaults gain the field too, which tells clients this server reads modes.
    settings = withIdleCompaction(settings, globalIdleCompaction(settings));

    // A file that failed to decode must stay on disk for the user to repair.
    const settingsFileTrusted = Option.isNone(parseFailure);
    const providerHistory = yield* sql<{
      readonly providerName: string;
      readonly providerInstanceId: string | null;
    }>`
      SELECT DISTINCT
        provider_name AS "providerName",
        provider_instance_id AS "providerInstanceId"
      FROM projection_thread_sessions
      WHERE provider_name IN ('cursor', 'grok', 'opencode')
      UNION
      SELECT DISTINCT
        provider_name AS "providerName",
        provider_instance_id AS "providerInstanceId"
      FROM provider_session_runtime
      WHERE provider_name IN ('cursor', 'grok', 'opencode')
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "read-provider-history",
            cause,
          }),
      ),
    );

    const legacyProjectRows =
      settings.projectSettingsFolded || !settingsFileTrusted
        ? []
        : yield* sql<LegacyProjectSettingsRow>`
          SELECT
            project_id AS "projectId",
            default_model_selection_json AS "defaultModelSelection",
            default_thread_env_mode AS "defaultThreadEnvMode",
            auto_pull AS "autoPull",
            scripts_json AS "scripts"
          FROM projection_projects
          WHERE deleted_at IS NULL
        `.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-project-settings",
                  cause,
                }),
            ),
          );

    const loaded = foldProviderInstanceEnabledFlags(
      legacyProviders === undefined
        ? settings
        : migrateLegacyProviderSettings(settings, legacyProviders, providerHistory),
    );
    const folded = settingsFileTrusted
      ? foldLegacyProjectSettings(loaded, legacyProjectRows)
      : loaded;
    // Remove retired keys only after copying secrets and writing the new file; failures retry on next load.
    const legacySecretsCopied = yield* Effect.forEach(
      settingsFileTrusted
        ? migrateLegacySourceControlSettings(folded, legacySourceControl).secretMoves
        : [],
      (move) =>
        secretStore.get(move.from).pipe(
          Effect.flatMap((secret) =>
            Option.isNone(secret) ? Effect.void : secretStore.set(move.to, secret.value),
          ),
          Effect.as(true),
          Effect.catch(() =>
            Effect.logWarning("failed to copy a source control secret to its new name", {
              secretName: move.to,
            }).pipe(Effect.as(false)),
          ),
        ),
    ).pipe(Effect.map((copied) => copied.every(Boolean)));
    const hasLegacySourceControl =
      settingsFileTrusted &&
      legacySecretsCopied &&
      (legacySourceControl.bitbucket !== undefined || legacySourceControl.github !== undefined);
    const sourceControlMigration = hasLegacySourceControl
      ? migrateLegacySourceControlSettings(folded, legacySourceControl)
      : { settings: folded, secretMoves: [] };
    const migrated = settingsFileTrusted
      ? yield* moveInlineSettingsSecrets(sourceControlMigration.settings)
      : folded;
    if (settingsFileTrusted) {
      const projects = Object.entries(migrated.projectSettingsOverrides).flatMap(
        ([projectId, entry]) => {
          const keys = [];
          if (entry.contextPolicy !== undefined && entry.contextPolicyRevision === undefined) {
            keys.push("contextPolicy");
          }
          if (
            entry.contextRescueOrder !== undefined &&
            entry.contextRescueOrderRevision === undefined
          ) {
            keys.push("contextRescueOrder");
          }
          return keys.length === 0 ? [] : [{ projectId, keys }];
        },
      );
      if (projects.length > 0) {
        yield* Effect.logWarning(
          "Ignoring project context defaults without revisions. Save them through Settings to apply them.",
          { settingsPath, projects },
        );
      }
    }
    if (
      migrated !== loaded ||
      (settingsFileTrusted && legacyProviders !== undefined) ||
      hasLegacySourceControl
    ) {
      yield* writeSettingsAtomically(migrated);
      for (const move of sourceControlMigration.secretMoves) {
        yield* secretStore.remove(move.from).pipe(Effect.ignore);
      }
    }
    return { settings: migrated, parseFailure };
  });

  const cacheEntry = ({ settings, parseFailure }: Effect.Success<typeof loadSettingsFromDisk>) => ({
    settings,
    parseFailure,
    agentTools: selectAgentToolSettings(managed.applyLocks(settings)),
    projectContextPolicyIds: selectProjectContextPolicyIds(
      normalizeProjectSettingsOverrides(managed.applyLocks(settings), "effective"),
    ),
  });
  const settingsCache = yield* Cache.makeWith(
    (_key: typeof cacheKey) => loadSettingsFromDisk.pipe(Effect.map(cacheEntry)),
    {
      capacity: 1,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

  const getSettingsFromCache = Cache.get(settingsCache, cacheKey).pipe(
    Effect.map((loaded) => loaded.settings),
  );
  const reloadSettings = Cache.invalidate(settingsCache, cacheKey).pipe(
    Effect.andThen(Cache.get(settingsCache, cacheKey)),
  );

  const materializeSettingsSecrets = Effect.fn("serverSettings.materializeSettingsSecrets")(
    function* (settings: ServerSettings): Effect.fn.Return<ServerSettings, ServerSettingsError> {
      const storedSecrets = new Map<string, string>();
      const pending = new Map<string, SettingsSecret>();
      mapSettingsSecrets(settings, (secret) => {
        if (secret.sensitive && secret.redacted) pending.set(secret.secretName, secret);
        return secret;
      });
      for (const secret of pending.values()) {
        const value = yield* secretStore.get(secret.secretName).pipe(
          Effect.mapError(
            (cause) =>
              new ServerSettingsError({
                settingsPath,
                operation: "read-secret",
                providerInstanceId: secret.providerInstanceId,
                environmentVariable: secret.environmentVariable,
                cause,
              }),
          ),
        );
        storedSecrets.set(
          secret.secretName,
          Option.isSome(value) ? textDecoder.decode(value.value) : "",
        );
      }
      return mapSettingsSecrets(settings, (secret) => ({
        value:
          secret.sensitive && secret.redacted
            ? (storedSecrets.get(secret.secretName) ?? "")
            : secret.value,
        redacted: secret.sensitive && secret.kind === "environment" && secret.redacted,
      }));
    },
  );

  // Background sweeps read settings every few seconds; reading secret files each time is wasted.
  // Every secret write rewrites the settings file, so a new cached object implies fresh secrets.
  // A read that overlaps a secret write may see files a rollback then restores, so it is not kept.
  let materialized: { readonly source: ServerSettings; readonly value: ServerSettings } | null =
    null;
  let secretWriteGeneration = 0;
  const invalidateMaterialized = Effect.sync(() => {
    secretWriteGeneration++;
    materialized = null;
  });
  const materializeEffective = (source: ServerSettings) =>
    Effect.suspend(() => {
      if (materialized?.source === source) return Effect.succeed(materialized.value);
      const generation = secretWriteGeneration;
      return materializeSettingsSecrets(source).pipe(
        Effect.map(toEffective),
        Effect.tap((value) =>
          Effect.sync(() => {
            if (generation === secretWriteGeneration) materialized = { source, value };
          }),
        ),
      );
    });
  const getMaterializedSettings = getSettingsFromCache.pipe(Effect.flatMap(materializeEffective));
  const getCompleteSettings = Cache.get(settingsCache, cacheKey).pipe(
    Effect.flatMap(({ settings, parseFailure }) =>
      Option.isNone(parseFailure)
        ? materializeEffective(settings)
        : Effect.fail(
            new ServerSettingsError({
              settingsPath,
              operation: "read-file",
              cause: parseFailure.value,
            }),
          ),
    ),
  );

  const readConfiguredRescueGenerator = Effect.fn("ServerSettings.readConfiguredRescueGenerator")(
    function* (input: RescueGeneratorSelectionInput) {
      const saved = yield* getSettingsFromCache;
      const locked = managed.applyLocks(saved);
      const selected = configuredRescueGenerator(
        locked,
        input,
        managedPolicy?.limits?.providers?.allowedDrivers !== undefined,
      );
      if (selected.type !== "configured") return selected;
      const effective = yield* materializeEffective(saved);
      const config = textGeneratorForSelection(effective, selected.selection.instanceId);
      return config !== undefined && config.enabled
        ? { ...selected, config }
        : ({ type: "unavailable", reason: "managed-policy" } as const);
    },
  );

  const materializeChanges = (changes: Stream.Stream<ServerSettings>) =>
    changes.pipe(
      Stream.mapEffect((settings) =>
        materializeSettingsSecrets(settings).pipe(
          Effect.catch((error: ServerSettingsError) =>
            Effect.logWarning("failed to materialize settings secrets", {
              operation: error.operation,
              providerInstanceId: error.providerInstanceId,
              environmentVariable: error.environmentVariable,
              cause: error.cause,
            }).pipe(Effect.as(settings)),
          ),
        ),
      ),
      Stream.map(toEffective),
    );

  type SecretChange = {
    readonly secretName: string;
    readonly providerInstanceId?: string;
    readonly environmentVariable?: string;
  } & (
    | { readonly kind: "write"; readonly value: Uint8Array }
    | { readonly kind: "remove"; readonly operation: "remove-secret" | "remove-stale-secret" }
  );

  const persistSettingsSecrets = (current: ServerSettings, next: ServerSettings) =>
    Effect.sync(() => {
      // Only sensitive rows own a stored secret; a plain duplicate must not hide one from cleanup.
      const previous = new Map<string, SettingsSecret>();
      const inlineValues = new Map<string, string>();
      mapSettingsSecrets(current, (secret) => {
        if (!secret.sensitive) return secret;
        previous.set(secret.secretName, secret);
        if (!secret.redacted && secret.value.length > 0) {
          inlineValues.set(secret.secretName, secret.value);
        }
        return secret;
      });
      const changes: SecretChange[] = [];
      const nextSecretNames = new Set<string>();
      const keptSecretNames = new Set<string>();
      const writtenSecretNames = new Set<string>();
      const inlineWrites = new Map<string, SecretChange>();
      const settings = mapSettingsSecrets(withEchoedSecretReferences(current, next), (secret) => {
        const metadata = {
          secretName: secret.secretName,
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        };
        if (!secret.sensitive) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: secret.value, redacted: false };
        }
        if (secret.redacted) {
          keptSecretNames.add(secret.secretName);
          nextSecretNames.add(secret.secretName);
          const inlineValue = inlineValues.get(secret.secretName);
          if (inlineValue !== undefined) {
            inlineWrites.set(secret.secretName, {
              ...metadata,
              kind: "write",
              value: textEncoder.encode(inlineValue),
            });
          }
          return { value: "", redacted: true };
        }
        if (secret.value.length === 0) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: "", redacted: false };
        }
        nextSecretNames.add(secret.secretName);
        writtenSecretNames.add(secret.secretName);
        changes.push({ ...metadata, kind: "write", value: textEncoder.encode(secret.value) });
        return { value: "", redacted: true };
      });
      // A legacy inline value only moves to the store when no row in this save replaces it.
      for (const [secretName, change] of inlineWrites) {
        if (!writtenSecretNames.has(secretName)) changes.push(change);
      }
      for (const secret of previous.values()) {
        if (nextSecretNames.has(secret.secretName)) continue;
        if (changes.some((change) => change.secretName === secret.secretName)) continue;
        changes.push({
          kind: "remove",
          secretName: secret.secretName,
          operation: "remove-stale-secret",
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        });
      }
      return {
        settings,
        // A redacted row still claims its stored secret, so a duplicate row must not remove it.
        changes: changes.filter(
          (change) => change.kind === "write" || !keptSecretNames.has(change.secretName),
        ),
      };
    });

  const rollbackSettingsSecretWrites = (
    writes: ReadonlyArray<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }>,
  ) =>
    Effect.forEach(
      writes.toReversed(),
      (write) =>
        (Option.isSome(write.previousValue)
          ? secretStore.set(write.secretName, write.previousValue.value)
          : secretStore.remove(write.secretName)
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("failed to roll back settings secret", {
              providerInstanceId: write.providerInstanceId,
              environmentVariable: write.environmentVariable,
              cause,
            }),
          ),
        ),
      { discard: true },
    );

  const applySettingsSecretChanges = (changes: ReadonlyArray<SecretChange>) => {
    const applied: Array<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }> = [];
    const rollback = Effect.suspend(() => rollbackSettingsSecretWrites(applied));
    return Effect.forEach(
      changes,
      (change) =>
        Effect.gen(function* () {
          const previousValue = yield* secretStore.get(change.secretName).pipe(
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-secret",
                  providerInstanceId: change.providerInstanceId,
                  environmentVariable: change.environmentVariable,
                  cause,
                }),
            ),
          );
          // A store operation may mutate before reporting an error (for example chmod after rename).
          applied.push({ ...change, previousValue });
          yield* (
            change.kind === "write"
              ? secretStore.set(change.secretName, change.value)
              : secretStore.remove(change.secretName)
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: change.kind === "write" ? "write-secret" : change.operation,
                  providerInstanceId: change.providerInstanceId,
                  environmentVariable: change.environmentVariable,
                  cause,
                }),
            ),
          );
        }),
      { discard: true },
    ).pipe(
      Effect.tapError(() => rollback),
      Effect.as(rollback),
    );
  };

  const requireActiveContextProjects = Effect.fn("serverSettings.requireActiveContextProjects")(
    function* (patch: ServerSettingsPatch, clearingDeletedProjects: boolean) {
      const projectIds = Object.entries(patch.projectContextDefaults ?? {})
        .filter(
          ([, { contextPolicy, contextRescueOrder }]) =>
            !(clearingDeletedProjects && contextPolicy === null && contextRescueOrder === null),
        )
        .map(([projectId]) => projectId);
      if (projectIds.length === 0) return;

      const active = yield* sql<{ readonly projectId: string }>`
        SELECT project_id AS "projectId"
        FROM projection_projects
        WHERE deleted_at IS NULL AND ${sql.in("project_id", projectIds)}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          (cause) =>
            new ServerSettingsError({ settingsPath, operation: "read-project-settings", cause }),
        ),
      );
      const activeIds = new Set(active.map(({ projectId }) => projectId));
      const missing = projectIds.find((projectId) => !activeIds.has(projectId));
      if (missing !== undefined) {
        return yield* new ServerSettingsError({
          settingsPath,
          operation: "write-project-context-defaults",
          projectId: ProjectId.make(missing),
        });
      }
    },
  );

  const persistUpdatedSettings = Effect.fn("serverSettings.persistUpdatedSettings")(function* <
    E = never,
    A = ServerSettings,
  >(input: {
    readonly current: ServerSettings;
    readonly patch: ServerSettingsPatch;
    readonly candidate: ServerSettings;
    readonly gateway?: GatewayPresetWrite<E>;
    readonly mutation?: ProviderInstanceMutation;
    readonly operation?: ManagedSettings.ManagedSettingsWriteOperation;
    readonly resolveResult?: (committed: {
      readonly stored: ServerSettings;
      readonly effective: ServerSettings;
    }) => A;
  }): Effect.fn.Return<A, ServerSettingsError | E> {
    const { current, patch, candidate, gateway, mutation, operation, resolveResult } = input;
    if (gateway === undefined) yield* ensureGatewayRowsUnchanged(current, candidate, settingsPath);
    const updated = withoutRedirectedSecrets(
      current,
      withEchoedSecretReferences(current, candidate),
    );
    // Vet before secrets: a variable the policy hides from clients is not one they removed.
    const vetted = managed.vetWrite(
      current,
      yield* normalizeServerSettings(updated),
      patch,
      operation,
    );
    if (vetted._tag === "Locked") {
      return yield* new ServerSettingsError({
        settingsPath,
        operation: "write-managed-setting",
        managedSetting: vetted.path,
        managedBy: managedPolicy?.organization,
      });
    }
    const vettedProviders = managedProviders.vetWrite(current, vetted.settings);
    if (vettedProviders._tag === "Locked") {
      return yield* new ServerSettingsError({
        settingsPath,
        operation: "write-managed-setting",
        managedSetting: vettedProviders.path,
        managedBy: managedPolicy?.organization,
      });
    }
    if (vettedProviders._tag === "Disallowed") {
      return yield* new ServerSettingsError({
        settingsPath,
        operation: "use-disallowed-provider",
        providerInstanceId: vettedProviders.instanceId,
        providerLabel: vettedProviders.label,
        managedBy: managedPolicy?.organization,
      });
    }
    if (piDurableGate !== undefined) {
      const refused = refusedPiDurableWrite(
        current,
        vettedProviders.settings,
        piDurableGate,
        settingsPath,
        patch,
        mutation,
      );
      if (refused !== undefined) return yield* refused;
    }
    const retired = Object.entries(current.providerInstances)
      .filter(
        ([id, instance]) =>
          instance.driver === "piDurable" &&
          vettedProviders.settings.providerInstances[id as ProviderInstanceId]?.driver !==
            "piDurable",
      )
      .map(([id]) => ProviderInstanceId.make(id))
      .sort();
    if (supportsHost) {
      if (
        retired.length > 0 &&
        (yield* fs
          .exists(pathService.join(config.stateDir, PI_DURABLE_CONTROL_DIRECTORY))
          .pipe(Effect.orElseSucceed(() => true)))
      ) {
        for (const id of retired) {
          const hostMayExist = yield* Effect.try({
            try: () => hasHostRecord(config, id),
            catch: () =>
              new ServerSettingsError({
                settingsPath,
                operation: "read-file",
                providerInstanceId: id,
              }),
          }).pipe(Effect.orElseSucceed(() => true));
          if (hostMayExist)
            return yield* new ServerSettingsError({
              settingsPath,
              operation: "write-file",
              providerInstanceId: id,
              managedHostReason: "instance-host-must-stop",
            });
        }
      }
    }
    // After vetting, which can keep stored variables a policy hides from clients.
    const persisted = yield* persistSettingsSecrets(
      current,
      withoutRemovedSecretProviderReferences(
        current,
        protectKeptEndpointCredentials(current, vettedProviders.settings),
      ),
    );
    const next = yield* normalizeServerSettings(persisted.settings);
    const commit = Effect.gen(function* () {
      yield* invalidateMaterialized;
      const rollbackSecretChanges = yield* applySettingsSecretChanges(persisted.changes);
      const materializedExit = yield* Effect.exit(materializeSettingsSecrets(next));
      if (Exit.isFailure(materializedExit)) {
        yield* rollbackSecretChanges;
        return yield* Effect.failCause(materializedExit.cause);
      }
      const writeExit = yield* Effect.exit(writeSettingsAtomically(next));
      if (Exit.isFailure(writeExit)) {
        yield* rollbackSecretChanges;
        return yield* Effect.failCause(writeExit.cause);
      }
      if (gateway !== undefined) yield* gateway.afterCommit;
      return materializedExit.value;
    });
    const publish = Effect.gen(function* () {
      const materializedNext = yield* (gateway?.commitWithKey?.(commit) ?? commit).pipe(
        Effect.ensuring(invalidateMaterialized),
        Effect.uninterruptible,
      );
      yield* Cache.set(
        settingsCache,
        cacheKey,
        cacheEntry({ settings: next, parseFailure: Option.none() }),
      );
      const resolved = toEffective(materializedNext);
      materialized = { source: next, value: resolved };
      yield* emitChange(next);
      return resolveResult ? resolveResult({ stored: next, effective: resolved }) : (resolved as A);
    });
    if (piDurableRecovery === undefined) return yield* publish;
    const guardedPublish = retired.reduceRight(
      (write, instanceId) =>
        piDurableRecovery.withInstanceRetirementGuard(instanceId, write).pipe(
          Effect.mapError((error) =>
            PiDurableRecovery.isPiDurableInstanceRetirementBlocked(error)
              ? new ServerSettingsError({
                  settingsPath,
                  operation: "write-file",
                  providerInstanceId: instanceId,
                  managedHostReason: "instance-recovery-required",
                })
              : error,
          ),
        ),
      publish,
    );
    return yield* guardedPublish;
  });

  // Deleting a project skips this, so a team host can still drop that project's servers and secrets.
  const vetMcpServerWrite = Effect.fn("serverSettings.vetMcpServerWrite")(function* (
    patch: ServerSettingsPatch,
    current: ServerSettings,
    next: ServerSettings,
  ) {
    if (!changesMcpServers(patch, current, next)) return;
    if (yield* isTeamHost(teamHostEnrollments)) {
      return yield* new ServerSettingsError({
        settingsPath,
        operation: "write-file",
        mcpServerRefusal: "team-host",
      });
    }
    const refused = refusedMcpServer(current, next);
    if (refused !== undefined) {
      return yield* new ServerSettingsError({
        settingsPath,
        operation: "write-file",
        mcpServerRefusal: refused.reason,
        mcpServer: refused.name,
      });
    }
    const plainText = plainTextMcpCredentials(current, next);
    if (plainText.length > 0) {
      yield* Effect.logWarning(
        "Saving MCP server values that look like credentials as plain text.",
        {
          variables: plainText,
        },
      );
    }
  });

  const updateAndPersistSettings = <E = never, A = ServerSettings>(
    patch: ServerSettingsPatch,
    update: (current: ServerSettings) => Effect.Effect<ServerSettings, ServerSettingsError | E>,
    gateway?: GatewayPresetWrite<E>,
    mutation?: ProviderInstanceMutation,
    clearingDeletedProjects = false,
    operation?: ManagedSettings.ManagedSettingsWriteOperation,
    resolveResult?: (committed: {
      readonly stored: ServerSettings;
      readonly effective: ServerSettings;
    }) => A,
  ): Effect.Effect<A, ServerSettingsError | E> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const { settings: current, parseFailure } = yield* reloadSettings;
        if (Option.isSome(parseFailure)) {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "read-file",
            cause: parseFailure.value,
          });
        }
        yield* requireActiveContextProjects(patch, clearingDeletedProjects);
        // An older client echoes a reference as the redacted marker; restore it before vetting so
        // a removed provider's reference is cleared below rather than restored by persistence.
        const candidate = yield* update(current);
        yield* vetMcpServerWrite(patch, current, candidate);
        return yield* persistUpdatedSettings({
          current,
          patch,
          candidate,
          ...(gateway === undefined ? {} : { gateway }),
          ...(mutation === undefined ? {} : { mutation }),
          ...(operation === undefined ? {} : { operation }),
          ...(resolveResult === undefined ? {} : { resolveResult }),
        });
      }),
    );

  const resolvePinsLock = (effective: ServerSettings) =>
    ManagedSettings.resolveProjectHarnessPinsLock({
      lockedPaths: managed.lockedPaths,
      activePromptsEnabled: effective.activePromptsEnabled,
      organization: managedPolicy?.organization,
    });

  const getProjectHarnessPins: ServerSettingsService["Service"]["getProjectHarnessPins"] =
    Effect.fn("serverSettings.getProjectHarnessPins")(function* (input) {
      return yield* writeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const { settings: current, parseFailure } = yield* reloadSettings.pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Failed to read settings for project harness pins.", {
                projectId: input.projectId,
                operation: error.operation,
                cause: error.cause,
              }),
            ),
            Effect.mapError(
              () =>
                new ProjectHarnessPinsError({
                  reason: "settings-unavailable",
                  lockedByPolicy: null,
                }),
            ),
          );
          if (Option.isSome(parseFailure)) {
            yield* Effect.logWarning("Failed to parse settings for project harness pins.", {
              projectId: input.projectId,
              cause: parseFailure.value,
            });
            return yield* new ProjectHarnessPinsError({
              reason: "settings-unavailable",
              lockedByPolicy: null,
            });
          }
          yield* requireActiveNonScratchProject({
            sql,
            projectId: input.projectId,
            baseDir: config.baseDir,
            pathService,
            platform,
          });
          return pageProjectHarnessPins(
            current,
            input,
            resolvePinsLock(managed.applyLocks(current)),
          );
        }),
      );
    });

  const setProjectHarnessPins: ServerSettingsService["Service"]["setProjectHarnessPins"] =
    Effect.fn("serverSettings.setProjectHarnessPins")(function* (input) {
      return yield* updateAndPersistSettings<ProjectHarnessPinsError, SetProjectHarnessPinsResult>(
        {},
        (current) =>
          Effect.gen(function* () {
            yield* requireActiveNonScratchProject({
              sql,
              projectId: input.projectId,
              baseDir: config.baseDir,
              pathService,
              platform,
            });
            const effectiveCurrent = toEffective(current);
            return yield* validateAndApplyProjectHarnessPins({
              current,
              effectiveCurrent,
              request: input,
              lockedByPolicy: resolvePinsLock(effectiveCurrent),
              isDriverAllowed: managedProviders.isDriverAllowed,
              piDurableAllowed: piDurableGate === undefined,
            });
          }),
        undefined,
        undefined,
        false,
        {
          kind: "project-harness-pins",
          projectId: input.projectId,
          driver: input.driver,
          clearing: input.skillNames === null,
        },
        (committed) => buildProjectHarnessPinsResult(committed, input),
      ).pipe(
        Effect.catchTags({
          ServerSettingsError: (error) => {
            if (
              error.operation === "write-managed-setting" &&
              (error.managedSetting === "activePromptsEnabled" ||
                error.managedSetting === "defaultActivePromptSkills")
            ) {
              return Effect.fail(
                new ProjectHarnessPinsError({
                  reason: "policy-locked",
                  lockedByPolicy: ManagedSettings.resolveProjectHarnessPinsLock({
                    lockedPaths: [error.managedSetting],
                    activePromptsEnabled: error.managedSetting !== "activePromptsEnabled",
                    organization: error.managedBy,
                  }),
                }),
              );
            }
            return Effect.logWarning("Failed to persist project harness pins.", {
              projectId: input.projectId,
              driver: input.driver,
              operation: error.operation,
              cause: error.cause,
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProjectHarnessPinsError({
                    reason: "settings-unavailable",
                    lockedByPolicy: null,
                  }),
                ),
              ),
            );
          },
        }),
      );
    });

  const sweepDeletedProjectSettingsOverrides: ServerSettingsService["Service"]["sweepDeletedProjectSettingsOverrides"] =
    Effect.fn("serverSettings.sweepDeletedProjectSettingsOverrides")(function* (projectIds) {
      return yield* writeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const { settings: current, parseFailure } = yield* reloadSettings;
          if (Option.isSome(parseFailure)) {
            return yield* new ServerSettingsError({
              settingsPath,
              operation: "read-file",
              cause: parseFailure.value,
            });
          }
          const rawIds = Object.keys(current.projectSettingsOverrides).map((id) =>
            ProjectId.make(id),
          );
          const candidateIds =
            projectIds === undefined
              ? rawIds
              : projectIds.filter((projectId) =>
                  Object.hasOwn(current.projectSettingsOverrides, projectId),
                );
          if (candidateIds.length === 0) return;
          const states = yield* queryProjectDeletionStates(sql, candidateIds, settingsPath);
          const swept = buildSweptProjectOverrides(current, candidateIds, states);
          if (swept === undefined) return;
          yield* persistUpdatedSettings({ current, patch: {}, candidate: swept });
        }),
      );
    });

  const withSettingsSnapshot: ServerSettingsService["Service"]["withSettingsSnapshot"] = (use) =>
    writeSemaphore.withPermits(1)(getMaterializedSettings.pipe(Effect.flatMap(use)));

  const revalidateAndEmit = writeSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const { settings } = yield* reloadSettings;
      yield* emitChange(settings);
    }),
  );

  // `ready` completes once the watch is registered, or once it fails to be.
  const watchFileChanges = (filePath: string, ready: Deferred.Deferred<void>) => {
    const directory = pathService.dirname(filePath);
    const fileName = pathService.basename(filePath);
    const resolvedFilePath = pathService.resolve(filePath);
    const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
    return fs.watch(directory, { onReady: markReady }).pipe(
      Stream.filter(
        (event) =>
          event.path === fileName ||
          event.path === filePath ||
          pathService.resolve(directory, event.path) === resolvedFilePath,
      ),
      Stream.as(undefined),
      Stream.ensuring(Effect.sync(markReady)),
    );
  };

  // A directory watch follows the directory's inode, so when the target's
  // directory is renamed away and another takes its path, watch the new one.
  const watchLinkTargetChanges = (linkTargetPath: string, ready: Deferred.Deferred<void>) =>
    watchDirectoryReplacements(
      (parentReady) => watchFileChanges(pathService.dirname(linkTargetPath), parentReady),
      Stream.unwrap(
        Effect.gen(function* () {
          const registered = yield* Deferred.make<void>();
          return Stream.merge(
            watchFileChanges(linkTargetPath, registered).pipe(Stream.ignoreCause({ log: true })),
            // Startup reloads once ready. Later watches trigger their own reload.
            Stream.fromEffect(
              Deferred.await(registered).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
            ).pipe(
              Stream.filter((completedStartup) => !completedStartup),
              Stream.as(undefined),
            ),
          );
        }),
      ),
    );

  const startWatcher = Effect.gen(function* () {
    const settingsDir = pathService.dirname(settingsPath);

    yield* fs.makeDirectory(settingsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "prepare-directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = revalidateAndEmit.pipe(Effect.ignoreCause({ log: true }));

    // Watch symlink targets' directories for rewrites; re-resolve link changes to follow repointing.
    const watchLinkTarget = Effect.gen(function* () {
      const linkTargetPath = yield* resolveSymlinkTarget(settingsPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
      if (linkTargetPath === pathService.resolve(settingsPath)) {
        return Option.none<string>();
      }
      yield* fs
        .makeDirectory(pathService.dirname(linkTargetPath), { recursive: true })
        .pipe(Effect.ignore({ log: true }));
      return Option.some(linkTargetPath);
    }).pipe(Effect.orElseSucceed(() => Option.none<string>()));

    const settingsReady = yield* Deferred.make<void>();
    const linkTargetReady = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const [settingsEvents, resolveEvents] = yield* watchFileChanges(
        settingsPath,
        settingsReady,
      ).pipe(
        Stream.ignoreCause({ log: true }),
        Stream.broadcastN({ n: 2, capacity: 1, strategy: "sliding" }),
      );
      // Buffer settings path changes while resolving the first target.
      const linkTargetEvents = Stream.fromEffect(
        Deferred.await(settingsReady).pipe(Effect.andThen(watchLinkTarget)),
      ).pipe(
        Stream.concat(resolveEvents.pipe(Stream.mapEffect(() => watchLinkTarget))),
        Stream.changes,
        Stream.switchMap(
          Option.match({
            onNone: () =>
              Stream.fromEffect(Deferred.succeed(linkTargetReady, undefined)).pipe(Stream.drain),
            onSome: (linkTargetPath) => watchLinkTargetChanges(linkTargetPath, linkTargetReady),
          }),
        ),
      );

      // Saves emit multiple events; fs.watch may fire before content is flushed.
      yield* Stream.merge(settingsEvents, linkTargetEvents).pipe(
        Stream.debounce(Duration.millis(100)),
        Stream.runForEach(() => revalidateAndEmitSafely),
      );
    }).pipe(
      Effect.scoped,
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Deferred.succeed(linkTargetReady, undefined)),
      Effect.forkIn(watcherScope),
    );
    // Edits made once `start` returns must reach a registered watch.
    yield* Deferred.await(linkTargetReady);
  });

  const start = Effect.gen(function* () {
    const shouldStart = yield* Ref.modify(startedRef, (started) => [!started, true]);
    if (!shouldStart) {
      return yield* Deferred.await(startedDeferred);
    }

    const startup = Effect.gen(function* () {
      yield* startWatcher;
      yield* reloadSettings;
    });

    const startupExit = yield* Effect.exit(startup);
    if (startupExit._tag === "Failure") {
      yield* Deferred.failCause(startedDeferred, startupExit.cause).pipe(Effect.orDie);
      return yield* Effect.failCause(startupExit.cause);
    }

    yield* Deferred.succeed(startedDeferred, undefined).pipe(Effect.orDie);
  });

  return {
    managedPolicy,
    start,
    ready: Deferred.await(startedDeferred),
    getSettings: getMaterializedSettings,
    getCompleteSettings,
    getProjectHarnessPins,
    setProjectHarnessPins,
    sweepDeletedProjectSettingsOverrides,
    peekAgentToolSettings: (projectId) =>
      Cache.getSuccess(settingsCache, cacheKey).pipe(
        Effect.map((cached) =>
          Option.isSome(cached)
            ? resolveAgentToolSettings(cached.value.agentTools, projectId)
            : undefined,
        ),
      ),
    readConfiguredRescueGenerator,
    peekHasProjectContextPolicy: (projectId) =>
      Cache.getSuccess(settingsCache, cacheKey).pipe(
        Effect.map((cached) =>
          Option.isSome(cached) ? cached.value.projectContextPolicyIds.has(projectId) : undefined,
        ),
      ),
    getWsConnectClientConfig: yield* makeWsConnectClientConfig(
      getSettingsFromCache.pipe(Effect.map(managed.applyLocks)),
    ),
    updateSettings: (patch, precondition, options) =>
      updateAndPersistSettings(
        patch,
        (current) =>
          (precondition
            ? materializeSettingsSecrets(current).pipe(
                Effect.map(toEffective),
                Effect.flatMap((effective) =>
                  precondition(effective)
                    ? Effect.void
                    : Effect.fail(
                        new ServerSettingsError({ settingsPath, operation: "write-file" }),
                      ),
                ),
              )
            : Effect.void
          ).pipe(
            Effect.andThen(ensureSecretProviderWritesAllowed(patch, settingsPath)),
            Effect.andThen(
              applySettingsPatch(current, patch, options?.clearDeletedProjectContextDefaults),
            ),
          ),
        undefined,
        undefined,
        options?.clearDeletedProjectContextDefaults,
      ),
    updateMcpServer: (projectId, name, server) =>
      updateAndPersistSettings(
        // A project's change is found by comparing settings; the environment's only by the patch.
        projectId === undefined ? { mcpServers: {} } : {},
        (current) => Effect.succeed(setMcpServer(current, projectId, name, server)),
      ),
    updateProviderInstance: (mutation, patch = {}) =>
      updateAndPersistSettings(
        patch,
        (current) =>
          Effect.gen(function* () {
            yield* ensureSecretProviderWritesAllowed(patch, settingsPath);
            yield* ensureProviderInstanceMutationAllowed(current, mutation, settingsPath);
            const patched = yield* applySettingsPatch(current, patch);
            return applyProviderInstanceMutation(
              patched,
              yield* updateProviderEndpoint(mutation, current, settingsPath),
            );
          }),
        undefined,
        mutation,
      ),
    updateGatewayPreset: (instanceId, mutation, gateway) =>
      updateAndPersistSettings(
        {},
        (current) => applyGatewayPresetMutation(current, instanceId, mutation, settingsPath),
        gateway,
      ),
    withSettingsSnapshot,
    get streamChanges() {
      return materializeChanges(Stream.fromPubSub(changesPubSub));
    },
    get subscribeChanges() {
      return PubSub.subscribe(changesPubSub).pipe(
        Effect.map((subscription) => materializeChanges(Stream.fromSubscription(subscription))),
      );
    },
    subscribeProjectContextPolicies: observeProjectContextPolicies(
      getSettingsFromCache,
      changesPubSub,
    ),
  } satisfies ServerSettingsService["Service"];
});

export const layer = Layer.effect(ServerSettingsService, make).pipe(
  Layer.provide(TeamHostEnrollments.layer),
);
