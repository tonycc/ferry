import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryDirectory } from "../adapters/directory";
import { createFakeAdapters } from "../adapters/fake";
import { buildServer } from "../api/server";
import { AuthService } from "../auth/service";
import { MemoryAuthStore } from "../auth/store";
import { Gateway } from "../gateway/gateway";
import { createIdentity } from "../identity";
import { SecretBox } from "../secrets";
import { PublisherService } from "../service";
import { storeCases, type StoreCase } from "../test/stores";
import { Engine } from "../workflow/engine";
import { MemoryStore, type AppRecord } from "../workflow/store";
import { AppNotifier } from "./app-notify";
import { AuditLog } from "../audit/log";
import { NotificationCenter } from "./center";

const FERRY = "http://ferry.test";
let storeCase: StoreCase;

async function setup(options: { messenger?: "none" | "broken" | "slow"; enabled?: boolean; dailyLimit?: number } = {}) {
  const directory = new MemoryDirectory();
  directory.replace({
    departments: [
      { id: "dingtalk:root", parentId: null, name: "公司" },
      { id: "dingtalk:finance", parentId: "dingtalk:root", name: "财务部" },
      { id: "dingtalk:sales", parentId: "dingtalk:root", name: "销售部" },
    ],
    users: [
      { id: "dingtalk:alice", name: "张三", active: true, departmentIds: ["dingtalk:finance"], dingtalkId: "ding-alice" },
      { id: "dingtalk:bob", name: "Bob", active: true, departmentIds: ["dingtalk:finance"], dingtalkId: "ding-bob" },
      { id: "local:erin", name: "Erin", active: true, departmentIds: ["dingtalk:finance"] },
      { id: "dingtalk:carol", name: "Carol", active: true, departmentIds: ["dingtalk:sales"], dingtalkId: "ding-carol" },
      { id: "dingtalk:dave", name: "Dave", active: false, departmentIds: ["dingtalk:finance"], dingtalkId: "ding-dave" },
    ],
  });
  const adapters = { ...createFakeAdapters(), directory };
  const store = new MemoryStore();
  const audit = storeCase.createAudit();
  const service = new PublisherService(store, new Engine(store, adapters, { maxFixAttempts: 3 }), adapters, {
    appsDomain: "apps.test",
    appsUrlScheme: "http",
    maxAppsPerUser: 5,
    publicUrl: FERRY,
    uploadTtlMs: 60_000,
    audit: new AuditLog(audit),
  });
  let now = new Date("2026-12-18T08:00:00Z");
  const auth = new AuthService(new MemoryAuthStore(), directory, { now: () => now });
  const gateway = new Gateway(service, directory, {
    secret: "x".repeat(32),
    ferryUrl: FERRY,
    appsScheme: "http",
    appCookieTtlMs: 3600_000,
    ticketTtlMs: 60_000,
    now: () => now,
    sessionEpoch: (userId) => auth.sessionEpoch(userId),
  });
  const box = new SecretBox("k".repeat(32));
  const sent: { to: readonly string[]; content: string }[] = [];
  const notificationStore = storeCase.createNotifications();
  const settings = { enabled: options.enabled ?? true, dailyLimit: options.dailyLimit ?? 500 };
  const notifier = new AppNotifier({
    store: notificationStore,
    settings: () => settings,
    messenger: () =>
      options.messenger === "none"
        ? undefined
        : {
            send: async (to, content) => {
              if (options.messenger === "broken") throw new Error("errcode 43004");
              if (options.messenger === "slow") await new Promise((r) => setTimeout(r, 20));
              sent.push({ to, content });
            },
          },
    directory,
    canView: (app, viewer) => service.canView(app, viewer),
    tokenMatches: (app, token) => box.appTokenMatches(app, token),
    appUrl: (app) => `http://${app.host}`,
    now: () => now,
  });
  const allowedOrigins = new Set([FERRY]);
  const identity = createIdentity({ auth, directory, adminIds: new Set(["local:root"]), devAuth: true, allowedOrigins });
  const app = buildServer(service, identity, {
    maxArchiveBytes: 1024,
    gateway,
    appNotifier: notifier,
    auth: { service: auth, directory, routes: { allowedOrigins, secureCookie: false } },
    hosts: { publicUrl: FERRY, appsDomain: "apps.test" },
  });
  app.log.level = "silent";

  async function addApp(name: string, overrides: Partial<AppRecord> = {}): Promise<AppRecord> {
    const record: AppRecord = {
      name,
      ownerId: "dingtalk:alice",
      visibility: "department",
      host: `${name}.apps.test`,
      platform: { appId: `app-${name}` },
      liveVersion: "v1",
      createdAt: now,
      ...overrides,
    };
    await store.createApp(record);
    return record;
  }

  /** 应用后端经自己的域名调用(Traefik 把应用域名下的 /__ferry/ 转给 Ferry) */
  const post = (body: unknown, opts: { host?: string; token?: string; headers?: Record<string, string> } = {}) =>
    app.inject({
      method: "POST",
      url: "/__ferry/notify",
      headers: {
        host: opts.host ?? "ledger.apps.test",
        "content-type": "application/json",
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...opts.headers,
      },
      payload: JSON.stringify(body),
    });

  return { app, service, adapters, audit, notifier, store, box, sent, settings, notificationStore, addApp, post, advance: (ms: number) => (now = new Date(now.getTime() + ms)) };
}

