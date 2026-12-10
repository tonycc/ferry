/**
 * 应用的访问记录(任务 2.14):登录网关放行登录用户时记一笔,用来算活跃度、在管理页显示最近访问时间。
 *
 * /authz 是热路径(应用的每个请求都经过它),所以 record 只改内存;定时把合并后的结果写库(flush),
 * Ferry 退出前也写一次,异常退出最多丢一个写库周期。
 * 按天记“谁访问过哪个应用”(同一天同一人只算一次,重启、多次写库都不会重复算),另记每个应用的最近访问时间。
 */

/** 按北京时间分天:容器里通常没设时区(UTC),按进程时区分天会在早上 8 点换日 */
export const ACCESS_TIME_ZONE = "Asia/Shanghai";
/** 按天的访问记录保留多久 */
export const ACCESS_RETENTION_DAYS = 180;

const dayFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: ACCESS_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  numberingSystem: "latn",
});

/** 某个时刻在北京时间是哪一天,格式 YYYY-MM-DD(自己拼年月日,不依赖区域设置的日期格式) */
export function accessDay(at: Date): string {
  const parts = dayFormat.formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** 某人某天访问过某个应用 */
export interface AccessDay {
  appName: string;
  /** YYYY-MM-DD,北京时间 */
  day: string;
  userId: string;
}

/** 一次写库的内容 */
export interface AccessBatch {
  days: AccessDay[];
  /** 每个应用这一批里最晚的访问时间 */
  last: { appName: string; at: Date }[];
}

/** 访问记录的存储,由工作流存储(Store)实现,删除应用时一并删掉 */
export interface AccessStore {
  /**
   * 写入一批访问记录:同一应用同一天同一人只留一行;最近访问时间只往后改。
   * 应用已经不存在(写库前被删除了)的记录直接丢弃
   */
  recordAccess(batch: AccessBatch): Promise<void>;
  /** 每个应用的最近访问时间;没有记录的应用不在里面 */
  lastAccess(): Promise<Map<string, Date>>;
  /** 删掉 beforeDay(YYYY-MM-DD)之前的按天记录,返回删掉的行数 */
  pruneAccessDays(beforeDay: string): Promise<number>;
}

export class AccessLog {
  /** 还没写库的按天记录,键为 应用\0日期\0用户 */
  private pendingDays = new Map<string, AccessDay>();
  /** 还没写库的最近访问时间 */
  private pendingLast = new Map<string, Date>();
  /** 正在写库的那一批的最近访问时间:写库期间管理页也要看得到 */
  private inFlightLast = new Map<string, Date>();
  /** 今天已经写进库的按天记录,免得每个周期重复写同一行;换日时清空 */
  private writtenDay?: string;
  private writtenKeys = new Set<string>();
  /** 写库一次只跑一个 */
  private chain: Promise<void> = Promise.resolve();
  /** 正在写库的这一批开始后被删除的应用:写完后不记成已写、写失败也不放回 */
  private forgotten = new Set<string>();

  constructor(
    private readonly store: AccessStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** 登录网关放行时调用:只改内存,不等待 */
  record(appName: string, userId: string): void {
    const at = this.now();
    const day = accessDay(at);
    if (day !== this.writtenDay) {
      this.writtenDay = day;
      this.writtenKeys.clear();
    }
    const key = keyOf(appName, day, userId);
    if (!this.writtenKeys.has(key)) this.pendingDays.set(key, { appName, day, userId });
    const last = this.pendingLast.get(appName);
    if (!last || last < at) this.pendingLast.set(appName, at);
  }

  /** 把内存里的记录写库。写库失败时这批放回内存,下次重试,错误照常抛出 */
  flush(): Promise<void> {
    const run = this.chain.then(() => this.write());
    this.chain = run.catch(() => {});
    return run;
  }

  /** 每个应用的最近访问时间:库里的加上还没写库的 */
  async lastAccess(): Promise<Map<string, Date>> {
    const result = await this.store.lastAccess();
    for (const pending of [this.inFlightLast, this.pendingLast]) {
      for (const [appName, at] of pending) {
        const stored = result.get(appName);
        if (!stored || stored < at) result.set(appName, at);
      }
    }
    return result;
  }

  /** 应用被删除后,丢掉它还没写库的记录(应用名可能马上被别人重新用) */
  forget(appName: string): void {
    for (const [key, entry] of this.pendingDays) if (entry.appName === appName) this.pendingDays.delete(key);
    for (const key of this.writtenKeys) if (key.startsWith(`${appName}\u0000`)) this.writtenKeys.delete(key);
    this.pendingLast.delete(appName);
    this.inFlightLast.delete(appName);
    this.forgotten.add(appName);
  }

  /** 删掉超过保留期的按天记录 */
  prune(): Promise<number> {
    const before = new Date(this.now().getTime() - ACCESS_RETENTION_DAYS * 86_400_000);
    return this.store.pruneAccessDays(accessDay(before));
  }

  private async write(): Promise<void> {
    if (this.pendingDays.size === 0 && this.pendingLast.size === 0) return;
    const days = this.pendingDays;
    const last = this.pendingLast;
    this.pendingDays = new Map();
    this.pendingLast = new Map();
    this.inFlightLast = last;
    this.forgotten.clear();
    try {
      await this.store.recordAccess({
        days: [...days.values()],
        last: [...last].map(([appName, at]) => ({ appName, at })),
      });
      for (const [key, entry] of days) {
        if (entry.day === this.writtenDay && !this.forgotten.has(entry.appName)) this.writtenKeys.add(key);
      }
    } catch (err) {
      // 放回去:这期间新记的保留,同一行不重复
      for (const [key, entry] of days) {
        if (!this.pendingDays.has(key) && !this.forgotten.has(entry.appName)) this.pendingDays.set(key, entry);
      }
      for (const [appName, at] of last) {
        if (this.forgotten.has(appName)) continue;
        const newer = this.pendingLast.get(appName);
        if (!newer || newer < at) this.pendingLast.set(appName, at);
      }
      throw err;
    } finally {
      this.inFlightLast = new Map();
    }
  }
}

function keyOf(appName: string, day: string, userId: string): string {
  return `${appName}\u0000${day}\u0000${userId}`;
}
