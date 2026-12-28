import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryDirectory } from "../adapters/directory";
import { createFakeAdapters } from "../adapters/fake";
import { Alerts } from "../alerts";
import { buildServer } from "../api/server";
import { AuditLog } from "../audit/log";
import { AuthService } from "../auth/service";
import { MemoryAuthStore } from "../auth/store";
import { Gateway } from "../gateway/gateway";
import { createIdentity } from "../identity";
import { AppNotifier } from "../notify/app-notify";
import { SecretBox } from "../secrets";
import { PublisherService } from "../service";
import { storeCases, type StoreCase } from "../test/stores";
import { Engine } from "../workflow/engine";
import { MemoryStore, type AppRecord } from "../workflow/store";
import { AppStorage, DEFAULT_FILES_LIMIT_BYTES, formatSize } from "./app-storage";

const FERRY = "http://ferry.test";
const GB = 1024 ** 3;
const ADMIN = { id: "local:root", departments: [], isAdmin: true };
let storeCase: StoreCase;

async function setup() {
  const directory = new MemoryDirectory();
  directory.replace({
    departments: [{ id: "root", parentId: null, name: "公司" }],
    users: ["alice", "bob"].map((id) => ({ id, name: id === "alice" ? "爱丽丝" : id, active: true, departmentIds: ["root"] })),
  });
  const adapters = { ...createFakeAdapters(), directory };
  const { notifier, platform } = adapters;
  const store = new MemoryStore();
  const auditStore = storeCase.createAudit();
  const audit = new AuditLog(auditStore);
  const alerts = new Alerts(notifier, ["local:root"], { log: () => {} });
  const storageStore = storeCase.createStorage();
  const create = () => new AppStorage({ store: storageStore, apps: store, directory, platform, notifier, alerts, audit });
  const storage = create();
  await storage.init();
  const service = new PublisherService(store, new Engine(store, adapters, { maxFixAttempts: 3 }), adapters, {
    appsDomain: "apps.test",
    maxAppsPerUser: 5,
    publicUrl: FERRY,
    uploadTtlMs: 60_000,
    storage,
    audit,
  });
  const auth = new AuthService(new MemoryAuthStore(), directory);
  const gateway = new Gateway(service, directory, {
    secret: "x".repeat(32),
    ferryUrl: FERRY,
    appsScheme: "http",
    appCookieTtlMs: 3600_000,
    ticketTtlMs: 60_000,
    now: () => new Date(),
    sessionEpoch: (userId) => auth.sessionEpoch(userId),
  });
  const box = new SecretBox("k".repeat(32));
  const allowedOrigins = new Set([FERRY]);
  const server = buildServer(service, createIdentity({ auth, directory, adminIds: new Set([ADMIN.id]), devAuth: true, allowedOrigins }), {
    maxArchiveBytes: 1024,
    gateway,
    storage,
    appNotifier: new AppNotifier({
      store: storeCase.createNotifications(),
      settings: () => ({ enabled: true, dailyLimit: 1 }),
      messenger: () => undefined,
      directory,
      canView: async () => true,
      tokenMatches: (app, token) => box.appTokenMatches(app, token),
      appUrl: (app) => `http://${app.host}`,
    }),
    auth: { service: auth, directory, routes: { allowedOrigins, secureCookie: false } },
    hosts: { publicUrl: FERRY, appsDomain: "apps.test" },
  });
  server.log.level = "silent";
  async function addApp(name: string, usedGb?: number): Promise<AppRecord> {
    const app: AppRecord = { name, ownerId: "alice", visibility: "self", host: `${name}.apps.test`, platform: { appId: `app-${name}` }, createdAt: new Date() };
    await store.createApp(app);
    if (usedGb !== undefined) platform.files.set(name, Math.round(usedGb * GB));
    return app;
  }
  const as = (user: string, method: "GET" | "POST", url: string, payload?: object) =>
    server.inject({ method, url, headers: { "x-ferry-user": user, host: "ferry.test", origin: FERRY }, ...(payload ? { payload } : {}) });
  const actions = async () => (await auditStore.list({ limit: 50 })).map((e) => [e.action, e.appName, e.detail]);
  return { storage, create, store, storageStore, platform, notifier, server, service, box, addApp, as, actions };
}

