/**
 * 运营分析(任务 2.14):从发布记录和访问记录算产品设计方案第 7 节的五项指标、按周或按月的趋势和失败分析。
 * 纯计算,不读库,方便和发布历史手工核对。
 *
 * 口径:
 * - 只看发布(publish),不看回滚;只看已经结束的发布;管理员停用导致终止的发布不统计。
 * - 一轮发布:同一应用的上一次发布以可修复失败结束时,下一次发布算 agent 在修复,和上一次是同一轮(规则见 continuesFixRun);
 *   一轮按它的第一次发布的日期归到时间段。
 * - 发布成功率:一轮里第一次发布就上线的比例。
 * - 自动修复率:第一次发布因员工代码失败(构建、迁移、健康检查)的轮次里,最后上线了的比例。
 *   agent 最多重试到 MAX_FIX_ATTEMPTS(默认 3 次)。还在进行、或最后一次失败不到一天(agent 可能还会重试)的轮次先不算;
 *   超过一天没有再发布的算没修好。
 * - 发布耗时:上线了的发布从创建到上线的时间,取中位数和 90 分位。
 * - 人工介入量:每 100 次发布里连续失败到上限、要管理员处理的次数。
 * - 活跃度:时间段最后一天往前 30 天内有人访问过的应用,占这一天已经创建、现在在线的应用的比例。
 * - 日期都按北京时间。删除应用时它的发布记录一起删掉,所以删除后过去时间段的数字会变。
 */

import { chinaTime, daysBefore } from "../time";
import { continuesFixRun, isTerminal, type ReleaseState } from "../workflow/states";
import {
  FAILURE_STAGES,
  IGNORED_ERROR_TYPES,
  STAGE_LABELS,
  failureReason,
  failureStage,
  isCodeStage,
  type FailureStage,
} from "./reasons";

/** 计算用到的发布字段(不含代码包说明和日志) */
export interface ReleaseFact {
  id: string;
  kind: "publish" | "rollback";
  appName: string;
  ownerId: string;
  version: string;
  state: ReleaseState;
  error?: { stage: ReleaseState; type: string; message: string };
  history: { state: ReleaseState; at: Date }[];
  createdAt: Date;
}

export interface AppFact {
  name: string;
  ownerId: string;
  createdAt: Date;
  /** 现在在线:有上线版本、没有被停用、没有下线 */
  live: boolean;
}

/** 某个应用某天(北京时间)有人访问过 */
export interface AccessFact {
  appName: string;
  day: string;
}

export type Grain = "week" | "month";

export interface AnalyticsFilter {
  app?: string;
  owner?: string;
}

export interface MetricValues {
  success: { rate: number | null; ok: number; total: number };
  fix: { rate: number | null; fixed: number; total: number };
  duration: { medianMs: number | null; p90Ms: number | null; count: number };
  manual: { per100: number | null; count: number; releases: number };
  active: { rate: number | null; active: number; total: number };
}

export interface TrendPoint {
  start: string;
  end: string;
  label: string;
  success: number | null;
  fix: number | null;
  durationMedianMs: number | null;
  manualPer100: number | null;
  active: number | null;
}

export interface ReasonCount {
  key: string;
  label: string;
  type: string;
  stage: FailureStage;
  stageLabel: string;
  count: number;
}

export interface AnalyticsResult {
  from: string;
  to: string;
  grain: Grain;
  /** 时间段内结束的发布次数和其中失败的次数 */
  releases: number;
  failures: number;
  metrics: MetricValues;
  /** 紧挨着的前一个同样长的时间段,用来比较 */
  previous: MetricValues;
  previousFrom: string;
  previousTo: string;
  trend: TrendPoint[];
  stages: { stage: FailureStage; label: string; count: number }[];
  reasons: ReasonCount[];
}

