import { randomBytes } from "node:crypto";
import {
  APP_FILES_PATH,
  deleteVolumeScript,
  ensureVolumeScript,
  FILES_BACKUP_DIR,
  filesVolumeName,
  parseUsage,
  snapshotLines,
  usageScript,
} from "./app-files";
import { DokployError, type DokployClient } from "./dokploy-client";
import type { AppFilesUsage, Archive, CommandResult, DeployPlatform, RuntimeStatus, ServiceRuntime } from "./types";

/**
 * 对接真实 Dokploy(v0.31.3 实测)。各接口的用法和坑见 docs/dokploy-findings.md。
 *
 * - 创建前先按名称查找,找到就复用:建好资源、还没记下 ID 时进程退出,恢复后不会再建一个。
 *   为了不误用别人在 Dokploy 里手动建的项目,Ferry 建的项目统一加 `ferry-` 前缀。
 * - 应用和数据库建在项目的默认“环境”下。对外仍以项目 ID 作为引用(删除项目时要用),
 *   需要环境 ID 时在这里查。
 * - 不把 Dokploy 的响应内容放进报错信息,见 DokployError。
 * - 一次性命令和备份都用“手动触发的定时任务”执行:每次新建、触发、删除。
 */

export interface DokployPlatformOptions {
  /** 域名是否走 HTTPS。本机开发为 false;企业环境用泛域名证书时为 true */
  https?: boolean;
  /** 域名证书类型。本机开发为 none;企业环境用自有证书时为 custom */
  certificateType?: "none" | "letsencrypt" | "custom";
  /** 等待部署结束时的轮询间隔 */
  pollIntervalMs?: number;
  /** 单次部署(含等待之前的部署结束、等新容器启动)的最长等待时间 */
  deployTimeoutMs?: number;
  /** 构建完成后等新容器启动的最长时间(不超过 deployTimeoutMs 的剩余时间) */
  startTimeoutMs?: number;
  /** 新容器要连续运行这么久才算启动成功:启动即崩溃的容器会短暂显示为 Running(实测) */
  stableMs?: number;
  /** 构建失败时取多少行日志交给 agent */
  failureLogLines?: number;
  /** 一次性命令、备份的最长等待时间 */
  commandTimeoutMs?: number;
  /** 新建数据库用的镜像 */
  postgresImage?: string;
  /**
   * 备份存放的目录(Dokploy 所在服务器上):迁移前备份在 <数据库服务名>/ 下,每天的定时备份在 <数据库服务名>/daily/ 下,
   * Ferry 自己的在 _ferry-db/daily/、_ferry-archives/daily/ 下,应用上传的文件在 _app-files/<应用名>/ 下
   */
  backupRoot?: string;
  /** 每个数据库保留最近几份备份,更早的在备份成功后删除 */
  backupKeep?: number;
  /**
   * 挂在应用域名上的登录网关中间件。null 表示不挂(只用于单独测试适配器,
   * 那时没有运行 Ferry,挂上网关就访问不了应用)
   */
  gatewayMiddleware?: string | null;
  /**
   * 每个应用和每个数据库的资源上限,让单个应用耗尽 CPU 或内存时不影响其他应用和 Ferry。
   * null 表示不限制。超出内存上限的容器会被系统杀掉并重启;CPU 只会被限速
   */
  appLimits?: ResourceLimits | null;
  /**
   * 网络隔离(任务 3.2):每个应用和它的数据库放在自己的网络 ferry-<应用名> 里,不接入 dokploy-network,
   * 连不到 Dokploy、别的应用和别的应用的数据库。Traefik 接入每个应用的网络来转发请求。默认开启
   */
  isolateApps?: boolean;
  /** Dokploy 的 Traefik 容器名 */
  traefikContainer?: string;
  /**
   * 应用的上级域名(应用地址是 <应用名>.<appsDomain>)。给了才在网关配置里加应用页面调用 Ferry 接口的路由
   * (应用域名下的 /__ferry/ 直接转给 Ferry,任务 3.16)
   */
  appsDomain?: string;
  databaseLimits?: ResourceLimits | null;
  /** 部署成功的版本留下镜像,回滚时直接切换(任务 5.3)。false 时不留,回滚都重新构建。默认开启 */
  keepImages?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface ResourceLimits {
  /** CPU 核数,可以是小数,如 0.5;0 表示不限制 */
  cpus: number;
  /** 0 表示不限制 */
  memoryMb: number;
}

/**
 * Dokploy 原样把这两个字段交给 Docker:CPU 是纳核(1 核 = 10^9),内存是字节(实测,见 dokploy-findings.md)。
 * 预留值为空:本机和小规模部署不需要预留,只要上限
 */
function limitFields(limits: ResourceLimits | null) {
  return {
    cpuLimit: limits?.cpus ? String(Math.round(limits.cpus * 1e9)) : null,
    memoryLimit: limits?.memoryMb ? String(Math.round(limits.memoryMb * 1024 * 1024)) : null,
    cpuReservation: null,
    memoryReservation: null,
  };
}

const PROJECT_PREFIX = "ferry-";
const COMMAND_SCHEDULE_PREFIX = "ferry-command-";
const BACKUP_SCHEDULE_PREFIX = "ferry-backup-";
/** 不会自动触发的 cron 表达式,配合 enabled: false,只靠手动触发 */
const NEVER = "0 0 1 1 *";
/** 拼进备份脚本的名称只允许这些字符,防止注入 */
const SAFE_NAME = /^[a-zA-Z0-9._-]+$/;
/** 每个版本的镜像标签:<appName>:ferry-<版本> */
const IMAGE_TAG_PREFIX = "ferry-";
/** 模板的 Dockerfile 给应用镜像加的标记,每晚清理时留下带它的镜像 */
export const APP_IMAGE_LABEL = "ferry.app";
const IMAGE_MISSING = "FERRY_IMAGE_MISSING";
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** 定时备份的脚本输出里带这个前缀的一行是给 Ferry 读的结果 */
const DAILY_MARK = "FERRY_DAILY_BACKUP";

interface DokployProject {
  projectId: string;
  name: string;
  environments?: DokployEnvironment[];
}

interface DokployEnvironment {
  environmentId: string;
  name: string;
  isDefault?: boolean;
  applications?: { applicationId: string; name: string; appName: string }[];
  postgres?: { postgresId: string; name: string; appName: string }[];
}

interface DokployPostgres {
  postgresId: string;
  appName: string;
  networkIds?: string[] | null;
  detachDokployNetwork?: boolean;
  databaseName: string;
  databaseUser: string;
  databasePassword: string;
  applicationStatus: string;
}

interface DokploySchedule {
  scheduleId: string;
  name: string;
  enabled?: boolean;
  cronExpression?: string;
  createdAt?: string;
  deployments?: { deploymentId: string; status: string }[];
}

/**
 * docker.getServiceContainersByAppName 的一项:Swarm 服务的一个任务(容器)。
 * 注意 `state` 是期望状态,还在启动的容器也是 "running";实际状态要看 `currentState`,如 "Running 9 seconds ago"。
 */
interface DokployServiceTask {
  containerId: string;
  state: string;
  currentState: string;
  /** 退出的原因,如 task: non-zero exit (137) */
  error?: string;
}

function isActuallyRunning(task: DokployServiceTask): boolean {
  return task.currentState.startsWith("Running");
}

const NETWORK_PREFIX = "ferry-";

/** 应用自己的网络名 */
function appNetworkName(name: string): string {
  return `${NETWORK_PREFIX}${name}`;
}

/** 部署平台上已经没有这个资源(删除时可以当作已经删掉) */
function isNotFound(err: unknown): boolean {
  return err instanceof DokployError && err.status === 404;
}

/** 容器已经退出(启动后崩溃) */
function hasExited(task: DokployServiceTask): boolean {
  return /^(Failed|Complete|Rejected)/.test(task.currentState);
}

const TIMESTAMPED = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) ?(.*)$/;

const STATE_PREFIX = "FERRY_STATE";
const RESTARTED_NOTE = "(容器启动后退出,被反复重启;下面是最后一次启动的输出)\n";

/**
 * 把读退出容器的一次性任务的输出整理成给 agent 看的日志:退出码、运行了多久、最后一次启动的输出。
 * 应用什么都没输出就退出时(比如忘了调用 listen,退出码 0),光给空日志 agent 无从下手,所以按退出码补一句说明。
 * 没找到退出的容器时返回 undefined
 */
export function describeExitedContainer(raw: string): string | undefined {
  const lines = raw.split("\n");
  const field = (name: string) => {
    for (const line of lines) {
      const m = new RegExp(`${STATE_PREFIX} "${name}": "?([^",]*)"?`).exec(line);
      if (m) return m[1];
    }
    return undefined;
  };
  // 一次性任务的日志里还有 Dokploy 自己加的行,只留 docker logs 输出的(每行以时间戳开头)
  const output = lines.filter((line) => TIMESTAMPED.test(line));
  const exitCode = field("ExitCode");
  if (exitCode === undefined && output.length === 0) return undefined;

  const facts: string[] = [];
  if (exitCode !== undefined) facts.push(`退出码 ${exitCode}`);
  const started = Date.parse(field("StartedAt") ?? "");
  const finished = Date.parse(field("FinishedAt") ?? "");
  if (Number.isFinite(started) && Number.isFinite(finished) && finished >= started) {
    facts.push(`运行了约 ${((finished - started) / 1000).toFixed(1)} 秒`);
  }
  const explain: string[] = [];
  if (field("OOMKilled") === "true") {
    explain.push("进程因为超出内存上限被系统结束:减少内存占用(比如不要一次把整张表读进内存),或请平台管理员调高上限");
  } else if (exitCode === "0") {
    explain.push(
      "退出码 0 表示程序自己运行完就正常结束了,不是报错:应用要一直运行并监听 PORT。" +
        "常见原因是没有调用 server.listen(...),或者 listen 写在了没有执行到的分支或函数里",
    );
  }
  let last = output.length > 0 ? lastStartLogs(output.join("\n")) : "";
  if (last.startsWith(RESTARTED_NOTE)) {
    last = last.slice(RESTARTED_NOTE.length);
    facts.push("被反复重启");
  }
  const head = `(应用启动后退出${facts.length > 0 ? `,${facts.join(",")}` : ""}`;
  if (output.length === 0) return [`${head},没有任何输出)`, ...explain].join("\n");
  return [`${head};下面是它最后一次启动的输出)`, ...explain, last].join("\n");
}

