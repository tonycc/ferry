import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryDirectory } from "../adapters/directory";
import { DingTalkContacts } from "../adapters/dingtalk-contacts";
import { AuditLog } from "../audit/log";
import { MemoryAuditStore } from "../audit/store";
import { storeCases, type StoreCase } from "../test/stores";
import { mergeContacts, type Contacts, type MergeOptions } from "./dingtalk";
import { DingTalkSync } from "./dingtalk-sync";
import { Organization } from "./service";
import type { OrgSnapshot } from "./snapshot";

/** 试用期间在控制台建的组织架构:公司 → 财务部、销售部(本地);Admin 是管理员,Lee 是外包(钉钉里没有) */
function trialOrg(): OrgSnapshot {
  return {
    departments: [
      { id: "local:d-root", parentId: null, name: "示例公司" },
      { id: "local:d-fin", parentId: "local:d-root", name: "财务部", managerIds: ["local:u-bob"] },
      { id: "local:d-sales", parentId: "local:d-root", name: "销售部" },
      { id: "local:d-temp", parentId: "local:d-root", name: "临时项目组" },
    ],
    users: [
      { id: "local:u-admin", name: "管理员", active: true, departmentIds: ["local:d-root"], mobile: "13800000005", isAdmin: true },
      { id: "local:u-alice", name: "Alice", active: true, departmentIds: ["local:d-fin"], mobile: "13800000001" },
      { id: "local:u-bob", name: "Bob", active: true, departmentIds: ["local:d-fin"], mobile: "13800000002", isAdmin: true },
      { id: "local:u-lee", name: "Lee", active: true, departmentIds: ["local:d-temp"], mobile: "13900000009" },
      { id: "local:u-old", name: "Old", active: false, departmentIds: ["local:d-sales"], mobile: "13800000008" },
    ],
  };
}

/** 钉钉通讯录:公司(1) → 财务部(2) → 应付组(4);公司 → 销售部(3)。Carol 是新人 */
function contacts(overrides: Partial<Contacts> = {}): Contacts {
  return {
    departments: [
      { id: "1", parentId: null, name: "示例公司" },
      { id: "2", parentId: "1", name: "财务部" },
      { id: "3", parentId: "1", name: "销售部" },
      { id: "4", parentId: "2", name: "应付组" },
    ],
    users: [
      { id: "admin01", name: "管理员", mobile: "+86 138-0000-0005", departmentIds: ["1"] },
      { id: "alice01", name: "Alice 王", mobile: "13800000001", jobNumber: "A001", departmentIds: ["4"] },
      { id: "bob01", name: "Bob", mobile: "13800000002", departmentIds: ["2"] },
      { id: "carol01", name: "Carol", mobile: "13800000003", departmentIds: ["3"] },
    ],
    ...overrides,
  };
}

const options: MergeOptions = { fixedAdmins: new Set<string>() };

function merged(current: OrgSnapshot, c: Contacts, opts: MergeOptions = options) {
  const result = mergeContacts(current, c, opts);
  if (!result.ok) throw new Error(result.problems.join(";"));
  return result;
}

/** 同一份通讯录连续同步两次(第二次才会标记离职) */
function mergedTwice(current: OrgSnapshot, c: Contacts, opts: MergeOptions = options) {
  return merged(merged(current, c, opts).snapshot, c, opts);
}

const user = (org: OrgSnapshot, id: string) => org.users.find((u) => u.id === id)!;
const dept = (org: OrgSnapshot, id: string) => org.departments.find((d) => d.id === id);

