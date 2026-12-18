import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryDirectory } from "../adapters/directory";
import type { ConnectionCheck } from "../adapters/dingtalk-contacts";
import { AuditLog } from "../audit/log";
import { MemoryAuditStore } from "../audit/store";
import type { Contacts } from "../org/dingtalk";
import { Organization } from "../org/service";
import { MemoryOrgStore } from "../org/store";
import { SecretBox } from "../secrets";
import { storeCases, type StoreCase } from "../test/stores";
import { DingTalkSettings, PREVIEW_TTL_MS, type DingTalkEnvConfig } from "./settings";

const contacts: Contacts = {
  departments: [
    { id: "1", parentId: null, name: "示例公司" },
    { id: "2", parentId: "1", name: "财务部" },
  ],
  users: [
    { id: "admin01", name: "管理员", mobile: "13800000005", departmentIds: ["1"] },
    { id: "alice01", name: "Alice", mobile: "13800000001", departmentIds: ["2"] },
  ],
};

const check: ConnectionCheck = { rootName: "示例公司", subDepartments: 1, sampled: 1, withMobile: 1 };

let storeCase: StoreCase;

describe.each(storeCases("ferry_test_dingtalk_settings"))("钉钉配置:$name", (c) => {
  beforeAll(() => c.init());
  beforeEach(async () => {
    storeCase = c;
    await c.reset();
  });
  afterAll(() => c.close());

  async function setup(
    opts: { env?: Partial<DingTalkEnvConfig>; box?: SecretBox | null; fetchFails?: boolean; data?: Contacts; fetchGate?: () => Promise<void> } = {},
  ) {
    const orgStore = new MemoryOrgStore();
    await orgStore.update(() => ({
      departments: [{ id: "local:d-root", parentId: null, name: "示例公司" }],
      users: [{ id: "local:u-admin", name: "管理员", active: true, departmentIds: ["local:d-root"], mobile: "13800000005", isAdmin: true }],
    }));
    const directory = new MemoryDirectory();
    const auditStore = new MemoryAuditStore();
    const audit = new AuditLog(auditStore, directory);
    const organization = new Organization(orgStore, directory, audit, { fixedAdmins: new Set() });
    let now = new Date("2026-12-01T10:00:00Z");
    const runs: number[] = [];
    let resets = 0;
    let cancels = 0;
    const clients: { appKey: string; appSecret: string }[] = [];
    const sent: { appKey: string; agentId: string; userIds: readonly string[]; content: string }[] = [];
    const store = storeCase.createDingTalk();
    const box = opts.box === null ? undefined : (opts.box ?? SecretBox.random());
    const make = () =>
      new DingTalkSettings({
        store,
        box,
        env: { syncMinutes: 60, ...opts.env },
        organization,
        sync: { run: async () => (runs.push(1), { running: false }), reset: () => void resets++, cancel: () => void cancels++ },
        audit,
        now: () => now,
        client: (credentials) => {
          clients.push(credentials);
          return {
            fetch: async () => {
              await opts.fetchGate?.();
              if (opts.fetchFails) throw new Error("连不上钉钉");
              return structuredClone(opts.data ?? contacts);
            },
            check: async () => {
              if (credentials.appSecret === "wrong") throw new Error("取钉钉 accessToken 失败: invalidClientIdOrSecret");
              return check;
            },
            sendWorkNotice: async (agentId, userIds, content) => {
              if (agentId === "403") throw new Error("钉钉接口 /topapi/message/corpconversation/asyncsend_v2 返回错误 60011: 没有权限");
              sent.push({ appKey: credentials.appKey, agentId, userIds, content });
            },
          };
        },
      });
    const settings = make();
    await settings.init();
    const actions = async () => (await auditStore.list({ limit: 50 })).map((e) => [e.action, e.detail.change]).reverse();
    return {
      settings,
      store,
      make,
      runs,
      clients,
      sent,
      orgStore,
      actions,
      resets: () => resets,
      cancels: () => cancels,
      advance: (ms: number) => void (now = new Date(now.getTime() + ms)),
    };
  }

  it("AgentId:填了才推送;只能是数字;换成别的应用的凭据后清掉,同一应用换 Secret 时保留;测试通知发给自己", async () => {
    const { settings, sent, actions, make } = await setup();
    await settings.saveCredentials("local:u-admin", { appKey: "key1", appSecret: "secret1" });
    expect(settings.messenger()).toBeUndefined();
    expect(await settings.testNotice("dt-admin")).toEqual({ ok: false, error: "还没有填 AgentId" });
    await expect(settings.setAgentId("local:u-admin", "abc")).rejects.toThrow("一串数字");
    await settings.setAgentId("local:u-admin", " 3001 ");
    expect(settings.view().agentId).toBe("3001");
    expect((await actions()).at(-1)).toEqual(["dingtalk.config", "agent"]);
    // 重新读出来也在
    const reloaded = make();
    await reloaded.init();
    expect(reloaded.agentId()).toBe("3001");

    expect(await settings.testNotice(undefined)).toMatchObject({ ok: false, error: expect.stringContaining("不是从钉钉同步来的") });
    expect(await settings.testNotice("dt-admin")).toEqual({ ok: true });
    expect(sent).toEqual([{ appKey: "key1", agentId: "3001", userIds: ["dt-admin"], content: expect.stringContaining("测试通知") }]);

    await settings.saveCredentials("local:u-admin", { appKey: "key1", appSecret: "secret2" });
    expect(settings.agentId()).toBe("3001");
    await settings.saveCredentials("local:u-admin", { appKey: "key2", appSecret: "secret2" });
    expect(settings.agentId()).toBeUndefined();

    await settings.setAgentId("local:u-admin", "403");
    expect(await settings.testNotice("dt-admin")).toMatchObject({ ok: false, error: expect.stringContaining("60011") });
    await settings.setAgentId("local:u-admin", "");
    expect(settings.messenger()).toBeUndefined();
  });

  it("推送类型:默认是别人对应用的操作和告警;选过后按选的(可以都不选),只认已有的类型,换凭据后照常沿用;记审计", async () => {
    const { settings, actions, make } = await setup();
    await settings.saveCredentials("local:u-admin", { appKey: "key1", appSecret: "secret1" });
    expect(settings.view().pushKinds).toEqual([
      "app.visibility", "app.disabled", "app.enabled", "app.deleted", "app.transfer_in", "app.transfer_out", "alert", "alert.company",
    ]);
    await expect(settings.setPushKinds("local:u-admin", ["alert", "nope"])).rejects.toThrow("nope");
    await settings.setPushKinds("local:u-admin", ["alert", "release.failed", "alert"]);
    expect(settings.pushKinds()).toEqual(["release.failed", "alert"]);
    const [, detail] = (await actions()).at(-1)!;
    expect(detail).toBe("push");
    const reloaded = make();
    await reloaded.init();
    expect(reloaded.pushKinds()).toEqual(["release.failed", "alert"]);
    await settings.saveCredentials("local:u-admin", { appKey: "key2", appSecret: "secret2" });
    expect(settings.pushKinds()).toEqual(["release.failed", "alert"]);
    await settings.setPushKinds("local:u-admin", []);
    expect(settings.pushKinds()).toEqual([]);
  });

  it("用环境变量里的凭据时,AgentId 也用环境变量的;页面上改不了", async () => {
    const { settings } = await setup({ env: { appKey: "envkey", appSecret: "envsecret", agentId: "42" } });
    expect(settings.view().agentId).toBe("42");
    expect(settings.messenger()).toBeDefined();
    await expect(settings.setAgentId("local:u-admin", "43")).rejects.toThrow("服务配置");
  });

  it("没有配置时什么都不开;环境变量里有凭据时用它,一直开着", async () => {
    const none = await setup();
    expect(none.settings.view()).toMatchObject({ mode: "none", enabled: false, appKey: null });
    expect(none.settings.configured()).toBe(false);
    expect(none.settings.source()).toBeUndefined();

    await storeCase.reset();
    const env = await setup({ env: { appKey: "envkey", appSecret: "envsecret", syncMinutes: 30 } });
    expect(env.settings.view()).toMatchObject({ mode: "env", enabled: true, appKey: "envkey", syncMinutes: 30, envConfigured: true });
    expect(env.settings.syncEnabled()).toBe(true);
    await expect(env.settings.pause("local:u-admin")).rejects.toThrow("服务配置");
  });

  it("保存凭据:Secret 加密存库、不返回;同步回到未开启;记审计只记 Client ID", async () => {
    const { settings, store, actions, resets } = await setup({ env: { appKey: "envkey", appSecret: "envsecret" } });
    await settings.saveCredentials("local:u-admin", { appKey: " dingkey ", appSecret: " s3cret " });
    const view = settings.view();
    expect(view).toMatchObject({ mode: "page", appKey: "dingkey", enabled: false, previewedAt: null });
    expect(JSON.stringify(view)).not.toContain("s3cret");
    const saved = await store.get();
    expect(saved!.appSecret).not.toContain("s3cret");
    expect(saved!.credentialsVersion).toBe(1);
    expect(resets()).toBe(1);
    expect(await actions()).toEqual([["dingtalk.config", "credentials"]]);
  });

  it("重启后从数据库读出配置,用同一个 SECRETS_KEY 解得开", async () => {
    const box = SecretBox.random();
    const first = await setup({ box });
    await first.settings.saveCredentials("local:u-admin", { appKey: "dingkey", appSecret: "s3cret" });
    const again = first.make();
    await again.init();
    expect(again.view()).toMatchObject({ mode: "page", appKey: "dingkey" });
    again.source();
    expect(first.clients.at(-1)).toEqual({ appKey: "dingkey", appSecret: "s3cret" });
  });

  it("没设 SECRETS_KEY 时不能在页面上保存", async () => {
    const { settings } = await setup({ box: null });
    expect(settings.view().canSave).toBe(false);
    await expect(settings.saveCredentials("local:u-admin", { appKey: "k", appSecret: "s" })).rejects.toThrow("SECRETS_KEY");
  });

  it("要先预览才能开启;预览不写组织架构;开启后立即同步一次", async () => {
    const { settings, orgStore, runs, actions } = await setup();
    await settings.saveCredentials("local:u-admin", { appKey: "dingkey", appSecret: "s3cret" });
    await expect(settings.enable("local:u-admin")).rejects.toThrow("先预览");

    const before = await orgStore.load();
    const preview = await settings.preview();
    expect(await orgStore.load()).toEqual(before);
    expect(preview).toMatchObject({ ok: true, canEnable: true, active: 2 });
    if (!preview.ok) throw new Error();
    expect(preview.lists.linkedUsers.items).toEqual([{ id: "local:u-admin", name: "管理员" }]);
    expect(preview.lists.joined.items.map((i) => i.name)).toEqual(["Alice"]);
    expect(preview.lists.createdDepartments.items.map((i) => i.name)).toEqual(["财务部"]);
    expect(settings.view().previewedAt).not.toBeNull();

    await settings.enable("local:u-admin");
    expect(settings.view().enabled).toBe(true);
    expect(settings.syncEnabled()).toBe(true);
    expect(runs).toHaveLength(1);
    expect(await actions()).toEqual([
      ["dingtalk.config", "credentials"],
      ["dingtalk.config", "enable"],
    ]);
  });

  it("预览取数期间换了凭据:这次预览不算数,新凭据仍要重新预览", async () => {
    let release!: () => void;
    let gated = true;
    const { settings } = await setup({
      fetchGate: () => (gated ? new Promise<void>((r) => (release = r)) : Promise.resolve()),
    });
    await settings.saveCredentials("local:u-admin", { appKey: "old", appSecret: "s" });
    const running = settings.preview();
    await new Promise((r) => setTimeout(r, 0));
    await settings.saveCredentials("local:u-admin", { appKey: "new", appSecret: "s2" });
    release();
    const result = await running;
    expect(result).toMatchObject({ ok: true, canEnable: false });
    expect(settings.view().previewedAt).toBeNull();
    await expect(settings.enable("local:u-admin")).rejects.toThrow("先预览");
    gated = false;
    await settings.preview();
    await settings.enable("local:u-admin");
  });

  it("预览有问题或取不到数据时不能开启", async () => {
    const bad = await setup({ data: { ...contacts, users: [] } });
    await bad.settings.saveCredentials("local:u-admin", { appKey: "k", appSecret: "s" });
    expect(await bad.settings.preview()).toMatchObject({ ok: false, problems: [expect.stringContaining("没有返回任何人员")] });
    await expect(bad.settings.enable("local:u-admin")).rejects.toThrow("先预览");

    await storeCase.reset();
    const failing = await setup({ fetchFails: true });
    await failing.settings.saveCredentials("local:u-admin", { appKey: "k", appSecret: "s" });
    expect(await failing.settings.preview()).toMatchObject({ ok: false, problems: [expect.stringContaining("连不上钉钉")] });
  });

  it("预览 24 小时后失效;换凭据后要重新预览,开着的同步也会停下", async () => {
    const { settings, advance } = await setup();
    await settings.saveCredentials("local:u-admin", { appKey: "k", appSecret: "s" });
    await settings.preview();
    advance(PREVIEW_TTL_MS + 1);
    await expect(settings.enable("local:u-admin")).rejects.toThrow("先预览");
    await settings.preview();
    await settings.enable("local:u-admin");

    await settings.saveCredentials("local:u-admin", { appKey: "k2", appSecret: "s2" });
    expect(settings.view()).toMatchObject({ enabled: false, previewedAt: null, appKey: "k2" });
    await expect(settings.enable("local:u-admin")).rejects.toThrow("先预览");
  });

  it("暂停后 24 小时内恢复不用重新预览;暂停期间仍算配置了(从钉钉来的仍然只读)", async () => {
    const { settings, advance, cancels } = await setup();
    await settings.saveCredentials("local:u-admin", { appKey: "k", appSecret: "s" });
    await settings.preview();
    await settings.enable("local:u-admin");
    advance(PREVIEW_TTL_MS - 1000);
    await settings.pause("local:u-admin");
    expect(settings.syncEnabled()).toBe(false);
    expect(cancels()).toBe(1);
    expect(settings.configured()).toBe(true);
    advance(3600_000);
    await settings.enable("local:u-admin");
    expect(settings.syncEnabled()).toBe(true);
  });

  it("同步周期:5 到 1440 分钟", async () => {
    const { settings } = await setup();
    await settings.saveCredentials("local:u-admin", { appKey: "k", appSecret: "s" });
    await expect(settings.setSyncMinutes("local:u-admin", 4)).rejects.toThrow("5 到 1440");
    await expect(settings.setSyncMinutes("local:u-admin", 1.5)).rejects.toThrow();
    await settings.setSyncMinutes("local:u-admin", 30);
    expect(settings.syncMinutes()).toBe(30);
  });

  it("清除页面配置:有环境变量就改用它,没有就不再同步", async () => {
    const { settings, store, actions } = await setup({ env: { appKey: "envkey", appSecret: "envsecret" } });
    await settings.saveCredentials("local:u-admin", { appKey: "k", appSecret: "s" });
    await settings.clear("local:u-admin");
    expect(await store.get()).toBeUndefined();
    expect(settings.view()).toMatchObject({ mode: "env", appKey: "envkey", enabled: true });
    expect((await actions()).at(-1)).toEqual(["dingtalk.config", "clear"]);
  });

  it("测试连接:可以测还没保存的凭据;失败时返回原因不抛错", async () => {
    const { settings } = await setup();
    expect(await settings.test()).toEqual({ ok: false, error: "还没有配置钉钉应用凭据" });
    expect(await settings.test({ appKey: "k", appSecret: "s" })).toEqual({ ok: true, ...check });
    expect(await settings.test({ appKey: "k", appSecret: "wrong" })).toMatchObject({ ok: false, error: expect.stringContaining("invalidClientIdOrSecret") });
  });

  it("SECRETS_KEY 改过、解不开时:不同步,测试连接说明要重新填", async () => {
    const first = await setup();
    await first.settings.saveCredentials("local:u-admin", { appKey: "k", appSecret: "s" });
    const other = await setup({ box: SecretBox.random() });
    // 同步任务拿到错误后按失败处理并告警,不能当成“没有配置”悄悄跳过
    expect(() => other.settings.source()).toThrow("重新填写");
    await expect(other.settings.preview()).rejects.toThrow("重新填写");
    expect(await other.settings.test()).toMatchObject({ ok: false, error: expect.stringContaining("重新填写") });
  });
});

describe("Organization 的只读判断跟着钉钉配置走", () => {
  it("配置了才只读,清除后又能改", async () => {
    const orgStore = new MemoryOrgStore();
    await orgStore.update(() => ({
      departments: [{ id: "local:d-root", parentId: null, name: "公司", dingtalkId: "1" }],
      users: [
        { id: "local:u-admin", name: "管理员", active: true, departmentIds: ["local:d-root"], mobile: "13800000005" },
        { id: "local:u-a", name: "A", active: true, departmentIds: ["local:d-root"], mobile: "13800000001", dingtalkId: "a" },
      ],
    }));
    const directory = new MemoryDirectory();
    let configured = true;
    const organization = new Organization(orgStore, directory, new AuditLog(new MemoryAuditStore(), directory), {
      fixedAdmins: new Set(),
      dingtalkSync: () => configured,
    });
    await expect(organization.deactivate("local:u-admin", "local:u-a")).rejects.toThrow("钉钉");
    configured = false;
    await organization.deactivate("local:u-admin", "local:u-a");
  });
});
