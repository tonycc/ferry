import { and, desc, eq, isNull, lte } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { AgentCallback } from "../auth/callbacks";
import type { AuthStore, InitialPasswordRecord, OAuthCode, OAuthToken, PasswordRecord, PersonalToken, Session } from "../auth/store";
import * as schema from "./schema";

export class PostgresAuthStore implements AuthStore {
  constructor(private readonly db: PostgresJsDatabase<typeof schema>) {}

  async getPassword(userId: string) {
    const [row] = await this.db.select().from(schema.userPasswords).where(eq(schema.userPasswords.userId, userId));
    return row && toPassword(row);
  }

  async savePassword(p: PasswordRecord) {
    const row = { ...p, updatedBy: p.updatedBy ?? null };
    await this.db
      .insert(schema.userPasswords)
      .values(row)
      .onConflictDoUpdate({
        target: schema.userPasswords.userId,
        set: { hash: row.hash, mustChange: row.mustChange, updatedAt: row.updatedAt, updatedBy: row.updatedBy },
      });
  }

  async createPassword(p: PasswordRecord) {
    const inserted = await this.db
      .insert(schema.userPasswords)
      .values({ ...p, updatedBy: p.updatedBy ?? null })
      .onConflictDoNothing()
      .returning({ userId: schema.userPasswords.userId });
    return inserted.length > 0;
  }

  async replaceInitialPassword(p: PasswordRecord, initialHash: string) {
    const t = schema.userPasswords;
    const updated = await this.db
      .update(t)
      .set({ hash: p.hash, mustChange: p.mustChange, updatedAt: p.updatedAt, updatedBy: p.updatedBy ?? null })
      .where(and(eq(t.userId, p.userId), eq(t.hash, initialHash), eq(t.mustChange, true)))
      .returning({ userId: t.userId });
    return updated.length > 0;
  }

  async listPasswords() {
    return (await this.db.select().from(schema.userPasswords)).map(toPassword);
  }

  async deletePassword(userId: string) {
    await this.db.delete(schema.userPasswords).where(eq(schema.userPasswords.userId, userId));
  }

  async getInitialPassword(): Promise<InitialPasswordRecord | undefined> {
    const [row] = await this.db.select().from(schema.initialPassword).where(eq(schema.initialPassword.id, 1));
    return row && toInitial(row);
  }

  async saveInitialPassword(record: InitialPasswordRecord) {
    const values = { hash: record.hash, secret: record.secret, updatedAt: record.updatedAt, updatedBy: record.updatedBy ?? null };
    await this.db
      .insert(schema.initialPassword)
      .values({ id: 1, ...values })
      .onConflictDoUpdate({ target: schema.initialPassword.id, set: values });
  }

  async createInitialPassword(record: InitialPasswordRecord) {
    const values = { hash: record.hash, secret: record.secret, updatedAt: record.updatedAt, updatedBy: record.updatedBy ?? null };
    await this.db.insert(schema.initialPassword).values({ id: 1, ...values }).onConflictDoNothing();
    const stored = await this.getInitialPassword();
    if (!stored) throw new Error("统一初始密码写入后读不到");
    return stored;
  }

  async saveSession(s: Session) {
    await this.db.insert(schema.sessions).values(s).onConflictDoNothing();
  }

  async getSession(tokenHash: string) {
    const [row] = await this.db.select().from(schema.sessions).where(eq(schema.sessions.tokenHash, tokenHash));
    return row;
  }

  async deleteSession(tokenHash: string) {
    await this.db.delete(schema.sessions).where(eq(schema.sessions.tokenHash, tokenHash));
  }

  async deleteSessionsOf(userId: string) {
    await this.db.delete(schema.sessions).where(eq(schema.sessions.userId, userId));
  }

  async deleteExpiredSessions(now: Date) {
    const deleted = await this.db
      .delete(schema.sessions)
      .where(lte(schema.sessions.expiresAt, now))
      .returning({ tokenHash: schema.sessions.tokenHash });
    return deleted.length;
  }

  async saveToken(t: PersonalToken) {
    const row = fromToken(t);
    await this.db
      .insert(schema.personalTokens)
      .values(row)
      .onConflictDoUpdate({ target: schema.personalTokens.id, set: { lastUsedAt: row.lastUsedAt, revokedAt: row.revokedAt } });
  }

  async touchToken(id: string, at: Date) {
    await this.db.update(schema.personalTokens).set({ lastUsedAt: at }).where(eq(schema.personalTokens.id, id));
  }

  async getTokenByHash(tokenHash: string) {
    const [row] = await this.db.select().from(schema.personalTokens).where(eq(schema.personalTokens.tokenHash, tokenHash));
    return row && toToken(row);
  }

  async listTokens(userId: string) {
    const rows = await this.db
      .select()
      .from(schema.personalTokens)
      .where(eq(schema.personalTokens.userId, userId))
      .orderBy(desc(schema.personalTokens.createdAt));
    return rows.map(toToken);
  }

