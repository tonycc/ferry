import type { NotificationCenter } from "../notify/center";
import type { AppNotifier } from "../notify/app-notify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { visibilitySchema } from "@ferry/manifest";
import { z } from "zod";
import { AUDIT_ACTIONS } from "../audit/store";
import { HTTP_STATUS, UserError } from "../errors";
import type { IdentityResolver, User } from "../identity";
import { createMcpServer } from "../mcp/server";
import { MAX_AUDIENCE_DEPARTMENTS, MAX_AUDIENCE_USERS, type ArchiveDownload, type PublisherService } from "../service";
import type { CertificateManager } from "../setup/certificate-manager";
import type { Directory } from "../adapters/types";
import type { AuthService } from "../auth/service";
import { registerAuthRoutes, type AuthRouteOptions } from "./auth-routes";
import { registerOAuthRoutes, type OAuthRoutes } from "./oauth-routes";
import { registerAgentCallbackRoutes } from "./agent-callback-routes";
import { registerConsole } from "./console";
import { registerCertificateRoutes } from "./certificate-routes";
import { registerUpdateRoutes } from "./update-routes";
import { registerAnalyticsRoutes } from "./analytics-routes";
import type { AnalyticsService } from "../analytics/service";
import type { UpdateChecker } from "../update/checker";
import { type HostFilterOptions, registerHostFilter } from "./host-filter";
import { registerSetupGate, registerSetupRoutes, type SetupRouteOptions } from "./setup-routes";
import type { AppStorage } from "../storage/app-storage";
import { registerAppApi } from "../gateway/app-api";
import type { Gateway } from "../gateway/gateway";
import type { DingTalkSync } from "../org/dingtalk-sync";
import type { DingTalkSettings } from "../dingtalk/settings";
import type { Organization } from "../org/service";

