import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Directory } from "../adapters/types";
import { memoryAuditLog, type AuditLog } from "../audit/log";
import { UserError } from "../errors";
import { normalizeMobile } from "../org/snapshot";
import { CALLBACK_NOT_ALLOWED, canonicalCallback, checkCallbackInput, type AgentCallback } from "./callbacks";
import {
  burnPasswordCheck,
  checkNewPassword,
  generateInitialPassword,
  hashPassword,
  MAX_PASSWORD_LENGTH,
  verifyPassword,
} from "./password";
import type { SecretBox } from "../secrets";
import type { AuthStore, InitialPasswordRecord, PasswordRecord, PersonalToken } from "./store";

export interface AuthConfig {
  /** 同一个账号连续输错几次后锁定 */
  maxFailures: number;
  /** 锁定多久;这段时间里密码对了也不能登录 */
  lockMs: number;
  /** 用初始密码登录后拿到的改密码票据多久内有效 */
  changeTicketTtlMs: number;
  sessionTtlMs: number;
  /** 令牌最近使用时间多久更新一次,避免每个请求都写库 */
  tokenTouchIntervalMs: number;
  /** MCP 浏览器授权:授权码、访问令牌、刷新令牌的有效期。刷新令牌每用一次换新的,有效期重新算 */
  oauthCodeTtlMs: number;
  oauthAccessTtlMs: number;
  oauthRefreshTtlMs: number;
  /**
   * 换过新令牌的刷新令牌,这段时间内再被用不算泄露,照常换一对新的:续期的响应在网络上丢了、客户端拿旧的重试,
   * 或者同一个客户端的两个进程同时续期,都会这样。超过这段时间再用才作废整条授权
   */
  oauthRefreshReuseGraceMs: number;
  now: () => Date;
}

export const DEFAULT_AUTH_CONFIG: AuthConfig = {
  maxFailures: 5,
  lockMs: 15 * 60_000,
  changeTicketTtlMs: 10 * 60_000,
  sessionTtlMs: 7 * 24 * 3600_000,
  tokenTouchIntervalMs: 5 * 60_000,
  oauthCodeTtlMs: 60_000,
  oauthAccessTtlMs: 3600_000,
  oauthRefreshTtlMs: 30 * 24 * 3600_000,
  oauthRefreshReuseGraceMs: 30_000,
  now: () => new Date(),
};

/** 个人令牌的前缀,方便密钥扫描工具认出来 */
export const TOKEN_PREFIX = "fry_";
/** MCP 浏览器授权的访问令牌、刷新令牌的前缀 */
export const OAUTH_ACCESS_PREFIX = "fra_";
export const OAUTH_REFRESH_PREFIX = "frr_";

/** 授权码里记下的授权请求 */
export interface OAuthCodeRequest {
  userId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  redirectUriGiven: boolean;
  codeChallenge: string;
}

/** 换到的令牌,原样交给 agent */
export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  /** 访问令牌还有多少秒过期 */
  expiresIn: number;
}

/** 换令牌失败的原因,对应 OAuth 的 invalid_grant */
export class OAuthGrantError extends Error {}

export interface TokenView {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt?: string;
  revoked: boolean;
}

/** 登录结果:普通密码直接登录;初始密码只给一张改密码票据,改完才登录 */
export type LoginResult =
  | { kind: "session"; sessionToken: string; expiresAt: Date }
  | { kind: "must_change"; ticket: string };

/**
 * 管理员人员页上一个人的密码状态:none 没有自己的密码(开了统一初始密码时,非管理员用它首次登录),
 * initial 管理员给的专属初始密码还没改,set 已设置自己的密码
 */
export type PasswordStatus = "none" | "initial" | "set";

/** 统一初始密码:加密明文用的 SecretBox,以及谁不能用它(管理员) */
export interface InitialPasswordOptions {
  box: SecretBox;
  isAdmin: (userId: string) => Promise<boolean>;
}

/**
 * 系统初始化时的统一初始密码,方便管理员通知员工。管理员在人员页“换一个”时仍随机生成。
 * 首次登录后必须改成自己的密码,且不能和它一样
 */
export const DEFAULT_INITIAL_PASSWORD = "Aa888888";

/** 统一初始密码明文加密时的作用域(和应用密钥分开) */
const INITIAL_SCOPE = ["__ferry__", "INITIAL_PASSWORD"] as const;

/** 管理员在人员页上重置密码的结果:回到统一初始密码,或者是一个专属初始密码(只显示这一次) */
export type ResetResult = { kind: "initial" } | { kind: "password"; password: string };

