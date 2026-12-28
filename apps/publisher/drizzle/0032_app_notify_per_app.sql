CREATE TABLE "app_notify_failures" (
	"app_name" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "app_notify_failures_app_name_hour_reason_pk" PRIMARY KEY("app_name","hour","reason")
);
--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "notify_off" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "app_notify_failures_hour_idx" ON "app_notify_failures" USING btree ("hour");