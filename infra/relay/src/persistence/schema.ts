import type {
  ConnectRegistryGitReference,
  ConnectRegistryPlacementKind,
  ConnectRegistryPlacementObservation,
} from "@t3tools/contracts/connectRegistry";
import type { LibrarySelectionEntry } from "@t3tools/contracts/library";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
  RelayManagedEndpointOrigin,
} from "@t3tools/contracts/relay";
import {
  bigint,
  boolean,
  bytea,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export { wsConnectInvitations, wsConnectSessions, wsConnectUsers } from "./wsConnectAuthSchema.ts";
export { wsConnectAuditEvents } from "./wsConnectAuditSchema.ts";
export { wsConnectTeamMembers, wsConnectTeams } from "./wsConnectTeamSchema.ts";
export {
  wsVaultAccounts,
  wsVaultAuditEvents,
  wsVaultItemIds,
  wsVaultItems,
  wsVaultKekCanaries,
  wsVaultRecoveryReceipts,
  wsVaultSpaces,
  wsVaultState,
} from "./wsConnectVaultSchema.ts";
export { wsPersonalHostEnrollments } from "./wsPersonalHostSchema.ts";

export const relayMobileDevices = pgTable(
  "relay_mobile_devices",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    deviceId: varchar("device_id", { length: 255 }).notNull(),
    label: text("label").notNull().default("iOS device"),
    platform: varchar("platform", { length: 16 }).notNull().$type<"ios" | "android">(),
    iosMajorVersion: integer("ios_major_version"),
    androidApiLevel: integer("android_api_level"),
    appVersion: varchar("app_version", { length: 64 }),
    bundleId: varchar("bundle_id", { length: 255 }),
    apsEnvironment: varchar("aps_environment", { length: 16 }).$type<"sandbox" | "production">(),
    pushToken: text("push_token"),
    pushToStartToken: text("push_to_start_token"),
    preferencesJson: jsonb("preferences_json").notNull().$type<RelayAgentAwarenessPreferences>(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceId] }),
    uniqueIndex("idx_relay_mobile_devices_push_token").on(table.pushToken),
    uniqueIndex("idx_relay_mobile_devices_push_to_start_token").on(table.pushToStartToken),
  ],
);

export const relayLiveActivities = pgTable(
  "relay_live_activities",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    deviceId: varchar("device_id", { length: 255 }).notNull(),
    activityPushToken: text("activity_push_token"),
    remoteStartQueuedAt: varchar("remote_start_queued_at", { length: 64 }),
    remoteStartedAt: varchar("remote_started_at", { length: 64 }),
    endedAt: varchar("ended_at", { length: 64 }),
    lastAggregateJson: jsonb("last_aggregate_json").$type<RelayAgentActivityAggregateState>(),
    lastLiveActivityDeliveryAt: varchar("last_live_activity_delivery_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceId] }),
    uniqueIndex("idx_relay_live_activities_activity_push_token").on(table.activityPushToken),
  ],
);

