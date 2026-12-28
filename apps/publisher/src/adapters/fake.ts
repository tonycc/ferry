import type { AlertNotice, Notice } from "../notify/store";
import { MemoryArchiveStore } from "./archive-store";
import { MemoryDirectory } from "./directory";
import type {
  Adapters,
  Archive,
  CommandResult,
  FailureReason,
  HealthResult,
  DeployPlatform,
  Finding,
  HealthChecker,
  Notifier,
  RuntimeStatus,
  Scanner,
  ServiceRuntime,
} from "./types";

/**
 * 内存假实现:不接触任何外部系统,用于本地开发和测试。
 * 公开的字段是给测试用来制造失败和检查调用的开关。
 */

export class FakePlatform implements DeployPlatform {
  calls: string[] = [];
  env = new Map<string, Record<string, string>>();
  /** 每个应用当前部署的版本 */
  deployedVersion = new Map<string, string>();
  /** 代码包内容里含有这些标记时,部署失败 */
  failDeployMarkers = new Set<string>();
  /** 带标记的代码包部署失败时报告的原因 */
  failDeployReason: FailureReason = "build";
  failMigrate = false;
  stopped = new Set<string>();
  private seq = 0;

  private id(prefix: string): string {
    return `${prefix}_${++this.seq}`;
  }

  /** 和真实平台一样按名称查找或新建,只有真正新建时才记入 calls */
  private readonly projects = new Map<string, string>();
  private readonly apps = new Map<string, string>();
  /** 数据库名称 → ID 和是否在运行 */
  readonly databases = new Map<string, { id: string; running: boolean }>();

  async createProject(name: string): Promise<string> {
    let id = this.projects.get(name);
    if (!id) {
      this.calls.push(`createProject:${name}`);
      id = this.id("proj");
      this.projects.set(name, id);
    }
    return id;
  }

  async createApp(input: { name: string }): Promise<string> {
    let id = this.apps.get(input.name);
    if (!id) {
      this.calls.push(`createApp:${input.name}`);
      id = this.id("app");
      this.apps.set(input.name, id);
    }
    return id;
  }

  async createDatabase(input: { name: string }) {
    let db = this.databases.get(input.name);
    if (!db) {
      this.calls.push(`createDatabase:${input.name}`);
      db = { id: this.id("db"), running: true };
      this.databases.set(input.name, db);
    } else if (!db.running) {
      this.calls.push(`startDatabase:${db.id}`);
      db.running = true;
    }
    return {
      databaseId: db.id,
      connectionUrl: `postgres://app:fake@${input.name}-db:5432/${input.name}`,
    };
  }

  /** 域名 → 端口。只有新建或端口变了才记入 calls,和真实平台一样“没有变化就什么都不做” */
  readonly domains = new Map<string, number>();
  gatewayAddress: string | undefined;

  async attachDomain(input: { host: string; port: number }): Promise<void> {
    if (this.domains.get(input.host) === input.port) return;
    this.calls.push(`attachDomain:${input.host}`);
    this.domains.set(input.host, input.port);
  }

  /** 装过的证书:ID → 证书链 */
  certificates = new Map<string, string>();
  async installCertificate(input: { name: string; chain: string; privateKey: string; id?: string }): Promise<string> {
    const id = input.id ?? this.id("cert");
    this.certificates.set(id, input.chain);
    this.calls.push(`installCertificate:${input.name}`);
    return id;
  }

  async ensureGateway(input: { authAddress: string }): Promise<void> {
    this.gatewayAddress = input.authAddress;
  }

  async setEnv(appId: string, env: Record<string, string>, keep?: readonly string[]): Promise<void> {
    this.calls.push(`setEnv:${appId}`);
    const current = { ...this.env.get(appId) };
    if (keep) for (const name of Object.keys(current)) if (!keep.includes(name)) delete current[name];
    this.env.set(appId, { ...current, ...env });
  }

  /** 每次部署带的数据库 ID(网络隔离时数据库要和应用一起挪,回滚也要带) */
  readonly deployedWithDatabase: (string | undefined)[] = [];

