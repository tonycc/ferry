import type { Manifest, Visibility } from "@ferry/manifest";
import type { AccessBatch, AccessStore } from "../access/log";
import type { ReleaseFact } from "../analytics/metrics";
import { confirmationKey, staleReason, type ConfirmationRecord, type ConfirmationResult } from "./confirmation";
import { isTerminal, type ReleaseState } from "./states";

/**
 * 应用的可见范围。app.yaml 和 agent 只能设前三档;custom(指定范围)只能在控制台设,
 * 具体给谁看记在 AppRecord.audience
 */
export type AppVisibility = Visibility | "custom";

/** 指定范围:选中的部门(可含下级部门)和人员,访问者满足其一即可 */
export interface Audience {
  departments: { id: string; includeSub: boolean }[];
  users: string[];
}

export interface AppRecord {
  name: string;
  ownerId: string;
  visibility: AppVisibility;
  /**
   * visibility 为 custom 时生效的名单。切回三档时保留(不起作用),以后再选“指定范围”时还是原来的名单
   */
  audience?: Audience;
  /**
   * 为 true 时可见范围以控制台(或 agent 的 set_visibility)为准,发布时不再看 app.yaml 里的值。
   * 应用第一次上线或负责人改过可见范围后变为 true
   */
  visibilityPinned?: boolean;
  /** 访问域名,如 expense-tracker.apps.corp.example */
  host: string;
  /** 已在部署平台上创建的资源 ID;有值就不再重复创建(幂等) */
  platform: {
    projectId?: string;
    appId?: string;
    databaseId?: string;
    domainAttached?: boolean;
  };
  /** 当前线上运行的代码包版本 */
  liveVersion?: string;
  /** 有值表示已被管理员停用:服务已停止,不能访问,也不能发布 */
  disabled?: { by: string; at: Date; reason?: string };
  /** 为 true 表示平台管理员关掉了这个应用发钉钉通知(任务 3.17);应用照常运行 */
  notifyOff?: boolean;
  /**
   * 有值表示负责人已下线:部署平台上的应用已删除,数据库已停止但数据保留。
   * 应用名仍归负责人所有,重新发布即恢复(连同原来的数据)
   */
  unpublishedAt?: Date;
  createdAt: Date;
}

export interface ReleaseError {
  stage: ReleaseState;
  type: string;
  message: string;
  logs?: string;
  hint?: string;
}

export interface ReleaseRecord {
  id: string;
  /** publish:发布新版本;rollback:回滚到之前上线过的版本,只部署代码,不迁移数据库 */
  kind: "publish" | "rollback";
  appName: string;
  ownerId: string;
  /** 发起的 agent:个人令牌或浏览器授权的名称;在网页上发起的没有 */
  agent?: string;
  /** 这次发布使用的代码包版本 */
  version: string;
  manifest: Manifest;
  state: ReleaseState;
  backupId?: string;
  error?: ReleaseError;
  url?: string;
  history: { state: ReleaseState; at: Date }[];
  createdAt: Date;
}

/** 一次性上传凭据:prepare_app 签发,代码包上传后即失效 */
export interface UploadTicket {
  /** 只保存令牌的 SHA-256,不保存令牌本身 */
  tokenHash: string;
  appName: string;
  ownerId: string;
  version: string;
  expiresAt: Date;
  /** 有值表示代码包已收到 */
  receivedAt?: Date;
  /** 收到代码包时从里面读出并校验过的 app.yaml;旧数据里可能没有 */
  manifest?: Manifest;
}

/** 应用密钥(见 secrets.ts)。存储里只有密文 */
export interface SecretRecord {
  appName: string;
  /** 环境变量名,如 LLM_API_KEY */
  name: string;
  ciphertext: string;
  updatedAt: Date;
  updatedBy: string;
}

export type PrepareAppResult =
  | { ok: true; app: AppRecord; created: boolean }
  | { ok: false; reason: "conflict" | "disabled" | "quota_exceeded" };

