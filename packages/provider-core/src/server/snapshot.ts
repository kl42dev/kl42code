import type {
  ProviderUsageLimitsUpdate,
  ServerProvider,
  ServerSettingsError,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type { ProviderMaintenanceCapabilities } from "./maintenance.ts";

/** authLabel names the plan, for drivers whose usage report carries it. */
export type ProviderUsageLimitsReport = ProviderUsageLimitsUpdate & {
  readonly checkedAt: string;
  readonly authLabel?: string;
  /** A full reading replaces sparse windows and clears a previous probe failure. */
  readonly complete?: boolean;
};

/** Server-only effective route facts used to qualify native context policy. */
export interface ProviderContextPolicyRoute {
  /** Normalized `scheme://host[:port][/path]` without userinfo/query/hash; null when invalid or carrying extra URL components. */
  readonly normalizedEndpoint: string | null;
  /** Backend selector reported by the CLI probe (e.g. `firstParty`, `bedrock`, `vertex`, `foundry`, `anthropicAws`, `anthropicGoogleCloud`, `mantle`, `gateway`). */
  readonly apiProvider?: string | undefined;
  /** True when effective settings or environment enable a non-first-party backend (Bedrock, Vertex, Foundry, Anthropic AWS, Anthropic Google Cloud, Mantle, Gateway). */
  readonly usesCloudBackendEnv: boolean;
  /** Workspace cwd whose settings produced this route evidence (undefined for machine-level probes). */
  readonly cwd?: string | undefined;
  /** Digest of the `--settings` payload evaluated with this route evidence, when present. */
  readonly launchSettingsDigest?: string | undefined;
}

/** Driver-only status that distinguishes a failed read from a successfully empty skill list. */
export type ProviderSnapshot = ServerProvider & {
  readonly skillsUnread?: true;
  /** A readiness check published before its background skill discovery finished. */
  readonly skillsPending?: true;
  /** Server-only effective route facts for qualifying native context policy. */
  readonly contextPolicyRoute?: ProviderContextPolicyRoute;
};

export interface ManagedServerProvider {
  /** Cached; pass { fresh: true } before executing updates. */
  readonly resolveMaintenance: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<ProviderMaintenanceCapabilities>;
  readonly getSnapshot: Effect.Effect<ProviderSnapshot>;
  /** True while getSnapshot still returns the placeholder from before the first completed check. */
  readonly isAwaitingFirstCheck?: Effect.Effect<boolean>;
  readonly ensureFirstCheck?: Effect.Effect<ProviderSnapshot, ServerSettingsError>;
  readonly refresh: Effect.Effect<ProviderSnapshot>;
  readonly refreshUsage?: Effect.Effect<void, ServerSettingsError>;
  readonly streamChanges: Stream.Stream<ProviderSnapshot>;
  /** Merge windows by ID and set any authLabel; an update with no window leaves the snapshot untouched. */
  readonly applyUsageLimits: (update: ProviderUsageLimitsReport) => Effect.Effect<void>;
}
