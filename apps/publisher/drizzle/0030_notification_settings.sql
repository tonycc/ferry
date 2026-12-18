CREATE TABLE "notification_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"push_kinds" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_settings_single_row" CHECK ("notification_settings"."id" = 1)
);
--> statement-breakpoint
-- 推送类型原来存在钉钉配置里(0029,还没发版),选过的搬过来
INSERT INTO "notification_settings" ("id", "push_kinds", "updated_at")
SELECT 1, "push_kinds", "updated_at" FROM "dingtalk_settings" WHERE "id" = 1 AND "push_kinds" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "dingtalk_settings" DROP COLUMN "push_kinds";