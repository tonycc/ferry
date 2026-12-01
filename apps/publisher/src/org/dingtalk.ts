import { loginKeys, normalizeMobile, validateSnapshot, type OrgDepartment, type OrgSnapshot, type OrgUser } from "./snapshot";

/**
 * 钉钉通讯录同步的合并规则(任务 3.9)。这里只有纯函数:输入数据库里最新的组织架构和从钉钉取到的通讯录,
 * 输出合并后的组织架构和这次变化的报告;取数、写库、作废登录凭据在 dingtalk-sync.ts 和 service.ts。
 *
 * 归属按行区分:dingtalkId 有值的部门和人员归钉钉管(名称、上级、姓名、手机号、工号、部门、在职状态都以钉钉为准),
 * 没有的是控制台建的,同步不改它们。管理员身份、部门负责人始终由 Ferry 管。
 *
 * Ferry 里已有的 ID 永远不改:应用负责人、令牌、密码、审计日志、可见名单都按 ID 关联。
 * 第一次同步时控制台建的人按手机号对应到钉钉用户,部门按“同一个上级下同名”对应,对上了只是记下 dingtalkId。
 */

export interface ContactsDepartment {
  /** 钉钉的 dept_id */
  id: string;
  /** 最上级部门为 null */
  parentId: string | null;
  name: string;
}

export interface ContactsUser {
  /** 钉钉的 userid */
  id: string;
  name: string;
  mobile?: string;
  jobNumber?: string;
  /** 钉钉的 dept_id */
  departmentIds: string[];
}

/** 从钉钉取到的完整通讯录 */
export interface Contacts {
  departments: ContactsDepartment[];
  users: ContactsUser[];
}

export interface MergeOptions {
  /** .env 的 ADMIN_USERS:钉钉里找不到时也不标记离职,免得把保底的管理员锁在外面 */
  fixedAdmins: ReadonlySet<string>;
  /**
   * 已离职、这次又出现在钉钉里的人能不能恢复在职。恢复前要先作废他的旧密码和令牌(见 Organization.syncContacts),
   * 没作废的这次先保持离职,下次同步再恢复
   */
  canReturn?: (userId: string) => boolean;
}

export interface MergeReport {
  departments: number;
  active: number;
  /** 钉钉里新出现的部门、人员 */
  createdDepartments: string[];
  joined: string[];
  /** 控制台建的人员、部门第一次对应上钉钉 */
  linkedUsers: string[];
  linkedDepartments: string[];
  /** 已经对应上钉钉、这次姓名、手机号、工号、部门或名称、上级有变化的 */
  updatedUsers: string[];
  updatedDepartments: string[];
  /** 第一次按手机号对应上、但姓名和钉钉里不一样的人(“旧名 → 新名”):手机号录错会对应到别人身上,请管理员核对 */
  renamedLinks: { id: string; from: string; to: string }[];
  /** 这次在钉钉里没取到、但上次还在的人:先不标记离职,下次同步还没有才标记(防止接口偶尔漏人就把人踢出去) */
  missingOnce: string[];
  /** 这次标记离职、恢复在职的人 */
  departed: string[];
  returned: string[];
  /** 离职后又出现在钉钉里、但旧凭据还没作废的人,这次先不恢复 */
  returnDeferred: string[];
  /** 钉钉里删掉的部门 */
  removedDepartments: string[];
  /** 钉钉里删掉了、但还有人或下级部门在用,改为控制台管理的部门 */
  releasedDepartments: string[];
  /** 控制台建的在职人员和部门,钉钉里没有对应的:交给管理员处理(改手机号、标记离职或者就留着) */
  unmatchedUsers: string[];
  unmatchedDepartments: string[];
  /** 钉钉里找不到、但在 ADMIN_USERS 里的人:没有标记离职 */
  keptFixedAdmins: string[];
  /** 手机号或工号和别的在职人员重复,这次没有写入的钉钉人员 */
  loginConflicts: string[];
}

export type MergeResult = { ok: true; snapshot: OrgSnapshot; report: MergeReport } | { ok: false; problems: string[] };

