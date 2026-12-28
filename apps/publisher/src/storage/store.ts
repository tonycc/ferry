/**
 * 应用文件目录(任务 5.11)的容量上限和用量。和应用记录分开存:发布流程保存应用记录时不会覆盖这里
 */
export interface AppStorageRecord {
  appName: string;
  /** 管理员给这个应用单独设的上限;没有时用默认的 */
  limitBytes?: number;
  /** 最近一次统计到的占用;还没有目录(5.11 上线后没发布过)时没有 */
  usedBytes?: number;
  measuredAt?: Date;
  /** 已经通知过负责人到了百分之几(80 或 100);没通知过是 0 */
  notifiedPercent: number;
  /** 已经告警管理员“超过上限”,还没恢复 */
  alerted: boolean;
}

export interface StorageStore {
  get(appName: string): Promise<AppStorageRecord | undefined>;
  list(): Promise<AppStorageRecord[]>;
  /** undefined 是恢复成默认值 */
  setLimit(appName: string, limitBytes: number | undefined): Promise<void>;
  saveUsage(appName: string, usedBytes: number, at: Date): Promise<void>;
  setNotices(appName: string, notices: { notifiedPercent: number; alerted: boolean }): Promise<void>;
  /** 删除应用时调用 */
  remove(appName: string): Promise<void>;
  /** 每个应用的默认上限;管理员没改过时是 undefined */
  getDefaultLimit(): Promise<number | undefined>;
  setDefaultLimit(limitBytes: number): Promise<void>;
}

export class MemoryStorageStore implements StorageStore {
  private readonly rows = new Map<string, AppStorageRecord>();
  private defaultLimit?: number;

  private row(appName: string): AppStorageRecord {
    let row = this.rows.get(appName);
    if (!row) this.rows.set(appName, (row = { appName, notifiedPercent: 0, alerted: false }));
    return row;
  }

  async get(appName: string) {
    const row = this.rows.get(appName);
    return row && { ...row };
  }

  async list() {
    return [...this.rows.values()].map((r) => ({ ...r }));
  }

  async setLimit(appName: string, limitBytes: number | undefined) {
    const row = this.row(appName);
    if (limitBytes === undefined) delete row.limitBytes;
    else row.limitBytes = limitBytes;
  }

  async saveUsage(appName: string, usedBytes: number, at: Date) {
    Object.assign(this.row(appName), { usedBytes, measuredAt: at });
  }

  async setNotices(appName: string, notices: { notifiedPercent: number; alerted: boolean }) {
    Object.assign(this.row(appName), notices);
  }

  async remove(appName: string) {
    this.rows.delete(appName);
  }

  async getDefaultLimit() {
    return this.defaultLimit;
  }

  async setDefaultLimit(limitBytes: number) {
    this.defaultLimit = limitBytes;
  }
}