export type StartReleaseResult =
  | { ok: true; app: AppRecord; revived: boolean }
  | {
      ok: false;
      reason: "not_found" | "forbidden_owner" | "disabled" | "not_live" | "stale_live" | "in_progress" | "quota_exceeded";
    };

export type MarkUnpublishedResult =
  | { ok: true; app: AppRecord; alreadyDone: boolean; firstAttempt: boolean }
  | { ok: false; reason: "not_found" | "in_progress" | "stale" };

/** 执行确认单时传:应用的状态和负责人必须仍和发起时一样(见 confirmation.ts 的 staleReason) */
export type ExpectedApp = Pick<ConfirmationRecord, "ownerId" | "snapshot">;

export type TransferAppResult =
  | { ok: true; app: AppRecord }
  | { ok: false; reason: "not_found" | "stale_owner" | "same_owner" | "in_progress" | "quota_exceeded" };

export type StoreMutation =
  | { kind: "app"; appName: string; host?: string }
  | { kind: "release"; appName: string };

export interface Store extends AccessStore {
  getApp(name: string): Promise<AppRecord | undefined>;
  getAppByHost(host: string): Promise<AppRecord | undefined>;
  listAppsByOwner(ownerId: string): Promise<AppRecord[]>;
  listApps(): Promise<AppRecord[]>;
  /** 新建应用;应用名已被占用时不写入并返回 false */
  createApp(app: AppRecord): Promise<boolean>;
  /**
   * 原子地校验负责人在线应用配额并占用(或复用自己的)应用名,消除并发 prepare_app 超配额竞态。
   */
  prepareAppSlot(app: AppRecord, maxActiveByOwner: number): Promise<PrepareAppResult>;
  /**
   * 更新应用的部署信息(platform、liveVersion、visibility、unpublishedAt)。
   * 不改停用状态;当数据库里 visibilityPinned 已为 true 时也不覆盖 visibility,防止后台旧快照冲掉期间修改的可见范围。
   */
  saveApp(app: AppRecord): Promise<void>;
  /** 单独修改应用的可见范围(负责人或首次上线按 app.yaml 设置时) */
  /** audience 不传时保留原来的名单。传了 expected 时原子地核对应用没有变化,变了就不改并返回 false */
  setAppVisibility(
    name: string,
    visibility: AppVisibility,
    pinned: boolean,
    audience?: Audience,
    expected?: ExpectedApp,
  ): Promise<boolean>;
  /** 设置或清除停用状态 */
  setAppDisabled(name: string, disabled: AppRecord["disabled"]): Promise<void>;
  /** 关闭或恢复这个应用发钉钉通知 */
  setAppNotifyOff(name: string, off: boolean): Promise<void>;
  /**
   * 原子地检查没有进行中的发布单并将应用标记为已下线,防止下线与发布并发交叉。
   * 传了 expected 时应用和它不一样就不标记(stale)
   */
  markAppUnpublished(appName: string, ownerId: string, at: Date, expected?: ExpectedApp): Promise<MarkUnpublishedResult>;
  /**
   * 转交负责人:原子地确认负责人仍是 expectedOwnerId、没有进行中的发布单、(应用在线时)新负责人的在线应用没满,
   * 再改负责人,并删掉这个应用还没用过的上传凭据(原负责人手里的上传地址随之作废)。
   * 锁的顺序和 prepareAppSlot、startRelease 一样:先新负责人,再应用
   */
  transferApp(
    appName: string,
    toOwnerId: string,
    options: { expectedOwnerId: string; maxActiveByOwner: number },
  ): Promise<TransferAppResult>;
  /** 删除应用和它的全部发布记录、上传凭据、密钥、访问记录、确认单(管理员删除应用时);之后应用名可以被重新使用 */
  deleteApp(name: string): Promise<void>;