/** 所有登录失败都用这一句:不透露账号是否存在、是否被锁定、是否已离职。次数和时长按配置写 */
function loginFailedMessage(config: AuthConfig): string {
  const minutes = Math.round(config.lockMs / 60_000);
  return `账号或密码不正确。连续输错 ${config.maxFailures} 次要等 ${minutes} 分钟再试;忘记密码请找平台管理员重置`;
}

/**
 * 手机号 + 密码登录,以及个人令牌。
 *
 * - 一期没有渠道给本人发验证码,所以用密码登录。没有自己密码的员工用统一初始密码首次登录(Ferry 自动生成,
 *   管理员在人员页查看并告诉大家);平台管理员不能用统一初始密码,由另一位管理员生成专属初始密码或用命令行设置。
 *   用初始密码(统一的或专属的)登录后必须先改成自己的密码:这时只拿到一张一次性的改密码票据,不签发登录会话,
 *   控制台、访问员工应用、个人令牌在改密码之前都用不了。
 *   已知的限制:统一初始密码大家都知道,还没改密码的人,别人知道他的手机号就能抢先登录、设成自己的密码。
 *   所以要提醒员工尽快登录改密码;发现被抢先时,管理员重置这个人的密码即可。
 * - 账号不存在、密码错误、已锁定、已离职,返回一样的错误,账号不存在时也算一次哈希,登录页不能用来探测谁是员工。
 *   输错次数按人计(手机号和工号算同一个人;已登录改密码时输错当前密码也算),不存在的账号按输入的账号计,同样会锁定。
 *   已知的限制:知道同事手机号的人可以故意输错,让对方 15 分钟内登录不了。
 * - 密码只存 scrypt 哈希;登录会话和个人令牌只存 SHA-256 哈希。
 * - 每次用登录会话或令牌时都检查本人是否在职,离职后立即失效。
 * - 管理员重置密码或本人修改密码时,作废这个人的全部登录会话,并通过密码代数(sessionEpoch)使所有员工应用的网关 cookie 即时失效;
 *   个人令牌不受影响(忘记密码不该让 agent 停掉)。
 */
export class AuthService {
  private readonly config: AuthConfig;
  /**
   * 输错次数:找得到人时按人计(user:<ID>),找不到时按规范化后的输入计。只有一个 Ferry 实例,放在内存里;重启后清零。
   * 超过锁定时长没再输错的、锁定已经过了的,定期清掉,免得被大量随机账号撑大
   */
  private readonly failures = new Map<string, { count: number; lockedUntil?: number; lastAt: number }>();
  private lastSweep = 0;
  /**
   * 改密码票据(只存哈希),短时间有效、只能用一次;重启后作废,重新登录一次即可。
   * issuedFor 是签发时的密码哈希:密码在这之后变过(被重置、已经改过、统一初始密码换了),票据就不能再用。
   * shared 表示是用统一初始密码登录的
   */
  private readonly changeTickets = new Map<string, { userId: string; expiresAt: number; issuedFor: string; shared: boolean }>();
  /**
   * 每个在用密码对应的网关会话代数(常驻内存,/authz O(1) 校验不查库):
   * 只有已设置正式密码(mustChange=false)的人才有值;改密码、重置为初始密码、离职删密码时同步更新或清除。
   */
  private epochsLoaded = false;
  private hydratingEpochs?: Promise<void>;
  private readonly passwordEpochs = new Map<string, string>();
  private epochGen = 0;

  constructor(
    private readonly store: AuthStore,
    private readonly directory: Directory,
    config: Partial<AuthConfig> = {},
    /** 审计日志,记录密码和令牌的变化;不传时记在内存里(只有测试可以不传) */
    private readonly audit: AuditLog = memoryAuditLog(),
    /** 不传时没有统一初始密码,没有密码的人登录不了(测试用) */
    private readonly initial?: InitialPasswordOptions,
  ) {
    this.config = { ...DEFAULT_AUTH_CONFIG, ...config };
  }

  /** 启动时调用:还没有统一初始密码就设为 DEFAULT_INITIAL_PASSWORD;已有的不改 */
  async initInitialPassword(): Promise<void> {
    if (!this.initial || (await this.store.getInitialPassword())) return;
    await this.store.createInitialPassword(await this.newInitialRecord(DEFAULT_INITIAL_PASSWORD, undefined));
  }

