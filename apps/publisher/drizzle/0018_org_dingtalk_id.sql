ALTER TABLE "org_departments" ADD COLUMN "dingtalk_id" text;--> statement-breakpoint
ALTER TABLE "org_users" ADD COLUMN "dingtalk_id" text;--> statement-breakpoint
ALTER TABLE "org_departments" ADD CONSTRAINT "org_departments_dingtalk_id_unique" UNIQUE("dingtalk_id");--> statement-breakpoint
ALTER TABLE "org_users" ADD CONSTRAINT "org_users_dingtalk_id_unique" UNIQUE("dingtalk_id");