  getRelease(id: string): Promise<ReleaseRecord | undefined>;
  /** 按创建时间从旧到新(含完整 error.logs) */
  listReleases(appName: string): Promise<ReleaseRecord[]>;
  /**
   * 按创建时间从新到旧列出发布记录摘要(剥离体积较大的 error.logs 大字段,传 limit 时只取最新 limit 条):
   * 供应用详情列表、回滚目标查找、代码包保留策略等不需要构建日志的高频路径使用。
   */
  listReleaseSummaries(appName: string, limit?: number): Promise<ReleaseRecord[]>;
  /**
   * 当前允许通过网关健康检查的路径集合(正在执行的发布单 + 最近一次 LIVE 发布单的健康检查路径;
   * 忽略已失败/已回滚的记录,避免失败发布单改了 healthcheck 导致线上旧版本健康检查 403)。
   */
  getActiveHealthchecks(appName: string): Promise<string[]>;
  saveRelease(release: ReleaseRecord): Promise<void>;
  /**
   * 原子地校验应用状态、无未结束发布单、(恢复已下线应用时)配额未满并写入新发布单。
   */
  startRelease(
    release: ReleaseRecord,
    options?: { maxActiveByOwner?: number; expectedLiveVersion?: string },
  ): Promise<StartReleaseResult>;
  /** 还没有结束的发布,按创建时间从旧到新(服务重启后继续执行用) */
  listUnfinishedReleases(): Promise<ReleaseRecord[]>;
  /**
   * 运营分析(任务 2.14)用的发布记录,按应用、创建先后排列:since 及以后创建的全部发布,
   * 加上每个应用在 since 之前最近的 lookback 次发布(publish)——用来判断 since 之后的发布和之前的是不是同一轮。
   * 只有统计用到的字段,不含代码包说明、日志和修复提示
   */
  listReleaseFacts(since: Date, lookback: number): Promise<ReleaseFact[]>;

  /** 订阅应用或发布单的变更通知(供网关内存缓存失效用) */
  subscribe?(listener: (mutation: StoreMutation) => void): () => void;

  saveUpload(ticket: UploadTicket): Promise<void>;
  getUploadByTokenHash(tokenHash: string): Promise<UploadTicket | undefined>;
  getUpload(appName: string, version: string): Promise<UploadTicket | undefined>;
  /**
   * 原子地把上传凭据标记为已收到,同时记下清单。凭据已经被用过(包括并发的另一次上传抢先)时返回 false。
   */
  claimUpload(tokenHash: string, receivedAt: Date, manifest: Manifest): Promise<boolean>;
  /** 清理已过期且从未上传过代码包的废弃上传凭据(已收到代码包的保留记录,以区分“未上传”与“代码包过期被清理”) */
  deleteExpiredUploads(now: Date): Promise<number>;

  /**
   * 写入确认单。同一个操作(confirmationKey 相同)有还没处理、没过期的时不写,返回原来那一张。
   * 检查和写入是原子的,并发发起也只有一张
   */
  createConfirmation(record: ConfirmationRecord, now: Date): Promise<{ confirmation: ConfirmationRecord; created: boolean }>;
  getConfirmation(id: string): Promise<ConfirmationRecord | undefined>;
  /** 首次发布上线时生成的那一张 */
  getConfirmationByRelease(releaseId: string): Promise<ConfirmationRecord | undefined>;
  /** 原子地确认(executing)或拒绝。已经处理过、已过期时返回 undefined:一张只能用一次 */
  decideConfirmation(id: string, state: "executing" | "rejected", at: Date): Promise<ConfirmationRecord | undefined>;
  /** 记下执行结果 */
  finishConfirmation(id: string, state: "done" | "failed", result: ConfirmationResult): Promise<void>;
  /** 启动时调用:上次执行到一半 Ferry 就退出了的,记为失败。返回张数 */
  failInterruptedConfirmations(message: string): Promise<number>;

