import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Directory } from "../adapters/types";
import { type AppNotifier, AppNotifyError } from "../notify/app-notify";
import type { PublisherService } from "../service";
import type { AppStorage } from "../storage/app-storage";
import type { AppRecord } from "../workflow/store";
import { type Gateway, NO_ACCESS } from "./gateway";

/**
 * 应用页面里调用的 Ferry 接口(任务 3.16):查这个应用能用的同事、查应用的负责人。
 *
 * Traefik 把应用域名下的 /__ferry/(回调除外)直接转给 Ferry,不经过应用(见 DokployPlatform.ensureGateway)。
 * Ferry 用访问应用时的网关 cookie 认人,规则和 /authz 完全一样(Gateway.visitor),应用不需要令牌,也不用连到 Ferry。
 *
 * 别的网页读不到结果:不返回任何 CORS 头;浏览器带了 Sec-Fetch-Site 而不是同源时直接拒绝
 * (http 的应用地址上浏览器不带这个请求头,这时只靠不返回 CORS 头)。
 */
export const APP_API_PATHS = ["/__ferry/users", "/__ferry/app", "/__ferry/notify", "/__ferry/storage"] as const;

/** 每页最多条数,按 ID 查询一次最多的个数 */
export const MAX_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 20;

export interface AppUser {
  id: string;
  name: string;
  departments: { id: string; name: string }[];
}

/** 按 ID 查询时,离职的和不在可见范围的人一律这样返回,不区分原因 */
export interface UnavailableUser {
  id: string;
  unavailable: true;
}

export function registerAppApi(
  app: FastifyInstance,
  deps: { service: PublisherService; gateway: Gateway; notifier?: AppNotifier; storage?: AppStorage },
): void {
  const { service, gateway, notifier, storage } = deps;
  const directory = gateway.directory;

  /** 认出访问者和应用;不通过时已经回复,返回 undefined */
  async function resolve(req: { headers: Record<string, string | string[] | undefined> }, reply: FastifyReply) {
    reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");
    const site = single(req.headers["sec-fetch-site"]);
    if (site !== undefined && site !== "same-origin" && site !== "none") {
      reply.status(403).send({ error: "cross_site", message: "只能在应用自己的页面里调用" });
      return undefined;
    }
    const host = (single(req.headers.host) ?? "").toLowerCase().replace(/:\d+$/, "");
    const target = host ? await service.gatewayApp(host) : undefined;
    if (!target) {
      reply.status(404).send({ error: "not_found", message: "这个应用不存在或已下线" });
      return undefined;
    }
    if (target.disabled !== undefined) {
      reply.status(403).send({ error: "forbidden", message: "这个应用已被管理员停用" });
      return undefined;
    }
    const visitor = await gateway.visitor(req.headers, host, target);
    if (visitor === "login") {
      reply.status(401).send({ error: "unauthenticated", message: "登录已失效,请刷新页面重新登录" });
      return undefined;
    }
    if (visitor === "forbidden") {
      reply.status(403).send({ error: "forbidden", message: NO_ACCESS });
      return undefined;
    }
    return target;
  }

  async function describe(id: string, departmentIds: readonly string[]): Promise<AppUser> {
    return {
      id,
      name: (await directory.nameOf(id)) ?? id,
      departments: await Promise.all(departmentIds.map(async (d) => ({ id: d, name: (await directory.departmentNameOf(d)) ?? d }))),
    };
  }

  app.get<{ Querystring: Record<string, unknown> }>("/__ferry/users", async (req, reply) => {
    const target = await resolve(req, reply);
    if (!target) return reply;
    const query = parseUsersQuery(req.query);
    if (typeof query === "string") return reply.status(400).send({ error: "invalid_input", message: query });

    // 能打开这个应用的在职人员(可见范围的规则和访问应用时一样)
    const active = (await directory.listUsers()).filter((u) => u.active);
    const visible = new Map<string, readonly string[]>();
    for (const user of active) {
      if (await service.canView(target, { id: user.id, departments: user.departmentIds })) visible.set(user.id, user.departmentIds);
    }

    if (query.ids) {
      const users: (AppUser | UnavailableUser)[] = [];
      for (const id of query.ids) {
        const departments = visible.get(id);
        users.push(departments ? await describe(id, departments) : { id, unavailable: true });
      }
      return { users };
    }

    const keyword = query.q?.toLowerCase();
    const matched: { id: string; name: string; departments: readonly string[] }[] = [];
    for (const user of active) {
      const departments = visible.get(user.id);
      if (!departments) continue;
      if (keyword && !user.name.toLowerCase().includes(keyword)) continue;
      if (query.department && !(await inDepartment(directory, departments, query.department))) continue;
      matched.push({ id: user.id, name: user.name, departments });
    }
    matched.sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));
    const start = (query.page - 1) * query.pageSize;
    const users = await Promise.all(matched.slice(start, start + query.pageSize).map((u) => describe(u.id, u.departments)));
    return { users, total: matched.length, page: query.page, pageSize: query.pageSize };
  });

  app.get("/__ferry/app", async (req, reply) => {
    const target = await resolve(req, reply);
    if (!target) return reply;
    return {
      name: target.name,
      owner: { id: target.ownerId, name: (await directory.nameOf(target.ownerId)) ?? target.ownerId },
    };
  });

  /**
   * 应用后端调用的接口:和上面两个不同,不认访问者的 cookie,认 Ferry 发布时注入的应用令牌(FERRY_APP_TOKEN),
   * 只能在发出令牌的应用的域名下用;浏览器发来的请求一律拒绝。不通过时已经回复,返回 undefined
   */
  async function resolveBackend(req: FastifyRequest, reply: FastifyReply, notifier: AppNotifier): Promise<AppRecord | undefined> {
    const refuse = (status: number, error: string, message: string) => {
      reply.status(status).send({ error, message });
      return undefined;
    };
    if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
      return refuse(403, "browser_not_allowed", "只能在应用后端调用,不能在页面里调用");
    }
    const host = (single(req.headers.host) ?? "").toLowerCase().replace(/:\d+$/, "");
    const target = host ? await service.gatewayApp(host) : undefined;
    if (!target || target.unpublishedAt) return refuse(404, "not_found", "这个应用不存在或已下线");
    const auth = single(req.headers.authorization);
    const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : undefined;
    if (!notifier.authenticate(target, token)) {
      return refuse(401, "unauthenticated", "令牌不对:从环境变量 FERRY_APP_TOKEN 读取,放在 Authorization: Bearer 后面");
    }
    if (target.disabled !== undefined) return refuse(403, "forbidden", "这个应用已被管理员停用");
    return target;
  }

  /** 应用后端发钉钉通知(任务 3.17,docs/app-notify.md) */
  app.post("/__ferry/notify", async (req, reply) => {
    reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");
    if (!notifier) return reply.status(503).send({ error: "dingtalk_unavailable", message: "这个 Ferry 没有开启应用发通知" });
    const target = await resolveBackend(req, reply, notifier);
    if (!target) return reply;
    try {
      return await notifier.handle(target, req.body);
    } catch (err) {
      if (err instanceof AppNotifyError) return reply.status(err.status).send({ error: err.code, message: err.message });
      throw err;
    }
  });

  /**
   * 应用后端查自己的文件空间(任务 5.11):上限和最近一次统计的占用。每次现查,管理员改了上限马上生效。
   * 占用每小时统计一次,应用要自己把刚上传的也算进去(模板的 src/files.ts)
   */
  app.get("/__ferry/storage", async (req, reply) => {
    reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");
    if (!notifier || !storage) return reply.status(503).send({ error: "storage_unavailable", message: "这个 Ferry 没有开启应用文件空间" });
    const target = await resolveBackend(req, reply, notifier);
    if (!target) return reply;
    const { limitBytes, usedBytes = 0, measuredAt } = await storage.view(target.name);
    return { limitBytes, usedBytes, ...(measuredAt ? { measuredAt } : {}) };
  });
}

