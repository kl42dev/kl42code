CREATE TABLE "ws_team_host_enrollments" (
	"enrollment_id" text PRIMARY KEY,
	"environment_id" text NOT NULL,
	"revision" integer NOT NULL,
	"current" boolean NOT NULL,
	"status" text NOT NULL,
	"initiating_account_id" text NOT NULL,
	"challenge_id" text NOT NULL,
	"challenge_issued_at" bigint NOT NULL,
	"challenge_expires_at" bigint NOT NULL,
	"relay_issuer" text NOT NULL,
	"relay_key_thumbprint" text NOT NULL,
	"enrollment" jsonb,
	"acceptance_digest" text,
	CONSTRAINT "ws_team_host_enrollment_revision" CHECK ("revision" > 0),
	CONSTRAINT "ws_team_host_enrollment_status" CHECK ("status" IN ('pending', 'active', 'disabled')
        AND ("current" OR "status" = 'disabled')
        AND ("status" <> 'active' OR "enrollment" IS NOT NULL)
        AND ("status" <> 'pending' OR "enrollment" IS NULL)
        AND (("enrollment" IS NULL) = ("acceptance_digest" IS NULL))),
	CONSTRAINT "ws_team_host_challenge_lifetime" CHECK ("challenge_expires_at" - "challenge_issued_at" BETWEEN 1 AND 300)
);
--> statement-breakpoint
CREATE TABLE "ws_team_host_grants" (
	"enrollment_id" text,
	"account_id" text,
	"grant_id" text NOT NULL UNIQUE,
	"version" integer NOT NULL,
	"enabled" boolean NOT NULL,
	"profile" text NOT NULL,
	CONSTRAINT "ws_team_host_grants_pkey" PRIMARY KEY("enrollment_id","account_id"),
	CONSTRAINT "ws_team_host_grant_version" CHECK ("version" > 0),
	CONSTRAINT "ws_team_host_grant_profile" CHECK ("profile" IN ('viewer', 'trusted-operator'))
);
--> statement-breakpoint
CREATE TABLE "ws_team_host_team" (
	"singleton" boolean PRIMARY KEY DEFAULT true,
	"team_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	CONSTRAINT "ws_team_host_team_singleton" CHECK ("singleton")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ws_team_host_current_environment" ON "ws_team_host_enrollments" ("environment_id") WHERE "current";--> statement-breakpoint
CREATE INDEX "ws_team_host_enabled_grants_by_account" ON "ws_team_host_grants" ("account_id") WHERE "enabled";--> statement-breakpoint
ALTER TABLE "ws_team_host_grants" ADD CONSTRAINT "ws_team_host_grants_zEMVIaMnkwK1_fkey" FOREIGN KEY ("enrollment_id") REFERENCES "ws_team_host_enrollments"("enrollment_id");
--> statement-breakpoint
INSERT INTO "ws_team_host_team" DEFAULT VALUES;