  /** 按名称排序 */
  listSecrets(appName: string): Promise<SecretRecord[]>;
  /**
   * 新增或替换同名密钥。新增后这个应用的密钥会超过 limit 个时不写入,返回 false。
   * 数量检查和写入是原子的,并发新增也不会超出
   */
  saveSecret(secret: SecretRecord, limit: number): Promise<boolean>;
  /** 返回是否删掉了 */
  deleteSecret(appName: string, name: string): Promise<boolean>;
}

/**
 * 内存实现,重启即丢失,只用于本地开发和测试。
 * 读写都复制一份,和数据库一样拿到的是快照:调用方改了对象但没保存,存储里的数据不会变。
 */
export class MemoryStore implements Store {
  private apps = new Map<string, AppRecord>();
  private releases = new Map<string, ReleaseRecord>();
  private releaseSeq = 0;
  private releaseSeqs = new Map<string, number>();
  private uploads = new Map<string, UploadTicket>();
  private secrets = new Map<string, SecretRecord>();
  private confirmations = new Map<string, ConfirmationRecord>();
  /** 按天的访问记录,键为 应用\0日期\0用户 */
  private accessDays = new Map<string, { appName: string; day: string }>();
  private lastAccessed = new Map<string, Date>();
  private locks = new Map<string, Promise<void>>();
  private listeners = new Set<(mutation: StoreMutation) => void>();