  async getToken(id: string) {
    const [row] = await this.db.select().from(schema.personalTokens).where(eq(schema.personalTokens.id, id));
    return row && toToken(row);
  }

  async listCallbacks() {
    return this.db.select().from(schema.agentCallbacks).orderBy(schema.agentCallbacks.createdAt);
  }

  async getCallbackByUrl(url: string) {
    const [row] = await this.db.select().from(schema.agentCallbacks).where(eq(schema.agentCallbacks.url, url));
    return row;
  }

  async createCallback(callback: AgentCallback) {
    const created = await this.db.insert(schema.agentCallbacks).values(callback).onConflictDoNothing().returning({ id: schema.agentCallbacks.id });
    return created.length > 0;
  }

  async deleteCallback(id: string, at: Date) {
    return this.db.transaction(async (tx) => {
      const [callback] = await tx.delete(schema.agentCallbacks).where(eq(schema.agentCallbacks.id, id)).returning();
      if (!callback) return undefined;
      const t = schema.personalTokens;
      const revoked = await tx
        .update(t)
        .set({ revokedAt: at })
        .where(and(eq(t.redirectUri, callback.url), isNull(t.revokedAt)))
        .returning({ id: t.id });
      await tx.delete(schema.oauthCodes).where(eq(schema.oauthCodes.redirectUri, callback.url));
      return { callback, revoked: revoked.length };
    });
  }

  async saveCallbackGrant(grant: PersonalToken & { redirectUri: string }) {
    return this.db.transaction(async (tx) => {
      // 锁住名单里的这一行:删除要等这里提交,之后会把这条授权一起作废;已经删掉的这里就查不到
      const [callback] = await tx
        .select({ id: schema.agentCallbacks.id })
        .from(schema.agentCallbacks)
        .where(eq(schema.agentCallbacks.url, grant.redirectUri))
        .for("share");
      if (!callback) return false;
      await tx.insert(schema.personalTokens).values(fromToken(grant));
      return true;
    });
  }

  async saveOAuthCode(code: OAuthCode) {
    await this.db.insert(schema.oauthCodes).values(code);
  }

  async takeOAuthCode(codeHash: string) {
    const [row] = await this.db.delete(schema.oauthCodes).where(eq(schema.oauthCodes.codeHash, codeHash)).returning();
    return row;
  }

  async saveOAuthTokens(tokens: OAuthToken[]) {
    // 一条 INSERT 写入全部,数据库保证要么都写上要么都没写上
    await this.db.insert(schema.oauthTokens).values(tokens.map((t) => ({ ...t, usedAt: t.usedAt ?? null })));
  }

  async getOAuthToken(tokenHash: string) {
    const [row] = await this.db.select().from(schema.oauthTokens).where(eq(schema.oauthTokens.tokenHash, tokenHash));
    return row && { ...row, kind: row.kind as OAuthToken["kind"], usedAt: row.usedAt ?? undefined };
  }

  async useRefreshToken(tokenHash: string, at: Date) {
    const t = schema.oauthTokens;
    const updated = await this.db
      .update(t)
      .set({ usedAt: at })
      .where(and(eq(t.tokenHash, tokenHash), eq(t.kind, "refresh"), isNull(t.usedAt)))
      .returning({ tokenHash: t.tokenHash });
    return updated.length > 0;
  }

  async deleteExpiredOAuth(now: Date) {
    const codes = await this.db
      .delete(schema.oauthCodes)
      .where(lte(schema.oauthCodes.expiresAt, now))
      .returning({ h: schema.oauthCodes.codeHash });
    const tokens = await this.db
      .delete(schema.oauthTokens)
      .where(lte(schema.oauthTokens.expiresAt, now))
      .returning({ h: schema.oauthTokens.tokenHash });
    return codes.length + tokens.length;
  }
}

function toPassword(row: typeof schema.userPasswords.$inferSelect): PasswordRecord {
  return { ...row, updatedBy: row.updatedBy ?? undefined };
}

function toToken(row: typeof schema.personalTokens.$inferSelect): PersonalToken {
  const { oauth, redirectUri, ...rest } = row;
  return {
    ...rest,
    lastUsedAt: row.lastUsedAt ?? undefined,
    revokedAt: row.revokedAt ?? undefined,
    ...(oauth ? { oauth: true } : {}),
    ...(redirectUri ? { redirectUri } : {}),
  };
}

function fromToken(t: PersonalToken) {
  return {
    ...t,
    lastUsedAt: t.lastUsedAt ?? null,
    revokedAt: t.revokedAt ?? null,
    oauth: t.oauth ?? false,
    redirectUri: t.redirectUri ?? null,
  };
}

function toInitial(row: typeof schema.initialPassword.$inferSelect): InitialPasswordRecord {
  return { hash: row.hash, secret: row.secret, updatedAt: row.updatedAt, ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}) };
}
