import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeAdapters } from "../adapters/fake";
import type { Notifier } from "../adapters/types";
import { Alerts } from "../alerts";
import { buildServer } from "../api/server";
import { AuditLog } from "../audit/log";
import type { User } from "../identity";
import { PublisherService } from "../service";
import { storeCases, type StoreCase } from "../test/stores";
import { appZip } from "../test/zip";
import { Engine } from "../workflow/engine";
import { NotificationCenter } from "./center";
import { DingTalkNotifier } from "./dingtalk";
import type { NotificationStore } from "./store";

const alice = { id: "local:alice", departments: ["finance"], isAdmin: false };
const bob = { id: "local:bob", departments: ["finance"], isAdmin: false };
const admin = { id: "local:admin", departments: ["root"], isAdmin: true };
const ops = { id: "local:ops", departments: ["root"], isAdmin: true };

let storeCase: StoreCase;

function clock(start = Date.parse("2026-12-18T09:00:00Z")) {
  let t = start;
  return { now: () => new Date(t), advance: (ms: number) => (t += ms) };
}

describe.each(storeCases("ferry_test_notify"))("存储:$name", (c) => {
  beforeAll(() => c.init());
  beforeEach(async () => {
    storeCase = c;
    await c.reset();
  });
  afterAll(() => c.close());

  function center(extra: { senders?: Notifier[]; now?: () => Date } = {}) {
    const audit = new AuditLog(storeCase.createAudit());
    const store = storeCase.createNotifications();
    const names: Record<string, string> = { [admin.id]: "Admin", [ops.id]: "Ops" };
    const notifications = new NotificationCenter(store, extra.senders ?? [], {
      audit,
      nameOf: async (id) => names[id],
      now: extra.now,
      log: () => {},
    });
    return { notifications, store, audit };
  }

  describe("通知和告警", () => {
    it("每人只看得到发给自己的;告警只有管理员看得到,各人各记已读", async () => {
      const { notifications } = center();
      await notifications.notify(alice.id, { kind: "app.disabled", message: "应用 a 已被管理员停用", appName: "a" });
      await notifications.notify(bob.id, { kind: "app.enabled", message: "应用 b 已恢复", appName: "b" });
      await notifications.alert({ kind: "alert", message: "备份失败" }, [admin.id, ops.id]);

      const mine = await notifications.list(alice, { limit: 30 });
      expect(mine.map((n) => [n.message, n.alert, n.read, n.appName])).toEqual([["应用 a 已被管理员停用", false, false, "a"]]);
      expect((await notifications.list(admin, { limit: 30 })).map((n) => n.message)).toEqual(["备份失败"]);
      expect(await notifications.summary(alice)).toEqual({ unread: 1, openAlerts: [] });
      expect((await notifications.summary(admin)).openAlerts.map((n) => n.message)).toEqual(["备份失败"]);

      // 别人的通知标不了已读
      const [bobs] = await notifications.list(bob, { limit: 30 });
      await expect(notifications.markRead(alice, bobs!.id)).rejects.toMatchObject({ code: "not_found" });
      // 非管理员标不了告警
      const [alert] = await notifications.list(admin, { limit: 30 });
      await expect(notifications.markRead(alice, alert!.id)).rejects.toMatchObject({ code: "not_found" });

      // 一位管理员读了,另一位仍是未读
      await notifications.markRead(admin, alert!.id);
      expect((await notifications.summary(admin)).unread).toBe(0);
      expect((await notifications.summary(ops)).unread).toBe(1);
      await notifications.markAllRead(ops);
      expect((await notifications.summary(ops)).unread).toBe(0);
      await notifications.markAllRead(alice);
      expect((await notifications.summary(alice)).unread).toBe(0);
      expect((await notifications.summary(bob)).unread).toBe(1);
    });

    it("管理员处理告警:所有管理员的提示一起消失,记审计日志;非管理员不能处理,处理过的不能再处理", async () => {
      const { notifications, audit } = center();
      await notifications.alert({ kind: "alert", message: "备份失败" }, [admin.id, ops.id]);
      const [alert] = await notifications.list(admin, { limit: 30 });
      await expect(notifications.resolve(alice, alert!.id)).rejects.toMatchObject({ code: "forbidden" });
      await notifications.resolve(ops, alert!.id);
      expect((await notifications.summary(admin)).openAlerts).toEqual([]);
      const [after] = await notifications.list(admin, { limit: 30 });
      expect(after).toMatchObject({ resolvedByName: "Ops" });
      expect((await notifications.summary(ops)).unread).toBe(0);
      await expect(notifications.resolve(admin, alert!.id)).rejects.toMatchObject({ code: "not_found" });
      const [event] = await audit.list({ limit: 10, action: "alert.resolve" });
      expect(event).toMatchObject({ actorId: ops.id, detail: { alertId: alert!.id, message: "备份失败" } });
    });

    it("后台任务恢复正常:那条告警自动处理,不再提示", async () => {
      const { notifications } = center();
      const alerts = new Alerts(notifications, [admin.id], { log: () => {} });
      await alerts.jobStatus("定时备份(应用 crm)", "pg-crm 失败");
      await alerts.jobStatus("把网关接入应用网络", "Traefik 不存在");
      expect((await notifications.summary(admin)).openAlerts).toHaveLength(2);
      await alerts.jobStatus("定时备份(应用 crm)");
      const open = (await notifications.summary(admin)).openAlerts;
      expect(open.map((n) => n.message)).toEqual(["把网关接入应用网络失败:Traefik 不存在"]);
      const resolved = (await notifications.list(admin, { limit: 30 })).find((n) => n.message.startsWith("定时备份"));
      expect(resolved).toMatchObject({ resolvedNote: "定时备份(应用 crm)已恢复正常" });
      expect(resolved?.resolvedByName).toBeUndefined();
    });

    it("Ferry 重启后任务恢复正常:数据库里的告警照样自动处理", async () => {
      const { notifications } = center();
      await new Alerts(notifications, [admin.id], { log: () => {} }).jobStatus("定时备份(应用 crm)", "pg-crm 失败");
      // 新进程里的 Alerts 不记得失败过
      await new Alerts(notifications, [admin.id], { log: () => {} }).jobStatus("定时备份(应用 crm)");
      expect((await notifications.summary(admin)).openAlerts).toEqual([]);
    });

    it("推送到钉钉的类型:默认是别人对应用的操作和告警;管理员选过后按选的(可以都不选),只认已有的类型;重启后还在;记审计", async () => {
      const { notifications, audit } = center();
      await notifications.init();
      expect(notifications.pushKinds()).toEqual([
        "app.visibility", "app.disabled", "app.enabled", "app.notify", "app.deleted", "app.transfer_in", "app.transfer_out", "app.down", "app.recovered", "app.storage", "alert", "alert.company",
      ]);
      await expect(notifications.setPushKinds(alice, ["alert"])).rejects.toMatchObject({ code: "forbidden" });
      await expect(notifications.setPushKinds(admin, ["alert", "nope"])).rejects.toThrow("nope");
      await notifications.setPushKinds(admin, ["alert", "release.failed", "alert"]);
      expect(notifications.pushKinds()).toEqual(["release.failed", "alert"]);
      const [event] = await audit.list({ limit: 10, action: "notification.config" });
      expect(event).toMatchObject({ actorId: admin.id, detail: { added: ["release.failed"] } });
      expect((event!.detail.removed as string[]).length).toBe(11);

      const restarted = center().notifications;
      await restarted.init();
      expect(restarted.pushKinds()).toEqual(["release.failed", "alert"]);
      await notifications.setPushKinds(admin, []);
      expect(notifications.pushKinds()).toEqual([]);
    });

    it("翻页:从新到旧,before 之前的", async () => {
      const { notifications } = center();
      for (let i = 1; i <= 5; i++) await notifications.notify(alice.id, { kind: "release.live", message: `第 ${i} 条` });
      const first = await notifications.list(alice, { limit: 2 });
      expect(first.map((n) => n.message)).toEqual(["第 5 条", "第 4 条"]);
      const next = await notifications.list(alice, { limit: 2, beforeId: first[1]!.id });
      expect(next.map((n) => n.message)).toEqual(["第 3 条", "第 2 条"]);
    });

    it("清理:已读超过 180 天的通知和已处理超过 180 天的告警;没读的、没处理的留着", async () => {
      const time = clock();
      const { notifications } = center({ now: time.now });
      await notifications.notify(alice.id, { kind: "release.live", message: "读过的" });
      await notifications.notify(alice.id, { kind: "release.live", message: "没读的" });
      await notifications.alert({ kind: "alert", message: "处理过的" }, [admin.id]);
      await notifications.alert({ kind: "alert", message: "没处理的" }, [admin.id]);
      const list = await notifications.list(admin, { limit: 30 });
      await notifications.resolve(admin, list.find((n) => n.message === "处理过的")!.id);
      const read = (await notifications.list(alice, { limit: 30 })).find((n) => n.message === "读过的")!;
      await notifications.markRead(alice, read.id);

      time.advance(179 * 86_400_000);
      expect(await notifications.prune()).toBe(0);
      time.advance(2 * 86_400_000);
      expect(await notifications.prune()).toBe(2);
      expect((await notifications.list(alice, { limit: 30 })).map((n) => n.message)).toEqual(["没读的"]);
      expect((await notifications.list(admin, { limit: 30 })).map((n) => n.message)).toEqual(["没处理的"]);
    });

    it("存储出错、发送方式出错都不抛出,其他发送方式照常", async () => {
      const store = storeCase.createNotifications();
      const broken: NotificationStore = Object.assign(Object.create(store) as NotificationStore, {
        addNotice: async () => {
          throw new Error("数据库断开");
        },
        addAlert: async () => {
          throw new Error("数据库断开");
        },
      });
      const sent: string[] = [];
      const failing: Notifier = {
        notify: async () => {
          throw new Error("钉钉超时");
        },
        alert: async () => {
          throw new Error("钉钉超时");
        },
      };
      const ok: Notifier = {
        notify: async (_u, n) => void sent.push(n.message),
        alert: async (a) => void sent.push(a.message),
      };
      const logs: string[] = [];
      const notifications = new NotificationCenter(broken, [failing, ok], { log: (m) => logs.push(m) });
      await expect(notifications.notify(alice.id, { kind: "release.live", message: "x" })).resolves.toBeUndefined();
      await expect(notifications.alert({ kind: "alert", message: "y" }, [admin.id])).resolves.toBeUndefined();
      await notifications.drain();
      expect(sent).toEqual(["x", "y"]);
      expect(logs.join("\n")).toContain("数据库断开");
      expect(logs.join("\n")).toContain("钉钉超时");
    });
  });

  describe("业务流程里的通知", () => {
    const MANIFEST = "name: ledger\ntemplate: static\nvisibility: self\n";

    function setup(options: { brokenStore?: boolean } = {}) {
      const store = storeCase.create();
      const adapters = createFakeAdapters();
      adapters.directory.replace({
        departments: [
          { id: "root", parentId: null, name: "公司" },
          { id: "finance", parentId: "root", name: "财务部" },
        ],
        users: [
          { id: alice.id, name: "Alice", active: true, departmentIds: ["finance"] },
          { id: bob.id, name: "Bob", active: true, departmentIds: ["finance"] },
          { id: admin.id, name: "Admin", active: true, departmentIds: ["root"], isAdmin: true },
        ],
      });
      let notificationStore = storeCase.createNotifications();
      if (options.brokenStore) {
        notificationStore = Object.assign(Object.create(notificationStore) as NotificationStore, {
          addNotice: async () => {
            throw new Error("数据库断开");
          },
        });
      }
      const notifications = new NotificationCenter(notificationStore, [], { log: () => {} });
      adapters.notifier = notifications as never;
      const alerts = new Alerts(notifications, [admin.id], { log: () => {} });
      const service = new PublisherService(store, new Engine(store, adapters, { maxFixAttempts: 3, alerts }), adapters, {
        appsDomain: "apps.test",
        maxAppsPerUser: 5,
        publicUrl: "http://ferry.test",
        uploadTtlMs: 60_000,
        alerts,
      });
      async function publish(user: User = alice) {
        const prepared = await service.prepareApp(user, "ledger");
        await service.receiveUpload(prepared.uploadUrl.split("/").pop()!, appZip(MANIFEST, "v1"));
        const { releaseId } = await service.publish(user, { name: "ledger", version: prepared.version });
        await service.settle(releaseId);
        return releaseId;
      }
      return { service, notifications, publish };
    }

    it("发布成功、停用、恢复、下线都通知负责人,带应用名和发布单", async () => {
      const { service, notifications, publish } = setup();
      const releaseId = await publish();
      await service.disableApp(admin, "ledger", "测试");
      await service.enableApp(admin, "ledger");
      await service.unpublish(alice, "ledger");
      const items = await notifications.list(alice, { limit: 30 });
      expect(items.map((n) => n.kind)).toEqual(["app.unpublished", "app.enabled", "app.disabled", "release.live"]);
      expect(items.every((n) => n.appName === "ledger" && !n.alert)).toBe(true);
      expect(items.at(-1)?.releaseId).toBe(releaseId);
    });

    it("改为全公司可见:告警管理员;已经是全公司可见、改为别的不告警", async () => {
      const { service, notifications, publish } = setup();
      await publish();
      await service.setVisibility(alice, "ledger", "department");
      expect((await notifications.summary(admin)).openAlerts).toEqual([]);
      await service.setVisibility(alice, "ledger", "company");
      await service.setVisibility(alice, "ledger", "company");
      const open = (await notifications.summary(admin)).openAlerts;
      expect(open.map((n) => [n.kind, n.appName, n.message])).toEqual([
        ["alert.company", "ledger", "Alice把应用 ledger(负责人 Alice)改为了全公司可见"],
      ]);
    });

    it("通知存不进去:下线照常完成", async () => {
      const { service, publish } = setup({ brokenStore: true });
      await publish();
      const view = await service.unpublish(alice, "ledger");
      expect(view.unpublished).toBe(true);
    });

    it("接口:只走网页登录;每人只看自己的;非管理员看不到告警、处理不了", async () => {
      const { service, notifications, publish } = setup();
      await publish();
      await notifications.alert({ kind: "alert", message: "备份失败" }, [admin.id]);
      const users: Record<string, User> = { alice, bob, admin };
      const channels: string[] = [];
      const app = buildServer(
        service,
        async (req, channel) => {
          channels.push(channel);
          return users[req.headers["x-test-user"] as string]!;
        },
        { maxArchiveBytes: 1024 * 1024, notifications },
      );
      app.log.level = "silent";
      const get = (user: string, url: string) => app.inject({ method: "GET", url, headers: { "x-test-user": user } });
      const post = (user: string, url: string) => app.inject({ method: "POST", url, headers: { "x-test-user": user } });

      const mine = (await get("alice", "/api/notifications")).json().items;
      expect(mine.map((n: { kind: string }) => n.kind)).toEqual(["release.live"]);
      expect((await get("bob", "/api/notifications")).json().items).toEqual([]);
      expect((await get("bob", "/api/notifications/summary")).json()).toEqual({ unread: 0, openAlerts: [] });
      const adminSummary = (await get("admin", "/api/notifications/summary")).json();
      expect(adminSummary.openAlerts).toHaveLength(1);

      expect((await post("bob", `/api/notifications/${mine[0].id}/read`)).statusCode).toBe(404);
      expect((await post("alice", `/api/notifications/${mine[0].id}/read`)).statusCode).toBe(200);
      expect((await get("alice", "/api/notifications/summary")).json().unread).toBe(0);
      const alertId = adminSummary.openAlerts[0].id;
      expect((await post("alice", `/api/notifications/${alertId}/resolve`)).statusCode).toBe(403);
      expect((await post("admin", `/api/notifications/${alertId}/resolve`)).statusCode).toBe(200);
      expect((await post("admin", "/api/notifications/read-all")).statusCode).toBe(200);
      expect((await post("admin", "/api/notifications/abc/read")).statusCode).toBe(400);
      expect((await get("alice", "/api/admin/notification-settings")).statusCode).toBe(403);
      const postJson = (user: string, url: string, body: unknown) =>
        app.inject({ method: "POST", url, headers: { "x-test-user": user }, payload: body as object });
      expect((await postJson("alice", "/api/admin/notification-settings", { pushKinds: [] })).statusCode).toBe(403);
      const saved = (await postJson("admin", "/api/admin/notification-settings", { pushKinds: ["alert"] })).json();
      expect(saved).toEqual({ pushKinds: ["alert"], appNotify: { enabled: true, dailyLimit: 500 }, dingtalkReady: false });
      expect((await get("admin", "/api/admin/notification-settings")).json().pushKinds).toEqual(["alert"]);
      expect(new Set(channels)).toEqual(new Set(["console"]));
    });
  });
});