  async deploy(appId: string, archive: Archive, options: { databaseId?: string } = {}): Promise<CommandResult> {
    this.calls.push(`deploy:${archive.version}`);
    this.deployedWithDatabase.push(options.databaseId);
    this.mountFiles(appId);
    const content = archive.zip.toString("latin1");
    if ([...this.failDeployMarkers].some((marker) => content.includes(marker))) {
      return { ok: false, reason: this.failDeployReason, logs: "error: build failed\nnpm ERR! missing script: build" };
    }
    this.deployedVersion.set(appId, archive.version);
    this.images.set(appId, (this.images.get(appId) ?? new Set()).add(archive.version));
    return { ok: true };
  }

  /** 应用 ID → 留着镜像的版本 */
  readonly images = new Map<string, Set<string>>();
  /** 切换镜像时要返回的失败;不设就成功 */
  switchFailure: Extract<CommandResult, { ok: false }> | undefined;

  async switchVersion(appId: string, version: string, options: { databaseId?: string } = {}): Promise<CommandResult | undefined> {
    if (!this.images.get(appId)?.has(version)) return undefined;
    this.calls.push(`switchVersion:${version}`);
    this.deployedWithDatabase.push(options.databaseId);
    this.mountFiles(appId);
    if (this.switchFailure) return this.switchFailure;
    this.deployedVersion.set(appId, version);
    return { ok: true };
  }

  async pruneImages(appId: string, keep: string[]): Promise<void> {
    const images = this.images.get(appId);
    if (images) for (const version of images) if (!keep.includes(version)) images.delete(version);
  }

  /** 部署平台自己的每晚清理开着没有 */
  platformCleanup = true;
  failCleanup = false;

  async takeOverDockerCleanup(): Promise<boolean> {
    const was = this.platformCleanup;
    this.platformCleanup = false;
    return was;
  }

  async cleanupDocker(): Promise<void> {
    this.calls.push("cleanupDocker");
    if (this.failCleanup) throw new Error("每晚的 Docker 清理失败");
  }

  async runCommand(_appId: string, command: string): Promise<CommandResult> {
    this.calls.push(`runCommand:${command}`);
    return this.failMigrate ? { ok: false, reason: "command", logs: "relation \"items\" already exists" } : { ok: true };
  }

  /** 应用名 → 文件目录占用的字节数;部署时建(和真实平台一样),下线后还在 */
  readonly files = new Map<string, number>();

  async measureAppFiles(): Promise<Map<string, number>> {
    return new Map(this.files);
  }

  async dailyBackupFiles(name: string, day: string): Promise<void> {
    if (this.files.has(name)) await this.recordDaily(`files:${name}`, day);
  }

  async deleteAppFiles(name: string): Promise<void> {
    this.calls.push(`deleteAppFiles:${name}`);
    this.files.delete(name);
    this.dailyBackups.delete(`files:${name}`);
  }

  private mountFiles(appId: string): void {
    for (const [name, id] of this.apps) if (id === appId && !this.files.has(name)) this.files.set(name, 0);
  }

  async backupDatabase(databaseId: string, _name: string): Promise<string> {
    this.calls.push(`backupDatabase:${databaseId}`);
    return this.id("backup");
  }

  /** 定时备份:已有的备份(数据库 ID 或 "ferry" → 日期)、备份目录的剩余空间、要失败的数据库 ID */
  dailyBackups = new Map<string, string[]>();
  freeBytes = 100 * 1024 ** 3;
  failDailyBackup = new Set<string>();

  async prepareDailyBackup(input: { day: string; beforeDay: string }): Promise<{ removed: number; freeBytes: number }> {
    this.calls.push(`prepareDailyBackup:${input.beforeDay}`);
    let removed = 0;
    for (const [key, days] of this.dailyBackups) {
      const newest = [...days].sort().at(-1);
      const kept = days.filter((day) => day === newest || day >= input.beforeDay);
      removed += days.length - kept.length;
      this.dailyBackups.set(key, kept);
    }
    return { removed, freeBytes: this.freeBytes };
  }

  async dailyBackupDatabase(databaseId: string, day: string): Promise<void> {
    await this.recordDaily(databaseId, day);
  }

  async dailyBackupSelf(input: { day: string }): Promise<void> {
    await this.recordDaily("ferry", input.day);
  }

