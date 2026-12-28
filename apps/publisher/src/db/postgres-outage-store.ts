import { eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Outage, OutageStore } from "../monitor/store";
import * as schema from "./schema";

const t = schema.appOutages;

export class PostgresOutageStore implements OutageStore {
  constructor(private readonly db: PostgresJsDatabase<typeof schema>) {}

  async list(): Promise<Outage[]> {
    return (await this.db.select().from(t)).map(({ escalatedAt, ...row }) => ({ ...row, ...(escalatedAt ? { escalatedAt } : {}) }));
  }

  async save(outage: Outage) {
    const values = { since: outage.since, reason: outage.reason, escalatedAt: outage.escalatedAt ?? null };
    await this.db.insert(t).values({ appName: outage.appName, ...values }).onConflictDoUpdate({ target: t.appName, set: values });
  }

  async remove(appName: string) {
    await this.db.delete(t).where(eq(t.appName, appName));
  }
}
