import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { DokployPlatform, type ResourceLimits } from "./adapters/dokploy";
import { DokployClient } from "./adapters/dokploy-client";
import { FsArchiveStore } from "./adapters/archive-store";
import { HttpHealthChecker, probeGateway } from "./adapters/health";
import { GitleaksScanner } from "./adapters/gitleaks";
import { AuditLog } from "./audit/log";
import { AccessLog } from "./access/log";
import { DailyBackup } from "./backup/daily";
import { DockerCleanup } from "./images/cleanup";
import { Alerts } from "./alerts";
import { AppMonitor } from "./monitor/app-monitor";
import { MemoryOutageStore, type OutageStore } from "./monitor/store";
import { AppStorage } from "./storage/app-storage";
import { MemoryStorageStore, type StorageStore } from "./storage/store";
import { PostgresStorageStore } from "./db/postgres-storage-store";
import { PostgresOutageStore } from "./db/postgres-outage-store";
import { MemoryAuditStore, type AuditStore } from "./audit/store";
import { PostgresAuditStore } from "./db/postgres-audit-store";
import { Gateway, HEALTH_HEADER, healthToken } from "./gateway/gateway";
import { setupGateway } from "./gateway/setup";
import { MemoryDirectory } from "./adapters/directory";
import { createFakeAdapters } from "./adapters/fake";
import type { Adapters, HealthChecker } from "./adapters/types";
import { buildServer } from "./api/server";
import { AnalyticsService } from "./analytics/service";
import { TemplateLibrary } from "./templates";
import { loadConfig } from "./config";
import { createIdentity } from "./identity";
import { AuthService } from "./auth/service";
import { MemoryAuthStore, type AuthStore } from "./auth/store";
import { PostgresAuthStore } from "./db/postgres-auth-store";
import { LogNotifier } from "./adapters/log-notifier";
import { NotificationCenter } from "./notify/center";
import { DingTalkNotifier } from "./notify/dingtalk";
import { AppNotifier } from "./notify/app-notify";
import { MemoryNotificationStore, type NotificationStore } from "./notify/store";
import { PostgresNotificationStore } from "./db/postgres-notification-store";
import { consoleUrlOf, PublisherService } from "./service";
import { Engine } from "./workflow/engine";
import { openDatabase, PostgresStore } from "./db/postgres-store";
import { PostgresOrgStore } from "./db/postgres-org-store";
import { MemoryOrgStore, type OrgStore } from "./org/store";
import { Organization } from "./org/service";
import { DingTalkSync } from "./org/dingtalk-sync";
import { DingTalkSettings } from "./dingtalk/settings";
import { MemoryDingTalkSettingsStore, type DingTalkSettingsStore } from "./dingtalk/store";
import { PostgresDingTalkSettingsStore } from "./db/postgres-dingtalk-settings-store";
import { MemoryStore, type Store } from "./workflow/store";
import { SecretBox } from "./secrets";
import { PostgresSetupStore } from "./db/postgres-setup-store";
import { MemorySetupStore, type SetupStore } from "./setup/store";
import { checkInstance, resolveInstance } from "./setup/instance";
import { ensureSetupCode, removeSetupCodeFile } from "./setup/code";
import { lookupIpv4, pingFerry } from "./setup/probe";
import { SetupService } from "./setup/service";
import { CertificateManager } from "./setup/certificate-manager";
import { SelfCheck } from "./setup/selfcheck";
import { servedCertificate } from "./setup/served";
import { SetupWizard } from "./setup/wizard";
import { createShutdown, exitOnSignals } from "./shutdown";
import { describeDatabase, formatStartupSummary, prettyLogStream, StartupNotices, useColor } from "./terminal";
import { resolveRuntimeVersion, UpdateChecker } from "./update/checker";

const config = loadConfig();

// 在终端里运行时日志用可读格式,并在启动完成后打印摘要;在容器里(输出不是终端)保持 JSON 日志
const pretty = Boolean(process.stdout.isTTY);
const notices = new StartupNotices(pretty);

if (config.DEV_AUTH === "true") {
  notices.warn("DEV_AUTH=true:可以用 x-ferry-user 请求头冒充任何人", "DEV_AUTH=true:没带凭据的请求可以用 x-ferry-user 请求头冒充任何人,只能用于本地开发");
}

// 代码包保存在本地目录;FERRY_PLATFORM=dokploy 时部署平台和健康检查是真实的
// 登录网关的密钥:签网关 cookie、算健康检查口令
if (!config.GATEWAY_SECRET) {
  notices.warn("未设置 GATEWAY_SECRET:重启后访问应用要重新跳转登录", "未设置 GATEWAY_SECRET:本次随机生成,服务重启后访问应用要重新跳转登录一次");
}
const gatewaySecret = config.GATEWAY_SECRET ?? randomBytes(32).toString("hex");

