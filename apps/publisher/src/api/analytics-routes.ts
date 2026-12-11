import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { FAILURE_STAGES } from "../analytics/reasons";
import type { AnalyticsService } from "../analytics/service";
import type { IdentityResolver } from "../identity";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD");
const filters = {
  from: day.optional(),
  to: day.optional(),
  app: z.string().min(1).optional(),
  owner: z.string().min(1).optional(),
};
const overviewQuery = z.object({ ...filters, grain: z.enum(["week", "month"]).optional() });
const failuresQuery = z.object({ ...filters, reason: z.string().min(1).optional(), stage: z.enum(FAILURE_STAGES).optional() });

/**
 * 控制台“运营分析”页(任务 2.14)。只给平台管理员,而且只在控制台网页上(登录 cookie):
 * 这里能看到所有人的发布记录和构建日志,个人令牌(agent)不能调用
 */
export function registerAnalyticsRoutes(app: FastifyInstance, analytics: AnalyticsService, identity: IdentityResolver): void {
  app.get("/api/admin/analytics", async (req) =>
    analytics.overview(await identity(req, "console"), overviewQuery.parse(req.query)),
  );

  app.get("/api/admin/analytics/failures", async (req) =>
    analytics.failedReleases(await identity(req, "console"), failuresQuery.parse(req.query)),
  );

  app.get<{ Params: { id: string } }>("/api/admin/analytics/releases/:id", async (req) =>
    analytics.release(await identity(req, "console"), req.params.id),
  );
}
