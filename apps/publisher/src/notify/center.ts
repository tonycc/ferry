import type { Notifier } from "../adapters/types";
import type { AuditLog } from "../audit/log";
import { UserError } from "../errors";
import { DEFAULT_APP_DAILY_LIMIT, MAX_APP_DAILY_LIMIT } from "./app-notify";
import { DEFAULT_PUSH_KINDS, NOTICE_KINDS, type AlertNotice, type Notice, type NoticeKind, type NotificationRecord, type NotificationSettingsRecord, type NotificationStore } from "./store";

/** 已读的通知和已处理的告警保留多久 */
export const NOTIFICATION_RETENTION_DAYS = 180;

/** 控制台上的一条通知 */
export interface NotificationView {
  id: number;
  at: string;
  kind: NotificationRecord["kind"];
  alert: boolean;
  message: string;
  appName?: string;
  releaseId?: string;
  read: boolean;
  resolvedAt?: string;
  /** 处理人姓名;后台任务恢复正常自动处理的没有 */
  resolvedByName?: string;
  resolvedNote?: string;
}

export interface NotificationViewer {
  id: string;
  isAdmin: boolean;
}

/**
 * 站内通知(任务 3.12):业务代码只调用 notify / alert,这里存进数据库,再交给其他发送方式(服务日志、钉钉工作通知)。
 *
 * 发送失败只记日志、不抛出:调用它时操作已经生效(停用、下线、发布结果),通知出错不能让后面的步骤不做。
 */
export class NotificationCenter implements Notifier {
  private readonly senders: Notifier[];

  constructor(
    private readonly store: NotificationStore,
    senders: readonly Notifier[] = [],
    private readonly options: {
      audit?: AuditLog;
      nameOf?: (userId: string) => Promise<string | undefined>;
      now?: () => Date;
      log?: (message: string) => void;
    } = {},
  ) {
    this.senders = [...senders];
  }

  /** 启动时后建好的发送方式(钉钉工作通知要等钉钉配置读出来) */
  addSender(sender: Notifier): void {
    this.senders.push(sender);
  }

  private now() {
    return (this.options.now ?? (() => new Date()))();
  }

  private settingsRecord: NotificationSettingsRecord | undefined;

  /** 启动时调用:读出“消息通知”页的设置 */
  async init(): Promise<void> {
    this.settingsRecord = await this.store.getSettings();
  }

  /** 推送到钉钉的通知类型:页面上选的,没选过时用默认的 */
  pushKinds(): readonly NoticeKind[] {
    const saved = this.settingsRecord?.pushKinds;
    if (!saved) return DEFAULT_PUSH_KINDS;
    return NOTICE_KINDS.filter((k) => saved.includes(k));
  }

  /** 平台管理员选择推送到钉钉的类型;可以一个都不选(只在控制台里看)。记审计日志 */
  async setPushKinds(viewer: NotificationViewer, kinds: readonly string[]): Promise<void> {
    if (!viewer.isAdmin) throw new UserError("forbidden", "只有平台管理员可以修改消息通知设置");
    const unknown = kinds.filter((k) => !(NOTICE_KINDS as readonly string[]).includes(k));
    if (unknown.length > 0) throw new UserError("invalid_input", `没有这种通知类型:${unknown.join("、")}`);
    const next = NOTICE_KINDS.filter((k) => kinds.includes(k));
    const current = this.pushKinds();
    if (next.length === current.length && next.every((k) => current.includes(k))) return;
    const record = { ...this.settingsRecord, pushKinds: [...next], updatedAt: this.now() };
    await this.store.saveSettings(record);
    this.settingsRecord = record;
    await this.options.audit?.record(viewer.id, "notification.config", undefined, {
      added: next.filter((k) => !current.includes(k)),
      removed: current.filter((k) => !next.includes(k)),
    });
  }

  /** 应用发钉钉通知(任务 3.17):是否允许、每个应用 24 小时内最多发给多少人次 */
  appNotifySettings(): { enabled: boolean; dailyLimit: number } {
    return {
      enabled: !this.settingsRecord?.appNotifyOff,
      dailyLimit: this.settingsRecord?.appDailyLimit ?? DEFAULT_APP_DAILY_LIMIT,
    };
  }