let store: Store;
let orgStore: OrgStore = new MemoryOrgStore();
let authStore: AuthStore = new MemoryAuthStore();
let auditStore: AuditStore = new MemoryAuditStore();
let setupStore: SetupStore = new MemorySetupStore();
let dingtalkStore: DingTalkSettingsStore = new MemoryDingTalkSettingsStore();
let notificationStore: NotificationStore = new MemoryNotificationStore();
let outageStore: OutageStore = new MemoryOutageStore();
let storageStore: StorageStore = new MemoryStorageStore();
if (config.DATABASE_URL) {
  // 启动时自动执行尚未执行的数据库迁移
  const database = await openDatabase(config.DATABASE_URL);
  store = new PostgresStore(database.db);
  orgStore = new PostgresOrgStore(database.db);
  authStore = new PostgresAuthStore(database.db);
  auditStore = new PostgresAuditStore(database.db);
  setupStore = new PostgresSetupStore(database.db);
  dingtalkStore = new PostgresDingTalkSettingsStore(database.db);
  notificationStore = new PostgresNotificationStore(database.db);
  outageStore = new PostgresOutageStore(database.db);
  storageStore = new PostgresStorageStore(database.db);
} else {
  notices.warn("未设置 DATABASE_URL:内存存储,重启后数据丢失", "未设置 DATABASE_URL,使用内存存储:服务重启后应用和发布记录都会丢失");
  store = new MemoryStore();
}

// 应用的访问记录(任务 2.14):登录网关放行时只记在内存里,每分钟写一次库;Ferry 退出前再写一次(见下面的 shutdown)
const access = new AccessLog(store);
setInterval(() => {
  void access.flush().catch((err: Error) => console.error(`写入访问记录失败(下一分钟重试): ${err.message}`));
}, 60_000).unref();

// 地址配置:环境变量优先,其次是设置向导写进数据库的(docs/setup-wizard.md)。还没完成初始化时只开放设置向导
const instance = resolveInstance(process.env, config, await setupStore.getSettings());
checkInstance(instance, config);
// 设置向导第 7 步完成后在本进程里变成 true:向导关闭、开始按域名分流(docs/setup-wizard.md“未初始化模式”)
let completed = instance.initialized;
if (instance.initialized) {
  await removeSetupCodeFile(config.SETUP_CODE_FILE);
} else {
  await ensureSetupCode(setupStore, config.SETUP_CODE_FILE, (m) => notices.info(m));
  if (instance.switched) {
    notices.warn("设置向导还没完成", "已切到正式地址、设置向导还没完成:Ferry 照常运行,向导(/setup)也开放");
  } else {
    notices.warn("未完成初始化:登录、控制台、MCP、上传、登录网关都暂停", "未完成初始化:只开放设置向导(/setup)和 /healthz,登录、控制台、MCP、上传、登录网关都暂停");
  }
}

