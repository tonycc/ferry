import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { AppStorageRecord, StorageStore } from "../storage/store";
import * as schema from "./schema";

const t = schema.appStorage;
const settings = schema.appSettings;

export class PostgresStorageStore implements StorageStore {
  constructor(private readonly db: PostgresJsDatabase<typeof schema>) {}

  async get(appName: string): Promise<AppStorageRecord | undefined> {
    const [row] = await this.db.select().from(t).where(eq(t.appName, appName));
    return row && toRecord(row);
  }

  async list(): Promise<AppStorageRecord[]> {
    return (await this.db.select().from(t)).map(toRecord);
  }

  async setLimit(appName: string, limitBytes: number | undefined) {
    await this.upsert(appName, { limitBytes: limitBytes ?? null });
  }

  async saveUsage(appName: string, usedBytes: number, at: Date) {
    await this.upsert(appName, { usedBytes, measuredAt: at });
  }

  async setNotices(appName: string, notices: { notifiedPercent: number; alerted: boolean }) {
    await this.upsert(appName, notices);
  }

  private async upsert(appName: string, values: Partial<Omit<typeof t.$inferInsert, "appName">>) {
    await this.db.insert(t).values({ appName, ...values }).onConflictDoUpdate({ target: t.appName, set: values });
  }

  async remove(appName: string) {
    await this.db.delete(t).where(eq(t.appName, appName));
  }

  async getDefaultLimit() {
    const [row] = await this.db.select().from(settings);
    return row?.defaultFilesLimitBytes ?? undefined;
  }

  async setDefaultLimit(limitBytes: number) {
    const values = { defaultFilesLimitBytes: limitBytes, updatedAt: new Date() };
    await this.db.insert(settings).values({ id: 1, ...values }).onConflictDoUpdate({ target: settings.id, set: values });
  }
}

function toRecord(row: typeof t.$inferSelect): AppStorageRecord {
  return {
    appName: row.appName,
    notifiedPercent: row.notifiedPercent,
    alerted: row.alerted,
    ...(row.limitBytes === null ? {} : { limitBytes: row.limitBytes }),
    ...(row.usedBytes === null ? {} : { usedBytes: row.usedBytes }),
    ...(row.measuredAt === null ? {} : { measuredAt: row.measuredAt }),
  };
}