/**
 * 整理启动失败时的应用日志。Swarm 反复重启崩溃的容器,读到的日志是几次启动的输出混在一起,
 * 每行带着 Docker 加的时间戳,顺序也可能是乱的。按时间排好,只保留最后一次启动的输出,去掉时间戳。
 * 相邻两行间隔超过 2 秒就算另一次启动。
 */
export function lastStartLogs(raw: string): string {
  const lines = raw.split("\n").filter((line) => line.trim());
  const parsed = lines.map((line) => {
    const m = TIMESTAMPED.exec(line);
    return m ? { at: Date.parse(m[1]!), text: m[2]! } : undefined;
  });
  if (parsed.some((p) => p === undefined) || parsed.length === 0) return raw;
  const sorted = (parsed as { at: number; text: string }[]).sort((a, b) => a.at - b.at);
  let start = 0;
  for (let i = 1; i < sorted.length; i++) if (sorted[i]!.at - sorted[i - 1]!.at > 2000) start = i;
  const last = sorted.slice(start).map((p) => p.text);
  const note = start > 0 ? RESTARTED_NOTE : "";
  return note + last.join("\n");
}

interface ScheduleRun {
  status: string;
  deploymentId?: string;
}

interface DokployApplication {
  applicationId: string;
  /** Ferry 创建时传的名字(就是 Ferry 的应用名);appName 是 Dokploy 加了后缀的 */
  name: string;
  appName: string;
  env: string | null;
  networkIds?: string[] | null;
  mounts?: { type: string; volumeName: string | null; mountPath: string }[];
}

interface DokployNetwork {
  networkId: string;
  name: string;
}

interface DokployDomain {
  domainId: string;
  host: string;
  port: number | null;
  path: string | null;
  middlewares: string[] | null;
  https?: boolean;
  certificateType?: string;
}

/** Ferry 写进 Traefik 的登录网关中间件,挂在每个应用的域名上 */
export const GATEWAY_MIDDLEWARE = "ferry-gateway@file";
const GATEWAY_FILE = "/etc/dokploy/traefik/dynamic/ferry-gateway.yml";

interface DokployDeployment {
  deploymentId: string;
  status: "idle" | "running" | "done" | "error" | string;
  createdAt?: string;
}

export class DokployPlatform implements DeployPlatform {
  private readonly https: boolean;
  private readonly certificateType: "none" | "letsencrypt" | "custom";
  private readonly pollIntervalMs: number;
  private readonly deployTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly stableMs: number;
  private readonly failureLogLines: number;
  private readonly commandTimeoutMs: number;
  private readonly postgresImage: string;
  private readonly backupRoot: string;
  private readonly backupKeep: number;
  private readonly gatewayMiddleware: string | null;
  /** 读 Traefik 路由文件失败时只提醒一次(见 routeWritten) */
  private routeCheckWarned = false;
  private readonly appLimits: ResourceLimits | null;
  private readonly isolateApps: boolean;
  private readonly traefikContainer: string;
  private readonly appsDomain: string | undefined;
  private readonly databaseLimits: ResourceLimits | null;
  private readonly keepImages: boolean;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;

