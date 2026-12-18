CREATE TABLE "app_notify_log" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "app_notify_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"at" timestamp with time zone NOT NULL,
	"app_name" text NOT NULL,
	"requested" integer NOT NULL,
	"sent" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notification_settings" ADD COLUMN "app_notify_off" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_settings" ADD COLUMN "app_daily_limit" integer;--> statement-breakpoint
CREATE INDEX "app_notify_log_app_at_idx" ON "app_notify_log" USING btree ("app_name","at");