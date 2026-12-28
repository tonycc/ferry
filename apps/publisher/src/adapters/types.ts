import type { AlertNotice, Notice } from "../notify/store";

/**
 * 工作流只依赖这些接口,不直接依赖任何外部系统。
 * 每个接口在 fake.ts 里有内存假实现,真实实现各自一个文件。
 */

/**
 * 部署或命令失败的原因,决定 agent 该不该改代码:
 * - build:构建失败(依赖装不上、Dockerfile 出错),改代码;
 * - start:构建成功但容器没有运行起来(启动就崩溃),改代码;
 * - command:命令执行失败(迁移脚本出错),改代码;
 * - platform:部署平台本身的问题(超时等),不是代码的问题,不要改代码
 */
export type FailureReason = "build" | "start" | "command" | "platform";

export type CommandResult = { ok: true } | { ok: false; reason: FailureReason; logs: string };

/** 应用某个版本的代码包(zip) */
export interface Archive {
  version: string;
  zip: Buffer;
}

/** 一个服务(应用或数据库)的容器现状 */
export interface ServiceRuntime {
  /** 部署平台列出了它的容器。没列出来可能是服务停了,也可能是平台查询出错 */
  listed: boolean;
  /** 有容器实际在运行 */
  running: boolean;
  /** 已经退出的容器,部署平台只留最近几个;error 是平台给出的原因(带退出码) */
  exits: { id: string; error?: string }[];
}

export interface RuntimeStatus {
  app: ServiceRuntime;
  database?: ServiceRuntime;
}

