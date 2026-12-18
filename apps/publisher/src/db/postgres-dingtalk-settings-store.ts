import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { DingTalkSettingsRecord, DingTalkSettingsStore } from "../dingtalk/store";
import * as schema from "./schema";

const table = schema.dingtalkSettings;

/** 钉钉配置:单行表 */
export class PostgresDingTalkSettingsStore implements DingTalkSettingsStore {
  constructor(private readonly db: PostgresJsDatabase<typeof schema>) {}

  async get(): Promise<DingTalkSettingsRecord | undefined> {
    const [row] = await this.db.select().from(table).where(eq(table.id, 1));
    if (!row) return undefined;
    return {
      appKey: row.appKey,
      appSecret: row.appSecret,
      credentialsVersion: row.credentialsVersion,
      enabled: row.enabled,
      syncMinutes: row.syncMinutes,
      ...(row.agentId ? { agentId: row.agentId } : {}),
      ...(row.pushKinds ? { pushKinds: row.pushKinds } : {}),
      ...(row.previewedVersion !== null ? { previewedVersion: row.previewedVersion } : {}),
      ...(row.previewedAt ? { previewedAt: row.previewedAt } : {}),
      updatedAt: row.updatedAt,
    };
  }

  async save(record: DingTalkSettingsRecord): Promise<void> {
    const values = {
      appKey: record.appKey,
      appSecret: record.appSecret,
      credentialsVersion: record.credentialsVersion,
      enabled: record.enabled,
      syncMinutes: record.syncMinutes,
      agentId: record.agentId ?? null,
      pushKinds: record.pushKinds ?? null,
      previewedVersion: record.previewedVersion ?? null,
      previewedAt: record.previewedAt ?? null,
      updatedAt: record.updatedAt,
    };
    await this.db.insert(table).values({ id: 1, ...values }).onConflictDoUpdate({ target: table.id, set: values });
  }

  async clear(): Promise<void> {
    await this.db.delete(table).where(eq(table.id, 1));
  }
}