describe("mergeContacts:第一次同步(接管控制台建的数据)", () => {
  it("人员按手机号对应、部门按同一上级下同名对应,Ferry 的 ID 不变,只记下钉钉 ID", () => {
    const { snapshot, report } = merged(trialOrg(), contacts());
    expect(user(snapshot, "local:u-alice")).toMatchObject({
      dingtalkId: "alice01",
      name: "Alice 王",
      jobNumber: "A001",
      departmentIds: ["dingtalk:d-4"],
      active: true,
    });
    expect(user(snapshot, "local:u-admin")).toMatchObject({ dingtalkId: "admin01", mobile: "13800000005", isAdmin: true });
    expect(dept(snapshot, "local:d-root")).toMatchObject({ dingtalkId: "1", parentId: null });
    expect(dept(snapshot, "local:d-fin")).toMatchObject({ dingtalkId: "2", managerIds: ["local:u-bob"] });
    expect(dept(snapshot, "dingtalk:d-4")).toMatchObject({ dingtalkId: "4", parentId: "local:d-fin", name: "应付组" });
    expect(report.linkedUsers.sort()).toEqual(["local:u-admin", "local:u-alice", "local:u-bob"]);
    expect(report.joined).toEqual(["dingtalk:u-carol01"]);
    expect(report.linkedDepartments.sort()).toEqual(["local:d-fin", "local:d-root", "local:d-sales"]);
    expect(report.createdDepartments).toEqual(["dingtalk:d-4"]);
  });

  it("钉钉里没有的在职人员和部门不动,列出来交给管理员;离职的人照旧", () => {
    const { snapshot, report } = merged(trialOrg(), contacts());
    expect(user(snapshot, "local:u-lee")).toMatchObject({ active: true, departmentIds: ["local:d-temp"] });
    expect(user(snapshot, "local:u-lee").dingtalkId).toBeUndefined();
    expect(dept(snapshot, "local:d-temp")?.dingtalkId).toBeUndefined();
    expect(report.unmatchedUsers).toEqual(["local:u-lee"]);
    expect(report.unmatchedDepartments).toEqual(["local:d-temp"]);
    expect(report.departed).toEqual([]);
    expect(user(snapshot, "local:u-old").active).toBe(false);
  });

  it("组织架构还是空的时候整份从钉钉建", () => {
    const { snapshot, report } = merged({ departments: [], users: [] }, contacts());
    expect(snapshot.departments).toHaveLength(4);
    expect(report.joined).toHaveLength(4);
    expect(dept(snapshot, "dingtalk:d-1")?.parentId).toBeNull();
  });

  it("新 ID 和已有的重复时加后缀;钉钉 userid 里的特殊字符换掉", () => {
    const current = trialOrg();
    current.users.push({ id: "dingtalk:u-carol01", name: "旧 Carol", active: false, departmentIds: [] });
    const c = contacts();
    c.users.push({ id: "张 三", name: "张三", mobile: "13800000010", departmentIds: ["3"] });
    const { report } = merged(current, c);
    expect(report.joined).toEqual(["dingtalk:u-carol01-2", "dingtalk:u-___"]);
  });
});

