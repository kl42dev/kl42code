CREATE TABLE "ws_vault_accounts" (
	"user_id" uuid PRIMARY KEY,
	"admitted_incarnation" uuid,
	"recovered_incarnation" uuid,
	"auth_epoch" bigint DEFAULT 1 NOT NULL,
	CONSTRAINT "ws_vault_account_epoch" CHECK ("auth_epoch" > 0)
);
--> statement-breakpoint
CREATE TABLE "ws_vault_audit_events" (
	"event_id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ws_vault_audit_events_event_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"occurred_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	"visibility" text NOT NULL,
	"space_id" uuid,
	"owner_user_id" uuid,
	"team_id" uuid,
	"actor_user_id" uuid,
	"subject_user_id" uuid,
	"operator_label" text,
	"action" text NOT NULL,
	"item_id" uuid,
	"version" integer,
	CONSTRAINT "ws_vault_audit_visibility" CHECK ("visibility" IN ('private', 'team', 'installation')),
	CONSTRAINT "ws_vault_audit_action" CHECK ("action" IN ('create', 'edit', 'archive', 'restore', 'delete', 'reveal', 'admit_account', 'recover_account', 'recovery_fence', 'recovery_reconcile', 'recovery_exit', 'key_activate', 'key_retire', 'authority_enable', 'authority_disable', 'team_recover')),
	CONSTRAINT "ws_vault_audit_version" CHECK ("version" > 0),
	CONSTRAINT "ws_vault_audit_operator_length" CHECK (octet_length("operator_label") BETWEEN 1 AND 64),
	CONSTRAINT "ws_vault_audit_scope" CHECK (("visibility" = 'private' AND "space_id" IS NOT NULL
          AND "owner_user_id" IS NOT NULL AND "team_id" IS NULL AND "actor_user_id" IS NOT NULL)
        OR ("visibility" = 'team' AND "space_id" IS NOT NULL
          AND "owner_user_id" IS NULL AND "team_id" IS NOT NULL AND "actor_user_id" IS NOT NULL)
        OR ("visibility" = 'installation' AND "space_id" IS NULL
          AND "owner_user_id" IS NULL AND "item_id" IS NULL
          AND (("action" = 'team_recover' AND "team_id" IS NOT NULL)
            OR ("action" <> 'team_recover' AND "team_id" IS NULL)))),
	CONSTRAINT "ws_vault_audit_item_version" CHECK (("item_id" IS NULL) = ("version" IS NULL)),
	CONSTRAINT "ws_vault_audit_actor" CHECK (("actor_user_id" IS NULL) <> ("operator_label" IS NULL)),
	CONSTRAINT "ws_vault_audit_subject" CHECK ("visibility" = 'installation' OR "subject_user_id" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "ws_vault_item_ids" (
	"item_id" uuid PRIMARY KEY
);
--> statement-breakpoint
CREATE TABLE "ws_vault_items" (
	"item_id" uuid PRIMARY KEY,
	"space_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"version" integer NOT NULL,
	"field_count" smallint NOT NULL,
	"next_field_ordinal" bigint NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	"kek_id" uuid NOT NULL,
	"dek_nonce" bytea NOT NULL,
	"wrapped_dek" bytea NOT NULL,
	"meta_nonce" bytea NOT NULL,
	"meta_ciphertext" bytea NOT NULL,
	"value_nonce" bytea NOT NULL,
	"value_ciphertext" bytea NOT NULL,
	CONSTRAINT "ws_vault_item_kind" CHECK ("kind" IN ('password', 'api_key', 'token', 'note', 'mcp_credential')),
	CONSTRAINT "ws_vault_item_version" CHECK ("version" > 0),
	CONSTRAINT "ws_vault_item_field_count" CHECK ("field_count" BETWEEN 1 AND 16),
	CONSTRAINT "ws_vault_item_next_ordinal" CHECK ("next_field_ordinal" BETWEEN 2 AND 9007199254740991),
	CONSTRAINT "ws_vault_item_dek_nonce_length" CHECK (octet_length("dek_nonce") = 12),
	CONSTRAINT "ws_vault_item_wrapped_dek_length" CHECK (octet_length("wrapped_dek") = 48),
	CONSTRAINT "ws_vault_item_meta_nonce_length" CHECK (octet_length("meta_nonce") = 12),
	CONSTRAINT "ws_vault_item_meta_ciphertext_length" CHECK (octet_length("meta_ciphertext") BETWEEN 17 AND 8208),
	CONSTRAINT "ws_vault_item_value_nonce_length" CHECK (octet_length("value_nonce") = 12),
	CONSTRAINT "ws_vault_item_value_ciphertext_length" CHECK (octet_length("value_ciphertext") BETWEEN 17 AND 131088)
);
--> statement-breakpoint
CREATE TABLE "ws_vault_kek_canaries" (
	"kek_id" uuid PRIMARY KEY,
	"nonce" bytea NOT NULL,
	"ciphertext" bytea NOT NULL,
	"created_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	CONSTRAINT "ws_vault_canary_nonce_length" CHECK (octet_length("nonce") = 12),
	CONSTRAINT "ws_vault_canary_ciphertext_length" CHECK (octet_length("ciphertext") = 48)
);
--> statement-breakpoint
CREATE TABLE "ws_vault_recovery_receipts" (
	"restore_incarnation" uuid PRIMARY KEY,
	"evidence_digest" bytea NOT NULL,
	"kek_generation" bigint NOT NULL,
	"operator_label" text NOT NULL,
	"reconciled_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	CONSTRAINT "ws_vault_receipt_digest_length" CHECK (octet_length("evidence_digest") = 32),
	CONSTRAINT "ws_vault_receipt_generation" CHECK ("kek_generation" >= 0),
	CONSTRAINT "ws_vault_receipt_operator_length" CHECK (octet_length("operator_label") BETWEEN 1 AND 64)
);
--> statement-breakpoint
CREATE TABLE "ws_vault_spaces" (
	"space_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"kind" text NOT NULL,
	"owner_user_id" uuid UNIQUE,
	"team_id" uuid UNIQUE,
	"created_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	CONSTRAINT "ws_vault_space_kind" CHECK ("kind" IN ('private', 'team')),
	CONSTRAINT "ws_vault_space_scope" CHECK (("kind" = 'private' AND "owner_user_id" IS NOT NULL AND "team_id" IS NULL)
        OR ("kind" = 'team' AND "team_id" IS NOT NULL AND "owner_user_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "ws_vault_state" (
	"singleton" smallint PRIMARY KEY,
	"lifecycle" text NOT NULL,
	"authority_mode" text NOT NULL,
	"active_kek_id" uuid,
	"kek_generation" bigint NOT NULL,
	"restore_incarnation" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	CONSTRAINT "ws_vault_state_singleton" CHECK ("singleton" = 1),
	CONSTRAINT "ws_vault_state_lifecycle" CHECK ("lifecycle" IN ('unprovisioned', 'ready', 'recovery')),
	CONSTRAINT "ws_vault_state_authority" CHECK ("authority_mode" IN ('disabled', 'exception')),
	CONSTRAINT "ws_vault_state_generation" CHECK ("kek_generation" >= 0),
	CONSTRAINT "ws_vault_state_active_generation" CHECK (("active_kek_id" IS NULL) = ("kek_generation" = 0)),
	CONSTRAINT "ws_vault_state_unprovisioned" CHECK ("lifecycle" <> 'unprovisioned' OR
          ("authority_mode" = 'disabled' AND "active_kek_id" IS NULL)),
	CONSTRAINT "ws_vault_state_ready" CHECK ("lifecycle" <> 'ready' OR "active_kek_id" IS NOT NULL),
	CONSTRAINT "ws_vault_state_recovery" CHECK ("lifecycle" <> 'recovery' OR "authority_mode" = 'disabled')
);
--> statement-breakpoint
CREATE INDEX "ws_vault_audit_private_page" ON "ws_vault_audit_events" ("owner_user_id","space_id","event_id" DESC) WHERE "visibility" = 'private';
--> statement-breakpoint
CREATE INDEX "ws_vault_audit_team_page" ON "ws_vault_audit_events" ("team_id","space_id","event_id" DESC) WHERE "visibility" = 'team';
--> statement-breakpoint
CREATE INDEX "ws_vault_audit_install_page" ON "ws_vault_audit_events" ("event_id" DESC) WHERE "visibility" = 'installation';
--> statement-breakpoint
CREATE INDEX "ws_vault_audit_retention" ON "ws_vault_audit_events" ("occurred_at","event_id");
--> statement-breakpoint
CREATE INDEX "ws_vault_items_space_page" ON "ws_vault_items" ("space_id",("archived_at" IS NOT NULL),"updated_at" DESC,"item_id" DESC);
--> statement-breakpoint
CREATE INDEX "ws_vault_items_kek" ON "ws_vault_items" ("kek_id","item_id");
--> statement-breakpoint
ALTER TABLE "ws_vault_accounts" ADD CONSTRAINT "ws_vault_accounts_user_id_ws_connect_users_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "ws_connect_users"("user_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "ws_vault_items" ADD CONSTRAINT "ws_vault_items_item_id_ws_vault_item_ids_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "ws_vault_item_ids"("item_id");
--> statement-breakpoint
ALTER TABLE "ws_vault_items" ADD CONSTRAINT "ws_vault_items_space_id_ws_vault_spaces_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "ws_vault_spaces"("space_id");
--> statement-breakpoint
ALTER TABLE "ws_vault_items" ADD CONSTRAINT "ws_vault_items_kek_id_ws_vault_kek_canaries_kek_id_fkey" FOREIGN KEY ("kek_id") REFERENCES "ws_vault_kek_canaries"("kek_id");
--> statement-breakpoint
ALTER TABLE "ws_vault_spaces" ADD CONSTRAINT "ws_vault_spaces_owner_user_id_ws_connect_users_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "ws_connect_users"("user_id");
--> statement-breakpoint
ALTER TABLE "ws_vault_spaces" ADD CONSTRAINT "ws_vault_spaces_team_id_ws_connect_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "ws_connect_teams"("id");
--> statement-breakpoint
ALTER TABLE "ws_vault_state" ADD CONSTRAINT "ws_vault_active_canary_fk" FOREIGN KEY ("active_kek_id") REFERENCES "ws_vault_kek_canaries"("kek_id");
--> statement-breakpoint
INSERT INTO "ws_vault_state"
  ("singleton", "lifecycle", "authority_mode", "active_kek_id", "kek_generation", "restore_incarnation")
VALUES (1, 'unprovisioned', 'disabled', NULL, 0, gen_random_uuid());