  /** 人员页上显示的统一初始密码;没开时返回 undefined */
  async viewInitialPassword(): Promise<{ password: string; updatedAt: Date } | undefined> {
    if (!this.initial) return undefined;
    const record = await this.store.getInitialPassword();
    if (!record) return undefined;
    let password: string;
    try {
      password = this.initial.box.decrypt(...INITIAL_SCOPE, record.secret);
    } catch {
      // SECRETS_KEY 换过:哈希还能校验,但明文解不开了,只能换一个新的
      throw new UserError("invalid_input", "统一初始密码解不开(SECRETS_KEY 可能换过),请点“换一个”重新生成");
    }
    return { password, updatedAt: record.updatedAt };
  }

  /**
   * 换一个统一初始密码:旧的立即不能用(用旧的拿到、还没用掉的改密码票据也作废);已经改过密码的人不受影响
   */
  async rotateInitialPassword(actorId: string): Promise<{ password: string; updatedAt: Date }> {
    if (!this.initial) throw new UserError("not_found", "没有开启统一初始密码");
    const password = generateInitialPassword();
    const record = await this.newInitialRecord(password, actorId);
    await this.store.saveInitialPassword(record);
    for (const [hash, entry] of this.changeTickets) if (entry.shared) this.changeTickets.delete(hash);
    await this.audit.record(actorId, "password.initial", undefined, {});
    return { password, updatedAt: record.updatedAt };
  }

  /** 这个人没有自己的密码时能不能用统一初始密码登录(开了统一初始密码、不是管理员) */
  async usesInitialPassword(userId: string): Promise<boolean> {
    return !!this.initial && !(await this.initial.isAdmin(userId));
  }

  private async newInitialRecord(password: string, by: string | undefined): Promise<InitialPasswordRecord> {
    if (!this.initial) throw new Error("没有开启统一初始密码");
    return {
      hash: await hashPassword(password),
      secret: this.initial.box.encrypt(...INITIAL_SCOPE, password),
      updatedAt: this.config.now(),
      ...(by ? { updatedBy: by } : {}),
    };
  }

  /**
   * 没有自己密码的人这次登录要校验的统一初始密码哈希;不能用时返回 undefined。
   * 是不是管理员、统一初始密码两样都查,不提前返回:登录时各种账号(管理员、员工、不存在的)查询一样,耗时看不出区别
   */
  private async sharedHashFor(userId: string): Promise<string | undefined> {
    if (!this.initial) return undefined;
    const [admin, record] = await Promise.all([this.initial.isAdmin(userId), this.store.getInitialPassword()]);
    return admin ? undefined : record?.hash;
  }

  /** 用手机号(或工号)和密码登录 */
  async login(account: string, password: string): Promise<LoginResult> {
    const userId = await this.directory.findLogin(account);
    const key = userId ? `user:${userId}` : accountKey(account);
    // 账号不存在时也查一次库(查不到),和账号存在时的耗时一致
    const record = await this.store.getPassword(userId ?? "");
    // 没有自己的密码:用统一初始密码校验(管理员不行)。
    // 不管账号存不存在、有没有密码都查一遍,各种情况的查询一样,不能从耗时看出谁是还没登录过的员工
    const candidate = await this.sharedHashFor(userId ?? "");
    const sharedHash = !record && userId ? candidate : undefined;
    const checkHash = record?.hash ?? sharedHash;
    let ok = false;
    if (checkHash && password.length <= MAX_PASSWORD_LENGTH) ok = await verifyPassword(password, checkHash);
    else await burnPasswordCheck(password);
    if (ok && userId) ok = await this.directory.isActive(userId);

    // 输错次数和锁定在校验完之后才读写,中间没有 await:同时发来的一批请求各自都会计数,
    // 校验期间账号被锁了的话,这次就算密码对了也不放行
    const now = this.config.now().getTime();
    this.sweep(now);
    const locked = this.isLocked(key, now);
    if (!ok || locked || !userId || !checkHash) {
      if (!locked) this.recordFailure(key, now);
      throw new UserError("unauthenticated", loginFailedMessage(this.config));
    }
    this.failures.delete(key);

    if (!record || record.mustChange) {
      const ticket = randomBytes(32).toString("base64url");
      this.changeTickets.set(hashToken(ticket), {
        userId,
        expiresAt: now + this.config.changeTicketTtlMs,
        issuedFor: checkHash,
        shared: !record,
      });
      return { kind: "must_change", ticket };
    }
    return { kind: "session", ...(await this.newSession(userId)) };
  }