// 组织架构:权限判定读内存里的这一份,由 Organization 从数据库读出(人员和部门由管理员在控制台维护)
const directory = new MemoryDirectory();
// 审计日志(任务 3.3):操作人的姓名在记录时从组织架构查好存下来
const audit = new AuditLog(auditStore, directory);
// 通知和告警(任务 3.12):存进数据库在控制台里看(站内通知);NOTIFY_VIA=log 时另外写进服务日志
const notifications = new NotificationCenter(notificationStore, config.NOTIFY_VIA === "log" ? [new LogNotifier()] : [], {
  audit,
  nameOf: (id) => directory.nameOf(id),
});
await notifications.init();
const adapters: Adapters = {
  ...createFakeAdapters(),
  archives: new FsArchiveStore(config.ARCHIVE_DIR),
  directory,
  notifier: notifications,
};
// 线上应用监控(任务 5.1)用的健康检查:只请求一次;接了 Dokploy 时换成真实的
let singleCheck: HealthChecker = adapters.health;
let scannerStatus = "关闭(SECRET_SCAN=off)";
if (config.SECRET_SCAN === "gitleaks") {
  // 找不到 gitleaks 时直接退出,而不是带着不扫描的发布流程跑起来
  const scanner = new GitleaksScanner({ binary: config.GITLEAKS_PATH });
  const version = await scanner.version().catch((err: Error) => {
    throw new Error(`${err.message}。请安装 gitleaks(macOS:brew install gitleaks)或设置 GITLEAKS_PATH;临时试用可以设 SECRET_SCAN=off`);
  });
  scannerStatus = `gitleaks ${version}`;
  adapters.scanner = scanner;
} else {
  notices.warn("SECRET_SCAN=off:发布前不扫描密钥", "SECRET_SCAN=off:发布前不扫描密钥,只能用于临时试用");
}
if (config.FERRY_PLATFORM === "dokploy") {
  if (!config.DOKPLOY_URL || !config.DOKPLOY_API_KEY) {
    throw new Error("FERRY_PLATFORM=dokploy 时必须设置 DOKPLOY_URL 和 DOKPLOY_API_KEY");
  }
  adapters.platform = new DokployPlatform(
    new DokployClient({ baseUrl: config.DOKPLOY_URL, apiKey: config.DOKPLOY_API_KEY }),
    {
      https: instance.appsUrlScheme === "https",
      appsDomain: instance.appsDomain,
      backupKeep: config.BACKUP_KEEP,
      appLimits: limits(config.APP_CPU_LIMIT, config.APP_MEMORY_LIMIT_MB),
      databaseLimits: limits(config.DB_CPU_LIMIT, config.DB_MEMORY_LIMIT_MB),
      keepImages: config.APP_IMAGE_KEEP > 0,
    },
  );
  const healthOptions = {
    gateway: config.HEALTHCHECK_GATEWAY,
    tlsPort: config.HEALTHCHECK_TLS_PORT,
    // 登录网关的健康检查口令,和网关用同一个密钥按域名计算
    extraHeaders: (host: string) => ({ [HEALTH_HEADER]: healthToken(gatewaySecret, host) }),
  };
  adapters.health = new HttpHealthChecker({ ...healthOptions, timeoutMs: config.HEALTHCHECK_TIMEOUT_SECONDS * 1000 });
  singleCheck = new HttpHealthChecker({ ...healthOptions, timeoutMs: 0, requestTimeoutMs: 10_000 });
}

// 应用密钥的加密密钥。用数据库时必须固定,否则重启后已保存的密钥都解不开:
// 没设置时照常启动,只是不能保存密钥,已有密钥的应用发布会失败(按平台问题)。只用内存存储时随机生成
let secretBox: SecretBox | undefined;
if (config.SECRETS_KEY) {
  secretBox = new SecretBox(config.SECRETS_KEY);
} else if (config.DATABASE_URL) {
  notices.warn("未设置 SECRETS_KEY:不能保存应用密钥", "未设置 SECRETS_KEY:控制台上不能保存应用密钥,已有密钥的应用发布会失败。生成:openssl rand -hex 32");
} else {
  secretBox = SecretBox.random();
}

// 给平台管理员的告警(任务 3.5):发布连续失败、迁移前备份失败、部署平台出错、后台任务失败
// ADMIN_USERS 里的人始终是管理员;其余管理员在控制台上设置,告警每次发送时现取
const adminIds = new Set(config.ADMIN_USERS.split(",").map((id) => id.trim()).filter(Boolean));
const alerts = new Alerts(adapters.notifier, () => [...new Set([...adminIds, ...directory.adminIds()])], {
  cooldownMs: config.ALERT_COOLDOWN_MINUTES * 60_000,
});

// Ferry 对浏览器和 agent 的地址:上传地址、控制台地址、允许的来源都按它来,只在这里算一次
const ferryUrl = instance.publicUrl ?? `http://127.0.0.1:${config.PORT}`;
// agent 上传代码包用的地址:agent 和浏览器访问 Ferry 的地址不同(如 agent 在容器里)时单独设置
const agentUrl = config.AGENT_URL ?? ferryUrl;
// 没设 PUBLIC_URL 和 AGENT_URL 时只有本机直接运行的 agent 能访问上传地址:本机开发的正常情况,终端里在启动摘要的上传地址后面提示;
// 不在终端里(没有摘要)时单独输出一条。agent 在 Docker 容器里时设 AGENT_URL;不要改 PUBLIC_URL,浏览器登录要用它
const localOnlyUpload = !instance.publicUrl && !config.AGENT_URL;
if (instance.initialized && localOnlyUpload && !pretty) {
  console.warn(
    `未设置 PUBLIC_URL:上传地址和控制台地址用 ${ferryUrl},只有本机直接运行的 agent 能访问上传地址。` +
      "agent 在 Docker 容器里时,设 AGENT_URL 为它访问 Ferry 用的地址(如 http://host.docker.internal:18081);不要改 PUBLIC_URL,浏览器登录要用它",
  );
}

