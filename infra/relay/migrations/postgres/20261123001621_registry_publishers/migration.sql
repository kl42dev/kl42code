ALTER TABLE "relay_registry_revisions" ADD COLUMN "publisher_user_id" uuid;--> statement-breakpoint
ALTER TABLE "relay_registry_revisions" ADD COLUMN "publisher_username" varchar(64);