  /** 平台管理员修改应用发钉钉通知的设置。记审计日志 */
  async setAppNotify(viewer: NotificationViewer, next: { enabled: boolean; dailyLimit: number }): Promise<void> {
    if (!viewer.isAdmin) throw new UserError("forbidden", "只有平台管理员可以修改消息通知设置");
    if (!Number.isInteger(next.dailyLimit) || next.dailyLimit < 1 || next.dailyLimit > MAX_APP_DAILY_LIMIT) {
      throw new UserError("invalid_input", `每天上限要是 1 到 ${MAX_APP_DAILY_LIMIT} 的整数`);
    }
    const current = this.appNotifySettings();
    if (current.enabled === next.enabled && current.dailyLimit === next.dailyLimit) return;
    const record = { ...this.settingsRecord, appNotifyOff: !next.enabled, appDailyLimit: next.dailyLimit, updatedAt: this.now() };
    await this.store.saveSettings(record);
    this.settingsRecord = record;
    await this.options.audit?.record(viewer.id, "notification.config", undefined, { appNotify: next, before: current });
  }

  /** 还没发完的外部发送(钉钉等) */
  private readonly pending = new Set<Promise<void>>();

  /**
   * 外部发送方式不等它发完:钉钉慢或连不上时可能要几十秒,不能拖住停用、删除、发布结束这些操作。
   * 出错只记日志
   */
  private dispatch(send: () => Promise<void>, failure: string): void {
    const task = Promise.resolve()
      .then(send)
      .catch((err) => this.log(failure, err))
      .finally(() => this.pending.delete(task));
    this.pending.add(task);
  }

  /** 等还没发完的外部发送结束(测试和退出前用) */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  private log(message: string, err: unknown) {
    (this.options.log ?? ((m) => console.error(m)))(`${message}: ${(err as Error)?.message ?? String(err)}`);
  }

  async notify(userId: string, notice: Notice): Promise<void> {
    await this.store.addNotice(this.now(), userId, notice).catch((err) => this.log(`保存给 ${userId} 的通知失败(${notice.message})`, err));
    for (const s of this.senders) this.dispatch(() => s.notify(userId, notice), `给 ${userId} 发通知失败`);
  }

  async alert(alert: AlertNotice, adminIds: readonly string[]): Promise<void> {
    await this.store.addAlert(this.now(), alert).catch((err) => this.log(`保存告警失败(${alert.message})`, err));
    for (const s of this.senders) this.dispatch(() => s.alert(alert, adminIds), "发送告警失败");
  }

  async resolveAlerts(key: string, note: string): Promise<void> {
    await this.store.resolveByKey(key, note, this.now()).catch((err) => this.log(`自动处理告警 ${key} 失败`, err));
  }

  // ---- 控制台 ----

  async list(viewer: NotificationViewer, options: { limit: number; beforeId?: number }) {
    const rows = await this.store.list({ userId: viewer.id, isAdmin: viewer.isAdmin, ...options });
    return Promise.all(rows.map((r) => this.view(r)));
  }

  async summary(viewer: NotificationViewer) {
    return {
      unread: await this.store.unreadCount(viewer.id, viewer.isAdmin),
      /** 还没处理的告警:管理员每一页顶部提示 */
      openAlerts: viewer.isAdmin ? await Promise.all((await this.store.openAlerts()).map((r) => this.view(r))) : [],
    };
  }

  async markRead(viewer: NotificationViewer, id: number) {
    if (!(await this.store.markRead(id, viewer.id, viewer.isAdmin, this.now()))) throw new UserError("not_found", "通知不存在");
  }

  async markAllRead(viewer: NotificationViewer) {
    await this.store.markAllRead(viewer.id, viewer.isAdmin, this.now());
  }

  /** 平台管理员把告警标为已处理:所有管理员页顶的提示一起消失 */
  async resolve(viewer: NotificationViewer, id: number) {
    if (!viewer.isAdmin) throw new UserError("forbidden", "只有平台管理员可以处理告警");
    const now = this.now();
    const record = await this.store.resolveAlert(id, viewer.id, now);
    if (!record) throw new UserError("not_found", "告警不存在或已经处理过");
    await this.store.markRead(id, viewer.id, true, now);
    await this.options.audit?.record(viewer.id, "alert.resolve", undefined, { alertId: id, message: record.message });
  }

  async prune() {
    return this.store.prune(new Date(this.now().getTime() - NOTIFICATION_RETENTION_DAYS * 86_400_000));
  }

  private async view(r: NotificationRecord): Promise<NotificationView> {
    return {
      id: r.id,
      at: r.at.toISOString(),
      kind: r.kind,
      alert: r.recipientId === undefined,
      message: r.message,
      appName: r.appName,
      releaseId: r.releaseId,
      read: !!r.readAt,
      resolvedAt: r.resolvedAt?.toISOString(),
      resolvedByName: r.resolvedBy ? ((await this.options.nameOf?.(r.resolvedBy)) ?? r.resolvedBy) : undefined,
      resolvedNote: r.resolvedNote,
    };
  }
}
