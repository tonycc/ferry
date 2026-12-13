CREATE TABLE "agent_callbacks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	CONSTRAINT "agent_callbacks_name_unique" UNIQUE("name"),
	CONSTRAINT "agent_callbacks_url_unique" UNIQUE("url")
);
--> statement-breakpoint
ALTER TABLE "personal_tokens" ADD COLUMN "redirect_uri" text;