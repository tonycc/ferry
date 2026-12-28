import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryDirectory } from "../adapters/directory";
import { createFakeAdapters, FakeNotifier } from "../adapters/fake";
import type { HealthResult, ServiceRuntime } from "../adapters/types";
import { Alerts } from "../alerts";
import type { User } from "../identity";
import { PublisherService } from "../service";
import { storeCases, type StoreCase } from "../test/stores";
import { Engine } from "../workflow/engine";
import { MemoryStore, type AppRecord } from "../workflow/store";
import { AppMonitor } from "./app-monitor";

const ADMIN: User = { id: "admin", departments: [], isAdmin: true };
const UP: ServiceRuntime = { listed: true, running: true, exits: [] };
const GONE: ServiceRuntime = { listed: false, running: false, exits: [] };

function setup(storeCase: StoreCase) {
  const directory = new MemoryDirectory();
  directory.replace({
    departments: [{ id: "root", parentId: null, name: "公司" }],
    users: [
      { id: "alice", name: "张三", active: true, departmentIds: ["root"] },
      { id: "bob", name: "李四", active: true, departmentIds: ["root"] },
    ],
  });
  const notifier = new FakeNotifier();
  const adapters = { ...createFakeAdapters(), directory, notifier };
  const store = new MemoryStore();
  let now = new Date("2026-12-28T02:00:00Z");
  const alerts = new Alerts(notifier, ["admin"], { now: () => now, log: () => {} });
  const health = new Map<string, HealthResult>();
  let gatewayUp = true;
  const checked: string[] = [];
  const outages = storeCase.createOutages();
  const create = () =>
    new AppMonitor({
      store,
      outages,
      platform: adapters.platform,
      health: {
        check: async (host) => {
          checked.push(host.split(".")[0]!);
          return health.get(host.split(".")[0]!) ?? { ok: true };
        },
      },
      healthPath: async () => "/healthz",
      gatewayUp: async () => gatewayUp,
      notifier,
      alerts,
      directory,
      escalateMs: 30 * 60_000,
      now: () => now,
      log: () => {},
    });
  let monitor = create();
  const service: PublisherService = new PublisherService(store, new Engine(store, adapters, { maxFixAttempts: 3 }), adapters, {
    appsDomain: "apps.test",
    maxAppsPerUser: 5,
    publicUrl: "http://ferry.test",
    uploadTtlMs: 60_000,
    outageOf: (name) => monitor.outageOf(name),
  });
  return {
    store,
    service,
    notifier,
    platform: adapters.platform,
    outages,
    health,
    checked,
    alerts,
    outageOf: (name: string) => monitor.outageOf(name),
    setGateway: (up: boolean) => (gatewayUp = up),
    addApp: async (name: string, patch: Partial<AppRecord> = {}) => {
      await store.createApp({
        name,
        ownerId: "alice",
        visibility: "self",
        host: `${name}.apps.test`,
        platform: { projectId: `p-${name}`, appId: `app-${name}`, databaseId: `db-${name}` },
        liveVersion: "v1",
        createdAt: now,
        ...patch,
      });
    },
    /** 每分钟一轮,跑 n 轮 */
    rounds: async (n: number, before?: (i: number) => void) => {
      for (let i = 0; i < n; i++) {
        before?.(i);
        await monitor.tick();
        now = new Date(now.getTime() + 60_000);
      }
    },
    /** Ferry 重启:内存里的都没了 */
    restart: async () => {
      monitor = create();
      await monitor.init();
    },
    kinds: () => notifier.notices.map((n) => `${n.userId}:${n.notice.kind}:${n.notice.appName}`),
  };
}