  constructor(
    private readonly client: DokployClient,
    options: DokployPlatformOptions = {},
  ) {
    this.https = options.https ?? false;
    this.certificateType = options.certificateType ?? "none";
    this.pollIntervalMs = options.pollIntervalMs ?? 3000;
    this.deployTimeoutMs = options.deployTimeoutMs ?? 15 * 60_000;
    this.startTimeoutMs = options.startTimeoutMs ?? 3 * 60_000;
    this.stableMs = options.stableMs ?? 8000;
    this.failureLogLines = options.failureLogLines ?? 200;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 30 * 60_000;
    this.postgresImage = options.postgresImage ?? "postgres:16";
    this.backupRoot = options.backupRoot ?? "/etc/dokploy/ferry-backups";
    this.backupKeep = Math.max(1, Math.floor(options.backupKeep ?? 5));
    this.gatewayMiddleware = options.gatewayMiddleware === undefined ? GATEWAY_MIDDLEWARE : options.gatewayMiddleware;
    this.appLimits = options.appLimits ?? null;
    this.isolateApps = options.isolateApps ?? true;
    this.traefikContainer = options.traefikContainer ?? "dokploy-traefik";
    this.appsDomain = options.appsDomain?.toLowerCase();
    if (!SAFE_NAME.test(this.traefikContainer)) throw new Error(`Traefik 容器名不合法: ${this.traefikContainer}`);
    this.databaseLimits = options.databaseLimits ?? null;
    this.keepImages = options.keepImages ?? true;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => new Date());
  }

  async createProject(name: string): Promise<string> {
    const projectName = PROJECT_PREFIX + name;
    const projects = await this.client.query<DokployProject[]>("project.all");
    const existing = projects.find((p) => p.name === projectName);
    if (existing) return existing.projectId;
    const created = await this.client.mutate<{ project: DokployProject }>("project.create", { name: projectName });
    return created.project.projectId;
  }

  async createApp(input: { projectId: string; name: string; port: number }): Promise<string> {
    const environment = await this.defaultEnvironment(input.projectId);
    const existing = environment.applications?.find((a) => a.name === input.name);
    const applicationId =
      existing?.applicationId ??
      (
        await this.client.mutate<DokployApplication>("application.create", {
          name: input.name,
          appName: input.name,
          environmentId: environment.environmentId,
        })
      ).applicationId;

    // 用代码包里的 Dockerfile 构建。这个接口要求所有字段都传,不用的传空值
    await this.client.mutate("application.saveBuildType", {
      applicationId,
      buildType: "dockerfile",
      dockerfile: "Dockerfile",
      dockerContextPath: "",
      dockerBuildStage: "",
      herokuVersion: null,
      railpackVersion: null,
    });
    return applicationId;
  }

  /**
   * 按名称查找或新建数据库,并确保它已启动。postgres.deploy 会等数据库启动后才返回(实测约 50 秒)。
   * 下线时停掉的数据库状态是 idle,这里同样重新部署,数据卷不变,数据还在。
   * 连接串从 Dokploy 读回用户名和密码再拼,所以复用已有数据库时也能拿到。
   */
  async createDatabase(input: { projectId: string; name: string }): Promise<{ databaseId: string; connectionUrl: string }> {
    const name = `${input.name}-db`;
    const environment = await this.defaultEnvironment(input.projectId);
    const existing = environment.postgres?.find((p) => p.name === name);
    const postgresId =
      existing?.postgresId ??
      (
        await this.client.mutate<{ postgresId: string }>("postgres.create", {
          name,
          appName: name,
          databaseName: "app",
          databaseUser: "app",
          databasePassword: randomBytes(16).toString("hex"),
          dockerImage: this.postgresImage,
          environmentId: environment.environmentId,
        })
      ).postgresId;

    // 每次都设一遍资源上限;已经在运行的数据库要等下次重新启动才生效。
    // 网络:新建的数据库直接放进应用自己的网络;已有的(隔离功能上线前建的)不在这里挪,
    // 由 deploy 和应用一起挪,免得线上的旧版本连不上数据库
    const network = this.isolateApps && !existing ? await this.appNetworkId(input.name) : undefined;
    await this.client.mutate("postgres.update", {
      postgresId,
      ...limitFields(this.databaseLimits),
      ...(network === undefined ? {} : { networkIds: [network], detachDokployNetwork: true }),
    });
    let db = await this.postgres(postgresId);
    if (db.applicationStatus !== "done") db = await this.startDatabase(db);
    const user = encodeURIComponent(db.databaseUser);
    const password = encodeURIComponent(db.databasePassword);
    return {
      databaseId: postgresId,
      connectionUrl: `postgresql://${user}:${password}@${db.appName}:5432/${db.databaseName}`,
    };
  }

  async attachDomain(input: { appId: string; host: string; port: number }): Promise<void> {
    const domains = await this.client.query<DokployDomain[]>("domain.byApplicationId", { applicationId: input.appId });
    const existing = domains.find((d) => d.host === input.host);
    // 每次都传完整的期望状态:不确定 domain.update 会不会把没传的字段重置
    const gateway = this.gatewayMiddleware ? [this.gatewayMiddleware] : [];
    const desired = {
      host: input.host,
      port: input.port,
      https: this.https,
      certificateType: this.certificateType,
      middlewares: gateway,
      domainType: "application",
    };
    if (!existing) {
      await this.client.mutate("domain.create", { ...desired, applicationId: input.appId });
      return;
    }
    const gated = gateway.every((m) => existing.middlewares?.includes(m));
    // 协议和证书类型也要对上:从 http 切到 https(控制台补装证书)后重启时,在这里把已有应用的域名一起改过来
    const scheme = (existing.https ?? false) === this.https && (existing.certificateType ?? "none") === this.certificateType;
    if (existing.port === input.port && gated && scheme && (await this.routeWritten(input.appId, input.host))) return;
    // 域名记录不对,或者记录对但 Traefik 的路由文件没了:都原样提交一次,Dokploy 会重写路由文件
    await this.client.mutate("domain.update", {
      ...desired,
      domainId: existing.domainId,
      path: existing.path ?? "/",
      middlewares: [...new Set([...(existing.middlewares ?? []), ...gateway])],
    });
  }

  async installCertificate(input: { name: string; chain: string; privateKey: string; id?: string }): Promise<string> {
    // 注意:这两个接口的返回内容里带着私钥原文,不能写进日志
    const body = { name: input.name, certificateData: input.chain, privateKey: input.privateKey };
    // 没有记录(比如向导里跳过了证书,或者上次记下的已经不在了):同名的那张就是之前装的,原地更新,
    // 免得 Dokploy 里留下两张覆盖同样域名的证书,Traefik 出示哪张不确定
    const sameName = async () =>
      (await this.client.query<{ certificateId: string; name: string }[]>("certificates.all", {}, { quiet: true })).find(
        (c) => c.name === input.name,
      )?.certificateId;
    const id = input.id ?? (await sameName().catch(() => undefined));
    if (id) {
      try {
        await this.client.mutate("certificates.update", { ...body, certificateId: id }, { quiet: true });
        return id;
      } catch (err) {
        // 记下的那张已经不在了(在 Dokploy 上删了,或者 /etc/dokploy 被清空):新建一张,别让人卡在这一步
        if (!isNotFound(err)) throw err;
      }
    }
    const [org] = await this.client.query<{ id: string }[]>("organization.all");
    if (!org) throw new Error("Dokploy 上没有组织,装不了证书");
    const created = await this.client.mutate<{ certificateId: string }>("certificates.create", { ...body, organizationId: org.id });
    return created.certificateId;
  }

  /**
   * 应用的 Traefik 路由文件(dynamic/<appName>.yml)在不在、有没有路由这个域名、有没有挂登录网关。
   * Dokploy 只在建、改域名和部署时写这个文件;Docker Desktop 重启会清空它所在的虚拟机目录,
   * 域名记录还在、文件却没了,访问应用就是 404。有人在 Dokploy 界面里改了文件、去掉了网关,
   * 应用就不用登录也能打开。读不到(接口出错、旧版 Dokploy)时当作没问题,不因此改域名,
   * 也不每次都记错误日志:只在第一次读不到时提醒一次
   */
  private async routeWritten(appId: string, host: string): Promise<boolean> {
    let config: string | null;
    try {
      config = await this.client.query<string | null>("application.readTraefikConfig", { applicationId: appId }, { quiet: true });
    } catch (err) {
      if (!this.routeCheckWarned) {
        this.routeCheckWarned = true;
        console.warn(`读不到应用的 Traefik 路由文件(${(err as Error).message}),跳过“路由文件丢了就补回来”的检查`);
      }
      return true;
    }
    if (typeof config !== "string" || !config.includes(`Host(\`${host}\`)`)) return false;
    return !this.gatewayMiddleware || config.includes(this.gatewayMiddleware);
  }

  /**
   * 写入登录网关的 Traefik 配置(Dokploy 的 settings.updateTraefikFile,文件在 dynamic/ 下,Traefik 自动加载)。
   * 顺序:删掉请求里的身份头 → 问 Ferry 的 /authz → 删掉健康检查口令。
   * 身份头在调用 /authz 之前删掉,所以应用收到的身份头只能来自 /authz;健康检查口令在放行后删掉,应用收不到。
   */
  async ensureGateway(input: { authAddress: string }): Promise<void> {
    const config = [
      "# 由 Ferry 在启动时写入,不要手动修改",
      "http:",
      "  middlewares:",
      "    ferry-strip-identity:",
      "      headers:",
      "        customRequestHeaders:",
      '          X-Ferry-User-Id: ""',
      '          X-Ferry-User-Name: ""',
      '          X-Ferry-User-Departments: ""',
      '          X-Ferry-User-Department-Names: ""',
      '          X-Ferry-App-Owner-Id: ""',
      "    ferry-auth:",
      "      forwardAuth:",
      `        address: ${JSON.stringify(input.authAddress)}`,
      "        trustForwardHeader: false",
      "        authResponseHeaders:",
      "          - X-Ferry-User-Id",
      "          - X-Ferry-User-Name",
      "          - X-Ferry-User-Departments",
      "          - X-Ferry-User-Department-Names",
      "          - X-Ferry-App-Owner-Id",
      "    ferry-strip-health:",
      "      headers:",
      "        customRequestHeaders:",
      '          X-Ferry-Health: ""',
      "    ferry-gateway:",
      "      chain:",
      "        middlewares:",
      "          - ferry-strip-identity",
      "          - ferry-auth",
      "          - ferry-strip-health",
      ...this.appApiRoute(input.authAddress),
      "",
    ].join("\n");
    await this.client.mutate("settings.updateTraefikFile", { path: GATEWAY_FILE, traefikConfig: config });
  }

  /**
   * 应用页面调用 Ferry 接口的路由(任务 3.16):所有应用域名下的 /__ferry/ 直接转给 Ferry,不经过应用,也不挂登录网关
   * (Ferry 自己用应用 cookie 认人)。一条路由覆盖所有应用,已上线的应用不用重新发布。
   * 优先级要高于 Dokploy 给应用写的 Host(...) 路由(没设优先级,按规则长度算,只有几十)。
   * /__ferry/callback 不走这里:它仍由 /authz 处理,登录流程不变
   */
  private appApiRoute(authAddress: string): string[] {
    if (!this.appsDomain) return [];
    const domain = this.appsDomain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rule = `HostRegexp(\`^[a-z0-9-]+\\.${domain}$\`) && PathPrefix(\`/__ferry/\`) && !Path(\`/__ferry/callback\`)`;
    const ferry = new URL(authAddress).origin;
    return [
      "  routers:",
      "    ferry-app-api:",
      `      rule: ${JSON.stringify(rule)}`,
      "      priority: 100000",
      `      entryPoints: [${this.https ? "websecure" : "web"}]`,
      ...(this.https ? ["      tls: {}"] : []),
      "      service: ferry-app-api",
      "  services:",
      "    ferry-app-api:",
      "      loadBalancer:",
      "        passHostHeader: true",
      "        servers:",
      `          - url: ${JSON.stringify(ferry)}`,
    ];
  }

  /**
   * Dokploy 的 saveEnvironment 会整体覆盖全部变量,所以先读出原有的再合并。
   * 读出的内容里有数据库连接串等密钥,只在这里使用,不写日志、不放进报错。
   */
  async setEnv(appId: string, env: Record<string, string>, keep?: readonly string[]): Promise<void> {
    const app = await this.client.query<DokployApplication>("application.one", { applicationId: appId });
    const current = parseEnv(app.env ?? "");
    if (keep) for (const name of Object.keys(current)) if (!keep.includes(name)) delete current[name];
    const merged = { ...current, ...env };
    await this.client.mutate("application.saveEnvironment", {
      applicationId: appId,
      env: formatEnv(merged),
      buildArgs: "",
      buildSecrets: "",
      createEnvFile: false,
    });
  }

  /**
   * 上传代码包并等这次部署结束。
   *
   * 1. 先等这个应用正在进行的部署结束:进程重启后恢复发布、回滚时,上一次构建可能还在跑,不能叠在一起。
   * 2. 记下已有的部署记录,上传后等出现一条新的,只跟踪这一条。不能只看“最新一条”,
   *    上传接口返回时新记录可能还没写入。
   * 3. 部署记录显示完成时,新容器可能还没启动(实测晚了 16 秒),旧容器也可能还在运行(先启动新的再停旧的)。
   *    这时执行迁移、健康检查,可能落在旧容器上,把旧版本误判为新版本可用。
   *    所以要等到:一个上传前没有的容器实际在运行,并且上传前的容器都已不再运行。
   */
  async deploy(appId: string, archive: Archive, options: { databaseId?: string } = {}): Promise<CommandResult> {
    const deadline = Date.now() + this.deployTimeoutMs;
    const prepared = await this.prepareDeploy(appId, options.databaseId, deadline);
    if ("problem" in prepared) return prepared.problem;
    const { appName, network, seen, oldTasks } = prepared;

    const form = new FormData();
    form.set("applicationId", appId);
    form.set("zip", new Blob([new Uint8Array(archive.zip)], { type: "application/zip" }), `${archive.version}.zip`);
    await this.client.upload("application.dropDeployment", form);

    for (;;) {
      const current = (await this.deployments(appId)).find((d) => !seen.has(d.deploymentId));
      if (current?.status === "done") {
        const result = await this.waitForNewTask(appId, appName, oldTasks, deadline);
        if (result.ok) {
          await this.finishDeploy(network, options.databaseId);
          await this.tagVersion(appName, archive.version);
        }
        return result;
      }
      if (current?.status === "error") {
        const logs = await this.client.query<string>("deployment.readLogs", {
          deploymentId: current.deploymentId,
          tail: this.failureLogLines,
        });
        return { ok: false, reason: "build", logs };
      }
      if (Date.now() > deadline) return timeout(current ? "构建超时" : "上传后没有看到新的部署记录");
      await this.sleep(this.pollIntervalMs);
    }
  }

  /**
   * 切换到以前部署成功的版本的镜像(任务 5.3)。Dokploy 更新服务时固定用 <appName>:latest,
   * 所以先把 latest 指回那个版本的镜像,再用 application.reload 更新服务(带上现在的环境变量和资源上限)。
   * reload 不构建、不拉取,也不排 Dokploy 的构建队列:别的应用正在构建时照样马上切换。
   * 不改成让服务直接用版本标签:那样新版本启动即崩溃时 Swarm 会自己换回旧镜像,看起来像新版本部署成功了(实测)
   */
  async switchVersion(appId: string, version: string, options: { databaseId?: string } = {}): Promise<CommandResult | undefined> {
    if (!this.keepImages) return undefined;
    const deadline = Date.now() + this.deployTimeoutMs;
    const app = await this.client.query<DokployApplication>("application.one", { applicationId: appId });
    const image = versionImage(app.appName, version);
    // 先看镜像在不在:不在的话什么都不动,让调用方重新构建
    if (!(await this.imageExists(image))) return undefined;
    const prepared = await this.prepareDeploy(appId, options.databaseId, deadline);
    if ("problem" in prepared) return prepared.problem;
    const { appName, network, oldTasks } = prepared;

    await this.serverScript("ferry-image", "image-", `set -eu\ndocker tag ${image} ${appName}:latest`, `切换 ${appName} 的镜像失败`);
    await this.client.mutate("application.reload", { applicationId: appId, appName });
    const result = await this.waitForNewTask(appId, appName, oldTasks, deadline);
    if (result.ok) await this.finishDeploy(network, options.databaseId);
    return result;
  }

  private async imageExists(image: string): Promise<boolean> {
    const script = `docker image inspect ${image} >/dev/null 2>&1 || echo ${IMAGE_MISSING}`;
    const output = await this.serverScript("ferry-image", "image-", script, `检查镜像 ${image} 失败`);
    return !output.split("\n").some((line) => line.trim() === IMAGE_MISSING);
  }

  /** 部署成功后给镜像打上版本标签。失败只记日志:应用已经可用,以后回滚到这个版本时重新构建 */
  private async tagVersion(appName: string, version: string): Promise<void> {
    if (!this.keepImages) return;
    try {
      await this.serverScript("ferry-image", "image-", `set -eu\ndocker tag ${appName}:latest ${versionImage(appName, version)}`, "打标签失败");
    } catch (err) {
      console.error(`${appName} 版本 ${version} 的镜像没有留下,回滚时要重新构建: ${(err as Error).message}`);
    }
  }

  async pruneImages(appId: string, keep: string[]): Promise<void> {
    if (!this.keepImages) return;
    const { appName } = await this.client.query<DokployApplication>("application.one", { applicationId: appId });
    await this.removeImages(appName, keep);
  }

  /**
   * 删掉应用各版本的镜像标签,keep 里的版本留下。只去掉标签,正在运行的容器用的镜像 Docker 不会删。
   * all:应用已经删除,连 latest 一起删
   */
  private async removeImages(appName: string, keep: string[], all = false): Promise<void> {
    if (!SAFE_NAME.test(appName)) throw new Error(`应用服务名不合法: ${appName}`);
    const kept = keep.map((version) => versionImage(appName, version));
    const script = [
      "set -eu",
      `for image in $(docker image ls --format '{{.Repository}}:{{.Tag}}' --filter 'reference=${appName}:${all ? "*" : `${IMAGE_TAG_PREFIX}*`}'); do`,
      ...(kept.length > 0 ? [`  case "$image" in ${kept.join("|")}) continue;; esac`] : []),
      // --force:Swarm 会留着旧版本已退出的容器,不加就删不掉它们用过的镜像(实测)。还有容器在运行的,加了也不会删,跳过
      '  if docker image rm --force "$image" >/dev/null; then echo "已删除 $image"; else echo "跳过 $image"; fi',
      "done",
    ].join("\n");
    await this.serverScript("ferry-image", "image-", script, `清理 ${appName} 的旧镜像失败`);
  }

  async takeOverDockerCleanup(): Promise<boolean> {
    const settings = await this.client.query<{ enableDockerCleanup?: boolean } | null>("settings.getWebServerSettings");
    if (!settings?.enableDockerCleanup) return false;
    await this.client.mutate("settings.updateDockerCleanup", { enableDockerCleanup: false });
    return true;
  }

  /**
   * 做的事和 Dokploy 自己的每晚清理一样(v0.31.3 的 utils/docker/utils.js),只是留下带 APP_IMAGE_LABEL 的镜像。
   * 去掉标签后没人用的应用镜像(构建失败、被新版本顶掉的)没有名字,由第二条 image prune 删掉。
   * Traefik 停着时不清理容器,免得把它删掉
   */
  async cleanupDocker(): Promise<void> {
    const script = [
      "set -eu",
      `if [ "$(docker container inspect --format '{{.State.Running}}' ${this.traefikContainer} 2>/dev/null || echo true)" = true ]; then docker container prune --force; fi`,
      `docker image prune --all --force --filter 'label!=${APP_IMAGE_LABEL}'`,
      "docker image prune --force",
      "docker builder prune --all --force",
    ].join("\n");
    await this.serverScript("ferry-docker-cleanup", "image-", script, "每晚的 Docker 清理失败");
  }

  /** 在 Dokploy 所在服务器上执行一段脚本,返回输出;失败时抛错,输出写进服务端日志 */
  private async serverScript(command: string, kind: string, script: string, problem: string): Promise<string> {
    const run = await this.runOnce(
      {
        name: this.nextScheduleName(`${BACKUP_SCHEDULE_PREFIX}${kind}`),
        cronExpression: NEVER,
        command,
        script,
        shellType: "bash",
        scheduleType: "dokploy-server",
        enabled: false,
      },
      { logsOnSuccess: true },
    );
    if (run.status === "done") return run.logs;
    console.error(`${problem}:\n${run.logs}`);
    throw new Error(problem);
  }

  /** 部署和切换镜像共同的准备:网络、资源上限,等之前的部署结束,记下现有的部署记录和容器 */
  private async prepareDeploy(
    appId: string,
    databaseId: string | undefined,
    deadline: number,
  ): Promise<{ problem: CommandResult } | { appName: string; network?: string; seen: Set<string>; oldTasks: Set<string> }> {
    const app = await this.client.query<DokployApplication>("application.one", { applicationId: appId });
    const { appName, name } = app;
    await this.mountFiles(app);

    // 网络隔离分几步,任何一步失败时线上的旧版本都还能用:
    // 1. 建好应用的网络,先把 Traefik 接进去(network.create 当场就建出 Docker 网络,实测),接不上就到此为止;
    // 2. 数据库还没在这个网络里的,先让它同时在新旧两个网络里(旧版本还在旧网络上,照样连得上);
    // 3. 部署新版本到应用的网络;4. 新版本跑起来以后,数据库才离开 dokploy-network
    let network: string | undefined;
    if (this.isolateApps) {
      network = await this.appNetworkId(name);
      const problem = await this.ensureTraefikOn([appNetworkName(name)]);
      if (problem) return { problem: { ok: false, reason: "platform", logs: problem } };
      if (databaseId) {
        const db = await this.postgres(databaseId);
        if (!(db.networkIds ?? []).includes(network)) {
          await this.client.mutate("postgres.update", {
            postgresId: db.postgresId,
            networkIds: [...(db.networkIds ?? []), network],
            detachDokployNetwork: false,
          });
          await this.startDatabase(db);
        }
      }
    }

    let before = await this.deployments(appId);
    while (before.some((d) => d.status === "running")) {
      if (Date.now() > deadline) return { problem: timeout("之前的部署一直没有结束") };
      await this.sleep(this.pollIntervalMs);
      before = await this.deployments(appId);
    }
    const seen = new Set(before.map((d) => d.deploymentId));
    // 上传前已有的容器(不论状态),之后出现的才算这次部署的新容器
    const oldTasks = new Set((await this.tasks(appName)).map((t) => t.containerId));

    // 每次部署前都设一遍资源上限和网络:已有的应用和调整过的配置,在下次发布或回滚时生效。
    // 管理员另外加的网络保留
    await this.client.mutate("application.update", {
      applicationId: appId,
      ...limitFields(this.appLimits),
      ...(network === undefined
        ? {}
        : { networkIds: [...new Set([...(app.networkIds ?? []), network])], detachDokployNetwork: true }),
    });
    return { appName, seen, oldTasks, ...(network === undefined ? {} : { network }) };
  }

  /**
   * 给应用挂上持久目录(任务 5.11)。发布、回滚、恢复上一个版本都经过这里;下线后重新发布时 Dokploy 上是新的应用,
   * 同名的卷还在,挂回去文件就都在。管理员自己在 /data 上挂了别的,就不动它
   */
  private async mountFiles(app: DokployApplication): Promise<void> {
    if (app.mounts?.some((m) => m.mountPath === APP_FILES_PATH)) return;
    await this.serverScript("ferry-files", "files-", ensureVolumeScript(app.name), `准备应用 ${app.name} 的文件目录失败`);
    await this.client.mutate("mounts.create", {
      type: "volume",
      volumeName: filesVolumeName(app.name),
      mountPath: APP_FILES_PATH,
      serviceType: "application",
      serviceId: app.applicationId,
    });
  }

  async measureAppFiles(): Promise<AppFilesUsage> {
    const output = await this.serverScript("ferry-files", "files-", usageScript(), "统计应用文件占用失败");
    const usage = parseUsage(output);
    if (!usage) {
      console.error(`统计应用文件占用的输出不对:\n${output}`);
      throw new Error("统计应用文件占用失败");
    }
    return usage;
  }

  async dailyBackupFiles(name: string, day: string): Promise<void> {
    if (!DAY.test(day)) throw new Error(`日期格式不对: ${day}`);
    const script = ["set -euo pipefail", ...snapshotLines(this.backupRoot, name, `daily/${day}`)].join("\n");
    await this.serverScript("ferry-files", "files-", script, `应用 ${name} 的文件定时备份失败`);
  }

  async deleteAppFiles(name: string): Promise<void> {
    this.checkBackupRoot("删除");
    await this.serverScript("ferry-files", "files-", deleteVolumeScript(this.backupRoot, name), "删除应用的文件失败,请查看 Ferry 的日志后重试");
  }

  /** 新版本跑起来了,数据库可以离开 dokploy-network 了。失败只记日志:应用已经可用,下次部署再试 */
  private async finishDeploy(network: string | undefined, databaseId: string | undefined): Promise<void> {
    if (network === undefined || !databaseId) return;
    await this.detachDatabase(databaseId).catch((err: Error) =>
      console.error(`数据库 ${databaseId} 离开 dokploy-network 失败,下次部署再试: ${err.message}`),
    );
  }

  /**
   * 在正在运行的应用容器里执行一条命令(数据库迁移)。
   * 进程重启前留下的同类任务如果还在执行,先等它结束再删掉,避免两次迁移同时作用于一个数据库。
   */
  async runCommand(appId: string, command: string): Promise<CommandResult> {
    const leftovers = (
      await this.client.query<DokploySchedule[]>("schedule.list", { id: appId, scheduleType: "application" })
    ).filter((s) => s.name.startsWith(COMMAND_SCHEDULE_PREFIX));
    for (const schedule of leftovers) {
      await this.waitForScheduleIdle(schedule.scheduleId);
      await this.client.mutate("schedule.delete", { scheduleId: schedule.scheduleId });
    }

    const run = await this.runOnce({
      name: this.nextScheduleName(COMMAND_SCHEDULE_PREFIX),
      cronExpression: NEVER,
      command,
      shellType: "sh",
      scheduleType: "application",
      applicationId: appId,
      enabled: false,
    });
    if (run.status === "done") return { ok: true };
    return { ok: false, reason: "command", logs: run.logs };
  }

  /**
   * 迁移前备份:在 Dokploy 所在服务器上对数据库容器执行 pg_dump,存为本机文件,返回文件路径。
   * 一期不做异地备份,见 docs/dokploy-findings.md。失败时抛错,发布终止,不会在没有备份的情况下迁移。
   * 同时给应用的文件目录留一份同名的快照。先备份数据库、后复制文件:文件写入后不再改动、删除也是过一段时间才清理,
   * 所以备份里的数据库记录的文件,快照里都有
   */
  async backupDatabase(databaseId: string, name: string): Promise<string> {
    const db = await this.postgres(databaseId);
    for (const value of [db.appName, db.databaseUser, db.databaseName]) {
      if (!SAFE_NAME.test(value)) throw new Error(`数据库名称含有不支持的字符,无法备份: ${databaseId}`);
    }
    const stamp = this.now().toISOString().replace(/[:.]/g, "-");
    const dir = `${this.backupRoot}/${db.appName}`;
    const file = `${dir}/${stamp}.sql.gz`;
    const script = [
      "set -euo pipefail",
      // 备份里有员工的个人数据:只有 root 能读
      "umask 077",
      `mkdir -p ${dir}`,
      `trap 'rm -f ${file}.tmp' ERR`,
      // 加引号:不加时 bash 会去掉反斜杠,点就匹配任意字符,会选中名字以它开头的别的容器
      `cid=$(docker ps -q -f 'name=^${db.appName}\\.' | head -n1)`,
      'if [ -z "$cid" ]; then echo "找不到数据库容器"; exit 1; fi',
      `docker exec "$cid" pg_dump -U ${db.databaseUser} -d ${db.databaseName} | gzip > ${file}.tmp`,
      `mv ${file}.tmp ${file}`,
      `echo "备份完成: ${file}"`,
      // 文件名以时间开头,按名称倒序即从新到旧;只保留最新的几份
      `ls -1 ${dir}/*.sql.gz | sort -r | tail -n +${this.backupKeep + 1} | xargs -r rm -f`,
      ...snapshotLines(this.backupRoot, name, stamp, this.backupKeep),
    ].join("\n");

    // dokploy-server 类型执行的是 script 字段,command 只是占位
    const run = await this.runOnce({
      name: this.nextScheduleName(BACKUP_SCHEDULE_PREFIX),
      cronExpression: NEVER,
      command: "ferry-backup",
      script,
      shellType: "bash",
      scheduleType: "dokploy-server",
      enabled: false,
    });
    if (run.status !== "done") {
      console.error(`数据库 ${db.appName} 迁移前备份失败:\n${run.logs}`);
      throw new Error("迁移前备份数据库失败,发布已终止。请联系平台管理员");
    }
    return file;
  }

  /**
   * 定时备份一轮开始前:清掉 beforeDay 之前的定时备份(只看各目录下的 daily/,迁移前备份在上一级,不碰),
   * 每个目录至少留最新一份;顺带删掉以前没写完的临时文件。返回删掉的文件数和剩余空间
   */
  async prepareDailyBackup(input: { day: string; beforeDay: string }): Promise<{ removed: number; freeBytes: number }> {
    if (!DAY.test(input.day) || !DAY.test(input.beforeDay)) throw new Error(`日期格式不对: ${input.day} ${input.beforeDay}`);
    this.checkBackupRoot("清理");
    const root = this.backupRoot;
    const script = [
      "set -euo pipefail",
      // 备份里有员工的个人数据:只有 root 能读
      "umask 077",
      "export LC_ALL=C",
      `mkdir -p ${root}`,
      "removed=0",
      `for d in ${root}/*/daily ${root}/${FILES_BACKUP_DIR}/*/daily; do`,
      '  [ -d "$d" ] || continue',
      // 只认定时备份自己的文件名(日期.sql.gz、日期.tar,应用文件是名为日期的目录),按名称排序就是从旧到新
      "  files=$(ls -1 \"$d\" | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}(\\.sql\\.gz|\\.tar)?$' | sort || true)",
      '  newest=$(printf "%s\\n" "$files" | tail -n 1)',
      "  for f in $files; do",
      `    if [ "$f" != "$newest" ] && [[ "\${f:0:10}" < "${input.beforeDay}" ]]; then rm -rf -- "$d/$f"; removed=$((removed + 1)); fi`,
      "  done",
      "  for f in $(ls -1 \"$d\" | grep -E '\\.tmp$' || true); do",
      `    [ "\${f:0:10}" = "${input.day}" ] || rm -rf -- "$d/$f"`,
      "  done",
      "done",
      `echo "${DAILY_MARK} removed=$removed free_kb=$(df -Pk ${root} | awk 'NR==2 {print $4}')"`,
    ].join("\n");
    const run = await this.runOnce(
      {
        name: this.nextScheduleName(`${BACKUP_SCHEDULE_PREFIX}daily-`),
        cronExpression: NEVER,
        command: "ferry-daily-backup",
        script,
        shellType: "bash",
        scheduleType: "dokploy-server",
        enabled: false,
      },
      { logsOnSuccess: true },
    );
    const result = new RegExp(`${DAILY_MARK} removed=(\\d+) free_kb=(\\d+)`).exec(run.logs);
    if (run.status !== "done" || !result) {
      console.error(`定时备份前清理旧备份、检查剩余空间失败:\n${run.logs}`);
      throw new Error("清理旧的定时备份、检查剩余空间失败");
    }
    return { removed: Number(result[1]), freeBytes: Number(result[2]) * 1024 };
  }

  /** 每天的定时备份:和迁移前备份一样在服务器上 pg_dump,存到 <数据库服务名>/daily/<日期>.sql.gz;这天已经有了就跳过 */
  async dailyBackupDatabase(databaseId: string, day: string): Promise<void> {
    if (!DAY.test(day)) throw new Error(`日期格式不对: ${day}`);
    const db = await this.postgres(databaseId);
    for (const value of [db.appName, db.databaseUser, db.databaseName]) {
      if (!SAFE_NAME.test(value)) throw new Error(`数据库名称含有不支持的字符,无法备份: ${databaseId}`);
    }
    const dir = `${this.backupRoot}/${db.appName}/daily`;
    const file = `${dir}/${day}.sql.gz`;
    const script = [
      "set -euo pipefail",
      // 备份里有员工的个人数据:只有 root 能读
      "umask 077",
      `if [ -s ${file} ]; then echo "这天已经备份过: ${file}"; exit 0; fi`,
      // 先找容器再建目录:应用正在被删除时不留下空目录
      `cid=$(docker ps -q -f 'name=^${db.appName}\\.' | head -n1)`,
      'if [ -z "$cid" ]; then echo "找不到数据库容器"; exit 1; fi',
      `mkdir -p ${dir}`,
      // 临时文件带进程号:Ferry 重启或等结果超时后,上一次可能还在服务器上跑,两边不能写同一个文件
      `tmp=${file}.$$.tmp`,
      `trap 'rm -f "$tmp"' ERR`,
      `docker exec "$cid" pg_dump -U ${db.databaseUser} -d ${db.databaseName} | gzip > "$tmp"`,
      `mv "$tmp" ${file}`,
      `echo "备份完成: ${file}"`,
    ].join("\n");
    const run = await this.runOnce({
      name: this.nextScheduleName(`${BACKUP_SCHEDULE_PREFIX}daily-`),
      cronExpression: NEVER,
      command: "ferry-daily-backup",
      script,
      shellType: "bash",
      scheduleType: "dokploy-server",
      enabled: false,
    });
    if (run.status !== "done") {
      console.error(`数据库 ${db.appName} 定时备份失败:\n${run.logs}`);
      throw new Error(`数据库 ${db.appName} 定时备份失败`);
    }
  }

  /**
   * 每天备份 Ferry 自己:按 Ferry 容器的 docker compose 项目找到它的数据库容器,pg_dump 到 _ferry-db/daily/<日期>.sql.gz;
   * 代码包在 Ferry 容器里打包到 _ferry-archives/daily/<日期>.tar(代码包本身是压缩过的,不再压缩)。这天已经有了就跳过
   */
  async dailyBackupSelf(input: { day: string; container: string; archiveDir: string }): Promise<void> {
    const { day, container, archiveDir } = input;
    if (!DAY.test(day)) throw new Error(`日期格式不对: ${day}`);
    if (!SAFE_NAME.test(container)) throw new Error(`Ferry 的容器名不合法: ${container}`);
    if (!/^\/[a-zA-Z0-9._/-]+$/.test(archiveDir) || archiveDir.split("/").includes("..")) {
      throw new Error(`代码包目录不合法: ${archiveDir}`);
    }
    const dbFile = `${this.backupRoot}/_ferry-db/daily/${day}.sql.gz`;
    const archiveFile = `${this.backupRoot}/_ferry-archives/daily/${day}.tar`;
    const script = [
      "set -euo pipefail",
      // 备份里有员工的个人数据:只有 root 能读
      "umask 077",
      `project=$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' ${container} 2>/dev/null || true)`,
      `if [ -z "$project" ]; then echo "找不到 Ferry 的容器 ${container},或者它不是用 docker compose 启动的"; exit 1; fi`,
      'case "$project" in *[!a-zA-Z0-9_.-]*) echo "docker compose 项目名不支持: $project"; exit 1;; esac',
      'pg=$(docker ps -q -f "label=com.docker.compose.project=$project" -f label=com.docker.compose.service=postgres | head -n1)',
      'if [ -z "$pg" ]; then echo "找不到 Ferry 的数据库容器(docker compose 项目 $project 里的 postgres)"; exit 1; fi',
      `mkdir -p ${this.backupRoot}/_ferry-db/daily ${this.backupRoot}/_ferry-archives/daily`,
      // 临时文件带进程号,见 dailyBackupDatabase
      `dbtmp=${dbFile}.$$.tmp`,
      `archivetmp=${archiveFile}.$$.tmp`,
      `trap 'rm -f "$dbtmp" "$archivetmp"' ERR`,
      `if [ ! -s ${dbFile} ]; then`,
      `  docker exec "$pg" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"' | gzip > "$dbtmp"`,
      `  mv "$dbtmp" ${dbFile}`,
      `  echo "备份完成: ${dbFile}"`,
      "fi",
      `if [ ! -s ${archiveFile} ]; then`,
      "  code=0",
      `  docker exec ${container} tar cf - -C ${archiveDir} . > "$archivetmp" || code=$?`,
      // tar 退出码 1:打包时有代码包正在写入或被删掉,其余的照常打进去了,不算失败。
      // 打出来的包至少有 10 KB,空文件说明 docker exec 本身没执行成功
      '  if [ "$code" -gt 1 ] || [ ! -s "$archivetmp" ]; then rm -f "$archivetmp"; echo "打包代码包失败(退出码 $code)"; exit 1; fi',
      '  if [ "$code" -eq 1 ]; then echo "打包时有代码包正在写入或被删掉,其余的已打包"; fi',
      `  mv "$archivetmp" ${archiveFile}`,
      `  echo "备份完成: ${archiveFile}"`,
      "fi",
    ].join("\n");
    const run = await this.runOnce({
      name: this.nextScheduleName(`${BACKUP_SCHEDULE_PREFIX}daily-`),
      cronExpression: NEVER,
      command: "ferry-daily-backup",
      script,
      shellType: "bash",
      scheduleType: "dokploy-server",
      enabled: false,
    });
    if (run.status !== "done") {
      console.error(`Ferry 自己的数据库和代码包定时备份失败:\n${run.logs}`);
      throw new Error("Ferry 自己的数据库和代码包定时备份失败");
    }
  }

  async getLogs(appId: string, lines: number): Promise<string> {
    return this.client.query<string>("application.readLogs", { applicationId: appId, tail: lines });
  }

  /** 应用和数据库的服务名(Dokploy 建好后不变),按 ID 记住,免得每分钟都查一遍 */
  private readonly serviceNames = new Map<string, string>();

  async runtimeStatus(input: { appId: string; databaseId?: string }): Promise<RuntimeStatus> {
    const { appId, databaseId } = input;
    const [app, database] = await Promise.all([
      this.serviceRuntime(appId, async () => (await this.client.query<DokployApplication>("application.one", { applicationId: appId })).appName),
      databaseId ? this.serviceRuntime(databaseId, async () => (await this.postgres(databaseId)).appName) : undefined,
    ]);
    return { app, ...(database ? { database } : {}) };
  }

  private async serviceRuntime(id: string, nameOf: () => Promise<string>): Promise<ServiceRuntime> {
    let name = this.serviceNames.get(id);
    if (!name) this.serviceNames.set(id, (name = await nameOf()));
    const tasks = (await this.tasks(name)) ?? [];
    return {
      listed: tasks.length > 0,
      running: tasks.some(isActuallyRunning),
      exits: tasks.filter(hasExited).map((t) => ({ id: t.containerId, ...(t.error ? { error: t.error } : {}) })),
    };
  }

  async stopApp(appId: string): Promise<void> {
    await this.client.mutate("application.stop", { applicationId: appId });
  }

  async startApp(appId: string): Promise<void> {
    // 停用期间没有容器用这个卷,可能被人在 Dokploy 上“清理卷”删掉。Swarm 会自己重建一个,但属主是 root,应用写不进去
    const app = await this.client.query<DokployApplication>("application.one", { applicationId: appId });
    if (app.mounts?.some((m) => m.volumeName === filesVolumeName(app.name))) {
      await this.serverScript("ferry-files", "files-", ensureVolumeScript(app.name), `准备应用 ${app.name} 的文件目录失败`);
    }
    await this.client.mutate("application.start", { applicationId: appId });
  }

  /**
   * 删除应用(域名和路由随之删除),并等它的容器全部停掉。
   * 先删这个应用上可能残留的 ferry-command-* 任务:它们属于应用,删除应用后就无法再通过接口找到。
   */
  async removeApp(appId: string): Promise<void> {
    let appName: string;
    try {
      ({ appName } = await this.client.query<DokployApplication>("application.one", { applicationId: appId }));
    } catch (err) {
      // 已经删掉了(上次删到一半):当作完成,重试才能接着往下做
      if (isNotFound(err)) return;
      throw err;
    }
    const schedules = await this.client.query<DokploySchedule[]>("schedule.list", { id: appId, scheduleType: "application" });
    for (const schedule of schedules.filter((s) => s.name.startsWith(COMMAND_SCHEDULE_PREFIX))) {
      await this.client.mutate("schedule.delete", { scheduleId: schedule.scheduleId });
    }
    await this.client.mutate("application.delete", { applicationId: appId });

    const deadline = Date.now() + this.startTimeoutMs;
    // 服务删掉后查询容器可能直接报“找不到服务”,也算已停止
    while ((await this.tasks(appName).catch(() => [])).some(isActuallyRunning)) {
      if (Date.now() > deadline) throw new Error("部署平台上的应用已删除,但容器一直没有停止");
      await this.sleep(this.pollIntervalMs);
    }
    // 重新发布时 Dokploy 会给新的服务名,这些镜像用不上了。删不掉只占磁盘,不影响下线
    if (this.keepImages) await this.removeImages(appName, [], true).catch((err: Error) => console.error(err.message));
  }

  /** 停止数据库,数据卷保留(实测 postgres.stop 后状态变为 idle,重新部署后数据还在) */
  async stopDatabase(databaseId: string): Promise<void> {
    await this.client.mutate("postgres.stop", { postgresId: databaseId });
  }

  /**
   * 彻底删除数据库。先停掉数据库、在服务器上删掉数据卷和迁移前备份,最后才删 Dokploy 里的记录:
   * 中途失败时记录还在,再调用一次能接着做完(反过来先删记录的话,就查不到数据卷叫什么了)。
   * postgres.remove 本身不删数据卷(实测,见 dokploy-findings.md)
   */
  async deleteDatabase(databaseId: string): Promise<void> {
    let db: DokployPostgres;
    try {
      db = await this.postgres(databaseId);
    } catch (err) {
      if (isNotFound(err)) return;
      throw err;
    }
    // 名称拼进要在服务器上执行的脚本,只允许安全字符;备份目录必须是绝对路径且不是根目录
    // 这里会 rm -rf 备份目录:名称必须以字母或数字开头、不含 "..",免得拼出上级目录
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(db.appName) || db.appName.includes("..")) {
      throw new Error(`数据库名称含有不支持的字符,无法删除: ${databaseId}`);
    }
    this.checkBackupRoot("删除");
    await this.client.mutate("postgres.stop", { postgresId: databaseId });

    const backups = `${this.backupRoot}/${db.appName}`;
    // 数据卷的名字从数据库服务的配置里读(停止后服务还在,只是没有容器),不靠命名规则猜;
    // 服务已经不在了(上次删到一半)才按 Dokploy 的命名规则 <appName>-data 找。
    // 服务在、却没有数据卷时直接失败,不能报“已删除”
    const script = [
      "set -eu",
      `if docker service inspect ${db.appName} >/dev/null 2>&1; then`,
      `  vols=$(docker service inspect ${db.appName} --format '{{range .Spec.TaskTemplate.ContainerSpec.Mounts}}{{if eq .Type "volume"}}{{.Source}} {{end}}{{end}}')`,
      `  if [ -z "$vols" ]; then echo "数据库服务 ${db.appName} 没有数据卷,不知道数据存在哪里,停止删除"; exit 1; fi`,
      "else",
      `  vols="${db.appName}-data"`,
      "fi",
      "for v in $vols; do",
      '  case "$v" in *[!a-zA-Z0-9._-]*) echo "数据卷名称不安全: $v"; exit 1;; esac',
      // 容器停下来之前删不掉数据卷,最多等 60 秒
      "  for i in $(seq 1 30); do",
      '    docker volume inspect "$v" >/dev/null 2>&1 || break',
      '    docker volume rm "$v" >/dev/null 2>&1 && break',
      "    sleep 2",
      "  done",
      '  if docker volume inspect "$v" >/dev/null 2>&1; then echo "数据卷 $v 删不掉"; exit 1; fi',
      '  echo "已删除数据卷 $v"',
      "done",
      `rm -rf -- ${backups}`,
      `echo "已删除备份目录 ${backups}"`,
    ].join("\n");
    const run = await this.runOnce({
      name: this.nextScheduleName(`${BACKUP_SCHEDULE_PREFIX}delete-`),
      cronExpression: NEVER,
      command: "ferry-delete-database",
      script,
      shellType: "bash",
      scheduleType: "dokploy-server",
      enabled: false,
    });
    if (run.status !== "done") {
      console.error(`删除数据库 ${db.appName} 的数据失败:\n${run.logs}`);
      throw new Error("删除数据库的数据失败,请查看 Ferry 的日志后重试");
    }
    await this.client.mutate("postgres.remove", { postgresId: databaseId }).catch((err: unknown) => {
      if (!isNotFound(err)) throw err;
    });
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.client.mutate("project.remove", { projectId }).catch((err: unknown) => {
      if (!isNotFound(err)) throw err;
    });
  }

  /**
   * 把 Traefik 接入所有应用网络(Ferry 启动时和之后定时调用)。直接 docker network connect 的接入
   * 不记录在 Dokploy 里:Traefik 容器被重建(升级 Dokploy、改 Traefik 设置)后会丢,应用就全成了 502。
   * 重启容器不会丢(实测)。返回需要提醒管理员的问题
   */
  async ensureGatewayNetworks(appNames: string[]): Promise<{ networks: number; warnings: string[] }> {
    const warnings: string[] = [];
    // Traefik 接入了每个应用的网络,它的管理接口(8080)对所有应用都可见;应在 traefik.yml 里关掉 api.insecure
    const config = await this.client.query<string>("settings.readTraefikConfig", {}).catch(() => "");
    if (/^\s*insecure:\s*true/m.test(config)) {
      warnings.push("Traefik 的管理接口开着(traefik.yml 里 api.insecure: true),所有应用都能读到它的路由配置。请关掉,见 docs/dokploy-findings.md");
    }
    if (!this.isolateApps) return { networks: 0, warnings };
    // 只接 Ferry 自己的应用的网络(按应用记录算名字),不按名字前缀去接别人建的网络
    const wanted = new Set(appNames.map(appNetworkName));
    const names = (await this.client.query<DokployNetwork[]>("network.all", {})).map((n) => n.name).filter((n) => wanted.has(n));
    const problem = await this.ensureTraefikOn(names);
    if (problem) throw new Error(problem);
    return { networks: names.length, warnings };
  }

  /** 删除应用的网络(管理员删除应用时,在删掉应用和数据库之后):先把 Traefik 断开,再删。已经删掉的不报错 */
  async deleteAppNetwork(name: string): Promise<void> {
    const network = (await this.client.query<DokployNetwork[]>("network.all", {})).find((n) => n.name === appNetworkName(name));
    if (!network) return;
    const net = appNetworkName(name);
    if (!SAFE_NAME.test(net)) throw new Error(`网络名不合法: ${net}`);
    const script = [
      "set -eu",
      `if docker network inspect ${net} >/dev/null 2>&1; then`,
      `  if docker inspect ${this.traefikContainer} --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' | tr ' ' '\n' | grep -qx ${net}; then`,
      `    docker network disconnect ${net} ${this.traefikContainer}`,
      "  fi",
      "fi",
      `echo "已断开 ${net}"`,
    ].join("\n");
    const run = await this.runOnce({
      name: this.nextScheduleName(`${BACKUP_SCHEDULE_PREFIX}net-`),
      cronExpression: NEVER,
      command: "ferry-network",
      script,
      shellType: "bash",
      scheduleType: "dokploy-server",
      enabled: false,
    });
    if (run.status !== "done") {
      console.error(`断开 Traefik 和网络 ${net} 失败:\n${run.logs}`);
      throw new Error("删除应用的网络失败,请查看 Ferry 的日志后重试");
    }
    await this.client.mutate("network.remove", { networkId: network.networkId }).catch((err: unknown) => {
      if (!isNotFound(err)) throw err;
    });
  }

  /** 应用网络的 ID:按名称找,没有就新建(Dokploy 只建记录,部署时才真正建出 Docker 网络) */
  private async appNetworkId(name: string): Promise<string> {
    const netName = appNetworkName(name);
    const existing = (await this.client.query<DokployNetwork[]>("network.all", {})).find((n) => n.name === netName);
    if (existing) return existing.networkId;
    try {
      const created = await this.client.mutate<DokployNetwork>("network.create", {
        name: netName,
        driver: "overlay",
        attachable: true,
        internal: false,
      });
      return created.networkId;
    } catch (err) {
      // Docker 里已经有同名网络(比如上次删到一半留下的):Dokploy 建不了(400),把它导入成记录
      if (!(err instanceof DokployError) || err.status !== 400) throw err;
      await this.client.mutate("network.import", { names: [netName] });
      const imported = (await this.client.query<DokployNetwork[]>("network.all", {})).find((n) => n.name === netName);
      if (!imported) throw err;
      return imported.networkId;
    }
  }

  /**
   * 确认 Traefik 接入了这些网络,缺的才去服务器上接(先用接口查一下 Traefik 的网络,不用每次都跑脚本)。
   * 有问题时返回说明
   */
  private async ensureTraefikOn(networks: string[]): Promise<string | undefined> {
    if (networks.length === 0) return undefined;
    const config = await this.client.query<{ NetworkSettings?: { Networks?: Record<string, unknown> } }>("docker.getConfig", {
      containerId: this.traefikContainer,
    });
    const joined = new Set(Object.keys(config.NetworkSettings?.Networks ?? {}));
    const missing = networks.filter((n) => !joined.has(n));
    if (missing.length === 0) return undefined;
    return this.connectTraefik(missing);
  }

  /** 启动(或为了换网络重新部署)数据库,等它运行起来,返回最新的记录 */
  private async startDatabase(db: DokployPostgres): Promise<DokployPostgres> {
    try {
      await this.client.mutate("postgres.deploy", { postgresId: db.postgresId });
    } catch (err) {
      // Dokploy 只等 45 秒;机器忙的时候数据库启动得慢,接口报错但容器随后会起来(实测)。再等一会儿
      if (!(await this.waitUntilRunning(db.appName))) throw err;
    }
    return this.postgres(db.postgresId);
  }

  /** 应用的新版本跑起来以后:数据库离开 dokploy-network(保留它的其他网络) */
  private async detachDatabase(databaseId: string): Promise<void> {
    const db = await this.postgres(databaseId);
    if (db.detachDokployNetwork === true) return;
    await this.client.mutate("postgres.update", {
      postgresId: databaseId,
      networkIds: db.networkIds ?? [],
      detachDokployNetwork: true,
    });
    await this.startDatabase(db);
  }

  /** 在服务器上把 Traefik 接入这些网络(已经接入的跳过)。有问题时返回说明,没问题返回 undefined */
  private async connectTraefik(networks: string[]): Promise<string | undefined> {
    for (const net of networks) if (!SAFE_NAME.test(net)) return `网络名不合法: ${net}`;
    const missing = `echo "网络 $n 不存在"; exit 1`;
    const script = [
      "set -eu",
      `T=${this.traefikContainer}`,
      `for n in ${networks.join(" ")}; do`,
      `  docker network inspect "$n" >/dev/null 2>&1 || { ${missing}; }`,
      `  if docker inspect "$T" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' | tr ' ' '\n' | grep -qx "$n"; then continue; fi`,
      '  docker network connect "$n" "$T"',
      '  echo "已把 $T 接入 $n"',
      "done",
    ].join("\n");
    const run = await this.runOnce({
      name: this.nextScheduleName(`${BACKUP_SCHEDULE_PREFIX}net-`),
      cronExpression: NEVER,
      command: "ferry-network",
      script,
      shellType: "bash",
      scheduleType: "dokploy-server",
      enabled: false,
    });
    if (run.status === "done") return undefined;
    console.error(`把 Traefik 接入应用网络失败:\n${run.logs}`);
    return "部署平台:把网关接入应用的网络失败,请联系平台管理员";
  }

  private async defaultEnvironment(projectId: string): Promise<DokployEnvironment> {
    const project = await this.client.query<DokployProject>("project.one", { projectId });
    const environments = project.environments ?? [];
    const environment = environments.find((e) => e.isDefault) ?? environments[0];
    if (!environment) throw new Error(`部署平台上的项目 ${projectId} 没有环境`);
    return environment;
  }

  /**
   * 构建完成后,等新容器实际运行、旧容器全部停止。
   * 新容器连续退出两次就是启动即崩溃(Swarm 会一直重启它),不再等到超时
   */
  private async waitForNewTask(appId: string, appName: string, oldTasks: Set<string>, deadline: number): Promise<CommandResult> {
    const startDeadline = Math.min(deadline, Date.now() + this.startTimeoutMs);
    /** 新容器第一次被看到在运行的时间;它退出或换了一个容器就重新计时 */
    let stable: { containerId: string; since: number } | undefined;
    for (;;) {
      const tasks = (await this.tasks(appName)).filter((t) => !oldTasks.has(t.containerId) || isActuallyRunning(t));
      const running = tasks.filter(isActuallyRunning);
      const newTask = running.find((t) => !oldTasks.has(t.containerId));
      const oldRunning = running.some((t) => oldTasks.has(t.containerId));
      if (newTask && !oldRunning) {
        if (stable?.containerId !== newTask.containerId) stable = { containerId: newTask.containerId, since: Date.now() };
        if (Date.now() - stable.since >= this.stableMs) return { ok: true };
      } else {
        stable = undefined;
      }
      const crashed = tasks.filter((t) => !oldTasks.has(t.containerId) && hasExited(t)).map((t) => t.containerId);
      if (crashed.length >= 2 || Date.now() > startDeadline) {
        // 先读这次部署退出的容器自己的输出;读不到再用应用日志(更新时它返回的是还在运行的旧版本的输出)。
        // 只看这次部署的容器:以前版本留下的退出容器说的是别的代码
        const exited = await this.exitedContainerLogs(appName, crashed).catch(() => undefined);
        if (exited) return { ok: false, reason: "start", logs: exited };
        const raw = await this.getLogs(appId, this.failureLogLines).catch(() => "");
        return { ok: false, reason: "start", logs: lastStartLogs(raw) };
      }
      await this.sleep(this.pollIntervalMs);
    }
  }

  /**
   * 读这次部署的容器里最近退出的那个的输出(taskIds 是这次部署新起、已经退出的 Swarm 任务)。Dokploy 的 application.readLogs 只返回正在运行的容器的输出:
   * 更新时旧版本还在运行,读到的是旧版本的日志,新版本的崩溃信息就丢了(实测)。
   * 所以在 Dokploy 所在服务器上直接用 docker logs 读(和迁移前备份一样,用 dokploy-server 类型的一次性任务)。
   * 没有已退出的容器时返回 undefined
   */
  private async exitedContainerLogs(appName: string, taskIds: string[]): Promise<string | undefined> {
    // Dokploy 返回的 containerId 其实是 Swarm 任务 ID,容器名是 <服务名>.<序号>.<任务 ID>
    const ids = taskIds.filter((id) => /^[a-z0-9]+$/i.test(id));
    if (!SAFE_NAME.test(appName) || ids.length === 0) return undefined;
    const filters = ids.map((id) => `--filter "name=^${appName}\\.[0-9]+\\.${id}$"`).join(" ");
    const script = [
      `cid=$(docker ps -a -q ${filters} --filter status=exited | head -n1)`,
      'if [ -z "$cid" ]; then exit 0; fi',
      // 退出码、是否因内存超限被杀、启动和退出时间:应用什么都没输出时,只能靠这些判断原因
      `docker inspect "$cid" | grep -E '"(ExitCode|OOMKilled|StartedAt|FinishedAt)"' | sed 's/^ */${STATE_PREFIX} /'`,
      `docker logs --timestamps --tail ${this.failureLogLines} "$cid" 2>&1`,
    ].join("\n");
    const run = await this.runOnce(
      {
        name: this.nextScheduleName(`${COMMAND_SCHEDULE_PREFIX}logs-`),
        cronExpression: NEVER,
        command: "ferry-logs",
        script,
        shellType: "bash",
        scheduleType: "dokploy-server",
        enabled: false,
      },
      { logsOnSuccess: true },
    );
    return describeExitedContainer(run.logs);
  }

  /** 等服务的容器实际运行起来,最多等 startTimeoutMs */
  private async waitUntilRunning(appName: string): Promise<boolean> {
    const deadline = Date.now() + this.startTimeoutMs;
    for (;;) {
      if ((await this.tasks(appName).catch(() => [])).some(isActuallyRunning)) return true;
      if (Date.now() > deadline) return false;
      await this.sleep(this.pollIntervalMs);
    }
  }

  private tasks(appName: string): Promise<DokployServiceTask[]> {
    return this.client.query<DokployServiceTask[]>("docker.getServiceContainersByAppName", { appName });
  }

  /** 备份目录要拼进带 rm 的脚本:必须是绝对路径、至少两级、不含 . 和 .. */
  private checkBackupRoot(action: string): void {
    const segments = this.backupRoot.split("/").filter(Boolean);
    if (
      !/^\/[a-zA-Z0-9._/-]+$/.test(this.backupRoot) ||
      segments.length < 2 ||
      segments.some((segment) => segment === "." || segment === "..")
    ) {
      throw new Error(`备份目录不安全,拒绝${action}: ${this.backupRoot}`);
    }
  }

  private postgres(postgresId: string): Promise<DokployPostgres> {
    return this.client.query<DokployPostgres>("postgres.one", { postgresId });
  }

  private scheduleSeq = 0;
  /** 本进程当前正在执行的临时定时任务 ID 与前置登记的名称,消除 schedule.create 跨网络往返期间被误删的竞态 */
  private readonly activeSchedules = new Set<string>();
  private readonly activeScheduleNames = new Set<string>();

  private nextScheduleName(prefix: string): string {
    return `${prefix}${this.now().getTime()}-${++this.scheduleSeq}`;
  }

  /** 新建一个只手动触发的定时任务,执行一次后删除,返回结果和(失败时的)日志 */
  private async runOnce(
    schedule: Record<string, unknown>,
    options: { logsOnSuccess?: boolean } = {},
  ): Promise<{ status: string; logs: string }> {
    const scheduleName = typeof schedule.name === "string" ? schedule.name : undefined;
    if (scheduleName) this.activeScheduleNames.add(scheduleName);
    let createdId: string | undefined;
    try {
      const created = await this.client.mutate<DokploySchedule>("schedule.create", schedule);
      createdId = created.scheduleId;
      this.activeSchedules.add(created.scheduleId);
      const run = await this.client.mutate<ScheduleRun>("schedule.runManually", { scheduleId: created.scheduleId });
      let status = run.status;
      let deploymentId = run.deploymentId;
      // 实测是执行完才返回;万一返回时还在执行,按任务的执行记录等到结束
      if (status !== "done" && status !== "error") {
        const latest = await this.waitForScheduleIdle(created.scheduleId);
        status = latest?.status ?? "error";
        deploymentId = latest?.deploymentId ?? deploymentId;
      }
      const logs =
        (status === "done" && !options.logsOnSuccess) || !deploymentId
          ? ""
          : await this.client.query<string>("deployment.readLogs", { deploymentId, tail: this.failureLogLines });
      return { status, logs };
    } finally {
      if (createdId) {
        await this.client.mutate("schedule.delete", { scheduleId: createdId }).catch(() => {});
        this.activeSchedules.delete(createdId);
      }
      if (scheduleName) this.activeScheduleNames.delete(scheduleName);
    }
  }

  /**
   * 回收进程重启或网络抖动遗留在 Dokploy 上的全局临时任务(ferry-backup-* 与 ferry-command-logs-*):
   * - 严格匹配禁用态、NEVER cron 与毫秒时间戳名称格式,绝不触碰管理员手动创建的常驻备份定时任务;
   * - 跳过本进程正在创建/执行的任务以及创建时间未知或未满 minAgeMs 的新任务;
   * - 若遗留任务仍在 running,等待其空闲确认后再删;超时或查询异常则跳过留待下轮巡检,绝不强删截断脚本。
   */
  async cleanupServerSchedules(options: { minAgeMs?: number } = {}): Promise<number> {
    const minAgeMs = options.minAgeMs ?? 0;
    const nowMs = this.now().getTime();
    // dokploy-server 类型不按 id 过滤(返回当前组织全部),但 id 必填且不能为空:
    // 空串在查询串里会被当成未传,返回 400
    const schedules = await this.client.query<DokploySchedule[]>("schedule.list", {
      id: "dokploy-server",
      scheduleType: "dokploy-server",
    });
    let removed = 0;
    for (const item of schedules) {
      if (!isFerryServerSchedule(item)) continue;
      if (this.activeSchedules.has(item.scheduleId) || this.activeScheduleNames.has(item.name)) continue;
      const createdMs = scheduleCreatedMs(item);
      if (minAgeMs > 0 && (createdMs === undefined || nowMs - createdMs < minAgeMs)) continue;
      try {
        const mayBeRunning = item.deployments === undefined || item.deployments.some((d) => d.status === "running");
        if (mayBeRunning && !(await this.waitUntilScheduleIdle(item.scheduleId))) continue;
        const deleted = await this.client
          .mutate("schedule.delete", { scheduleId: item.scheduleId })
          .then(() => true)
          .catch((err: unknown) => {
            if (isNotFound(err)) return false;
            throw err;
          });
        if (deleted) removed++;
      } catch (err) {
        console.error(`清理残留 Dokploy 临时任务 ${item.name}(${item.scheduleId})失败: ${(err as Error).message}`);
      }
    }
    return removed;
  }

  /** 等定时任务最近一次执行结束,返回那次执行记录 */
  private async waitForScheduleIdle(scheduleId: string): Promise<DokployDeployment | undefined> {
    const deadline = this.now().getTime() + this.commandTimeoutMs;
    for (;;) {
      const runs = await this.client.query<DokployDeployment[]>("deployment.allByType", { id: scheduleId, type: "schedule" });
      const latest = runs[0];
      if (!latest || latest.status !== "running") return latest;
      if (this.now().getTime() > deadline) return { ...latest, status: "error" };
      await this.sleep(this.pollIntervalMs);
    }
  }

  /** 确认遗留定时任务已不再运行;超时或查询报错时返回 false(保守跳过删除) */
  private async waitUntilScheduleIdle(scheduleId: string): Promise<boolean> {
    const deadline = this.now().getTime() + this.commandTimeoutMs;
    for (;;) {
      let runs: DokployDeployment[];
      try {
        runs = await this.client.query<DokployDeployment[]>("deployment.allByType", { id: scheduleId, type: "schedule" });
      } catch {
        return false;
      }
      if (!runs.some((r) => r.status === "running")) return true;
      if (this.now().getTime() > deadline) return false;
      await this.sleep(this.pollIntervalMs);
    }
  }

  private deployments(appId: string): Promise<DokployDeployment[]> {
    return this.client.query<DokployDeployment[]>("deployment.all", { applicationId: appId });
  }

}