interface UsersQuery {
  ids?: string[];
  q?: string;
  department?: string;
  page: number;
  pageSize: number;
}

/** 校验查询参数,不合格时返回给人看的原因 */
export function parseUsersQuery(raw: Record<string, unknown>): UsersQuery | string {
  const values: Partial<Record<"ids" | "q" | "department" | "page" | "pageSize", string>> = {};
  for (const name of ["ids", "q", "department", "page", "pageSize"] as const) {
    const value = raw[name];
    if (value === undefined) continue;
    if (typeof value !== "string") return `${name} 只能传一次`;
    if (name !== "ids" && value.length > 200) return `${name} 太长`;
    values[name] = value.trim();
  }
  const page = values.page ? Number(values.page) : 1;
  const pageSize = values.pageSize ? Number(values.pageSize) : DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(page) || page < 1) return "page 要是从 1 开始的整数";
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) return `pageSize 要是 1 到 ${MAX_PAGE_SIZE} 的整数`;
  if (values.ids !== undefined) {
    if (values.q || values.department) return "ids 不能和 q、department 一起用:按 ID 查询时不做筛选";
    const ids = [...new Set(values.ids.split(",").map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return "ids 不能为空";
    if (ids.length > MAX_PAGE_SIZE) return `ids 一次最多 ${MAX_PAGE_SIZE} 个`;
    return { ids, page, pageSize };
  }
  return { q: values.q || undefined, department: values.department || undefined, page, pageSize };
}

/** 在这个部门或它的下级部门里 */
async function inDepartment(directory: Directory, departments: readonly string[], target: string): Promise<boolean> {
  for (const dept of departments) if (await directory.isWithin(dept, target)) return true;
  return false;
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
