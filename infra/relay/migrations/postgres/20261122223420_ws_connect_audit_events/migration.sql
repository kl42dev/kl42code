CREATE TABLE "ws_connect_audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"occurred_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	"actor_id" uuid,
	"actor_name" text NOT NULL,
	"action" text NOT NULL,
	"team_id" uuid,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"details" jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "ws_connect_audit_occurred_at" ON "ws_connect_audit_events" ("occurred_at","id");--> statement-breakpoint
CREATE INDEX "ws_connect_audit_team_occurred_at" ON "ws_connect_audit_events" ("team_id","occurred_at","id");