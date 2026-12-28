import { fileURLToPath } from "node:url";
import { and, asc, count, desc, eq, gt, isNull, lte, notInArray, sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import type { Manifest } from "@ferry/manifest";
import type { AccessBatch } from "../access/log";
import type { ReleaseFact } from "../analytics/metrics";
import { confirmationKey, staleReason, type ConfirmationRecord, type ConfirmationResult } from "../workflow/confirmation";
import { TERMINAL_STATES, type ReleaseState } from "../workflow/states";
import type {
  AppRecord,
  AppVisibility,
  Audience,
  ExpectedApp,
  MarkUnpublishedResult,
  PrepareAppResult,
  ReleaseError,
  ReleaseRecord,
  SecretRecord,
  StartReleaseResult,
  Store,
  StoreMutation,
  TransferAppResult,
  UploadTicket,
} from "../workflow/store";
import * as schema from "./schema";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../drizzle", import.meta.url));

export interface Database {
  db: PostgresJsDatabase<typeof schema>;
  close(): Promise<void>;
}

/** 连接数据库并执行尚未执行的迁移 */
export async function openDatabase(url: string): Promise<Database> {
  const client = postgres(url, { max: 10, onnotice: () => {} });
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  return { db, close: () => client.end() };
}

/**
 * PostgreSQL 存储。数据库里可以为空的列读出来是 null,这里统一转成 undefined,
 * jsonb 里的时间读出来是字符串,这里转回 Date,保证和内存存储的结果完全一致。
 */
export class PostgresStore implements Store {
  private readonly listeners = new Set<(mutation: StoreMutation) => void>();

  constructor(private readonly db: PostgresJsDatabase<typeof schema>) {}

  subscribe(listener: (mutation: StoreMutation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(mutation: StoreMutation): void {
    for (const listener of this.listeners) listener(mutation);
  }

  async getApp(name: string) {
    const [row] = await this.db.select().from(schema.apps).where(eq(schema.apps.name, name));
    return row && toApp(row);
  }

  async getAppByHost(host: string) {
    const [row] = await this.db.select().from(schema.apps).where(eq(schema.apps.host, host.toLowerCase()));
    return row && toApp(row);
  }

  async listAppsByOwner(ownerId: string) {
    const rows = await this.db
      .select()
      .from(schema.apps)
      .where(eq(schema.apps.ownerId, ownerId))
      .orderBy(asc(schema.apps.createdAt), asc(schema.apps.name));
    return rows.map(toApp);
  }

  async listApps() {
    const rows = await this.db.select().from(schema.apps).orderBy(asc(schema.apps.createdAt), asc(schema.apps.name));
    return rows.map(toApp);
  }

  async createApp(app: AppRecord) {
    const normalizedHost = app.host.toLowerCase();
    const inserted = await this.db
      .insert(schema.apps)
      .values({
        name: app.name,
        ownerId: app.ownerId,
        visibility: app.visibility,
        visibilityPinned: app.visibilityPinned ?? false,
        host: normalizedHost,
        platform: app.platform,
        liveVersion: app.liveVersion ?? null,
        disabled: app.disabled ?? null,
        unpublishedAt: app.unpublishedAt ?? null,
        createdAt: app.createdAt,
      })
      .onConflictDoNothing()
      .returning({ name: schema.apps.name, host: schema.apps.host });
    if (inserted.length > 0) {
      this.emit({ kind: "app", appName: app.name, host: inserted[0]!.host });
      return true;
    }
    return false;
  }

  async prepareAppSlot(candidate: AppRecord, maxActiveByOwner: number): Promise<PrepareAppResult> {
    const normalizedHost = candidate.host.toLowerCase();
    const result = await this.db.transaction(async (tx): Promise<PrepareAppResult> => {
      // 严格按 (LOCK_NS_OWNER=1 → LOCK_NS_APP=2) 双整数命名空间顺序拿事务级咨询锁,数学上零跨层哈希碰撞且无死锁
      await lockKey(tx, LOCK_NS_OWNER, candidate.ownerId);
      await lockKey(tx, LOCK_NS_APP, candidate.name);
      const [existingRow] = await tx.select().from(schema.apps).where(eq(schema.apps.name, candidate.name)).for("update");
      const existing = existingRow && toApp(existingRow);
      if (existing && existing.ownerId !== candidate.ownerId) return { ok: false, reason: "conflict" };
      if (existing?.disabled) return { ok: false, reason: "disabled" };
      if (!existing || existing.unpublishedAt !== undefined) {
        const [{ active } = { active: 0 }] = await tx
          .select({ active: count() })
          .from(schema.apps)
          .where(and(eq(schema.apps.ownerId, candidate.ownerId), isNull(schema.apps.unpublishedAt)));
        if (active >= maxActiveByOwner) return { ok: false, reason: "quota_exceeded" };
      }
      if (existing) return { ok: true, app: existing, created: false };
      const inserted = await tx
        .insert(schema.apps)
        .values({
          name: candidate.name,
          ownerId: candidate.ownerId,
          visibility: candidate.visibility,
          visibilityPinned: candidate.visibilityPinned ?? false,
          host: normalizedHost,
          platform: candidate.platform,
          liveVersion: candidate.liveVersion ?? null,
          disabled: candidate.disabled ?? null,
          unpublishedAt: candidate.unpublishedAt ?? null,
          createdAt: candidate.createdAt,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted.length === 0) return { ok: false, reason: "conflict" };
      return { ok: true, app: toApp(inserted[0]!), created: true };
    });
    if (result.ok && result.created) {
      this.emit({ kind: "app", appName: result.app.name, host: result.app.host });
    }
    return result;
  }

  async saveApp(app: AppRecord) {
    const updated = await this.db
      .update(schema.apps)
      .set({
        platform: app.platform,
        liveVersion: app.liveVersion ?? null,
        // 数据库里 visibility_pinned 已为 true 时保留库里的 visibility,防止后台发布步骤的旧快照覆盖期间修改的可见范围
        visibility: sql`CASE WHEN ${schema.apps.visibilityPinned} THEN ${schema.apps.visibility} ELSE ${app.visibility} END`,
        visibilityPinned: app.visibilityPinned ? true : sql`${schema.apps.visibilityPinned}`,
        unpublishedAt: app.unpublishedAt ?? null,
      })
      .where(eq(schema.apps.name, app.name))
      .returning({ name: schema.apps.name, host: schema.apps.host });
    if (updated.length === 0) throw new Error(`应用 ${app.name} 不存在`);
    this.emit({ kind: "app", appName: app.name, host: updated[0]!.host });
  }

  async setAppVisibility(name: string, visibility: AppVisibility, pinned: boolean, audience?: Audience, expected?: ExpectedApp) {
    const host = await this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(schema.apps).where(eq(schema.apps.name, name)).for("update");
      if (!row) throw new Error(`应用 ${name} 不存在`);
      if (expected && staleReason(expected, toApp(row))) return undefined;
      await tx
        .update(schema.apps)
        .set({ visibility, visibilityPinned: pinned, ...(audience ? { audience } : {}) })
        .where(eq(schema.apps.name, name));
      return row.host;
    });
    if (host === undefined) return false;
    this.emit({ kind: "app", appName: name, host });
    return true;
  }

  async markAppUnpublished(appName: string, ownerId: string, at: Date, expected?: ExpectedApp): Promise<MarkUnpublishedResult> {
    const result = await this.db.transaction(async (tx): Promise<MarkUnpublishedResult> => {
      await lockKey(tx, LOCK_NS_APP, appName);
      const [appRow] = await tx.select().from(schema.apps).where(eq(schema.apps.name, appName)).for("update");
      if (!appRow) return { ok: false, reason: "not_found" };
      const app = toApp(appRow);
      if (app.ownerId !== ownerId) return { ok: false, reason: "not_found" };
      if (expected && staleReason(expected, app)) return { ok: false, reason: "stale" };
      if (app.unpublishedAt && !app.platform.appId) {
        return { ok: true, app, alreadyDone: true, firstAttempt: false };
      }
      const [unfinished] = await tx
        .select({ id: schema.releases.id })
        .from(schema.releases)
        .where(and(eq(schema.releases.appName, appName), notInArray(schema.releases.state, [...TERMINAL_STATES])))
        .limit(1);
      if (unfinished) return { ok: false, reason: "in_progress" };
      const firstAttempt = !app.unpublishedAt;
      await tx.update(schema.apps).set({ unpublishedAt: at }).where(eq(schema.apps.name, appName));
      app.unpublishedAt = at;
      return { ok: true, app, alreadyDone: false, firstAttempt };
    });
    if (result.ok && !result.alreadyDone) {
      this.emit({ kind: "app", appName, host: result.app.host });
    }
    return result;
  }

  async transferApp(
    appName: string,
    toOwnerId: string,
    options: { expectedOwnerId: string; maxActiveByOwner: number },
  ): Promise<TransferAppResult> {
    const result = await this.db.transaction(async (tx): Promise<TransferAppResult> => {
      // 和 prepareAppSlot、startRelease 同样的顺序:先负责人(这里是新负责人,名额按他算),再应用
      await lockKey(tx, LOCK_NS_OWNER, toOwnerId);
      await lockKey(tx, LOCK_NS_APP, appName);
      const [appRow] = await tx.select().from(schema.apps).where(eq(schema.apps.name, appName)).for("update");
      if (!appRow) return { ok: false, reason: "not_found" };
      const app = toApp(appRow);
      if (app.ownerId !== options.expectedOwnerId) return { ok: false, reason: "stale_owner" };
      if (app.ownerId === toOwnerId) return { ok: false, reason: "same_owner" };
      const [unfinished] = await tx
        .select({ id: schema.releases.id })
        .from(schema.releases)
        .where(and(eq(schema.releases.appName, appName), notInArray(schema.releases.state, [...TERMINAL_STATES])))
        .limit(1);
      if (unfinished) return { ok: false, reason: "in_progress" };
      if (app.unpublishedAt === undefined) {
        const [{ active } = { active: 0 }] = await tx
          .select({ active: count() })
          .from(schema.apps)
          .where(and(eq(schema.apps.ownerId, toOwnerId), isNull(schema.apps.unpublishedAt)));
        if (active >= options.maxActiveByOwner) return { ok: false, reason: "quota_exceeded" };
      }
      await tx.update(schema.apps).set({ ownerId: toOwnerId }).where(eq(schema.apps.name, appName));
      await tx.delete(schema.uploads).where(and(eq(schema.uploads.appName, appName), isNull(schema.uploads.receivedAt)));
      app.ownerId = toOwnerId;
      return { ok: true, app };
    });
    if (result.ok) this.emit({ kind: "app", appName, host: result.app.host });
    return result;
  }

  async deleteApp(name: string) {
    // 发布记录、上传凭据和密钥引用了应用,先删它们;放在一个事务里校验无进行中发布单后再删,不会只删一半或删毁活跃发布
    const deletedHost = await this.db.transaction(async (tx) => {
      await lockKey(tx, LOCK_NS_APP, name);
      const [existing] = await tx.select({ host: schema.apps.host }).from(schema.apps).where(eq(schema.apps.name, name)).for("update");
      if (!existing) return undefined;
      const [unfinished] = await tx
        .select({ id: schema.releases.id })
        .from(schema.releases)
        .where(and(eq(schema.releases.appName, name), notInArray(schema.releases.state, [...TERMINAL_STATES])))
        .limit(1);
      if (unfinished) throw new Error(`应用 ${name} 仍有未结束的发布单,不能删除`);
      await tx.delete(schema.appSecrets).where(eq(schema.appSecrets.appName, name));
      await tx.delete(schema.appConfirmations).where(eq(schema.appConfirmations.appName, name));
      await tx.delete(schema.appAccessDays).where(eq(schema.appAccessDays.appName, name));
      await tx.delete(schema.appLastAccess).where(eq(schema.appLastAccess.appName, name));
      await tx.delete(schema.uploads).where(eq(schema.uploads.appName, name));
      await tx.delete(schema.releases).where(eq(schema.releases.appName, name));
      await tx.delete(schema.apps).where(eq(schema.apps.name, name));
      return existing.host;
    });
    if (deletedHost !== undefined) {
      this.emit({ kind: "app", appName: name, host: deletedHost });
      this.emit({ kind: "release", appName: name });
    }
  }

  async setAppDisabled(name: string, disabled: AppRecord["disabled"]) {
    const updated = await this.db
      .update(schema.apps)
      .set({ disabled: disabled ?? null })
      .where(eq(schema.apps.name, name))
      .returning({ name: schema.apps.name, host: schema.apps.host });
    if (updated.length === 0) throw new Error(`应用 ${name} 不存在`);
    this.emit({ kind: "app", appName: name, host: updated[0]!.host });
  }

  async setAppNotifyOff(name: string, off: boolean) {
    const updated = await this.db
      .update(schema.apps)
      .set({ notifyOff: off })
      .where(eq(schema.apps.name, name))
      .returning({ host: schema.apps.host });
    if (updated.length === 0) throw new Error(`应用 ${name} 不存在`);
    this.emit({ kind: "app", appName: name, host: updated[0]!.host });
  }

  async getRelease(id: string) {
    const [row] = await this.db.select().from(schema.releases).where(eq(schema.releases.id, id));
    return row && toRelease(row);
  }

  async listReleases(appName: string) {
    const rows = await this.db
      .select()
      .from(schema.releases)
      .where(eq(schema.releases.appName, appName))
      .orderBy(asc(schema.releases.createdAt), asc(schema.releases.seq));
    return rows.map(toRelease);
  }

  async listReleaseSummaries(appName: string, limit?: number) {
    if (limit !== undefined) {
      if (!Number.isFinite(limit) || limit < 1) return [];
      limit = Math.floor(limit);
    }
    const base = this.db
      .select({
        id: schema.releases.id,
        kind: schema.releases.kind,
        seq: schema.releases.seq,
        appName: schema.releases.appName,
        ownerId: schema.releases.ownerId,
        agent: schema.releases.agent,
        version: schema.releases.version,
        manifest: schema.releases.manifest,
        state: schema.releases.state,
        backupId: schema.releases.backupId,
        // 在数据库侧直接剥离 error.logs 大字段(仅对 JSON object 执行 - 'logs',防止标量或 'null'::jsonb 抛 22023)
        error: sql<ReleaseError | null>`CASE WHEN jsonb_typeof(${schema.releases.error}) = 'object' THEN ${schema.releases.error} - 'logs' ELSE NULL END`,
        url: schema.releases.url,
        history: schema.releases.history,
        createdAt: schema.releases.createdAt,
      })
      .from(schema.releases)
      .where(eq(schema.releases.appName, appName))
      .orderBy(desc(schema.releases.createdAt), desc(schema.releases.seq));
    const rows = limit !== undefined ? await base.limit(limit) : await base;
    return rows.map(toRelease);
  }

  async getActiveHealthchecks(appName: string) {
    const rows = await this.db
      .select({
        state: schema.releases.state,
        healthcheck: sql<string | null>`${schema.releases.manifest}->>'healthcheck'`,
      })
      .from(schema.releases)
      .where(
        and(
          eq(schema.releases.appName, appName),
          sql`(${schema.releases.state} = 'LIVE' OR ${notInArray(schema.releases.state, [...TERMINAL_STATES])})`,
        ),
      )
      .orderBy(desc(schema.releases.createdAt), desc(schema.releases.seq))
      .limit(5);
    const paths = new Set<string>();
    let tookLive = false;
    for (const row of rows) {
      if (!row.healthcheck) continue;
      if (row.state === "LIVE") {
        if (!tookLive) {
          paths.add(row.healthcheck);
          tookLive = true;
        }
      } else {
        paths.add(row.healthcheck);
      }
    }
    return [...paths];
  }

  async saveRelease(release: ReleaseRecord) {
    const changes = {
      state: release.state,
      backupId: release.backupId ?? null,
      error: release.error ?? null,
      url: release.url ?? null,
      history: release.history,
    };
    await this.db
      .insert(schema.releases)
      .values({
        id: release.id,
        kind: release.kind,
        appName: release.appName,
        ownerId: release.ownerId,
        agent: release.agent ?? null,
        version: release.version,
        manifest: release.manifest,
        createdAt: release.createdAt,
        ...changes,
      })
      .onConflictDoUpdate({ target: schema.releases.id, set: changes });
    this.emit({ kind: "release", appName: release.appName });
  }

  async startRelease(
    release: ReleaseRecord,
    options: { maxActiveByOwner?: number; expectedLiveVersion?: string } = {},
  ): Promise<StartReleaseResult> {
    let result: StartReleaseResult;
    try {
      result = await this.db.transaction(async (tx): Promise<StartReleaseResult> => {
        await lockKey(tx, LOCK_NS_OWNER, release.ownerId);
        await lockKey(tx, LOCK_NS_APP, release.appName);
        const [appRow] = await tx.select().from(schema.apps).where(eq(schema.apps.name, release.appName)).for("update");
        if (!appRow) return { ok: false, reason: "not_found" };
        const app = toApp(appRow);
        if (app.ownerId !== release.ownerId) return { ok: false, reason: "forbidden_owner" };
        if (app.disabled) return { ok: false, reason: "disabled" };
        if (options.expectedLiveVersion !== undefined) {
          if (app.unpublishedAt || !app.liveVersion) return { ok: false, reason: "not_live" };
          if (app.liveVersion !== options.expectedLiveVersion) return { ok: false, reason: "stale_live" };
        }
        const [unfinished] = await tx
          .select({ id: schema.releases.id })
          .from(schema.releases)
          .where(and(eq(schema.releases.appName, release.appName), notInArray(schema.releases.state, [...TERMINAL_STATES])))
          .limit(1);
        if (unfinished) return { ok: false, reason: "in_progress" };

        let revived = false;
        if (app.unpublishedAt !== undefined && options.expectedLiveVersion === undefined) {
          if (options.maxActiveByOwner !== undefined) {
            const [{ active } = { active: 0 }] = await tx
              .select({ active: count() })
              .from(schema.apps)
              .where(and(eq(schema.apps.ownerId, app.ownerId), isNull(schema.apps.unpublishedAt)));
            if (active >= options.maxActiveByOwner) return { ok: false, reason: "quota_exceeded" };
          }
          await tx.update(schema.apps).set({ unpublishedAt: null }).where(eq(schema.apps.name, app.name));
          app.unpublishedAt = undefined;
          revived = true;
        }

        await tx.insert(schema.releases).values({
          id: release.id,
          kind: release.kind,
          appName: release.appName,
          ownerId: release.ownerId,
          agent: release.agent ?? null,
          version: release.version,
          manifest: release.manifest,
          createdAt: release.createdAt,
          state: release.state,
          backupId: release.backupId ?? null,
          error: release.error ?? null,
          url: release.url ?? null,
          history: release.history,
        });
        return { ok: true, app, revived };
      });
    } catch (err) {
      if ((err as { code?: string })?.code === "23505") return { ok: false, reason: "in_progress" };
      throw err;
    }
    if (result.ok) {
      if (result.revived) this.emit({ kind: "app", appName: release.appName, host: result.app.host });
      this.emit({ kind: "release", appName: release.appName });
    }
    return result;
  }

  async listUnfinishedReleases() {
    const rows = await this.db
      .select()
      .from(schema.releases)
      .where(notInArray(schema.releases.state, [...TERMINAL_STATES]))
      .orderBy(asc(schema.releases.createdAt), asc(schema.releases.seq));
    return rows.map(toRelease);
  }

  async saveUpload(ticket: UploadTicket) {
    await this.db
      .insert(schema.uploads)
      .values({ ...ticket, receivedAt: ticket.receivedAt ?? null, manifest: ticket.manifest ?? null })
      .onConflictDoUpdate({
        target: schema.uploads.tokenHash,
        set: { receivedAt: ticket.receivedAt ?? null, manifest: ticket.manifest ?? null },
      });
  }

  async claimUpload(tokenHash: string, receivedAt: Date, manifest: Manifest) {
    const rows = await this.db
      .update(schema.uploads)
      .set({ receivedAt, manifest })
      .where(and(eq(schema.uploads.tokenHash, tokenHash), isNull(schema.uploads.receivedAt)))
      .returning({ tokenHash: schema.uploads.tokenHash });
    return rows.length > 0;
  }

  async deleteExpiredUploads(now: Date) {
    const deleted = await this.db
      .delete(schema.uploads)
      .where(and(isNull(schema.uploads.receivedAt), lte(schema.uploads.expiresAt, now)))
      .returning({ tokenHash: schema.uploads.tokenHash });
    return deleted.length;
  }

  async getUploadByTokenHash(tokenHash: string) {
    const [row] = await this.db.select().from(schema.uploads).where(eq(schema.uploads.tokenHash, tokenHash));
    return row && toUpload(row);
  }

  async getUpload(appName: string, version: string) {
    const row = await this.db.query.uploads.findFirst({
      where: (t, { and, eq }) => and(eq(t.appName, appName), eq(t.version, version)),
    });
    return row && toUpload(row);
  }

  async createConfirmation(record: ConfirmationRecord, now: Date) {
    const t = schema.appConfirmations;
    const key = confirmationKey(record);
    return this.db.transaction(async (tx) => {
      await lockKey(tx, LOCK_NS_APP, record.appName);
      const [pending] = await tx
        .select()
        .from(t)
        .where(and(eq(t.appName, record.appName), eq(t.state, "pending"), eq(t.key, key), gt(t.expiresAt, now)))
        .limit(1);
      if (pending) return { confirmation: toConfirmation(pending), created: false };
      const [inserted] = await tx
        .insert(t)
        .values({
          id: record.id,
          appName: record.appName,
          ownerId: record.ownerId,
          change: record.change,
          snapshot: record.snapshot,
          key,
          agent: record.agent ?? null,
          sourceReleaseId: record.sourceReleaseId ?? null,
          state: record.state,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
        })
        .returning();
      return { confirmation: toConfirmation(inserted!), created: true };
    });
  }

  async getConfirmation(id: string) {
    const [row] = await this.db.select().from(schema.appConfirmations).where(eq(schema.appConfirmations.id, id));
    return row && toConfirmation(row);
  }

  async getConfirmationByRelease(releaseId: string) {
    const [row] = await this.db
      .select()
      .from(schema.appConfirmations)
      .where(eq(schema.appConfirmations.sourceReleaseId, releaseId));
    return row && toConfirmation(row);
  }

  async decideConfirmation(id: string, state: "executing" | "rejected", at: Date) {
    const t = schema.appConfirmations;
    const [row] = await this.db
      .update(t)
      .set({ state, decidedAt: at })
      .where(and(eq(t.id, id), eq(t.state, "pending"), gt(t.expiresAt, at)))
      .returning();
    return row && toConfirmation(row);
  }

  async finishConfirmation(id: string, state: "done" | "failed", result: ConfirmationResult) {
    const t = schema.appConfirmations;
    await this.db.update(t).set({ state, result }).where(and(eq(t.id, id), eq(t.state, "executing")));
  }

  async failInterruptedConfirmations(message: string) {
    const t = schema.appConfirmations;
    const rows = await this.db
      .update(t)
      .set({ state: "failed", result: { message } })
      .where(eq(t.state, "executing"))
      .returning({ id: t.id });
    return rows.length;
  }

  async listSecrets(appName: string): Promise<SecretRecord[]> {
    const rows = await this.db
      .select()
      .from(schema.appSecrets)
      .where(eq(schema.appSecrets.appName, appName))
      .orderBy(asc(schema.appSecrets.name));
    return rows.map((row) => ({ ...row }));
  }

  async saveSecret(secret: SecretRecord, limit: number) {
    const changes = { ciphertext: secret.ciphertext, updatedAt: secret.updatedAt, updatedBy: secret.updatedBy };
    const key = and(eq(schema.appSecrets.appName, secret.appName), eq(schema.appSecrets.name, secret.name));
    return this.db.transaction(async (tx) => {
      // 锁住应用这一行,同一应用的密钥写入排队进行,数量检查不会被并发的新增绕过
      const [app] = await tx.select({ name: schema.apps.name }).from(schema.apps).where(eq(schema.apps.name, secret.appName)).for("update");
      if (!app) throw new Error(`应用 ${secret.appName} 不存在`);
      const [existing] = await tx.select({ name: schema.appSecrets.name }).from(schema.appSecrets).where(key);
      if (existing) {
        await tx.update(schema.appSecrets).set(changes).where(key);
        return true;
      }
      const [{ total } = { total: 0 }] = await tx
        .select({ total: count() })
        .from(schema.appSecrets)
        .where(eq(schema.appSecrets.appName, secret.appName));
      if (total >= limit) return false;
      await tx.insert(schema.appSecrets).values({ appName: secret.appName, name: secret.name, ...changes });
      return true;
    });
  }

  async deleteSecret(appName: string, name: string) {
    const deleted = await this.db
      .delete(schema.appSecrets)
      .where(and(eq(schema.appSecrets.appName, appName), eq(schema.appSecrets.name, name)))
      .returning({ name: schema.appSecrets.name });
    return deleted.length > 0;
  }

  async recordAccess(batch: AccessBatch) {
    // 只写还存在的应用:写库前被删除的应用的记录直接丢掉,不让整批因为外键失败
    await this.db.transaction(async (tx) => {
      for (const rows of chunks(batch.days, ACCESS_CHUNK)) {
        const values = sql.join(
          rows.map((r) => sql`(${r.appName}, ${r.day}::date, ${r.userId})`),
          sql`, `,
        );
        await tx.execute(sql`
          INSERT INTO app_access_days (app_name, day, user_id)
          SELECT v.app_name, v.day, v.user_id FROM (VALUES ${values}) AS v(app_name, day, user_id)
          WHERE EXISTS (SELECT 1 FROM apps WHERE apps.name = v.app_name)
          ON CONFLICT DO NOTHING`);
      }
      for (const rows of chunks(batch.last, ACCESS_CHUNK)) {
        const values = sql.join(
          rows.map((r) => sql`(${r.appName}, ${r.at.toISOString()}::timestamptz)`),
          sql`, `,
        );
        await tx.execute(sql`
          INSERT INTO app_last_access (app_name, at)
          SELECT v.app_name, v.at FROM (VALUES ${values}) AS v(app_name, at)
          WHERE EXISTS (SELECT 1 FROM apps WHERE apps.name = v.app_name)
          ON CONFLICT (app_name) DO UPDATE SET at = GREATEST(app_last_access.at, EXCLUDED.at)`);
      }
    });
  }

  async lastAccess() {
    const rows = await this.db.select().from(schema.appLastAccess);
    return new Map(rows.map((r) => [r.appName, r.at]));
  }

  async listAccessAppDays(fromDay: string, toDay: string) {
    const rows = await this.db
      .selectDistinct({ appName: schema.appAccessDays.appName, day: schema.appAccessDays.day })
      .from(schema.appAccessDays)
      .where(sql`${schema.appAccessDays.day} BETWEEN ${fromDay}::date AND ${toDay}::date`);
    return rows;
  }

  async listReleaseFacts(since: Date, lookback: number) {
    // since 及以后的全部发布,加上每个应用在 since 之前最近的 lookback 次发布(publish);只取 error 的 stage、type、message,不读日志
    const rows = (await this.db.execute(sql`
      WITH picked AS (
        SELECT id, kind, seq, app_name, owner_id, version, state, error, history, created_at
        FROM releases WHERE created_at >= ${since.toISOString()}::timestamptz
        UNION ALL
        SELECT id, kind, seq, app_name, owner_id, version, state, error, history, created_at FROM (
          SELECT r.*, row_number() OVER (PARTITION BY app_name ORDER BY created_at DESC, seq DESC) AS rank
          FROM releases r WHERE created_at < ${since.toISOString()}::timestamptz AND kind = 'publish'
        ) earlier WHERE rank <= ${lookback}
      )
      SELECT id, kind, app_name, owner_id, version, state, history, created_at,
        CASE WHEN jsonb_typeof(error) = 'object'
          THEN jsonb_build_object('stage', error->'stage', 'type', error->'type', 'message', error->'message')
          ELSE NULL END AS error
      FROM picked
      ORDER BY app_name, created_at, seq`)) as unknown as {
      id: string;
      kind: string;
      app_name: string;
      owner_id: string;
      version: string;
      state: string;
      history: { state: ReleaseState; at: string }[];
      created_at: string | Date;
      error: ReleaseFact["error"] | null;
    }[];
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind as ReleaseFact["kind"],
      appName: row.app_name,
      ownerId: row.owner_id,
      version: row.version,
      state: row.state as ReleaseState,
      ...(row.error ? { error: row.error } : {}),
      history: row.history.map((h) => ({ state: h.state, at: new Date(h.at) })),
      createdAt: new Date(row.created_at),
    }));
  }

  async pruneAccessDays(beforeDay: string) {
    const result = await this.db.delete(schema.appAccessDays).where(sql`${schema.appAccessDays.day} < ${beforeDay}::date`);
    return result.count;
  }
}

