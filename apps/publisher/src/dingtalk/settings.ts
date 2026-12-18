import { createHash } from "node:crypto";
import { DingTalkContacts, type ConnectionCheck, type ContactsSource, type WorkNoticeSender } from "../adapters/dingtalk-contacts";
import type { AuditLog } from "../audit/log";
import { UserError } from "../errors";
import type { MergeReport } from "../org/dingtalk";
import type { DingTalkSync } from "../org/dingtalk-sync";
import type { Organization } from "../org/service";
import type { SecretBox } from "../secrets";
import { DEFAULT_PUSH_KINDS, NOTICE_KINDS, type NoticeKind } from "../notify/store";
import type { DingTalkSettingsRecord, DingTalkSettingsStore } from "./store";

/**
 * 钉钉配置(任务 3.10):管理员在控制台“钉钉”页填写凭据、测试连接、预览同步,确认后再开启同步。
 *
 * - 页面上保存过凭据就以页面为准;没有时用环境变量 DINGTALK_APP_KEY、DINGTALK_APP_SECRET(已有部署不受影响,一直开着)。
 * - Client Secret 用 SECRETS_KEY 加密存库,保存后不再返回。
 * - 换凭据后同步回到“未开启”,要重新预览;预览只读钉钉、算一遍合并结果,不写库。
 *   开启要求 24 小时内对当前凭据预览过且数据没有问题:换成别的企业的凭据可能让所有人离职,先看清楚再开。
 */

export interface DingTalkEnvConfig {
  appKey?: string;
  appSecret?: string;
  syncMinutes: number;
  /** 用环境变量里的凭据时,发工作通知用的 AgentId */
  agentId?: string;
}

export interface DingTalkSettingsOptions {
  store: DingTalkSettingsStore;
  /** 没有时(用数据库却没设 SECRETS_KEY)不能在页面上保存凭据 */
  box?: SecretBox;
  env: DingTalkEnvConfig;
  organization: Pick<Organization, "previewContacts">;
  sync: Pick<DingTalkSync, "run" | "reset" | "cancel">;
  audit: AuditLog;
  /** 创建钉钉客户端;测试时换成假的 */
  client?: (credentials: { appKey: string; appSecret: string }) => ContactsSource & WorkNoticeSender & { check(): Promise<ConnectionCheck> };
  apiUrl?: string;
  tokenUrl?: string;
  now?: () => Date;
}

export const MIN_SYNC_MINUTES = 5;
export const MAX_SYNC_MINUTES = 24 * 60;
/** 预览多久内有效 */
export const PREVIEW_TTL_MS = 24 * 3600_000;
const MAX_KEY = 200;
const MAX_SECRET = 500;
/** 钉钉应用的 AgentId 是一串数字 */
const AGENT_ID = /^\d{1,20}$/;
/** 预览结果每类最多列出的名称 */
const MAX_NAMES = 200;
/** 加密 Client Secret 时的附加认证数据(SecretBox 按“应用名 + 密钥名”认证) */
const SECRET_SCOPE = ["__ferry__", "DINGTALK_APP_SECRET"] as const;

export interface DingTalkSettingsView {
  /** page:用页面上保存的凭据;env:用环境变量;none:没有配置 */
  mode: "page" | "env" | "none";
  appKey: string | null;
  /** 同步是否开着 */
  enabled: boolean;
  syncMinutes: number;
  /** 发工作通知用的 AgentId;没有时不推送 */
  agentId: string | null;
  /** 推送到钉钉的通知类型 */
  pushKinds: NoticeKind[];
  /** 能否在页面上保存凭据(要 SECRETS_KEY) */
  canSave: boolean;
  /** 环境变量里有凭据:页面上清除配置后会改用它 */
  envConfigured: boolean;
  /** 当前凭据最近一次预览的时间;没预览过或已过期、换过凭据时为 null */
  previewedAt: string | null;
  updatedAt: string | null;
}

export type ConnectionResult = ({ ok: true } & ConnectionCheck) | { ok: false; error: string };

export interface PreviewItem {
  id: string;
  name: string;
}