/** 在职人数、钉钉部门数一次减少超过这个比例且超过 MAX_DROP 个时,更可能是接口或权限出了问题,整次不应用 */
const DROP_RATIO = 0.2;
/** 连续几次同步都没在钉钉里取到才标记离职 */
export const MISSES_BEFORE_DEPARTURE = 2;
const MAX_DROP = 10;

export function mergeContacts(current: OrgSnapshot, contacts: Contacts, options: MergeOptions): MergeResult {
  const problems = [...checkContacts(contacts), ...sameTenant(current, contacts)];
  if (problems.length > 0) return { ok: false, problems };

  const org = structuredClone(current);
  const report: MergeReport = {
    departments: 0,
    active: 0,
    createdDepartments: [],
    joined: [],
    linkedUsers: [],
    linkedDepartments: [],
    updatedUsers: [],
    updatedDepartments: [],
    renamedLinks: [],
    missingOnce: [],
    departed: [],
    returned: [],
    returnDeferred: [],
    removedDepartments: [],
    releasedDepartments: [],
    unmatchedUsers: [],
    unmatchedDepartments: [],
    keptFixedAdmins: [],
    loginConflicts: [],
  };
  const takenIds = new Set([...org.departments.map((d) => d.id), ...org.users.map((u) => u.id)]);
  // 已对应过钉钉的行改前的样子:最后(账号冲突处理完)再比较,得出哪些真的变了
  const departmentBefore = new Map(org.departments.flatMap((d) => (d.dingtalkId ? [[d, departmentKey(d)] as const] : [])));
  const userBefore = new Map(org.users.flatMap((u) => (u.dingtalkId && u.active ? [[u, personKey(u)] as const] : [])));

  // ---- 部门:从最上级开始逐层对应,保证上级先有 Ferry 的 ID ----
  const dtToFerry = new Map<string, string>();
  const departmentByLink = new Map(org.departments.flatMap((d) => (d.dingtalkId ? [[d.dingtalkId, d] as const] : [])));
  const claimed = new Set<OrgDepartment>();
  const root = org.departments.find((d) => d.parentId === null);
  for (const dt of breadthFirst(contacts.departments)) {
    let department = departmentByLink.get(dt.id);
    // 钉钉的最上级部门 ID 对所有企业都是 1,所以这里不能用来判断是不是同一个企业(见下面的 sameTenant)
    if (!department && dt.parentId === null && root) department = root;
    if (!department && dt.parentId !== null) {
      const parent = dtToFerry.get(dt.parentId);
      department = org.departments.find((d) => !d.dingtalkId && !claimed.has(d) && d.parentId === parent && d.name === dt.name);
    }
    if (department) {
      if (!department.dingtalkId) report.linkedDepartments.push(department.id);
    } else {
      department = { id: uniqueId(`dingtalk:d-${dt.id}`, takenIds), parentId: null, name: dt.name };
      org.departments.push(department);
      report.createdDepartments.push(department.id);
    }
    claimed.add(department);
    department.name = dt.name;
    department.parentId = dt.parentId === null ? null : dtToFerry.get(dt.parentId)!;
    department.dingtalkId = dt.id;
    dtToFerry.set(dt.id, department.id);
  }
  // 钉钉里删掉的部门先记下,等人员处理完再看还有没有人在用
  const removing = new Set(org.departments.filter((d) => d.dingtalkId && !claimed.has(d)).map((d) => d.id));

  // ---- 人员 ----
  const userByLink = new Map(org.users.flatMap((u) => (u.dingtalkId ? [[u.dingtalkId, u] as const] : [])));
  const seen = new Set<OrgUser>();
  for (const dt of contacts.users) {
    const mobile = dt.mobile?.trim() ? normalizeMobile(dt.mobile) : undefined;
    let user = userByLink.get(dt.id);
    if (!user && mobile) {
      // 控制台建的人按手机号对应;在职的优先(离职后又回来的人才会对应到离职的那条)
      const candidates = org.users.filter((u) => !u.dingtalkId && !seen.has(u) && u.mobile && normalizeMobile(u.mobile) === mobile);
      user = candidates.find((u) => u.active) ?? candidates[0];
      if (user) {
        report.linkedUsers.push(user.id);
        if (user.name !== dt.name) report.renamedLinks.push({ id: user.id, from: user.name, to: dt.name });
      }
    }
    if (!user) {
      user = { id: uniqueId(`dingtalk:u-${dt.id}`, takenIds), name: dt.name, active: true, departmentIds: [] };
      org.users.push(user);
      report.joined.push(user.id);
    } else if (!user.active) {
      if (options.canReturn?.(user.id) ?? true) {
        user.active = true;
        report.returned.push(user.id);
      } else {
        report.returnDeferred.push(user.id);
      }
    }
    seen.add(user);
    user.dingtalkId = dt.id;
    delete user.dingtalkMissing;
    user.name = dt.name;
    setField(user, "mobile", mobile);
    setField(user, "jobNumber", dt.jobNumber?.trim() || undefined);
    // 排好序:钉钉返回的部门顺序不保证稳定,不排序会每次都算作有变化
    user.departmentIds = [...new Set(dt.departmentIds.map((id) => dtToFerry.get(id)!))].sort();
  }

  for (const user of org.users) {
    if (seen.has(user) || !user.active) continue;
    if (!user.dingtalkId) {
      report.unmatchedUsers.push(user.id);
    } else if (options.fixedAdmins.has(user.id)) {
      report.keptFixedAdmins.push(user.id);
    } else if ((user.dingtalkMissing ?? 0) + 1 < MISSES_BEFORE_DEPARTURE) {
      // 第一次没取到:可能是接口偶尔漏了人,先记下,下次同步还没有再标记离职
      user.dingtalkMissing = (user.dingtalkMissing ?? 0) + 1;
      report.missingOnce.push(user.id);
    } else {
      // 连续两次没有:离职。和控制台上标记离职一样,取消管理员身份和部门负责人;所属部门留着(下面再去掉被删的部门)
      user.active = false;
      delete user.isAdmin;
      delete user.dingtalkMissing;
      report.departed.push(user.id);
    }
  }
  const departed = new Set(report.departed);
  for (const d of org.departments) {
    if (!d.managerIds) continue;
    d.managerIds = d.managerIds.filter((id) => !departed.has(id));
    if (d.managerIds.length === 0) delete d.managerIds;
  }

  // ---- 钉钉里删掉的部门 ----
  // 还有在职的人(不算这次没取到、待离职的人)或留下来的下级部门在用的,改为控制台管理(released);
  // 只有待离职的人在用的,这次先原样留着(deferred),等他们下次离职后再删,免得留下一个没人的“本地”部门;
  // 其余删除,离职的人不再挂在上面
  const pending = new Set(report.missingOnce);
  const released = new Set<string>();
  const deferred = new Set<string>();
  const kept = (id: string) => !removing.has(id) || released.has(id);
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of removing) {
      if (released.has(id)) continue;
      const usedNow =
        org.users.some((u) => u.active && !pending.has(u.id) && u.departmentIds.includes(id)) ||
        org.departments.some((d) => d.parentId === id && kept(d.id));
      if (usedNow) {
        released.add(id);
        deferred.delete(id);
        changed = true;
        continue;
      }
      if (deferred.has(id)) continue;
      const usedByPending =
        org.users.some((u) => pending.has(u.id) && u.departmentIds.includes(id)) ||
        org.departments.some((d) => d.parentId === id && deferred.has(d.id));
      if (usedByPending) {
        deferred.add(id);
        changed = true;
      }
    }
  }
  for (const d of org.departments) {
    if (!released.has(d.id)) continue;
    delete d.dingtalkId;
    report.releasedDepartments.push(d.id);
  }
  report.removedDepartments = [...removing].filter((id) => !released.has(id) && !deferred.has(id));
  const removed = new Set(report.removedDepartments);
  org.departments = org.departments.filter((d) => !removed.has(d.id));
  for (const u of org.users) if (!u.active) u.departmentIds = u.departmentIds.filter((id) => !removed.has(id));
  // 控制台管理的部门(包括这次刚改为控制台管理的),在控制台上标出来
  for (const d of org.departments) if (!d.dingtalkId) report.unmatchedDepartments.push(d.id);

  // ---- 登录账号重复:同步前就用着这个手机号或工号的在职人员留着它,其余的按 ID 顺序先到先得;
  // 没拿到的钉钉人员这个字段这次不写。每次结果一样,不会两个人轮流拿到 ----
  const active = org.users.filter((u) => u.active);
  const previousOwner = new Map<string, string>();
  for (const u of current.users) if (u.active) for (const key of loginKeys(u)) if (!previousOwner.has(key)) previousOwner.set(key, u.id);
  const owners = new Map<string, OrgUser>();
  for (const user of active) {
    for (const key of loginKeys(user)) if (previousOwner.get(key) === user.id) owners.set(key, user);
  }
  for (const user of [...active].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    for (const key of loginKeys(user)) {
      const owner = owners.get(key);
      if (owner === user) continue;
      if (!owner) {
        owners.set(key, user);
        continue;
      }
      delete user[key.startsWith("job:") ? "jobNumber" : "mobile"];
      if (!report.loginConflicts.includes(user.id)) report.loginConflicts.push(user.id);
    }
  }

  // 账号冲突处理完再比较:冲突时去掉的字段不会每次都算作“有变化”
  for (const [d, key] of departmentBefore) if (claimed.has(d) && departmentKey(d) !== key) report.updatedDepartments.push(d.id);
  for (const [u, key] of userBefore) if (seen.has(u) && u.active && personKey(u) !== key) report.updatedUsers.push(u.id);

  // ---- 兜底检查:数据源出问题时整份不应用,保留现有数据 ----
  const before = current.users.filter((u) => u.active).length;
  report.active = active.length;
  report.departments = org.departments.length;
  if (before - active.length > MAX_DROP && before - active.length > before * DROP_RATIO) {
    problems.push(`在职人数会从 ${before} 降到 ${active.length},减少过多,可能是钉钉接口或权限出了问题`);
  }
  const linkedBefore = current.departments.filter((d) => d.dingtalkId).length;
  if (removed.size > MAX_DROP && removed.size > linkedBefore * DROP_RATIO) {
    problems.push(`会删除 ${removed.size} 个部门(原有 ${linkedBefore} 个钉钉部门),减少过多,可能是钉钉接口或权限出了问题`);
  }
  problems.push(...validateSnapshot(org));
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, snapshot: org, report };
}