describe("mergeContacts:之后的同步", () => {
  const synced = () => merged(trialOrg(), contacts()).snapshot;

  it("钉钉返回的部门顺序变了不算变化", () => {
    const base = merged(trialOrg(), contacts({ users: [...contacts().users.slice(0, 4), { id: "z", name: "Z", mobile: "13800000011", departmentIds: ["3", "4"] }] })).snapshot;
    const c = contacts();
    c.users = [...c.users.slice(0, 4), { id: "z", name: "Z", mobile: "13800000011", departmentIds: ["4", "3"] }];
    expect(merged(base, c).report.updatedUsers).toEqual([]);
  });

  it("第一次按手机号对应上、姓名不同的人列出来请管理员核对", () => {
    const { report } = merged(trialOrg(), contacts());
    expect(report.renamedLinks).toEqual([{ id: "local:u-alice", from: "Alice", to: "Alice 王" }]);
  });

  it("没有变化时报告为空", () => {
    const { report } = merged(synced(), contacts());
    expect(report.joined.length + report.updatedUsers.length + report.departed.length + report.linkedUsers.length).toBe(0);
  });

  it("改名、换部门、调整上级按钉钉更新,ID 不变", () => {
    const c = contacts();
    c.users[1] = { ...c.users[1]!, name: "Alice Wang", departmentIds: ["3"] };
    c.departments[3] = { id: "4", parentId: "3", name: "应收组" };
    const { snapshot, report } = merged(synced(), c);
    expect(user(snapshot, "local:u-alice")).toMatchObject({ name: "Alice Wang", departmentIds: ["local:d-sales"] });
    expect(dept(snapshot, "dingtalk:d-4")).toMatchObject({ parentId: "local:d-sales", name: "应收组" });
    expect(report.updatedUsers).toEqual(["local:u-alice"]);
    expect(report.updatedDepartments).toEqual(["dingtalk:d-4"]);
  });

  it("钉钉里第一次没取到先不离职;连续两次没有才标记离职:取消管理员和部门负责人,保留部门", () => {
    const c = contacts();
    c.users = c.users.filter((u) => u.id !== "bob01");
    const once = merged(synced(), c);
    expect(once.report.departed).toEqual([]);
    expect(once.report.missingOnce).toEqual(["local:u-bob"]);
    expect(user(once.snapshot, "local:u-bob")).toMatchObject({ active: true, isAdmin: true, dingtalkMissing: 1 });
    const { snapshot, report } = merged(once.snapshot, c);
    expect(report.departed).toEqual(["local:u-bob"]);
    expect(user(snapshot, "local:u-bob")).toMatchObject({ active: false, departmentIds: ["local:d-fin"] });
    expect(user(snapshot, "local:u-bob").isAdmin).toBeUndefined();
    expect(dept(snapshot, "local:d-fin")?.managerIds).toBeUndefined();
    expect(user(snapshot, "local:u-bob").dingtalkMissing).toBeUndefined();
  });

  it("没取到一次后又取到了:计数清零,不离职", () => {
    const c = contacts();
    c.users = c.users.filter((u) => u.id !== "bob01");
    const once = merged(synced(), c).snapshot;
    const back = merged(once, contacts());
    expect(user(back.snapshot, "local:u-bob")).toMatchObject({ active: true });
    expect(user(back.snapshot, "local:u-bob").dingtalkMissing).toBeUndefined();
    expect(merged(back.snapshot, c).report.departed).toEqual([]);
  });

  it("ADMIN_USERS 里的人钉钉里没了也不标记离职", () => {
    const c = contacts();
    c.users = c.users.filter((u) => u.id !== "admin01");
    const { snapshot, report } = merged(synced(), c, { fixedAdmins: new Set(["local:u-admin"]) });
    expect(user(snapshot, "local:u-admin").active).toBe(true);
    expect(report.keptFixedAdmins).toEqual(["local:u-admin"]);
  });

  it("离职的人回到钉钉:允许时恢复在职,不允许时先保持离职", () => {
    const c = contacts();
    c.users = c.users.filter((u) => u.id !== "bob01");
    const left = mergedTwice(synced(), c).snapshot;
    const back = merged(left, contacts(), { ...options, canReturn: () => false });
    expect(user(back.snapshot, "local:u-bob").active).toBe(false);
    expect(back.report.returnDeferred).toEqual(["local:u-bob"]);
    const ok = merged(left, contacts(), { ...options, canReturn: () => true });
    expect(user(ok.snapshot, "local:u-bob").active).toBe(true);
    expect(ok.report.returned).toEqual(["local:u-bob"]);
    // 恢复后是普通员工,管理员身份不会自己回来
    expect(user(ok.snapshot, "local:u-bob").isAdmin).toBeUndefined();
  });

  it("控制台建的离职人员手机号对上钉钉里的人时,当作回来了", () => {
    const c = contacts();
    c.users.push({ id: "old01", name: "Old", mobile: "13800000008", departmentIds: ["3"] });
    const { snapshot, report } = merged(synced(), c, { ...options, canReturn: () => true });
    expect(user(snapshot, "local:u-old")).toMatchObject({ active: true, dingtalkId: "old01" });
    expect(report.returned).toEqual(["local:u-old"]);
  });

  it("钉钉里删掉的部门:没人用就删除,离职的人不再挂在上面;还有在职的人在用就改为控制台管理", () => {
    const base = synced();
    const c = contacts();
    c.departments = c.departments.filter((d) => d.id !== "4");
    c.users = c.users.filter((u) => u.id !== "alice01");
    // 第一次:Alice 待离职,应付组只有她在用,先原样留着(不改为控制台管理)
    const once = merged(base, c);
    expect(once.report.removedDepartments).toEqual([]);
    expect(once.report.releasedDepartments).toEqual([]);
    expect(dept(once.snapshot, "dingtalk:d-4")?.dingtalkId).toBe("4");
    // 第二次:Alice 离职,应付组删除
    const { snapshot, report } = merged(once.snapshot, c);
    expect(report.removedDepartments).toEqual(["dingtalk:d-4"]);
    expect(dept(snapshot, "dingtalk:d-4")).toBeUndefined();
    expect(user(snapshot, "local:u-alice")).toMatchObject({ active: false, departmentIds: [] });

    // 控制台建的 Lee 被挪到了钉钉的销售部,销售部在钉钉里删掉后留下来,改为控制台管理
    const withLee = structuredClone(base);
    user(withLee, "local:u-lee").departmentIds = ["local:d-sales"];
    const c2 = contacts();
    c2.departments = c2.departments.filter((d) => d.id !== "3");
    c2.users = c2.users.filter((u) => u.id !== "carol01");
    const second = merged(withLee, c2);
    expect(second.report.releasedDepartments).toEqual(["local:d-sales"]);
    expect(dept(second.snapshot, "local:d-sales")?.dingtalkId).toBeUndefined();
    // 改为控制台管理的部门这次就列为“本地”
    expect(second.report.unmatchedDepartments).toContain("local:d-sales");
    // 待离职的 Carol 下次离职后,还挂在留下来的销售部上(不像被删掉的部门那样去掉)
    const third = merged(second.snapshot, c2);
    expect(user(third.snapshot, "dingtalk:u-carol01")).toMatchObject({ active: false, departmentIds: ["local:d-sales"] });
  });

  it("钉钉人员的手机号和控制台建的在职人员重复时,这个字段不写入", () => {
    const base = synced();
    const c = contacts();
    c.users.push({ id: "dup01", name: "Dup", mobile: "13900000009", departmentIds: ["3"] });
    // Lee 已经对应过别人了?没有:手机号对上的是没对应过的 Lee,会直接对应上。所以先让 Lee 对应到另一个钉钉人员
    user(base, "local:u-lee").dingtalkId = "lee01";
    c.users.push({ id: "lee01", name: "Lee", mobile: "13900000009", departmentIds: ["3"] });
    const { snapshot, report } = merged(base, c);
    expect(report.loginConflicts).toEqual(["dingtalk:u-dup01"]);
    expect(user(snapshot, "dingtalk:u-dup01").mobile).toBeUndefined();
  });
});

