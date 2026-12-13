import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AgentCallback } from "../auth/callbacks";
import type { AuthService } from "../auth/service";
import { UserError } from "../errors";
import type { IdentityResolver } from "../identity";

const callbackBody = z.object({ name: z.string().max(200), url: z.string().max(2000) });

/** 控制台的“Agent 接入”页(任务 3.14):云端 agent 的回调地址名单。只给平台管理员,只认网页登录,不认令牌 */
export function registerAgentCallbackRoutes(app: FastifyInstance, auth: AuthService, identity: IdentityResolver): void {
  const admin = async (req: FastifyRequest) => {
    const user = await identity(req, "console");
    if (!user.isAdmin) throw new UserError("forbidden", "只有平台管理员能管理 Agent 接入");
    return user;
  };
  const view = (c: AgentCallback) => ({ id: c.id, name: c.name, url: c.url, createdAt: c.createdAt.toISOString() });

  app.get("/api/admin/agent-callbacks", async (req) => {
    await admin(req);
    return (await auth.listCallbacks()).map(view);
  });

  app.post("/api/admin/agent-callbacks", async (req, reply) => {
    const user = await admin(req);
    return reply.status(201).send(view(await auth.addCallback(user.id, callbackBody.parse(req.body))));
  });

  app.post<{ Params: { id: string } }>("/api/admin/agent-callbacks/:id/delete", async (req) => {
    const user = await admin(req);
    await auth.deleteCallback(user.id, req.params.id);
    return { ok: true };
  });
}
