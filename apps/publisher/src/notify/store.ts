/**
 * 站内通知(任务 3.12)。一张表放两种:
 * - 通知:发给某一个人(recipientId),自己标已读;
 * - 告警:发给全体平台管理员(recipientId 为空),只存一份,各管理员各记已读;任何一位管理员标为“已处理”后,
 *   所有人页顶的提示一起消失。后台任务恢复正常时按 key 自动处理。
 * 谁能看告警在读取时按当时是不是管理员判断:新设的管理员能看到还没处理的,取消管理员后就看不到了。
 */

/** 通知的类型。写进数据库的是这些字符串,改名要兼容已有的记录 */
export const NOTICE_KINDS = [
  "release.live",
  "release.failed",
  "app.visibility",
  "app.unpublished",
  "app.disabled",
  "app.enabled",
  /** 管理员关闭或恢复这个应用发钉钉通知 */
  "app.notify",
  "app.deleted",
  "app.transfer_in",
  "app.transfer_out",
  /** 线上应用打不开、恢复(任务 5.1) */
  "app.down",
  "app.recovered",
  /** 文件空间快用完、用完了(任务 5.11) */
  "app.storage",
  /** 告警 */
  "alert",
  /** 告警:员工把应用改为全公司可见 */
  "alert.company",
] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

/**
 * 默认推送到钉钉的类型(管理员没在“钉钉”页选过时):别人对你的应用做了什么、平台告警。
 * 发布结果、自己下线是用户自己在 agent 里发起的,当场就知道
 */
export const DEFAULT_PUSH_KINDS: readonly NoticeKind[] = [
  "app.visibility",
  "app.disabled",
  "app.enabled",
  "app.notify",
  "app.deleted",
  "app.transfer_in",
  "app.transfer_out",
  /** 线上应用打不开、恢复(任务 5.1) */
  "app.down",
  "app.recovered",
  "app.storage",
  "alert",
  "alert.company",
];

export interface Notice {
  kind: NoticeKind;
  message: string;
  appName?: string;
  releaseId?: string;
}

export interface AlertNotice extends Notice {
  /** 后台任务的告警带上任务名:任务恢复正常时按它自动处理 */
  key?: string;
}

export interface NotificationRecord extends AlertNotice {
  id: number;
  at: Date;
  /** 为空是告警 */
  recipientId?: string;
  /** 通知:本人读的时间;告警:当前这位管理员读的时间 */
  readAt?: Date;
  resolvedAt?: Date;
  /** 为空且 resolvedAt 有值:后台任务恢复正常,自动处理 */
  resolvedBy?: string;
  resolvedNote?: string;
}

/** “消息通知”页的设置(单行) */
export interface NotificationSettingsRecord {
  /** 推送到钉钉的通知类型;没选过时为 undefined,用 DEFAULT_PUSH_KINDS */
  pushKinds?: string[];
  /** 平台管理员关掉了应用发钉钉通知(任务 3.17) */
  appNotifyOff?: boolean;
  /** 每个应用 24 小时内最多发给多少人次;没设过时用 DEFAULT_APP_DAILY_LIMIT */
  appDailyLimit?: number;
  updatedAt: Date;
}

/** 应用发钉钉通知的一次调用:只记人数,不存正文和收件人 */
export interface AppNotifyLogEntry {
  at: Date;
  appName: string;
  requested: number;
  sent: number;
}

export interface NotificationQuery {
  userId: string;
  /** 管理员才看得到告警 */
  isAdmin: boolean;
  limit: number;
  /** 翻页:只取 id 比它小的 */
  beforeId?: number;
}

export interface NotificationStore {
  addNotice(at: Date, recipientId: string, notice: Notice): Promise<void>;
  addAlert(at: Date, alert: AlertNotice): Promise<void>;
  /** 从新到旧 */
  list(q: NotificationQuery): Promise<NotificationRecord[]>;
  unreadCount(userId: string, isAdmin: boolean): Promise<number>;
  /** 还没处理的告警,从新到旧 */
  openAlerts(): Promise<NotificationRecord[]>;
  /** 只标自己能看的;返回是否找到 */
  markRead(id: number, userId: string, isAdmin: boolean, at: Date): Promise<boolean>;
  markAllRead(userId: string, isAdmin: boolean, at: Date): Promise<void>;
  /** 返回处理的那条;已经处理过或不是告警时返回 undefined */
  resolveAlert(id: number, by: string, at: Date): Promise<NotificationRecord | undefined>;
  /** 后台任务恢复正常:处理这个 key 下还没处理的告警,返回处理的条数 */
  resolveByKey(key: string, note: string, at: Date): Promise<number>;
  /** 删掉 before 之前已读的通知和已处理的告警(没处理的告警、没读的通知不删),返回删掉的条数 */
  prune(before: Date): Promise<number>;
  getSettings(): Promise<NotificationSettingsRecord | undefined>;
  saveSettings(record: NotificationSettingsRecord): Promise<void>;
  /** 应用发钉钉通知的记录(任务 3.17) */
  addAppNotifyLog(entry: AppNotifyLogEntry): Promise<void>;
  /** 这个应用 since 之后发出的人数合计 */
  appNotifySent(appName: string, since: Date): Promise<number>;
  /** 整次没发出去的记一次,同一个应用、同一小时、同一原因合计成一条 */
  addAppNotifyFailure(at: Date, appName: string, reason: string): Promise<void>;
  /** since 所在的小时之后各原因没发出去的次数,从多到少 */
  appNotifyFailures(appName: string, since: Date): Promise<{ reason: string; count: number }[]>;
}