  subscribe(listener: (mutation: StoreMutation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(mutation: StoreMutation): void {
    for (const listener of this.listeners) listener(mutation);
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.locks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  async getApp(name: string) {
    return copy(this.apps.get(name));
  }

  async getAppByHost(host: string) {
    const target = host.toLowerCase();
    return copy([...this.apps.values()].find((app) => app.host.toLowerCase() === target));
  }

  async listAppsByOwner(ownerId: string) {
    return [...this.apps.values()].filter((app) => app.ownerId === ownerId).map(copy);
  }

  async listApps() {
    return [...this.apps.values()].map(copy);
  }

  async createApp(app: AppRecord) {
    const normalized = { ...copy(app), host: app.host.toLowerCase() };
    const created = await this.withLock(`app:${normalized.name}`, async () => {
      if (this.apps.has(normalized.name)) return false;
      if ([...this.apps.values()].some((a) => a.host.toLowerCase() === normalized.host)) return false;
      this.apps.set(normalized.name, normalized);
      return true;
    });
    if (created) this.emit({ kind: "app", appName: normalized.name, host: normalized.host });
    return created;
  }

  async prepareAppSlot(candidate: AppRecord, maxActiveByOwner: number): Promise<PrepareAppResult> {
    const normalizedHost = candidate.host.toLowerCase();
    const result = await this.withLock(`owner:${candidate.ownerId}`, () =>
      this.withLock(`app:${candidate.name}`, async (): Promise<PrepareAppResult> => {
        const existing = this.apps.get(candidate.name);
        if (existing && existing.ownerId !== candidate.ownerId) return { ok: false, reason: "conflict" };
        if (!existing && [...this.apps.values()].some((a) => a.host.toLowerCase() === normalizedHost)) {
          return { ok: false, reason: "conflict" };
        }
        if (existing?.disabled) return { ok: false, reason: "disabled" };
        if (!existing || existing.unpublishedAt !== undefined) {
          const active = [...this.apps.values()].filter((a) => a.ownerId === candidate.ownerId && !a.unpublishedAt).length;
          if (active >= maxActiveByOwner) return { ok: false, reason: "quota_exceeded" };
        }
        if (existing) return { ok: true, app: copy(existing), created: false };
        const stored = { ...copy(candidate), host: normalizedHost };
        this.apps.set(stored.name, stored);
        return { ok: true, app: copy(stored), created: true };
      }),
    );
    if (result.ok && result.created) {
      this.emit({ kind: "app", appName: result.app.name, host: result.app.host });
    }
    return result;
  }

  async saveApp(app: AppRecord) {
    const host = await this.withLock(`app:${app.name}`, async () => {
      const current = this.apps.get(app.name);
      if (!current) throw new Error(`应用 ${app.name} 不存在`);
      const next = {
        ...copy(app),
        host: current.host,
        // 负责人只由 transferApp 修改;发布流程写回的是较早读到的快照,不能把转交改回去(和 Postgres 实现一致)
        ownerId: current.ownerId,
        visibility: current.visibilityPinned ? current.visibility : app.visibility,
        // 名单只由 setAppVisibility 修改;发布流程写回的是较早读到的快照,不能用它覆盖(和 Postgres 实现一致)
        audience: current.audience,
        visibilityPinned: current.visibilityPinned || app.visibilityPinned ? true : undefined,
        disabled: current.disabled,
        notifyOff: current.notifyOff,
      };
      this.apps.set(app.name, next);
      return current.host;
    });
    this.emit({ kind: "app", appName: app.name, host });
  }

  async setAppVisibility(name: string, visibility: AppVisibility, pinned: boolean, audience?: Audience, expected?: ExpectedApp) {
    const host = await this.withLock(`app:${name}`, async () => {
      const current = this.apps.get(name);
      if (!current) throw new Error(`应用 ${name} 不存在`);
      if (expected && staleReason(expected, current)) return undefined;
      current.visibility = visibility;
      if (audience) current.audience = structuredClone(audience);
      current.visibilityPinned = pinned ? true : undefined;
      return current.host;
    });
    if (host === undefined) return false;
    this.emit({ kind: "app", appName: name, host });
    return true;
  }

  async markAppUnpublished(appName: string, ownerId: string, at: Date, expected?: ExpectedApp): Promise<MarkUnpublishedResult> {
    const result = await this.withLock(`app:${appName}`, async (): Promise<MarkUnpublishedResult> => {
      const current = this.apps.get(appName);
      if (!current || current.ownerId !== ownerId) return { ok: false, reason: "not_found" };
      if (expected && staleReason(expected, current)) return { ok: false, reason: "stale" };
      if (current.unpublishedAt && !current.platform.appId) {
        return { ok: true, app: copy(current), alreadyDone: true, firstAttempt: false };
      }
      for (const existing of this.releases.values()) {
        if (existing.appName === appName && !isTerminal(existing.state)) {
          return { ok: false, reason: "in_progress" };
        }
      }
      const firstAttempt = !current.unpublishedAt;
      current.unpublishedAt = new Date(at.getTime());
      return { ok: true, app: copy(current), alreadyDone: false, firstAttempt };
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
    const result = await this.withLock(`owner:${toOwnerId}`, () =>
      this.withLock(`app:${appName}`, async (): Promise<TransferAppResult> => {
        const current = this.apps.get(appName);
        if (!current) return { ok: false, reason: "not_found" };
        if (current.ownerId !== options.expectedOwnerId) return { ok: false, reason: "stale_owner" };
        if (current.ownerId === toOwnerId) return { ok: false, reason: "same_owner" };
        for (const existing of this.releases.values()) {
          if (existing.appName === appName && !isTerminal(existing.state)) return { ok: false, reason: "in_progress" };
        }
        if (!current.unpublishedAt) {
          const active = [...this.apps.values()].filter((a) => a.ownerId === toOwnerId && !a.unpublishedAt).length;
          if (active >= options.maxActiveByOwner) return { ok: false, reason: "quota_exceeded" };
        }
        current.ownerId = toOwnerId;
        for (const [key, upload] of this.uploads) {
          if (upload.appName === appName && !upload.receivedAt) this.uploads.delete(key);
        }
        return { ok: true, app: copy(current) };
      }),
    );
    if (result.ok) this.emit({ kind: "app", appName, host: result.app.host });
    return result;
  }

  async recordAccess(batch: AccessBatch) {
    for (const { appName, day, userId } of batch.days) {
      if (this.apps.has(appName)) this.accessDays.set(`${appName}\u0000${day}\u0000${userId}`, { appName, day });
    }
    for (const { appName, at } of batch.last) {
      const stored = this.lastAccessed.get(appName);
      if (this.apps.has(appName) && (!stored || stored < at)) this.lastAccessed.set(appName, new Date(at));
    }
  }

  async lastAccess() {
    return new Map([...this.lastAccessed].map(([name, at]) => [name, new Date(at)]));
  }

  async listAccessAppDays(fromDay: string, toDay: string) {
    const seen = new Map<string, { appName: string; day: string }>();
    for (const { appName, day } of this.accessDays.values()) {
      if (day >= fromDay && day <= toDay) seen.set(`${appName}\u0000${day}`, { appName, day });
    }
    return [...seen.values()];
  }

  async listReleaseFacts(since: Date, lookback: number) {
    const apps = [...new Set([...this.releases.values()].map((r) => r.appName))].sort();
    return apps.flatMap((appName) => {
      const ordered = this.orderedReleases(appName, "asc");
      const before = ordered.filter((r) => r.createdAt < since && r.kind === "publish");
      const keep = new Set([...before.slice(Math.max(0, before.length - lookback)), ...ordered.filter((r) => r.createdAt >= since)]);
      return ordered.filter((r) => keep.has(r)).map((r) => ({
        id: r.id,
        kind: r.kind,
        appName: r.appName,
        ownerId: r.ownerId,
        version: r.version,
        state: r.state,
        ...(r.error ? { error: { stage: r.error.stage, type: r.error.type, message: r.error.message } } : {}),
        history: r.history.map((h) => ({ state: h.state, at: new Date(h.at) })),
        createdAt: new Date(r.createdAt),
      }));
    });
  }

  async pruneAccessDays(beforeDay: string) {
    let removed = 0;
    for (const [key, entry] of this.accessDays) {
      if (entry.day < beforeDay) {
        this.accessDays.delete(key);
        removed++;
      }
    }
    return removed;
  }

  async deleteApp(name: string) {
    const deletedHost = await this.withLock(`app:${name}`, async () => {
      for (const existing of this.releases.values()) {
        if (existing.appName === name && !isTerminal(existing.state)) {
          throw new Error(`应用 ${name} 仍有未结束的发布单,不能删除`);
        }
      }
      const host = this.apps.get(name)?.host;
      const existed = this.apps.delete(name);
      for (const [id, release] of this.releases) {
        if (release.appName === name) {
          this.releases.delete(id);
          this.releaseSeqs.delete(id);
        }
      }
      for (const [key, upload] of this.uploads) if (upload.appName === name) this.uploads.delete(key);
      for (const [key, secret] of this.secrets) if (secret.appName === name) this.secrets.delete(key);
      for (const [key, c] of this.confirmations) if (c.appName === name) this.confirmations.delete(key);
      for (const [key, entry] of this.accessDays) if (entry.appName === name) this.accessDays.delete(key);
      this.lastAccessed.delete(name);
      return existed ? host : undefined;
    });
    if (deletedHost !== undefined) {
      this.emit({ kind: "app", appName: name, host: deletedHost });
      this.emit({ kind: "release", appName: name });
    }
  }

  async setAppDisabled(name: string, disabled: AppRecord["disabled"]) {
    const host = await this.withLock(`app:${name}`, async () => {
      const current = this.apps.get(name);
      if (!current) throw new Error(`应用 ${name} 不存在`);
      current.disabled = copy(disabled);
      return current.host;
    });
    this.emit({ kind: "app", appName: name, host });
  }

  async setAppNotifyOff(name: string, off: boolean) {
    const host = await this.withLock(`app:${name}`, async () => {
      const current = this.apps.get(name);
      if (!current) throw new Error(`应用 ${name} 不存在`);
      current.notifyOff = off || undefined;
      return current.host;
    });
    this.emit({ kind: "app", appName: name, host });
  }

  async getRelease(id: string) {
    return copy(this.releases.get(id));
  }

  private orderedReleases(appName: string, direction: "asc" | "desc"): ReleaseRecord[] {
    const sign = direction === "asc" ? 1 : -1;
    return [...this.releases.values()]
      .filter((release) => release.appName === appName)
      .sort((a, b) => {
        const dt = a.createdAt.getTime() - b.createdAt.getTime();
        if (dt !== 0) return sign * dt;
        return sign * ((this.releaseSeqs.get(a.id) ?? 0) - (this.releaseSeqs.get(b.id) ?? 0));
      });
  }

  async listReleases(appName: string) {
    // 按 (createdAt, seq) 排列,与 PostgreSQL 的 ORDER BY created_at, seq 严格一致
    return this.orderedReleases(appName, "asc").map(copy);
  }

  async listReleaseSummaries(appName: string, limit?: number) {
    if (limit !== undefined) {
      if (!Number.isFinite(limit) || limit < 1) return [];
      limit = Math.floor(limit);
    }
    const matched = this.orderedReleases(appName, "desc");
    const sliced = limit !== undefined ? matched.slice(0, limit) : matched;
    return sliced.map((release) => {
      const cloned = copy(release);
      if (cloned.error) delete cloned.error.logs;
      return cloned;
    });
  }

  async getActiveHealthchecks(appName: string) {
    const paths = new Set<string>();
    let tookLive = false;
    for (const r of this.orderedReleases(appName, "desc")) {
      if (r.state === "LIVE") {
        if (!tookLive) {
          paths.add(r.manifest.healthcheck);
          tookLive = true;
        }
      } else if (!isTerminal(r.state)) {
        paths.add(r.manifest.healthcheck);
      }
    }
    return [...paths];
  }

  async saveRelease(release: ReleaseRecord) {
    await this.withLock(`app:${release.appName}`, async () => {
      if (!isTerminal(release.state)) {
        for (const existing of this.releases.values()) {
          if (existing.appName === release.appName && existing.id !== release.id && !isTerminal(existing.state)) {
            throw new Error(`应用 ${release.appName} 已有未结束的发布单`);
          }
        }
      }
      if (!this.releaseSeqs.has(release.id)) this.releaseSeqs.set(release.id, ++this.releaseSeq);
      this.releases.set(release.id, copy(release));
    });
    this.emit({ kind: "release", appName: release.appName });
  }

  async startRelease(
    release: ReleaseRecord,
    options: { maxActiveByOwner?: number; expectedLiveVersion?: string } = {},
  ): Promise<StartReleaseResult> {
    const result = await this.withLock(`owner:${release.ownerId}`, () =>
      this.withLock(`app:${release.appName}`, async (): Promise<StartReleaseResult> => {
        const current = this.apps.get(release.appName);
        if (!current) return { ok: false, reason: "not_found" };
        if (current.ownerId !== release.ownerId) return { ok: false, reason: "forbidden_owner" };
        if (current.disabled) return { ok: false, reason: "disabled" };
        if (options.expectedLiveVersion !== undefined) {
          if (current.unpublishedAt || !current.liveVersion) return { ok: false, reason: "not_live" };
          if (current.liveVersion !== options.expectedLiveVersion) return { ok: false, reason: "stale_live" };
        }
        for (const existing of this.releases.values()) {
          if (existing.appName === release.appName && !isTerminal(existing.state)) {
            return { ok: false, reason: "in_progress" };
          }
        }
        let revived = false;
        if (current.unpublishedAt !== undefined && options.expectedLiveVersion === undefined) {
          if (options.maxActiveByOwner !== undefined) {
            const active = [...this.apps.values()].filter((a) => a.ownerId === current.ownerId && !a.unpublishedAt).length;
            if (active >= options.maxActiveByOwner) return { ok: false, reason: "quota_exceeded" };
          }
          current.unpublishedAt = undefined;
          revived = true;
        }
        if (!this.releaseSeqs.has(release.id)) this.releaseSeqs.set(release.id, ++this.releaseSeq);
        this.releases.set(release.id, copy(release));
        return { ok: true, app: copy(current), revived };
      }),
    );
    if (result.ok) {
      if (result.revived) this.emit({ kind: "app", appName: release.appName, host: result.app.host });
      this.emit({ kind: "release", appName: release.appName });
    }
    return result;
  }

  async listUnfinishedReleases() {
    return [...this.releases.values()].filter((release) => !isTerminal(release.state)).map(copy);
  }

  async saveUpload(ticket: UploadTicket) {
    this.uploads.set(ticket.tokenHash, copy(ticket));
  }

  async getUploadByTokenHash(tokenHash: string) {
    return copy(this.uploads.get(tokenHash));
  }

  async getUpload(appName: string, version: string) {
    return copy([...this.uploads.values()].find((t) => t.appName === appName && t.version === version));
  }

  async claimUpload(tokenHash: string, receivedAt: Date, manifest: Manifest) {
    const ticket = this.uploads.get(tokenHash);
    if (!ticket || ticket.receivedAt) return false;
    ticket.receivedAt = receivedAt;
    ticket.manifest = copy(manifest);
    return true;
  }

  async deleteExpiredUploads(now: Date) {
    let deleted = 0;
    for (const [hash, ticket] of this.uploads) {
      if (!ticket.receivedAt && ticket.expiresAt <= now) {
        this.uploads.delete(hash);
        deleted++;
      }
    }
    return deleted;
  }

  async createConfirmation(record: ConfirmationRecord, now: Date) {
    return this.withLock(`app:${record.appName}`, async () => {
      if (!this.apps.has(record.appName)) throw new Error(`应用 ${record.appName} 不存在`);
      const key = confirmationKey(record);
      const pending = [...this.confirmations.values()].find(
        (c) => c.appName === record.appName && c.state === "pending" && c.expiresAt > now && confirmationKey(c) === key,
      );
      if (pending) return { confirmation: copy(pending), created: false };
      this.confirmations.set(record.id, copy(record));
      return { confirmation: copy(record), created: true };
    });
  }

  async getConfirmation(id: string) {
    return copy(this.confirmations.get(id));
  }

  async getConfirmationByRelease(releaseId: string) {
    return copy([...this.confirmations.values()].find((c) => c.sourceReleaseId === releaseId));
  }

  async decideConfirmation(id: string, state: "executing" | "rejected", at: Date) {
    const current = this.confirmations.get(id);
    if (!current || current.state !== "pending" || current.expiresAt <= at) return undefined;
    current.state = state;
    current.decidedAt = new Date(at);
    return copy(current);
  }

  async finishConfirmation(id: string, state: "done" | "failed", result: ConfirmationResult) {
    const current = this.confirmations.get(id);
    if (!current || current.state !== "executing") return;
    current.state = state;
    current.result = copy(result);
  }

  async failInterruptedConfirmations(message: string) {
    let count = 0;
    for (const c of this.confirmations.values()) {
      if (c.state !== "executing") continue;
      c.state = "failed";
      c.result = { message };
      count++;
    }
    return count;
  }

  async listSecrets(appName: string) {
    return [...this.secrets.values()]
      .filter((s) => s.appName === appName)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map(copy);
  }

  async saveSecret(secret: SecretRecord, limit: number) {
    if (!this.apps.has(secret.appName)) throw new Error(`应用 ${secret.appName} 不存在`);
    const key = secretKey(secret.appName, secret.name);
    const count = [...this.secrets.values()].filter((s) => s.appName === secret.appName).length;
    if (!this.secrets.has(key) && count >= limit) return false;
    this.secrets.set(key, copy(secret));
    return true;
  }

  async deleteSecret(appName: string, name: string) {
    return this.secrets.delete(secretKey(appName, name));
  }
}

function secretKey(appName: string, name: string): string {
  return `${appName}\u0000${name}`;
}

function copy<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}
