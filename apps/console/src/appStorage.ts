import type { AppSettingsView } from "./api";
import { bytes } from "./labels";

/** “应用配置”页的一行 */
export type StorageRow = AppSettingsView["apps"][number];

export type UsageLevel = "full" | "high" | "normal" | "none";
export const USAGE_LEVEL: Record<UsageLevel, string> = { full: "已用完", high: "快用完", normal: "正常", none: "未开通" };

/** 用量分级:80% 和 100% 两条线和 Ferry 发通知的一致(app-storage.ts 的 check),按字节比较,不先取整 */
export function usageLevel(row: Pick<StorageRow, "usedBytes" | "limitBytes">): UsageLevel {
  if (row.usedBytes === undefined) return "none";
  if (row.usedBytes >= row.limitBytes) return "full";
  return row.usedBytes >= (row.limitBytes * 80) / 100 ? "high" : "normal";
}

/** 已用百分比,向下取整:没用完时不显示成 100%。超出上限时大于 100 */
export const usagePercent = (row: Pick<StorageRow, "usedBytes" | "limitBytes">) => Math.floor(((row.usedBytes ?? 0) / row.limitBytes) * 100);

export interface StorageFilter {
  /** 应用名或负责人姓名里的文字 */
  query?: string;
  level?: UsageLevel | "";
  limit?: "default" | "custom" | "";
  state?: "active" | "unpublished" | "";
}

/** 没填的条件不筛选 */
export function filterStorage(rows: readonly StorageRow[], filter: StorageFilter): StorageRow[] {
  const q = filter.query?.trim().toLowerCase();
  return rows.filter(
    (row) =>
      (!q || row.name.toLowerCase().includes(q) || row.ownerName.toLowerCase().includes(q)) &&
      (!filter.level || usageLevel(row) === filter.level) &&
      (!filter.limit || row.custom === (filter.limit === "custom")) &&
      (!filter.state || row.unpublished === (filter.state === "unpublished")),
  );
}

/** 弹窗里填的上限低于已有用量时的提示。row 是正在改的应用,没有时改的是默认上限(只影响没单独设过的应用) */
export function limitWarning(limitBytes: number, rows: readonly StorageRow[], row?: StorageRow): string {
  const over = (r: StorageRow) => r.usedBytes !== undefined && r.usedBytes > limitBytes;
  if (row) return over(row) ? `已用 ${bytes(row.usedBytes!)}，超过这个上限：不能再上传，已有的文件不受影响。` : "";
  const count = rows.filter((r) => !r.custom && over(r)).length;
  return count ? `有 ${count} 个应用的用量超过这个上限：它们不能再上传，已有的文件不受影响。` : "";
}
