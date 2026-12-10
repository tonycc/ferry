import { and, desc, eq, isNull, lte } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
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
    const row = { ...t, lastUsedAt: t.lastUsedAt ?? null, revokedAt: t.revokedAt ?? null, oauth: t.oauth ?? false };
    await this.db
      .insert(schema.personalTokens)
      .values(row)
      .onConflictDoUpdate({ target: schema.personalTokens.id, set: { lastUsedAt: row.lastUsedAt, revokedAt: row.revokedAt } });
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
  const { oauth, ...rest } = row;
  return { ...rest, lastUsedAt: row.lastUsedAt ?? undefined, revokedAt: row.revokedAt ?? undefined, ...(oauth ? { oauth: true } : {}) };
}

function toInitial(row: typeof schema.initialPassword.$inferSelect): InitialPasswordRecord {
  return { hash: row.hash, secret: row.secret, updatedAt: row.updatedAt, ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}) };
}