  /** 用初始密码登录后,凭票据改成自己的密码,改完签发登录会话 */
  async changeInitialPassword(ticket: string, newPassword: string): Promise<{ sessionToken: string; expiresAt: Date }> {
    const hash = hashToken(ticket);
    const entry = this.changeTickets.get(hash);
    const now = this.config.now().getTime();
    const expired = new UserError("unauthenticated", "改密码的页面已过期,请用初始密码重新登录");
    if (!entry || entry.expiresAt <= now || !(await this.directory.isActive(entry.userId))) {
      this.changeTickets.delete(hash);
      throw expired;
    }
    // 签发之后密码变过(管理员重置了、已经用别的票据改过、统一初始密码换了、被设为管理员):这张票据作废
    const current = await this.store.getPassword(entry.userId);
    const valid = entry.shared
      ? !current && (await this.sharedHashFor(entry.userId)) === entry.issuedFor
      : !!current?.mustChange && current.hash === entry.issuedFor;
    if (!valid) {
      this.changeTickets.delete(hash);
      throw expired;
    }
    checkNewPassword(newPassword);
    if (await verifyPassword(newPassword, entry.issuedFor)) {
      throw new UserError("invalid_input", "新密码不能和初始密码一样");
    }
    // 再确认一次票据还在(校验期间可能已经被同时提交的另一次用掉了)
    if (!this.changeTickets.delete(hash)) throw expired;
    // 统一初始密码:只在这个人还没有密码时写入。两个人同时用统一初始密码登录同一个账号、同时提交时,
    // 后到的那次不能覆盖先到的(否则抢先的人会悄悄换掉本人刚设的密码)
    // 专属初始密码同理:只在密码还是签发票据时的那个初始密码时写入
    const written = await this.setPassword(
      entry.userId,
      newPassword,
      false,
      entry.userId,
      entry.shared ? { onlyIfNone: true } : { onlyIfInitial: entry.issuedFor },
    );
    if (!written) throw expired;
    this.clearTickets(entry.userId);
    await this.audit.record(entry.userId, "password.change", undefined, { initial: true, ...(entry.shared ? { shared: true } : {}) });
    return this.newSession(entry.userId);
  }

  /** 已登录时修改密码:要输入当前密码;改完作废这个人的全部登录会话,签发一个新的 */
  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<{ sessionToken: string; expiresAt: Date }> {
    // 输错当前密码和登录输错算在一起:拿到一个没退出的会话也不能用这里猜密码
    const key = `user:${userId}`;
    const lockedMessage = `输错次数太多,请 ${Math.round(this.config.lockMs / 60_000)} 分钟后再试`;
    if (this.isLocked(key, this.config.now().getTime())) throw new UserError("invalid_input", lockedMessage);
    const record = await this.store.getPassword(userId);
    const ok = !!record && (await verifyPassword(currentPassword, record.hash));
    const now = this.config.now().getTime();
    if (this.isLocked(key, now)) throw new UserError("invalid_input", lockedMessage);
    if (!ok) {
      this.recordFailure(key, now);
      throw new UserError("invalid_input", "当前密码不正确");
    }
    this.failures.delete(key);
    checkNewPassword(newPassword);
    if (newPassword === currentPassword) throw new UserError("invalid_input", "新密码不能和当前密码一样");
    await this.setPassword(userId, newPassword, false, userId);
    this.clearTickets(userId);
    await this.store.deleteSessionsOf(userId);
    await this.audit.record(userId, "password.change", undefined, {});
    return this.newSession(userId);
  }

  /**
   * 标记离职时调用:作废登录会话、改密码票据和全部个人令牌,删掉密码。
   * 离职期间这些本来就过不了在职检查;清掉是为了恢复在职后不会让旧密码、旧电脑上的旧令牌又能用:
   * 恢复后用统一初始密码重新登录、改密码(管理员要另一位管理员生成专属初始密码),本人重新领令牌。返回作废的令牌数
   */
  async endAccess(userId: string): Promise<number> {
    this.clearTickets(userId);
    this.epochGen++;
    await this.store.deleteSessionsOf(userId);
    await this.store.deletePassword(userId);
    this.epochGen++;
    this.passwordEpochs.delete(userId);
    let revoked = 0;
    for (const token of await this.store.listTokens(userId)) {
      if (token.revokedAt) continue;
      token.revokedAt = this.config.now();
      await this.store.saveToken(token);
      revoked++;
    }
    return revoked;
  }

