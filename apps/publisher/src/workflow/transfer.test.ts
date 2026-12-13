import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeAdapters } from "../adapters/fake";
import { buildServer } from "../api/server";
import type { Channel, User } from "../identity";
import { AuditLog } from "../audit/log";
import { SecretBox } from "../secrets";
import { PublisherService } from "../service";
import { storeCases, type StoreCase } from "../test/stores";
import { appZip } from "../test/zip";
import { Engine } from "./engine";

/**
 * 组织架构:
 * 公司(根)
 * ├── 财务部 finance(负责人 boss)
 * │   └── 应付组 finance-ap(负责人 lead)
 * └── 销售部 sales
 */
const dave = { id: "local:dave", departments: ["finance-ap"], isAdmin: false };
const bob = { id: "local:bob", departments: ["finance"], isAdmin: false };
const carol = { id: "local:carol", departments: ["sales"], isAdmin: false };
const lead = { id: "local:lead", departments: ["finance-ap"], isAdmin: false };
const admin = { id: "local:admin", departments: ["root"], isAdmin: true };
const gone = { id: "local:gone", departments: ["finance-ap"], isAdmin: false };

const MANIFEST = "name: ledger\ntemplate: node-postgres\ndatabase: postgres\nvisibility: department\n";

function tokenOf(url: string): string {
  return url.split("/").pop()!;
}

let storeCase: StoreCase;

function setup(options: { maxAppsPerUser?: number } = {}) {
  const store = storeCase.create();
  const secretBox = SecretBox.random();
  const adapters = createFakeAdapters();
  adapters.directory.replace({
    departments: [
      { id: "root", parentId: null, name: "公司" },
      { id: "finance", parentId: "root", name: "财务部", managerIds: ["local:boss"] },
      { id: "finance-ap", parentId: "finance", name: "应付组", managerIds: ["local:lead"] },
      { id: "sales", parentId: "root", name: "销售部" },
    ],
    users: [
      { id: dave.id, name: "Dave", active: true, departmentIds: ["finance-ap"] },
      { id: bob.id, name: "Bob", active: true, departmentIds: ["finance"] },
      { id: carol.id, name: "Carol", active: true, departmentIds: ["sales"] },
      { id: lead.id, name: "Lead", active: true, departmentIds: ["finance-ap"] },
      { id: "local:boss", name: "Boss", active: true, departmentIds: ["finance"] },
      { id: admin.id, name: "Admin", active: true, departmentIds: ["root"], isAdmin: true },
      { id: gone.id, name: "Gone", active: false, departmentIds: ["finance-ap"] },
    ],
  });
  const audit = new AuditLog(storeCase.createAudit(), adapters.directory);
  const service = new PublisherService(store, new Engine(store, adapters, { maxFixAttempts: 3, secretBox }), adapters, {
    appsDomain: "apps.test",
    maxAppsPerUser: options.maxAppsPerUser ?? 2,
    publicUrl: "http://ferry.test",
    uploadTtlMs: 60_000,
    secretBox,
    audit,
  });

  /** 走一遍 agent 的发布流程并等它结束 */
  async function publish(user: User, name = "ledger", marker = "v1") {
    const prepared = await service.prepareApp(user, name);
    await service.receiveUpload(tokenOf(prepared.uploadUrl), appZip(MANIFEST.replace("ledger", name), marker));
    const { releaseId } = await service.publish(user, { name, version: prepared.version });
    await service.settle(releaseId);
    return { releaseId, version: prepared.version };
  }

  async function canSee(viewer: { id: string; departments: string[] }, host = "ledger.apps.test") {
    const app = await service.gatewayApp(host);
    return app !== undefined && (await service.canView(app, viewer));
  }

  async function auditOf(action: string) {
    return (await service.listAudit(admin, { action: action as never })).events;
  }

  return { store, adapters, service, publish, canSee, auditOf };
}

