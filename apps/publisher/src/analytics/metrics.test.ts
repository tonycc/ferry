import { describe, expect, it } from "vitest";
import type { ReleaseState } from "../workflow/states";
import { buckets, computeAnalytics, listFailedReleases, type AccessFact, type AppFact, type ReleaseFact } from "./metrics";

const MIN = 60_000;
const HEALTH_404 = "健康检查路径 /health 返回 404:应用在运行,但没有这个路径";

let seq = 0;
function release(
  appName: string,
  ownerId: string,
  iso: string,
  state: ReleaseState,
  options: { type?: string; message?: string; minutes?: number; kind?: "publish" | "rollback" } = {},
): ReleaseFact {
  const createdAt = new Date(iso);
  const end = new Date(createdAt.getTime() + (options.minutes ?? 1) * MIN);
  return {
    id: `r${++seq}`,
    kind: options.kind ?? "publish",
    appName,
    ownerId,
    version: `v${seq}`,
    state,
    ...(options.type ? { error: { stage: "BUILDING" as ReleaseState, type: options.type, message: options.message ?? "" } } : {}),
    history: [
      { state: "PENDING", at: createdAt },
      { state, at: end },
    ],
    createdAt,
  };
}

/**
 * 手工核对用的一组发布(日期都是北京时间,UTC 02:00 即北京 10:00):
 * A:12-01 一次上线;12-02 先构建失败、再健康检查 404、第三次上线;12-03 回滚(不统计)
 * B:12-03 部署平台出错;12-04 迁移失败、健康检查 5xx 已回滚、健康检查超时到上限;12-08 重新开始一轮,一次上线
 * C:11-20 上线(前一个时间段);UTC 11-30 17:00 即北京 12-01 01:00 上线;12-09 管理员停用(不统计);12-10 密钥扫描失败,还没重试
 * D:12-05 还在构建(没结束,不统计)
 */
const releases: ReleaseFact[] = [
  release("A", "alice", "2026-12-01T02:00:00Z", "LIVE", { minutes: 2 }),
  release("A", "alice", "2026-12-02T02:00:00Z", "FAILED_FIXABLE", { type: "build_failed", message: "构建失败(按模板 Dockerfile 构建镜像时出错)" }),
  release("A", "alice", "2026-12-02T03:00:00Z", "FAILED_FIXABLE", { type: "healthcheck_failed", message: HEALTH_404 }),
  release("A", "alice", "2026-12-02T04:00:00Z", "LIVE", { minutes: 4 }),
  release("A", "alice", "2026-12-03T02:00:00Z", "LIVE", { kind: "rollback" }),
  release("B", "bob", "2026-12-03T02:00:00Z", "FAILED", { type: "platform_error", message: "部署平台出了问题,这不是代码的问题" }),
  release("B", "bob", "2026-12-04T02:00:00Z", "FAILED_FIXABLE", { type: "migration_failed", message: "数据库迁移命令(npm run migrate)执行失败" }),
  release("B", "bob", "2026-12-04T03:00:00Z", "ROLLED_BACK", { type: "healthcheck_failed", message: "健康检查 /health 返回 500:应用在运行,但健康检查接口出错" }),
  release("B", "bob", "2026-12-04T04:00:00Z", "FAILED", { type: "healthcheck_failed", message: "健康检查 /health 没有响应(连不上或超时)" }),
  release("B", "bob", "2026-12-08T02:00:00Z", "LIVE", { minutes: 6 }),
  release("C", "alice", "2026-11-20T02:00:00Z", "LIVE", { minutes: 3 }),
  release("C", "alice", "2026-11-30T17:00:00Z", "LIVE", { minutes: 10 }),
  release("C", "alice", "2026-12-09T02:00:00Z", "FAILED", { type: "app_disabled", message: "应用已被管理员停用,发布已终止" }),
  release("C", "alice", "2026-12-10T02:00:00Z", "FAILED_FIXABLE", { type: "scan_failed", message: "代码里发现了 1 处硬编码的密钥,发布已停止" }),
  release("D", "dave", "2026-12-05T02:00:00Z", "BUILDING"),
];

const created = new Date("2026-11-01T02:00:00Z");
const apps: AppFact[] = [
  { name: "A", ownerId: "alice", createdAt: created, live: true },
  { name: "B", ownerId: "bob", createdAt: created, live: true },
  { name: "C", ownerId: "alice", createdAt: created, live: true },
  { name: "D", ownerId: "dave", createdAt: new Date("2026-12-05T02:00:00Z"), live: false },
  { name: "E", ownerId: "erin", createdAt: new Date("2026-12-20T02:00:00Z"), live: true },
];
const access: AccessFact[] = [
  { appName: "A", day: "2026-12-10" },
  { appName: "B", day: "2026-11-10" },
];

const input = { releases, apps, access, from: "2026-12-01", to: "2026-12-14", grain: "week" as const, now: new Date("2026-12-20T00:00:00Z") };