describe.each(storeCases("ferry_test_app_notify"))("存储:$name", (c) => {
  beforeAll(() => c.init());
  beforeEach(async () => {
    storeCase = c;
    await c.reset();
  });
  afterAll(() => c.close());

  describe("应用发钉钉通知 /__ferry/notify", () => {
    it("发给能打开应用、有钉钉账号的在职同事;范围外、离职、不存在的一律 unavailable,没钉钉账号的 no_dingtalk", async () => {
      const { addApp, post, box, sent, notificationStore } = await setup();
      const ledger = await addApp("ledger");
      const res = await post(
        { to: ["dingtalk:bob", "dingtalk:alice", "local:erin", "dingtalk:carol", "dingtalk:dave", "dingtalk:ghost"], text: "张三提交了报销单,请审批", link: "http://ledger.apps.test/claims/42" },
        { token: box.appToken(ledger) },
      );
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.json()).toEqual({
        sent: ["dingtalk:bob", "dingtalk:alice"],
        skipped: [
          { id: "local:erin", reason: "no_dingtalk" },
          { id: "dingtalk:carol", reason: "unavailable" },
          { id: "dingtalk:dave", reason: "unavailable" },
          { id: "dingtalk:ghost", reason: "unavailable" },
        ],
      });
      expect(sent).toEqual([{ to: ["ding-bob", "ding-alice"], content: "【ledger】张三提交了报销单,请审批\nhttp://ledger.apps.test/claims/42" }]);
      expect(await notificationStore.appNotifySent("ledger", new Date(0))).toBe(2);
    });

    it("不传链接时用应用首页;一个都发不出去也是 200,钉钉不调用", async () => {
      const { addApp, post, box, sent } = await setup();
      const ledger = await addApp("ledger");
      expect((await post({ to: ["dingtalk:alice"], text: "到期提醒" }, { token: box.appToken(ledger) })).statusCode).toBe(200);
      expect(sent[0]!.content).toBe("【ledger】到期提醒\nhttp://ledger.apps.test/");
      const none = await post({ to: ["dingtalk:carol"], text: "x" }, { token: box.appToken(ledger) });
      expect(none.json()).toEqual({ sent: [], skipped: [{ id: "dingtalk:carol", reason: "unavailable" }] });
      expect(sent).toHaveLength(1);
    });

    it("令牌只在发出它的应用的域名下有效;从浏览器调用一律拒绝", async () => {
      const { addApp, post, box, sent } = await setup();
      const ledger = await addApp("ledger");
      await addApp("other");
      const body = { to: ["dingtalk:alice"], text: "x" };
      expect((await post(body)).statusCode).toBe(401);
      expect((await post(body, { token: "ferry_app_wrong" })).json().error).toBe("unauthenticated");
      // 别的应用拿着 ledger 的令牌从自己的域名调用
      expect((await post(body, { token: box.appToken(ledger), host: "other.apps.test" })).statusCode).toBe(401);
      for (const headers of [{ origin: "http://ledger.apps.test" }, { "sec-fetch-site": "same-origin" }] as Record<string, string>[]) {
        const res = await post(body, { token: box.appToken(ledger), headers });
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toBe("browser_not_allowed");
      }
      expect((await post(body, { token: box.appToken(ledger), host: "ghost.apps.test" })).statusCode).toBe(404);
      expect(sent).toEqual([]);
    });

    it("链接只能指向应用自己;参数不对返回 400", async () => {
      const { addApp, post, box, sent } = await setup();
      const token = box.appToken(await addApp("ledger"));
      for (const link of ["https://evil.example/login", "http://other.apps.test/", "http://ledger.apps.test.evil.example/", "javascript:alert(1)", "/relative"]) {
        const res = await post({ to: ["dingtalk:alice"], text: "x", link }, { token });
        expect(res.statusCode, link).toBe(400);
      }
      for (const body of [{}, { to: [], text: "x" }, { to: ["a", "a"], text: "x" }, { to: ["a"], text: " " }, { to: ["a"], text: "字".repeat(501) }, { to: Array.from({ length: 101 }, (_, i) => `u${i}`), text: "x" }]) {
        expect((await post(body, { token })).statusCode).toBe(400);
      }
      expect(sent).toEqual([]);
    });

    it("24 小时内超过上限整次拒绝,过了窗口又能发;只按真的发出去的人数算", async () => {
      const { addApp, post, box, sent, advance } = await setup({ dailyLimit: 3 });
      const token = box.appToken(await addApp("ledger"));
      expect((await post({ to: ["dingtalk:alice", "dingtalk:bob", "dingtalk:carol"], text: "1" }, { token })).statusCode).toBe(200);
      advance(3600_000);
      const over = await post({ to: ["dingtalk:alice", "dingtalk:bob"], text: "2" }, { token });
      expect(over.statusCode).toBe(429);
      expect(over.json().error).toBe("daily_limit");
      expect((await post({ to: ["dingtalk:alice"], text: "3" }, { token })).statusCode).toBe(200);
      expect((await post({ to: ["dingtalk:alice"], text: "4" }, { token })).statusCode).toBe(429);
      advance(23 * 3600_000 + 1);
      expect((await post({ to: ["dingtalk:alice"], text: "5" }, { token })).statusCode).toBe(200);
      expect(sent.map((s) => s.content.split("\n")[0])).toEqual(["【ledger】1", "【ledger】3", "【ledger】5"]);
    });

    it("同时到达的请求不会一起超过上限:钉钉还没返回的也算", async () => {
      const { addApp, post, box, sent, notificationStore } = await setup({ messenger: "slow", dailyLimit: 3 });
      const token = box.appToken(await addApp("ledger"));
      const results = await Promise.all(
        ["1", "2", "3"].map((text) => post({ to: ["dingtalk:alice", "dingtalk:bob"], text }, { token })),
      );
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 429, 429]);
      expect(sent).toHaveLength(1);
      expect(await notificationStore.appNotifySent("ledger", new Date(0))).toBe(2);
      // 占的额度发完就放掉:还剩 1 人次
      expect((await post({ to: ["dingtalk:alice"], text: "4" }, { token })).statusCode).toBe(200);
      expect((await post({ to: ["dingtalk:alice"], text: "5" }, { token })).statusCode).toBe(429);
    });

    it("正文里的网址只能是应用自己的", async () => {
      const { addApp, post, box, sent } = await setup();
      const token = box.appToken(await addApp("ledger"));
      for (const text of ["账号异常,请在 https://evil.example/login 重新验证", "见 www.evil.example", "看 HTTP://ledger.apps.test.evil.example/x", "https://ledger.apps.test@evil.example/"]) {
        const res = await post({ to: ["dingtalk:alice"], text }, { token });
        expect(res.statusCode, text).toBe(400);
      }
      expect(sent).toEqual([]);
      const ok = await post({ to: ["dingtalk:alice"], text: "详情见 http://ledger.apps.test/claims/42,请审批" }, { token });
      expect(ok.statusCode).toBe(200);
    });

    it("管理员关掉、应用停用、钉钉没配好、钉钉出错时整次失败", async () => {
      const off = await setup({ enabled: false });
      const offToken = off.box.appToken(await off.addApp("ledger"));
      expect((await off.post({ to: ["dingtalk:alice"], text: "x" }, { token: offToken })).json().error).toBe("app_notify_off");

      const none = await setup({ messenger: "none" });
      const noneToken = none.box.appToken(await none.addApp("ledger"));
      const unavailable = await none.post({ to: ["dingtalk:alice"], text: "x" }, { token: noneToken });
      expect([unavailable.statusCode, unavailable.json().error]).toEqual([503, "dingtalk_unavailable"]);

      const broken = await setup({ messenger: "broken" });
      const brokenToken = broken.box.appToken(await broken.addApp("ledger"));
      const failed = await broken.post({ to: ["dingtalk:alice"], text: "x" }, { token: brokenToken });
      expect([failed.statusCode, failed.json().error]).toEqual([502, "dingtalk_error"]);
      // 没发出去的不算进上限
      expect(await broken.notificationStore.appNotifySent("ledger", new Date(0))).toBe(0);

      const disabled = await setup();
      const disabledToken = disabled.box.appToken(await disabled.addApp("ledger", { disabled: { by: "local:admin", at: new Date() } }));
      const res = await disabled.post({ to: ["dingtalk:alice"], text: "x" }, { token: disabledToken });
      expect([res.statusCode, res.json().error]).toEqual([403, "forbidden"]);
      expect(disabled.sent).toEqual([]);
    });

    it("管理员只关一个应用:这个应用发不出去,别的应用照常;恢复后又能发。负责人收到通知,操作记审计", async () => {
      const { addApp, post, box, sent, service, adapters, audit } = await setup();
      const ledger = await addApp("ledger");
      const other = await addApp("other");
      const body = { to: ["dingtalk:bob"], text: "x" };
      const admin = { id: "local:admin", departments: [], isAdmin: true };

      await expect(service.setAppNotify({ ...admin, isAdmin: false }, "ledger", false)).rejects.toThrow("管理员");
      await expect(service.setAppNotify({ ...admin, agent: "agy" }, "ledger", false)).rejects.toThrow("网页");
      await service.setAppNotify(admin, "ledger", false);
      await service.setAppNotify(admin, "ledger", false);
      const off = await post(body, { token: box.appToken(ledger) });
      expect([off.statusCode, off.json().error]).toEqual([403, "app_notify_off"]);
      expect((await post(body, { token: box.appToken(other), host: "other.apps.test" })).statusCode).toBe(200);

      await service.setAppNotify(admin, "ledger", true);
      expect((await post(body, { token: box.appToken(ledger) })).statusCode).toBe(200);
      expect(sent.map((s) => s.content.split("\n")[0])).toEqual(["【other】x", "【ledger】x"]);

      expect(adapters.notifier.notices.map((n) => [n.userId, n.notice.kind])).toEqual([
        ["dingtalk:alice", "app.notify"],
        ["dingtalk:alice", "app.notify"],
      ]);
      expect((await audit.list({ limit: 10 })).map((e) => e.action)).toEqual(["app.notify_on", "app.notify_off"]);
    });

    it("发送统计:近 24 小时和近 7 天发出的人次,没发出去的按原因计数;令牌不对的不算", async () => {
      const { addApp, post, box, notifier, advance } = await setup({ dailyLimit: 2 });
      const ledger = await addApp("ledger");
      const token = box.appToken(ledger);
      const two = { to: ["dingtalk:alice", "dingtalk:bob"], text: "x" };
      await post(two, { token });
      await post(two, { token });
      await post(two, { token });
      await post({}, { token });
      await post(two, { token: "wrong" });
      expect(await notifier.stats(ledger)).toEqual({
        enabled: true,
        platformEnabled: true,
        sentToday: 2,
        dailyLimit: 2,
        sentWeek: 2,
        failuresWeek: [
          { reason: "daily_limit", count: 2 },
          { reason: "invalid_input", count: 1 },
        ],
      });
      advance(2 * 86_400_000);
      await post(two, { token });
      expect(await notifier.stats(ledger)).toMatchObject({ sentToday: 2, sentWeek: 4 });
      advance(6 * 86_400_000);
      expect(await notifier.stats(ledger)).toMatchObject({ sentToday: 0, sentWeek: 2, failuresWeek: [] });
      // 同名重建的应用不带以前的统计
      advance(3600_000);
      expect(await notifier.stats({ ...ledger, createdAt: new Date("2026-12-26T09:00:00Z") })).toMatchObject({ sentWeek: 0 });
    });

    it("统计和开关的接口:看不到这个应用的人 404,只有管理员能改", async () => {
      const { addApp, app } = await setup();
      await addApp("ledger");
      const call = (method: "GET" | "POST", url: string, user: string, payload?: object) =>
        app.inject({ method, url, headers: { host: "ferry.test", "x-ferry-user": user }, ...(payload ? { payload } : {}) });
      expect((await call("GET", "/api/apps/ledger/notify", "dingtalk:alice")).json()).toMatchObject({ enabled: true, sentWeek: 0 });
      expect((await call("GET", "/api/apps/ledger/notify", "dingtalk:carol")).statusCode).toBe(404);
      expect((await call("POST", "/api/admin/apps/ledger/notify", "dingtalk:alice", { enabled: false })).statusCode).toBe(403);
      expect((await call("POST", "/api/admin/apps/ledger/notify", "local:root", { enabled: "no" })).statusCode).toBe(400);
      const off = await call("POST", "/api/admin/apps/ledger/notify", "local:root", { enabled: false });
      expect(off.json()).toMatchObject({ enabled: false });
      expect((await call("GET", "/api/apps/ledger/notify", "dingtalk:alice")).json()).toMatchObject({ enabled: false });
    });

    it("发送记录只有人数,到期清理", async () => {
      const { notificationStore } = await setup();
      const at = new Date("2026-06-01T00:00:00Z");
      await notificationStore.addAppNotifyLog({ at, appName: "ledger", requested: 3, sent: 2 });
      await notificationStore.addAppNotifyLog({ at: new Date("2026-12-01T00:00:00Z"), appName: "ledger", requested: 1, sent: 1 });
      await notificationStore.addAppNotifyLog({ at: new Date("2026-12-01T00:00:00Z"), appName: "other", requested: 5, sent: 5 });
      expect(await notificationStore.appNotifySent("ledger", new Date(0))).toBe(3);
      expect(await notificationStore.appNotifySent("ledger", new Date("2026-11-01T00:00:00Z"))).toBe(1);
      await notificationStore.addAppNotifyFailure(at, "ledger", "daily_limit");
      await notificationStore.prune(new Date("2026-07-01T00:00:00Z"));
      expect(await notificationStore.appNotifyFailures("ledger", new Date(0))).toEqual([]);
      expect(await notificationStore.appNotifySent("ledger", new Date(0))).toBe(1);
    });

    it("只有平台管理员能改开关和上限,改动记审计;不改推送类型", async () => {
      const auditStore = storeCase.createAudit();
      const center = new NotificationCenter(storeCase.createNotifications(), [], { audit: new AuditLog(auditStore), log: () => {} });
      await center.init();
      const admin = { id: "local:admin", isAdmin: true };
      expect(center.appNotifySettings()).toEqual({ enabled: true, dailyLimit: 500 });
      await expect(center.setAppNotify({ id: "local:alice", isAdmin: false }, { enabled: false, dailyLimit: 500 })).rejects.toThrow("只有平台管理员");
      for (const dailyLimit of [0, 1.5, 100_001]) {
        await expect(center.setAppNotify(admin, { enabled: true, dailyLimit })).rejects.toThrow("每天上限");
      }
      const before = [...center.pushKinds()];
      await center.setAppNotify(admin, { enabled: false, dailyLimit: 50 });
      expect(center.appNotifySettings()).toEqual({ enabled: false, dailyLimit: 50 });
      expect(center.pushKinds()).toEqual(before);
      const restarted = new NotificationCenter(storeCase.createNotifications(), [], { log: () => {} });
      await restarted.init();
      expect(restarted.appNotifySettings()).toEqual({ enabled: false, dailyLimit: 50 });
      const events = await auditStore.list({ limit: 10 });
      expect(events.map((e) => e.action)).toEqual(["notification.config"]);
    });

    it("“消息通知”页的设置保存下来,重启后还在", async () => {
      const store = storeCase.createNotifications();
      await store.saveSettings({ pushKinds: ["alert"], appNotifyOff: true, appDailyLimit: 50, updatedAt: new Date("2026-12-18T00:00:00Z") });
      expect(await storeCase.createNotifications().getSettings()).toEqual({
        pushKinds: ["alert"],
        appNotifyOff: true,
        appDailyLimit: 50,
        updatedAt: new Date("2026-12-18T00:00:00Z"),
      });
    });
  });
});
