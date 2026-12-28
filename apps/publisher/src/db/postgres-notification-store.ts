import { and, desc, eq, gte, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { hourOf, type AppNotifyLogEntry, type AlertNotice, type Notice, type NoticeKind, type NotificationQuery, type NotificationRecord, type NotificationSettingsRecord, type NotificationStore } from "../notify/store";
import * as schema from "./schema";

const t = schema.notifications;
const r = schema.notificationReads;

export class PostgresNotificationStore implements NotificationStore {
  constructor(private readonly db: PostgresJsDatabase<typeof schema>) {}

  async addNotice(at: Date, recipientId: string, notice: Notice) {
    await this.db.insert(t).values({
      at,
      recipientId,
      kind: notice.kind,
      message: notice.message,
      appName: notice.appName ?? null,
      releaseId: notice.releaseId ?? null,
    });
  }

  async addAlert(at: Date, alert: AlertNotice) {
    await this.db.insert(t).values({
      at,
      kind: alert.kind,
      message: alert.message,
      appName: alert.appName ?? null,
      releaseId: alert.releaseId ?? null,
      alertKey: alert.key ?? null,
    });
  }

  /** 这个人能看的:发给他的通知,管理员再加上告警 */
  private visible(userId: string, isAdmin: boolean): SQL {
    return isAdmin ? or(eq(t.recipientId, userId), isNull(t.recipientId))! : eq(t.recipientId, userId);
  }

  /** 通知看 read_at,告警看这个人在 notification_reads 里的记录 */
  private readFor(userId: string) {
    return sql<Date | null>`case when ${t.recipientId} is null then (select ${r.readAt} from ${r} where ${r.notificationId} = ${t.id} and ${r.userId} = ${userId}) else ${t.readAt} end`;
  }

  async list(q: NotificationQuery) {
    const where = [this.visible(q.userId, q.isAdmin)];
    if (q.beforeId !== undefined) where.push(lt(t.id, q.beforeId));
    const rows = await this.db
      .select({ row: t, readAt: this.readFor(q.userId) })
      .from(t)
      .where(and(...where))
      .orderBy(desc(t.id))
      .limit(q.limit);
    return rows.map(({ row, readAt }) => toRecord(row, readAt));
  }

  async unreadCount(userId: string, isAdmin: boolean) {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(t)
      .where(and(this.visible(userId, isAdmin), sql`${this.readFor(userId)} is null`));
    return row?.n ?? 0;
  }

  async openAlerts() {
    const rows = await this.db
      .select()
      .from(t)
      .where(and(isNull(t.recipientId), isNull(t.resolvedAt)))
      .orderBy(desc(t.id));
    return rows.map((row) => toRecord(row, null));
  }

  async markRead(id: number, userId: string, isAdmin: boolean, at: Date) {
    const [row] = await this.db.select({ recipientId: t.recipientId }).from(t).where(and(eq(t.id, id), this.visible(userId, isAdmin)));
    if (!row) return false;
    if (row.recipientId === null) {
      await this.db.insert(r).values({ notificationId: id, userId, readAt: at }).onConflictDoNothing();
    } else {
      await this.db.update(t).set({ readAt: at }).where(and(eq(t.id, id), isNull(t.readAt)));
    }
    return true;
  }

  async markAllRead(userId: string, isAdmin: boolean, at: Date) {
    await this.db.transaction(async (tx) => {
      await tx.update(t).set({ readAt: at }).where(and(eq(t.recipientId, userId), isNull(t.readAt)));
      if (isAdmin) {
        await tx.execute(
          sql`insert into ${r} (notification_id, user_id, read_at) select ${t.id}, ${userId}, ${at.toISOString()}::timestamptz from ${t} where ${t.recipientId} is null on conflict do nothing`,
        );
      }
    });
  }

  async resolveAlert(id: number, by: string, at: Date) {
    const [row] = await this.db
      .update(t)
      .set({ resolvedAt: at, resolvedBy: by })
      .where(and(eq(t.id, id), isNull(t.recipientId), isNull(t.resolvedAt)))
      .returning();
    return row && toRecord(row, null);
  }

  async resolveByKey(key: string, note: string, at: Date) {
    const rows = await this.db
      .update(t)
      .set({ resolvedAt: at, resolvedNote: note })
      .where(and(eq(t.alertKey, key), isNull(t.recipientId), isNull(t.resolvedAt)))
      .returning({ id: t.id });
    return rows.length;
  }

  async getSettings(): Promise<NotificationSettingsRecord | undefined> {
    const [row] = await this.db.select().from(schema.notificationSettings).where(eq(schema.notificationSettings.id, 1));
    if (!row) return undefined;
    return {
      ...(row.pushKinds ? { pushKinds: row.pushKinds } : {}),
      ...(row.appNotifyOff ? { appNotifyOff: true } : {}),
      ...(row.appDailyLimit !== null ? { appDailyLimit: row.appDailyLimit } : {}),
      updatedAt: row.updatedAt,
    };
  }

  async saveSettings(record: NotificationSettingsRecord) {
    const values = {
      pushKinds: record.pushKinds ?? null,
      appNotifyOff: record.appNotifyOff ?? false,
      appDailyLimit: record.appDailyLimit ?? null,
      updatedAt: record.updatedAt,
    };
    await this.db
      .insert(schema.notificationSettings)
      .values({ id: 1, ...values })
      .onConflictDoUpdate({ target: schema.notificationSettings.id, set: values });
  }

  async addAppNotifyLog(entry: AppNotifyLogEntry) {
    await this.db.insert(schema.appNotifyLog).values(entry);
  }

  async appNotifySent(appName: string, since: Date) {
    const l = schema.appNotifyLog;
    const [row] = await this.db
      .select({ n: sql<number>`coalesce(sum(${l.sent}), 0)::int` })
      .from(l)
      .where(and(eq(l.appName, appName), gte(l.at, since)));
    return row?.n ?? 0;
  }

  async addAppNotifyFailure(at: Date, appName: string, reason: string) {
    const f = schema.appNotifyFailures;
    await this.db
      .insert(f)
      .values({ appName, hour: hourOf(at), reason, count: 1 })
      .onConflictDoUpdate({ target: [f.appName, f.hour, f.reason], set: { count: sql`${f.count} + 1` } });
  }

  async appNotifyFailures(appName: string, since: Date) {
    const f = schema.appNotifyFailures;
    const total = sql<number>`sum(${f.count})::int`;
    return this.db
      .select({ reason: f.reason, count: total })
      .from(f)
      .where(and(eq(f.appName, appName), gte(f.hour, hourOf(since))))
      .groupBy(f.reason)
      .orderBy(desc(total), f.reason);
  }

  async prune(before: Date) {
    // 应用发通知的记录到期就删(不算进返回的条数)
    await this.db.delete(schema.appNotifyLog).where(lt(schema.appNotifyLog.at, before));
    await this.db.delete(schema.appNotifyFailures).where(lt(schema.appNotifyFailures.hour, before));
    const rows = await this.db
      .delete(t)
      .where(or(and(isNull(t.recipientId), lt(t.resolvedAt, before)), lt(t.readAt, before)))
      .returning({ id: t.id });
    return rows.length;
  }
}

function toRecord(row: typeof t.$inferSelect, readAt: Date | string | null): NotificationRecord {
  return {
    id: row.id,
    at: row.at,
    recipientId: row.recipientId ?? undefined,
    kind: row.kind as NoticeKind,
    message: row.message,
    appName: row.appName ?? undefined,
    releaseId: row.releaseId ?? undefined,
    key: row.alertKey ?? undefined,
    // 子查询里取出的时间 postgres.js 返回字符串
    readAt: readAt === null ? undefined : new Date(readAt),
    resolvedAt: row.resolvedAt ?? undefined,
    resolvedBy: row.resolvedBy ?? undefined,
    resolvedNote: row.resolvedNote ?? undefined,
  };
}