/** 失败的发布在它那一轮里后来怎样了 */
export type FailureOutcome =
  | { kind: "fixed"; attempt: number }
  | { kind: "capped" }
  | { kind: "no_retry" }
  | { kind: "stopped" }
  | { kind: "running" };

export interface FailedRelease {
  id: string;
  appName: string;
  ownerId: string;
  version: string;
  createdAt: Date;
  type: string;
  message: string;
  reason: string;
  reasonLabel: string;
  stage: FailureStage;
  /** 这一轮里的第几次发布 */
  attempt: number;
  outcome: FailureOutcome;
}

/** 一轮发布:第一次发布,以及 agent 为修复它接着发的几次 */
interface Run {
  releases: ReleaseFact[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** 一轮最后一次是可修复的失败,过了这么久还没再发布,才算 agent 放弃了 */
export const RETRY_WAIT_MS = DAY_MS;

/** 某个时刻在北京时间是哪一天 */
export function dayOf(at: Date): string {
  return chinaTime(at).day;
}

/** 每次发布是北京时间哪一天:一次统计里每个时间段都要看一遍,按时区换算较慢,算一次记住 */
const releaseDays = new WeakMap<ReleaseFact, string>();
function releaseDay(release: ReleaseFact): string {
  let day = releaseDays.get(release);
  if (day === undefined) {
    day = dayOf(release.createdAt);
    releaseDays.set(release, day);
  }
  return day;
}

function addDays(day: string, days: number): string {
  return daysBefore(day, -days);
}

/** 两天之间相差几天(to 减 from) */
export function daySpan(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

function ignored(release: ReleaseFact): boolean {
  return !!release.error && IGNORED_ERROR_TYPES.has(release.error.type);
}

/** 连续失败到上限:可修复的(员工代码导致的)失败却直接结束为 FAILED */
function capped(release: ReleaseFact): boolean {
  return release.state === "FAILED" && !!release.error && isCodeStage(failureStage(release.error.type));
}

function failed(release: ReleaseFact): boolean {
  return isTerminal(release.state) && release.state !== "LIVE" && !!release.error && !ignored(release);
}

function liveAt(release: ReleaseFact): Date | undefined {
  return release.history.find((h) => h.state === "LIVE")?.at;
}

/** 把每个应用的发布按先后分成一轮一轮。releases 要按创建先后排好 */
function runsOf(releases: ReleaseFact[]): Run[] {
  const byApp = new Map<string, ReleaseFact[]>();
  for (const r of releases) {
    if (r.kind !== "publish") continue;
    const list = byApp.get(r.appName) ?? [];
    list.push(r);
    byApp.set(r.appName, list);
  }
  const runs: Run[] = [];
  for (const list of byApp.values()) {
    let current: Run | undefined;
    for (const r of list) {
      const previous = current?.releases[current.releases.length - 1];
      if (!current || !previous || !continuesFixRun(previous.state)) {
        current = { releases: [] };
        runs.push(current);
      }
      current.releases.push(r);
    }
  }
  return runs;
}

function matches(filter: AnalyticsFilter, appName: string, ownerId: string): boolean {
  return (!filter.app || filter.app === appName) && (!filter.owner || filter.owner === ownerId);
}

function inRange(day: string, from: string, to: string): boolean {
  return day >= from && day <= to;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

function ratio(part: number, total: number): number | null {
  return total === 0 ? null : part / total;
}

interface Prepared {
  releases: ReleaseFact[];
  runs: Run[];
  apps: AppFact[];
  accessByApp: Map<string, string[]>;
}

function prepare(releases: ReleaseFact[], apps: AppFact[], access: AccessFact[], filter: AnalyticsFilter): Prepared {
  // 分轮要看同一应用的全部发布,所以先分轮、再按负责人筛选(转交过的应用,各次发布算在当时的负责人名下)
  const runs = runsOf(releases).filter((run) => matches(filter, run.releases[0]!.appName, run.releases[0]!.ownerId));
  const accessByApp = new Map<string, string[]>();
  for (const a of access) {
    const days = accessByApp.get(a.appName) ?? [];
    days.push(a.day);
    accessByApp.set(a.appName, days);
  }
  return {
    releases: releases.filter((r) => r.kind === "publish" && matches(filter, r.appName, r.ownerId)),
    runs,
    apps: apps.filter((a) => matches(filter, a.name, a.ownerId)),
    accessByApp,
  };
}

/** 这一轮还没有结果:最后一次发布还在进行,或者是可修复的失败、agent 可能还会重试 */
function awaitingRetry(run: Run, now: Date): boolean {
  const last = run.releases[run.releases.length - 1]!;
  if (!isTerminal(last.state)) return true;
  return continuesFixRun(last.state) && now.getTime() - last.createdAt.getTime() < RETRY_WAIT_MS;
}

function metricsFor(data: Prepared, from: string, to: string, now: Date): MetricValues {
  let successOk = 0;
  let successTotal = 0;
  let fixed = 0;
  let fixTotal = 0;
  for (const run of data.runs) {
    const first = run.releases[0]!;
    if (!inRange(releaseDay(first), from, to) || !isTerminal(first.state) || ignored(first)) continue;
    successTotal++;
    if (first.state === "LIVE") {
      successOk++;
      continue;
    }
    if (first.error && isCodeStage(failureStage(first.error.type)) && !awaitingRetry(run, now)) {
      fixTotal++;
      if (run.releases.some((r) => r.state === "LIVE")) fixed++;
    }
  }

  const durations: number[] = [];
  let releases = 0;
  let cappedCount = 0;
  for (const r of data.releases) {
    if (!isTerminal(r.state) || ignored(r) || !inRange(releaseDay(r), from, to)) continue;
    releases++;
    if (capped(r)) cappedCount++;
    const live = r.state === "LIVE" ? liveAt(r) : undefined;
    if (live) durations.push(live.getTime() - r.createdAt.getTime());
  }
  durations.sort((a, b) => a - b);

  let activeCount = 0;
  let appTotal = 0;
  const since = addDays(to, -29);
  for (const app of data.apps) {
    if (!app.live || dayOf(app.createdAt) > to) continue;
    appTotal++;
    if ((data.accessByApp.get(app.name) ?? []).some((day) => inRange(day, since, to))) activeCount++;
  }

  return {
    success: { rate: ratio(successOk, successTotal), ok: successOk, total: successTotal },
    fix: { rate: ratio(fixed, fixTotal), fixed, total: fixTotal },
    duration: { medianMs: percentile(durations, 0.5), p90Ms: percentile(durations, 0.9), count: durations.length },
    manual: { per100: releases === 0 ? null : (cappedCount / releases) * 100, count: cappedCount, releases },
    active: { rate: ratio(activeCount, appTotal), active: activeCount, total: appTotal },
  };
}

/** 把 [from, to] 按周(周一开始)或按月切开,首尾两段只取落在范围内的部分 */
export function buckets(from: string, to: string, grain: Grain): { start: string; end: string; label: string }[] {
  const result: { start: string; end: string; label: string }[] = [];
  let start = from;
  while (start <= to) {
    let next: string;
    if (grain === "week") {
      const weekday = new Date(`${start}T00:00:00Z`).getUTCDay(); // 0 是周日
      next = addDays(start, weekday === 0 ? 1 : 8 - weekday);
    } else {
      const [y, m] = start.split("-").map(Number) as [number, number];
      next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
    }
    const end = addDays(next, -1) < to ? addDays(next, -1) : to;
    const label = grain === "week" ? `${Number(start.slice(5, 7))}/${Number(start.slice(8, 10))}` : start.slice(0, 7);
    result.push({ start, end, label });
    start = next;
  }
  return result;
}

export function computeAnalytics(input: {
  releases: ReleaseFact[];
  apps: AppFact[];
  access: AccessFact[];
  from: string;
  to: string;
  grain: Grain;
  filter?: AnalyticsFilter;
  /** 现在的时间,判断一轮是不是还在等 agent 重试;不传时是当前时间 */
  now?: Date;
}): AnalyticsResult {
  const { from, to, grain } = input;
  const now = input.now ?? new Date();
  const data = prepare(input.releases, input.apps, input.access, input.filter ?? {});
  const length = daySpan(from, to) + 1;
  const previousTo = addDays(from, -1);
  const previousFrom = addDays(from, -length);

  const stageCounts = new Map<FailureStage, number>(FAILURE_STAGES.map((s) => [s, 0]));
  const reasons = new Map<string, ReasonCount>();
  let releases = 0;
  let failures = 0;
  for (const r of data.releases) {
    if (!isTerminal(r.state) || ignored(r) || !inRange(releaseDay(r), from, to)) continue;
    releases++;
    if (!failed(r)) continue;
    failures++;
    const { type, message } = r.error!;
    const stage = failureStage(type);
    stageCounts.set(stage, stageCounts.get(stage)! + 1);
    const reason = failureReason(type, message);
    const entry = reasons.get(reason.key);
    if (entry) entry.count++;
    else reasons.set(reason.key, { ...reason, type, stage, stageLabel: STAGE_LABELS[stage], count: 1 });
  }

  return {
    from,
    to,
    grain,
    releases,
    failures,
    metrics: metricsFor(data, from, to, now),
    previous: metricsFor(data, previousFrom, previousTo, now),
    previousFrom,
    previousTo,
    trend: buckets(from, to, grain).map((b) => {
      const m = metricsFor(data, b.start, b.end, now);
      return {
        ...b,
        success: m.success.rate,
        fix: m.fix.rate,
        durationMedianMs: m.duration.medianMs,
        manualPer100: m.manual.per100,
        active: m.active.rate,
      };
    }),
    stages: FAILURE_STAGES.map((stage) => ({ stage, label: STAGE_LABELS[stage], count: stageCounts.get(stage)! })),
    reasons: [...reasons.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)),
  };
}

/** 时间段内失败的发布(新的在前),可以按原因或阶段筛选;带上它在那一轮里是第几次、后来怎样了 */
export function listFailedReleases(input: {
  releases: ReleaseFact[];
  from: string;
  to: string;
  filter?: AnalyticsFilter & { reason?: string; stage?: FailureStage };
}): FailedRelease[] {
  const filter = input.filter ?? {};
  const result: FailedRelease[] = [];
  for (const run of runsOf(input.releases)) {
    run.releases.forEach((r, index) => {
      if (!failed(r) || !matches(filter, r.appName, r.ownerId) || !inRange(releaseDay(r), input.from, input.to)) return;
      const { type, message } = r.error!;
      const reason = failureReason(type, message);
      const stage = failureStage(type);
      if (filter.reason && filter.reason !== reason.key) return;
      if (filter.stage && filter.stage !== stage) return;
      result.push({
        id: r.id,
        appName: r.appName,
        ownerId: r.ownerId,
        version: r.version,
        createdAt: r.createdAt,
        type,
        message,
        reason: reason.key,
        reasonLabel: reason.label,
        stage,
        attempt: index + 1,
        outcome: outcomeOf(run.releases, index),
      });
    });
  }
  return result.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

function outcomeOf(run: ReleaseFact[], index: number): FailureOutcome {
  const later = run.slice(index + 1);
  const liveIndex = later.findIndex((r) => r.state === "LIVE");
  if (liveIndex >= 0) return { kind: "fixed", attempt: index + liveIndex + 2 };
  const last = run[run.length - 1]!;
  if (!isTerminal(last.state)) return { kind: "running" };
  if (capped(last)) return { kind: "capped" };
  if (continuesFixRun(last.state)) return { kind: "no_retry" };
  return { kind: "stopped" };
}
