import { ACCESS_RETENTION_DAYS } from "../access/log";
import type { Directory } from "../adapters/types";
import { UserError } from "../errors";
import type { User } from "../identity";
import { daysBefore } from "../time";
import type { ReleaseState } from "../workflow/states";
import type { Store } from "../workflow/store";
import {
  computeAnalytics,
  daySpan,
  dayOf,
  listFailedReleases,
  type AnalyticsResult,
  type AppFact,
  type FailureOutcome,
  type Grain,
} from "./metrics";
import { FAILURE_STAGES, STAGE_LABELS, failureReason, failureStage, type FailureStage } from "./reasons";

/** 一次最多看多长时间(天) */
export const MAX_RANGE_DAYS = 366;
/**
 * 读时间段开始前每个应用最近几次发布,用来判断时间段里的发布和之前的是不是同一轮、是那一轮的第几次。
 * 一轮最多 MAX_FIX_ATTEMPTS 次(默认 3),这里留足
 */
export const RUN_LOOKBACK = 20;
/** 下钻列表最多返回多少条 */
export const MAX_FAILED_RELEASES = 500;

export interface AnalyticsQuery {
  from?: string;
  to?: string;
  grain?: Grain;
  app?: string;
  owner?: string;
}

export interface AnalyticsView extends AnalyticsResult {
  /**
   * 活跃度要用到的访问记录有一部分已经超过保留期(180 天)被清理了,活跃度会偏低
   */
  activeIncomplete: boolean;
  /** 筛选用:全部应用名和负责人 */
  apps: string[];
  owners: { id: string; name: string }[];
}

export interface FailedReleaseView {
  releaseId: string;
  app: string;
  ownerId: string;
  ownerName: string;
  version: string;
  createdAt: string;
  type: string;
  message: string;
  reason: string;
  reasonLabel: string;
  stage: FailureStage;
  stageLabel: string;
  attempt: number;
  outcome: FailureOutcome;
}