/** 版本的镜像名,要拼进服务器上执行的脚本 */
function versionImage(appName: string, version: string): string {
  if (!SAFE_NAME.test(appName) || !SAFE_NAME.test(version)) throw new Error(`应用服务名或版本号不合法: ${appName} ${version}`);
  return `${appName}:${IMAGE_TAG_PREFIX}${version}`;
}

function timeout(reason: string): CommandResult {
  return { ok: false, reason: "platform", logs: `部署平台:${reason},已等待超过上限` };
}

const EPHEMERAL_SERVER_SCHEDULE_NAME = /^(?:ferry-backup-(?:(?:delete|net|daily|image|files)-)?|ferry-command-logs-)(\d{10,})(?:-\d+)?$/;

function isFerryServerSchedule(item: DokploySchedule): boolean {
  if (item.enabled === true) return false;
  if (item.cronExpression !== undefined && item.cronExpression !== NEVER) return false;
  return EPHEMERAL_SERVER_SCHEDULE_NAME.test(item.name);
}

function scheduleCreatedMs(schedule: DokploySchedule): number | undefined {
  // 优先解析 Ferry 本机时钟生成的名称时间戳后缀,避免 Ferry 与 Dokploy 双机时钟偏差导致误判年龄
  const match = EPHEMERAL_SERVER_SCHEDULE_NAME.exec(schedule.name);
  if (match) return Number(match[1]);
  if (schedule.createdAt) {
    const parsed = Date.parse(schedule.createdAt);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return undefined;
}

/** 解析 KEY=value 按行拼接的环境变量文本 */
export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index <= 0 || line.trimStart().startsWith("#")) continue;
    env[line.slice(0, index).trim()] = unquote(line.slice(index + 1));
  }
  return env;
}

/**
 * 拼成 Dokploy 保存的环境变量文本。Dokploy 部署时按 dotenv 解析:没加引号的值从 # 起算注释、首尾空格被去掉、
 * 首尾的引号被去掉。这样的值加上单引号(值里有单引号时用反引号,dotenv 对这两种引号里的内容不做转义处理)。
 * 两种引号都有的值没法原样表示,应用密钥在保存时就拒绝了(secrets.ts)
 */
export function formatEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${quote(value)}`)
    .join("\n");
}

function quote(value: string): string {
  if (!/#|^\s|\s$|^['"`]/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes("`")) return `\`${value}\``;
  throw new Error("环境变量的值里同时有单引号和反引号,无法原样写入");
}

function unquote(value: string): string {
  const q = value[0];
  return value.length >= 2 && (q === "'" || q === "`") && value.endsWith(q) ? value.slice(1, -1) : value;
}
