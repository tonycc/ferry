/**
 * 每天的定时本机备份(任务 2.16):每个数据库在运行的应用,以及 Ferry 自己的数据库和代码包,每天备份一份,
 * 存在 Dokploy 所在服务器上,和迁移前备份分开放;超过保留天数的清掉,每个目录至少留最新一份。
 *
 * Ferry 每小时调一次 tick:北京时间到了备份时间、这天还没备份完就备份一轮。这天已经备份过的跳过(重启后也一样),
 * 失败的下个小时重试。备份目录所在磁盘的剩余空间低于下限时整轮跳过,免得写满磁盘拖垮 Ferry 和所有应用。
 * 失败和空间不足都发告警(只在开始出问题和恢复时各发一次)。
 */
import type { DeployPlatform } from "../adapters/types";
import type { Alerts } from "../alerts";
import { chinaTime, daysBefore } from "../time";

/** 每天几点(北京时间)开始备份:凌晨用的人少 */
export const DAILY_BACKUP_HOUR = 3;
const BACKUP_JOB = "每天的定时备份";
const DISK_JOB = "定时备份的磁盘空间检查";
const SELF = "Ferry 自己的数据库和代码包";

export interface DailyBackupOptions {
  platform: Pick<DeployPlatform, "prepareDailyBackup" | "dailyBackupDatabase" | "dailyBackupSelf">;
  /** 要备份的应用:有数据库、没下线的(停用的应用数据库还在运行,也备份) */
  apps: () => Promise<{ name: string; databaseId: string }[]>;
  /** Ferry 在容器里运行时它的容器名和代码包目录;不在容器里(本机开发)时不备份 Ferry 自己 */
  self?: { container: string; archiveDir: string };
  alerts: Pick<Alerts, "jobStatus">;
  log: { info(message: string): void; error(message: string): void };
  keepDays: number;
  minFreeBytes: number;
  now?: () => Date;
}

export class DailyBackup {
  /** 当前这一天、这天里已经备份好的(数据库 ID,或 Ferry 自己)、这天是否已经完整备份过一轮 */
  private day?: string;
  private done = new Set<string>();
  private complete = false;
  private running?: Promise<void>;
  private readonly now: () => Date;

  constructor(private readonly options: DailyBackupOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** 定时调用:到了备份时间、这天还没完整备份过就备份一轮(已经备份好的跳过)。同一时间只跑一轮 */
  tick(): Promise<void> {
    if (this.running) return this.running;
    const { day, hour } = chinaTime(this.now());
    if (hour < DAILY_BACKUP_HOUR) return Promise.resolve();
    if (day !== this.day) {
      this.day = day;
      this.done = new Set();
      this.complete = false;
    }
    if (this.complete) return Promise.resolve();
    this.running = this.run(day).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async run(day: string): Promise<void> {
    const { platform, alerts, log } = this.options;
    let prepared: { removed: number; freeBytes: number };
    try {
      prepared = await platform.prepareDailyBackup({ day, beforeDay: daysBefore(day, this.options.keepDays) });
    } catch (err) {
      log.error(`定时备份前的清理失败: ${(err as Error).message}`);
      await alerts.jobStatus(BACKUP_JOB, "清理旧备份、检查剩余空间失败(详见 Ferry 日志,下个小时重试)");
      return;
    }
    if (prepared.removed > 0) log.info(`清掉了 ${prepared.removed} 份超过 ${this.options.keepDays} 天的定时备份`);
    if (prepared.freeBytes < this.options.minFreeBytes) {
      await alerts.jobStatus(
        DISK_JOB,
        `备份目录所在磁盘只剩 ${gb(prepared.freeBytes)} GB,低于下限 ${gb(this.options.minFreeBytes)} GB,` +
          "这一轮不备份(下个小时再查)。请清理磁盘,或调整 BACKUP_MIN_FREE_GB",
      );
      return;
    }
    await alerts.jobStatus(DISK_JOB);

    let failed: string[] = [];
    for (const app of await this.options.apps()) {
      if (this.done.has(app.databaseId)) continue;
      try {
        await platform.dailyBackupDatabase(app.databaseId, day);
        this.done.add(app.databaseId);
      } catch (err) {
        log.error(`应用 ${app.name} 的数据库定时备份失败: ${(err as Error).message}`);
        failed.push(app.name);
      }
    }
    // 备份时被删除的应用不算失败
    if (failed.length > 0) {
      const remaining = new Set((await this.options.apps()).map((app) => app.name));
      failed = failed.filter((name) => remaining.has(name));
    }
    if (this.options.self && !this.done.has(SELF)) {
      try {
        await platform.dailyBackupSelf({ day, ...this.options.self });
        this.done.add(SELF);
      } catch (err) {
        log.error(`${SELF}定时备份失败: ${(err as Error).message}`);
        failed.push(SELF);
      }
    }

    if (failed.length > 0) {
      await alerts.jobStatus(BACKUP_JOB, `${failed.join("、")}备份失败(详见 Ferry 日志,下个小时重试)`);
      return;
    }
    this.complete = true;
    await alerts.jobStatus(BACKUP_JOB);
  }
}

function gb(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1);
}