/** 部署平台(Dokploy) */
export interface DeployPlatform {
  /** 以下三个都是按名称查找或新建:已有同名的就复用 */
  createProject(name: string): Promise<string>;
  createApp(input: { projectId: string; name: string; port: number }): Promise<string>;
  /** 查找或新建数据库,并确保它在运行(停着的会启动),返回连接串 */
  createDatabase(input: {
    projectId: string;
    name: string;
  }): Promise<{ databaseId: string; connectionUrl: string }>;
  /**
   * 让应用的域名指向这个端口,并挂上登录网关。已有的域名端口不对、没挂网关,
   * 或者部署平台上的路由配置丢了时会更新,所以每次发布都可以调用;没有变化时什么都不做
   */
  attachDomain(input: { appId: string; host: string; port: number }): Promise<void>;
  /** 写入登录网关的配置(Traefik 中间件),服务启动时调用。authAddress 是 Traefik 能访问到的 /authz 地址 */
  ensureGateway(input: { authAddress: string }): Promise<void>;
  /**
   * 安装 TLS 证书(交给 Traefik,按 SNI 选用)。传了 id 时原地替换那一张,返回证书 ID。
   * 装好后 Traefik 不会自己加载,调用方随后用 ensureGateway 重写一次网关配置触发加载(docs/dokploy-findings.md)
   */
  installCertificate(input: { name: string; chain: string; privateKey: string; id?: string }): Promise<string>;
  /**
   * 写入环境变量。不传 keep 时合并写入:只更新传入的变量,保留已有的其他变量。
   * 传了 keep 时整体替换:结果只有 env 里的变量,外加已有变量中名称在 keep 里的
   * (发布时用它移除控制台上删掉的密钥:Ferry 是应用环境变量唯一的写入方)
   */
  setEnv(appId: string, env: Record<string, string>, keep?: readonly string[]): Promise<void>;
  /**
   * 上传代码包并构建部署,结束后才返回。应用的文件目录(任务 5.11)在这时挂到 /data。databaseId 是应用的数据库:网络隔离时数据库要和应用一起挪进应用自己的网络,
   * 回滚也要传(回滚不经过建库那一步)
   */
  deploy(appId: string, archive: Archive, options?: { databaseId?: string }): Promise<CommandResult>;
  /**
   * 把应用切换到以前部署成功过的版本的镜像,不重新构建(任务 5.3)。部署成功的版本由 deploy 留下镜像。
   * 这个版本的镜像已经不在了时返回 undefined,线上没有动过,调用方改用 deploy 重新构建
   */
  switchVersion(appId: string, version: string, options?: { databaseId?: string }): Promise<CommandResult | undefined>;
  /** 只保留应用这些版本的镜像,其余版本的删掉;正在运行的镜像不受影响 */
  pruneImages(appId: string, keep: string[]): Promise<void>;
  /**
   * 接管部署平台每晚的 Docker 清理:平台自己的清理会删掉所有没在运行的镜像,回滚就要重新构建。
   * 平台的开着时关掉并返回 true;已经关了返回 false
   */
  takeOverDockerCleanup(): Promise<boolean>;
  /** 每晚的 Docker 清理:退出的容器、没用的镜像和构建缓存,留下应用各版本的镜像。失败时抛错 */
  cleanupDocker(): Promise<void>;
  /** 在应用容器里执行一条命令(用于数据库迁移) */
  runCommand(appId: string, command: string): Promise<CommandResult>;
  /** 迁移前备份数据库,同时给应用 name 的文件目录留一份同样时间的快照。返回备份的位置 */
  backupDatabase(databaseId: string, name: string): Promise<string>;
  /**
   * 每天定时备份(任务 2.16)的一轮开始前调用:清掉 beforeDay(YYYY-MM-DD)之前的定时备份,
   * 每个目录至少留最新一份,迁移前备份不动;返回删掉的文件数和备份目录所在磁盘的剩余空间(字节)
   */
  prepareDailyBackup(input: { day: string; beforeDay: string }): Promise<{ removed: number; freeBytes: number }>;
  /** 把数据库备份成 day 这天的定时备份(和迁移前备份分开放);这天已经有了就不再备份。失败时抛错 */
  dailyBackupDatabase(databaseId: string, day: string): Promise<void>;
  /**
   * 把应用的文件目录(任务 5.11)备份成 day 这天的定时备份,只存新增和改动的文件;这天已经有了、应用还没有目录时什么都不做。
   * 要在备份完它的数据库之后调用:这样备份里的数据库记录的文件都在
   */
  dailyBackupFiles(name: string, day: string): Promise<void>;
  /** 每个应用的文件目录实际占用的磁盘(含已下线的应用) */
  measureAppFiles(): Promise<AppFilesUsage>;
  /** 管理员删除应用时:删掉文件目录和它的全部备份。要先删掉应用;已经删掉的不报错 */
  deleteAppFiles(name: string): Promise<void>;
  /**
   * 把 Ferry 自己的数据库和代码包备份成 day 这天的定时备份;这天已经有了就不再备份。
   * container 是 Ferry 自己的容器(按它的 docker compose 项目找数据库容器),archiveDir 是代码包在容器里的目录。
   * 找不到容器或备份失败时抛错
   */
  dailyBackupSelf(input: { day: string; container: string; archiveDir: string }): Promise<void>;
  getLogs(appId: string, lines: number): Promise<string>;
  /** 应用和它的数据库的容器现状(线上应用监控每分钟查一次) */
  runtimeStatus(input: { appId: string; databaseId?: string }): Promise<RuntimeStatus>;
  /** 停止应用的服务(管理员停用时用),数据和配置保留 */
  stopApp(appId: string): Promise<void>;
  startApp(appId: string): Promise<void>;
  /** 下线:删除应用(连同域名和各版本的镜像),等它的容器都停掉后返回 */
  removeApp(appId: string): Promise<void>;
  /** 下线:停止数据库,数据保留;之后 createDatabase 会重新启动它 */
  stopDatabase(databaseId: string): Promise<void>;
  /**
   * 管理员删除应用时:彻底删除数据库,连同数据卷和服务器上的迁移前备份,数据无法恢复。
   * 可以重复调用:中途失败后再调用一次会把剩下的做完,已经删掉的不报错
   */
  deleteDatabase(databaseId: string): Promise<void>;
  /** 删除部署平台上的项目;应用和数据库要先删掉。已经删掉的不报错 */
  deleteProject(projectId: string): Promise<void>;
  /**
   * 网络隔离:让网关(Traefik)接入这些应用的网络。启动时和之后定时调用,网关容器被重建后据此恢复。
   * 返回接入的网络数,以及需要提醒管理员的问题(如 Traefik 管理接口没关)
   */
  ensureGatewayNetworks(appNames: string[]): Promise<{ networks: number; warnings: string[] }>;
  /** 删除应用自己的网络(管理员删除应用时,应用和数据库删掉之后)。已经删掉的不报错 */
  deleteAppNetwork(name: string): Promise<void>;
  /**
   * 回收 Dokploy 服务器级残留的一次性定时任务(进程重启或网络闪断没来得及在 finally 删除的 ferry-backup-* / ferry-command-logs-*):
   * 跳过本进程正在执行的任务与创建时间不足 minAgeMs 的近期任务,返回清理掉的任务数。
   */
  cleanupServerSchedules(options?: { minAgeMs?: number }): Promise<number>;
}

/** 应用名 → 文件目录占用的字节数 */
export type AppFilesUsage = Map<string, number>;