export const relayEnvironmentLinks = pgTable(
  "relay_environment_links",
  {
    userId: varchar("user_id", { length: 191 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentLabel: text("environment_label").notNull().default("T3 Environment"),
    environmentPublicKey: text("environment_public_key").notNull(),
    endpointHttpBaseUrl: text("endpoint_http_base_url").notNull(),
    endpointWsBaseUrl: text("endpoint_ws_base_url").notNull(),
    endpointProviderKind: varchar("endpoint_provider_kind", { length: 32 }).notNull(),
    notificationsEnabled: boolean("notifications_enabled").notNull().default(true),
    liveActivitiesEnabled: boolean("live_activities_enabled").notNull().default(true),
    managedTunnelsEnabled: boolean("managed_tunnels_enabled").notNull().default(false),
    holdWebhooksWhileOffline: boolean("hold_webhooks_while_offline").notNull().default(false),
    createdByDeviceId: varchar("created_by_device_id", { length: 191 }),
    revokedAt: varchar("revoked_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.environmentId] }),
    index("idx_relay_environment_links_environment").on(table.environmentId, table.revokedAt),
  ],
);

export const relayManagedEndpointAllocations = pgTable(
  "relay_managed_endpoint_allocations",
  {
    userId: varchar("user_id", { length: 191 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    hostname: text("hostname").notNull(),
    tunnelId: varchar("tunnel_id", { length: 191 }),
    tunnelName: text("tunnel_name").notNull(),
    dnsRecordId: varchar("dns_record_id", { length: 191 }),
    readyAt: varchar("ready_at", { length: 64 }),
    recoveryEnabledAt: varchar("recovery_enabled_at", { length: 64 }),
    recoveryEnvironmentPublicKey: text("recovery_environment_public_key"),
    tunnelReleasedAt: varchar("tunnel_released_at", { length: 64 }),
    origin: jsonb("origin").$type<RelayManagedEndpointOrigin>(),
    generation: integer("generation").notNull().default(0),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.environmentId] }),
    uniqueIndex("idx_relay_managed_endpoint_allocations_hostname").on(table.hostname),
    uniqueIndex("idx_relay_managed_endpoint_allocations_tunnel_name").on(table.tunnelName),
  ],
);

// One row per upstream API whose rate limit is shared by every Worker
// isolate, so a 429 seen by one isolate pauses the rest.
export const relayUpstreamApiPauses = pgTable("relay_upstream_api_pauses", {
  api: varchar("api", { length: 64 }).primaryKey(),
  pausedUntilMs: bigint("paused_until_ms", { mode: "number" }).notNull(),
});

export const relayManagedTunnelLimits = pgTable("relay_managed_tunnel_limits", {
  userId: varchar("user_id", { length: 191 }).primaryKey(),
  maxTunnels: integer("max_tunnels").notNull(),
  createdAt: varchar("created_at", { length: 64 }).notNull(),
  updatedAt: varchar("updated_at", { length: 64 }).notNull(),
});

export const relayEnvironmentCredentials = pgTable(
  "relay_environment_credentials",
  {
    credentialId: varchar("credential_id", { length: 64 }).primaryKey(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    credentialHash: varchar("credential_hash", { length: 191 }).notNull(),
    revokedAt: varchar("revoked_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_relay_environment_credentials_hash").on(table.credentialHash),
    index("idx_relay_environment_credentials_environment_key").on(
      table.environmentId,
      table.environmentPublicKey,
      table.revokedAt,
    ),
  ],
);

export const relayAgentActivityRows = pgTable(
  "relay_agent_activity_rows",
  {
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    threadId: varchar("thread_id", { length: 512 }).notNull(),
    stateJson: jsonb("state_json").notNull().$type<RelayAgentActivityState>(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.environmentId, table.environmentPublicKey, table.threadId] }),
  ],
);

export const relayDeliveryAttempts = pgTable(
  "relay_delivery_attempts",
  {
    id: varchar("id", { length: 36 }).primaryKey(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    userId: varchar("user_id", { length: 255 }),
    environmentId: varchar("environment_id", { length: 191 }),
    threadId: varchar("thread_id", { length: 512 }),
    deviceId: varchar("device_id", { length: 255 }),
    kind: varchar("kind", { length: 64 }).notNull(),
    sourceJobId: varchar("source_job_id", { length: 64 }),
    tokenSuffix: varchar("token_suffix", { length: 16 }),
    apnsStatus: integer("apns_status"),
    apnsReason: text("apns_reason"),
    apnsId: varchar("apns_id", { length: 128 }),
    transportError: text("transport_error"),
  },
  (table) => [
    index("idx_relay_delivery_attempts_created").on(table.createdAt),
    uniqueIndex("idx_relay_delivery_attempts_source_job").on(table.sourceJobId),
  ],
);

export const relayDpopProofs = pgTable(
  "relay_dpop_proofs",
  {
    thumbprint: varchar("thumbprint", { length: 128 }).notNull(),
    jti: varchar("jti", { length: 255 }).notNull(),
    iat: integer("iat").notNull(),
    expiresAt: varchar("expires_at", { length: 64 }).notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
  },
  (table) => [
    // No index on expires_at: pruning a few minutes of proofs is cheaper as a scan than
    // maintaining a second index on every request's insert.
    primaryKey({ columns: [table.thumbprint, table.jti] }),
  ],
);

// Connect WS registry. Each key starts with the authorized registry namespace.
export const relayRegistryRevisions = pgTable(
  "relay_registry_revisions",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    packageId: varchar("package_id", { length: 128 }).notNull(),
    revisionId: varchar("revision_id", { length: 71 }).notNull(),
    version: text("version"),
    name: text("name"),
    fileCount: integer("file_count").notNull(),
    totalBytes: integer("total_bytes").notNull(),
    sourceEnvironmentId: varchar("source_environment_id", { length: 191 }),
    publishedAt: varchar("published_at", { length: 64 }).notNull(),
    publisherUserId: uuid("publisher_user_id"),
    publisherUsername: varchar("publisher_username", { length: 64 }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.packageId, table.revisionId] }),
    index("idx_relay_registry_revisions_published").on(
      table.userId,
      table.packageId,
      table.publishedAt,
    ),
  ],
);

export const relayRegistryRevisionFiles = pgTable(
  "relay_registry_revision_files",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    packageId: varchar("package_id", { length: 128 }).notNull(),
    revisionId: varchar("revision_id", { length: 71 }).notNull(),
    path: varchar("path", { length: 1024 }).notNull(),
    size: integer("size").notNull(),
    executable: boolean("executable").notNull(),
    sha256: varchar("sha256", { length: 71 }).notNull(),
    content: bytea("content").notNull().$type<Uint8Array>(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.packageId, table.revisionId, table.path] }),
  ],
);

// One clock per account issues every project and placement revision, so a record removed and
// created again never repeats a revision a delayed compare-and-set could still carry.
export const relayRegistryAccounts = pgTable("relay_registry_accounts", {
  userId: varchar("user_id", { length: 255 }).primaryKey(),
  revisionClock: integer("revision_clock").notNull(),
});

export const relayRegistryProjects = pgTable(
  "relay_registry_projects",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    projectId: varchar("project_id", { length: 128 }).notNull(),
    name: text("name").notNull(),
    gitReference: jsonb("git_reference").$type<ConnectRegistryGitReference>(),
    desiredSelection: jsonb("desired_selection")
      .notNull()
      .$type<ReadonlyArray<LibrarySelectionEntry>>(),
    revision: integer("revision").notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.projectId] })],
);

export const relayRegistryPlacements = pgTable(
  "relay_registry_placements",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    projectId: varchar("project_id", { length: 128 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    localProjectId: varchar("local_project_id", { length: 255 }).notNull(),
    kind: varchar("kind", { length: 16 }).notNull().$type<ConnectRegistryPlacementKind>(),
    observation: jsonb("observation").$type<ConnectRegistryPlacementObservation>(),
    revision: integer("revision").notNull(),
    linkedAt: varchar("linked_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.projectId, table.environmentId, table.localProjectId],
    }),
  ],
);

export {
  wsTeamHostEnrollments,
  wsTeamHostEnrollmentTeams,
  wsTeamHostGrants,
  wsTeamHostLinkChallenges,
} from "./wsTeamHostSchema.ts";
