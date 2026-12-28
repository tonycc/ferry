/**
 * 线上应用的故障记录(任务 5.1):有一行表示这个应用已确认打不开,恢复、停用、下线后删掉。
 * 存进数据库,Ferry 重启后不会把同一次故障再通知一遍
 */
export interface Outage {
  appName: string;
  /** 第一次检查失败的时间 */
  since: Date;
  /** 给人看的原因,接在“应用 X 无法访问:”后面 */
  reason: string;
  /** 已经告警平台管理员的时间 */
  escalatedAt?: Date;
}

export interface OutageStore {
  list(): Promise<Outage[]>;
  /** 新增,或更新同一个应用的那一行 */
  save(outage: Outage): Promise<void>;
  remove(appName: string): Promise<void>;
}

export class MemoryOutageStore implements OutageStore {
  private readonly rows = new Map<string, Outage>();

  async list() {
    return [...this.rows.values()].map((o) => ({ ...o }));
  }

  async save(outage: Outage) {
    this.rows.set(outage.appName, { ...outage });
  }

  async remove(appName: string) {
    this.rows.delete(appName);
  }
}
