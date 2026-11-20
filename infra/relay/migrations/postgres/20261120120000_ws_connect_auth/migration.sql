CREATE TABLE "ws_connect_sessions" (
	"token_digest" varchar(64) PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ws_connect_users" (
	"user_id" uuid PRIMARY KEY,
	"username" varchar(64) NOT NULL UNIQUE,
	"role" varchar(6) NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"password_hash" text NOT NULL,
	CONSTRAINT "ws_connect_users_role" CHECK ("role" in ('admin', 'member')),
	CONSTRAINT "ws_connect_users_active_admin" CHECK ("role" <> 'admin' or "enabled")
);
--> statement-breakpoint
CREATE INDEX "ws_connect_sessions_user" ON "ws_connect_sessions" ("user_id");--> statement-breakpoint
CREATE INDEX "ws_connect_sessions_expiry" ON "ws_connect_sessions" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ws_connect_users_one_admin" ON "ws_connect_users" ("role") WHERE "role" = 'admin';--> statement-breakpoint
ALTER TABLE "ws_connect_sessions" ADD CONSTRAINT "ws_connect_sessions_user_id_ws_connect_users_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "ws_connect_users"("user_id") ON DELETE CASCADE;