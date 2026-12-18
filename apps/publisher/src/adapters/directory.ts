import { loginKeys, normalizeMobile, type OrgSnapshot } from "../org/snapshot";
import type { Directory, DirectoryUser } from "./types";

/**
 * 内存里的组织架构,权限判定只读它。本地开发和测试直接往里写;
 * 运行时由 org/service.ts 从数据库读出整份换进来(启动时、控制台每次修改后、定时)。
 */
export class MemoryDirectory implements Directory {
  /** 部门 ID → 上级部门 ID;根部门的上级是 null */
  private parents = new Map<string, string | null>();
  private members = new Map<string, string[]>();
  private inactive = new Set<string>();
  private names = new Map<string, string>();
  private departmentNames = new Map<string, string>();
  /** 规范化后的工号、手机号 → 在职的人 */
  private logins = new Map<string, string>();
  /** 在控制台设为管理员的在职人员 */
  private admins = new Set<string>();
  /** 部门 ID → 在职的负责人 */
  private managers = new Map<string, Set<string>>();
  private users: DirectoryUser[] = [];
  /** 在职人员 → 钉钉 userid(从钉钉同步来的人才有) */
  private dingtalkIds = new Map<string, string>();

  /**
   * 用一份快照整体替换。先建好新数据再一次性换上,权限判定不会读到一半新一半旧的数据。
   * 离职的人也保留所属部门(他负责的应用照常按部门判定访问)。
   */
  replace(snapshot: OrgSnapshot): void {
    const parents = new Map<string, string | null>(snapshot.departments.map((d) => [d.id, d.parentId]));
    const members = new Map<string, string[]>(snapshot.users.map((u) => [u.id, [...u.departmentIds]]));
    const inactive = new Set(snapshot.users.filter((u) => !u.active).map((u) => u.id));
    const names = new Map(snapshot.users.map((u) => [u.id, u.name]));
    const departmentNames = new Map(snapshot.departments.map((d) => [d.id, d.name]));
    const logins = new Map<string, string>();
    for (const u of snapshot.users) if (u.active) for (const key of loginKeys(u)) logins.set(key, u.id);
    this.admins = new Set(snapshot.users.filter((u) => u.active && u.isAdmin).map((u) => u.id));
    const managers = new Map<string, Set<string>>();
    for (const d of snapshot.departments) {
      const active = (d.managerIds ?? []).filter((id) => members.has(id) && !inactive.has(id));
      if (active.length > 0) managers.set(d.id, new Set(active));
    }
    this.dingtalkIds = new Map(snapshot.users.flatMap((u) => (u.active && u.dingtalkId ? [[u.id, u.dingtalkId] as const] : [])));
    this.managers = managers;
    this.parents = parents;
    this.members = members;
    this.inactive = inactive;
    this.names = names;
    this.departmentNames = departmentNames;
    this.logins = logins;
    this.users = snapshot.users.map((u) => ({
      id: u.id,
      name: u.name,
      departmentIds: [...u.departmentIds],
      active: u.active,
      hasMobile: !!u.mobile?.trim(),
      jobNumber: u.jobNumber?.trim() || undefined,
    }));
  }

  /** 发钉钉工作通知用:在职、从钉钉同步来的人的钉钉 userid */
  dingtalkIdOf(userId: string): string | undefined {
    return this.dingtalkIds.get(userId);
  }

  async listDepartments(): Promise<{ id: string; parentId: string | null; name: string }[]> {
    return [...this.parents].map(([id, parentId]) => ({ id, parentId, name: this.departmentNames.get(id) ?? id }));
  }

  async listUsers(): Promise<DirectoryUser[]> {
    return this.users.map((u) => ({ ...u, departmentIds: [...u.departmentIds] }));
  }

  setDepartment(id: string, parentId: string | null): void {
    this.parents.set(id, parentId);
  }

  setUserDepartments(userId: string, departmentIds: readonly string[]): void {
    this.members.set(userId, [...departmentIds]);
  }

  setDepartmentManagers(departmentId: string, managerIds: readonly string[]): void {
    this.managers.set(departmentId, new Set(managerIds));
  }

  async isWithin(departmentId: string, ancestorId: string): Promise<boolean> {
    const seen = new Set<string>();
    let current: string | null | undefined = departmentId;
    while (typeof current === "string" && !seen.has(current)) {
      if (current === ancestorId) return true;
      seen.add(current);
      current = this.parents.get(current);
    }
    return false;
  }

  async isManagerOf(managerId: string, userId: string): Promise<boolean> {
    if (managerId === userId || this.inactive.has(managerId)) return false;
    for (const start of this.members.get(userId) ?? []) {
      // 和 ancestorsOf 不同,这里要一直走到根部门:根部门的负责人是全公司所有人的上级
      const seen = new Set<string>();
      let current: string | null | undefined = start;
      while (typeof current === "string" && !seen.has(current)) {
        if (this.managers.get(current)?.has(managerId)) return true;
        seen.add(current);
        current = this.parents.get(current);
      }
    }
    return false;
  }

  async isActive(userId: string): Promise<boolean> {
    return this.members.has(userId) && !this.inactive.has(userId);
  }

  async findLogin(account: string): Promise<string | undefined> {
    const value = account.trim();
    if (!value) return undefined;
    return this.logins.get(`job:${value.toLowerCase()}`) ?? this.logins.get(`mobile:${normalizeMobile(value)}`);
  }

  async isAdmin(userId: string): Promise<boolean> {
    return this.admins.has(userId);
  }

  /** 在控制台设为管理员的在职人员(告警发给他们和 ADMIN_USERS 里的人) */
  adminIds(): string[] {
    return [...this.admins];
  }

  async nameOf(userId: string): Promise<string | undefined> {
    return this.names.get(userId);
  }

  async departmentNameOf(departmentId: string): Promise<string | undefined> {
    return this.departmentNames.get(departmentId);
  }

  async departmentsOf(userId: string): Promise<string[]> {
    return [...(this.members.get(userId) ?? [])];
  }

  async ancestorsOf(departmentId: string): Promise<string[]> {
    const result: string[] = [];
    const seen = new Set([departmentId]);
    let current = this.parents.get(departmentId);
    // 上级未登记(undefined)时停止;同步数据有环时也停止,不会死循环
    while (typeof current === "string" && !seen.has(current)) {
      if (this.parents.get(current) === null) break; // current 是根部门,不计入
      result.push(current);
      seen.add(current);
      current = this.parents.get(current);
    }
    return result;
  }
}