describe.each(storeCases("ferry_test_transfer"))("存储:$name", (c) => {
  beforeAll(() => c.init());
  beforeEach(async () => {
    storeCase = c;
    await c.reset();
  });
  afterAll(() => c.close());

  describe("转交负责人", () => {
    it("负责人转给别的部门的同事:操作权限、可见范围、上级都改按新负责人,原负责人什么都不剩", async () => {
      const { service, adapters, publish, canSee, auditOf } = setup();
      const { version } = await publish(dave);
      await service.setVisibility(dave, "ledger", "department");
      await service.setSecret(dave, "ledger", "LLM_API_KEY", "sk-test");
      expect(await canSee(bob)).toBe(true); // 财务部是应付组的上级部门
      expect(await canSee(carol)).toBe(false);

      const result = await service.transferApp(dave, "ledger", carol.id);
      expect(result).toEqual({ name: "ledger", ownerId: carol.id, ownerName: "Carol" });

      // 原负责人:发布、回滚、日志、密钥、下载都不行,应用名也不再归他
      await expect(service.prepareApp(dave, "ledger")).rejects.toMatchObject({ code: "conflict" });
      await expect(service.rollback(dave, "ledger")).rejects.toMatchObject({ code: "not_found" });
      await expect(service.getLogs(dave, "ledger")).rejects.toMatchObject({ code: "not_found" });
      await expect(service.listSecrets(dave, "ledger")).rejects.toMatchObject({ code: "not_found" });
      await expect(service.downloadArchive(dave, "ledger")).rejects.toMatchObject({ code: "not_found" });
      await expect(service.unpublish(dave, "ledger")).rejects.toMatchObject({ code: "not_found" });
      expect(await service.listApps(dave)).toEqual([]);

      // 新负责人:密钥原样保留(只有名称),能发布
      expect((await service.listSecrets(carol, "ledger")).map((s) => s.name)).toEqual(["LLM_API_KEY"]);
      expect((await service.listApps(carol)).map((a) => a.name)).toEqual(["ledger"]);
      const second = await publish(carol, "ledger", "v2");
      expect((await service.status(carol, second.releaseId)).state).toBe("LIVE");

      // “本部门可见”和上级都改按 Carol(销售部)算,网关立即生效
      expect(await canSee(carol)).toBe(true);
      expect(await canSee({ id: "local:sales-mate", departments: ["sales"] })).toBe(true);
      expect(await canSee(bob)).toBe(false);
      expect(await canSee(dave)).toBe(false);
      expect(await canSee(lead)).toBe(false);
      await expect(service.appDetail(lead, "ledger")).rejects.toMatchObject({ code: "not_found" });

      // 发布历史保留,按发起人显示
      const detail = await service.appDetail(carol, "ledger");
      expect(detail.releases.map((r) => [r.version, r.initiatorName])).toEqual([
        [second.version, "Carol"],
        [version, "Dave"],
      ]);

      const [event] = await auditOf("app.transfer");
      expect(event).toMatchObject({
        actorId: dave.id,
        appName: "ledger",
        appOwnerId: dave.id,
        detail: { from: dave.id, to: carol.id, fromName: "Dave", toName: "Carol" },
      });
      expect(event!.detail).not.toHaveProperty("byAdmin");
      expect(adapters.notifier.sent.filter((m) => m.userId === carol.id).map((m) => m.message)).toEqual([
        expect.stringContaining("Dave把应用 ledger 转交给了你"),
        expect.stringContaining("已发布"),
      ]);
    });

    it("管理员转交已离职的人的应用:记原因,通知新负责人,不通知离职的人;停用的应用转交后仍停用", async () => {
      const { service, store, adapters, auditOf } = setup();
      // 离职前建好的应用:直接写进存储(离职的人登录不了)
      await store.createApp({
        name: "ledger",
        ownerId: gone.id,
        visibility: "department",
        host: "ledger.apps.test",
        platform: {},
        createdAt: new Date(),
      });
      await service.disableApp(admin, "ledger", "负责人离职");

      await service.transferApp(admin, "ledger", dave.id, "Gone 已离职,由同组的 Dave 接手");

      const [event] = await auditOf("app.transfer");
      expect(event).toMatchObject({
        actorId: admin.id,
        appOwnerId: gone.id,
        detail: { from: gone.id, to: dave.id, byAdmin: true, reason: "Gone 已离职,由同组的 Dave 接手" },
      });
      expect(adapters.notifier.sent.some((m) => m.userId === dave.id && m.message.includes("管理员 Admin"))).toBe(true);
      expect(adapters.notifier.sent.some((m) => m.userId === gone.id && m.message.includes("转交"))).toBe(false);
      const [app] = await service.listAllApps(admin);
      expect(app).toMatchObject({ ownerId: dave.id, ownerActive: true, disabled: true });
    });

    it("谁能转交:负责人和管理员;上级被拒绝(forbidden),其他人当作不存在", async () => {
      const { service, publish } = setup();
      await publish(dave);
      await expect(service.transferApp(lead, "ledger", bob.id)).rejects.toMatchObject({ code: "forbidden" });
      await expect(service.transferCandidates(lead, "ledger")).rejects.toMatchObject({ code: "forbidden" });
      await expect(service.transferApp(carol, "ledger", carol.id)).rejects.toMatchObject({ code: "not_found" });
      await expect(service.transferApp(dave, "nope", bob.id)).rejects.toMatchObject({ code: "not_found" });
    });

    it("只能转给在职的人,不能转给现负责人", async () => {
      const { service, publish } = setup();
      await publish(dave);
      await expect(service.transferApp(dave, "ledger", gone.id)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(service.transferApp(dave, "ledger", "local:nobody")).rejects.toMatchObject({ code: "invalid_input" });
      await expect(service.transferApp(dave, "ledger", dave.id)).rejects.toMatchObject({ code: "invalid_input" });
    });

    it("应用在线时新负责人的名额满了就拒绝;已下线的应用不占名额,可以转", async () => {
      const { service, publish } = setup({ maxAppsPerUser: 2 });
      await publish(dave);
      await publish(carol, "crm-a");
      await publish(carol, "crm-b");

      await expect(service.transferApp(dave, "ledger", carol.id)).rejects.toMatchObject({
        code: "quota_exceeded",
        message: expect.stringContaining("Carol 在线的应用已达 2 个上限"),
      });
      const candidates = await service.transferCandidates(dave, "ledger");
      expect(candidates.candidates.find((u) => u.id === carol.id)?.quotaFull).toBe(true);

      await service.unpublish(dave, "ledger");
      expect((await service.transferCandidates(dave, "ledger")).candidates.find((u) => u.id === carol.id)?.quotaFull).toBe(false);
      await service.transferApp(dave, "ledger", carol.id);
      // 重新发布(恢复)时按新负责人的名额检查
      const prepared = await service.prepareApp(carol, "ledger").catch((err: unknown) => err);
      expect(prepared).toMatchObject({ code: "quota_exceeded" });
    });

    it("有进行中的发布时不能转交", async () => {
      const { service, publish } = setup();
      await publish(dave);
      const prepared = await service.prepareApp(dave, "ledger");
      await service.receiveUpload(tokenOf(prepared.uploadUrl), appZip(MANIFEST, "v2"));
      const { releaseId } = await service.publish(dave, { name: "ledger", version: prepared.version });

      await expect(service.transferApp(dave, "ledger", bob.id)).rejects.toMatchObject({ code: "conflict" });
      await service.settle(releaseId);
      await service.transferApp(dave, "ledger", bob.id);
    });

    it("转交和原负责人的发布同时进行:要么先发布(转交被拒),要么先转交(发布被拒),不会两个都成功", async () => {
      const { service, publish } = setup();
      await publish(dave);
      const prepared = await service.prepareApp(dave, "ledger");
      await service.receiveUpload(tokenOf(prepared.uploadUrl), appZip(MANIFEST, "v2"));

      const [published, transferred] = await Promise.allSettled([
        service.publish(dave, { name: "ledger", version: prepared.version }),
        service.transferApp(dave, "ledger", bob.id),
      ]);
      expect([published.status, transferred.status].filter((s) => s === "fulfilled")).toHaveLength(1);
      if (published.status === "fulfilled") await service.settle(published.value.releaseId);
    });

    it("转交后发布流程用旧快照写回应用记录,不会把负责人改回去", async () => {
      const { service, store, publish } = setup();
      await publish(dave);
      const snapshot = (await store.getApp("ledger"))!;
      await service.transferApp(dave, "ledger", bob.id);
      await store.saveApp(snapshot);
      expect((await store.getApp("ledger"))?.ownerId).toBe(bob.id);
    });

    it("转交和下线、管理员删除互斥:一个进行中时另一个被拒绝", async () => {
      const { service, store, adapters, publish } = setup();
      await publish(dave);

      // 下线进行中(部署平台删应用还没返回)时转交被拒绝
      let releaseRemove!: () => void;
      let removing!: () => void;
      const removeEntered = new Promise<void>((resolve) => (removing = resolve));
      const removeApp = adapters.platform.removeApp.bind(adapters.platform);
      adapters.platform.removeApp = async (id: string) => {
        removing();
        await new Promise<void>((resolve) => (releaseRemove = resolve));
        return removeApp(id);
      };
      const unpublishing = service.unpublish(dave, "ledger");
      await removeEntered;
      await expect(service.transferApp(dave, "ledger", bob.id)).rejects.toMatchObject({ code: "conflict" });
      releaseRemove();
      await unpublishing;
      adapters.platform.removeApp = removeApp;

      // 转交进行中(存储还没返回)时下线、删除被拒绝
      let releaseTransfer!: () => void;
      let entering!: () => void;
      const transferEntered = new Promise<void>((resolve) => (entering = resolve));
      const transfer = store.transferApp.bind(store);
      store.transferApp = async (...args) => {
        entering();
        await new Promise<void>((resolve) => (releaseTransfer = resolve));
        return transfer(...args);
      };
      const transferring = service.transferApp(dave, "ledger", bob.id);
      await transferEntered;
      await expect(service.unpublish(dave, "ledger")).rejects.toMatchObject({ code: "conflict" });
      await expect(service.deleteApp(admin, "ledger")).rejects.toMatchObject({ code: "conflict" });
      releaseTransfer();
      await transferring;
      expect((await store.getApp("ledger"))?.ownerId).toBe(bob.id);
    });

    it("原负责人手里还没用的上传地址随转交作废", async () => {
      const { service, publish } = setup();
      await publish(dave);
      const prepared = await service.prepareApp(dave, "ledger");

      await service.transferApp(dave, "ledger", bob.id);

      await expect(service.receiveUpload(tokenOf(prepared.uploadUrl), appZip(MANIFEST, "v2"))).rejects.toMatchObject({
        code: "not_found",
      });
    });

    it("转交名单:在职的人,不含现负责人和离职的人,带部门名称", async () => {
      const { service, publish } = setup();
      await publish(dave);
      const result = await service.transferCandidates(dave, "ledger");
      expect(result.owner).toEqual({ id: dave.id, name: "Dave", active: true, departmentIds: ["finance-ap"], departmentNames: ["应付组"] });
      expect(result.online).toBe(true);
      const ids = result.candidates.map((u) => u.id);
      expect(ids).toContain(carol.id);
      expect(ids).not.toContain(dave.id);
      expect(ids).not.toContain(gone.id);
      expect(result.candidates.find((u) => u.id === carol.id)?.departmentNames).toEqual(["销售部"]);
      expect((await service.transferCandidates(admin, "ledger")).owner.id).toBe(dave.id);
    });
  });

  describe("下载代码包", () => {
    it("负责人在控制台下载在线版本;别人下载不了;没上线过时说明原因", async () => {
      const { service, adapters, publish, auditOf } = setup();
      await expect(service.downloadArchive(dave, "ledger")).rejects.toMatchObject({ code: "not_found" });
      const first = await publish(dave);
      const second = await publish(dave, "ledger", "v2");

      const download = await service.downloadArchive(dave, "ledger");
      expect(download).toMatchObject({ name: "ledger", version: second.version, publishedBy: "Dave" });
      expect(download.zip.equals((await adapters.archives.read("ledger", second.version))!)).toBe(true);

      await service.rollback(dave, "ledger").then((r) => service.settle(r.releaseId));
      expect((await service.downloadArchive(dave, "ledger")).version).toBe(first.version);

      await expect(service.downloadArchive(lead, "ledger")).rejects.toMatchObject({ code: "not_found" });
      await expect(service.downloadArchive(admin, "ledger")).rejects.toMatchObject({ code: "not_found" });
      const events = await auditOf("app.download");
      expect(events.map((e) => e.detail)).toEqual([
        { version: first.version, via: "console" },
        { version: second.version, via: "console" },
      ]);
    });

    it("已下线的应用下载最后一次上线的版本;新负责人接手后能下载", async () => {
      const { service, publish } = setup();
      const { version } = await publish(dave);
      await service.unpublish(dave, "ledger");
      await service.transferApp(dave, "ledger", carol.id);
      expect((await service.downloadArchive(carol, "ledger")).version).toBe(version);
    });

    it("同一个人同一个应用最多同时有 3 个没用过的下载地址,再签发时作废最早的", async () => {
      const { service, publish } = setup();
      await publish(dave);
      const urls = [];
      for (let i = 0; i < 4; i++) urls.push((await service.prepareDownload(dave, "ledger")).downloadUrl);
      await expect(service.receiveDownload(tokenOf(urls[0]!))).rejects.toMatchObject({ code: "not_found" });
      for (const url of urls.slice(1)) expect((await service.receiveDownload(tokenOf(url))).name).toBe("ledger");
    });

    it("agent 下载:一次性地址,用过、或应用转交给别人后失效", async () => {
      const { service, publish, auditOf } = setup();
      const { version } = await publish(dave);

      const prepared = await service.prepareDownload(dave, "ledger");
      expect(prepared).toMatchObject({ name: "ledger", version, publishedBy: "Dave" });
      expect(prepared.downloadUrl).toMatch(/^http:\/\/ferry\.test\/downloads\/[0-9a-f]{64}$/);
      expect((await service.receiveDownload(tokenOf(prepared.downloadUrl))).version).toBe(version);
      await expect(service.receiveDownload(tokenOf(prepared.downloadUrl))).rejects.toMatchObject({ code: "not_found" });
      expect((await auditOf("app.download"))[0]!.detail).toEqual({ version, via: "agent" });

      const stale = await service.prepareDownload(dave, "ledger");
      await service.transferApp(dave, "ledger", bob.id);
      await expect(service.receiveDownload(tokenOf(stale.downloadUrl))).rejects.toMatchObject({ code: "not_found" });
      await expect(service.prepareDownload(carol, "ledger")).rejects.toMatchObject({ code: "not_found" });
    });
  });

  describe("接口", () => {
    it("管理员看别人的应用详情:网页登录可以,带个人令牌(agent)不行", async () => {
      const { service, publish } = setup();
      await publish(dave);
      const app = buildServer(service, async () => admin, { maxArchiveBytes: 1024 * 1024 });
      app.log.level = "silent";
      const web = await app.inject({ method: "GET", url: "/api/apps/ledger" });
      expect(web.statusCode).toBe(200);
      expect(web.json()).toMatchObject({ name: "ledger", viewerRole: "admin" });
      const token = await app.inject({ method: "GET", url: "/api/apps/ledger", headers: { authorization: "Bearer x" } });
      expect(token.statusCode).toBe(404);
    });

    it("转交和控制台下载只走网页登录入口;一次性下载地址不看身份;MCP 有 download_app", async () => {
      const { service, publish } = setup();
      const { version } = await publish(dave);
      const channels: Channel[] = [];
      const users: Record<string, User> = { dave, admin, carol };
      const app = buildServer(
        service,
        async (req, channel) => {
          channels.push(channel);
          return users[req.headers["x-test-user"] as string]!;
        },
        { maxArchiveBytes: 1024 * 1024 },
      );
      app.log.level = "silent";

      const candidates = await app.inject({ method: "GET", url: "/api/apps/ledger/transfer", headers: { "x-test-user": "dave" } });
      expect(candidates.statusCode).toBe(200);
      const archive = await app.inject({ method: "GET", url: "/api/apps/ledger/archive", headers: { "x-test-user": "dave" } });
      expect(archive.statusCode).toBe(200);
      expect(archive.headers["content-type"]).toBe("application/zip");
      expect(archive.headers["content-disposition"]).toBe(`attachment; filename="ledger-${version.slice(0, 8)}.zip"`);
      expect(archive.rawPayload.subarray(0, 2).toString()).toBe("PK");
      expect(channels).toEqual(["console", "console"]);

      const tooLong = await app.inject({
        method: "POST",
        url: "/api/apps/ledger/transfer",
        headers: { "x-test-user": "admin" },
        payload: { to: carol.id, reason: "x".repeat(501) },
      });
      expect(tooLong.statusCode).toBe(400);
      const moved = await app.inject({
        method: "POST",
        url: "/api/apps/ledger/transfer",
        headers: { "x-test-user": "admin" },
        payload: { to: carol.id, reason: "  " },
      });
      expect(moved.json()).toEqual({ name: "ledger", ownerId: carol.id, ownerName: "Carol" });
      expect(channels.at(-1)).toBe("console");

      const prepared = await service.prepareDownload(carol, "ledger");
      const before = channels.length;
      const downloaded = await app.inject({ method: "GET", url: new URL(prepared.downloadUrl).pathname });
      expect(downloaded.statusCode).toBe(200);
      expect(channels.length).toBe(before);
      expect((await app.inject({ method: "GET", url: new URL(prepared.downloadUrl).pathname })).statusCode).toBe(404);
    });
  });
});
