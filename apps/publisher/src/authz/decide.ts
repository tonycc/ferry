import type { Directory } from "../adapters/types";
import type { AppVisibility, Audience } from "../workflow/store";

export interface AccessTarget {
  ownerId: string;
  visibility: AppVisibility;
  /** visibility 为 custom 时的名单 */
  audience?: Audience;
}

export interface Viewer {
  id: string;
  departments: readonly string[];
}

/**
 * 登录网关对每个请求调用:这个人能不能访问这个应用。
 *
 * 负责人本人和他的上级(所在部门及各级上级部门的部门负责人)不论可见范围都能访问。
 *
 * “指定范围”(custom):访问者是名单里的人,或在名单里的某个部门(勾了含下级部门时也包括它的各级下级部门)。
 * 按访问者当前所在的部门判断;名单为空时只有负责人和他的上级能访问。
 *
 * “本部门可见”按负责人当前所在的部门判断(不是创建应用时的部门),访问者满足其一即可:
 * - 和负责人至少有一个部门相同;
 * - 在负责人任一部门的上级部门里(逐级向上,不含根部门)。
 */
export async function canAccess(app: AccessTarget, viewer: Viewer, directory: Directory): Promise<boolean> {
  if (app.ownerId === viewer.id) return true;
  if (await directory.isManagerOf(viewer.id, app.ownerId)) return true;
  switch (app.visibility) {
    case "self":
      return false;
    case "company":
      return true;
    case "custom": {
      const audience = app.audience;
      if (!audience) return false;
      if (audience.users.includes(viewer.id)) return true;
      for (const target of audience.departments) {
        for (const dept of viewer.departments) {
          if (dept === target.id) return true;
          if (target.includeSub && (await directory.isWithin(dept, target.id))) return true;
        }
      }
      return false;
    }
    case "department": {
      if (viewer.departments.length === 0) return false;
      const scope = new Set<string>();
      for (const dept of await directory.departmentsOf(app.ownerId)) {
        scope.add(dept);
        for (const ancestor of await directory.ancestorsOf(dept)) scope.add(ancestor);
      }
      return viewer.departments.some((dept) => scope.has(dept));
    }
  }
}