describe("mergeContacts:数据有问题时整份不应用", () => {
  it("同步过的只有 1 到 2 人时:一个都不在就整份不应用", () => {
    const small: OrgSnapshot = {
      departments: [{ id: "local:d-root", parentId: null, name: "示例公司", dingtalkId: "1" }],
      users: [
        { id: "local:u-a", name: "A", active: true, departmentIds: ["local:d-root"], mobile: "13800000001", dingtalkId: "a" },
        { id: "local:u-b", name: "B", active: true, departmentIds: ["local:d-root"], mobile: "13800000002", dingtalkId: "b" },
      ],
    };
    const other: Contacts = { departments: [{ id: "1", parentId: null, name: "别的公司" }], users: [{ id: "x", name: "X", mobile: "13700000001", departmentIds: ["1"] }] };
    const r = mergeContacts(small, other, options);
    expect(r.ok ? [] : r.problems.join()).toContain("不是同一个企业");
    const same: Contacts = { ...other, users: [...other.users, { id: "a", name: "A", mobile: "13800000001", departmentIds: ["1"] }] };
    expect(mergeContacts(small, same, options).ok).toBe(true);
  });

  it("第一次同步:控制台建的 3 人以上没有一个手机号在钉钉里就整份不应用;只有第一个管理员时不检查", () => {
    const other: Contacts = {
      departments: [{ id: "1", parentId: null, name: "别的公司" }],
      users: [{ id: "x", name: "X", mobile: "13700000001", departmentIds: ["1"] }],
    };
    const r = mergeContacts(trialOrg(), other, options);
    expect(r.ok ? [] : r.problems.join()).toContain("没有一个人的手机号在钉钉里");
    const onlyAdmin: OrgSnapshot = { departments: trialOrg().departments.slice(0, 1), users: trialOrg().users.slice(0, 1).map((u) => ({ ...u, departmentIds: ["local:d-root"] })) };
    expect(mergeContacts(onlyAdmin, other, options).ok).toBe(true);
  });

  it("换成别的企业的凭据(userid 一半以上都对不上)时整份不应用;同一个企业换掉少数人不受影响", () => {
    const synced = merged(trialOrg(), contacts()).snapshot;
    const other: Contacts = {
      departments: [{ id: "1", parentId: null, name: "别的公司" }],
      users: [
        { id: "x1", name: "X1", mobile: "13700000001", departmentIds: ["1"] },
        { id: "x2", name: "X2", mobile: "13700000002", departmentIds: ["1"] },
        { id: "x3", name: "X3", mobile: "13700000003", departmentIds: ["1"] },
      ],
    };
    const r = mergeContacts(synced, other, options);
    expect(r.ok ? [] : r.problems.join()).toContain("不是同一个企业");
    const c = contacts();
    c.users = c.users.filter((u) => u.id !== "bob01");
    expect(mergeContacts(synced, c, options).ok).toBe(true);
  });

  const problems = (current: OrgSnapshot, c: Contacts) => {
    const r = mergeContacts(current, c, options);
    return r.ok ? [] : r.problems;
  };

  it("大多数人没有手机号(没开通手机号权限)", () => {
    const c = contacts();
    c.users = c.users.map(({ mobile: _m, ...u }) => u);
    expect(problems(trialOrg(), c).join()).toContain("企业员工手机号信息");
  });

  it("在职人数骤减", () => {
    const big: OrgSnapshot = { departments: [{ id: "local:d-root", parentId: null, name: "示例公司" }], users: [] };
    const c = contacts();
    c.users = [];
    for (let i = 0; i < 60; i++) {
      big.users.push({ id: `local:u-${i}`, name: `U${i}`, active: true, departmentIds: ["local:d-root"], mobile: `1380000${String(1000 + i)}` });
      if (i < 40) c.users.push({ id: `u${i}`, name: `U${i}`, mobile: `1380000${String(1000 + i)}`, departmentIds: ["1"] });
    }
    const first = mergedTwice(big, { departments: contacts().departments, users: [...c.users, ...big.users.slice(40).map((u, i) => ({ id: `x${i}`, name: u.name, mobile: u.mobile, departmentIds: ["1"] }))] }).snapshot;
    // 第一次没取到的 20 人只是待离职,在职人数不变;第二次才会骤减,整份不应用
    const once = merged(first, c).snapshot;
    expect(problems(once, c).join()).toContain("减少过多");
  });

  it("部门结构不对、没有人员", () => {
    expect(problems(trialOrg(), contacts({ users: [] })).join()).toContain("没有返回任何人员");
    expect(problems(trialOrg(), contacts({ departments: [{ id: "2", parentId: "1", name: "x" }] })).join()).toContain("最上级部门");
  });
});