  /**
   * 生成初始密码(管理员在人员页上,或者第一个管理员用命令行)。返回明文,只显示这一次;
   * 这个人原有的登录会话全部作废,下次登录后必须先改密码。actorId 为空表示命令行
   */
  async resetPassword(actorId: string | undefined, userId: string): Promise<string> {
    if (!(await this.directory.isActive(userId))) throw new UserError("not_found", "组织架构里没有这个人,或者已离职");
    const password = generateInitialPassword();
    await this.setPassword(userId, password, true, actorId);
    // 之前用旧的初始密码拿到的改密码票据一起作废(初始密码泄露时,重置就是补救办法)
    this.clearTickets(userId);
    await this.store.deleteSessionsOf(userId);
    const name = await this.directory.nameOf(userId);
    await this.audit.record(actorId, "password.reset", undefined, { userId, ...(name ? { name } : {}), ...(actorId ? {} : { via: "cli" }) });
    return password;
  }

  /**
   * 管理员在人员页上重置密码:能用统一初始密码的人,删掉自己的密码、回到统一初始密码;
   * 管理员(或没开统一初始密码时)生成专属初始密码。都会作废这个人的全部登录会话,下次登录后必须先改密码
   */
  async resetFromConsole(actorId: string, userId: string): Promise<ResetResult> {
    if (!(await this.usesInitialPassword(userId))) return { kind: "password", password: await this.resetPassword(actorId, userId) };
    if (!(await this.directory.isActive(userId))) throw new UserError("not_found", "组织架构里没有这个人,或者已离职");
    this.clearTickets(userId);
    this.epochGen++;
    await this.store.deletePassword(userId);
    this.epochGen++;
    this.passwordEpochs.delete(userId);
    await this.store.deleteSessionsOf(userId);
    const name = await this.directory.nameOf(userId);
    await this.audit.record(actorId, "password.reset", undefined, { userId, ...(name ? { name } : {}), shared: true });
    return { kind: "initial" };
  }

  /**
   * 设置向导第 5 步:第一个管理员在向导页面上自己设置的密码,不是初始密码,登录后不用再改。规则和改密码一样。
   * 这个人原有的登录会话全部作废
   */
  async setPasswordFromSetup(userId: string, password: string): Promise<void> {
    if (!(await this.directory.isActive(userId))) throw new UserError("not_found", "组织架构里没有这个人,或者已离职");
    checkNewPassword(password);
    await this.setPassword(userId, password, false, undefined);
    this.clearTickets(userId);
    await this.store.deleteSessionsOf(userId);
    const name = await this.directory.nameOf(userId);
    await this.audit.record(undefined, "password.change", undefined, { userId, ...(name ? { name } : {}), via: "setup" });
  }

  /** 人员页用:每个人的密码状态 */
  async passwordStatuses(): Promise<Map<string, PasswordStatus>> {
    const statuses = new Map<string, PasswordStatus>();
    for (const p of await this.store.listPasswords()) statuses.set(p.userId, p.mustChange ? "initial" : "set");
    return statuses;
  }

  /**
   * 从存储重新同步全部用户的密码代数(启动后首次访问自动加载;主进程每分钟与组织架构一起重读一次,
   * 使命令行 set-password 重置的密码也在一分钟内让网关 cookie 失效)。
   */
  async reloadPasswordEpochs(): Promise<void> {
    if (this.hydratingEpochs) return this.hydratingEpochs;
    const task = (async () => {
      for (;;) {
        const gen = this.epochGen;
        const records = await this.store.listPasswords();
        if (this.epochGen !== gen) continue;
        const next = new Map<string, string>();
        for (const record of records) {
          const epoch = passwordEpochOf(record);
          if (epoch) next.set(record.userId, epoch);
        }
        this.passwordEpochs.clear();
        for (const [k, v] of next) this.passwordEpochs.set(k, v);
        this.epochsLoaded = true;
        return;
      }
    })().finally(() => {
      if (this.hydratingEpochs === task) this.hydratingEpochs = undefined;
    });
    this.hydratingEpochs = task;
    return task;
  }

  /** 网关用:某人当前的有效密码代数;未设正式密码或处于初始密码待改状态时返回 undefined */
  async sessionEpoch(userId: string): Promise<string | undefined> {
    if (!this.epochsLoaded) await this.reloadPasswordEpochs();
    return this.passwordEpochs.get(userId);
  }

  /** 登录会话对应的人;会话过期、不存在或本人已离职时返回 undefined */
  async sessionUser(sessionToken: string): Promise<string | undefined> {
    const session = await this.store.getSession(hashToken(sessionToken));
    if (!session || session.expiresAt <= this.config.now()) return undefined;
    return (await this.directory.isActive(session.userId)) ? session.userId : undefined;
  }

  private isLocked(key: string, now: number): boolean {
    const failed = this.failures.get(key);
    return failed?.lockedUntil !== undefined && failed.lockedUntil > now;
  }

