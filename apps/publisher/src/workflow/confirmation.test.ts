import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeAdapters } from "../adapters/fake";
import { buildServer } from "../api/server";
import { AuditLog } from "../audit/log";
import { AuthService } from "../auth/service";
import { createIdentity, SESSION_COOKIE, type User } from "../identity";
import { PublisherService, type NeedsConfirmation } from "../service";
import { storeCases, type StoreCase } from "../test/stores";
import { appZip } from "../test/zip";
import { CONFIRMATION_TTL_MS, widens } from "./confirmation";
import { Engine } from "./engine";

const alice = { id: "local:alice", departments: ["finance"], isAdmin: false };
const bob = { id: "local:bob", departments: ["finance"], isAdmin: false };
const admin = { id: "local:admin", departments: ["root"], isAdmin: true };
/** Alice 的 agent:同一个人,带着令牌 */
const agent: User = { ...alice, agent: "WorkBuddy" };
const ORIGIN = "http://ferry.test";

let storeCase: StoreCase;

function setup() {
  const store = storeCase.create();
  const adapters = createFakeAdapters();
  adapters.directory.replace({
    departments: [
      { id: "root", parentId: null, name: "公司" },
      { id: "finance", parentId: "root", name: "财务部" },
    ],
    users: [alice, bob, admin].map((u) => ({
      id: u.id, name: u.id, active: true, mobile: u === alice ? "13900000001" : undefined, departmentIds: u.departments, isAdmin: u.isAdmin,
    })),
  });
  let clock = new Date("2026-12-13T08:00:00.000Z");
  const now = () => clock;
  const audit = new AuditLog(storeCase.createAudit(), adapters.directory);
  const service = new PublisherService(store, new Engine(store, adapters, { maxFixAttempts: 3, audit, now }), adapters, {
    appsDomain: "apps.test",
    maxAppsPerUser: 5,
    publicUrl: ORIGIN,
    uploadTtlMs: 60_000,
    audit,
    now,
  });

  async function publish(user: User = agent, options: { visibility?: string; name?: string } = {}) {
    const name = options.name ?? "ledger";
    const prepared = await service.prepareApp(user, name);
    const yaml = `name: ${name}\ntemplate: node-postgres\ndatabase: postgres\nvisibility: ${options.visibility ?? "self"}\n`;
    await service.receiveUpload(prepared.uploadUrl.split("/").pop()!, appZip(yaml, "ok"));
    const started = await service.publish(user, { name, version: prepared.version });
    await service.settle(started.releaseId);
    return { started, view: await service.status(user, started.releaseId), version: prepared.version };
  }
  /** agent 发起,断言只生成了确认单 */
  async function request(result: Promise<object>) {
    const view = await result;
    if (!("needsConfirmation" in view)) throw new Error("应该要确认");
    return view as NeedsConfirmation;
  }
  return {
    store,
    adapters,
    service,
    publish,
    request,
    advance: (ms: number) => (clock = new Date(clock.getTime() + ms)),
    events: async () => (await audit.list({ limit: 200 })).reverse(),
  };
}

describe("扩大可见范围的判断", () => {
  it("仅自己 < 本部门 < 全公司;从指定范围改为本部门、全公司也算;缩小和不变不算", () => {
    const tiers = ["self", "department", "company", "custom"] as const;
    const wider = tiers.flatMap((from) => tiers.filter((to) => widens(from, to)).map((to) => `${from}>${to}`));
    expect(wider).toEqual(["self>department", "self>company", "department>company", "custom>department", "custom>company"]);
  });
});