/** 访问记录一条语句最多写多少行(PostgreSQL 一条语句的参数个数有上限) */
const ACCESS_CHUNK = 1000;

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

type AppRow = typeof schema.apps.$inferSelect;
type ReleaseRow = typeof schema.releases.$inferSelect;
type UploadRow = typeof schema.uploads.$inferSelect;

const LOCK_NS_OWNER = 1;
const LOCK_NS_APP = 2;

/** 双整数命名空间事务级咨询锁:按 (namespace, hashtext(key)) 严格隔离 owner 与 app 两级锁空间,随事务提交/回滚自动释放 */
async function lockKey(
  tx: Pick<PostgresJsDatabase<typeof schema>, "execute">,
  namespace: number,
  key: string,
): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${namespace}::integer, hashtext(${key}::text))`);
}

function toApp(row: AppRow): AppRecord {
  const disabled = row.disabled as { by: string; at: string; reason?: string } | null;
  return {
    name: row.name,
    ownerId: row.ownerId,
    visibility: row.visibility as AppVisibility,
    ...(row.audience ? { audience: row.audience as Audience } : {}),
    visibilityPinned: row.visibilityPinned || undefined,
    host: row.host,
    platform: row.platform as AppRecord["platform"],
    liveVersion: row.liveVersion ?? undefined,
    disabled: disabled ? { ...disabled, at: new Date(disabled.at) } : undefined,
    notifyOff: row.notifyOff || undefined,
    unpublishedAt: row.unpublishedAt ?? undefined,
    createdAt: row.createdAt,
  };
}

function toRelease(row: ReleaseRow): ReleaseRecord {
  const history = row.history as { state: ReleaseState; at: string }[];
  return {
    id: row.id,
    kind: row.kind as ReleaseRecord["kind"],
    appName: row.appName,
    ownerId: row.ownerId,
    ...(row.agent !== null ? { agent: row.agent } : {}),
    version: row.version,
    manifest: row.manifest as Manifest,
    state: row.state as ReleaseState,
    backupId: row.backupId ?? undefined,
    error: (row.error as ReleaseError | null) ?? undefined,
    url: row.url ?? undefined,
    history: history.map((h) => ({ state: h.state, at: new Date(h.at) })),
    createdAt: row.createdAt,
  };
}

function toConfirmation(row: typeof schema.appConfirmations.$inferSelect): ConfirmationRecord {
  return {
    id: row.id,
    appName: row.appName,
    ownerId: row.ownerId,
    change: row.change as ConfirmationRecord["change"],
    snapshot: row.snapshot as ConfirmationRecord["snapshot"],
    ...(row.agent !== null ? { agent: row.agent } : {}),
    ...(row.sourceReleaseId !== null ? { sourceReleaseId: row.sourceReleaseId } : {}),
    state: row.state as ConfirmationRecord["state"],
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    ...(row.decidedAt ? { decidedAt: row.decidedAt } : {}),
    ...(row.result ? { result: row.result as ConfirmationResult } : {}),
  };
}

function toUpload(row: UploadRow): UploadTicket {
  return {
    tokenHash: row.tokenHash,
    appName: row.appName,
    ownerId: row.ownerId,
    version: row.version,
    expiresAt: row.expiresAt,
    receivedAt: row.receivedAt ?? undefined,
    manifest: (row.manifest as Manifest | null) ?? undefined,
  };
}