/** 第一次同步前,控制台建的在职人员至少这么多时,才要求有人按手机号对应上 */
const TAKEOVER_CHECK_MIN = 3;

const WRONG_TENANT = "看起来不是同一个企业,可能换了别的企业的应用凭据。如果确实要换企业,先清除钉钉配置、处理好现有人员后再配置";

/**
 * 是不是同一个企业(钉钉的 userid 在同一个企业里不会变)。换成别的企业的凭据
 * (.env 里填错、清除页面配置后改用 .env)时整份不应用,免得把别的企业的人全导进来:
 * - 同步过的在职人员有 3 人以上:这次一半以上要还在;1 到 2 人:至少要有 1 人还在。
 * - 还没同步过、控制台建的在职人员(有手机号的)有 3 人以上:至少要有 1 人的手机号在钉钉里。
 *   只有第一个管理员这种情况不检查:他的手机号不一定和钉钉里的一样
 */
function sameTenant(current: OrgSnapshot, contacts: Contacts): string[] {
  const linked = current.users.filter((u) => u.active && u.dingtalkId);
  if (linked.length > 0) {
    const ids = new Set(contacts.users.map((u) => u.id));
    const present = linked.filter((u) => ids.has(u.dingtalkId!)).length;
    const enough = linked.length >= 3 ? present * 2 >= linked.length : present >= 1;
    return enough ? [] : [`上次同步过的 ${linked.length} 名在职人员,这次只有 ${present} 名还在钉钉里:${WRONG_TENANT}`];
  }
  const local = current.users.filter((u) => u.active && u.mobile);
  if (local.length < TAKEOVER_CHECK_MIN) return [];
  const mobiles = new Set(contacts.users.flatMap((u) => (u.mobile?.trim() ? [normalizeMobile(u.mobile)] : [])));
  if (local.some((u) => mobiles.has(normalizeMobile(u.mobile!)))) return [];
  return [`控制台里的 ${local.length} 名在职人员,没有一个人的手机号在钉钉里:${WRONG_TENANT}`];
}