describe("运营分析的指标", () => {
  it("五项指标和手工核对一致", () => {
    const { metrics, releases: count, failures } = computeAnalytics(input);
    // 结束了的发布 11 次(不含回滚、管理员停用、还在进行的),失败 7 次
    expect(count).toBe(11);
    expect(failures).toBe(7);
    // 7 轮里第一次就上线的有 A 第一轮、B 最后一轮、C 12-01 那轮
    expect(metrics.success).toEqual({ rate: 3 / 7, ok: 3, total: 7 });
    // 第一次因代码失败的 3 轮(A 第二轮修好了,B 到上限,C 没重试);B 的部署平台出错不算
    expect(metrics.fix).toEqual({ rate: 1 / 3, fixed: 1, total: 3 });
    // 上线耗时 2、4、6、10 分钟
    expect(metrics.duration).toEqual({ medianMs: 4 * MIN, p90Ms: 10 * MIN, count: 4 });
    expect(metrics.manual).toEqual({ per100: 100 / 11, count: 1, releases: 11 });
    // 在线的 A、B、C(D 没上线,E 在时间段之后才创建);30 天内只有 A 有人访问
    expect(metrics.active).toEqual({ rate: 1 / 3, active: 1, total: 3 });
  });

  it("最后一次失败不到一天、agent 可能还会重试的轮次,先不算进自动修复率", () => {
    // C 12-10 10:00(北京)密钥扫描失败,8 小时后看:还在等重试
    const { metrics } = computeAnalytics({ ...input, now: new Date("2026-12-10T10:00:00Z") });
    expect(metrics.fix).toEqual({ rate: 1 / 2, fixed: 1, total: 2 });
  });

  it("前一个同样长的时间段用来比较", () => {
    const { previous, previousFrom, previousTo } = computeAnalytics(input);
    expect([previousFrom, previousTo]).toEqual(["2026-11-17", "2026-11-30"]);
    expect(previous.success).toEqual({ rate: 1, ok: 1, total: 1 });
    expect(previous.duration.medianMs).toBe(3 * MIN);
    expect(previous.active).toEqual({ rate: 1 / 3, active: 1, total: 3 });
  });

  it("失败按阶段和原因分开,加起来等于失败次数", () => {
    const { stages, reasons, failures } = computeAnalytics(input);
    expect(Object.fromEntries(stages.map((s) => [s.stage, s.count]))).toEqual({
      build: 2,
      migration: 1,
      healthcheck: 3,
      platform: 1,
      ferry: 0,
    });
    expect(reasons.reduce((sum, r) => sum + r.count, 0)).toBe(failures);
    expect(reasons.map((r) => r.key).sort()).toEqual([
      "build_failed:image",
      "healthcheck_failed:404",
      "healthcheck_failed:5xx",
      "healthcheck_failed:timeout",
      "migration_failed",
      "platform_error",
      "scan_failed",
    ]);
  });

  it("按周的趋势:周一开始,首尾只取范围内的部分", () => {
    const { trend } = computeAnalytics(input);
    expect(trend.map((t) => [t.start, t.end, t.label])).toEqual([
      ["2026-12-01", "2026-12-06", "12/1"],
      ["2026-12-07", "2026-12-13", "12/7"],
      ["2026-12-14", "2026-12-14", "12/14"],
    ]);
    expect(trend.map((t) => t.success)).toEqual([2 / 5, 1 / 2, null]);
    expect(trend.map((t) => t.active)).toEqual([1 / 3, 1 / 3, 1 / 3]);
  });

  it("按月切分", () => {
    expect(buckets("2026-11-15", "2027-01-03", "month").map((b) => [b.start, b.end, b.label])).toEqual([
      ["2026-11-15", "2026-11-30", "2026-11"],
      ["2026-12-01", "2026-12-31", "2026-12"],
      ["2027-01-01", "2027-01-03", "2027-01"],
    ]);
  });

  it("按负责人筛选", () => {
    const { metrics, releases: count } = computeAnalytics({ ...input, filter: { owner: "alice" } });
    expect(metrics.success).toEqual({ rate: 2 / 4, ok: 2, total: 4 });
    expect(count).toBe(6);
    expect(metrics.active).toEqual({ rate: 1 / 2, active: 1, total: 2 });
  });
});

describe("失败的发布下钻", () => {
  it("带上在那一轮里是第几次和后来怎样了", () => {
    const list = listFailedReleases({ releases, from: "2026-12-01", to: "2026-12-14" });
    // 新的在前。B 12-03 那次部署平台出错单独一轮;B 12-04 的三次是一轮,第三次本身到了上限
    expect(list.map((r) => [r.appName, r.attempt, r.outcome])).toEqual([
      ["C", 1, { kind: "no_retry" }],
      ["B", 3, { kind: "capped" }],
      ["B", 2, { kind: "capped" }],
      ["B", 1, { kind: "capped" }],
      ["B", 1, { kind: "stopped" }],
      ["A", 2, { kind: "fixed", attempt: 3 }],
      ["A", 1, { kind: "fixed", attempt: 3 }],
    ]);
  });

  it("按原因筛选", () => {
    const list = listFailedReleases({ releases, from: "2026-12-01", to: "2026-12-14", filter: { reason: "healthcheck_failed:404" } });
    expect(list.map((r) => [r.appName, r.attempt, r.reasonLabel])).toEqual([["A", 2, "健康检查路径不存在(404)"]]);
  });
});
