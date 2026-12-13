import type { AgentCallback } from "./callbacks";

/**
 * 登录密码(只存 scrypt 哈希,参数和盐写在哈希字符串里)。
 * mustChange 为 true 表示这是管理员生成的初始密码,用它登录后必须先改成自己的密码
 */
export interface PasswordRecord {
  userId: string;
  hash: string;
  mustChange: boolean;
  updatedAt: Date;
  /** 谁设置的:本人修改时是本人,管理员生成初始密码时是管理员,命令行设置时为空 */
  updatedBy?: string;
}

/**
 * 统一初始密码:没有自己密码的员工(管理员除外)用它首次登录,登录后必须先改。
 * hash 是 scrypt 哈希,secret 是 SecretBox 加密的明文(管理员可以再次查看)
 */
export interface InitialPasswordRecord {
  hash: string;
  secret: string;
  updatedAt: Date;
  /** 谁换的;Ferry 启动时自动生成的为空 */
  updatedBy?: string;
}

/** 浏览器登录会话:cookie 里是随机令牌,这里只存它的哈希 */
export interface Session {
  tokenHash: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
}

/** 个人令牌:给 agent 用,只存哈希,明文只在生成时显示一次 */
export interface PersonalToken {
  id: string;
  tokenHash: string;
  userId: string;
  label: string;
  createdAt: Date;
  lastUsedAt?: Date;
  revokedAt?: Date;
  /** 浏览器授权(OAuth)建的授权行;重新授权时只作废这种,不动员工手动生成的令牌 */
  oauth?: boolean;
  /** 浏览器授权实际用的回调地址;3.14 以前的授权没有,都是本机 */
  redirectUri?: string;
}

/**
 * MCP 浏览器授权签发的访问令牌(access)或刷新令牌(refresh),只存哈希。
 * grantId 是这次授权在个人令牌表里的那一行:作废它,挂在它下面的令牌全部失效
 */
export interface OAuthToken {
  tokenHash: string;
  grantId: string;
  kind: "access" | "refresh";
  clientId: string;
  createdAt: Date;
  expiresAt: Date;
  /** 刷新令牌换过新令牌的时间 */
  usedAt?: Date;
}

/** OAuth 授权码,只存哈希;取出即删除 */
export interface OAuthCode {
  codeHash: string;
  userId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  redirectUriGiven: boolean;
  codeChallenge: string;
  createdAt: Date;
  expiresAt: Date;
}

export interface AuthStore {
  getPassword(userId: string): Promise<PasswordRecord | undefined>;
  savePassword(record: PasswordRecord): Promise<void>;
  /**
   * 这个人还没有密码时才写入,返回是否写入了。用统一初始密码首次设密码时用:
   * 两个人同时用统一初始密码登录同一个账号、同时提交,只有先到的那次生效
   */
  createPassword(record: PasswordRecord): Promise<boolean>;
  /**
   * 现在的密码是哈希为 initialHash 的初始密码(mustChange)时才换成 record,返回是否换了。
   * 用专属初始密码首次改密码时用:同时提交的两次只有先到的那次生效
   */
  replaceInitialPassword(record: PasswordRecord, initialHash: string): Promise<boolean>;
  /** 全部已设置的密码(人员页显示状态用) */
  listPasswords(): Promise<PasswordRecord[]>;
  /** 标记离职、管理员重置为统一初始密码时删掉 */
  deletePassword(userId: string): Promise<void>;

  getInitialPassword(): Promise<InitialPasswordRecord | undefined>;
  saveInitialPassword(record: InitialPasswordRecord): Promise<void>;
  /** 还没有时才写入(多个进程同时启动时只有一个生效);返回存下的那一份 */
  createInitialPassword(record: InitialPasswordRecord): Promise<InitialPasswordRecord>;

  saveSession(session: Session): Promise<void>;
  getSession(tokenHash: string): Promise<Session | undefined>;
  deleteSession(tokenHash: string): Promise<void>;
  /** 删除某人的全部登录会话(改密码、管理员重置密码时) */
  deleteSessionsOf(userId: string): Promise<void>;
  /** 定期清理已过期的浏览器登录会话,返回清理条数 */
  deleteExpiredSessions(now: Date): Promise<number>;

