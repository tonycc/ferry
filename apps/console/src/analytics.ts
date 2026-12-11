/** 运营分析页(任务 2.14)的格式化和指标定义 */
import type { AnalyticsOverview, FailureOutcome, MetricValues } from "./api";

export type MetricKey = "success" | "fix" | "duration" | "manual" | "active";
type TrendPoint = AnalyticsOverview["trend"][number];

/** 时长写成“2分41秒”“48秒” */
export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}分${String(s % 60).padStart(2, "0")}秒`;
  return `${Math.floor(m / 60)}小时${String(m % 60).padStart(2, "0")}分`;
}

export const percent = (rate: number | null | undefined) => (rate === null || rate === undefined ? "—" : `${(rate * 100).toFixed(1)}%`);

interface MetricDef {
  label: string;
  /** 主数字 */
  value: (m: MetricValues) => number | null;
  format: (v: number | null) => string;
  /** 数字下面一行:分子分母或 P90 */
  detail: (m: MetricValues) => string;
  /** 趋势图上每个点的值 */
  point: (p: TrendPoint) => number | null;
  /** 目标,以及值越大越好还是越小越好 */
  target?: { value: number; label: string };
  higherIsBetter: boolean;
  /** 和上一期比的差值怎么写 */
  delta: (d: number) => string;
  /** 纵轴刻度怎么写 */
  axis: (v: number) => string;
}

const points = (d: number) => `${d > 0 ? "+" : d < 0 ? "−" : "±"}${Math.abs(d * 100).toFixed(1)} 个百分点`;

export const METRICS: Record<MetricKey, MetricDef> = {
  success: {
    label: "发布成功率",
    value: (m) => m.success.rate,
    format: percent,
    detail: (m) => `第一次就上线 ${m.success.ok} / ${m.success.total} 轮`,
    point: (p) => p.success,
    target: { value: 0.8, label: "目标 80%" },
    higherIsBetter: true,
    delta: points,
    axis: (v) => `${Math.round(v * 100)}%`,
  },
  fix: {
    label: "自动修复率",
    value: (m) => m.fix.rate,
    format: percent,
    detail: (m) => `代码失败后修好 ${m.fix.fixed} / ${m.fix.total} 轮`,
    point: (p) => p.fix,
    target: { value: 0.6, label: "目标 60%" },
    higherIsBetter: true,
    delta: points,
    axis: (v) => `${Math.round(v * 100)}%`,
  },
  duration: {
    label: "发布耗时(中位数)",
    value: (m) => m.duration.medianMs,
    format: duration,
    detail: (m) => `90 分位 ${duration(m.duration.p90Ms)} · 共 ${m.duration.count} 次上线`,
    point: (p) => p.durationMedianMs,
    target: { value: 3 * 60_000, label: "目标 3 分钟内" },
    higherIsBetter: false,
    delta: (d) => `${d > 0 ? "+" : d < 0 ? "−" : "±"}${duration(Math.abs(d))}`,
    axis: (v) => `${Math.round(v / 60_000)}分`,
  },
  manual: {
    label: "人工介入量",
    value: (m) => m.manual.per100,
    format: (v) => (v === null ? "—" : v.toFixed(1)),
    detail: (m) => `每 100 次发布 · 共 ${m.manual.count} 次 / ${m.manual.releases} 次发布`,
    point: (p) => p.manualPer100,
    higherIsBetter: false,
    delta: (d) => `${d > 0 ? "+" : d < 0 ? "−" : "±"}${Math.abs(d).toFixed(1)}`,
    axis: (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1)),
  },
  active: {
    label: "活跃度",
    value: (m) => m.active.rate,
    format: percent,
    detail: (m) => `近 30 天有人访问 ${m.active.active} / ${m.active.total} 个在线应用`,
    point: (p) => p.active,
    higherIsBetter: true,
    delta: points,
    axis: (v) => `${Math.round(v * 100)}%`,
  },
};

export const METRIC_KEYS = Object.keys(METRICS) as MetricKey[];

/** 失败的发布后来怎样了 */
export function outcomeText(o: FailureOutcome): string {
  switch (o.kind) {
    case "fixed":
      return `第 ${o.attempt} 次上线`;
    case "capped":
      return "连续失败到上限";
    case "no_retry":
      return "没有再发布";
    case "stopped":
      return "因平台或 Ferry 出错结束";
    case "running":
      return "正在重新发布";
  }
}

/** 北京时间的今天和往前 n 天,YYYY-MM-DD */
export function chinaDay(offsetDays = 0, from = new Date()): string {
  const at = new Date(from.getTime() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}
