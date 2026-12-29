CREATE TABLE "ws_personal_host_enrollments" (
	"enrollment_id" text PRIMARY KEY,
	"environment_id" text NOT NULL,
	"owner_account_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"status" text NOT NULL,
	"challenge_id" text NOT NULL,
	"challenge_issued_at" bigint NOT NULL,
	"challenge_expires_at" bigint NOT NULL,
	"relay_issuer" text NOT NULL,
	"relay_key_thumbprint" text NOT NULL,
	"enrollment" jsonb,
	"acceptance_digest" text,
	CONSTRAINT "ws_personal_host_enrollment_revision" CHECK ("revision" > 0),
	CONSTRAINT "ws_personal_host_enrollment_status" CHECK ("status" IN ('pending', 'active', 'disabled')
        AND ("status" <> 'active' OR "enrollment" IS NOT NULL)
        AND ("status" <> 'pending' OR "enrollment" IS NULL)
        AND (("enrollment" IS NULL) = ("acceptance_digest" IS NULL))),
	CONSTRAINT "ws_personal_host_challenge_lifetime" CHECK ("challenge_expires_at" - "challenge_issued_at" BETWEEN 1 AND 300)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ws_personal_host_active_environment" ON "ws_personal_host_enrollments" ("environment_id") WHERE "status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "ws_personal_host_owner_inactive_environment" ON "ws_personal_host_enrollments" ("owner_account_id","environment_id") WHERE "status" <> 'active';--> statement-breakpoint
ALTER TABLE "ws_personal_host_enrollments" ADD CONSTRAINT "ws_personal_host_enrollments_53RZpsMSEiRb_fkey" FOREIGN KEY ("owner_account_id") REFERENCES "ws_connect_users"("user_id");