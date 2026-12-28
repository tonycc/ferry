CREATE TABLE "app_outages" (
	"app_name" text PRIMARY KEY NOT NULL,
	"since" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"escalated_at" timestamp with time zone
);
