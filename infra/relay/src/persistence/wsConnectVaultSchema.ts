import { sql } from "drizzle-orm";
import {
  bigint,
  bytea,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { wsConnectUsers } from "./wsConnectAuthSchema.ts";
import { wsConnectTeams } from "./wsConnectTeamSchema.ts";

export const wsVaultKekCanaries = pgTable(
  "ws_vault_kek_canaries",
  {
    kekId: uuid("kek_id").primaryKey(),
    nonce: bytea("nonce").notNull().$type<Uint8Array>(),
    ciphertext: bytea("ciphertext").notNull().$type<Uint8Array>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .default(sql`statement_timestamp()`),
  },
  (table) => [
    check("ws_vault_canary_nonce_length", sql`octet_length(${table.nonce}) = 12`),
    check("ws_vault_canary_ciphertext_length", sql`octet_length(${table.ciphertext}) = 48`),
  ],
);

export const wsVaultState = pgTable(
  "ws_vault_state",
  {
    singleton: smallint("singleton").primaryKey(),
    lifecycle: text("lifecycle").notNull().$type<"unprovisioned" | "ready" | "recovery">(),
    authorityMode: text("authority_mode").notNull().$type<"disabled" | "exception">(),
    activeKekId: uuid("active_kek_id"),
    kekGeneration: bigint("kek_generation", { mode: "bigint" }).notNull(),
    restoreIncarnation: uuid("restore_incarnation").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .default(sql`statement_timestamp()`),
  },
  (table) => [
    foreignKey({
      name: "ws_vault_active_canary_fk",
      columns: [table.activeKekId],
      foreignColumns: [wsVaultKekCanaries.kekId],
    }),
    check("ws_vault_state_singleton", sql`${table.singleton} = 1`),
    check(
      "ws_vault_state_lifecycle",
      sql`${table.lifecycle} IN ('unprovisioned', 'ready', 'recovery')`,
    ),
    check("ws_vault_state_authority", sql`${table.authorityMode} IN ('disabled', 'exception')`),
    check("ws_vault_state_generation", sql`${table.kekGeneration} >= 0`),
    check(
      "ws_vault_state_active_generation",
      sql`(${table.activeKekId} IS NULL) = (${table.kekGeneration} = 0)`,
    ),
    check(
      "ws_vault_state_unprovisioned",
      sql`${table.lifecycle} <> 'unprovisioned' OR
          (${table.authorityMode} = 'disabled' AND ${table.activeKekId} IS NULL)`,
    ),
    check(
      "ws_vault_state_ready",
      sql`${table.lifecycle} <> 'ready' OR ${table.activeKekId} IS NOT NULL`,
    ),
    check(
      "ws_vault_state_recovery",
      sql`${table.lifecycle} <> 'recovery' OR ${table.authorityMode} = 'disabled'`,
    ),
  ],
);

export const wsVaultSpaces = pgTable(
  "ws_vault_spaces",
  {
    spaceId: uuid("space_id").primaryKey().defaultRandom(),
    kind: text("kind").notNull().$type<"private" | "team">(),
    ownerUserId: uuid("owner_user_id")
      .unique()
      .references(() => wsConnectUsers.userId),
    teamId: uuid("team_id")
      .unique()
      .references(() => wsConnectTeams.id),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .default(sql`statement_timestamp()`),
  },
  (table) => [
    check("ws_vault_space_kind", sql`${table.kind} IN ('private', 'team')`),
    check(
      "ws_vault_space_scope",
      sql`(${table.kind} = 'private' AND ${table.ownerUserId} IS NOT NULL AND ${table.teamId} IS NULL)
        OR (${table.kind} = 'team' AND ${table.teamId} IS NOT NULL AND ${table.ownerUserId} IS NULL)`,
    ),
  ],
);

export const wsVaultItemIds = pgTable("ws_vault_item_ids", {
  itemId: uuid("item_id").primaryKey(),
});

export const wsVaultItems = pgTable(
  "ws_vault_items",
  {
    itemId: uuid("item_id")
      .primaryKey()
      .references(() => wsVaultItemIds.itemId),
    spaceId: uuid("space_id")
      .notNull()
      .references(() => wsVaultSpaces.spaceId),
    kind: text("kind")
      .notNull()
      .$type<"password" | "api_key" | "token" | "note" | "mcp_credential">(),
    version: integer("version").notNull(),
    fieldCount: smallint("field_count").notNull(),
    nextFieldOrdinal: bigint("next_field_ordinal", { mode: "bigint" }).notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .default(sql`statement_timestamp()`),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .default(sql`statement_timestamp()`),
    kekId: uuid("kek_id")
      .notNull()
      .references(() => wsVaultKekCanaries.kekId),
    dekNonce: bytea("dek_nonce").notNull().$type<Uint8Array>(),
    wrappedDek: bytea("wrapped_dek").notNull().$type<Uint8Array>(),
    metaNonce: bytea("meta_nonce").notNull().$type<Uint8Array>(),
    metaCiphertext: bytea("meta_ciphertext").notNull().$type<Uint8Array>(),
    valueNonce: bytea("value_nonce").notNull().$type<Uint8Array>(),
    valueCiphertext: bytea("value_ciphertext").notNull().$type<Uint8Array>(),
  },
  (table) => [
    index("ws_vault_items_space_page").on(
      table.spaceId,
      sql`(${table.archivedAt} IS NOT NULL)`,
      table.updatedAt.desc().nullsFirst(),
      table.itemId.desc().nullsFirst(),
    ),
    index("ws_vault_items_kek").on(table.kekId, table.itemId),
    check(
      "ws_vault_item_kind",
      sql`${table.kind} IN ('password', 'api_key', 'token', 'note', 'mcp_credential')`,
    ),
    check("ws_vault_item_version", sql`${table.version} > 0`),
    check("ws_vault_item_field_count", sql`${table.fieldCount} BETWEEN 1 AND 16`),
    check(
      "ws_vault_item_next_ordinal",
      sql`${table.nextFieldOrdinal} BETWEEN 2 AND 9007199254740991`,
    ),
    check("ws_vault_item_dek_nonce_length", sql`octet_length(${table.dekNonce}) = 12`),
    check("ws_vault_item_wrapped_dek_length", sql`octet_length(${table.wrappedDek}) = 48`),
    check("ws_vault_item_meta_nonce_length", sql`octet_length(${table.metaNonce}) = 12`),
    check(
      "ws_vault_item_meta_ciphertext_length",
      sql`octet_length(${table.metaCiphertext}) BETWEEN 17 AND 8208`,
    ),
    check("ws_vault_item_value_nonce_length", sql`octet_length(${table.valueNonce}) = 12`),
    check(
      "ws_vault_item_value_ciphertext_length",
      sql`octet_length(${table.valueCiphertext}) BETWEEN 17 AND 131088`,
    ),
  ],
);

export const wsVaultAccounts = pgTable(
  "ws_vault_accounts",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => wsConnectUsers.userId, { onDelete: "cascade" }),
    admittedIncarnation: uuid("admitted_incarnation"),
    recoveredIncarnation: uuid("recovered_incarnation"),
    authEpoch: bigint("auth_epoch", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [check("ws_vault_account_epoch", sql`${table.authEpoch} > 0`)],
);

export const wsVaultRecoveryReceipts = pgTable(
  "ws_vault_recovery_receipts",
  {
    restoreIncarnation: uuid("restore_incarnation").primaryKey(),
    evidenceDigest: bytea("evidence_digest").notNull().$type<Uint8Array>(),
    kekGeneration: bigint("kek_generation", { mode: "bigint" }).notNull(),
    operatorLabel: text("operator_label").notNull(),
    reconciledAt: timestamp("reconciled_at", { withTimezone: true, mode: "date" })
      .notNull()
      .default(sql`statement_timestamp()`),
  },
  (table) => [
    check("ws_vault_receipt_digest_length", sql`octet_length(${table.evidenceDigest}) = 32`),
    check("ws_vault_receipt_generation", sql`${table.kekGeneration} >= 0`),
    check(
      "ws_vault_receipt_operator_length",
      sql`octet_length(${table.operatorLabel}) BETWEEN 1 AND 64`,
    ),
  ],
);

const auditActions = [
  "create",
  "edit",
  "archive",
  "restore",
  "delete",
  "reveal",
  "admit_account",
  "recover_account",
  "recovery_fence",
  "recovery_reconcile",
  "recovery_exit",
  "key_activate",
  "key_retire",
  "authority_enable",
  "authority_disable",
  "team_recover",
] as const;

export const wsVaultAuditEvents = pgTable(
  "ws_vault_audit_events",
  {
    eventId: bigint("event_id", { mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" })
      .notNull()
      .default(sql`statement_timestamp()`),
    visibility: text("visibility").notNull().$type<"private" | "team" | "installation">(),
    spaceId: uuid("space_id"),
    ownerUserId: uuid("owner_user_id"),
    teamId: uuid("team_id"),
    actorUserId: uuid("actor_user_id"),
    subjectUserId: uuid("subject_user_id"),
    operatorLabel: text("operator_label"),
    action: text("action").notNull().$type<(typeof auditActions)[number]>(),
    itemId: uuid("item_id"),
    version: integer("version"),
  },
  (table) => [
    index("ws_vault_audit_private_page")
      .on(table.ownerUserId, table.spaceId, table.eventId.desc().nullsFirst())
      .where(sql`${table.visibility} = 'private'`),
    index("ws_vault_audit_team_page")
      .on(table.teamId, table.spaceId, table.eventId.desc().nullsFirst())
      .where(sql`${table.visibility} = 'team'`),
    index("ws_vault_audit_install_page")
      .on(table.eventId.desc().nullsFirst())
      .where(sql`${table.visibility} = 'installation'`),
    index("ws_vault_audit_retention").on(table.occurredAt, table.eventId),
    check(
      "ws_vault_audit_visibility",
      sql`${table.visibility} IN ('private', 'team', 'installation')`,
    ),
    check(
      "ws_vault_audit_action",
      sql`${table.action} IN (${sql.raw(auditActions.map((action) => "'" + action + "'").join(", "))})`,
    ),
    check("ws_vault_audit_version", sql`${table.version} > 0`),
    check(
      "ws_vault_audit_operator_length",
      sql`octet_length(${table.operatorLabel}) BETWEEN 1 AND 64`,
    ),
    check(
      "ws_vault_audit_scope",
      sql`(${table.visibility} = 'private' AND ${table.spaceId} IS NOT NULL
          AND ${table.ownerUserId} IS NOT NULL AND ${table.teamId} IS NULL AND ${table.actorUserId} IS NOT NULL)
        OR (${table.visibility} = 'team' AND ${table.spaceId} IS NOT NULL
          AND ${table.ownerUserId} IS NULL AND ${table.teamId} IS NOT NULL AND ${table.actorUserId} IS NOT NULL)
        OR (${table.visibility} = 'installation' AND ${table.spaceId} IS NULL
          AND ${table.ownerUserId} IS NULL AND ${table.itemId} IS NULL
          AND ((${table.action} = 'team_recover' AND ${table.teamId} IS NOT NULL)
            OR (${table.action} <> 'team_recover' AND ${table.teamId} IS NULL)))`,
    ),
    check(
      "ws_vault_audit_item_version",
      sql`(${table.itemId} IS NULL) = (${table.version} IS NULL)`,
    ),
    check(
      "ws_vault_audit_actor",
      sql`(${table.actorUserId} IS NULL) <> (${table.operatorLabel} IS NULL)`,
    ),
    check(
      "ws_vault_audit_subject",
      sql`${table.visibility} = 'installation' OR ${table.subjectUserId} IS NULL`,
    ),
  ],
);
