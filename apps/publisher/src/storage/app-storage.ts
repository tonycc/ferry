/**
 * 应用文件目录的容量上限(任务 5.11)。
 *
 * 上限由平台管理员在控制台设置:所有应用一个默认值,也能给单个应用单独设。应用后端向 Ferry 查上限和用量
 * (/__ferry/storage),模板据此拒绝超出的上传,所以改了上限不用重新发布。
 * 应用代码可以绕过模板里的检查,所以 Ferry 定时统计每个目录实际占用的磁盘:到 80% 通知负责人,超过上限告警管理员。
 */
import type { DeployPlatform, Directory, Notifier } from "../adapters/types";
import type { Alerts } from "../alerts";
import type { AuditLog } from "../audit/log";
import { UserError } from "../errors";
import type { AppRecord } from "../workflow/store";
import type { AppStorageRecord, StorageStore } from "./store";

const MB = 1024 ** 2;
const GB = 1024 ** 3;
export const DEFAULT_FILES_LIMIT_BYTES = 5 * GB;
/** 管理员能设的范围 */
export const MIN_FILES_LIMIT_BYTES = 100 * MB;
export const MAX_FILES_LIMIT_BYTES = 10_000 * GB;
const WARN_PERCENT = 80;
/** 统计的是磁盘占用,目录本身和没写完的临时文件也算在内,比应用自己算的略大:超出这么多才告警 */
const ALERT_TOLERANCE_BYTES = 16 * MB;
const MEASURE_JOB = "统计应用文件占用";

/** 控制台上一个应用的文件占用 */
export interface AppStorageView {
  limitBytes: number;
  /** 上限是管理员给这个应用单独设的 */
  custom: boolean;
  defaultLimitBytes: number;
  /** 还没有目录时没有(下次发布时建) */
  usedBytes?: number;
  measuredAt?: string;
}

export interface AppStorageOptions {
  store: StorageStore;
  apps: { listApps(): Promise<AppRecord[]>; getApp(name: string): Promise<AppRecord | undefined> };
  directory: Pick<Directory, "nameOf">;
  platform: Pick<DeployPlatform, "measureAppFiles">;
  notifier: Pick<Notifier, "notify">;
  alerts: Pick<Alerts, "send" | "resolve" | "jobStatus">;
  audit?: AuditLog;
  now?: () => Date;
}

const alertKey = (appName: string) => `files:${appName}`;

export class AppStorage {
  private defaultLimit = DEFAULT_FILES_LIMIT_BYTES;
  private running?: Promise<void>;

  constructor(private readonly options: AppStorageOptions) {}

  /** 启动时调用:读出默认上限 */
  async init(): Promise<void> {
    this.defaultLimit = (await this.options.store.getDefaultLimit()) ?? DEFAULT_FILES_LIMIT_BYTES;
  }

  defaultLimitBytes(): number {
    return this.defaultLimit;
  }

  async view(appName: string): Promise<AppStorageView> {
    return this.toView(await this.options.store.get(appName));
  }

  private toView(record: AppStorageRecord | undefined): AppStorageView {
    return {
      limitBytes: record?.limitBytes ?? this.defaultLimit,
      custom: record?.limitBytes !== undefined,
      defaultLimitBytes: this.defaultLimit,
      ...(record?.usedBytes === undefined ? {} : { usedBytes: record.usedBytes }),
      ...(record?.measuredAt ? { measuredAt: record.measuredAt.toISOString() } : {}),
    };
  }

  /** “应用配置”页的列表:所有应用,占用多的在前 */
  async listViews(admin: { isAdmin: boolean }): Promise<(AppStorageView & { name: string; ownerName: string; unpublished: boolean })[]> {
    requireAdmin(admin);
    const records = new Map((await this.options.store.list()).map((r) => [r.appName, r]));
    const views = await Promise.all(
      (await this.options.apps.listApps()).map(async (app) => ({
        name: app.name,
        ownerName: (await this.options.directory.nameOf(app.ownerId)) ?? app.ownerId,
        unpublished: app.unpublishedAt !== undefined,
        ...this.toView(records.get(app.name)),
      })),
    );
    return views.sort((a, b) => (b.usedBytes ?? -1) - (a.usedBytes ?? -1) || a.name.localeCompare(b.name));
  }

  /** 改默认上限:没有单独设过的应用跟着变,立即生效。记审计日志 */
  async setDefaultLimit(admin: { id: string; isAdmin: boolean }, limitBytes: number): Promise<void> {
    requireAdmin(admin);
    checkLimit(limitBytes);
    const from = this.defaultLimit;
    if (limitBytes === from) return;
    await this.options.store.setDefaultLimit(limitBytes);
    this.defaultLimit = limitBytes;
    await this.options.audit?.record(admin.id, "app_config.update", undefined, { filesLimitBytes: limitBytes, fromBytes: from });
    await this.checkAll();
  }