const templates = new TemplateLibrary();
const engine = new Engine(store, adapters, {
  maxFixAttempts: config.MAX_FIX_ATTEMPTS,
  appsUrlScheme: instance.appsUrlScheme,
  templates,
  secretBox,
  audit,
  alerts,
  consoleUrl: consoleUrlOf(ferryUrl),
});
const monitor = new AppMonitor({
  store,
  outages: outageStore,
  platform: adapters.platform,
  health: singleCheck,
  healthPath: (name) => service.healthcheckPath(name),
  // 随便一个不存在的域名,Traefik 正常时返回 404
  gatewayUp: async () => (await probeGateway(new URL(config.HEALTHCHECK_GATEWAY), "ferry-monitor.invalid", "/")).status !== 0,
  notifier: notifications,
  alerts,
  directory,
  escalateMs: config.APP_DOWN_ALERT_MINUTES * 60_000,
});
await monitor.init();
// 应用文件空间的上限和用量(任务 5.11)
const storage = new AppStorage({ store: storageStore, apps: store, directory: adapters.directory, platform: adapters.platform, notifier: notifications, alerts, audit });
await storage.init();
const service: PublisherService = new PublisherService(store, engine, adapters, {
  appsDomain: instance.appsDomain,
  appsUrlScheme: instance.appsUrlScheme,
  maxAppsPerUser: config.MAX_APPS_PER_USER,
  publicUrl: ferryUrl,
  agentUrl,
  uploadTtlMs: config.UPLOAD_TTL_MINUTES * 60_000,
  archiveGraceMs: config.ARCHIVE_GRACE_HOURS * 3600_000,
  imageKeep: config.APP_IMAGE_KEEP,
  templates,
  secretBox,
  audit,
  access,
  alerts,
  storage,
  outageOf: (name) => monitor.outageOf(name),
});