describe.each(storeCases("ferry_test_confirmation"))("两步确认:$name", (c) => {
  beforeAll(() => c.init());
  beforeEach(async () => {
    storeCase = c;
    await c.reset();
  });
  afterAll(() => c.close());

  describe("发起和执行", () => {
    it("下线:发起后应用没有变化,确认后才下线;agent 查得到结果,审计有发起、确认和下线", async () => {
      const { store, adapters, service, publish, request, events } = setup();
      await publish();
      const view = await request(service.unpublish(agent, "ledger"));
      expect(view).toMatchObject({
        app: "ledger",
        operation: "unpublish",
        agent: "WorkBuddy",
        status: "pending",
        confirmUrl: `${ORIGIN}/console/confirmations/${view.confirmationId}`,
      });
      expect(view.nextAction).toContain("不要自己打开链接");
      expect((await store.getApp("ledger"))?.unpublishedAt).toBeUndefined();
      expect(adapters.platform.calls.some((x) => x.startsWith("removeApp"))).toBe(false);

      expect(await service.approveConfirmation(alice, view.confirmationId)).toMatchObject({ status: "done" });
      expect((await store.getApp("ledger"))?.unpublishedAt).toBeDefined();
      expect(await service.confirmation(agent, view.confirmationId)).toMatchObject({ status: "done" });

      const { confirmationId } = view;
      const recorded = (await events()).filter((e) => e.action.startsWith("confirmation.") || e.action === "app.unpublish");
      expect(recorded.map((e) => [e.action, e.actorId, e.detail])).toEqual([
        ["confirmation.create", alice.id, { confirmationId, operation: "unpublish", agent: "WorkBuddy" }],
        ["confirmation.approve", alice.id, { confirmationId, operation: "unpublish", agent: "WorkBuddy" }],
        ["app.unpublish", alice.id, { confirmationId, agent: "WorkBuddy" }],
      ]);
    });

    it("回滚:写明从哪个版本到哪个版本,确认后返回 releaseId", async () => {
      const { store, service, publish, request } = setup();
      const v1 = await publish();
      const v2 = await publish();
      const view = await request(service.rollback(agent, "ledger"));
      expect(view).toMatchObject({ operation: "rollback", from: { version: v2.version }, to: { version: v1.version } });
      expect((await store.listReleases("ledger")).length).toBe(2);

      const done = await service.approveConfirmation(alice, view.confirmationId);
      expect(done).toMatchObject({ status: "done", releaseId: expect.any(String) });
      await service.settle(done.releaseId!);
      expect((await service.status(agent, done.releaseId!)).state).toBe("LIVE");
      expect((await store.getApp("ledger"))?.liveVersion).toBe(v1.version);
      expect(await store.getRelease(done.releaseId!)).toMatchObject({ kind: "rollback", agent: "WorkBuddy" });
    });

    it("没有可以回滚的版本时,发起就报错,不生成确认单", async () => {
      const { service, publish, events } = setup();
      await publish();
      await expect(service.rollback(agent, "ledger")).rejects.toThrow("没有可以回滚的上一个版本");
      expect((await events()).map((e) => e.action)).not.toContain("confirmation.create");
    });

    it("可见范围:agent 扩大要确认,缩小直接生效,不能设指定范围;本人在网页上改不用确认", async () => {
      const { store, service, publish, request } = setup();
      await publish();
      const visibility = async () => (await store.getApp("ledger"))?.visibility;
      const view = await request(service.setVisibility(agent, "ledger", "company"));
      expect(view).toMatchObject({ operation: "visibility", from: "self", to: "company" });
      expect(await visibility()).toBe("self");
      await service.approveConfirmation(alice, view.confirmationId);
      expect(await visibility()).toBe("company");

      expect(await service.setVisibility(agent, "ledger", "department")).toMatchObject({ visibility: "department" });
      expect(await visibility()).toBe("department");
      await service.setVisibility(alice, "ledger", "custom", { audience: { departments: [], users: [bob.id] } });
      await request(service.setVisibility(agent, "ledger", "department"));
      expect(await visibility()).toBe("custom");
      await expect(
        service.setVisibility(agent, "ledger", "custom", { audience: { departments: [], users: [bob.id] } }),
      ).rejects.toThrow("只能由本人");
      expect(await service.setVisibility(alice, "ledger", "company")).toMatchObject({ visibility: "company" });
    });

    it("已经下线的应用再次下线不用确认(上次下线中途出错时接着做完)", async () => {
      const { adapters, service, publish } = setup();
      await publish();
      const removeApp = adapters.platform.removeApp.bind(adapters.platform);
      adapters.platform.removeApp = async () => {
        throw new Error("部署平台没有响应");
      };
      await expect(service.unpublish(alice, "ledger")).rejects.toThrow("没有响应");
      adapters.platform.removeApp = removeApp;
      expect(await service.unpublish(agent, "ledger")).toMatchObject({ unpublished: true });
      expect(adapters.platform.calls.some((x) => x.startsWith("removeApp"))).toBe(true);
    });

    it("确认后部署平台出错:记为失败,agent 看得到;不把内部错误原样给出去", async () => {
      const { store, adapters, service, publish, request } = setup();
      await publish();
      const view = await request(service.unpublish(agent, "ledger"));
      const removeApp = adapters.platform.removeApp.bind(adapters.platform);
      adapters.platform.removeApp = async () => {
        throw new Error("connect ECONNREFUSED 10.0.0.1");
      };
      await service.approveConfirmation(alice, view.confirmationId);
      const result = await service.confirmation(agent, view.confirmationId);
      expect(result).toMatchObject({ status: "failed", reason: expect.stringContaining("联系平台管理员") });
      expect(JSON.stringify(result)).not.toContain("10.0.0.1");
      // 指引说再调用一次会接着做完:确实不用再确认
      expect(result.nextAction).toContain("再调用一次 unpublish_app");
      adapters.platform.removeApp = removeApp;
      expect(await service.unpublish(agent, "ledger")).toMatchObject({ unpublished: true });
      expect((await store.getApp("ledger"))?.platform.appId).toBeUndefined();
    });
  });

  describe("首次发布", () => {
    it("app.yaml 写 company:仅自己可见地上线,查询发布结果时带确认链接,确认后才对全公司开放", async () => {
      const { store, service, publish } = setup();
      const { started, view } = await publish(agent, { visibility: "company" });
      expect(started.notice).toContain("确认后才生效");
      expect(started.confirmation).toBeUndefined();
      expect(view).toMatchObject({
        state: "LIVE",
        confirmation: { status: "pending", agent: "WorkBuddy", operation: "visibility", from: "self", to: "company" },
      });
      expect(view.nextAction).toContain("confirmUrl");
      expect((await store.getApp("ledger"))?.visibility).toBe("self");
      await service.approveConfirmation(alice, view.confirmation!.confirmationId);
      expect((await store.getApp("ledger"))?.visibility).toBe("company");
      expect((await service.status(agent, view.releaseId)).confirmation?.status).toBe("done");
    });

    it("没点链接、自己在控制台上改好了:告诉 agent 已经生效;改成别的范围时仍说没有生效", async () => {
      const { service, publish } = setup();
      const { view } = await publish(agent, { visibility: "company" });
      await service.setVisibility(alice, "ledger", "department");
      expect((await service.status(agent, view.releaseId)).nextAction).toContain("(company)没有生效");
      await service.setVisibility(alice, "ledger", "company");
      const after = await service.status(agent, view.releaseId);
      expect(after.confirmation?.status).toBe("invalid");
      expect(after.nextAction).toContain("可见范围已经是 company");
      expect(after.nextAction).not.toContain("没有生效");
    });

    it("过期后再发布不会重新生成,用 set_visibility 重新发起", async () => {
      const { store, service, publish, request, advance } = setup();
      const first = await publish(agent, { visibility: "company" });
      advance(CONFIRMATION_TTL_MS);
      const expired = await service.status(agent, first.view.releaseId);
      expect(expired.confirmation?.status).toBe("expired");
      expect(expired.nextAction).toContain("set_visibility");
      await expect(service.approveConfirmation(alice, expired.confirmation!.confirmationId)).rejects.toThrow("过期");

      const second = await publish(agent, { visibility: "company" });
      expect(second.view.confirmation).toBeUndefined();
      const again = await request(service.setVisibility(agent, "ledger", "company"));
      expect(again.confirmationId).not.toBe(expired.confirmation!.confirmationId);
      await service.approveConfirmation(alice, again.confirmationId);
      expect((await store.getApp("ledger"))?.visibility).toBe("company");
    });

    it("3.13 以前没上线过、可见范围已经按 app.yaml 改过的应用,首次上线也收回到仅自己", async () => {
      const { store, service, publish } = setup();
      await service.prepareApp(agent, "ledger");
      await store.setAppVisibility("ledger", "company", false);
      const { view } = await publish(agent, { visibility: "company" });
      expect((await store.getApp("ledger"))?.visibility).toBe("self");
      expect(view.confirmation?.status).toBe("pending");
    });

    it("发布失败时没有确认单;生成确认单出错不影响上线", async () => {
      const { store, adapters, service, publish } = setup();
      adapters.health.healthy = false;
      expect((await publish(agent, { visibility: "company" })).view).toMatchObject({ state: "FAILED_FIXABLE" });
      adapters.health.healthy = true;
      store.createConfirmation = async () => {
        throw new Error("数据库连不上");
      };
      const { view } = await publish(agent, { visibility: "company" });
      expect(view.state).toBe("LIVE");
      expect(view.confirmation).toBeUndefined();
      expect((await service.appDetail(alice, "ledger")).visibility).toBe("self");
    });
  });

  describe("确认单", () => {
    it("重复发起返回还没处理的那一张(并发也一样),只记一次审计;目标不同、处理过之后是新的", async () => {
      const { service, publish, request, events } = setup();
      await publish();
      const same = await Promise.all(Array.from({ length: 5 }, () => request(service.setVisibility(agent, "ledger", "company"))));
      expect(new Set(same.map((v) => v.confirmationId)).size).toBe(1);
      expect((await events()).filter((e) => e.action === "confirmation.create")).toHaveLength(1);
      const other = await request(service.setVisibility(agent, "ledger", "department"));
      expect(other.confirmationId).not.toBe(same[0]!.confirmationId);
      await service.rejectConfirmation(alice, same[0]!.confirmationId);
      const again = await request(service.setVisibility(agent, "ledger", "company"));
      expect(again.confirmationId).not.toBe(same[0]!.confirmationId);
    });

    it("拒绝后不能再确认,应用没有变化,agent 查得到,审计有记录", async () => {
      const { store, service, publish, request, events } = setup();
      await publish();
      const { confirmationId } = await request(service.unpublish(agent, "ledger"));
      expect(await service.rejectConfirmation(alice, confirmationId)).toMatchObject({ status: "rejected" });
      await expect(service.approveConfirmation(alice, confirmationId)).rejects.toThrow("已经处理过");
      expect(await service.confirmation(agent, confirmationId)).toMatchObject({ status: "rejected" });
      expect((await store.getApp("ledger"))?.unpublishedAt).toBeUndefined();
      expect((await events()).at(-1)).toMatchObject({ action: "confirmation.reject", actorId: alice.id });
    });

    it("只能用一次:同时点两次确认,只执行一次", async () => {
      const { store, service, publish, request } = setup();
      await publish();
      await publish();
      const { confirmationId } = await request(service.rollback(agent, "ledger"));
      const results = await Promise.allSettled([
        service.approveConfirmation(alice, confirmationId),
        service.approveConfirmation(alice, confirmationId),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rollbacks = (await store.listReleases("ledger")).filter((r) => r.kind === "rollback");
      expect(rollbacks).toHaveLength(1);
      await service.settle(rollbacks[0]!.id);
    });

    it("只有负责人本人能看和处理:同事、管理员都当作不存在,他的 agent 只能看", async () => {
      const { service, publish, request } = setup();
      await publish();
      const { confirmationId } = await request(service.unpublish(agent, "ledger"));
      for (const other of [bob, admin]) {
        await expect(service.confirmation(other, confirmationId)).rejects.toMatchObject({ code: "not_found" });
        await expect(service.approveConfirmation(other, confirmationId)).rejects.toMatchObject({ code: "not_found" });
        await expect(service.rejectConfirmation(other, confirmationId)).rejects.toMatchObject({ code: "not_found" });
      }
      await expect(service.approveConfirmation(agent, confirmationId)).rejects.toMatchObject({ code: "forbidden" });
      await expect(service.rejectConfirmation(agent, confirmationId)).rejects.toMatchObject({ code: "forbidden" });
      expect((await service.confirmation(agent, confirmationId)).status).toBe("pending");
    });

    it.each<[string, (s: ReturnType<typeof setup>) => Promise<unknown>, string]>([
      ["可见范围变了", (s) => s.service.setVisibility(alice, "ledger", "department"), "可见范围"],
      ["线上版本变了", (s) => s.publish(alice), "版本"],
      ["转交给别人", (s) => s.service.transferApp(alice, "ledger", bob.id), "转交"],
      ["被停用", (s) => s.service.disableApp(admin, "ledger"), "停用"],
      ["已下线", (s) => s.service.unpublish(alice, "ledger"), "下线"],
    ])("发起后%s:三种确认单都作废,不执行", async (_name, change, reason) => {
      const s = setup();
      await s.publish();
      await s.publish();
      const views = [
        await s.request(s.service.unpublish(agent, "ledger")),
        await s.request(s.service.rollback(agent, "ledger")),
        await s.request(s.service.setVisibility(agent, "ledger", "company")),
      ];
      await change(s);
      const before = await s.store.getApp("ledger");
      const releases = (await s.store.listReleases("ledger")).length;
      for (const { confirmationId } of views) {
        expect(await s.service.confirmation(alice, confirmationId)).toMatchObject({
          status: "invalid",
          reason: expect.stringContaining(reason),
        });
        await expect(s.service.approveConfirmation(alice, confirmationId)).rejects.toThrow("作废");
      }
      expect(await s.store.getApp("ledger")).toEqual(before);
      expect((await s.store.listReleases("ledger")).length).toBe(releases);
    });

    it("写入时再核对一次:检查之后、执行之前应用变了,不会按旧的状态执行", async () => {
      const { store, service, publish, request } = setup();
      await publish();
      const view = await request(service.setVisibility(agent, "ledger", "company"));
      const decide = store.decideConfirmation.bind(store);
      store.decideConfirmation = async (...args) => {
        await store.setAppDisabled("ledger", { by: admin.id, at: new Date() });
        return decide(...args);
      };
      const result = await service.approveConfirmation(alice, view.confirmationId);
      expect(result).toMatchObject({ status: "failed", reason: expect.stringContaining("没有执行") });
      expect((await store.getApp("ledger"))?.visibility).toBe("self");
    });

    it("正好有一次发布在进行:确认报错但不消耗确认单", async () => {
      const { store, service, publish, request } = setup();
      const { view } = await publish();
      const { confirmationId } = await request(service.unpublish(agent, "ledger"));
      const release = (await store.getRelease(view.releaseId))!;
      const running = { ...release, id: crypto.randomUUID(), state: "BUILDING" as const };
      await store.saveRelease(running);
      await expect(service.approveConfirmation(alice, confirmationId)).rejects.toThrow("还在进行中");
      await store.saveRelease({ ...running, state: "FAILED" });
      expect(await service.approveConfirmation(alice, confirmationId)).toMatchObject({ status: "done" });
    });

    it("执行到一半 Ferry 重启:启动时记为失败;删除应用时确认单一起删掉", async () => {
      const { store, service, publish, request } = setup();
      await publish();
      const { confirmationId } = await request(service.unpublish(agent, "ledger"));
      await store.decideConfirmation(confirmationId, "executing", new Date("2026-12-13T08:00:00.000Z"));
      expect(await service.failInterruptedConfirmations()).toBe(1);
      expect(await service.confirmation(agent, confirmationId)).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("重启"),
      });
      await service.unpublish(alice, "ledger");
      await service.deleteApp(admin, "ledger");
      expect(await store.getConfirmation(confirmationId)).toBeUndefined();
    });
  });

  describe("接口", () => {
    async function http() {
      const s = setup();
      const auth = new AuthService(storeCase.createAuth(), s.adapters.directory);
      const identity = createIdentity({
        auth,
        directory: s.adapters.directory,
        adminIds: new Set(),
        devAuth: true,
        allowedOrigins: new Set([ORIGIN]),
      });
      const app = buildServer(s.service, identity, { maxArchiveBytes: 1024 * 1024 });
      app.log.level = "silent";
      const bearer = async (userId: string) => ({ authorization: `Bearer ${(await auth.createToken(userId, "Codex")).token}` });
      return { ...s, app, auth, bearer };
    }

    it("REST 带令牌:下线、回滚、扩大可见范围返回 202 和确认链接,应用没有变化;写明令牌名称", async () => {
      const { app, store, publish, bearer } = await http();
      await publish();
      await publish();
      const before = await store.getApp("ledger");
      const headers = await bearer(alice.id);
      for (const [path, payload] of [["unpublish", {}], ["rollback", {}], ["visibility", { visibility: "company" }]] as const) {
        const res = await app.inject({ method: "POST", url: `/api/apps/ledger/${path}`, headers, payload });
        expect(res.statusCode).toBe(202);
        expect(res.json()).toMatchObject({ needsConfirmation: true, agent: "Codex", status: "pending" });
        const { confirmationId } = res.json();
        const found = await app.inject({ method: "GET", url: `/api/confirmations/${confirmationId}`, headers });
        expect(found.json()).toMatchObject({ confirmationId, status: "pending" });
        for (const action of ["approve", "reject"]) {
          const denied = await app.inject({ method: "POST", url: `/api/confirmations/${confirmationId}/${action}`, headers });
          expect(denied.statusCode).toBe(403);
        }
      }
      expect(await store.getApp("ledger")).toEqual(before);
    });

    it("MCP:发起只生成确认单,get_confirmation 查得到;没带令牌名称(开发用的请求头)也一样", async () => {
      const { app, store, publish, bearer, service } = await http();
      await publish();
      for (const headers of [await bearer(alice.id), { "x-ferry-user": alice.id }]) {
        const tool = async (name: string, args: object) => {
          const res = await app.inject({
            method: "POST",
            url: "/mcp",
            headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
            payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
          });
          const line = res.body.split("\n").find((l) => l.startsWith("data:"))!;
          return JSON.parse(JSON.parse(line.slice(5)).result.content[0].text);
        };
        const view = await tool("unpublish_app", { name: "ledger" });
        expect(view).toMatchObject({ needsConfirmation: true, status: "pending" });
        expect((await store.getApp("ledger"))?.unpublishedAt).toBeUndefined();
        await service.rejectConfirmation(alice, view.confirmationId);
        expect(await tool("get_confirmation", { confirmationId: view.confirmationId })).toMatchObject({ status: "rejected" });
      }
    });

    it("网页登录:只接受 Ferry 自己页面发来的请求;别人登录后看不到", async () => {
      const { app, service, publish, request, auth } = await http();
      await publish();
      const { confirmationId } = await request(service.unpublish(agent, "ledger"));
      await auth.setPasswordFromSetup(alice.id, "correct-horse-9");
      const login = await auth.login("13900000001", "correct-horse-9");
      if (login.kind !== "session") throw new Error("应该直接登录");
      const cookie = `${SESSION_COOKIE}=${login.sessionToken}`;
      const url = `/api/confirmations/${confirmationId}`;
      for (const origin of [undefined, "http://evil.apps.test"]) {
        const res = await app.inject({ method: "POST", url: `${url}/approve`, headers: { cookie, ...(origin ? { origin } : {}) } });
        expect(res.statusCode).toBe(403);
      }
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url, headers: { "x-ferry-user": bob.id } })).statusCode).toBe(404);
      const ok = await app.inject({ method: "POST", url: `${url}/approve`, headers: { cookie, origin: ORIGIN } });
      expect(ok.json()).toMatchObject({ status: "done" });
    });

    it("管理员的令牌不能停用、恢复、删除应用;在网页上可以", async () => {
      const { app, store, publish, bearer } = await http();
      await publish();
      const headers = await bearer(admin.id);
      for (const action of ["disable", "enable", "delete"]) {
        const res = await app.inject({ method: "POST", url: `/api/admin/apps/ledger/${action}`, headers, payload: {} });
        expect(res.statusCode).toBe(403);
      }
      expect((await store.getApp("ledger"))?.disabled).toBeUndefined();
      const web = await app.inject({
        method: "POST", url: "/api/admin/apps/ledger/disable", headers: { "x-ferry-user": admin.id }, payload: {},
      });
      expect(web.statusCode).toBe(200);
      expect((await store.getApp("ledger"))?.disabled).toBeDefined();
    });
  });
});