/** 代码包存储:每次上传保存一份,部署和回滚时取回,按保留规则清理 */
export interface ArchiveStore {
  save(appName: string, version: string, zip: Buffer): Promise<void>;
  read(appName: string, version: string): Promise<Buffer | undefined>;
  /** 应用现有的全部代码包及保存时间 */
  list(appName: string): Promise<{ version: string; savedAt: Date }[]>;
  /** 删除一个代码包;不存在时不报错 */
  remove(appName: string, version: string): Promise<void>;
  /** 删除应用的全部代码包(管理员删除应用时);没有时不报错 */
  removeAll(appName: string): Promise<void>;
}

/** 密钥扫描发现的一处问题。不含密钥原文:扫描结果会存进发布记录、显示在控制台上 */
export interface Finding {
  /** 代码包里的路径 */
  file?: string;
  line?: number;
  /** 规则 ID(如 openai-api-key),决定给 agent 什么修复提示 */
  rule?: string;
  /** 是哪种密钥 */
  detail: string;
}

/** 发布前密钥扫描(gitleaks)。扫描本身出错时抛出异常,不能返回空结果 */
export interface Scanner {
  scan(zip: Buffer): Promise<Finding[]>;
}

/**
 * 健康检查结果。没通过时带上最后一次的结果,让 agent 分得清是没有响应、路径不对,还是接口报错:
 * status 是 HTTP 状态码,0 表示连不上或超时
 */
export type HealthResult = { ok: true } | { ok: false; status: number };

export interface HealthChecker {
  check(host: string, path: string): Promise<HealthResult>;
}

/**
 * 发送通知的方式(站内通知、服务日志、钉钉工作通知)。通知给某一个人;告警给全体平台管理员,adminIds 是发送时的管理员。
 * 实现可以抛出错误,由 notify/center.ts 的 NotificationCenter 统一兜住,不影响调用它的流程
 */
export interface Notifier {
  notify(userId: string, notice: Notice): Promise<void>;
  alert(alert: AlertNotice, adminIds: readonly string[]): Promise<void>;
  /** 后台任务恢复正常:处理这个 key 下还没处理的告警 */
  resolveAlerts?(key: string, note: string): Promise<void>;
}

/**
 * 组织架构:部门树、人员所属部门和在职状态(一期由平台管理员在控制台维护,见 org/service.ts)。
 * 用户 ID 和部门 ID 都带平台前缀(如 dingtalk:123),不同平台的 ID 不会冲突。
 */
export interface Directory {
  /** 在职、从钉钉同步来的人的钉钉 userid(发工作通知用);不支持时不实现 */
  dingtalkIdOf?(userId: string): string | undefined;
  /** 用户当前所属的全部部门;不在组织架构里的用户返回空数组 */
  departmentsOf(userId: string): Promise<string[]>;
  /**
   * 部门的全部上级部门,从直接上级往上排。不含根部门:
   * 根部门代表整个企业,把它算作上级会让直接挂在根部门下的人看到所有“本部门可见”的应用。
   */
  ancestorsOf(departmentId: string): Promise<string[]>;
  /** 在组织架构里且在职 */
  isActive(userId: string): Promise<boolean>;
  /** 在控制台设为平台管理员的在职人员(不含只在 ADMIN_USERS 里的人) */
  isAdmin(userId: string): Promise<boolean>;
  /**
   * managerId 是不是 userId 的上级:是 userId 当前所在的任一部门、或这些部门的任一上级部门(一直到根部门)的负责人,
   * 且在职。自己不算自己的上级。userId 已离职时按他最后所属的部门判断,上级照样能处理他留下的应用
   */
  isManagerOf(managerId: string, userId: string): Promise<boolean>;
  /** departmentId 是不是 ancestorId 本身或它的下级部门(逐级向上找,含根部门) */
  isWithin(departmentId: string, ancestorId: string): Promise<boolean>;
  /** 按登录时输入的账号(工号或手机号)找在职的人 */
  findLogin(account: string): Promise<string | undefined>;
  nameOf(userId: string): Promise<string | undefined>;
  /** 组织架构里的全部人员(管理员人员页用),含已离职的 */
  listUsers(): Promise<DirectoryUser[]>;
  /** 全部部门(选“指定范围”时用) */
  listDepartments(): Promise<{ id: string; parentId: string | null; name: string }[]>;
  departmentNameOf(departmentId: string): Promise<string | undefined>;
}

export interface DirectoryUser {
  id: string;
  name: string;
  departmentIds: string[];
  active: boolean;
  /** 有没有登记手机号:没有的话只能用工号登录 */
  hasMobile: boolean;
  jobNumber?: string;
}

export interface Adapters {
  platform: DeployPlatform;
  archives: ArchiveStore;
  scanner: Scanner;
  health: HealthChecker;
  notifier: Notifier;
  directory: Directory;
}
