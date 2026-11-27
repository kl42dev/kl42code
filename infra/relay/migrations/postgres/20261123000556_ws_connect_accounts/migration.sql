CREATE TABLE "ws_connect_invitations" (
	"invitation_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL UNIQUE,
	"issued_by" uuid NOT NULL,
	"purpose" text NOT NULL,
	"code_digest" varchar(64) NOT NULL UNIQUE,
	"expires_at" timestamp with time zone NOT NULL,
	"redeemed_at" timestamp with time zone,
	"ticket_digest" varchar(64) UNIQUE,
	"ticket_expires_at" timestamp with time zone,
	CONSTRAINT "ws_connect_invitation_purpose" CHECK ("purpose" IN ('activate', 'reset')),
	CONSTRAINT "ws_connect_invitation_redemption" CHECK (("redeemed_at" IS NULL) = ("ticket_digest" IS NULL)
        AND ("redeemed_at" IS NULL) = ("ticket_expires_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "ws_connect_sessions" ADD COLUMN "session_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "ws_connect_sessions" ADD COLUMN "created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ws_connect_sessions" ADD COLUMN "device_label" varchar(128);--> statement-breakpoint
ALTER TABLE "ws_connect_users" ADD COLUMN "state" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "ws_connect_users" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ws_connect_users" ADD COLUMN "library_disposition" text;--> statement-breakpoint
ALTER TABLE "ws_connect_users" ALTER COLUMN "password_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "ws_connect_sessions" ADD CONSTRAINT "ws_connect_sessions_session_id_key" UNIQUE("session_id");--> statement-breakpoint
ALTER TABLE "ws_connect_invitations" ADD CONSTRAINT "ws_connect_invitations_user_id_ws_connect_users_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "ws_connect_users"("user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ws_connect_invitations" ADD CONSTRAINT "ws_connect_invitations_issued_by_ws_connect_users_user_id_fkey" FOREIGN KEY ("issued_by") REFERENCES "ws_connect_users"("user_id");--> statement-breakpoint
ALTER TABLE "ws_connect_users" ADD CONSTRAINT "ws_connect_users_state" CHECK ("state" IN ('pending', 'active', 'closed')
        AND (("state" = 'active') = ("password_hash" IS NOT NULL))
        AND ("state" = 'active' OR NOT "enabled")
        AND ("state" <> 'pending' OR "role" = 'member')
        AND (("state" = 'closed') = ("closed_at" IS NOT NULL))
        AND (("state" = 'closed') = ("library_disposition" IS NOT NULL))
        AND "library_disposition" IN ('kept', 'transferred', 'deleted') IS NOT FALSE);