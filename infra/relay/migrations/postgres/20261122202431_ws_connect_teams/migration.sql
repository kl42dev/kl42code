CREATE TABLE "ws_connect_teams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"name" text NOT NULL,
	"archived_at" timestamp with time zone,
	"legacy_default" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ws_connect_teams_legacy_default" ON "ws_connect_teams" ("legacy_default") WHERE "legacy_default";
--> statement-breakpoint
INSERT INTO "ws_connect_teams" ("id", "name", "legacy_default")
VALUES ((SELECT "team_id" FROM "ws_team_host_team"), 'Team', true);
--> statement-breakpoint
-- Exclude writes between the collision check and the rekey.
LOCK TABLE "relay_registry_accounts", "relay_registry_placements", "relay_registry_projects",
	"relay_registry_revision_files", "relay_registry_revisions" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
DECLARE
	destination text := (SELECT 'ws-connect:team:' || "id"::text FROM "ws_connect_teams" WHERE "legacy_default");
BEGIN
	IF EXISTS (SELECT 1 FROM "relay_registry_accounts" WHERE "user_id" = destination)
		OR EXISTS (SELECT 1 FROM "relay_registry_placements" WHERE "user_id" = destination)
		OR EXISTS (SELECT 1 FROM "relay_registry_projects" WHERE "user_id" = destination)
		OR EXISTS (SELECT 1 FROM "relay_registry_revision_files" WHERE "user_id" = destination)
		OR EXISTS (SELECT 1 FROM "relay_registry_revisions" WHERE "user_id" = destination)
	THEN
		RAISE EXCEPTION 'WS Connect legacy team registry destination is already in use'
			USING ERRCODE = 'unique_violation';
	END IF;