export type PreviewResult =
  | {
      ok: true;
      departments: number;
      active: number;
      /** 各类变化的名单,每类最多 MAX_NAMES 个;count 是总数 */
      lists: Record<PreviewListKey, { count: number; items: PreviewItem[] }>;
      renamedLinks: { id: string; from: string; to: string }[];
      /** 现在能不能开启同步 */
      canEnable: boolean;
    }
  | { ok: false; problems: string[] };

type PreviewListKey =
  | "joined"
  | "linkedUsers"
  | "unmatchedUsers"
  | "missingOnce"
  | "departed"
  | "returned"
  | "keptFixedAdmins"
  | "loginConflicts"
  | "createdDepartments"
  | "linkedDepartments"
  | "removedDepartments"
  | "releasedDepartments"
  | "unmatchedDepartments";

const LIST_KEYS: PreviewListKey[] = [
  "joined",
  "linkedUsers",
  "unmatchedUsers",
  "missingOnce",
  "departed",
  "returned",
  "keptFixedAdmins",
  "loginConflicts",
  "createdDepartments",
  "linkedDepartments",
  "removedDepartments",
  "releasedDepartments",
  "unmatchedDepartments",
];

export class DingTalkSettings {
  private record: DingTalkSettingsRecord | undefined;
  private cached: { key: string; client: ReturnType<NonNullable<DingTalkSettingsOptions["client"]>> } | undefined;
  private readonly now: () => Date;

