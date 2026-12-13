import { randomUUID } from "node:crypto";
import type { AuditLog } from "../audit/log";
import type { AppRecord, AppVisibility, Audience, Store } from "./store";

/**
 * 两步确认(任务 3.13):agent 只能发起,负责人在 Ferry 网页上确认后才执行。
 * 这里是确认单本身的数据和判断,发起、确认、执行在 service.ts;首次发布上线时由 engine.ts 生成。
 */

/** 确认单的有效期 */
export const CONFIRMATION_TTL_MS = 10 * 60_000;

/** 某个上线过的版本 */
export interface VersionRef {
  version: string;
  /** ISO 时间 */
  publishedAt: string;
}

/** 要确认的操作,以及改前改后的值。以后别的操作也要确认时在这里加一种 */
export type ConfirmationChange =
  | { operation: "unpublish" }
  | { operation: "rollback"; from: VersionRef; to: VersionRef }
  | { operation: "visibility"; from: AppVisibility; to: AppVisibility };

/** 发起时应用的状态。确认时应用和它不一样了,确认单就作废 */
export interface AppSnapshot {
  liveVersion: string | null;
  visibility: AppVisibility;
  /** 指定范围的名单(audienceKey);可见范围不是“指定范围”时为 null */
  audience: string | null;
  disabled: boolean;
  unpublished: boolean;
}

export interface ConfirmationRecord {
  id: string;
  appName: string;
  /** 发起时的负责人,只有他能确认或拒绝 */
  ownerId: string;
  change: ConfirmationChange;
  snapshot: AppSnapshot;
  /** 发起的 agent:个人令牌或浏览器授权的名称 */
  agent?: string;
  /** 首次发布上线后自动生成的:是哪次发布 */
  sourceReleaseId?: string;
  /**
   * pending 等负责人处理;executing 已确认、正在执行;done、failed 执行的结果;rejected 已拒绝。
   * 过期和作废不写进来,读的时候按 expiresAt 和 snapshot 判断
   */
  state: "pending" | "executing" | "done" | "failed" | "rejected";
  createdAt: Date;
  expiresAt: Date;
  /** 确认或拒绝的时间 */
  decidedAt?: Date;
  result?: ConfirmationResult;
}

export interface ConfirmationResult {
  /** 回滚的发布单 */
  releaseId?: string;
  /** 执行失败的原因 */
  message?: string;
}

/** 名单的比较键:和对象里键的顺序、数组顺序无关(Postgres 的 jsonb 会重排键) */
export function audienceKey(audience: Audience): string {
  const departments = audience.departments.map((d) => `${d.id}:${d.includeSub ? 1 : 0}`).sort();
  const users = [...audience.users].sort();
  return JSON.stringify([departments, users]);
}

export function snapshotOf(app: AppRecord): AppSnapshot {
  return {
    liveVersion: app.liveVersion ?? null,
    visibility: app.visibility,
    audience: app.visibility === "custom" && app.audience ? audienceKey(app.audience) : null,
    disabled: app.disabled !== undefined,
    unpublished: app.unpublishedAt !== undefined,
  };
}

/** 应用和发起时不一样了:说明哪里变了;没有变化时为空 */
export function staleReason(
  record: Pick<ConfirmationRecord, "ownerId" | "snapshot">,
  app: AppRecord | undefined,
): string | undefined {
  if (!app) return "应用已经不存在";
  if (app.ownerId !== record.ownerId) return "应用已经转交给别人";
  const now = snapshotOf(app);
  const { snapshot } = record;
  if (now.disabled !== snapshot.disabled) return now.disabled ? "应用已被管理员停用" : "应用已被管理员恢复";
  if (now.unpublished !== snapshot.unpublished) return now.unpublished ? "应用已经下线" : "应用已经重新发布";
  if (now.liveVersion !== snapshot.liveVersion) return "线上的版本已经变了";
  if (now.visibility !== snapshot.visibility || now.audience !== snapshot.audience) return "可见范围已经改过";
  return undefined;
}

/** 同一个操作、同样的前后值、应用状态也一样:重复发起时用它找还没处理的那一张 */
export function confirmationKey(record: Pick<ConfirmationRecord, "ownerId" | "change" | "snapshot">): string {
  const { change, snapshot: s } = record;
  const values =
    change.operation === "rollback"
      ? [change.from.version, change.to.version]
      : change.operation === "visibility"
        ? [change.from, change.to]
        : [];
  return JSON.stringify([
    change.operation, values, record.ownerId, s.liveVersion, s.visibility, s.audience, s.disabled, s.unpublished,
  ]);
}

const WIDTH = { self: 0, department: 1, company: 2 } as const;

/** 扩大可见范围:仅自己 < 本部门 < 全公司;从“指定范围”改为本部门或全公司也算 */
export function widens(from: AppVisibility, to: AppVisibility): boolean {
  if (to === "custom" || to === "self") return false;
  return from === "custom" || WIDTH[to] > WIDTH[from];
}

/**
 * 发起:写入确认单并记审计。同一个操作还有没处理的就返回那一张,不再记一次。
 * app 是确认单生成后应用应有的状态(首次发布上线时是马上要存的状态)
 */
export async function openConfirmation(
  store: Store,
  audit: AuditLog,
  input: { app: AppRecord; change: ConfirmationChange; agent?: string; sourceReleaseId?: string; now: Date },
): Promise<ConfirmationRecord> {
  const { app, change, agent, sourceReleaseId, now } = input;
  const { confirmation, created } = await store.createConfirmation(
    {
      id: randomUUID(),
      appName: app.name,
      ownerId: app.ownerId,
      change,
      snapshot: snapshotOf(app),
      ...(agent !== undefined ? { agent } : {}),
      ...(sourceReleaseId !== undefined ? { sourceReleaseId } : {}),
      state: "pending",
      createdAt: now,
      expiresAt: new Date(now.getTime() + CONFIRMATION_TTL_MS),
    },
    now,
  );
  if (created) await audit.record(app.ownerId, "confirmation.create", app, confirmationAuditDetail(confirmation));
  return confirmation;
}

/** 发起、确认、拒绝的审计记录里都写明是哪个 agent 要做什么 */
export function confirmationAuditDetail(record: ConfirmationRecord): Record<string, unknown> {
  const { change } = record;
  return {
    confirmationId: record.id,
    operation: change.operation,
    ...(change.operation === "rollback" ? { from: change.from.version, to: change.to.version } : {}),
    ...(change.operation === "visibility" ? { from: change.from, to: change.to } : {}),
    ...(record.agent !== undefined ? { agent: record.agent } : {}),
    ...(record.sourceReleaseId !== undefined ? { releaseId: record.sourceReleaseId } : {}),
  };
}
