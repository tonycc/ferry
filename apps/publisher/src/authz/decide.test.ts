import { describe, expect, it } from "vitest";
import { MemoryDirectory } from "../adapters/directory";
import { canAccess } from "./decide";

/**
 * 组织架构:
 * company(根)
 * ├── finance
 * │   └── finance-ap
 * │       └── finance-ap-east
 * ├── sales
 * └── ops
 */
function org() {
  const dir = new MemoryDirectory();
  dir.setDepartment("company", null);
  dir.setDepartment("finance", "company");
  dir.setDepartment("finance-ap", "finance");
  dir.setDepartment("finance-ap-east", "finance-ap");
  dir.setDepartment("sales", "company");
  dir.setDepartment("ops", "company");
  // 负责人同时在应付组和运营部
  dir.setUserDepartments("alice", ["finance-ap", "ops"]);
  return dir;
}

const viewer = (id: string, ...departments: string[]) => ({ id, departments });
const app = (visibility: "self" | "department" | "company") => ({ ownerId: "alice", visibility });

describe("canAccess", () => {
  it("self: 只有负责人能访问", async () => {
    const dir = org();
    expect(await canAccess(app("self"), viewer("alice"), dir)).toBe(true);
    expect(await canAccess(app("self"), viewer("bob", "finance-ap"), dir)).toBe(false);
  });

  it("company: 所有人都能访问,包括不在组织架构里的人", async () => {
    expect(await canAccess(app("company"), viewer("carol"), org())).toBe(true);
  });

  describe("department", () => {
    it("和负责人任一部门相同就能访问", async () => {
      const dir = org();
      expect(await canAccess(app("department"), viewer("bob", "finance-ap"), dir)).toBe(true);
      expect(await canAccess(app("department"), viewer("dan", "ops"), dir)).toBe(true);
      expect(await canAccess(app("department"), viewer("erin", "sales", "ops"), dir)).toBe(true);
    });

    it("负责人部门的上级部门能访问,逐级向上", async () => {
      expect(await canAccess(app("department"), viewer("frank", "finance"), org())).toBe(true);
    });

    it("下级部门、平级部门不能访问", async () => {
      const dir = org();
      expect(await canAccess(app("department"), viewer("gina", "finance-ap-east"), dir)).toBe(false);
      expect(await canAccess(app("department"), viewer("hank", "sales"), dir)).toBe(false);
    });

    it("根部门不算上级:直接挂在根部门下的人不能访问", async () => {
      expect(await canAccess(app("department"), viewer("ceo", "company"), org())).toBe(false);
    });

    it("按负责人当前的部门判断:调岗后立即生效", async () => {
      const dir = org();
      dir.setUserDepartments("alice", ["sales"]);
      expect(await canAccess(app("department"), viewer("bob", "finance-ap"), dir)).toBe(false);
      expect(await canAccess(app("department"), viewer("hank", "sales"), dir)).toBe(true);
    });

    it("没有部门的访问者、不在组织架构里的负责人:都不放行", async () => {
      const dir = org();
      expect(await canAccess(app("department"), viewer("ivy"), dir)).toBe(false);
      const orphan = { ownerId: "ghost", visibility: "department" as const };
      expect(await canAccess(orphan, viewer("bob", "finance-ap"), dir)).toBe(false);
    });

    it("部门数据有环时不会死循环", async () => {
      const dir = new MemoryDirectory();
      dir.setDepartment("a", "b");
      dir.setDepartment("b", "a");
      dir.setUserDepartments("alice", ["a"]);
      expect(await canAccess(app("department"), viewer("bob", "b"), dir)).toBe(true);
      expect(await canAccess(app("department"), viewer("carol", "c"), dir)).toBe(false);
    });
  });

  describe("上级(部门负责人)", () => {
    it("所在部门及各级上级部门的负责人,不论可见范围都能访问", async () => {
      const dir = org();
      dir.setDepartmentManagers("finance-ap", ["lead-ap"]);
      dir.setDepartmentManagers("finance", ["cfo"]);
      dir.setDepartmentManagers("ops", ["lead-ops"]);
      for (const manager of ["lead-ap", "cfo", "lead-ops"]) {
        expect(await canAccess(app("self"), viewer(manager), dir)).toBe(true);
      }
    });

    it("根部门的负责人是所有人的上级(和“本部门可见”不同,根部门这里算数)", async () => {
      const dir = org();
      dir.setDepartmentManagers("company", ["ceo"]);
      expect(await canAccess(app("self"), viewer("ceo", "company"), dir)).toBe(true);
    });

    it("下级部门、平级部门的负责人,以及负责人所在部门的普通同事,都不算上级", async () => {
      const dir = org();
      dir.setDepartmentManagers("finance-ap-east", ["lead-east"]);
      dir.setDepartmentManagers("sales", ["lead-sales"]);
      expect(await canAccess(app("self"), viewer("lead-east", "finance-ap-east"), dir)).toBe(false);
      expect(await canAccess(app("self"), viewer("lead-sales", "sales"), dir)).toBe(false);
      expect(await canAccess(app("self"), viewer("bob", "finance-ap"), dir)).toBe(false);
    });

    it("离职的负责人不算(组织架构快照里离职的人不进负责人名单)", async () => {
      const dir = new MemoryDirectory();
      dir.replace({
        departments: [
          { id: "local:root", parentId: null, name: "公司" },
          { id: "local:fin", parentId: "local:root", name: "财务", managerIds: ["local:boss", "local:gone"] },
        ],
        users: [
          { id: "local:alice", name: "A", active: true, departmentIds: ["local:fin"] },
          { id: "local:boss", name: "B", active: true, departmentIds: ["local:root"] },
          { id: "local:gone", name: "G", active: false, departmentIds: ["local:root"] },
        ],
      });
      const target = { ownerId: "local:alice", visibility: "self" as const };
      expect(await canAccess(target, viewer("local:boss"), dir)).toBe(true);
      expect(await canAccess(target, viewer("local:gone"), dir)).toBe(false);
    });

    it("负责人自己的应用不因为自己是部门负责人而改变什么;部门数据有环时不会死循环", async () => {
      const dir = new MemoryDirectory();
      dir.setDepartment("a", "b");
      dir.setDepartment("b", "a");
      dir.setUserDepartments("alice", ["a"]);
      expect(await dir.isManagerOf("alice", "alice")).toBe(false);
      expect(await canAccess(app("self"), viewer("x"), dir)).toBe(false);
      dir.setDepartmentManagers("b", ["x"]);
      expect(await canAccess(app("self"), viewer("x"), dir)).toBe(true);
    });
  });

  describe("指定范围(custom)", () => {
    const custom = (audience: { departments: { id: string; includeSub: boolean }[]; users: string[] }) => ({
      ownerId: "alice",
      visibility: "custom" as const,
      audience,
    });

    it("名单里的人能访问,别人不能", async () => {
      const dir = org();
      const target = custom({ departments: [], users: ["bob"] });
      expect(await canAccess(target, viewer("bob", "sales"), dir)).toBe(true);
      expect(await canAccess(target, viewer("carol", "finance-ap"), dir)).toBe(false);
    });

    it("选中的部门:不含下级时只有直属的人;含下级时各级下级部门都算", async () => {
      const dir = org();
      const direct = custom({ departments: [{ id: "finance", includeSub: false }], users: [] });
      expect(await canAccess(direct, viewer("frank", "finance"), dir)).toBe(true);
      expect(await canAccess(direct, viewer("gina", "finance-ap-east"), dir)).toBe(false);
      const withSub = custom({ departments: [{ id: "finance", includeSub: true }], users: [] });
      expect(await canAccess(withSub, viewer("gina", "finance-ap-east"), dir)).toBe(true);
      expect(await canAccess(withSub, viewer("hank", "sales"), dir)).toBe(false);
    });

    it("选根部门并含下级等于全公司在组织架构里的人;和本部门可见不同,不看负责人在哪个部门", async () => {
      const dir = org();
      const all = custom({ departments: [{ id: "company", includeSub: true }], users: [] });
      expect(await canAccess(all, viewer("hank", "sales"), dir)).toBe(true);
      expect(await canAccess(all, viewer("nobody"), dir)).toBe(false);
      const salesOnly = custom({ departments: [{ id: "sales", includeSub: false }], users: [] });
      expect(await canAccess(salesOnly, viewer("bob", "finance-ap"), dir)).toBe(false);
    });

    it("负责人本人和他的上级不论名单都能访问;没有名单时只有他们能访问", async () => {
      const dir = org();
      dir.setDepartmentManagers("finance", ["cfo"]);
      const empty = { ownerId: "alice", visibility: "custom" as const };
      expect(await canAccess(empty, viewer("alice"), dir)).toBe(true);
      expect(await canAccess(empty, viewer("cfo"), dir)).toBe(true);
      expect(await canAccess(empty, viewer("bob", "finance-ap"), dir)).toBe(false);
    });
  });
});