const publicUrl = new URL(ferryUrl);
const allowedOrigins = new Set([
  publicUrl.origin,
  ...config.ALLOWED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean),
]);
// 本机地址 127.0.0.1 和 localhost 都能打开登录页
if (publicUrl.hostname === "127.0.0.1") allowedOrigins.add(publicUrl.origin.replace("127.0.0.1", "localhost"));
// 统一初始密码:没有自己密码的员工用它首次登录(管理员除外),第一次启动时生成。
// 明文加密保存(管理员要能再次查看),所以要有 SECRETS_KEY;没有时不开,管理员逐个生成专属初始密码
const auth = new AuthService(
  authStore,
  directory,
  { sessionTtlMs: config.SESSION_DAYS * 24 * 3600_000 },
  audit,
  secretBox && { box: secretBox, isAdmin: async (userId) => adminIds.has(userId) || (await directory.isAdmin(userId)) },
);
await auth.initInitialPassword();
// 人员和部门:启动时从数据库读进内存,之后每分钟重读一次(命令行建的管理员不用重启就能登录)
// 钉钉配置在下面建好;配置了凭据时,从钉钉来的人员和部门在控制台上只读
let dingtalkSettings: DingTalkSettings | undefined;
const organization = new Organization(orgStore, directory, audit, {
  fixedAdmins: adminIds,
  revokeAccess: async (userId) => void (await auth.endAccess(userId)),
  dingtalkSync: () => dingtalkSettings?.configured() ?? false,
});
await organization.reload();
await auth.reloadPasswordEpochs();
setInterval(() => {
  void organization.reload().catch((err: Error) => console.error(`重新读取组织架构失败: ${err.message}`));
  void auth.reloadPasswordEpochs().catch((err: Error) => console.error(`重新读取密码状态失败: ${err.message}`));
}, 60_000).unref();
// 钉钉通讯录同步(任务 3.9、3.10):凭据在控制台“钉钉”页配置(没有时用 DINGTALK_APP_KEY、DINGTALK_APP_SECRET)。
// 每分钟检查一次,开着且到了同步周期就同步;启动后第一次推迟 2 分钟(钉钉建议定时任务避开整点高峰)
const dingtalk = new DingTalkSync(() => dingtalkSettings?.source(), organization, alerts);
dingtalkSettings = new DingTalkSettings({
  store: dingtalkStore,
  box: secretBox,
  env: {
    appKey: config.DINGTALK_APP_KEY,
    appSecret: config.DINGTALK_APP_SECRET,
    syncMinutes: config.DINGTALK_SYNC_MINUTES,
    agentId: config.DINGTALK_AGENT_ID,
  },
  organization,
  sync: dingtalk,
  audit,
  apiUrl: config.DINGTALK_API_URL,
  tokenUrl: config.DINGTALK_TOKEN_URL,
});
await dingtalkSettings.init();
// 钉钉工作通知(任务 3.12):在“钉钉”页填了 AgentId 就推送;收件人按同步下来的钉钉 userid
{
  const settings = dingtalkSettings;
  notifications.addSender(
    new DingTalkNotifier({
      messenger: () => settings.messenger(),
      pushKinds: () => notifications.pushKinds(),
      dingtalkIdOf: (id) => directory.dingtalkIdOf(id), consoleUrl: ferryUrl }),
  );
}
// 应用发钉钉通知(任务 3.17):应用后端带发布时注入的令牌调用 /__ferry/notify,以 Ferry 的钉钉应用发出
const appNotifier = new AppNotifier({
  store: notificationStore,
  settings: () => notifications.appNotifySettings(),
  messenger: () => dingtalkSettings.messenger(),
  directory,
  canView: (app, viewer) => service.canView(app, viewer),
  tokenMatches: secretBox ? (app, token) => secretBox.appTokenMatches(app, token) : undefined,
  appUrl: (app) => `${instance.appsUrlScheme}://${app.host}`,
});
if (instance.initialized) {
  const settings = dingtalkSettings;
  dingtalk.delayFirstRun(settings.syncMinutes() * 60_000, 120_000);
  setInterval(() => {
    if (settings.syncEnabled()) dingtalk.tick(settings.syncMinutes() * 60_000);
  }, 60_000).unref();
}
// 第一个管理员怎么登录:用数据库时用命令行建(pnpm set-password <手机号> --name <姓名>);
// 内存存储(本地临时试用)时命令行连不上,组织架构是空的就建一个管理员,初始密码打印在这里
if (instance.initialized && !config.DATABASE_URL && directory.adminIds().length === 0) {
  const { userId } = await organization.bootstrapAdmin({ name: "管理员", mobile: "13800000000" });
  const password = await auth.resetPassword(undefined, userId);
  // 密码只在这里输出一次,摘要里不重复
  notices.warn(
    "临时管理员:手机号 13800000000,初始密码见上方",
    `管理员(手机号 13800000000)的初始密码:${password}(内存存储,只用于本地试用;第一次登录后要改)`,
  );
} else if (instance.initialized && adminIds.size === 0 && directory.adminIds().length === 0) {
  notices.warn("还没有平台管理员:pnpm set-password <手机号> --name <姓名>", "还没有平台管理员:用 pnpm set-password <手机号> --name <姓名> 建第一个");
}
const gateway = new Gateway(service, directory, {
  secret: gatewaySecret,
  ferryUrl: publicUrl.origin,
  appsScheme: instance.appsUrlScheme,
  appCookieTtlMs: config.GATEWAY_COOKIE_HOURS * 3600_000,
  ticketTtlMs: 60_000,
  now: () => new Date(),
  sessionEpoch: (userId) => auth.sessionEpoch(userId),
  onAllowed: (appName, userId) => access.record(appName, userId),
});
// Traefik 访问 /authz 的地址:写网关配置用,设置向导装证书后也用它重写一次网关配置来触发 Traefik 加载
const authAddress = config.GATEWAY_AUTH_URL ?? `http://host.docker.internal:${config.PORT}/authz`;
// 本进程的标识:设置向导的 /api/setup/ping 返回它,用来确认请求到的是这台服务器上的这个 Ferry
const instanceId = randomBytes(16).toString("hex");
const identity = createIdentity({ auth, directory, adminIds, devAuth: config.DEV_AUTH === "true", allowedOrigins });
/** 按新的地址配置重启:先把响应发出去再退出,容器里由 Docker 的 restart: unless-stopped 拉起来 */
function restart(reason: string): void {
  console.warn(`${reason},Ferry 退出以按新配置启动(本机 tsx watch 不会自动拉起,要手动重启)`);
  setTimeout(() => void shutdown(0), 500).unref();
}

// 控制台的“证书”页:有正式地址时才有。Traefik 实际出示的证书只在接了 Dokploy 时能读
const tlsGateway = new URL(config.HEALTHCHECK_GATEWAY).hostname;
const certificates = instance.publicUrl
  ? new CertificateManager({
      store: setupStore,
      platform: adapters.platform,
      publicUrl: instance.publicUrl,
      appsDomain: instance.appsDomain,
      fixedByEnv: ["PUBLIC_URL", "APPS_URL_SCHEME"].some((name) => (process.env[name]?.trim() ?? "") !== ""),
      authAddress,
      served: (host) =>
        config.FERRY_PLATFORM === "dokploy" ? servedCertificate(tlsGateway, config.HEALTHCHECK_TLS_PORT, host) : Promise.resolve(undefined),
      restart: () => restart("在控制台装好证书、切到了 https"),
      audit: (actorId, detail) => audit.record(actorId, "certificate.install", undefined, detail),
    })
  : undefined;