/** 取到的通讯录本身的检查 */
function checkContacts(contacts: Contacts): string[] {
  const problems: string[] = [];
  const ids = new Set(contacts.departments.map((d) => d.id));
  if (ids.size !== contacts.departments.length) problems.push("钉钉返回的部门有重复");
  if (contacts.departments.filter((d) => d.parentId === null).length !== 1) problems.push("钉钉返回的部门里没有唯一的最上级部门");
  if (contacts.departments.some((d) => d.parentId !== null && !ids.has(d.parentId))) problems.push("钉钉返回的部门里有上级部门缺失的");
  if (breadthFirst(contacts.departments).length !== contacts.departments.length) problems.push("钉钉返回的部门有接不到最上级部门的");
  if (contacts.users.length === 0) problems.push("钉钉没有返回任何人员");
  if (new Set(contacts.users.map((u) => u.id)).size !== contacts.users.length) problems.push("钉钉返回的人员有重复");
  if (contacts.users.some((u) => u.departmentIds.length === 0 || u.departmentIds.some((id) => !ids.has(id)))) {
    problems.push("钉钉返回的人员里有所属部门缺失的");
  }
  const withMobile = contacts.users.filter((u) => u.mobile?.trim()).length;
  if (contacts.users.length > 0 && withMobile < contacts.users.length / 2) {
    problems.push(
      `钉钉返回的 ${contacts.users.length} 人里只有 ${withMobile} 人有手机号:检查钉钉应用是否开通了“企业员工手机号信息”权限`,
    );
  }
  return problems;
}