  saveToken(token: PersonalToken): Promise<void>;
  /** 只更新最近使用时间:不能连作废状态一起写,否则会把刚作废的令牌写回有效 */
  touchToken(id: string, at: Date): Promise<void>;
  getTokenByHash(tokenHash: string): Promise<PersonalToken | undefined>;
  /** 某人的全部令牌(含已作废的),按创建时间从新到旧 */
  listTokens(userId: string): Promise<PersonalToken[]>;
  getToken(id: string): Promise<PersonalToken | undefined>;

  /** 云端 agent 的回调地址名单(任务 3.14),按添加时间从旧到新 */
  listCallbacks(): Promise<AgentCallback[]>;
  getCallbackByUrl(url: string): Promise<AgentCallback | undefined>;
  /** 名称或地址已经有了时不写入,返回 false */
  createCallback(callback: AgentCallback): Promise<boolean>;
  /** 原子地删除名单里的地址,作废用它的全部授权、删掉还没用的授权码;不存在时返回 undefined */
  deleteCallback(id: string, at: Date): Promise<{ callback: AgentCallback; revoked: number } | undefined>;
  /** 保存云端 agent 的授权;地址(redirectUri)已经不在名单里时不写入,返回 false。和 deleteCallback 互斥,不会漏掉正在删除的 */
  saveCallbackGrant(grant: PersonalToken & { redirectUri: string }): Promise<boolean>;

  saveOAuthCode(code: OAuthCode): Promise<void>;
  /** 取出并删除授权码(两个请求同时来,只有一个拿得到);不存在时返回 undefined */
  takeOAuthCode(codeHash: string): Promise<OAuthCode | undefined>;
  /** 一次写入多个令牌(访问令牌和刷新令牌成对写入):要么都写上,要么都没写上 */
  saveOAuthTokens(tokens: OAuthToken[]): Promise<void>;
  getOAuthToken(tokenHash: string): Promise<OAuthToken | undefined>;
  /** 把还没用过的刷新令牌标记为已用;已经用过(或不存在)时返回 false,两个请求同时刷新只有一个成功 */
  useRefreshToken(tokenHash: string, at: Date): Promise<boolean>;
  /** 清理已过期的授权码和 OAuth 令牌,返回清理条数 */
  deleteExpiredOAuth(now: Date): Promise<number>;
}

/** 内存实现,重启即丢失,只用于本地开发和测试。读写都复制一份 */
export class MemoryAuthStore implements AuthStore {
  private readonly passwords = new Map<string, PasswordRecord>();
  private readonly sessions = new Map<string, Session>();
  private readonly tokens = new Map<string, PersonalToken>();
  private readonly callbacks = new Map<string, AgentCallback>();
  private readonly oauthCodes = new Map<string, OAuthCode>();
  private readonly oauthTokens = new Map<string, OAuthToken>();
  private initial: InitialPasswordRecord | undefined;

  async getPassword(userId: string) {
    return copy(this.passwords.get(userId));
  }

  async savePassword(record: PasswordRecord) {
    this.passwords.set(record.userId, structuredClone(record));
  }

  async createPassword(record: PasswordRecord) {
    if (this.passwords.has(record.userId)) return false;
    this.passwords.set(record.userId, structuredClone(record));
    return true;
  }

  async replaceInitialPassword(record: PasswordRecord, initialHash: string) {
    const current = this.passwords.get(record.userId);
    if (!current?.mustChange || current.hash !== initialHash) return false;
    this.passwords.set(record.userId, structuredClone(record));
    return true;
  }

  async listPasswords() {
    return [...this.passwords.values()].map((p) => structuredClone(p));
  }

  async deletePassword(userId: string) {
    this.passwords.delete(userId);
  }

  async getInitialPassword() {
    return copy(this.initial);
  }

  async saveInitialPassword(record: InitialPasswordRecord) {
    this.initial = structuredClone(record);
  }