const runtimeVersion = resolveRuntimeVersion({
  version: config.FERRY_VERSION,
  commit: config.FERRY_COMMIT,
  image: process.env.FERRY_IMAGE,
});
const updates = new UpdateChecker({
  currentVersion: runtimeVersion.version,
  currentCommit: runtimeVersion.commit,
  enabled: config.UPDATE_CHECK_ENABLED === "true",
  repo: config.UPDATE_CHECK_REPO,
  apiUrl: config.UPDATE_CHECK_API_URL,
  imageRepo: config.FERRY_IMAGE_REPO,
});

const setupService = new SetupService(setupStore);
const server = buildServer(service, identity, {
  logStream: pretty ? prettyLogStream() : undefined,
  certificates,
  updates,
  analytics: new AnalyticsService(store, directory),
  notifications,
  appNotifier,
  storage,
  version: runtimeVersion.version,
  maxArchiveBytes: config.MAX_ARCHIVE_MB * 1024 * 1024,
  gateway,
  auth: {
    service: auth,
    directory,
    organization,
    dingtalk,
    dingtalkSettings,
    routes: { allowedOrigins, secureCookie: publicUrl.protocol === "https:" },
    // 有正式地址时元数据只用 Ferry 自己的地址,不信任请求里伪造的 Host;本机开发时按请求的 Host
    oauth: { publicUrl: ferryUrl, trustedOrigins: instance.publicUrl ? [ferryUrl, agentUrl] : undefined },
  },
  hosts: {
    publicUrl: instance.publicUrl,
    agentUrl: config.AGENT_URL,
    appsDomain: instance.appsDomain,
    appsScheme: instance.appsUrlScheme,
  },
  setup: {
    service: setupService,
    initialized: () => completed,
    switched: () => instance.switched && !completed,
    instanceId,
    wizard: instance.initialized
      ? undefined
      : new SetupWizard(setupStore, adapters.platform, {
          instanceId,
          authAddress,
          dns: { lookup: lookupIpv4, ping: (host) => pingFerry("http", host) },
          httpsPing: (host) => pingFerry("https", host),
          // 自检要真的部署一个应用、经 Traefik 访问它:只在接了 Dokploy、已经切到正式地址时有
          selfCheck:
            instance.switched && instance.publicUrl && config.FERRY_PLATFORM === "dokploy"
              ? new SelfCheck({
                  service,
                  probe: (host, path, options) =>
                    probeGateway(new URL(config.HEALTHCHECK_GATEWAY), host, path, { ...options, tlsPort: config.HEALTHCHECK_TLS_PORT }),
                  publicUrl: instance.publicUrl,
                  appsDomain: instance.appsDomain,
                })
              : undefined,
          createAdmin: async ({ orgName, name, mobile, password }) => {
            const { userId } = await organization.bootstrapAdmin({ name, mobile, orgName, via: "setup" });
            await auth.setPasswordFromSetup(userId, password);
            return { userId };
          },
          audit: (action, detail) => audit.record(undefined, action, undefined, { ...detail, via: "setup" }),
          onComplete: () => {
            completed = true;
            void removeSetupCodeFile(config.SETUP_CODE_FILE).catch((err: Error) => console.error(`删除设置码文件失败: ${err.message}`));
            console.warn("设置向导已完成:向导关闭,开始按域名分流");
          },
          restart: () => restart("设置向导写入了正式地址"),
        }),
  },
});
// 退出前先停止接受新请求,再把访问记录写库
const shutdown = createShutdown({
  close: () => server.close(),
  // 访问记录写库,同时等还没发完的钉钉通知(都有超时上限)
  flush: () => Promise.all([access.flush(), notifications.drain()]),
  exit: (code) => process.exit(code),
  log: (m) => server.log.error(m),
});
exitOnSignals(shutdown);
// 上次确认后执行到一半就退出的确认单记为失败。要在接受请求之前做,不然会把刚确认、正在执行的也算进去
await service.failInterruptedConfirmations();
await server.listen({ port: config.PORT, host: config.HOST });

