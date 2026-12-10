ALTER TABLE "personal_tokens" ADD COLUMN "oauth" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- 已有的浏览器授权(下面挂着 OAuth 令牌的授权行)补上标记;手动生成的令牌保持 false
UPDATE "personal_tokens" SET "oauth" = true WHERE "id" IN (SELECT DISTINCT "grant_id" FROM "oauth_tokens");
