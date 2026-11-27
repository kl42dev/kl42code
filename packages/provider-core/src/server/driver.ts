// Context tags are runtime singletons; drivers need multiple instances.
import type {
  ActivePromptManagedSkillKind,
  ContextPolicyCapability,
  ProviderConsumeResetCreditOutcome,
  AcpRegistryListSessionsResult,
  AcpRegistryListProvidersResult,
  AcpRegistryOperationError,
  AcpRegistrySetProviderInput,
  OmpConfigOperationError,
  OmpModelRoleScope,
  OmpModelRolesState,
  OmpSettingEntry,
  OmpSettingsState,
  ProviderDriverKind,
  ResolvedProviderInstanceEnvironment,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderCapabilities,
  ServerProviderWorkspaceSnapshot,
  ProviderCapabilityInventory,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type * as ProviderAdapter from "./ProviderAdapter.ts";
import type { ProviderAuthController } from "./auth.ts";
import type {
  DriverContextFilesDeclaration,
  ProviderContextFilesInstanceConfig,
} from "./contextFiles.ts";
import type { ProviderDriverError } from "./errors.ts";
import type { ManagedServerProvider, ProviderSnapshot } from "./snapshot.ts";
import type { ProviderTextGeneration } from "./textGeneration.ts";
import type { ProviderUsageReader } from "./usage.ts";

export interface ProviderDriverMetadata {
  readonly displayName: string;
  /** Defaults to true; false rejects multiple instances of a global resource. */
  readonly supportsMultipleInstances?: boolean;
  readonly hasDefaultInstance?: boolean;
}

export type ProviderWorkspaceSnapshot = ServerProvider &
  Pick<ServerProviderWorkspaceSnapshot, "slashCommandsPending" | "optionDescriptors"> & {
    /** Set only when the directory's catalog differs from the machine snapshot's. */
    readonly workspaceModels?: ServerProviderWorkspaceSnapshot["models"];
    /** The directory's catalog could not be read, so keep the models found before. */
    readonly workspaceModelsPending?: boolean;
    /** A skill list was available, but there was no confirmation that discovery completed. */
    readonly workspaceSkillsUnread?: true;
    /** When a discovery process that can initially return a partial skill list started. */
    readonly workspaceSkillDiscoveryStartedAt?: number;
  };

export interface ProviderManagedSkillRoot {
  readonly directory: string;
  readonly kind: ActivePromptManagedSkillKind;
}

export interface ProviderInstance {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly continuationIdentity: ProviderContinuationIdentity;
  readonly displayName: string | undefined;
  readonly accentColor?: string | undefined;
  readonly enabled: boolean;
  readonly snapshot: ManagedServerProvider;
  readonly snapshotForCwd?: (
    cwd: string,
  ) => Effect.Effect<ProviderWorkspaceSnapshot, ProviderDriverError>;
  /** Use a dedicated machine read when the health snapshot cannot supply a personal skill list. */
  readonly machineSkillDiscovery?:
    | "neutral-directory"
    | (() => Effect.Effect<ProviderWorkspaceSnapshot, ProviderDriverError>);
  /** A machine-only status read can report an authoritative empty skill list. */
  readonly machineSkillsFromStatus?: true;
  readonly capabilityInventoryForCwd?: (cwd: string) => Effect.Effect<ProviderCapabilityInventory>;
  readonly contextFiles?: DriverContextFilesDeclaration;
  readonly contextFilesConfig?: ProviderContextFilesInstanceConfig;
  /**
   * Cwds whose workspace skills may have changed. The registry rescans only cwds already
   * requested. The stream must end when the instance is torn down.
   */
  readonly workspaceRescans?: Stream.Stream<string>;
  /** Native invalidation for the instance's skill lists, without an associated cwd. */
  readonly workspaceSkillChanges?: Stream.Stream<void>;
  readonly refreshModels?: () => Effect.Effect<void, ProviderDriverError>;
  readonly invalidateCaches?: Effect.Effect<void>;
  /**
   * Skill folders outside any checkout that `snapshotForCwd` reads, missing ones included. A skill
   * T3 changes in one of them invalidates this instance's folder catalogs.
   */
  readonly personalSkillRoots?: Effect.Effect<ReadonlyArray<string>>;
  /** Provider-owned plugin or built-in folders, including those reached through another driver. */
  readonly managedSkillRoots?: (
    cwd: string | null,
  ) => Effect.Effect<ReadonlyArray<ProviderManagedSkillRoot>>;
  /** Moves a long-lived service onto a newly updated binary before its version is read back. */
  readonly afterUpdate?: Effect.Effect<void, ProviderDriverError>;
  readonly consumeResetCredit?: (
    creditId: string | undefined,
  ) => Effect.Effect<ProviderConsumeResetCreditOutcome, ProviderDriverError>;
  readonly orchestrationAdapter: ProviderAdapter.ProviderAdapterV2["Service"];
  readonly textGeneration: ProviderTextGeneration;
  readonly auth?: ProviderAuthController;
  readonly acpSessionManagement?: {
    readonly listSessions: (input: {
      readonly cwd: string;
      readonly cursor?: string;
    }) => Effect.Effect<AcpRegistryListSessionsResult, AcpRegistryOperationError>;
    readonly logout: (cwd: string) => Effect.Effect<void, AcpRegistryOperationError>;
    readonly deleteSession: (input: {
      readonly cwd: string;
      readonly sessionId: string;
    }) => Effect.Effect<void, AcpRegistryOperationError>;
    readonly listProviders: (
      cwd: string,
    ) => Effect.Effect<AcpRegistryListProvidersResult, AcpRegistryOperationError>;
    readonly setProvider: (
      input: Omit<AcpRegistrySetProviderInput, "instanceId" | "projectId"> & {
        readonly cwd: string;
      },
    ) => Effect.Effect<void, AcpRegistryOperationError>;
    readonly disableProvider: (input: {
      readonly cwd: string;
      readonly providerId: string;
    }) => Effect.Effect<void, AcpRegistryOperationError>;
  };
  /** OMP's own settings and model roles; `cwd` selects the project layer, undefined means none. */
  readonly ompConfiguration?: {
    readonly getSettings: (
      cwd: string | undefined,
    ) => Effect.Effect<OmpSettingsState, OmpConfigOperationError>;
    /** An absent `value` removes the stored one. */
    readonly setSetting: (input: {
      readonly cwd: string | undefined;
      readonly path: string;
      readonly value?: unknown;
    }) => Effect.Effect<OmpSettingEntry, OmpConfigOperationError>;
    readonly getModelRoles: (
      cwd: string | undefined,
    ) => Effect.Effect<OmpModelRolesState, OmpConfigOperationError>;
    readonly setModelRole: (input: {
      readonly cwd: string | undefined;
      readonly role: string;
      readonly model: string | null;
      readonly scope?: OmpModelRoleScope;
    }) => Effect.Effect<OmpModelRolesState, OmpConfigOperationError>;
  };
}

export interface ProviderContinuationIdentity {
  readonly driverKind: ProviderDriverKind;
  readonly continuationKey: string;
}

export function defaultProviderContinuationIdentity(input: {
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
}): ProviderContinuationIdentity {
  return {
    driverKind: input.driverKind,
    continuationKey: `${input.driverKind}:instance:${input.instanceId}`,
  };
}

export interface ProviderDriverCreateInput<Config> {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string | undefined;
  readonly accentColor?: string | undefined;
  readonly environment: ResolvedProviderInstanceEnvironment;
  readonly enabled: boolean;
  readonly config: Config;
}

/** create calls with different instanceId/config must share no mutable state. */
export interface ProviderDriver<Config, R = never, UsageR = never> {
  readonly driverKind: ProviderDriverKind;
  readonly metadata: ProviderDriverMetadata;
  readonly contextFiles?: DriverContextFilesDeclaration;
  // Codec keeps DecodingServices = never; Schema would widen it through AnyProviderDriver.
  readonly configSchema: Schema.Codec<Config, unknown>;
  readonly defaultConfig: () => Config;
  /** Static declarations only. Config is absent when the registry cannot resolve it. */
  readonly getStaticCapabilities?: (config: Config | undefined) => ServerProviderCapabilities;
  /** Qualifies or narrows a version-gated thread policy using cached instance evidence. */
  readonly assessNativeThreadContextPolicy?: (input: {
    readonly snapshot: ProviderSnapshot;
    readonly declaration: Exclude<ContextPolicyCapability, { mode: "none" }>;
  }) => typeof input.declaration | undefined;
  /** Failures become unavailable snapshots; never throw defects. */
  readonly create: (
    input: ProviderDriverCreateInput<Config>,
  ) => Effect.Effect<ProviderInstance, ProviderDriverError, R | Scope.Scope>;
  readonly usage?: ProviderUsageReader<Config, UsageR>;
}

export type AnyProviderDriver<R = never, UsageR = unknown> = ProviderDriver<any, R, UsageR>;

export type ProviderUsageReaderEnv<Driver> =
  Driver extends ProviderDriver<any, any, infer UsageR> ? UsageR : never;
