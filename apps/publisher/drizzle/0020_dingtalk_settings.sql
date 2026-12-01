CREATE TABLE "dingtalk_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"app_key" text NOT NULL,
	"app_secret" text NOT NULL,
	"credentials_version" integer DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"sync_minutes" integer DEFAULT 60 NOT NULL,
	"previewed_version" integer,
	"previewed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dingtalk_settings_single_row" CHECK ("dingtalk_settings"."id" = 1)
);
