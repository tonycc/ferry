CREATE TABLE "app_access_days" (
	"app_name" text NOT NULL,
	"day" date NOT NULL,
	"user_id" text NOT NULL,
	CONSTRAINT "app_access_days_app_name_day_user_id_pk" PRIMARY KEY("app_name","day","user_id")
);
--> statement-breakpoint
CREATE TABLE "app_last_access" (
	"app_name" text PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_access_days" ADD CONSTRAINT "app_access_days_app_name_apps_name_fk" FOREIGN KEY ("app_name") REFERENCES "public"."apps"("name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_last_access" ADD CONSTRAINT "app_last_access_app_name_apps_name_fk" FOREIGN KEY ("app_name") REFERENCES "public"."apps"("name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_access_days_day_idx" ON "app_access_days" USING btree ("day");