  private async recordDaily(key: string, day: string): Promise<void> {
    const days = this.dailyBackups.get(key) ?? [];
    if (days.includes(day)) return;
    this.calls.push(`dailyBackup:${key}`);
    if (this.failDailyBackup.has(key)) throw new Error(`${key} 定时备份失败`);
    this.dailyBackups.set(key, [...days, day]);
  }

  async getLogs(): Promise<string> {
    return "(fake) 应用日志";
  }

  /** 应用 ID 或数据库 ID → 容器现状;没设过的按正在运行返回 */
  readonly runtime = new Map<string, ServiceRuntime>();

  async runtimeStatus(input: { appId: string; databaseId?: string }): Promise<RuntimeStatus> {
    const of = (id: string) => this.runtime.get(id) ?? { listed: true, running: true, exits: [] };
    return { app: of(input.appId), ...(input.databaseId ? { database: of(input.databaseId) } : {}) };
  }

  async stopApp(appId: string): Promise<void> {
    this.calls.push(`stopApp:${appId}`);
    this.stopped.add(appId);
  }

  async startApp(appId: string): Promise<void> {
    this.calls.push(`startApp:${appId}`);
    this.stopped.delete(appId);
  }

  async removeApp(appId: string): Promise<void> {
    this.calls.push(`removeApp:${appId}`);
    for (const [name, id] of this.apps) if (id === appId) this.apps.delete(name);
    this.deployedVersion.delete(appId);
    this.images.delete(appId);
    this.env.delete(appId);
  }

  async stopDatabase(databaseId: string): Promise<void> {
    this.calls.push(`stopDatabase:${databaseId}`);
    for (const db of this.databases.values()) if (db.id === databaseId) db.running = false;
  }

  async deleteDatabase(databaseId: string): Promise<void> {
    this.calls.push(`deleteDatabase:${databaseId}`);
    this.dailyBackups.delete(databaseId);
    for (const [name, db] of this.databases) if (db.id === databaseId) this.databases.delete(name);
  }

  async ensureGatewayNetworks(appNames: string[]): Promise<{ networks: number; warnings: string[] }> {
    return { networks: appNames.length, warnings: [] };
  }

  async deleteAppNetwork(name: string): Promise<void> {
    this.calls.push(`deleteAppNetwork:${name}`);
  }

  async cleanupServerSchedules(): Promise<number> {
    return 0;
  }

  async deleteProject(projectId: string): Promise<void> {
    this.calls.push(`deleteProject:${projectId}`);
    for (const [name, id] of this.projects) if (id === projectId) this.projects.delete(name);
  }
}

export class FakeScanner implements Scanner {
  findings: Finding[] = [];
  async scan(): Promise<Finding[]> {
    return this.findings;
  }
}

export class FakeHealth implements HealthChecker {
  healthy = true;
  /** 不健康时报告的状态码 */
  status = 502;
  async check(): Promise<HealthResult> {
    return this.healthy ? { ok: true } : { ok: false, status: this.status };
  }
}

export class FakeNotifier implements Notifier {
  /** 每个收件人一条;告警给每位管理员各记一条,文字前面加“【Ferry 告警】” */
  sent: { userId: string; message: string }[] = [];
  notices: { userId: string; notice: Notice }[] = [];
  alerts: AlertNotice[] = [];
  resolved: { key: string; note: string }[] = [];
  async notify(userId: string, notice: Notice): Promise<void> {
    this.sent.push({ userId, message: notice.message });
    this.notices.push({ userId, notice });
  }
  async alert(alert: AlertNotice, adminIds: readonly string[]): Promise<void> {
    this.alerts.push(alert);
    for (const userId of adminIds) this.sent.push({ userId, message: `【Ferry 告警】${alert.message}` });
  }
  async resolveAlerts(key: string, note: string): Promise<void> {
    this.resolved.push({ key, note });
  }
}

export interface FakeAdapters extends Adapters {
  platform: FakePlatform;
  scanner: FakeScanner;
  health: FakeHealth;
  notifier: FakeNotifier;
  directory: MemoryDirectory;
}

export function createFakeAdapters(): FakeAdapters {
  return {
    platform: new FakePlatform(),
    archives: new MemoryArchiveStore(),
    scanner: new FakeScanner(),
    health: new FakeHealth(),
    notifier: new FakeNotifier(),
    directory: new MemoryDirectory(),
  };
}
