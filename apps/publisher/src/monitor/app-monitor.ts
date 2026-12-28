import type { DeployPlatform, Directory, HealthChecker, HealthResult, Notifier, RuntimeStatus, ServiceRuntime } from "../adapters/types";
import type { Alerts } from "../alerts";
import type { AppRecord, Store } from "../workflow/store";
import type { Outage, OutageStore } from "./store";

export interface AppMonitorOptions {
  store: Pick<Store, "getApp" | "listApps" | "listUnfinishedReleases">;
  outages: OutageStore;
  platform: Pick<DeployPlatform, "runtimeStatus">;
  /** 只请求一次、不反复重试的健康检查 */
  health: HealthChecker;
  /** 应用当前的健康检查路径 */
  healthPath: (appName: string) => Promise<string | undefined>;
  /** 应用的统一入口(Traefik)有没有响应:没有响应时所有应用都打不开,是平台的问题,不逐个通知负责人 */
  gatewayUp: () => Promise<boolean>;
  notifier: Notifier;
  alerts: Alerts;
  directory: Pick<Directory, "nameOf" | "isActive">;
  /** 打不开超过多久还没恢复,告警平台管理员 */
  escalateMs: number;
  now?: () => Date;
  log?: (message: string) => void;
}

/** 连续几次失败才算故障、连续几次正常才算恢复:偶尔一次超时不打扰人,时好时坏时也不来回通知 */
const FAILURES_TO_OPEN = 3;
const SUCCESSES_TO_CLOSE = 2;
/** 这段时间里容器退出过这么多次,算反复重启(两次检查之间刚好能打开也算) */
const RESTART_WINDOW_MS = 10 * 60_000;
const RESTART_LIMIT = 3;
/** 这么久没有再退出就算稳定了,不用等满上面的窗口。取窗口的一半:匀速重启的应用不会被当成时好时坏 */
const RESTART_QUIET_MS = RESTART_WINDOW_MS / 2;
const CONCURRENCY = 8;
const GATEWAY_JOB = "访问应用的统一入口";

interface Exit {
  id: string;
  at: number;
  error?: string;
}

/** 一个应用的检查进度。只在内存里:Ferry 重启后重新数,最多晚几分钟发现 */
interface Progress {
  liveVersion: string;
  failures: number;
  successes: number;
  firstFailureAt?: Date;
  exits: Record<"app" | "database", ExitTracker>;
}

/** 记住见过的已退出容器,判断是不是在反复重启 */
class ExitTracker {
  private seen: Set<string> | undefined;
  private recent: Exit[] = [];

  /** 记下这次查到的;在反复重启时返回最近退出的那些,否则返回 undefined */
  record(service: ServiceRuntime, now: number): Exit[] | undefined {
    // 第一次看到的都是以前退出的(部署时换下来的、已经处理过的),不算
    if (this.seen) for (const e of service.exits) if (!this.seen.has(e.id)) this.recent.push({ ...e, at: now });
    this.recent = this.recent.filter((e) => now - e.at < RESTART_WINDOW_MS);
    // 平台没列出来(查询出错)时保留原来的,不然下次会把旧的当成新退出的
    if (service.listed) this.seen = new Set([...service.exits.map((e) => e.id), ...this.recent.map((e) => e.id)]);
    const last = this.recent.at(-1);
    return last && this.recent.length >= RESTART_LIMIT && now - last.at < RESTART_QUIET_MS ? this.recent : undefined;
  }
}

/**
 * 线上应用运行监控(任务 5.1):每分钟检查一遍在线的应用——能不能打开、容器是否在反复重启、数据库是否在运行。
 * 确认打不开时通知负责人一次,一直没恢复再告警平台管理员一次,恢复后通知负责人并自动处理告警。
 * 停用、下线、没上线过的不检查;正在发布或回滚的跳过,由发布流程自己判断成败。
 */
export class AppMonitor {
  private readonly progress = new Map<string, Progress>();
  private outages = new Map<string, Outage>();
  private gatewayFailures = 0;
  private running: Promise<void> | undefined;

  constructor(private readonly options: AppMonitorOptions) {}

  /** 启动时调用:读出上次还没恢复的故障 */
  async init(): Promise<void> {
    this.outages = new Map((await this.options.outages.list()).map((o) => [o.appName, o]));
  }