// 写入登录网关的 Traefik 配置,并让已有应用的域名都挂上网关。失败只记日志并定时重试,不让 Ferry 退出
// 还没切到正式地址时不碰 Traefik 和已有应用:那时还没有正式域名,登录网关也不工作。
// 切换之后、向导完成之前就要做:第 6 步的自检要走登录网关
let gatewayReady: boolean | undefined;
// 首次配置时的问题(比如有应用的域名没挂上网关),写进启动摘要
let gatewayIssue: string | undefined;
if ((instance.initialized || instance.switched) && config.FERRY_PLATFORM === "dokploy") {
  gatewayReady = await setupGateway(
    adapters.platform,
    service,
    authAddress,
    { info: (m) => server.log.info(m), error: (m) => server.log.error(m) },
    {
      onStatus: (error) => {
        if (gatewayReady === undefined) gatewayIssue = error;
        return alerts.jobStatus("登录网关配置", error);
      },
    },
  );
  // 网关容器被重建(升级 Dokploy、改 Traefik 设置)后,它接入的应用网络会丢,应用全成 502。
  // 每分钟查一次(只是一次接口调用;缺了才去服务器上接),出事后最多一分钟恢复
  setInterval(() => {
    service
      .allAppNames()
      .then((names) => adapters.platform.ensureGatewayNetworks(names))
      .then(() => alerts.jobStatus("把网关接入应用网络"))
      .catch((err: Error) => {
        server.log.error(`把网关接入应用网络失败: ${err.message}`);
        // 接不上时所有应用都是 502;一直失败只告警一次,恢复时再告诉一声
        return alerts.jobStatus("把网关接入应用网络", `${err.message}(应用可能都无法访问)`);
      });
  }, 60_000).unref();
}

// 线上应用监控(任务 5.1):每分钟检查一遍。启动后等两分钟:服务器刚重启时应用也还在启动
if ((instance.initialized || instance.switched) && config.FERRY_PLATFORM === "dokploy") {
  const check = () => void monitor.tick().catch((err: Error) => server.log.error(`检查线上应用失败: ${err.message}`));
  setTimeout(() => {
    check();
    setInterval(check, 60_000).unref();
  }, 120_000).unref();
}

// 证书到期提醒:启动一分钟后查一次,之后每天一次(不到 30 天提醒一次,不到 7 天每天都提醒)
// 向导切换地址之后就开始(完成向导不会重启,这时不开始的话要等下次重启)
if (certificates && (instance.initialized || instance.switched) && config.FERRY_PLATFORM === "dokploy") {
  const remind = () =>
    void certificates.remind((m) => alerts.send(m)).catch((err: Error) => server.log.error(`检查证书到期失败: ${err.message}`));
  setTimeout(remind, 60_000).unref();
  setInterval(remind, 24 * 3600_000).unref();
}

// 每天的定时本机备份(任务 2.16):每小时查一次,北京时间凌晨 3 点后备份当天的,失败的下个小时重试。
// Ferry 在容器里运行时(正式部署)也备份它自己的数据库和代码包;本机直接运行时只备份应用的
if ((instance.initialized || instance.switched) && config.FERRY_PLATFORM === "dokploy") {
  const inContainer = existsSync("/.dockerenv");
  if (!inContainer) server.log.info("Ferry 不在容器里运行:每天的定时备份只备份应用的数据库,不备份 Ferry 自己");
  const backups = new DailyBackup({
    platform: adapters.platform,
    apps: () => service.backupTargets(),
    self: inContainer ? { container: hostname(), archiveDir: resolve(config.ARCHIVE_DIR) } : undefined,
    alerts,
    log: { info: (m) => server.log.info(m), error: (m) => server.log.error(m) },
    keepDays: config.DAILY_BACKUP_KEEP_DAYS,
    minFreeBytes: config.BACKUP_MIN_FREE_GB * 1024 ** 3,
  });
  const backup = () => void backups.tick().catch((err: Error) => server.log.error(`定时备份出错: ${err.message}`));
  setTimeout(backup, 5 * 60_000).unref();
  setInterval(backup, 3600_000).unref();
}

// 应用文件占用(任务 5.11):启动 3 分钟后统计一次,之后每小时一次
if ((instance.initialized || instance.switched) && config.FERRY_PLATFORM === "dokploy") {
  const measure = () => void storage.tick().catch((err: Error) => server.log.error(`统计应用文件占用出错: ${err.message}`));
  setTimeout(measure, 3 * 60_000).unref();
  setInterval(measure, 3600_000).unref();
}

// 接管 Dokploy 的每晚 Docker 清理,留下应用各版本的镜像(任务 5.3)。每半小时查一次,到点才清理
if ((instance.initialized || instance.switched) && config.FERRY_PLATFORM === "dokploy" && config.APP_IMAGE_KEEP > 0) {
  const cleanup = new DockerCleanup({ platform: adapters.platform, alerts, log: { info: (m) => server.log.info(m) } });
  const tick = () => void cleanup.tick().catch((err: Error) => server.log.error(`Docker 清理出错: ${err.message}`));
  setTimeout(tick, 60_000).unref();
  setInterval(tick, 30 * 60_000).unref();
}