/** 从最上级部门开始按层排列;接不到最上级的部门不在结果里 */
function breadthFirst(departments: ContactsDepartment[]): ContactsDepartment[] {
  const children = new Map<string | null, ContactsDepartment[]>();
  for (const d of departments) children.set(d.parentId, [...(children.get(d.parentId) ?? []), d]);
  const result: ContactsDepartment[] = [];
  const queue = [...(children.get(null) ?? [])];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const d = queue.shift()!;
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    result.push(d);
    queue.push(...(children.get(d.id) ?? []));
  }
  return result;
}

function uniqueId(base: string, taken: Set<string>): string {
  // 钉钉的 userid 可能带各种字符,ID 里只留安全的部分
  const clean = base.replace(/[^A-Za-z0-9:_-]/g, "_");
  let id = clean;
  for (let n = 2; taken.has(id); n++) id = `${clean}-${n}`;
  taken.add(id);
  return id;
}

function personKey(u: OrgUser): string {
  return JSON.stringify([u.name, u.mobile ?? "", u.jobNumber ?? "", [...u.departmentIds].sort()]);
}

function departmentKey(d: OrgDepartment): string {
  return JSON.stringify([d.name, d.parentId]);
}

/** 这次同步有没有改动任何东西(没有改动时不记审计日志) */
export function hasChanges(r: MergeReport): boolean {
  return [
    r.createdDepartments,
    r.joined,
    r.linkedUsers,
    r.linkedDepartments,
    r.updatedUsers,
    r.updatedDepartments,
    r.departed,
    r.returned,
    r.removedDepartments,
    r.releasedDepartments,
  ].some((list) => list.length > 0);
}

function setField(user: OrgUser, field: "mobile" | "jobNumber", value: string | undefined): void {
  if (value) user[field] = value;
  else delete user[field];
}