/** 所在小时的整点 */
export const hourOf = (at: Date) => new Date(Math.floor(at.getTime() / 3600_000) * 3600_000);

interface Row {
  id: number;
  at: Date;
  recipientId?: string;
  notice: AlertNotice;
  readAt?: Date;
  resolvedAt?: Date;
  resolvedBy?: string;
  resolvedNote?: string;
  /** 告警各管理员的已读时间 */
  reads: Map<string, Date>;
}

export class MemoryNotificationStore implements NotificationStore {
  private rows: Row[] = [];
  private nextId = 1;
  private settings: NotificationSettingsRecord | undefined;
  private appLog: AppNotifyLogEntry[] = [];
  private appFailures: { appName: string; hour: Date; reason: string; count: number }[] = [];

  async addAppNotifyLog(entry: AppNotifyLogEntry) {
    this.appLog.push({ ...entry });
  }

  async appNotifySent(appName: string, since: Date) {
    return this.appLog.filter((e) => e.appName === appName && e.at >= since).reduce((n, e) => n + e.sent, 0);
  }

  async addAppNotifyFailure(at: Date, appName: string, reason: string) {
    const hour = hourOf(at);
    const row = this.appFailures.find((f) => f.appName === appName && f.reason === reason && f.hour.getTime() === hour.getTime());
    if (row) row.count++;
    else this.appFailures.push({ appName, hour, reason, count: 1 });
  }

  async appNotifyFailures(appName: string, since: Date) {
    const totals = new Map<string, number>();
    for (const f of this.appFailures) {
      if (f.appName === appName && f.hour >= hourOf(since)) totals.set(f.reason, (totals.get(f.reason) ?? 0) + f.count);
    }
    return [...totals].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1));
  }

  async getSettings() {
    return this.settings && structuredClone(this.settings);
  }

  async saveSettings(record: NotificationSettingsRecord) {
    this.settings = structuredClone(record);
  }

  async addNotice(at: Date, recipientId: string, notice: Notice) {
    this.rows.push({ id: this.nextId++, at, recipientId, notice: { ...notice }, reads: new Map() });
  }

  async addAlert(at: Date, alert: AlertNotice) {
    this.rows.push({ id: this.nextId++, at, notice: { ...alert }, reads: new Map() });
  }

  private visible(row: Row, userId: string, isAdmin: boolean) {
    return row.recipientId === undefined ? isAdmin : row.recipientId === userId;
  }

  private readAt(row: Row, userId: string) {
    return row.recipientId === undefined ? row.reads.get(userId) : row.readAt;
  }

  private toRecord(row: Row, userId?: string): NotificationRecord {
    return {
      ...row.notice,
      id: row.id,
      at: row.at,
      recipientId: row.recipientId,
      readAt: userId === undefined ? undefined : this.readAt(row, userId),
      resolvedAt: row.resolvedAt,
      resolvedBy: row.resolvedBy,
      resolvedNote: row.resolvedNote,
    };
  }

  async list(q: NotificationQuery) {
    return this.rows
      .filter((r) => this.visible(r, q.userId, q.isAdmin) && (q.beforeId === undefined || r.id < q.beforeId))
      .sort((a, b) => b.id - a.id)
      .slice(0, q.limit)
      .map((r) => this.toRecord(r, q.userId));
  }

  async unreadCount(userId: string, isAdmin: boolean) {
    return this.rows.filter((r) => this.visible(r, userId, isAdmin) && !this.readAt(r, userId)).length;
  }

  async openAlerts() {
    return this.rows
      .filter((r) => r.recipientId === undefined && !r.resolvedAt)
      .sort((a, b) => b.id - a.id)
      .map((r) => this.toRecord(r));
  }

  private mark(row: Row, userId: string, at: Date) {
    if (row.recipientId === undefined) {
      if (!row.reads.has(userId)) row.reads.set(userId, at);
    } else if (!row.readAt) {
      row.readAt = at;
    }
  }

  async markRead(id: number, userId: string, isAdmin: boolean, at: Date) {
    const row = this.rows.find((r) => r.id === id && this.visible(r, userId, isAdmin));
    if (!row) return false;
    this.mark(row, userId, at);
    return true;
  }

  async markAllRead(userId: string, isAdmin: boolean, at: Date) {
    for (const row of this.rows) if (this.visible(row, userId, isAdmin)) this.mark(row, userId, at);
  }

  async resolveAlert(id: number, by: string, at: Date) {
    const row = this.rows.find((r) => r.id === id && r.recipientId === undefined && !r.resolvedAt);
    if (!row) return undefined;
    row.resolvedAt = at;
    row.resolvedBy = by;
    return this.toRecord(row);
  }

  async resolveByKey(key: string, note: string, at: Date) {
    let n = 0;
    for (const row of this.rows) {
      if (row.recipientId !== undefined || row.resolvedAt || row.notice.key !== key) continue;
      row.resolvedAt = at;
      row.resolvedNote = note;
      n++;
    }
    return n;
  }

  async prune(before: Date) {
    const keep = this.rows.filter((r) =>
      r.recipientId === undefined ? !r.resolvedAt || r.resolvedAt >= before : !r.readAt || r.readAt >= before,
    );
    const removed = this.rows.length - keep.length;
    this.rows = keep;
    // 应用发通知的记录到期就删(不算进返回的条数)
    this.appLog = this.appLog.filter((e) => e.at >= before);
    this.appFailures = this.appFailures.filter((f) => f.hour >= before);
    return removed;
  }
}