let storeCase: StoreCase;

describe.each(storeCases("ferry_test_dingtalk"))("Organization 和钉钉同步:$name", (c) => {
  beforeAll(() => c.init());
  beforeEach(async () => {
    storeCase = c;
    await c.reset();
  });
  afterAll(() => c.close());

  async function setup(opts: { dingtalkSync?: boolean; revokeFails?: boolean } = {}) {
    const store = storeCase.createOrg();
    await store.update(() => trialOrg());
    const directory = new MemoryDirectory();
    const auditStore = new MemoryAuditStore();
    const revoked: string[] = [];
    const organization = new Organization(store, directory, new AuditLog(auditStore, directory), {
      fixedAdmins: new Set(),
      revokeAccess: async (id) => {
        if (opts.revokeFails) throw new Error("boom");
        revoked.push(id);
      },
      dingtalkSync: opts.dingtalkSync ?? true,
    });
    await organization.reload();
    return { store, directory, organization, revoked, auditStore };
  }

  it("同步后存进数据库,对应关系在控制台的其他修改之后还在;权限判定马上用新数据", async () => {
    const { store, directory, organization, auditStore } = await setup();
    const outcome = await organization.syncContacts(contacts());
    expect(outcome.status).toBe("applied");
    expect(await directory.findLogin("13800000003")).toBe("dingtalk:u-carol01");
    expect(await directory.departmentsOf("local:u-alice")).toEqual(["dingtalk:d-4"]);

    await organization.setAdmin("local:u-admin", "local:u-alice", true);
    const loaded = (await store.load())!;
    expect(user(loaded, "local:u-alice").dingtalkId).toBe("alice01");
    expect(dept(loaded, "dingtalk:d-4")?.dingtalkId).toBe("4");

    const events = await auditStore.list({ limit: 10 });
    const sync = events.find((e) => e.action === "org.sync")!;
    expect(sync.detail).toMatchObject({ joined: ["Carol"], linkedUsers: 3 });
    // 没有变化时不再记
    await organization.syncContacts(contacts());
    expect((await auditStore.list({ limit: 10 })).filter((e) => e.action === "org.sync")).toHaveLength(1);
  });

  it("离职的人作废登录凭据;回来的人先作废旧凭据再恢复;作废失败时下次重试", async () => {
    const { organization, revoked, directory } = await setup();
    await organization.syncContacts(contacts());
    const withoutBob = contacts();
    withoutBob.users = withoutBob.users.filter((u) => u.id !== "bob01");
    await organization.syncContacts(withoutBob);
    expect(revoked).toEqual([]);
    expect(await directory.isActive("local:u-bob")).toBe(true);
    await organization.syncContacts(withoutBob);
    expect(revoked).toEqual(["local:u-bob"]);
    expect(await directory.isActive("local:u-bob")).toBe(false);
    await organization.syncContacts(contacts());
    expect(revoked).toEqual(["local:u-bob", "local:u-bob"]);
    expect(await directory.isActive("local:u-bob")).toBe(true);
  });

  it("作废凭据失败时:离职照样标记,回来的人暂不恢复", async () => {
    const { organization, directory } = await setup({ revokeFails: true });
    await organization.syncContacts(contacts());
    const withoutBob = contacts();
    withoutBob.users = withoutBob.users.filter((u) => u.id !== "bob01");
    await organization.syncContacts(withoutBob);
    const left = await organization.syncContacts(withoutBob);
    expect(left.status === "applied" && left.revokeFailures).toBe(1);
    expect(await directory.isActive("local:u-bob")).toBe(false);
    const back = await organization.syncContacts(contacts());
    expect(back.status === "applied" && back.report.returnDeferred).toEqual(["local:u-bob"]);
    expect(await directory.isActive("local:u-bob")).toBe(false);
  });

  it("账号冲突时:每次都是同一个人留着这个工号,没有变化时不重复记审计", async () => {
    const { organization, auditStore, directory } = await setup();
    const c = contacts();
    // 两个钉钉人员工号相同(钉钉不保证工号唯一)
    c.users.push({ id: "dup01", name: "Dup", mobile: "13800000012", jobNumber: "A001", departmentIds: ["3"] });
    const first = await organization.syncContacts(c);
    const second = await organization.syncContacts(c);
    expect(first.status === "applied" && first.report.loginConflicts).toEqual(["local:u-alice"]);
    expect(second.status === "applied" && second.report.loginConflicts).toEqual(["local:u-alice"]);
    expect(await directory.findLogin("A001")).toBe("dingtalk:u-dup01");
    expect((await auditStore.list({ limit: 10 })).filter((e) => e.action === "org.sync")).toHaveLength(1);
  });

  it("数据有问题时什么都不写", async () => {
    const { store, organization } = await setup();
    const outcome = await organization.syncContacts(contacts({ users: [] }));
    expect(outcome.status).toBe("rejected");
    expect((await store.load())!.users.every((u) => !u.dingtalkId)).toBe(true);
  });

  it("开了同步:钉钉的人员和部门在控制台上不能改,控制台建的照常能改;管理员和负责人照常设", async () => {
    const { organization } = await setup();
    await organization.syncContacts(contacts());
    const person = { name: "X", mobile: "13800000001", departmentIds: ["local:d-fin"] };
    await expect(organization.updateUser("local:u-admin", "local:u-alice", person)).rejects.toThrow("钉钉");
    await expect(organization.deactivate("local:u-admin", "local:u-alice")).rejects.toThrow("钉钉");
    await expect(organization.updateDepartment("local:u-admin", "local:d-fin", { name: "X", parentId: "local:d-root" })).rejects.toThrow("钉钉");
    await expect(organization.deleteDepartment("local:u-admin", "dingtalk:d-4")).rejects.toThrow("钉钉");
    await organization.updateUser("local:u-admin", "local:u-lee", { name: "Lee 2", mobile: "13900000009", departmentIds: ["local:d-temp"] });
    await organization.deactivate("local:u-admin", "local:u-lee");
    await organization.setAdmin("local:u-admin", "local:u-alice", true);
    await organization.setDepartmentManagers("local:u-admin", "dingtalk:d-4", ["local:u-alice"]);
  });

  it("没开同步时(去掉配置后)对应过钉钉的数据也能在控制台上改", async () => {
    const first = await setup();
    await first.organization.syncContacts(contacts());
    const { organization } = await setupFrom(first.store);
    await organization.deactivate("local:u-admin", "local:u-alice");
  });

  async function setupFrom(store: ReturnType<StoreCase["createOrg"]>) {
    const directory = new MemoryDirectory();
    const organization = new Organization(store, directory, new AuditLog(new MemoryAuditStore(), directory), { fixedAdmins: new Set() });
    await organization.reload();
    return { organization };
  }
});