  /** 给一个应用单独设上限;limitBytes 为 null 时恢复成默认值。立即生效,记审计日志 */
  async setLimit(admin: { id: string; isAdmin: boolean }, appName: string, limitBytes: number | null): Promise<AppStorageView> {
    requireAdmin(admin);
    if (limitBytes !== null) checkLimit(limitBytes);
    const app = await this.options.apps.getApp(appName);
    if (!app) throw new UserError("not_found", `应用 ${appName} 不存在`);
    const before = await this.view(appName);
    if (limitBytes === null ? before.custom : !before.custom || before.limitBytes !== limitBytes) {
      await this.options.store.setLimit(appName, limitBytes ?? undefined);
      await this.options.audit?.record(admin.id, "app.files_limit", app, {
        limitBytes: limitBytes ?? this.defaultLimit,
        fromBytes: before.limitBytes,
        ...(limitBytes === null ? { reset: true } : {}),
      });
      await this.check(app);
    }
    return this.view(appName);
  }

  /** 定时调用:统计一遍占用,该通知的通知、该告警的告警。同一时间只跑一轮 */
  tick(): Promise<void> {
    this.running ??= this.measure().finally(() => (this.running = undefined));
    return this.running;
  }

  private async measure(): Promise<void> {
    const { store, platform, alerts } = this.options;
    try {
      const usage = await platform.measureAppFiles();
      const at = (this.options.now ?? (() => new Date()))();
      for (const app of await this.options.apps.listApps()) {
        const used = usage.get(app.name);
        if (used !== undefined) await store.saveUsage(app.name, used, at);
      }
      await this.checkAll();
    } catch (err) {
      await alerts.jobStatus(MEASURE_JOB, `${(err as Error).message}(详见 Ferry 日志,下个小时重试)`);
      return;
    }
    await alerts.jobStatus(MEASURE_JOB);
  }

  private async checkAll(): Promise<void> {
    for (const app of await this.options.apps.listApps()) await this.check(app);
  }

  /** 按最近一次统计的占用和现在的上限,决定要不要通知。同一件事只通知一次,降下来以后再涨上去才再通知 */
  private async check(app: AppRecord): Promise<void> {
    const { store, notifier, alerts } = this.options;
    const record = await store.get(app.name);
    if (record?.usedBytes === undefined) return;
    const used = record.usedBytes;
    const limit = record.limitBytes ?? this.defaultLimit;
    const level = used >= limit ? 100 : used >= (limit * WARN_PERCENT) / 100 ? WARN_PERCENT : 0;
    const over = used > limit + ALERT_TOLERANCE_BYTES;
    if (level === record.notifiedPercent && over === record.alerted) return;
    // 先记下再通知:重复通知比漏一次更烦人,控制台上一直看得到
    await store.setNotices(app.name, { notifiedPercent: level, alerted: over });

    const amount = `${formatSize(used)},上限 ${formatSize(limit)}`;
    if (level > record.notifiedPercent) {
      await notifier.notify(app.ownerId, {
        kind: "app.storage",
        message:
          level === 100
            ? `应用 ${app.name} 的文件空间已经用完(${amount}):不能再上传,已有的文件照常下载。请删掉不用的文件,或联系平台管理员调大上限`
            : `应用 ${app.name} 的文件空间已用 ${Math.floor((used / limit) * 100)}%(${amount})。用完后不能再上传,可以删掉不用的文件,或联系平台管理员调大上限`,
        appName: app.name,
      });
    }
    if (over && !record.alerted) {
      await alerts.send(
        `应用 ${app.name} 的文件占用超过了上限(${amount})。除非是刚调低了上限,否则说明应用没有按上限拒绝上传,请联系负责人处理`,
        { key: alertKey(app.name), appName: app.name },
      );
    } else if (!over && record.alerted) {
      await alerts.resolve(alertKey(app.name), "文件占用已经回到上限以内");
    }
  }

  /** 管理员彻底删除应用时调用 */
  async forget(appName: string): Promise<void> {
    await this.options.store.remove(appName);
    await this.options.alerts.resolve(alertKey(appName), "应用已删除");
  }
}

function requireAdmin(user: { isAdmin: boolean }): void {
  if (!user.isAdmin) throw new UserError("forbidden", "只有平台管理员可以管理应用的文件空间");
}

function checkLimit(bytes: number): void {
  if (!Number.isSafeInteger(bytes) || bytes < MIN_FILES_LIMIT_BYTES || bytes > MAX_FILES_LIMIT_BYTES) {
    throw new UserError("invalid_input", "文件空间上限要在 0.1 GB 到 10000 GB 之间");
  }
}

/** 给人看的大小,如 4.2 GB、350 MB */
export function formatSize(bytes: number): string {
  if (bytes >= GB) return `${Number((bytes / GB).toFixed(bytes >= 100 * GB ? 0 : 1))} GB`;
  return `${Math.round(bytes / MB)} MB`;
}