describe.each(storeCases("ferry_test_monitor"))("线上应用运行监控:$name", (c) => {
  beforeAll(() => c.init());
  beforeEach(() => c.reset());
  afterAll(() => c.close());

  it("故障存储:新增、更新、删除", async () => {
    const outages = c.createOutages();
    const since = new Date("2026-12-28T02:00:00Z");
    await outages.save({ appName: "ledger", since, reason: "应用没有响应" });
    expect(await outages.list()).toEqual([{ appName: "ledger", since, reason: "应用没有响应" }]);
    await outages.save({ appName: "ledger", since, reason: "数据库没有在运行", escalatedAt: since });
    expect(await outages.list()).toEqual([{ appName: "ledger", since, reason: "数据库没有在运行", escalatedAt: since }]);
    await outages.remove("ledger");
    expect(await outages.list()).toEqual([]);
  });

  it("连续三次打不开才通知负责人,同一次故障只通知一次;超时后告警管理员一次;恢复后通知并自动处理告警", async () => {
    const t = setup(c);
    await t.addApp("ledger");
    await t.addApp("ok");
    t.health.set("ledger", { ok: false, status: 502 });
    await t.rounds(2);
    expect(t.notifier.notices).toEqual([]);
    await t.rounds(1);
    expect(t.kinds()).toEqual(["alice:app.down:ledger"]);
    expect(t.notifier.notices[0]!.notice.message).toBe(
      "应用 ledger 无法访问:应用没有在运行,或没有监听端口(502)。可以让 Agent 查看应用日志,修好后重新发布",
    );
    await t.rounds(27);
    expect(t.notifier.alerts).toEqual([]);
    await t.rounds(20);
    expect(t.kinds()).toHaveLength(1);
    expect(t.notifier.alerts).toEqual([
      { kind: "alert", key: "app-down:ledger", appName: "ledger", message: "应用 ledger 已经 30 分钟无法访问:应用没有在运行,或没有监听端口(502)。负责人 张三" },
    ]);

    t.health.delete("ledger");
    await t.rounds(1);
    expect(t.kinds()).toHaveLength(1);
    await t.rounds(3);
    expect(t.kinds()).toEqual(["alice:app.down:ledger", "alice:app.recovered:ledger"]);
    expect(t.notifier.notices[1]!.notice.message).toBe("应用 ledger 已恢复访问,中断了约 51 分钟");
    expect(t.notifier.resolved).toContainEqual({ key: "app-down:ledger", note: "应用已恢复访问" });
    expect(await t.outages.list()).toEqual([]);
  });

  it("偶尔失败一两次不通知", async () => {
    const t = setup(c);
    await t.addApp("ledger");
    await t.rounds(12, (i) => (i % 3 === 2 ? t.health.delete("ledger") : t.health.set("ledger", { ok: false, status: 0 })));
    expect(t.notifier.notices).toEqual([]);
  });

  it("Ferry 重启后不重复通知,恢复时照常通知和处理告警", async () => {
    const t = setup(c);
    await t.addApp("ledger");
    t.health.set("ledger", { ok: false, status: 0 });
    await t.rounds(35);
    await t.restart();
    expect(t.outageOf("ledger")?.reason).toBe("应用没有响应");
    await t.rounds(10);
    expect(t.kinds()).toHaveLength(1);
    expect(t.notifier.alerts).toHaveLength(1);
    t.health.delete("ledger");
    await t.rounds(2);
    expect(t.kinds()).toHaveLength(2);
    expect(t.notifier.resolved).toContainEqual({ key: "app-down:ledger", note: "应用已恢复访问" });
  });

  it("数据库停了:页面还能打开也算故障,请负责人联系管理员", async () => {
    const t = setup(c);
    await t.addApp("ledger");
    t.platform.runtime.set("db-ledger", GONE);
    await t.rounds(3);
    expect(t.notifier.notices.map((n) => n.notice.message)).toEqual(["应用 ledger 无法访问:数据库没有在运行。请联系平台管理员"]);
  });

  it("平台一个容器都没列出来时当作查询出错,查询报错也不算故障", async () => {
    const t = setup(c);
    await t.addApp("ledger");
    t.platform.runtime.set("app-ledger", GONE).set("db-ledger", GONE);
    await t.rounds(5);
    t.platform.runtimeStatus = async () => {
      throw new Error("Dokploy 连不上");
    };
    await t.rounds(5);
    expect(t.notifier.notices).toEqual([]);
  });

  it("反复重启:检查时刚好能打开也算故障,退出码 137 提示内存;不再退出后恢复。以前退出的容器不算", async () => {
    const t = setup(c);
    await t.addApp("ledger");
    const old = [1, 2, 3, 4].map((n) => ({ id: `old${n}` }));
    t.platform.runtime.set("app-ledger", { ...UP, exits: old });
    await t.rounds(5);
    expect(t.notifier.notices).toEqual([]);
    // Swarm 约 20 秒重启一次,只留最近 5 个
    let n = 0;
    await t.rounds(4, () => {
      n += 3;
      const exits = Array.from({ length: 5 }, (_, i) => ({ id: `t${n - i}`, error: "task: non-zero exit (137)" }));
      t.platform.runtime.set("app-ledger", { ...UP, exits });
    });
    expect(t.notifier.notices.map((x) => x.notice.message)).toEqual([
      "应用 ledger 无法访问:应用在反复退出重启(可能是内存超过上限)。可以让 Agent 查看应用日志,修好后重新发布",
    ]);
    await t.rounds(8);
    expect(t.kinds()).toEqual(["alice:app.down:ledger", "alice:app.recovered:ledger"]);
  });

  it("没上线过、停用、下线的应用不检查;故障中被停用的,告警自动处理、不发恢复通知", async () => {
    const t = setup(c);
    await t.addApp("draft", { liveVersion: undefined });
    await t.addApp("off", { unpublishedAt: new Date() });
    await t.addApp("ledger");
    t.health.set("ledger", { ok: false, status: 502 });
    await t.rounds(35);
    expect(new Set(t.checked)).toEqual(new Set(["ledger"]));
    await t.service.disableApp(ADMIN, "ledger");
    expect((await t.service.listAllApps(ADMIN)).every((a) => !a.outage)).toBe(true);
    await t.rounds(3);
    expect(t.kinds()).toEqual(["alice:app.down:ledger", "alice:app.disabled:ledger"]);
    expect(t.notifier.resolved).toContainEqual({ key: "app-down:ledger", note: "应用已停用、下线或删除" });
    expect(await t.outages.list()).toEqual([]);
  });

  it("正在发布时跳过,发布前的失败次数不算", async () => {
    const t = setup(c);
    await t.addApp("ledger");
    t.health.set("ledger", { ok: false, status: 502 });
    await t.rounds(2);
    const release = {
      id: "r1", kind: "publish", appName: "ledger", ownerId: "alice", version: "v2", state: "BUILDING", history: [], createdAt: new Date(),
      manifest: { name: "ledger", healthcheck: "/healthz" },
    } as never as Parameters<typeof t.store.saveRelease>[0];
    await t.store.saveRelease(release);
    await t.rounds(5);
    expect(t.notifier.notices).toEqual([]);
    await t.store.saveRelease({ ...release, state: "LIVE" });
    await t.rounds(2);
    expect(t.notifier.notices).toEqual([]);
    await t.rounds(1);
    expect(t.kinds()).toEqual(["alice:app.down:ledger"]);
  });

  it("统一入口没有响应:只告警管理员一次,不逐个通知负责人;恢复后告警自动处理", async () => {
    const t = setup(c);
    await t.addApp("ledger");
    await t.addApp("wiki", { ownerId: "bob" });
    t.health.set("ledger", { ok: false, status: 0 }).set("wiki", { ok: false, status: 0 });
    t.setGateway(false);
    await t.rounds(10);
    expect(t.notifier.notices).toEqual([]);
    expect(t.notifier.alerts.map((a) => a.key)).toEqual(["job:访问应用的统一入口"]);
    t.health.clear();
    t.setGateway(true);
    t.notifier.resolved = [];
    await t.rounds(1);
    expect(t.notifier.resolved.map((r) => r.key)).toEqual(["job:访问应用的统一入口"]);
  });

  it("负责人和管理员在应用列表、详情里看到故障", async () => {
    const t = setup(c);
    await t.addApp("ledger");
    t.health.set("ledger", { ok: false, status: 404 });
    await t.rounds(3);
    const outage = { since: "2026-12-28T02:00:00.000Z", reason: "健康检查 /healthz 返回 404" };
    const alice: User = { id: "alice", departments: ["root"], isAdmin: false };
    expect((await t.service.listApps(alice))[0]).toMatchObject({ name: "ledger", outage });
    expect(await t.service.appDetail(alice, "ledger")).toMatchObject({ outage });
    expect((await t.service.listAllApps(ADMIN))[0]).toMatchObject({ outage });
  });
});