describe.each(storeCases("ferry_test_app_storage"))("应用文件空间(任务 5.11),存储:$name", (c) => {
  beforeAll(async () => {
    storeCase = c;
    await c.init();
  });
  beforeEach(() => c.reset());
  afterAll(() => c.close());

  it("默认 5 GB;改默认值时没单独设过的跟着变,单独设过的不变;能恢复成默认;重启后还在;都记审计", async () => {
    const { storage, create, addApp, actions } = await setup();
    await addApp("ledger");
    await addApp("crm");
    expect(await storage.view("ledger")).toEqual({ limitBytes: DEFAULT_FILES_LIMIT_BYTES, custom: false, defaultLimitBytes: 5 * GB });
    await storage.setLimit(ADMIN, "crm", 20 * GB);
    await storage.setDefaultLimit(ADMIN, 8 * GB);
    await storage.setDefaultLimit(ADMIN, 8 * GB);
    const restarted = create();
    await restarted.init();
    expect(await restarted.view("ledger")).toMatchObject({ limitBytes: 8 * GB, custom: false });
    expect(await restarted.view("crm")).toMatchObject({ limitBytes: 20 * GB, custom: true, defaultLimitBytes: 8 * GB });
    expect(await storage.setLimit(ADMIN, "crm", null)).toMatchObject({ limitBytes: 8 * GB, custom: false });
    await storage.setLimit(ADMIN, "crm", null);
    expect((await actions()).reverse()).toEqual([
      ["app.files_limit", "crm", { limitBytes: 20 * GB, fromBytes: 5 * GB }],
      ["app_config.update", undefined, { filesLimitBytes: 8 * GB, fromBytes: 5 * GB }],
      ["app.files_limit", "crm", { limitBytes: 8 * GB, fromBytes: 20 * GB, reset: true }],
    ]);
  });

  it("到 80% 通知负责人一次,用完再通知一次;超过上限告警管理员;调大上限后告警自动处理,再涨上去会再通知", async () => {
    const { storage, platform, notifier, addApp } = await setup();
    await addApp("ledger", 3.9);
    const owner = () => notifier.notices.filter((n) => n.userId === "alice").map((n) => n.notice);
    await storage.tick();
    expect(owner()).toEqual([]);

    platform.files.set("ledger", Math.round(4.1 * GB));
    await storage.tick();
    await storage.tick();
    expect(owner()).toHaveLength(1);
    expect(owner()[0]).toMatchObject({ kind: "app.storage", appName: "ledger" });
    expect(owner()[0]!.message).toContain("已用 81%(4.1 GB,上限 5 GB)");
    expect(notifier.alerts).toEqual([]);

    platform.files.set("ledger", Math.round(6 * GB));
    await storage.tick();
    await storage.tick();
    expect(owner()).toHaveLength(2);
    expect(owner()[1]!.message).toContain("已经用完");
    expect(notifier.alerts).toEqual([expect.objectContaining({ key: "files:ledger", appName: "ledger", message: expect.stringContaining("6 GB,上限 5 GB") })]);

    notifier.resolved.length = 0;
    await storage.setLimit(ADMIN, "ledger", 10 * GB);
    expect(notifier.resolved).toContainEqual({ key: "files:ledger", note: "文件占用已经回到上限以内" });
    platform.files.set("ledger", Math.round(8.5 * GB));
    await storage.tick();
    expect(owner()).toHaveLength(3);
  });

  it("统计失败时告警;没有目录的应用不显示用量", async () => {
    const { storage, platform, notifier, addApp } = await setup();
    await addApp("ledger");
    await storage.tick();
    expect((await storage.view("ledger")).usedBytes).toBeUndefined();
    platform.measureAppFiles = async () => Promise.reject(new Error("统计应用文件占用失败"));
    await storage.tick();
    expect(notifier.alerts).toHaveLength(1);
  });

  it("应用后端用应用令牌查上限和用量,改了上限马上看得到;浏览器、别的应用的令牌都不行", async () => {
    const { storage, server, box, addApp } = await setup();
    const ledger = await addApp("ledger", 1);
    const crm = await addApp("crm", 1);
    await storage.tick();
    const get = (token: string, headers: Record<string, string> = {}) =>
      server.inject({ method: "GET", url: "/__ferry/storage", headers: { host: "ledger.apps.test", authorization: `Bearer ${token}`, ...headers } });
    expect((await get(box.appToken(ledger))).json()).toEqual({ limitBytes: 5 * GB, usedBytes: GB, measuredAt: expect.any(String) });
    await storage.setLimit(ADMIN, "ledger", 2 * GB);
    expect((await get(box.appToken(ledger))).json()).toMatchObject({ limitBytes: 2 * GB });
    expect((await get(box.appToken(crm))).statusCode).toBe(401);
    expect((await get(box.appToken(ledger), { "sec-fetch-site": "same-origin" })).statusCode).toBe(403);
  });

  it("控制台:负责人看得到自己应用的用量;只有平台管理员能看列表、改上限", async () => {
    const { storage, as, addApp } = await setup();
    await addApp("ledger", 1);
    await addApp("crm", 2);
    await storage.tick();
    expect((await as("alice", "GET", "/api/apps/ledger/storage")).json()).toMatchObject({ usedBytes: GB, limitBytes: 5 * GB });
    expect((await as("bob", "GET", "/api/apps/ledger/storage")).statusCode).toBe(404);
    expect((await as("alice", "GET", "/api/admin/app-settings")).statusCode).toBe(403);
    expect((await as("alice", "POST", "/api/admin/app-settings", { filesLimitBytes: GB })).statusCode).toBe(403);
    expect((await as("alice", "POST", "/api/admin/apps/ledger/storage", { limitBytes: 9 * GB })).statusCode).toBe(403);

    const page = await as(ADMIN.id, "GET", "/api/admin/app-settings");
    expect(page.json()).toMatchObject({ filesLimitBytes: 5 * GB, apps: [{ name: "crm", ownerName: "爱丽丝", usedBytes: 2 * GB }, { name: "ledger", ownerName: "爱丽丝", usedBytes: GB }] });
    expect((await as(ADMIN.id, "POST", "/api/admin/app-settings", { filesLimitBytes: 6 * GB })).json()).toMatchObject({ filesLimitBytes: 6 * GB });
    expect((await as(ADMIN.id, "POST", "/api/admin/app-settings", { filesLimitBytes: 5 })).statusCode).toBe(400);
    expect((await as(ADMIN.id, "POST", "/api/admin/apps/ledger/storage", { limitBytes: 9 * GB })).json()).toMatchObject({ limitBytes: 9 * GB, custom: true });
    expect((await as(ADMIN.id, "POST", "/api/admin/apps/ledger/storage", { limitBytes: null })).json()).toMatchObject({ limitBytes: 6 * GB, custom: false });
  });

  it("彻底删除应用:目录和上限、用量记录一起删掉", async () => {
    const { storage, storageStore, store, service, platform, addApp } = await setup();
    await addApp("ledger", 1);
    await storage.tick();
    await store.setAppDisabled("ledger", { by: "local:root", at: new Date() });
    await service.deleteApp(ADMIN, "ledger");
    expect(platform.calls).toContain("deleteAppFiles:ledger");
    expect(platform.files.has("ledger")).toBe(false);
    expect(await storageStore.get("ledger")).toBeUndefined();
  });
});

it("大小写成给人看的", () => {
  expect([0, 350 * 1024 ** 2, 5 * GB, 4.25 * GB, 200.4 * GB].map(formatSize)).toEqual(["0 MB", "350 MB", "5 GB", "4.3 GB", "200 GB"]);
});