export interface ReleaseDetailView {
  releaseId: string;
  kind: "publish" | "rollback";
  app: string;
  ownerId: string;
  ownerName: string;
  version: string;
  state: ReleaseState;
  createdAt: string;
  /** 经过的每一步和它开始的时间;最后一步是结束时的状态 */
  history: { state: ReleaseState; at: string }[];
  error?: {
    stage: ReleaseState;
    type: string;
    message: string;
    hint?: string;
    logs?: string;
    reason: string;
    reasonLabel: string;
    failureStage: FailureStage;
    failureStageLabel: string;
  };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 北京时间某一天的零点 */
function chinaMidnight(day: string): Date {
  return new Date(`${day}T00:00:00+08:00`);
}

function validDay(day: string): boolean {
  return DAY.test(day) && new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
}

/** 控制台“运营分析”页(任务 2.14,只给平台管理员) */
export class AnalyticsService {
  constructor(
    private readonly store: Store,
    private readonly directory: Directory,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private range(query: { from?: string; to?: string }): { from: string; to: string } {
    const today = dayOf(this.now());
    const to = query.to ?? today;
    const from = query.from ?? daysBefore(to, 29);
    if (!validDay(from) || !validDay(to)) throw new UserError("invalid_input", "日期格式应为 YYYY-MM-DD");
    if (from > to) throw new UserError("invalid_input", "开始日期不能晚于结束日期");
    if (daySpan(from, to) + 1 > MAX_RANGE_DAYS) throw new UserError("invalid_input", `一次最多看 ${MAX_RANGE_DAYS} 天`);
    return { from, to };
  }

  private async ownerName(id: string, cache: Map<string, string>): Promise<string> {
    let name = cache.get(id);
    if (name === undefined) {
      name = (await this.directory.nameOf(id)) ?? id;
      cache.set(id, name);
    }
    return name;
  }

  async overview(admin: User, query: AnalyticsQuery = {}): Promise<AnalyticsView> {
    requireAdmin(admin);
    const { from, to } = this.range(query);
    const grain = query.grain ?? "week";
    const length = daySpan(from, to) + 1;
    // 前一个时间段的活跃度要看它最后一天往前 30 天
    const accessFrom = daysBefore(from, length + 29);
    const [releases, appRecords, access] = await Promise.all([
      this.store.listReleaseFacts(chinaMidnight(daysBefore(from, length)), RUN_LOOKBACK),
      this.store.listApps(),
      this.store.listAccessAppDays(accessFrom, to),
    ]);
    const apps: AppFact[] = appRecords.map((a) => ({
      name: a.name,
      ownerId: a.ownerId,
      createdAt: a.createdAt,
      live: !!a.liveVersion && !a.disabled && !a.unpublishedAt,
    }));
    const result = computeAnalytics({
      releases,
      apps,
      access,
      from,
      to,
      grain,
      filter: { app: query.app, owner: query.owner },
      now: this.now(),
    });
    const kept = daysBefore(dayOf(this.now()), ACCESS_RETENTION_DAYS);
    const names = new Map<string, string>();
    const ownerIds = [...new Set([...appRecords.map((a) => a.ownerId), ...releases.map((r) => r.ownerId)])];
    const owners = await Promise.all(ownerIds.map(async (id) => ({ id, name: await this.ownerName(id, names) })));
    return {
      ...result,
      activeIncomplete: daysBefore(from, 29) < kept,
      apps: appRecords.map((a) => a.name).sort(),
      owners: owners.sort((a, b) => a.name.localeCompare(b.name, "zh-CN")),
    };
  }

  async failedReleases(
    admin: User,
    query: AnalyticsQuery & { reason?: string; stage?: FailureStage } = {},
  ): Promise<{ items: FailedReleaseView[]; total: number }> {
    requireAdmin(admin);
    const { from, to } = this.range(query);
    if (query.stage && !FAILURE_STAGES.includes(query.stage)) throw new UserError("invalid_input", "阶段不存在");
    const all = listFailedReleases({
      releases: await this.store.listReleaseFacts(chinaMidnight(from), RUN_LOOKBACK),
      from,
      to,
      filter: { app: query.app, owner: query.owner, reason: query.reason, stage: query.stage },
    });
    const names = new Map<string, string>();
    const items = await Promise.all(
      all.slice(0, MAX_FAILED_RELEASES).map(async (r) => ({
        releaseId: r.id,
        app: r.appName,
        ownerId: r.ownerId,
        ownerName: await this.ownerName(r.ownerId, names),
        version: r.version,
        createdAt: r.createdAt.toISOString(),
        type: r.type,
        message: r.message,
        reason: r.reason,
        reasonLabel: r.reasonLabel,
        stage: r.stage,
        stageLabel: STAGE_LABELS[r.stage],
        attempt: r.attempt,
        outcome: r.outcome,
      })),
    );
    return { items, total: all.length };
  }

  /** 一次发布的经过、错误和日志 */
  async release(admin: User, releaseId: string): Promise<ReleaseDetailView> {
    requireAdmin(admin);
    // 发布单号是 UUID;别的写法直接说不存在(PostgreSQL 对不是 UUID 的值会报错)
    const release = UUID.test(releaseId) ? await this.store.getRelease(releaseId) : undefined;
    if (!release) throw new UserError("not_found", "发布单不存在");
    const { error } = release;
    const stage = error ? failureStage(error.type) : undefined;
    const reason = error ? failureReason(error.type, error.message) : undefined;
    return {
      releaseId: release.id,
      kind: release.kind,
      app: release.appName,
      ownerId: release.ownerId,
      ownerName: (await this.directory.nameOf(release.ownerId)) ?? release.ownerId,
      version: release.version,
      state: release.state,
      createdAt: release.createdAt.toISOString(),
      history: release.history.map((h) => ({ state: h.state, at: h.at.toISOString() })),
      ...(error && stage && reason
        ? {
            error: {
              stage: error.stage,
              type: error.type,
              message: error.message,
              ...(error.hint ? { hint: error.hint } : {}),
              ...(error.logs ? { logs: error.logs } : {}),
              reason: reason.key,
              reasonLabel: reason.label,
              failureStage: stage,
              failureStageLabel: STAGE_LABELS[stage],
            },
          }
        : {}),
    };
  }
}

function requireAdmin(user: User): void {
  if (!user.isAdmin) throw new UserError("forbidden", "只有平台管理员可以查看运营分析");
}
