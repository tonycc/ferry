CREATE TABLE "app_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"default_files_limit_bytes" bigint,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_settings_single_row" CHECK ("app_settings"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "app_storage" (
	"app_name" text PRIMARY KEY NOT NULL,
	"limit_bytes" bigint,
	"used_bytes" bigint,
	"measured_at" timestamp with time zone,
	"notified_percent" integer DEFAULT 0 NOT NULL,
	"alerted" boolean DEFAULT false NOT NULL
);