describe("DingTalkSync:解不开凭据、暂停时的处理", () => {
  async function org() {
    const orgStore = new (await import("./store")).MemoryOrgStore();
    await orgStore.update(() => trialOrg());
    const directory = new MemoryDirectory();
    const organization = new Organization(orgStore, directory, new AuditLog(new MemoryAuditStore(), directory), { fixedAdmins: new Set() });
    return { orgStore, organization };
  }

  it("取凭据出错(解不开保存的 Secret)时按失败处理并告警", async () => {
    const { organization } = await org();
    const alerts: [string, string | undefined][] = [];
    const sync = new DingTalkSync(
      () => {
        throw new Error("解不开页面上保存的钉钉 Client Secret,请到控制台“钉钉”页重新填写");
      },
      organization,
      { jobStatus: async (job, error) => void alerts.push([job, error]) },
      { info: () => {}, error: () => {} },
    );
    const status = await sync.run();
    expect(status.result).toBe("failed");
    expect(alerts).toEqual([["钉钉通讯录同步", expect.stringContaining("重新填写")]]);
  });

  it("没有配置时什么都不做、不告警", async () => {
    const { organization } = await org();
    const alerts: unknown[] = [];
    const sync = new DingTalkSync(() => undefined, organization, { jobStatus: async (...a) => void alerts.push(a) }, { info: () => {}, error: () => {} });
    expect((await sync.run()).result).toBeUndefined();
    expect(alerts).toEqual([]);
  });

  it("取数期间暂停或换了凭据:取到的数据不写进去", async () => {
    const { orgStore, organization } = await org();
    let release!: () => void;
    const source = { fetch: () => new Promise<Contacts>((r) => (release = () => r(contacts()))) };
    const sync = new DingTalkSync(source, organization, { jobStatus: async () => {} }, { info: () => {}, error: () => {} });
    const before = await orgStore.load();
    const running = sync.run();
    await new Promise((r) => setTimeout(r, 0));
    sync.cancel();
    release();
    const status = await running;
    expect(status.result).toBeUndefined();
    expect(await orgStore.load()).toEqual(before);
    // 下一次照常
    const next = sync.run();
    await new Promise((r) => setTimeout(r, 0));
    release();
    expect((await next).result).toBe("applied");
  });
});

