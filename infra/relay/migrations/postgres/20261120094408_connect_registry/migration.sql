CREATE TABLE "relay_registry_placements" (
	"user_id" varchar(255),
	"project_id" varchar(128),
	"environment_id" varchar(191),
	"local_project_id" varchar(255),
	"kind" varchar(16) NOT NULL,
	"observation" jsonb,
	"revision" integer NOT NULL,
	"linked_at" varchar(64) NOT NULL,
	"updated_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_registry_placements_pkey" PRIMARY KEY("user_id","project_id","environment_id","local_project_id")
);
--> statement-breakpoint
CREATE TABLE "relay_registry_projects" (
	"user_id" varchar(255),
	"project_id" varchar(128),
	"name" text NOT NULL,
	"git_reference" jsonb,
	"desired_selection" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"created_at" varchar(64) NOT NULL,
	"updated_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_registry_projects_pkey" PRIMARY KEY("user_id","project_id")
);
--> statement-breakpoint
CREATE TABLE "relay_registry_revision_files" (
	"user_id" varchar(255),
	"package_id" varchar(128),
	"revision_id" varchar(71),
	"path" varchar(1024),
	"size" integer NOT NULL,
	"executable" boolean NOT NULL,
	"sha256" varchar(71) NOT NULL,
	"content" bytea NOT NULL,
	CONSTRAINT "relay_registry_revision_files_pkey" PRIMARY KEY("user_id","package_id","revision_id","path")
);
--> statement-breakpoint
CREATE TABLE "relay_registry_revisions" (
	"user_id" varchar(255),
	"package_id" varchar(128),
	"revision_id" varchar(71),
	"version" text,
	"name" text,
	"file_count" integer NOT NULL,
	"total_bytes" integer NOT NULL,
	"source_environment_id" varchar(191),
	"published_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_registry_revisions_pkey" PRIMARY KEY("user_id","package_id","revision_id")
);
--> statement-breakpoint
CREATE INDEX "idx_relay_registry_revisions_published" ON "relay_registry_revisions" ("user_id","package_id","published_at");