const prepareBody = z.object({ name: z.string() });
const publishBody = z.object({ name: z.string().min(1), version: z.string().min(1) });
/** limitBytes 为 null:恢复成默认上限 */
const storageLimitBody = z.object({ limitBytes: z.number().int().positive().nullable() });
const appSettingsBody = z.object({ filesLimitBytes: z.number().int().positive() });
const appNotifyBody = z.object({ enabled: z.boolean() });
const disableBody = z.object({ reason: z.string().max(500).optional() });
const visibilityBody = z.object({
  visibility: z.union([visibilitySchema, z.literal("custom")]),
  /** visibility 为 custom 时的名单 */
  audience: z
    .object({
      departments: z
        .array(z.object({ id: z.string().max(200), includeSub: z.boolean() }))
        .max(MAX_AUDIENCE_DEPARTMENTS, `最多选 ${MAX_AUDIENCE_DEPARTMENTS} 个部门`),
      users: z.array(z.string().max(200)).max(MAX_AUDIENCE_USERS, `最多选 ${MAX_AUDIENCE_USERS} 个人`),
    })
    .optional(),
});
const secretBody = z.object({ name: z.string(), value: z.string() });
const transferBody = z.object({ to: z.string().min(1).max(200), reason: z.string().max(500).optional() });
const auditQuery = z.object({
  app: z.string().min(1).optional(),
  actor: z.string().min(1).optional(),
  action: z.enum(AUDIT_ACTIONS).optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
const notificationsQuery = z.object({ before: z.coerce.number().int().positive().optional() });
const idParam = z.object({ id: z.coerce.number().int().positive() });
const notificationSettingsBody = z.object({
  pushKinds: z.array(z.string().max(40)).max(50).optional(),
  /** 应用发钉钉通知(任务 3.17) */
  appNotify: z.object({ enabled: z.boolean(), dailyLimit: z.number().int() }).optional(),
});
const logsQuery = z.object({ lines: z.coerce.number().int().min(1).max(1000).optional() });

export interface ServerOptions {
  /** 日志输出目标;不传时是 stdout 上的 JSON。终端里运行时由 main.ts 换成可读格式 */
  logStream?: { write(chunk: string): void };
  /** 控制台构建结果所在目录,默认 apps/console/dist */
  consoleDir?: string;
  maxArchiveBytes: number;
  /** 密码登录和个人令牌;不传时只有开发用的请求头身份 */
  auth?: { service: AuthService; directory: Directory; routes: AuthRouteOptions; organization?: Organization; dingtalk?: DingTalkSync; dingtalkSettings?: DingTalkSettings; oauth?: { publicUrl: string; trustedOrigins?: string[] } };
  /** 登录网关;不传时没有 /authz 和 /auth/app */
  gateway?: Gateway;
  /** 设置向导和未初始化模式;不传时视为已初始化(测试和旧的调用方式) */
  setup?: SetupRouteOptions;
  /** 按请求的域名分流(Ferry 在 Traefik 上是兜底路由);不传时不过滤 */
  hosts?: Omit<HostFilterOptions, "initialized">;
  /** 控制台的“证书”页;不传时没有(本机开发没有正式地址) */
  certificates?: CertificateManager;
  /** 控制台的“系统更新”检查器;不传时不注册更新检查路由 */
  updates?: UpdateChecker;
  /** 控制台的“运营分析”页;不传时没有 */
  analytics?: AnalyticsService;
  /** 当前 Ferry 版本(注入给 MCP Server 上报) */
  version?: string;
  /** 控制台的站内通知(任务 3.12);不传时没有 */
  notifications?: NotificationCenter;
  /** 应用发钉钉通知(任务 3.17);不传时 /__ferry/notify 返回 503 */
  appNotifier?: AppNotifier;
  /** 应用文件空间的上限和用量(任务 5.11);不传时没有相关接口 */
  storage?: AppStorage;
}

export function buildServer(
  service: PublisherService,
  identity: IdentityResolver,
  options: ServerOptions,
): FastifyInstance {
  const app = Fastify({
    logger: {
      ...(options.logStream ? { stream: options.logStream } : {}),
      serializers: {
        // 请求日志里的地址去掉设置向导的交接令牌(/setup?handoff=…),令牌不进日志
        req: (req) => ({
          method: req.method,
          url: redactUrl(req.url),
          host: req.host,
          remoteAddress: req.ip,
          remotePort: req.socket?.remotePort,
        }),
      },
    },
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof UserError) {
      return reply.status(HTTP_STATUS[err.code]).send({ error: err.code, message: err.message });
    }
    if (err instanceof z.ZodError) {
      // zod 4 的 err.message 是整个 issues 的 JSON,页面上没法看;只给每一项的说明。
      // 定义 schema 时写了中文说明的原样给;zod 自带的英文说明前面加上字段名,不然看不出是哪一项
      const message = err.issues
        .map((i) => (i.path.length && /^[\x20-\x7e]*$/.test(i.message) ? `${i.path.join(".")}: ${i.message}` : i.message))
        .join(";");
      return reply.status(400).send({ error: "invalid_input", message });
    }
    // Fastify 自己抛出的请求错误(如请求体超限 413、JSON 格式不对)保留原状态码
    const status = (err as { statusCode?: number }).statusCode;
    const code = (err as { code?: string }).code;
    if (status === 413 || code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      const limitLabel =
        options.maxArchiveBytes >= 1024 * 1024
          ? `${Math.round(options.maxArchiveBytes / (1024 * 1024))}MB`
          : `${options.maxArchiveBytes}B`;
      return reply.status(413).send({
        error: "invalid_input",
        message: `上传内容超过大小上限(${limitLabel}),请确认打包时已排除 node_modules、.git 和构建产物等大文件`,
      });
    }
    if (status !== undefined && status >= 400 && status < 500) {
      return reply.status(status).send({ error: "invalid_input", message: (err as Error).message });
    }
    app.log.error(err);
    return reply.status(500).send({ error: "internal_error", message: "服务内部错误" });
  });

  // 要在其他路由之前,未初始化时的拦截、按域名的分流才作用到全部路由
  if (options.hosts) {
    registerHostFilter(app, {
      appExists: async (hostname) => (await service.gatewayApp(hostname)) !== undefined,
      ...options.hosts,
      initialized: options.setup?.initialized ?? (() => true),
    });
  }
  if (options.setup) {
    const setup = { consoleDir: options.consoleDir, ...options.setup };
    registerSetupGate(app, setup);
    registerSetupRoutes(app, setup);
  }

  app.get("/healthz", async () => ({ ok: true }));
  app.get("/", async (_req, reply) => reply.redirect("/console/"));
  registerConsole(app, options.consoleDir);

  let oauth: OAuthRoutes | undefined;
  if (options.auth) {
    const { service: auth, directory, routes, organization, dingtalk, dingtalkSettings } = options.auth;
    registerAuthRoutes(app, auth, identity, directory, routes, options.gateway, organization, dingtalk, dingtalkSettings);
    // agent 的浏览器授权:配置里只写 /mcp 地址,不用手动填令牌
    if (options.auth.oauth) {
      oauth = registerOAuthRoutes(app, auth, directory, { ...options.auth.oauth, allowedOrigins: routes.allowedOrigins });
      registerAgentCallbackRoutes(app, auth, identity);
    }
  }

  // ---- 给“我的应用”网页用的 REST 接口,与 MCP 工具一一对应 ----

  app.post("/api/apps/prepare", async (req) => {
    const { name } = prepareBody.parse(req.body);
    return service.prepareApp(await identity(req, "api"), name);
  });

  // 控制台用:自己的应用加上下级员工的应用(isOwner 区分);agent 的 list_my_apps 只列自己的
  app.get("/api/apps", async (req) => service.listApps(await identity(req, "api"), { includeSubordinates: true }));

  // ---- 站内通知(任务 3.12):只在网页上用,每人只看得到发给自己的;告警只有平台管理员看得到 ----
  if (options.notifications) {
    const center = options.notifications;
    app.get("/api/notifications", async (req) => {
      const { before } = notificationsQuery.parse(req.query);
      return { items: await center.list(await identity(req, "console"), { limit: 30, beforeId: before }) };
    });
    app.get("/api/notifications/summary", async (req) => center.summary(await identity(req, "console")));
    app.post("/api/notifications/read-all", async (req) => {
      await center.markAllRead(await identity(req, "console"));
      return { ok: true };
    });
    app.post("/api/notifications/:id/read", async (req) => {
      await center.markRead(await identity(req, "console"), idParam.parse(req.params).id);
      return { ok: true };
    });
    // “消息通知”页:只有平台管理员能看和改
    const settingsView = () => {
      const dingtalk = options.auth?.dingtalkSettings;
      return {
        pushKinds: [...center.pushKinds()],
        appNotify: center.appNotifySettings(),
        /** 钉钉推送现在能不能发出去:配了凭据、填了 AgentId */
        dingtalkReady: !!dingtalk?.messenger(),
      };
    };
    app.get("/api/admin/notification-settings", async (req) => {
      const user = await identity(req, "console");
      if (!user.isAdmin) throw new UserError("forbidden", "只有平台管理员可以查看消息通知设置");
      return settingsView();
    });
    app.post("/api/admin/notification-settings", async (req) => {
      const user = await identity(req, "console");
      const body = notificationSettingsBody.parse(req.body);
      if (body.pushKinds) await center.setPushKinds(user, body.pushKinds);
      if (body.appNotify) await center.setAppNotify(user, body.appNotify);
      return settingsView();
    });
    app.post("/api/notifications/:id/resolve", async (req) => {
      await center.resolve(await identity(req, "console"), idParam.parse(req.params).id);
      return { ok: true };
    });
  }

  // 控制台“可用应用”:按可见范围能打开的在线应用,只在网页上用
  app.get("/api/accessible-apps", async (req) => service.listAccessibleApps(await identity(req, "console")));

  // 平台管理员看别人的应用详情只在网页上(登录 cookie);带个人令牌(agent)时只认本人和下级的应用
  app.get<{ Params: { name: string } }>("/api/apps/:name", async (req) =>
    service.appDetail(await identity(req, "api"), req.params.name, { allowAdmin: !req.headers.authorization }),
  );

  // 应用发钉钉通知的统计(任务 3.17):能看应用详情的人都能看,只在网页上用
  const { appNotifier } = options;
  if (appNotifier) {
    app.get<{ Params: { name: string } }>("/api/apps/:name/notify", async (req) =>
      appNotifier.stats(await service.viewableApp(await identity(req, "console"), req.params.name, true)),
    );
    app.post<{ Params: { name: string } }>("/api/admin/apps/:name/notify", async (req) => {
      const user = await identity(req, "console");
      await service.setAppNotify(user, req.params.name, appNotifyBody.parse(req.body).enabled);
      return appNotifier.stats(await service.viewableApp(user, req.params.name, true));
    });
  }

  // 应用文件空间(任务 5.11):用量和上限跟应用详情一样看得到;“应用配置”页和单个应用的上限只有平台管理员能改
  const { storage } = options;
  if (storage) {
    app.get<{ Params: { name: string } }>("/api/apps/:name/storage", async (req) =>
      storage.view((await service.viewableApp(await identity(req, "console"), req.params.name, true)).name),
    );
    app.post<{ Params: { name: string } }>("/api/admin/apps/:name/storage", async (req) =>
      storage.setLimit(await identity(req, "console"), req.params.name, storageLimitBody.parse(req.body).limitBytes),
    );
    const settingsView = async (user: User) => ({ apps: await storage.listViews(user), filesLimitBytes: storage.defaultLimitBytes() });
    app.get("/api/admin/app-settings", async (req) => settingsView(await identity(req, "console")));
    app.post("/api/admin/app-settings", async (req) => {
      const user = await identity(req, "console");
      await storage.setDefaultLimit(user, appSettingsBody.parse(req.body).filesLimitBytes);
      return settingsView(user);
    });
  }

  app.get<{ Params: { name: string } }>("/api/apps/:name/logs", async (req) => ({
    logs: await service.getLogs(await identity(req, "api"), req.params.name, logsQuery.parse(req.query).lines),
  }));

  // 带令牌(agent)时扩大可见范围、回滚、下线只生成确认单,返回 202 和确认链接(判断在服务里);
  // 上级改下级应用的可见范围、设“指定范围”只能在网页上
  app.post<{ Params: { name: string } }>("/api/apps/:name/visibility", async (req, reply) => {
    const user = await identity(req, "api");
    const { visibility, audience } = visibilityBody.parse(req.body);
    return sendResult(reply, await service.setVisibility(user, req.params.name, visibility, { allowManager: true, audience }));
  });

  /** 控制台选“指定范围”时用:全部部门和在职人员(只有姓名和部门) */
  app.get("/api/org/picker", async (req) => {
    await identity(req, "console");
    return service.audiencePicker();
  });

  app.post<{ Params: { name: string } }>("/api/apps/:name/rollback", async (req, reply) => {
    const view = await service.rollback(await identity(req, "api"), req.params.name);
    return reply.status(202).send(view);
  });

  app.post<{ Params: { name: string } }>("/api/apps/:name/unpublish", async (req, reply) =>
    sendResult(reply, await service.unpublish(await identity(req, "api"), req.params.name)),
  );

  // ---- 两步确认:查询给确认页和 agent 共用;确认、拒绝只认浏览器登录 ----

  app.get<{ Params: { id: string } }>("/api/confirmations/:id", async (req) =>
    service.confirmation(await identity(req, "api"), req.params.id),
  );

  app.post<{ Params: { id: string } }>("/api/confirmations/:id/approve", async (req) =>
    service.approveConfirmation(await identity(req, "console"), req.params.id),
  );

  app.post<{ Params: { id: string } }>("/api/confirmations/:id/reject", async (req) =>
    service.rejectConfirmation(await identity(req, "console"), req.params.id),
  );

  // ---- 应用密钥:只认浏览器登录(console 入口),个人令牌(agent)调不了,值只在网页上填写 ----

  app.get<{ Params: { name: string } }>("/api/apps/:name/secrets", async (req) =>
    service.listSecrets(await identity(req, "console"), req.params.name),
  );

  app.post<{ Params: { name: string } }>("/api/apps/:name/secrets", async (req) => {
    const user = await identity(req, "console");
    const { name, value } = secretBody.parse(req.body);
    return service.setSecret(user, req.params.name, name, value);
  });

  app.post<{ Params: { name: string; secret: string } }>("/api/apps/:name/secrets/:secret/delete", async (req) =>
    service.deleteSecret(await identity(req, "console"), req.params.name, req.params.secret),
  );

  // ---- 转交负责人和下载代码:只认浏览器登录,个人令牌(agent)调不了;agent 下载代码用 MCP 的 download_app ----

  app.get<{ Params: { name: string } }>("/api/apps/:name/transfer", async (req) =>
    service.transferCandidates(await identity(req, "console"), req.params.name),
  );

  // 负责人本人和管理员共用一个接口,服务里按身份区分(管理员转交时记 byAdmin,可以填原因)
  app.post<{ Params: { name: string } }>("/api/apps/:name/transfer", async (req) => {
    const user = await identity(req, "console");
    const { to, reason } = transferBody.parse(req.body);
    return service.transferApp(user, req.params.name, to, reason?.trim() || undefined);
  });

  app.get<{ Params: { name: string } }>("/api/apps/:name/archive", async (req, reply) =>
    sendArchive(reply, await service.downloadArchive(await identity(req, "console"), req.params.name)),
  );

  // 一次性下载地址(download_app 签发):不看身份请求头,地址里的令牌就是凭据
  app.get<{ Params: { token: string } }>("/downloads/:token", async (req, reply) =>
    sendArchive(reply, await service.receiveDownload(req.params.token)),
  );

  app.post("/api/releases", async (req, reply) => {
    const view = await service.publish(await identity(req, "api"), publishBody.parse(req.body));
    return reply.status(202).send(view);
  });

  app.get<{ Params: { id: string } }>("/api/releases/:id", async (req) =>
    service.status(await identity(req, "api"), req.params.id),
  );

  // ---- 代码包上传 ----
  // 不看身份请求头:地址里的一次性令牌就是凭据。放在独立的作用域里,
  // 这样“任何内容类型都按二进制接收”只对这一个接口生效。
  app.register(async (scope) => {
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    scope.put<{ Params: { token: string } }>(
      "/uploads/:token",
      { bodyLimit: options.maxArchiveBytes },
      async (req) => {
        if (!Buffer.isBuffer(req.body)) throw new UserError("invalid_input", "请求体必须是 zip 文件");
        return service.receiveUpload(req.params.token, req.body);
      },
    );
  });

  // ---- 管理员接口:查看全部应用,随时停用或恢复任意应用。停用、恢复、删除只认浏览器登录 ----

  if (options.certificates) registerCertificateRoutes(app, options.certificates, identity);
  if (options.updates) registerUpdateRoutes(app, options.updates, identity);
  if (options.analytics) registerAnalyticsRoutes(app, options.analytics, identity);

  app.get("/api/admin/apps", async (req) => service.listAllApps(await identity(req, "api")));

  app.get("/api/admin/audit", async (req) => service.listAudit(await identity(req, "api"), auditQuery.parse(req.query)));

  app.post<{ Params: { name: string } }>("/api/admin/apps/:name/disable", async (req) => {
    const { reason } = disableBody.parse(req.body ?? {});
    await service.disableApp(await identity(req, "console"), req.params.name, reason);
    return { ok: true };
  });

  app.post<{ Params: { name: string } }>("/api/admin/apps/:name/delete", async (req) => {
    await service.deleteApp(await identity(req, "console"), req.params.name);
    return { ok: true };
  });

  app.post<{ Params: { name: string } }>("/api/admin/apps/:name/enable", async (req) => {
    await service.enableApp(await identity(req, "console"), req.params.name);
    return { ok: true };
  });

  // ---- 登录网关(Traefik forwardAuth)----
  // 每个访问员工应用的请求都先到这里:放行(把访问者身份交给应用)、拒绝,或跳转去登录
  if (options.gateway) {
    const gateway = options.gateway;
    app.route({
      method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      url: "/authz",
      handler: async (req, reply) => {
        const result = await gateway.authorize(req.headers);
        return reply.status(result.status).headers(result.headers).send(result.body);
      },
    });
    // 应用页面里调用的接口:查这个应用能用的同事、查负责人(任务 3.16)
    registerAppApi(app, { service, gateway, notifier: options.appNotifier, storage: options.storage });
  }

  // ---- 给 agent 用的 MCP 入口(无状态:每个请求一个实例) ----
  app.post("/mcp", async (req, reply) => {
    const user = await identity(req, "mcp").catch((err: unknown) => {
      // 没带令牌或令牌无效:告诉 agent 去哪里找浏览器授权的入口(MCP 规范,RFC 9728)
      if (oauth && err instanceof UserError && err.code === "unauthenticated") {
        reply.header("www-authenticate", oauth.wwwAuthenticate(req));
      }
      throw err;
    });
    const server = createMcpServer(service, user, options.version);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  return app;
}

/** 需要负责人确认时返回 202:请求收到了,还没有执行 */
function sendResult(reply: FastifyReply, result: object) {
  return reply.status("needsConfirmation" in result ? 202 : 200).send(result);
}

function sendArchive(reply: FastifyReply, download: ArchiveDownload) {
  return reply
    .header("content-type", "application/zip")
    .header("content-disposition", `attachment; filename="${download.name}-${download.version.slice(0, 8)}.zip"`)
    .header("cache-control", "no-store")
    .header("x-ferry-version", download.version)
    .send(download.zip);
}

/** 日志里的地址:去掉查询串里的交接令牌 */
export function redactUrl(url: string): string {
  return url.replace(/([?&]handoff=)[^&#]*/g, "$1<redacted>");
}