describe("DingTalkSync", () => {
  it("取不到数据时告警,恢复后再告警一次;同一时间只跑一次", async () => {
    const store = (await import("./store")).MemoryOrgStore;
    const orgStore = new store();
    await orgStore.update(() => trialOrg());
    const directory = new MemoryDirectory();
    const organization = new Organization(orgStore, directory, new AuditLog(new MemoryAuditStore(), directory), { fixedAdmins: new Set() });
    const alerts: [string, string | undefined][] = [];
    let fail = true;
    let calls = 0;
    const source = {
      fetch: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 5));
        if (fail) throw new Error("连不上钉钉");
        return contacts();
      },
    };
    const sync = new DingTalkSync(source, organization, { jobStatus: async (job, error) => void alerts.push([job, error]) }, { info: () => {}, error: () => {} });
    const [a, b] = await Promise.all([sync.run(), sync.run()]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);
    expect(a.result).toBe("failed");
    expect(alerts[0]).toEqual(["钉钉通讯录同步", expect.stringContaining("连不上钉钉")]);
    fail = false;
    const ok = await sync.run();
    expect(ok.result).toBe("applied");
    expect(ok.report?.unmatchedUsers).toEqual(["local:u-lee"]);
    expect(alerts.slice(1)).toEqual([
      ["钉钉通讯录同步", undefined],
      ["钉钉同步后的人员核对", expect.stringContaining("1 名控制台建的在职人员")],
    ]);
  });
});

describe("DingTalkContacts", () => {
  /** 假的钉钉接口:记下请求,按路径返回 */
  function fakeDingTalk(handlers: Record<string, (body: Record<string, unknown>, call: number) => unknown>) {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const counts = new Map<string, number>();
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url: String(input), body });
      const n = (counts.get(url.pathname) ?? 0) + 1;
      counts.set(url.pathname, n);
      const handler = handlers[url.pathname];
      if (!handler) return new Response("not found", { status: 404 });
      const result = handler(body, n);
      if (typeof result === "string") return new Response(result, { status: 200 });
      return new Response(JSON.stringify(result), { status: 200 });
    }) as typeof fetch;
    return { calls, fetchImpl };
  }

  const departments: Record<number, { name: string; parent_id?: number; sub: number[] }> = {
    1: { name: "示例公司", sub: [2] },
    2: { name: "财务部", parent_id: 1, sub: [] },
  };
  const baseHandlers = {
    "/v1.0/oauth2/accessToken": () => ({ accessToken: "tok", expireIn: 7200 }),
    "/topapi/v2/department/get": (b: Record<string, unknown>) => ({ errcode: 0, result: { dept_id: b.dept_id, ...departments[Number(b.dept_id)] } }),
    "/topapi/v2/department/listsubid": (b: Record<string, unknown>) => ({ errcode: 0, result: { dept_id_list: departments[Number(b.dept_id)]!.sub } }),
    "/topapi/v2/user/list": (b: Record<string, unknown>) => {
      if (b.dept_id === 1) return { errcode: 0, result: { has_more: false, list: [{ userid: "boss", name: "老板", mobile: "13800000001", dept_id_list: [1] }] } };
      if (b.cursor === 0) {
        return { errcode: 0, result: { has_more: true, next_cursor: 1, list: [{ userid: "a", name: "A", mobile: "13800000002", job_number: "A1", dept_id_list: [2, 99] }] } };
      }
      return { errcode: 0, result: { has_more: false, list: [{ userid: "b", name: "B", dept_id_list: [99] }] } };
    },
  };
  const client = (fetchImpl: typeof fetch) =>
    new DingTalkContacts({ appKey: "key", appSecret: "secret", fetch: fetchImpl, sleep: async () => {}, minIntervalMs: 0, apiUrl: "https://oapi.example", tokenUrl: "https://api.example/v1.0/oauth2/accessToken" });

  it("逐层取部门、按页取每个部门的人;去掉权限范围外的部门;要求返回访问受限的员工", async () => {
    const { calls, fetchImpl } = fakeDingTalk(baseHandlers);
    const result = await client(fetchImpl).fetch();
    expect(result.departments).toEqual([
      { id: "1", parentId: null, name: "示例公司" },
      { id: "2", parentId: "1", name: "财务部" },
    ]);
    expect(result.users).toEqual([
      { id: "boss", name: "老板", mobile: "13800000001", departmentIds: ["1"] },
      { id: "a", name: "A", mobile: "13800000002", jobNumber: "A1", departmentIds: ["2"] },
      { id: "b", name: "B", departmentIds: ["2"] },
    ]);
    const userCalls = calls.filter((c) => c.url.includes("/user/list"));
    expect(userCalls.every((c) => c.body.contain_access_limit === true && c.body.size === 100)).toBe(true);
    expect(calls.filter((c) => c.url.includes("accessToken"))).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ appKey: "key", appSecret: "secret" });
  });

  it("发工作通知:按 agent_id 和逗号分隔的 userid 发文本消息,每次最多 100 人;出错时抛出", async () => {
    const { calls, fetchImpl } = fakeDingTalk({
      ...baseHandlers,
      "/topapi/message/corpconversation/asyncsend_v2": (b: Record<string, unknown>) =>
        b.agent_id === 1 ? { errcode: 60011, errmsg: "没有权限" } : { errcode: 0, task_id: 1, request_id: "r" },
    });
    const ids = Array.from({ length: 150 }, (_, i) => `u${i}`);
    await client(fetchImpl).sendWorkNotice("3001", ids, "你好");
    const sends = calls.filter((c) => c.url.includes("asyncsend_v2"));
    expect(sends.map((c) => (c.body.userid_list as string).split(",").length)).toEqual([100, 50]);
    expect(sends[0]!.body).toMatchObject({ agent_id: 3001, msg: { msgtype: "text", text: { content: "你好" } } });
    expect(sends[0]!.url).toContain("access_token=tok");
    await expect(client(fetchImpl).sendWorkNotice("1", ["a"], "x")).rejects.toThrow("60011");
  });

  it("限流时重试;accessToken 失效时重新取;别的错误直接失败,错误信息里没有密钥和令牌", async () => {
    const { calls, fetchImpl } = fakeDingTalk({
      ...baseHandlers,
      "/topapi/v2/department/get": (b, n) =>
        n === 1 ? { errcode: 90018, errmsg: "限流" } : n === 2 ? { errcode: 40014, errmsg: "不合法的access_token" } : baseHandlers["/topapi/v2/department/get"](b),
    });
    await client(fetchImpl).fetch();
    expect(calls.filter((c) => c.url.includes("accessToken"))).toHaveLength(2);

    const failing = fakeDingTalk({ ...baseHandlers, "/topapi/v2/department/get": () => ({ errcode: 50004, errmsg: "部门不在权限范围内" }) });
    const err = await client(failing.fetchImpl).fetch().catch((e: Error) => e);
    expect((err as Error).message).toContain("50004");
    expect((err as Error).message).not.toMatch(/secret|tok/);

    const html = fakeDingTalk({ ...baseHandlers, "/topapi/v2/department/get": () => "<html>blocked</html>" });
    await expect(client(html.fetchImpl).fetch()).rejects.toThrow("IP 限流");

    const badKey = fakeDingTalk({ "/v1.0/oauth2/accessToken": () => ({ code: "invalidClientIdOrSecret", message: "无效" }) });
    await expect(client(badKey.fetchImpl).fetch()).rejects.toThrow("invalidClientIdOrSecret");
  });
});