  /** 应用当前的故障;正常时返回 undefined */
  outageOf(appName: string): Outage | undefined {
    return this.outages.get(appName);
  }

  /** 定时调用;上一轮还没结束时不重叠 */
  tick(): Promise<void> {
    this.running ??= this.round().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  private async round(): Promise<void> {
    const apps = (await this.options.store.listApps()).filter(isOnline);
    await this.forgetOffline(new Set(apps.map((a) => a.name)));

    if (!(await this.options.gatewayUp())) {
      if (++this.gatewayFailures === FAILURES_TO_OPEN) {
        await this.options.alerts.jobStatus(GATEWAY_JOB, "Traefik 没有响应,所有应用都打不开。请检查服务器上的 Traefik 容器");
      }
      return;
    }
    this.gatewayFailures = 0;
    await this.options.alerts.jobStatus(GATEWAY_JOB);

    const releasing = await this.releasing();
    // 发布会换容器,之前数的都不算了
    for (const name of releasing) this.progress.delete(name);
    const idle = apps.filter((a) => !releasing.has(a.name));
    const probes = await mapLimit(idle, CONCURRENCY, (app) => this.probe(app));
    // Dokploy 查不到容器时(服务停了、查询命令出错)都返回空列表:整轮一个容器都没列出来的,当作查询出错,不据此判断
    const listed = probes.some((p) => p.runtime?.app.listed || p.runtime?.database?.listed);
    // 检查期间可能刚好开始了发布
    const startedSince = await this.releasing();
    for (const { app, path, health, runtime } of probes) {
      if (startedSince.has(app.name)) continue;
      const reason = this.judge(app, path, health, listed ? runtime : undefined);
      await this.update(app, reason).catch((err: unknown) => this.log(`更新应用 ${app.name} 的运行状态失败: ${messageOf(err)}`));
    }
  }

  private async releasing(): Promise<Set<string>> {
    return new Set((await this.options.store.listUnfinishedReleases()).map((r) => r.appName));
  }

  private async probe(app: AppRecord) {
    const path = await this.options.healthPath(app.name).catch(() => undefined);
    const [health, runtime] = await Promise.all([
      path === undefined ? undefined : this.options.health.check(app.host, path),
      app.platform.appId
        ? this.options.platform
            .runtimeStatus({ appId: app.platform.appId, databaseId: app.platform.databaseId })
            .catch((err: unknown) => void this.log(`查询应用 ${app.name} 的容器失败: ${messageOf(err)}`))
        : undefined,
    ]);
    return { app, path, health, runtime: runtime ?? undefined };
  }

  private progressOf(app: AppRecord): Progress {
    let p = this.progress.get(app.name);
    if (!p || p.liveVersion !== app.liveVersion) {
      p = { liveVersion: app.liveVersion!, failures: 0, successes: 0, exits: { app: new ExitTracker(), database: new ExitTracker() } };
      this.progress.set(app.name, p);
    }
    return p;
  }

  /** 这次检查有问题时返回原因。先看数据库和容器:它们是原因,打不开只是结果 */
  private judge(app: AppRecord, path: string | undefined, health: HealthResult | undefined, runtime: RuntimeStatus | undefined): string | undefined {
    const { exits } = this.progressOf(app);
    const now = this.now().getTime();
    // 两个都要记,不能查到一个有问题就跳过另一个:漏记的下次会被当成新退出的
    const dbExits = runtime?.database && exits.database.record(runtime.database, now);
    const appExits = runtime && exits.app.record(runtime.app, now);
    if (runtime?.database && !runtime.database.running) return "数据库没有在运行";
    if (dbExits) return `数据库在反复重启${outOfMemory(dbExits)}`;
    if (appExits) return `应用在反复退出重启${outOfMemory(appExits)}`;
    if (!health || health.ok) return undefined;
    if (health.status === 0) return "应用没有响应";
    if ([502, 503, 504].includes(health.status)) return `应用没有在运行,或没有监听端口(${health.status})`;
    return `健康检查 ${path} 返回 ${health.status}`;
  }

  private async update(app: AppRecord, reason: string | undefined): Promise<void> {
    const p = this.progressOf(app);
    const now = this.now();
    if (reason) {
      p.failures++;
      p.successes = 0;
      p.firstFailureAt ??= now;
    } else {
      p.successes++;
      p.failures = 0;
      p.firstFailureAt = undefined;
    }
    const outage = this.outages.get(app.name);
    if (!outage) {
      if (reason && p.failures >= FAILURES_TO_OPEN) await this.open(app.name, reason, p.firstFailureAt ?? now);
    } else if (!reason) {
      if (p.successes >= SUCCESSES_TO_CLOSE) await this.close(app.name, outage, now);
    } else {
      if (!outage.escalatedAt && now.getTime() - outage.since.getTime() >= this.options.escalateMs) {
        await this.escalate(app.name, { ...outage, reason }, now);
      } else if (outage.reason !== reason) {
        await this.save({ ...outage, reason });
      }
    }
  }

  /** 要发通知前重新读一次:检查期间可能刚停用、下线或转交 */
  private async current(appName: string): Promise<AppRecord | undefined> {
    const app = await this.options.store.getApp(appName);
    return app && isOnline(app) ? app : undefined;
  }

  // 下面三个都先存再发:存失败时下一轮再来,不会重复通知

  private async open(appName: string, reason: string, since: Date): Promise<void> {
    const app = await this.current(appName);
    if (!app) return;
    await this.save({ appName, since, reason });
    this.log(`应用 ${appName} 无法访问: ${reason}`);
    const next = reason.startsWith("数据库") ? "请联系平台管理员" : "可以让 Agent 查看应用日志,修好后重新发布";
    await this.options.notifier.notify(app.ownerId, { kind: "app.down", message: `应用 ${appName} 无法访问:${reason}。${next}`, appName });
  }

  private async escalate(appName: string, outage: Outage, now: Date): Promise<void> {
    const app = await this.current(appName);
    if (!app) return;
    await this.save({ ...outage, escalatedAt: now });
    const { directory, alerts } = this.options;
    const owner = `${(await directory.nameOf(app.ownerId)) ?? app.ownerId}${(await directory.isActive(app.ownerId)) ? "" : "(已离职)"}`;
    await alerts.send(`应用 ${appName} 已经 ${duration(outage.since, now)}无法访问:${outage.reason}。负责人 ${owner}`, { key: alertKey(appName), appName });
  }

  private async close(appName: string, outage: Outage, now: Date): Promise<void> {
    const app = await this.current(appName);
    if (!app) return;
    await this.clear(outage, "应用已恢复访问");
    this.log(`应用 ${appName} 已恢复访问`);
    await this.options.notifier.notify(app.ownerId, {
      kind: "app.recovered",
      message: `应用 ${appName} 已恢复访问,中断了约 ${duration(outage.since, now)}`,
      appName,
    });
  }

  /** 停用、下线、删除的应用不再检查:处理掉它的告警,不发恢复通知 */
  private async forgetOffline(online: Set<string>): Promise<void> {
    for (const name of this.progress.keys()) if (!online.has(name)) this.progress.delete(name);
    for (const outage of [...this.outages.values()]) {
      if (!online.has(outage.appName)) await this.clear(outage, "应用已停用、下线或删除");
    }
  }

  private async save(outage: Outage): Promise<void> {
    await this.options.outages.save(outage);
    this.outages.set(outage.appName, outage);
  }

  private async clear(outage: Outage, note: string): Promise<void> {
    if (outage.escalatedAt) await this.options.alerts.resolve(alertKey(outage.appName), note);
    await this.options.outages.remove(outage.appName);
    this.outages.delete(outage.appName);
  }

  private log(message: string): void {
    (this.options.log ?? ((m) => console.error(m)))(message);
  }
}

/** 上线过、没停用、没下线 */
function isOnline(app: AppRecord): boolean {
  return !!app.liveVersion && !app.disabled && !app.unpublishedAt;
}

function alertKey(appName: string): string {
  return `app-down:${appName}`;
}

/** 退出码 137 是被系统强制杀掉,多半是内存超过上限 */
function outOfMemory(exits: Exit[]): string {
  return exits.some((e) => e.error?.includes("(137)")) ? "(可能是内存超过上限)" : "";
}

function duration(from: Date, to: Date): string {
  const minutes = Math.max(1, Math.round((to.getTime() - from.getTime()) / 60_000));
  if (minutes < 60) return `${minutes} 分钟`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} 小时${rest ? ` ${rest} 分钟` : ""}`;
}

function messageOf(err: unknown): string {
  return (err as Error)?.message ?? String(err);
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]!);
      }
    }),
  );
  return results;
}