END $$;
--> statement-breakpoint
UPDATE "relay_registry_revisions"
SET "user_id" = (SELECT 'ws-connect:team:' || "id"::text FROM "ws_connect_teams" WHERE "legacy_default")
WHERE "user_id" = 'ws-connect:team';
--> statement-breakpoint
UPDATE "relay_registry_revision_files"
SET "user_id" = (SELECT 'ws-connect:team:' || "id"::text FROM "ws_connect_teams" WHERE "legacy_default")
WHERE "user_id" = 'ws-connect:team';
--> statement-breakpoint
UPDATE "relay_registry_accounts"
SET "user_id" = (SELECT 'ws-connect:team:' || "id"::text FROM "ws_connect_teams" WHERE "legacy_default")
WHERE "user_id" = 'ws-connect:team';
--> statement-breakpoint
UPDATE "relay_registry_projects"
SET "user_id" = (SELECT 'ws-connect:team:' || "id"::text FROM "ws_connect_teams" WHERE "legacy_default")
WHERE "user_id" = 'ws-connect:team';
--> statement-breakpoint
UPDATE "relay_registry_placements"
SET "user_id" = (SELECT 'ws-connect:team:' || "id"::text FROM "ws_connect_teams" WHERE "legacy_default")
WHERE "user_id" = 'ws-connect:team';
--> statement-breakpoint
CREATE TABLE "ws_connect_team_members" (
	"team_id" uuid,
	"user_id" uuid,
	"role" text NOT NULL,
	CONSTRAINT "ws_connect_team_members_pkey" PRIMARY KEY("team_id","user_id"),
	CONSTRAINT "ws_connect_team_members_role" CHECK ("role" IN ('admin', 'member'))
);
--> statement-breakpoint
ALTER TABLE "ws_connect_users" ADD COLUMN "legacy_team_join_on_enable" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
INSERT INTO "ws_connect_team_members" ("team_id", "user_id", "role")
SELECT teams."id", users."user_id", users."role"
FROM "ws_connect_teams" AS teams CROSS JOIN "ws_connect_users" AS users
WHERE teams."legacy_default" AND users."enabled";
--> statement-breakpoint
UPDATE "ws_connect_users" SET "legacy_team_join_on_enable" = true WHERE NOT "enabled";
--> statement-breakpoint
CREATE INDEX "ws_connect_team_members_user" ON "ws_connect_team_members" ("user_id");
--> statement-breakpoint
ALTER TABLE "ws_connect_team_members" ADD CONSTRAINT "ws_connect_team_members_team_id_ws_connect_teams_id_fkey"
	FOREIGN KEY ("team_id") REFERENCES "ws_connect_teams"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "ws_connect_team_members" ADD CONSTRAINT "ws_connect_team_members_user_id_ws_connect_users_user_id_fkey"
	FOREIGN KEY ("user_id") REFERENCES "ws_connect_users"("user_id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "ws_team_host_enrollments" ADD COLUMN "anchor_team_id" uuid;
--> statement-breakpoint
UPDATE "ws_team_host_enrollments"
SET "anchor_team_id" = (SELECT "id" FROM "ws_connect_teams" WHERE "legacy_default");
--> statement-breakpoint
ALTER TABLE "ws_team_host_enrollments" ALTER COLUMN "anchor_team_id" SET NOT NULL;
--> statement-breakpoint
CREATE INDEX "ws_team_host_enrollments_anchor_team" ON "ws_team_host_enrollments" ("anchor_team_id");
--> statement-breakpoint
ALTER TABLE "ws_team_host_enrollments" ADD CONSTRAINT "ws_team_host_enrollments_w8puL2aJxiiQ_fkey"
	FOREIGN KEY ("anchor_team_id") REFERENCES "ws_connect_teams"("id");
--> statement-breakpoint
CREATE TABLE "ws_team_host_enrollment_teams" (
	"enrollment_id" text,
	"team_id" uuid,
	"approval_id" text,
	CONSTRAINT "ws_team_host_enrollment_teams_pkey" PRIMARY KEY("enrollment_id","team_id")
);
--> statement-breakpoint
INSERT INTO "ws_team_host_enrollment_teams" ("enrollment_id", "team_id")
SELECT "enrollment_id", "anchor_team_id" FROM "ws_team_host_enrollments";
--> statement-breakpoint
CREATE INDEX "ws_team_host_enrollment_teams_team" ON "ws_team_host_enrollment_teams" ("team_id");
--> statement-breakpoint
ALTER TABLE "ws_team_host_enrollment_teams" ADD CONSTRAINT "ws_team_host_enrollment_teams_oscJKF0K8a6L_fkey"
	FOREIGN KEY ("enrollment_id") REFERENCES "ws_team_host_enrollments"("enrollment_id");
--> statement-breakpoint
ALTER TABLE "ws_team_host_enrollment_teams" ADD CONSTRAINT "ws_team_host_enrollment_teams_team_id_ws_connect_teams_id_fkey"
	FOREIGN KEY ("team_id") REFERENCES "ws_connect_teams"("id");
--> statement-breakpoint
ALTER TABLE "ws_team_host_grants" ADD COLUMN "team_id" uuid;
--> statement-breakpoint
UPDATE "ws_team_host_grants" AS grants SET "team_id" = enrollments."anchor_team_id"
FROM "ws_team_host_enrollments" AS enrollments WHERE grants."enrollment_id" = enrollments."enrollment_id";
--> statement-breakpoint
ALTER TABLE "ws_team_host_grants" DROP CONSTRAINT "ws_team_host_grants_zEMVIaMnkwK1_fkey";
--> statement-breakpoint
ALTER TABLE "ws_team_host_grants" DROP CONSTRAINT "ws_team_host_grants_pkey",
	ADD PRIMARY KEY ("enrollment_id","team_id","account_id");
--> statement-breakpoint
ALTER TABLE "ws_team_host_grants" ADD CONSTRAINT "ws_team_host_grants_0DfbbGrW2uxB_fkey"
	FOREIGN KEY ("enrollment_id","team_id") REFERENCES "ws_team_host_enrollment_teams"("enrollment_id","team_id");
--> statement-breakpoint
DROP TABLE "ws_team_host_team";
