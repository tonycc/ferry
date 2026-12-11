import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { storeCases, type StoreCase } from "../test/stores";
import type { AppRecord, Store } from "../workflow/store";
import { accessDay, AccessLog } from "./log";

function newApp(name: string): AppRecord {
  return {
    name,
    ownerId: "dingtalk:alice",
    visibility: "company",
    host: `${name}.apps.test`,
    platform: {},
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
  };
}

/** 库里按天的访问记录有几行(用删光的方式数,只在测试的最后调用) */
const countDays = (store: Store) => store.pruneAccessDays("9999-12-31");

describe("按北京时间分天", () => {
  it("北京时间 23:59 和 00:01 是两天,UTC 的同一天在北京可能跨天", () => {
    expect(accessDay(new Date("2026-12-10T15:59:00Z"))).toBe("2026-12-10");
    expect(accessDay(new Date("2026-12-10T16:01:00Z"))).toBe("2026-12-11");
    expect(accessDay(new Date("2026-12-10T00:30:00Z"))).toBe("2026-12-10");
  });
});

let storeCase: StoreCase;

describe.each(storeCases("ferry_test_access"))("访问记录:$name", (c) => {
  beforeAll(() => c.init());
  beforeEach(async () => {
    storeCase = c;
    await c.reset();
  });
  afterAll(() => c.close());

  async function setup(start = "2026-12-10T02:00:00.000Z") {
    const store = storeCase.create();
    await store.createApp(newApp("ledger"));
    await store.createApp(newApp("wiki"));
    let now = new Date(start);
    const log = new AccessLog(store, () => now);
    return { store, log, at: (iso: string) => (now = new Date(iso)) };
  }

  it("同一天同一人只记一行,跨了几次写库也一样;最近访问时间取最晚的", async () => {
    const { store, log, at } = await setup();
    log.record("ledger", "u1");
    log.record("ledger", "u1");
    await log.flush();
    at("2026-12-10T03:00:00.000Z");
    log.record("ledger", "u1");
    log.record("ledger", "u2");
    await log.flush();
    expect((await store.lastAccess()).get("ledger")).toEqual(new Date("2026-12-10T03:00:00.000Z"));
    expect((await store.lastAccess()).has("wiki")).toBe(false);
    expect(await countDays(store)).toBe(2);
  });

  it("北京时间过了零点算新的一天", async () => {
    const { store, log, at } = await setup("2026-12-10T15:59:00.000Z");
    log.record("ledger", "u1");
    await log.flush();
    at("2026-12-10T16:01:00.000Z");
    log.record("ledger", "u1");
    await log.flush();
    expect(await countDays(store)).toBe(2);
  });

  it("还没写库的访问也算进最近访问时间", async () => {
    const { store, log, at } = await setup();
    log.record("ledger", "u1");
    await log.flush();
    at("2026-12-10T05:00:00.000Z");
    log.record("ledger", "u2");
    expect((await store.lastAccess()).get("ledger")).toEqual(new Date("2026-12-10T02:00:00.000Z"));
    expect((await log.lastAccess()).get("ledger")).toEqual(new Date("2026-12-10T05:00:00.000Z"));
  });

  it("Ferry 重启后(新的 AccessLog、同一个库)之前写进去的还在,同一天同一人也不会重复算", async () => {
    const { store, log } = await setup();
    log.record("ledger", "u1");
    await log.flush();
    const restarted = new AccessLog(store, () => new Date("2026-12-10T09:00:00.000Z"));
    expect((await restarted.lastAccess()).get("ledger")).toEqual(new Date("2026-12-10T02:00:00.000Z"));
    restarted.record("ledger", "u1");
    await restarted.flush();
    expect((await store.lastAccess()).get("ledger")).toEqual(new Date("2026-12-10T09:00:00.000Z"));
    expect(await countDays(store)).toBe(1);
  });

  it("写库失败时这一批留在内存里,下次写库补上", async () => {
    const { store } = await setup();
    const failing: Store = Object.create(store);
    let fail = true;
    failing.recordAccess = (batch) => (fail ? Promise.reject(new Error("数据库断开")) : store.recordAccess(batch));
    const flaky = new AccessLog(failing, () => new Date("2026-12-10T02:00:00.000Z"));
    flaky.record("ledger", "u1");
    await expect(flaky.flush()).rejects.toThrow("数据库断开");
    expect((await flaky.lastAccess()).get("ledger")).toEqual(new Date("2026-12-10T02:00:00.000Z"));
    fail = false;
    await flaky.flush();
    expect((await store.lastAccess()).get("ledger")).toEqual(new Date("2026-12-10T02:00:00.000Z"));
    expect(await countDays(store)).toBe(1);
  });

  it("删除应用时访问记录一起删掉;写库前已被删除的应用的记录直接丢掉,同一批里别的应用照常写入", async () => {
    const { store, log } = await setup();
    log.record("ledger", "u1");
    await log.flush();
    await store.deleteApp("ledger");
    expect((await store.lastAccess()).has("ledger")).toBe(false);

    log.record("wiki", "u1");
    log.record("ghost", "u1");
    await log.flush();
    expect([...(await store.lastAccess()).keys()]).toEqual(["wiki"]);

    // 应用名被重新使用时,新应用没有旧应用的记录
    await store.createApp(newApp("ledger"));
    expect((await store.lastAccess()).has("ledger")).toBe(false);
    expect(await countDays(store)).toBe(1);
  });

  it("forget 丢掉被删除的应用还没写库的记录", async () => {
    const { store, log } = await setup();
    log.record("ledger", "u1");
    log.record("wiki", "u1");
    log.forget("ledger");
    expect((await log.lastAccess()).has("ledger")).toBe(false);
    await log.flush();
    expect([...(await store.lastAccess()).keys()]).toEqual(["wiki"]);
  });

  it("清掉超过保留期的按天记录,最近访问时间不动", async () => {
    const { store, log, at } = await setup("2026-05-01T02:00:00.000Z");
    log.record("ledger", "u1");
    await log.flush();
    at("2026-12-10T02:00:00.000Z");
    log.record("wiki", "u1");
    await log.flush();
    expect(await log.prune()).toBe(1);
    expect(await countDays(store)).toBe(1);
    expect((await store.lastAccess()).get("ledger")).toEqual(new Date("2026-05-01T02:00:00.000Z"));
  });

  it("运营分析:列出时间段内每个应用有人访问过的日期,同一天只出现一次", async () => {
    const { store, log, at } = await setup("2026-12-09T02:00:00.000Z");
    log.record("ledger", "u1");
    log.record("ledger", "u2");
    log.record("wiki", "u1");
    await log.flush();
    at("2026-12-10T02:00:00.000Z");
    log.record("ledger", "u1");
    await log.flush();
    at("2026-12-12T02:00:00.000Z");
    log.record("wiki", "u3");
    await log.flush();
    const sorted = (rows: { appName: string; day: string }[]) =>
      rows.map((r) => `${r.appName} ${r.day}`).sort();
    expect(sorted(await store.listAccessAppDays("2026-12-09", "2026-12-10"))).toEqual([
      "ledger 2026-12-09",
      "ledger 2026-12-10",
      "wiki 2026-12-09",
    ]);
    expect(sorted(await store.listAccessAppDays("2026-12-11", "2026-12-12"))).toEqual(["wiki 2026-12-12"]);
  });
});
