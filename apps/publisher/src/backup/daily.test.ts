import { describe, expect, it } from "vitest";
import { createFakeAdapters, FakePlatform } from "../adapters/fake";
import { Alerts } from "../alerts";
import { PublisherService } from "../service";
import { chinaTime, daysBefore } from "../time";
import { Engine } from "../workflow/engine";
import { MemoryStore } from "../workflow/store";
import { DailyBackup } from "./daily";

const GB = 1024 ** 3;

function setup(options: { self?: boolean } = {}) {
  const platform = new FakePlatform();
  let now = new Date("2026-12-10T18:30:00Z"); // 北京时间 12 月 11 日 02:30
  let listFails = false;
  let apps = [
    { name: "ledger", databaseId: "pg-ledger" },
    { name: "crm", databaseId: "pg-crm" },
  ];
  const alerts: string[] = [];
  const logs: string[] = [];
  const backup = new DailyBackup({
    platform,
    apps: async () => {
      if (listFails) throw new Error("连不上 Ferry 的数据库");
      return apps;
    },
    self: options.self ? { container: "ferryc0ntainer", archiveDir: "/data/archives" } : undefined,
    alerts: new Alerts({ notify: async () => {}, alert: async () => {} }, ["admin"], { log: (m) => alerts.push(m) }),
    log: { info: (m) => logs.push(m), error: (m) => logs.push(m) },
    keepDays: 14,
    minFreeBytes: 5 * GB,
    now: () => now,
  });
  return {
    platform,
    backup,
    alerts,
    logs,
    at: (iso: string) => (now = new Date(iso)),
    setApps: (next: typeof apps) => (apps = next),
    failList: (fails: boolean) => (listFails = fails),
    backedUp: () => platform.calls.filter((c) => c.startsWith("dailyBackup:")),
  };
}

describe("北京时间", () => {
  it("按北京时间算日期和钟点,和进程时区无关", () => {
    expect(chinaTime(new Date("2026-12-10T18:59:00Z"))).toEqual({ day: "2026-12-11", hour: 2 });
    expect(chinaTime(new Date("2026-12-10T16:00:00Z"))).toEqual({ day: "2026-12-11", hour: 0 });
    expect(daysBefore("2026-12-11", 14)).toBe("2026-11-27");
    expect(daysBefore("2026-03-01", 1)).toBe("2026-02-28");
  });
});

