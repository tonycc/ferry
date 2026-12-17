import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeAdapters } from "../adapters/fake";
import { buildServer } from "../api/server";
import type { Channel, User } from "../identity";
import { PublisherService } from "../service";
import { SecretBox } from "../secrets";
import { storeCases, type StoreCase } from "../test/stores";
import { appZip } from "../test/zip";
import { Engine } from "./engine";

/**
 * 组织架构:
 * 公司(根)
 * ├── 财务部 finance
 * │   └── 应付组 finance-ap
 * └── 销售部 sales
 */
const dave = { id: "local:dave", departments: ["finance-ap"], isAdmin: false };
const bob = { id: "local:bob", departments: ["finance"], isAdmin: false };
const carol = { id: "local:carol", departments: ["sales"], isAdmin: false };
const erin = { id: "local:erin", departments: ["sales"], isAdmin: false };
const admin = { id: "local:admin", departments: ["root"], isAdmin: true };
/** 应付组的负责人 */
const lead = { id: "local:lead", departments: ["finance-ap"], isAdmin: false };

let storeCase: StoreCase;

/** 组织架构;carolActive 为 false 时 Carol 离职(保留部门) */
function org(carolActive = true) {
  return {
    departments: [
      { id: "root", parentId: null, name: "公司" },
      { id: "finance", parentId: "root", name: "财务部" },
      { id: "finance-ap", parentId: "finance", name: "应付组", managerIds: [lead.id] },
      { id: "sales", parentId: "root", name: "销售部" },
    ],
    users: [
      { id: dave.id, name: "Dave", active: true, departmentIds: ["finance-ap"] },
      { id: bob.id, name: "Bob", active: true, departmentIds: ["finance"] },
      { id: carol.id, name: "Carol", active: carolActive, departmentIds: ["sales"] },
      { id: erin.id, name: "Erin", active: true, departmentIds: ["sales"] },
      { id: lead.id, name: "Lead", active: true, departmentIds: ["finance-ap"] },
      { id: admin.id, name: "Admin", active: true, departmentIds: ["root"], isAdmin: true },
    ],
  };
}

function setup() {
  const store = storeCase.create();
  const secretBox = SecretBox.random();
  const adapters = createFakeAdapters();
  adapters.directory.replace(org());
  const service = new PublisherService(store, new Engine(store, adapters, { maxFixAttempts: 1, secretBox }), adapters, {
    appsDomain: "apps.test",
    maxAppsPerUser: 10,
    publicUrl: "http://ferry.test",
    uploadTtlMs: 60_000,
    secretBox,
  });

  async function publish(user: User, name: string, marker = "v1") {
    const prepared = await service.prepareApp(user, name);
    const manifest = `name: ${name}\ntemplate: static\nvisibility: self\n`;
    await service.receiveUpload(prepared.uploadUrl.split("/").pop()!, appZip(manifest, marker));
    const { releaseId } = await service.publish(user, { name, version: prepared.version });
    await service.settle(releaseId);
  }

  const names = async (user: User) => (await service.listAccessibleApps(user)).map((a) => a.name).sort();

  return { service, adapters, publish, names };
}

describe.each(storeCases("ferry_test_accessible"))("存储:$name", (c) => {
  beforeAll(() => c.init());
  beforeEach(async () => {
    storeCase = c;
    await c.reset();
  });
  afterAll(() => c.close());

  describe("可用应用", () => {
    it("按可见范围列出能打开的在线应用,和网关判断一致", async () => {
      const { service, adapters, publish, names } = setup();
      await publish(dave, "mine-only"); // 仅自己
      await publish(dave, "ap-dept");
      await service.setVisibility(dave, "ap-dept", "department");
      await publish(bob, "fin-dept");
      await service.setVisibility(bob, "fin-dept", "department");
      await publish(carol, "everyone");
      await service.setVisibility(carol, "everyone", "company");
      await publish(carol, "pick-erin");
      await service.setVisibility(carol, "pick-erin", "custom", { audience: { departments: [], users: [erin.id] } });
      await publish(carol, "pick-finance");
      await service.setVisibility(carol, "pick-finance", "custom", {
        audience: { departments: [{ id: "finance", includeSub: true }], users: [] },
      });
      await publish(carol, "pick-finance-only");
      await service.setVisibility(carol, "pick-finance-only", "custom", {
        audience: { departments: [{ id: "finance", includeSub: false }], users: [] },
      });

      // 自己的(含仅自己)、本部门(应付组)、上级部门的“本部门可见”不算(只往上看负责人的上级)、全公司、按部门含下级选中
      expect(await names(dave)).toEqual(["ap-dept", "everyone", "mine-only", "pick-finance"]);
      // Bob 在财务部:应付组的“本部门可见”包含上级部门
      expect(await names(bob)).toEqual(["ap-dept", "everyone", "fin-dept", "pick-finance", "pick-finance-only"]);
      expect(await names(erin)).toEqual(["everyone", "pick-erin"]);

      // 停用、下线、从没上线过的都不列
      await service.disableApp(admin, "everyone", "测试");
      await service.unpublish(dave, "ap-dept");
      adapters.platform.failDeployMarkers.add("broken");
      await publish(dave, "never-live", "broken");
      expect(await names(dave)).toEqual(["mine-only", "pick-finance"]);

      const [own] = (await service.listAccessibleApps(dave)).filter((a) => a.name === "mine-only");
      expect(own).toEqual({ name: "mine-only", url: "https://mine-only.apps.test", ownerName: "Dave", ownerDepartments: ["应付组"], isOwner: true });
      const [shared] = await service.listAccessibleApps(erin);
      expect(shared).toEqual({ name: "pick-erin", url: "https://pick-erin.apps.test", ownerName: "Carol", ownerDepartments: ["销售部"], isOwner: false });
    });

    it("部门负责人能打开下级“仅自己”可见的应用,和网关一致;平台管理员不因为是管理员就列出别人的应用", async () => {
      const { service, publish, names } = setup();
      await publish(dave, "mine-only");
      await publish(bob, "bob-only"); // Bob 在财务部,不是 Lead 的下级
      expect(await names(lead)).toEqual(["mine-only"]);
      expect(await names(admin)).toEqual([]);
      const [app] = await service.listAccessibleApps(lead);
      expect(app).toMatchObject({ ownerName: "Dave", isOwner: false });
    });

    it("负责人离职后应用照常列出,姓名和部门按他最后所属的部门显示", async () => {
      const { service, adapters, publish } = setup();
      await publish(carol, "everyone");
      await service.setVisibility(carol, "everyone", "company");
      adapters.directory.replace(org(false));
      expect(await service.listAccessibleApps(erin)).toEqual([
        { name: "everyone", url: "https://everyone.apps.test", ownerName: "Carol", ownerDepartments: ["销售部"], isOwner: false },
      ]);
    });

    it("接口只走网页登录入口", async () => {
      const { service, publish } = setup();
      await publish(carol, "everyone");
      await service.setVisibility(carol, "everyone", "company");
      const channels: Channel[] = [];
      const app = buildServer(service, async (_req, channel) => {
        channels.push(channel);
        return erin;
      }, { maxArchiveBytes: 1024 * 1024 });
      app.log.level = "silent";
      const res = await app.inject({ method: "GET", url: "/api/accessible-apps" });
      expect(res.statusCode).toBe(200);
      expect(res.json().map((a: { name: string }) => a.name)).toEqual(["everyone"]);
      expect(channels).toEqual(["console"]);
    });
  });
});