  /** 记一次输错;锁定已过、或者上次输错已经是锁定时长之前的,从头计 */
  private recordFailure(key: string, now: number): void {
    const failed = this.failures.get(key);
    const fresh = !failed || failed.lockedUntil !== undefined || now - failed.lastAt > this.config.lockMs;
    const count = (fresh ? 0 : failed.count) + 1;
    this.failures.set(key, {
      count,
      lastAt: now,
      lockedUntil: count >= this.config.maxFailures ? now + this.config.lockMs : undefined,
    });
  }

  /** 每分钟最多一次:清掉不再起作用的输错记录和过期的改密码票据 */
  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [key, f] of this.failures) {
      const stale = f.lockedUntil !== undefined ? f.lockedUntil <= now : now - f.lastAt > this.config.lockMs;
      if (stale) this.failures.delete(key);
    }
    for (const [hash, t] of this.changeTickets) if (t.expiresAt <= now) this.changeTickets.delete(hash);
  }

  private clearTickets(userId: string): void {
    for (const [hash, entry] of this.changeTickets) if (entry.userId === userId) this.changeTickets.delete(hash);
  }

  /**
   * 写入密码并更新网关会话代数。onlyIfNone 时这个人已经有密码就不写;onlyIfInitial 时现在的密码不是这个哈希的
   * 初始密码就不写。没写时返回 false
   */
  private async setPassword(
    userId: string,
    password: string,
    mustChange: boolean,
    by: string | undefined,
    options: { onlyIfNone?: boolean; onlyIfInitial?: string } = {},
  ): Promise<boolean> {
    this.epochGen++;
    const record: PasswordRecord = {
      userId,
      hash: await hashPassword(password),
      mustChange,
      updatedAt: this.config.now(),
      updatedBy: by,
    };
    let written = true;
    if (options.onlyIfNone) written = await this.store.createPassword(record);
    else if (options.onlyIfInitial) written = await this.store.replaceInitialPassword(record, options.onlyIfInitial);
    else await this.store.savePassword(record);
    if (!written) {
      this.epochGen++;
      return false;
    }
    this.epochGen++;
    const epoch = passwordEpochOf(record);
    if (epoch) this.passwordEpochs.set(userId, epoch);
    else this.passwordEpochs.delete(userId);
    return true;
  }

  private async newSession(userId: string): Promise<{ sessionToken: string; expiresAt: Date }> {
    const now = this.config.now();
    const sessionToken = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + this.config.sessionTtlMs);
    await this.store.saveSession({ tokenHash: hashToken(sessionToken), userId, createdAt: now, expiresAt });
    return { sessionToken, expiresAt };
  }

  async logout(sessionToken: string): Promise<void> {
    await this.store.deleteSession(hashToken(sessionToken));
  }

  /** 清理已过期的浏览器登录会话、OAuth 授权码和令牌(后台定时调用) */
  async pruneExpiredSessions(): Promise<number> {
    const now = this.config.now();
    return (await this.store.deleteExpiredSessions(now)) + (await this.store.deleteExpiredOAuth(now));
  }

  /** 生成个人令牌,明文只返回这一次 */
  async createToken(userId: string, label: string): Promise<TokenView & { token: string }> {
    const name = label.trim() || "agent";
    if (name.length > 60) throw new UserError("invalid_input", "令牌名称最多 60 个字");
    const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
    const record: PersonalToken = {
      id: randomUUID(),
      tokenHash: hashToken(token),
      userId,
      label: name,
      createdAt: this.config.now(),
    };
    await this.store.saveToken(record);
    await this.audit.record(userId, "token.create", undefined, { tokenId: record.id, label: name });
    return { ...toView(record), token };
  }

  async listTokens(userId: string): Promise<TokenView[]> {
    return (await this.store.listTokens(userId)).map(toView);
  }

  async revokeToken(userId: string, tokenId: string): Promise<void> {
    const token = (await this.store.listTokens(userId)).find((t) => t.id === tokenId);
    if (!token) throw new UserError("not_found", "令牌不存在");
    if (token.revokedAt) return;
    token.revokedAt = this.config.now();
    await this.store.saveToken(token);
    await this.audit.record(userId, "token.revoke", undefined, { tokenId: token.id, label: token.label });
  }

  /**
   * 个人令牌或浏览器授权的访问令牌对应的人;令牌无效、已过期、已作废或本人已离职时返回 undefined。
   * 浏览器授权的令牌按它所属的那条授权(个人令牌页上的一行)判断作废,并更新那一行的最近使用时间
   */
  async tokenUser(token: string): Promise<{ userId: string; label: string } | undefined> {
    let record: PersonalToken | undefined;
    if (token.startsWith(TOKEN_PREFIX)) {
      record = await this.store.getTokenByHash(hashToken(token));
    } else if (token.startsWith(OAUTH_ACCESS_PREFIX)) {
      const access = await this.store.getOAuthToken(hashToken(token));
      if (!access || access.kind !== "access" || access.expiresAt <= this.config.now()) return undefined;
      record = await this.store.getToken(access.grantId);
    }
    if (!record || record.revokedAt) return undefined;
    if (!(await this.directory.isActive(record.userId))) return undefined;
    const now = this.config.now();
    if (!record.lastUsedAt || now.getTime() - record.lastUsedAt.getTime() > this.config.tokenTouchIntervalMs) {
      await this.store.touchToken(record.id, now);
    }
    return { userId: record.userId, label: record.label };
  }

  // ---- 云端 agent 的回调地址名单(任务 3.14) ----

  async listCallbacks(): Promise<AgentCallback[]> {
    return this.store.listCallbacks();
  }

  /** 名单里和这个地址完整匹配的一条;每次都查库,改了立即生效 */
  async findCallback(redirectUri: string): Promise<AgentCallback | undefined> {
    const url = canonicalCallback(redirectUri);
    return url ? this.store.getCallbackByUrl(url) : undefined;
  }

  async addCallback(adminId: string, input: { name: string; url: string }): Promise<AgentCallback> {
    const callback: AgentCallback = { id: randomUUID(), ...checkCallbackInput(input), createdAt: this.config.now(), createdBy: adminId };
    if (!(await this.store.createCallback(callback))) throw new UserError("conflict", "这个名称或回调地址已经有了");
    await this.audit.record(adminId, "agent_callback.create", undefined, { name: callback.name, url: callback.url });
    return callback;
  }

  /** 删除后不能再用这个地址授权,用它的已有授权一并作废 */
  async deleteCallback(adminId: string, id: string): Promise<void> {
    const deleted = UUID.test(id) ? await this.store.deleteCallback(id, this.config.now()) : undefined;
    if (!deleted) throw new UserError("not_found", "这个回调地址不存在或已经删除");
    const { callback, revoked } = deleted;
    await this.audit.record(adminId, "agent_callback.delete", undefined, { name: callback.name, url: callback.url, revoked });
  }

  // ---- MCP 浏览器授权(OAuth) ----

  /** 员工点“允许”后签发授权码(只能用一次,很快过期),返回明文 */
  async createOAuthCode(request: OAuthCodeRequest): Promise<string> {
    const code = randomBytes(32).toString("base64url");
    const now = this.config.now();
    await this.store.saveOAuthCode({
      ...request,
      codeHash: hashToken(code),
      createdAt: now,
      expiresAt: new Date(now.getTime() + this.config.oauthCodeTtlMs),
    });
    return code;
  }

  /** 取出授权码(取出即作废);无效或过期时返回 undefined。客户端、回调地址、PKCE 由调用方核对 */
  async takeOAuthCode(code: string): Promise<OAuthCodeRequest | undefined> {
    const record = await this.store.takeOAuthCode(hashToken(code));
    if (!record || record.expiresAt <= this.config.now()) return undefined;
    const { codeHash: _hash, createdAt: _created, expiresAt: _expires, ...request } = record;
    return request;
  }

  /**
   * 授权码核对通过后建一条授权(个人令牌页上的一行,名称 label),签发访问令牌和刷新令牌。
   * 同一个人对同一个 agent 以前的浏览器授权一并作废:换了电脑、清了缓存重新授权时,旧的不再留着。
   * 本机的 agent 按名称认,云端的按回调地址认,互不影响:名称是 agent 自己报的,云端的可以自称 WorkBuddy。
   * 员工手动生成的令牌即使碰巧同名也不动
   */
  async grantOAuth(userId: string, clientId: string, label: string, redirectUri?: string): Promise<OAuthTokens> {
    const cloud = cloudCallback(redirectUri);
    const previous = (await this.store.listTokens(userId)).filter(
      (t) => t.oauth && !t.revokedAt && (cloud ? t.redirectUri === cloud : !cloudCallback(t.redirectUri) && t.label === label),
    );
    const grant: PersonalToken = {
      id: randomUUID(),
      // 授权本身没有可用的令牌明文:放一个谁也不知道的随机值,占住唯一约束
      tokenHash: hashToken(`grant:${randomBytes(32).toString("base64url")}`),
      userId,
      label,
      createdAt: this.config.now(),
      oauth: true,
      redirectUri: cloud ?? redirectUri,
    };
    if (!cloud) await this.store.saveToken(grant);
    else if (!(await this.store.saveCallbackGrant({ ...grant, redirectUri: cloud }))) throw new OAuthGrantError(CALLBACK_NOT_ALLOWED);
    await this.audit.record(userId, "token.create", undefined, { tokenId: grant.id, label, oauth: true });
    for (const old of previous) await this.revokeToken(userId, old.id);
    return this.issueOAuthTokens(grant.id, clientId);
  }

  /**
   * 用刷新令牌换一对新令牌,旧的刷新令牌随即作废。已经换过的刷新令牌在宽限期(oauthRefreshReuseGraceMs)内再被用,
   * 照常换一对新的;超过宽限期再被用(可能是泄露后被别人用了),作废整条授权,本人要重新授权。
   * clientId 必须和签发时的一致(公开客户端续期时必须带 client_id)
   */
  async refreshOAuth(refreshToken: string, clientId: string): Promise<OAuthTokens> {
    const invalid = () => new OAuthGrantError("刷新令牌无效或已过期,请重新授权");
    if (!refreshToken.startsWith(OAUTH_REFRESH_PREFIX)) throw invalid();
    const hash = hashToken(refreshToken);
    const record = await this.store.getOAuthToken(hash);
    const now = this.config.now();
    if (!record || record.kind !== "refresh" || record.expiresAt <= now) throw invalid();
    if (clientId !== record.clientId) throw invalid();
    const grant = await this.store.getToken(record.grantId);
    if (!grant) throw invalid();
    // 删除名单里的地址时授权已经一起作废,这里再按当前名单查一次,并写明原因
    const cloud = cloudCallback(grant.redirectUri);
    if (cloud && !(await this.store.getCallbackByUrl(cloud))) throw new OAuthGrantError(CALLBACK_NOT_ALLOWED);
    if (grant.revokedAt || !(await this.directory.isActive(grant.userId))) throw invalid();
    if (record.usedAt && now.getTime() - record.usedAt.getTime() > this.config.oauthRefreshReuseGraceMs) {
      await this.revokeToken(grant.userId, grant.id);
      throw new OAuthGrantError("刷新令牌已经用过,这条授权已作废,请重新授权");
    }
    // 先存好新令牌再作废旧的:存的时候出错,旧刷新令牌还能用,客户端重试即可。
    // 两个请求同时续期时都能拿到新令牌(后标记的那个标记不上,也在宽限期内)
    const tokens = await this.issueOAuthTokens(grant.id, record.clientId);
    if (!record.usedAt) await this.store.useRefreshToken(hash, now);
    return tokens;
  }

  private async issueOAuthTokens(grantId: string, clientId: string): Promise<OAuthTokens> {
    const now = this.config.now();
    const accessToken = OAUTH_ACCESS_PREFIX + randomBytes(32).toString("base64url");
    const refreshToken = OAUTH_REFRESH_PREFIX + randomBytes(32).toString("base64url");
    const base = { grantId, clientId, createdAt: now };
    // 一次写入一对:要么都存上,要么都没存上
    await this.store.saveOAuthTokens([
      { ...base, tokenHash: hashToken(accessToken), kind: "access", expiresAt: new Date(now.getTime() + this.config.oauthAccessTtlMs) },
      { ...base, tokenHash: hashToken(refreshToken), kind: "refresh", expiresAt: new Date(now.getTime() + this.config.oauthRefreshTtlMs) },
    ]);
    return { accessToken, refreshToken, expiresIn: Math.floor(this.config.oauthAccessTtlMs / 1000) };
  }
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** 云端 agent 的回调地址(规范化后);本机的和没记下的(3.14 以前的授权)返回 undefined */
function cloudCallback(redirectUri: string | undefined): string | undefined {
  return redirectUri === undefined ? undefined : canonicalCallback(redirectUri);
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function passwordEpochOf(record: PasswordRecord): string | undefined {
  if (record.mustChange) return undefined;
  return createHash("sha256").update(`ferry-gateway-epoch:${record.hash}`).digest("base64url").slice(0, 16);
}

/** 计输错次数用的账号:手机号去掉格式差异,工号不分大小写 */
function accountKey(account: string): string {
  const value = account.trim();
  return /^[+\d\s-]+$/.test(value) ? `mobile:${normalizeMobile(value)}` : `job:${value.toLowerCase()}`;
}

function toView(token: PersonalToken): TokenView {
  return {
    id: token.id,
    label: token.label,
    createdAt: token.createdAt.toISOString(),
    lastUsedAt: token.lastUsedAt?.toISOString(),
    revoked: token.revokedAt !== undefined,
  };
}