// 后台低频检查新版本(生产版本且开启检查时):启动 2 分钟后静默查一次,之后每 24 小时一次;失败不发告警
if (config.UPDATE_CHECK_ENABLED === "true" && runtimeVersion.version !== "dev") {
  const checkUpdate = () =>
    void updates
      .check()
      .then((res) => {
        if (res.status === "update_available" && res.latestVersion) {
          server.log.info(`发现 Ferry 新版本 ${res.latestVersion}(当前 ${res.currentVersion})`);
        }
      })
      .catch(() => {});
  setTimeout(checkUpdate, 120_000).unref();
  setInterval(checkUpdate, 24 * 3600_000).unref();
}

// 冷却期内被压下的告警,冷却期过了还没被新告警带出去的,单独补发
setInterval(() => void alerts.flush(), 60_000).unref();

// 定期垃圾回收:清理过期的浏览器会话、向导会话、废弃未上传的凭据,以及 Dokploy 上可能残留的全局临时任务。
// 单飞保护避免慢轮次重入叠加;启动时先串行执行完首次回收(等上次遗留的 running 脚本收尾),再恢复未完成发布。
let gcInFlight: Promise<void> | undefined;
const runMaintenanceGc = (scheduleMinAgeMs: number): Promise<void> => {
  if (gcInFlight) return gcInFlight;
  gcInFlight = Promise.all([
    auth.pruneExpiredSessions().catch((err: Error) => server.log.error(`清理过期登录会话失败: ${err.message}`)),
    setupService.pruneExpiredSessions().catch((err: Error) => server.log.error(`清理过期向导会话失败: ${err.message}`)),
    service.pruneExpiredUploads().catch((err: Error) => server.log.error(`清理过期上传凭据失败: ${err.message}`)),
    access.prune().catch((err: Error) => server.log.error(`清理过期访问记录失败: ${err.message}`)),
    notifications.prune().catch((err: Error) => server.log.error(`清理过期通知失败: ${err.message}`)),
    config.FERRY_PLATFORM === "dokploy" && (instance.initialized || instance.switched)
      ? adapters.platform
          .cleanupServerSchedules({ minAgeMs: scheduleMinAgeMs })
          .then((n) => {
            if (n > 0) server.log.info(`已清理 ${n} 个残留的 Dokploy 临时定时任务`);
          })
          .catch((err: Error) => server.log.error(`清理残留 Dokploy 临时任务失败: ${err.message}`))
      : Promise.resolve(),
  ])
    .then(() => undefined)
    .finally(() => {
      gcInFlight = undefined;
    });
  return gcInFlight;
};
await runMaintenanceGc(0);
setInterval(() => void runMaintenanceGc(30 * 60_000), 3600_000).unref();

// 继续执行上次没跑完的发布(进程重启前正在进行的)
const resumed = instance.initialized || instance.switched ? await service.resumeUnfinished() : [];
if (resumed.length > 0) server.log.info({ releases: resumed }, `继续执行 ${resumed.length} 个未完成的发布`);

// 启动摘要:放在最后,是终端里最后看到的一段。只在终端里打印,容器日志里已经有上面各条
if (pretty) {
  console.log(
    formatStartupSummary(
      {
        state: instance.initialized ? "initialized" : instance.switched ? "switched" : "setup",
        listen: `${config.HOST}:${config.PORT}`,
        ferryUrl,
        agentUrl,
        localOnlyUpload,
        setupCodeFile: instance.initialized ? undefined : config.SETUP_CODE_FILE,
        appsUrl: `${instance.appsUrlScheme}://<应用名>.${instance.appsDomain}`,
        storage: config.DATABASE_URL ? describeDatabase(config.DATABASE_URL) : "内存(重启后丢失)",
        platform: config.FERRY_PLATFORM === "dokploy" ? `Dokploy ${config.DOKPLOY_URL}` : "假平台(FERRY_PLATFORM=fake,不会真的部署)",
        gateway: gatewayReady === undefined ? undefined : gatewayReady ? "ready" : "retrying",
        gatewayIssue: gatewayReady ? gatewayIssue : undefined,
        scanner: scannerStatus,
        notifier: config.NOTIFY_VIA === "log" ? "控制台站内通知,另写进服务日志" : "控制台站内通知",
        resumed: resumed.length,
        warnings: notices.warnings.map((w) => w.summary),
      },
      useColor(),
    ),
  );
}

/** 0 表示不限制;只限制其中一项时另一项不限 */
function limits(cpus: number, memoryMb: number): ResourceLimits | null {
  if (!cpus && !memoryMb) return null;
  return { cpus, memoryMb };
}
