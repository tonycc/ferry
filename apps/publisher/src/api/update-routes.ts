import type { FastifyInstance } from "fastify";
import { UserError } from "../errors";
import type { IdentityResolver } from "../identity";
import type { UpdateChecker } from "../update/checker";

/**
 * 控制台“系统更新”接口(仅平台管理员可用):
 * - GET /api/admin/update:纯读内存缓存快照,永不阻塞外网;
 * - POST /api/admin/update/check:仅允许浏览器登录会话触发一次远端检查,个人令牌不可调用。
 */
export function registerUpdateRoutes(app: FastifyInstance, updates: UpdateChecker, identity: IdentityResolver): void {
  const ensureAdmin = (user: { isAdmin: boolean }) => {
    if (!user.isAdmin) throw new UserError("forbidden", "只有平台管理员能查看系统更新");
  };

  app.get("/api/admin/update", async (req) => {
    ensureAdmin(await identity(req, "api"));
    return updates.status();
  });

  app.post("/api/admin/update/check", async (req) => {
    ensureAdmin(await identity(req, "console"));
    return updates.check({ force: true });
  });
}
