CREATE TABLE "app_confirmations" (
	"id" text PRIMARY KEY NOT NULL,
	"app_name" text NOT NULL,
	"owner_id" text NOT NULL,
	"change" jsonb NOT NULL,
	"snapshot" jsonb NOT NULL,
	"key" text NOT NULL,
	"agent" text,
	"source_release_id" text,
	"state" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"result" jsonb
);
--> statement-breakpoint
ALTER TABLE "releases" ADD COLUMN "agent" text;--> statement-breakpoint
ALTER TABLE "app_confirmations" ADD CONSTRAINT "app_confirmations_app_name_apps_name_fk" FOREIGN KEY ("app_name") REFERENCES "public"."apps"("name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_confirmations_app_idx" ON "app_confirmations" USING btree ("app_name","state");--> statement-breakpoint
CREATE UNIQUE INDEX "app_confirmations_release_idx" ON "app_confirmations" USING btree ("source_release_id");