describe("钉钉工作通知", () => {
  function setup(configured = true) {
    const sent: { userIds: readonly string[]; content: string }[] = [];
    const ids: Record<string, string> = { [alice.id]: "dt-alice", [admin.id]: "dt-admin", [ops.id]: "dt-admin" };
    const notifier = new DingTalkNotifier({
      messenger: () => (configured ? { send: async (userIds, content) => void sent.push({ userIds, content }) } : undefined),
      dingtalkIdOf: (id) => ids[id],
      consoleUrl: "https://ferry.example.com/",
      now: () => new Date("2026-12-18T01:30:00Z"),
    });
    return { notifier, sent };
  }

  it("只推送别人对你的应用做的事和告警;带控制台链接和北京时间", async () => {
    const { notifier, sent } = setup();
    await notifier.notify(alice.id, { kind: "release.live", message: "应用 a 已发布" });
    await notifier.notify(alice.id, { kind: "app.unpublished", message: "应用 a 已下线" });
    await notifier.notify(alice.id, { kind: "app.disabled", message: "应用 a 已被管理员停用" });
    expect(sent).toEqual([
      { userIds: ["dt-alice"], content: "【Ferry】应用 a 已被管理员停用\nhttps://ferry.example.com/console/\n12-18 09:30" },
    ]);
  });

  it("告警一次发给所有有钉钉账号的管理员,去重;没有钉钉账号的人、没配好时不发", async () => {
    const { notifier, sent } = setup();
    await notifier.alert({ kind: "alert", message: "备份失败" }, [admin.id, ops.id, "local:nobody"]);
    expect(sent).toEqual([{ userIds: ["dt-admin"], content: expect.stringContaining("告警:备份失败") }]);
    await notifier.notify(bob.id, { kind: "app.disabled", message: "x" });
    expect(sent).toHaveLength(1);
    const off = setup(false);
    await off.notifier.alert({ kind: "alert", message: "备份失败" }, [admin.id]);
    expect(off.sent).toEqual([]);
  });

  it("按管理员选的类型推送,每次发送前现取", async () => {
    const sent: string[] = [];
    let kinds: string[] = ["release.live"];
    const notifier = new DingTalkNotifier({
      messenger: () => ({ send: async (_ids, c) => void sent.push(c) }),
      pushKinds: () => kinds as never,
      dingtalkIdOf: () => "dt",
    });
    await notifier.notify(alice.id, { kind: "release.live", message: "已发布" });
    await notifier.alert({ kind: "alert", message: "备份失败" }, [admin.id]);
    kinds = ["alert"];
    await notifier.notify(alice.id, { kind: "release.live", message: "又发布" });
    await notifier.alert({ kind: "alert", message: "备份又失败" }, [admin.id]);
    expect(sent.map((c) => c.split("\n")[0])).toEqual(["【Ferry】已发布", "【Ferry】告警:备份又失败"]);
  });

  it("很长的内容截断到钉钉的长度限制以内", async () => {
    const { notifier, sent } = setup();
    await notifier.alert({ kind: "alert", message: "错".repeat(3000) }, [admin.id]);
    expect(Buffer.byteLength(sent[0]!.content)).toBeLessThan(2048);
    expect(sent[0]!.content).toContain("…");
  });

  it("推送很慢时不等它:通知马上存好、调用方马上返回", async () => {
    const store = new (await import("./store")).MemoryNotificationStore();
    const center = new NotificationCenter(store, [], { log: () => {} });
    let release!: () => void;
    const sent: string[] = [];
    center.addSender(
      new DingTalkNotifier({
        messenger: () => ({ send: async (_ids, c) => { await new Promise<void>((r) => (release = r)); sent.push(c); } }),
        dingtalkIdOf: () => "dt",
      }),
    );
    await center.notify(alice.id, { kind: "app.disabled", message: "应用 a 已被管理员停用" });
    expect(await center.summary(alice)).toMatchObject({ unread: 1 });
    expect(sent).toEqual([]);
    release();
    await center.drain();
    expect(sent).toHaveLength(1);
  });

  it("推送失败不影响站内通知", async () => {
    const store = new (await import("./store")).MemoryNotificationStore();
    const logs: string[] = [];
    const center = new NotificationCenter(store, [], { log: (m) => logs.push(m) });
    center.addSender(
      new DingTalkNotifier({
        messenger: () => ({ send: async () => { throw new Error("钉钉接口返回错误 60011"); } }),
        dingtalkIdOf: () => "dt",
      }),
    );
    await center.notify(alice.id, { kind: "app.disabled", message: "应用 a 已被管理员停用" });
    await center.drain();
    expect(await center.summary(alice)).toMatchObject({ unread: 1 });
    expect(logs.join("\n")).toContain("60011");
  });
});