describe("每天的定时备份", () => {
  it("北京时间 3 点前不备份;3 点后备份每个应用和 Ferry 自己,这天再调用不重复备份", async () => {
    const { platform, backup, at, backedUp, alerts } = setup({ self: true });
    await backup.tick();
    expect(platform.calls).toEqual([]);

    at("2026-12-10T19:05:00Z");
    await backup.tick();
    expect(platform.calls[0]).toBe("prepareDailyBackup:2026-11-27");
    expect(backedUp()).toEqual(["dailyBackup:pg-ledger", "dailyBackup:pg-crm", "dailyBackup:ferry"]);

    at("2026-12-11T09:00:00Z");
    await backup.tick();
    expect(platform.calls).toHaveLength(4);

    // 第二天
    at("2026-12-11T20:00:00Z");
    await backup.tick();
    expect(platform.calls).toContain("prepareDailyBackup:2026-11-28");
    expect(backedUp()).toHaveLength(6);
    expect(alerts).toEqual([]);
  });

  it("同时调用只跑一轮", async () => {
    const { backup, at, backedUp } = setup();
    at("2026-12-10T19:05:00Z");
    await Promise.all([backup.tick(), backup.tick()]);
    expect(backedUp()).toHaveLength(2);
  });

  it("有备份失败时每个对象告警一次,下个小时只重试失败的;成功后告诉一声已恢复", async () => {
    const { platform, backup, at, backedUp, alerts, logs } = setup({ self: true });
    platform.failDailyBackup.add("pg-crm");
    platform.failDailyBackup.add("ferry");
    at("2026-12-10T19:05:00Z");
    await backup.tick();
    expect(alerts).toEqual([
      "[告警] 定时备份(应用 crm)失败:pg-crm 定时备份失败(详见 Ferry 日志,下个小时重试)",
      "[告警] 定时备份(Ferry 自己的数据库和代码包)失败:ferry 定时备份失败(详见 Ferry 日志,下个小时重试)",
    ]);
    expect(logs.some((m) => m.includes("应用 crm 的数据库定时备份失败"))).toBe(true);

    at("2026-12-10T20:05:00Z");
    await backup.tick();
    expect(alerts).toHaveLength(2);
    expect(backedUp().filter((c) => c === "dailyBackup:pg-ledger")).toHaveLength(1);
    expect(backedUp().filter((c) => c === "dailyBackup:pg-crm")).toHaveLength(2);

    platform.failDailyBackup.clear();
    at("2026-12-10T21:05:00Z");
    await backup.tick();
    expect(alerts.slice(2)).toEqual(["[告警] 定时备份(应用 crm)已恢复正常", "[告警] 定时备份(Ferry 自己的数据库和代码包)已恢复正常"]);
    expect(platform.dailyBackups.get("pg-crm")).toEqual(["2026-12-11"]);
    expect(platform.dailyBackups.get("ferry")).toEqual(["2026-12-11"]);
  });

  it("一个对象一直失败时,别的应用再失败也能收到告警", async () => {
    const { platform, backup, at, alerts } = setup({ self: true });
    platform.failDailyBackup.add("ferry");
    at("2026-12-10T19:05:00Z");
    await backup.tick();
    expect(alerts).toHaveLength(1);

    // 第二天 Ferry 自己的备份还是失败,ledger 也开始失败
    platform.failDailyBackup.add("pg-ledger");
    at("2026-12-11T19:05:00Z");
    await backup.tick();
    expect(alerts.slice(1)).toEqual(["[告警] 定时备份(应用 ledger)失败:pg-ledger 定时备份失败(详见 Ferry 日志,下个小时重试)"]);
  });

  it("读不到应用列表时告警,照常备份 Ferry 自己;读到后再备份应用", async () => {
    const { backup, at, backedUp, alerts, failList } = setup({ self: true });
    failList(true);
    at("2026-12-10T19:05:00Z");
    await backup.tick();
    expect(backedUp()).toEqual(["dailyBackup:ferry"]);
    expect(alerts).toEqual(["[告警] 定时备份(读取应用列表)失败:连不上 Ferry 的数据库(详见 Ferry 日志,下个小时重试)"]);

    failList(false);
    at("2026-12-10T20:05:00Z");
    await backup.tick();
    expect(backedUp()).toEqual(["dailyBackup:ferry", "dailyBackup:pg-ledger", "dailyBackup:pg-crm"]);
    expect(alerts.at(-1)).toBe("[告警] 定时备份(读取应用列表)已恢复正常");
  });

  it("备份时被删除的应用不算失败", async () => {
    const { platform, backup, at, setApps, alerts } = setup();
    platform.failDailyBackup.add("pg-crm");
    at("2026-12-10T19:05:00Z");
    const original = platform.dailyBackupDatabase.bind(platform);
    platform.dailyBackupDatabase = async (databaseId, day) => {
      if (databaseId === "pg-crm") setApps([{ name: "ledger", databaseId: "pg-ledger" }]);
      return original(databaseId, day);
    };
    await backup.tick();
    expect(alerts).toEqual([]);
  });

  it("剩余空间低于下限时这一轮不备份并告警,空间够了再备份", async () => {
    const { platform, backup, at, backedUp, alerts } = setup();
    platform.freeBytes = 2 * GB;
    at("2026-12-10T19:05:00Z");
    await backup.tick();
    expect(backedUp()).toEqual([]);
    expect(alerts).toEqual([
      "[告警] 定时备份(磁盘空间检查)失败:备份目录所在磁盘只剩 2.0 GB,低于下限 5.0 GB,这一轮不备份(下个小时再查)。请清理磁盘,或调整 BACKUP_MIN_FREE_GB",
    ]);

    platform.freeBytes = 50 * GB;
    at("2026-12-10T20:05:00Z");
    await backup.tick();
    expect(backedUp()).toHaveLength(2);
    expect(alerts.at(-1)).toBe("[告警] 定时备份(磁盘空间检查)已恢复正常");
  });

  it("清掉超过保留天数的,每个应用至少留最新一份", async () => {
    const { platform, backup, at, logs } = setup();
    platform.dailyBackups.set("pg-ledger", ["2026-11-01", "2026-11-27", "2026-12-10"]);
    platform.dailyBackups.set("pg-old", ["2026-10-01"]);
    at("2026-12-10T19:05:00Z");
    await backup.tick();
    expect(platform.dailyBackups.get("pg-ledger")).toEqual(["2026-11-27", "2026-12-10", "2026-12-11"]);
    expect(platform.dailyBackups.get("pg-old")).toEqual(["2026-10-01"]);
    expect(logs).toContain("清掉了 1 份超过 14 天的定时备份");
  });
});

describe("要备份的应用", () => {
  it("有数据库、没下线的应用;停用的也备份", async () => {
    const store = new MemoryStore();
    const adapters = createFakeAdapters();
    const service = new PublisherService(store, new Engine(store, adapters, { maxFixAttempts: 3 }), adapters, {
      appsDomain: "apps.test",
      maxAppsPerUser: 5,
      publicUrl: "http://ferry.test",
      uploadTtlMs: 60_000,
    });
    const base = { ownerId: "u1", visibility: "department" as const, createdAt: new Date() };
    await store.createApp({ ...base, name: "live", host: "live.apps.test", platform: { databaseId: "pg-live" } });
    await store.createApp({ ...base, name: "stopped", host: "stopped.apps.test", platform: { databaseId: "pg-stopped" }, disabled: { by: "a", at: new Date() } });
    await store.createApp({ ...base, name: "gone", host: "gone.apps.test", platform: { databaseId: "pg-gone" }, unpublishedAt: new Date() });
    await store.createApp({ ...base, name: "nodb", host: "nodb.apps.test", platform: {} });
    expect((await service.backupTargets()).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "live", databaseId: "pg-live" },
      { name: "stopped", databaseId: "pg-stopped" },
    ]);
  });
});
