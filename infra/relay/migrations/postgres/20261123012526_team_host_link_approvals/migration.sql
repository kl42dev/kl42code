CREATE TABLE "ws_team_host_link_challenges" (
	"enrollment_id" text,
	"team_id" uuid,
	"team_name" text NOT NULL,
	"initiating_account_id" uuid NOT NULL,
	"challenge_id" text NOT NULL,
	"approval_id" text NOT NULL,
	"issued_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"profile" text NOT NULL,
	CONSTRAINT "ws_team_host_link_challenges_pkey" PRIMARY KEY("enrollment_id","team_id"),
	CONSTRAINT "ws_team_host_link_challenge_lifetime" CHECK ("expires_at" - "issued_at" BETWEEN 1 AND 300),
	CONSTRAINT "ws_team_host_link_challenge_profile" CHECK ("profile" IN ('viewer', 'trusted-operator'))
);
--> statement-breakpoint
ALTER TABLE "ws_team_host_enrollment_teams" ADD COLUMN "approval_profile" text;--> statement-breakpoint
CREATE INDEX "ws_team_host_link_challenges_team" ON "ws_team_host_link_challenges" ("team_id");--> statement-breakpoint
ALTER TABLE "ws_team_host_link_challenges" ADD CONSTRAINT "ws_team_host_link_challenges_CUgPh4ABY16h_fkey" FOREIGN KEY ("enrollment_id") REFERENCES "ws_team_host_enrollments"("enrollment_id");--> statement-breakpoint
ALTER TABLE "ws_team_host_link_challenges" ADD CONSTRAINT "ws_team_host_link_challenges_team_id_ws_connect_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "ws_connect_teams"("id");--> statement-breakpoint
ALTER TABLE "ws_team_host_enrollment_teams" ADD CONSTRAINT "ws_team_host_link_profile" CHECK ("approval_profile" IS NULL OR ("approval_id" IS NOT NULL
        AND "approval_profile" IN ('viewer', 'trusted-operator')));