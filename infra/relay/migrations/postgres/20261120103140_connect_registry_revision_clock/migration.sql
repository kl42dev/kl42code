CREATE TABLE "relay_registry_accounts" (
	"user_id" varchar(255) PRIMARY KEY,
	"revision_clock" integer NOT NULL
);
--> statement-breakpoint
-- Start each account's clock at the highest revision it has issued, so none is issued twice.
INSERT INTO "relay_registry_accounts" ("user_id", "revision_clock")
SELECT "user_id", max("revision") FROM (
	SELECT "user_id", "revision" FROM "relay_registry_projects"
	UNION ALL
	SELECT "user_id", "revision" FROM "relay_registry_placements"
) AS "issued"
GROUP BY "user_id";