  async createInitialPassword(record: InitialPasswordRecord) {
    this.initial ??= structuredClone(record);
    return structuredClone(this.initial);
  }

  async saveSession(session: Session) {
    this.sessions.set(session.tokenHash, structuredClone(session));
  }

  async getSession(tokenHash: string) {
    return copy(this.sessions.get(tokenHash));
  }

  async deleteSession(tokenHash: string) {
    this.sessions.delete(tokenHash);
  }

  async deleteSessionsOf(userId: string) {
    for (const [hash, session] of this.sessions) if (session.userId === userId) this.sessions.delete(hash);
  }

  async deleteExpiredSessions(now: Date) {
    let deleted = 0;
    for (const [hash, session] of this.sessions) {
      if (session.expiresAt <= now) {
        this.sessions.delete(hash);
        deleted++;
      }
    }
    return deleted;
  }

  async saveToken(token: PersonalToken) {
    this.tokens.set(token.id, structuredClone(token));
  }

  async touchToken(id: string, at: Date) {
    const token = this.tokens.get(id);
    if (token) token.lastUsedAt = new Date(at);
  }

  async getTokenByHash(tokenHash: string) {
    return copy([...this.tokens.values()].find((t) => t.tokenHash === tokenHash));
  }

  async listTokens(userId: string) {
    return [...this.tokens.values()]
      .filter((t) => t.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((t) => structuredClone(t));
  }

  async getToken(id: string) {
    return copy(this.tokens.get(id));
  }

  async listCallbacks() {
    return [...this.callbacks.values()].map((c) => structuredClone(c));
  }

  async getCallbackByUrl(url: string) {
    return copy([...this.callbacks.values()].find((c) => c.url === url));
  }

  async createCallback(callback: AgentCallback) {
    if ([...this.callbacks.values()].some((c) => c.url === callback.url || c.name === callback.name)) return false;
    this.callbacks.set(callback.id, structuredClone(callback));
    return true;
  }

  async deleteCallback(id: string, at: Date) {
    const callback = this.callbacks.get(id);
    if (!callback) return undefined;
    this.callbacks.delete(id);
    let revoked = 0;
    for (const token of this.tokens.values()) {
      if (token.redirectUri !== callback.url || token.revokedAt) continue;
      token.revokedAt = new Date(at);
      revoked++;
    }
    for (const [hash, code] of this.oauthCodes) if (code.redirectUri === callback.url) this.oauthCodes.delete(hash);
    return { callback, revoked };
  }

  async saveCallbackGrant(grant: PersonalToken & { redirectUri: string }) {
    if (![...this.callbacks.values()].some((c) => c.url === grant.redirectUri)) return false;
    this.tokens.set(grant.id, structuredClone(grant));
    return true;
  }

  async saveOAuthCode(code: OAuthCode) {
    this.oauthCodes.set(code.codeHash, structuredClone(code));
  }

  async takeOAuthCode(codeHash: string) {
    const code = this.oauthCodes.get(codeHash);
    this.oauthCodes.delete(codeHash);
    return code;
  }

  async saveOAuthTokens(tokens: OAuthToken[]) {
    if (tokens.some((t) => this.oauthTokens.has(t.tokenHash))) throw new Error("令牌哈希重复");
    for (const token of tokens) this.oauthTokens.set(token.tokenHash, structuredClone(token));
  }

  async getOAuthToken(tokenHash: string) {
    return copy(this.oauthTokens.get(tokenHash));
  }

  async useRefreshToken(tokenHash: string, at: Date) {
    const token = this.oauthTokens.get(tokenHash);
    if (!token || token.kind !== "refresh" || token.usedAt) return false;
    token.usedAt = new Date(at);
    return true;
  }

  async deleteExpiredOAuth(now: Date) {
    let deleted = 0;
    for (const [hash, code] of this.oauthCodes) if (code.expiresAt <= now && this.oauthCodes.delete(hash)) deleted++;
    for (const [hash, token] of this.oauthTokens) if (token.expiresAt <= now && this.oauthTokens.delete(hash)) deleted++;
    return deleted;
  }
}

function copy<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}