describe("组织架构换进内存的顺序", () => {
  it("先提交的写入晚一步完成时,不会把后提交的新数据盖掉", async () => {
    // 回调按调用顺序执行(像持锁的数据库),但第一次写入完成得比第二次晚
    let data = trialOrg();
    let calls = 0;
    const store = {
      load: async () => structuredClone(data),
      update: async (change: (current: OrgSnapshot) => OrgSnapshot) => {
        const next = change(structuredClone(data));
        data = structuredClone(next);
        const delay = ++calls === 1 ? 30 : 0;
        await new Promise((r) => setTimeout(r, delay));
        return structuredClone(next);
      },
    };
    const directory = new MemoryDirectory();
    const organization = new Organization(store, directory, new AuditLog(new MemoryAuditStore(), directory), { fixedAdmins: new Set() });
    await organization.reload();
    await Promise.all([
      organization.createDepartment("local:u-admin", { name: "一组", parentId: "local:d-root" }),
      organization.createDepartment("local:u-admin", { name: "二组", parentId: "local:d-root" }),
    ]);
    const names = (await directory.listDepartments()).map((d) => d.name);
    expect(names).toEqual(expect.arrayContaining(["一组", "二组"]));
  });
});

describe("DingTalkSync 的出错提示", () => {
  it("写进 Ferry 出错时说明不是钉钉的问题", async () => {
    const organization = { syncContacts: async () => { throw new Error("数据库连接断开"); } } as unknown as Organization;
    const alerts: (string | undefined)[] = [];
    const sync = new DingTalkSync({ fetch: async () => contacts() }, organization, { jobStatus: async (_job, error) => void alerts.push(error) }, { info: () => {}, error: () => {} });
    const status = await sync.run();
    expect(status.result).toBe("failed");
    expect(status.message).toContain("不是钉钉的问题");
    expect(alerts[0]).toContain("数据库连接断开");
  });
});