  constructor(private readonly options: DingTalkSettingsOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** 启动时调用:读出页面上保存的配置 */
  async init(): Promise<void> {
    this.record = await this.options.store.get();
  }

  private get envConfigured(): boolean {
    return !!(this.options.env.appKey?.trim() && this.options.env.appSecret?.trim());
  }

  mode(): DingTalkSettingsView["mode"] {
    if (this.record) return "page";
    return this.envConfigured ? "env" : "none";
  }

  /** 配置了凭据(不论同步开没开):从钉钉来的人员和部门在控制台上只读 */
  configured(): boolean {
    return this.mode() !== "none";
  }

  /** 定时同步和“立即同步”是否可用 */
  syncEnabled(): boolean {
    const mode = this.mode();
    return mode === "env" || (mode === "page" && this.record!.enabled);
  }

  syncMinutes(): number {
    return this.record?.syncMinutes ?? this.options.env.syncMinutes;
  }

  /**
   * 当前凭据对应的通讯录来源;没配置时为 undefined。解不开保存的 Secret 时抛出错误:
   * 同步任务按失败处理并告警,不能悄悄停掉(离职就没人处理了)
   */
  source(): ContactsSource | undefined {
    const credentials = this.credentials();
    return credentials && this.clientFor(credentials);
  }

  view(): DingTalkSettingsView {
    const mode = this.mode();
    const appKey = mode === "page" ? this.record!.appKey : mode === "env" ? this.options.env.appKey!.trim() : null;
    return {
      mode,
      appKey,
      enabled: this.syncEnabled(),
      syncMinutes: this.syncMinutes(),
      agentId: this.agentId() ?? null,
      pushKinds: [...this.pushKinds()],
      canSave: !!this.options.box,
      envConfigured: this.envConfigured,
      previewedAt: this.previewValid() ? this.record!.previewedAt!.toISOString() : null,
      updatedAt: this.record?.updatedAt.toISOString() ?? null,
    };
  }

  /** 保存凭据(新填或替换)。保存后同步回到“未开启”,要重新预览才能开启 */
  async saveCredentials(actorId: string, input: { appKey: string; appSecret: string }): Promise<void> {
    const box = this.options.box;
    if (!box) throw new UserError("invalid_input", "服务没有设置 SECRETS_KEY,不能在页面上保存钉钉凭据(要先在服务配置里设置)");
    const appKey = input.appKey.trim();
    const appSecret = input.appSecret.trim();
    if (!appKey || !appSecret) throw new UserError("invalid_input", "Client ID 和 Client Secret 都要填");
    if (appKey.length > MAX_KEY || appSecret.length > MAX_SECRET || /\s/.test(appKey + appSecret)) {
      throw new UserError("invalid_input", "Client ID 或 Client Secret 格式不对(不能有空格,长度不超过 500)");
    }
    const previous = this.record;
    const record: DingTalkSettingsRecord = {
      appKey,
      appSecret: box.encrypt(SECRET_SCOPE[0], SECRET_SCOPE[1], appSecret),
      credentialsVersion: (previous?.credentialsVersion ?? 0) + 1,
      enabled: false,
      syncMinutes: previous?.syncMinutes ?? this.options.env.syncMinutes,
      // AgentId 属于某个钉钉应用:换成别的应用的凭据时不再沿用
      ...(previous?.agentId && previous.appKey === appKey ? { agentId: previous.agentId } : {}),
      // 推送哪些类型和用哪个钉钉应用无关,照常沿用
      ...(previous?.pushKinds ? { pushKinds: previous.pushKinds } : {}),
      updatedAt: this.now(),
    };
    await this.options.store.save(record);
    this.record = record;
    this.options.sync.reset();
    await this.options.audit.record(actorId, "dingtalk.config", undefined, {
      change: "credentials",
      appKey,
      ...(previous ? { fromAppKey: previous.appKey } : {}),
      ...(previous?.enabled ? { paused: true } : {}),
    });
  }

  /** 测试连接:用传入的凭据(还没保存时),或者当前的凭据。不抛错,失败时返回原因 */
  async test(input?: { appKey: string; appSecret: string }): Promise<ConnectionResult> {
    let credentials: { appKey: string; appSecret: string } | undefined;
    try {
      credentials = input?.appKey.trim() && input.appSecret.trim() ? { appKey: input.appKey.trim(), appSecret: input.appSecret.trim() } : this.credentials();
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
    if (!credentials) return { ok: false, error: "还没有配置钉钉应用凭据" };
    try {
      const client = input ? this.newClient(credentials) : this.clientFor(credentials);
      return { ok: true, ...(await client.check()) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * 预览同步:从钉钉取完整的通讯录,和现有数据合并算一遍,不写库。
   * 数据没有问题时记下“当前凭据已预览”,24 小时内可以开启同步
   */
  async preview(): Promise<PreviewResult> {
    let credentials;
    try {
      credentials = this.credentials();
    } catch (err) {
      throw new UserError("invalid_input", (err as Error).message);
    }
    if (!credentials) throw new UserError("invalid_input", "还没有配置钉钉应用凭据");
    // 取数可能要几十秒;期间换了凭据的话,这次预览不算数
    const version = this.record?.credentialsVersion;
    let contacts;
    try {
      contacts = await this.clientFor(credentials).fetch();
    } catch (err) {
      return { ok: false, problems: [`没有取到钉钉通讯录:${(err as Error).message}`] };
    }
    const { result, names } = await this.options.organization.previewContacts(contacts);
    if (!result.ok) return { ok: false, problems: result.problems };
    if (this.record && version !== undefined && this.record.credentialsVersion === version) {
      const record = { ...this.record, previewedVersion: version, previewedAt: this.now() };
      await this.options.store.save(record);
      this.record = record;
    }
    const stillCurrent = this.mode() === "page" && this.record!.credentialsVersion === version;
    return summarize(result.report, names, stillCurrent && !this.record!.enabled);
  }

  /** 开启同步(只对页面上保存的凭据):要求 24 小时内对当前凭据预览过。开启后立即同步一次 */
  async enable(actorId: string): Promise<void> {
    const record = this.pageRecord();
    if (record.enabled) return;
    if (!this.previewValid()) throw new UserError("invalid_input", "要先预览同步,确认结果没问题再开启(预览 24 小时内有效,换凭据后要重新预览)");
    await this.update(actorId, { enabled: true }, { change: "enable" });
    void this.options.sync.run();
  }

  /** 暂停同步:人员和部门保持现状,从钉钉来的仍然只读;24 小时内恢复不用重新预览,过了要重新预览 */
  async pause(actorId: string): Promise<void> {
    const record = this.pageRecord();
    if (!record.enabled) return;
    // 凭据没变,暂停后 24 小时内恢复不要求重新预览
    await this.update(actorId, { enabled: false, previewedVersion: record.credentialsVersion, previewedAt: this.now() }, { change: "pause" });
    // 正在跑的那次也作废:暂停后不应该再有改动
    this.options.sync.cancel();
  }

  async setSyncMinutes(actorId: string, minutes: number): Promise<void> {
    const record = this.pageRecord();
    if (!Number.isInteger(minutes) || minutes < MIN_SYNC_MINUTES || minutes > MAX_SYNC_MINUTES) {
      throw new UserError("invalid_input", `同步周期要在 ${MIN_SYNC_MINUTES} 到 ${MAX_SYNC_MINUTES} 分钟之间`);
    }
    if (record.syncMinutes === minutes) return;
    await this.update(actorId, { syncMinutes: minutes }, { change: "interval", syncMinutes: minutes, fromSyncMinutes: record.syncMinutes });
  }

  /** 发工作通知用的 AgentId:页面上填的,没有时用环境变量 DINGTALK_AGENT_ID(只在用环境变量里的凭据时) */
  agentId(): string | undefined {
    const mode = this.mode();
    if (mode === "page") return this.record!.agentId;
    if (mode === "env") return this.options.env.agentId?.trim() || undefined;
    return undefined;
  }

  /** 填写或清空(空字符串)AgentId;清空后不再推送 */
  async setAgentId(actorId: string, value: string): Promise<void> {
    const record = this.pageRecord();
    const agentId = value.trim();
    if (agentId && !AGENT_ID.test(agentId)) throw new UserError("invalid_input", "AgentId 是一串数字,在钉钉开发者后台的应用详情页可以看到");
    if ((record.agentId ?? "") === agentId) return;
    const patch: Partial<DingTalkSettingsRecord> = { agentId: agentId || undefined };
    await this.update(actorId, patch, { change: "agent", ...(agentId ? { agentId } : {}) });
  }

  /** 推送到钉钉的通知类型:页面上选的,没选过时用默认的 */
  pushKinds(): readonly NoticeKind[] {
    const saved = this.record?.pushKinds;
    if (!saved) return DEFAULT_PUSH_KINDS;
    return NOTICE_KINDS.filter((k) => saved.includes(k));
  }

  /** 选择推送哪些类型;可以一个都不选(只在控制台里看) */
  async setPushKinds(actorId: string, kinds: readonly string[]): Promise<void> {
    const record = this.pageRecord();
    const unknown = kinds.filter((k) => !(NOTICE_KINDS as readonly string[]).includes(k));
    if (unknown.length > 0) throw new UserError("invalid_input", `没有这种通知类型:${unknown.join("、")}`);
    const next = NOTICE_KINDS.filter((k) => kinds.includes(k));
    const current = this.pushKinds();
    if (next.length === current.length && next.every((k) => current.includes(k))) return;
    await this.update(actorId, { pushKinds: next }, {
      change: "push",
      added: next.filter((k) => !current.includes(k)),
      removed: current.filter((k) => !next.includes(k)),
    });
  }

  /**
   * 推送工作通知用的发送方法;没配凭据或没填 AgentId 时为 undefined。
   * 每次发送前现取,控制台上改了配置马上生效
   */
  messenger(): { send(userIds: readonly string[], content: string): Promise<void> } | undefined {
    const agentId = this.agentId();
    if (!agentId || this.mode() === "none") return undefined;
    return {
      send: async (userIds, content) => {
        const credentials = this.credentials();
        if (!credentials) return;
        await this.clientFor(credentials).sendWorkNotice(agentId, userIds, content);
      },
    };
  }

  /** 给自己发一条测试通知,确认 AgentId 和“工作通知”权限都对 */
  async testNotice(dingtalkUserId: string | undefined): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!dingtalkUserId) return { ok: false, error: "你的账号不是从钉钉同步来的,收不到钉钉通知" };
    const messenger = this.messenger();
    if (!messenger) return { ok: false, error: "还没有填 AgentId" };
    try {
      await messenger.send([dingtalkUserId], `【Ferry】这是一条测试通知:钉钉推送已接通(${shortTime(this.now())})`);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * 清除页面上的配置。之后有环境变量里的凭据就用它(并且一直开着),没有就不再同步;
   * 已经从钉钉来的人员和部门保留,控制台上又能改了
   */
  async clear(actorId: string): Promise<void> {
    const record = this.pageRecord();
    await this.options.store.clear();
    this.record = undefined;
    this.options.sync.reset();
    await this.options.audit.record(actorId, "dingtalk.config", undefined, { change: "clear", appKey: record.appKey, fallbackToEnv: this.envConfigured });
  }

  private async update(actorId: string, patch: Partial<DingTalkSettingsRecord>, detail: Record<string, unknown>): Promise<void> {
    const record = { ...this.pageRecord(), ...patch, updatedAt: this.now() };
    await this.options.store.save(record);
    this.record = record;
    await this.options.audit.record(actorId, "dingtalk.config", undefined, { ...detail, appKey: record.appKey });
  }

  private pageRecord(): DingTalkSettingsRecord {
    if (!this.record) {
      throw new UserError(
        "invalid_input",
        this.envConfigured ? "现在用的是服务配置(.env)里的凭据,先在页面上保存凭据才能在这里开关同步" : "还没有配置钉钉应用凭据",
      );
    }
    return this.record;
  }

  private previewValid(): boolean {
    const r = this.record;
    return !!(r?.previewedAt && r.previewedVersion === r.credentialsVersion && this.now().getTime() - r.previewedAt.getTime() < PREVIEW_TTL_MS);
  }

  private credentials(): { appKey: string; appSecret: string } | undefined {
    const mode = this.mode();
    if (mode === "env") return { appKey: this.options.env.appKey!.trim(), appSecret: this.options.env.appSecret!.trim() };
    if (mode !== "page") return undefined;
    const box = this.options.box;
    if (!box) throw new Error("服务没有设置 SECRETS_KEY,解不开页面上保存的钉钉凭据");
    try {
      return { appKey: this.record!.appKey, appSecret: box.decrypt(SECRET_SCOPE[0], SECRET_SCOPE[1], this.record!.appSecret) };
    } catch {
      throw new Error("解不开页面上保存的钉钉 Client Secret(SECRETS_KEY 可能被改过),请到控制台“钉钉”页重新填写");
    }
  }

  /** 同一套凭据复用一个客户端(accessToken 有缓存) */
  private clientFor(credentials: { appKey: string; appSecret: string }) {
    const key = createHash("sha256").update(`${credentials.appKey}\n${credentials.appSecret}`).digest("hex");
    if (this.cached?.key !== key) this.cached = { key, client: this.newClient(credentials) };
    return this.cached.client;
  }

  private newClient(credentials: { appKey: string; appSecret: string }) {
    return (
      this.options.client?.(credentials) ??
      new DingTalkContacts({ ...credentials, apiUrl: this.options.apiUrl, tokenUrl: this.options.tokenUrl })
    );
  }
}

/** 北京时间“12-18 09:30”:推送内容带上时间,钉钉对同一人同样的内容一天只送一条 */
export function shortTime(at: Date): string {
  const t = new Date(at.getTime() + 8 * 3600_000).toISOString();
  return `${t.slice(5, 10)} ${t.slice(11, 16)}`;
}

function summarize(report: MergeReport, names: Record<string, string>, canEnable: boolean): PreviewResult {
  const lists = {} as Record<PreviewListKey, { count: number; items: PreviewItem[] }>;
  for (const key of LIST_KEYS) {
    const ids = report[key];
    lists[key] = { count: ids.length, items: ids.slice(0, MAX_NAMES).map((id) => ({ id, name: names[id] ?? id })) };
  }
  return { ok: true, departments: report.departments, active: report.active, lists, renamedLinks: report.renamedLinks.slice(0, MAX_NAMES), canEnable };
}
