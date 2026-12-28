import type { AppView, AuditAction, AuditEvent, ReleaseState, Visibility } from "./api";
import { NOTICE_KIND_GROUPS } from "./notifications";

export const VISIBILITY: Record<Visibility, string> = {
  self: "仅自己",
  department: "本部门",
  company: "全公司",
  custom: "指定范围",
};

export const VISIBILITY_HINT: Record<Visibility, string> = {
  self: "只有负责人本人和他的上级能打开",
  department: "同部门、上级部门的同事和负责人的上级能打开",
  company: "公司所有同事都能打开",
  custom: "只有选中的部门和人员能打开（负责人本人和他的上级也能）",
};

export type TagType = "success" | "warning" | "danger" | "info" | "primary";

export const STATE: Record<ReleaseState, [string, TagType]> = {
  PENDING: ["排队中", "info"],
  VALIDATING: ["检查代码", "primary"],
  PROVISIONING: ["准备资源", "primary"],
  BUILDING: ["构建部署", "primary"],
  MIGRATING: ["迁移数据库", "primary"],
  VERIFYING: ["健康检查", "primary"],
  LIVE: ["成功", "success"],
  FAILED_FIXABLE: ["失败", "danger"],
  ROLLED_BACK: ["失败,已恢复旧版本", "warning"],
  FAILED: ["失败", "danger"],
};

/** 应用状态:标签文字、颜色,以及排序用的权重 */
export function appStatus(app: AppView): [string, TagType, number] {
  if (app.disabled) return ["已停用", "danger", 0];
  if (app.unpublished) return ["已下线", "info", 3];
  if (app.outage) return ["无法访问", "danger", -1];
  if (app.live) return ["在线", "success", 1];
  return ["未上线", "warning", 2];
}

/** 应用归到哪一张统计卡片(StatCards.vue):和 appStatus 的判断顺序一致 */
export function appStatKey(app: AppView): "live" | "pending" | "offline" | "disabled" {
  if (app.disabled) return "disabled";
  if (app.unpublished) return "offline";
  if (app.live) return "live";
  return "pending";
}

/** 通知类型的名称(审计详情用) */
export function noticeKindName(kind: string): string {
  for (const group of NOTICE_KIND_GROUPS) for (const [k, name] of group.kinds) if (k === kind) return name;
  return kind;
}

export const time = (iso?: string) => (iso ? new Date(iso).toLocaleString("zh-CN", { hour12: false }) : "—");

/** 文件大小,如 4.2 GB、350 MB */
export function bytes(n: number): string {
  const gb = n / 1024 ** 3;
  if (gb >= 1) return `${Number(gb.toFixed(gb >= 100 ? 0 : 1))} GB`;
  const mb = n / 1024 ** 2;
  if (mb >= 1) return `${Math.round(mb)} MB`;
  return n > 0 ? "不到 1 MB" : "0 MB";
}

/** 相对时间(如“3 分钟前”“2 天前”),配合 title 属性显示完整时间 */
export function relativeTime(iso?: string): string {
  if (!iso) return "—";
  const diff = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diff)) return "—";
  if (diff < 0) return time(iso);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(iso).toLocaleDateString("zh-CN");
}

/** 应用发钉钉通知整次没发出去的原因(返回给应用的 error) */
export const NOTIFY_FAILURE: Record<string, string> = {
  daily_limit: "超过 24 小时上限",
  app_notify_off: "通知已关闭",
  dingtalk_unavailable: "平台还没接通钉钉",
  dingtalk_error: "钉钉返回错误",
  invalid_input: "应用传的参数不对",
};

/** 审计操作对应的语义色,让管理员一眼分辨高危/配置/发布类事件 */
export function auditTone(action: AuditAction): TagType {
  switch (action) {
    case "app.disable":
    case "app.delete":
    case "user.deactivate":
    case "department.delete":
    case "token.revoke":
    case "secret.delete":
    case "agent_callback.delete":
      return "danger";
    case "app.create":
    case "app.enable":
    case "app.notify_on":
    case "user.create":
    case "user.reactivate":
    case "department.create":
    case "setup.complete":
    case "certificate.install":
    case "agent_callback.create":
      return "success";
    case "app.publish":
    case "release.finish":
    case "token.create":
      return "primary";
    case "app.rollback":
    case "app.unpublish":
    case "app.visibility":
    case "app.notify_off":
    case "app.files_limit":
    case "confirmation.create":
    case "app.transfer":
    case "secret.set":
    case "password.reset":
    case "password.initial":
    case "password.change":
    case "user.admin":
      return "warning";
    default:
      return "info";
  }
}

/** 审计日志的操作名称 */
export const AUDIT_ACTION: Record<AuditAction, string> = {
  "app.create": "创建应用",
  "app.publish": "发布",
  "app.rollback": "回滚",
  "release.finish": "发布结束",
  "app.unpublish": "下线",
  "app.visibility": "修改可见范围",
  "confirmation.create": "发起确认",
  "confirmation.approve": "确认操作",
  "confirmation.reject": "拒绝操作",
  "secret.set": "设置密钥",
  "secret.delete": "删除密钥",
  "app.disable": "停用",
  "app.enable": "恢复",
  "app.notify_off": "关闭应用发通知",
  "app.notify_on": "恢复应用发通知",
  "app.files_limit": "调整文件空间上限",
  "app_config.update": "应用配置",
  "app.delete": "删除应用",
  "app.transfer": "转交负责人",
  "app.download": "下载代码",
  "token.create": "生成令牌",
  "token.revoke": "作废令牌",
  "password.reset": "重置密码",
  "password.initial": "换统一初始密码",
  "password.change": "修改密码",
  "user.create": "新增人员",
  "user.update": "修改人员",
  "user.deactivate": "标记离职",
  "user.reactivate": "恢复在职",
  "user.admin": "设置管理员",
  "department.create": "新建部门",
  "department.update": "修改部门",
  "department.delete": "删除部门",
  "department.managers": "设置部门负责人",
  "org.sync": "钉钉同步",
  "dingtalk.config": "钉钉配置",
  "notification.config": "消息通知设置",
  "alert.resolve": "处理告警",
  "setup.selfcheck": "初始化自检",
  "setup.complete": "完成初始化",
  "certificate.install": "安装证书",
  "agent_callback.create": "添加云端 Agent",
  "agent_callback.delete": "删除云端 Agent",
};

const PERSON_FIELD: Record<string, string> = { name: "姓名", mobile: "手机号", jobNumber: "工号", departmentIds: "部门" };

const shortVersion = (v: unknown) => (typeof v === "string" ? v.slice(0, 8) : "");

/** 不是在控制台上做的操作:标出是命令行还是设置向导 */
function via(d: Record<string, unknown>): string {
  return d.via === "cli" ? "(命令行)" : d.via === "setup" ? "(设置向导)" : "";
}

/** 审计日志里“指定范围”的名单,写成一句 */
function audienceText(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const a = raw as { departments?: unknown[]; users?: unknown[] };
  const items = [...(a.departments ?? []), ...(a.users ?? [])].map(String);
  if (items.length === 0) return "";
  return `:${items.slice(0, 6).join("、")}${items.length > 6 ? ` 等 ${items.length} 项` : ""}`;
}

export const OPERATION = { unpublish: "下线", rollback: "回滚", visibility: "修改可见范围" } as const;

const visibilityText = (v: unknown) => VISIBILITY[v as Visibility] ?? String(v);

/** 由 agent 发起的操作:标出是哪个 agent,以及有没有经过本人确认 */
function byAgent(d: Record<string, unknown>): string {
  if (d.confirmationId) return `(${d.agent ? `${String(d.agent)} 发起,` : ""}本人确认)`;
  return d.agent ? `(${String(d.agent)})` : "";
}

/** 审计记录的细节,写成一句话 */
export function auditDetail(e: AuditEvent): string {
  const d = e.detail;
  switch (e.action) {
    case "app.publish":
      return `版本 ${shortVersion(d.version)}${d.revived ? ",重新发布已下线的应用" : ""}`;
    case "app.rollback":
      return `从版本 ${shortVersion(d.fromVersion)} 回到 ${shortVersion(d.toVersion)}${byAgent(d)}`;
    case "app.unpublish":
      return byAgent(d);
    case "confirmation.create":
    case "confirmation.approve":
    case "confirmation.reject": {
      const change =
        d.operation === "visibility"
          ? `:${visibilityText(d.from)} → ${visibilityText(d.to)}`
          : d.operation === "rollback"
            ? `:从版本 ${shortVersion(d.from)} 回到 ${shortVersion(d.to)}`
            : "";
      return `${OPERATION[d.operation as keyof typeof OPERATION] ?? String(d.operation)}${change}${d.agent ? `(${String(d.agent)})` : ""}`;
    }
    case "release.finish": {
      const state = STATE[d.state as ReleaseState]?.[0] ?? String(d.state);
      const what = d.kind === "rollback" ? "回滚" : "发布";
      return `${what}${state}${d.errorType ? `(${String(d.errorType)})` : ""},版本 ${shortVersion(d.version)}`;
    }
    case "app.visibility":
      return (
        `${visibilityText(d.from)} → ${visibilityText(d.to)}` +
        (d.source === "app.yaml" ? "(发布时按 app.yaml 设置)" : "") +
        audienceText(d.audience) +
        (d.byManager ? "(上级修改)" : "") +
        (d.byAdmin ? "(管理员修改)" : "") +
        byAgent(d)
      );
    case "secret.set":
    case "secret.delete":
      return String(d.name ?? "");
    case "app.disable":
      return d.reason ? `原因:${String(d.reason)}` : "";
    case "app.files_limit":
      return `${bytes(Number(d.fromBytes))} → ${bytes(Number(d.limitBytes))}${d.reset ? "(恢复成默认上限)" : ""}`;
    case "app_config.update":
      return `每个应用的文件空间默认上限 ${bytes(Number(d.fromBytes))} → ${bytes(Number(d.filesLimitBytes))}`;
    case "app.transfer":
      return (
        `${String(d.fromName ?? d.from ?? "")} → ${String(d.toName ?? d.to ?? "")}` +
        (d.byAdmin ? "(管理员转交)" : "") +
        (d.reason ? `,原因:${String(d.reason)}` : "")
      );
    case "app.download":
      return `版本 ${shortVersion(d.version)}${d.via === "agent" ? "(Agent)" : ""}`;
    case "token.create":
    case "token.revoke":
      return `令牌“${String(d.label ?? "")}”`;
    case "password.reset":
      return d.shared
        ? `把 ${String(d.name ?? d.userId ?? "")} 的密码重置为统一初始密码`
        : `给 ${String(d.name ?? d.userId ?? "")} 生成专属初始密码${via(d)}`;
    case "password.initial":
      return "换了一个统一初始密码,旧的不能再用";
    case "alert.resolve":
      return String(d.message ?? "");
    case "password.change":
      return d.via === "setup" ? `${String(d.name ?? d.userId ?? "")} 在设置向导里设置了密码` : d.initial ? `首次登录,把${d.shared ? "统一" : ""}初始密码改成自己的` : "";
    case "user.create":
      return `${String(d.name ?? d.userId ?? "")}${d.isAdmin ? ",设为管理员" : ""}${via(d)}`;
    case "user.update": {
      const fields = Array.isArray(d.fields) ? d.fields.map((f) => PERSON_FIELD[String(f)] ?? String(f)) : [];
      return `${String(d.name ?? d.userId ?? "")}${fields.length ? `:改了${fields.join("、")}` : ""}`;
    }
    case "user.deactivate":
      return (
        `${String(d.name ?? d.userId ?? "")}${d.wasAdmin ? ",同时取消管理员身份" : ""}` +
        (Array.isArray(d.managedDepartments) && d.managedDepartments.length
          ? `,不再是 ${d.managedDepartments.map(String).join("、")} 的负责人`
          : "")
      );
    case "notification.config": {
      const names = (list: unknown) => (Array.isArray(list) ? list.map((k) => noticeKindName(String(k))).join("、") : "");
      const app = d.appNotify as { enabled: boolean; dailyLimit: number } | undefined;
      const before = d.before as { enabled: boolean; dailyLimit: number } | undefined;
      if (app) {
        return [
          app.enabled !== before?.enabled && `${app.enabled ? "允许" : "关闭"}所有应用发钉钉通知`,
          app.dailyLimit !== before?.dailyLimit && `每个应用 24 小时上限 ${before?.dailyLimit ?? "—"} → ${app.dailyLimit} 人次`,
        ].filter(Boolean).join(";");
      }
      return [names(d.added) && `开启钉钉推送:${names(d.added)}`, names(d.removed) && `关闭钉钉推送:${names(d.removed)}`].filter(Boolean).join(";");
    }
    case "dingtalk.config": {
      const key = d.appKey ? `(Client ID ${String(d.appKey)})` : "";
      switch (d.change) {
        case "credentials":
          return `${d.fromAppKey ? "替换" : "保存"}了凭据${key}${d.paused ? ",同步已停下,要重新预览后开启" : ""}`;
        case "enable":
          return `开启同步${key}`;
        case "pause":
          return `暂停同步${key}`;
        case "interval":
          return `同步周期改为 ${String(d.syncMinutes)} 分钟`;
        case "clear":
          return `清除了页面上的配置${key}${d.fallbackToEnv ? ",改用服务配置里的凭据" : ""}`;
        default:
          return "";
      }
    }
    case "org.sync": {
      const names = (key: string, label: string) => {
        const list = Array.isArray(d[key]) ? (d[key] as unknown[]).map(String) : [];
        return list.length ? `${label} ${list.join("、")}` : "";
      };
      const count = (key: string, label: string) => (Number(d[key]) > 0 ? `${label} ${Number(d[key])}` : "");
      return [
        names("joined", "新加入"),
        names("departed", "离职"),
        names("returned", "恢复在职"),
        count("linkedUsers", "对应上控制台建的人"),
        names("renamedLinks", "按手机号对应、姓名不同(请核对)"),
        count("updatedUsers", "资料变化"),
        count("createdDepartments", "新部门"),
        count("updatedDepartments", "部门调整"),
        count("removedDepartments", "删除部门"),
        count("releasedDepartments", "部门改由控制台管理"),
      ]
        .filter(Boolean)
        .join(";");
    }
    case "department.managers": {
      const names = Array.isArray(d.managers) ? d.managers.map(String) : [];
      return `${String(d.name ?? d.departmentId ?? "")}:${names.length ? `负责人改为 ${names.join("、")}` : "清空了负责人"}`;
    }
    case "user.reactivate":
      return String(d.name ?? d.userId ?? "");
    case "user.admin":
      return `${d.isAdmin ? "把" : "取消"} ${String(d.name ?? d.userId ?? "")} ${d.isAdmin ? "设为管理员" : "的管理员身份"}${via(d)}`;
    case "setup.selfcheck":
      return d.skipped ? "跳过了自检" : "自检通过";
    case "setup.complete":
      return String(d.publicUrl ?? "");
    case "agent_callback.create":
    case "agent_callback.delete":
      return `${String(d.name ?? "")} ${String(d.url ?? "")}${Number(d.revoked) > 0 ? `,作废 ${Number(d.revoked)} 条授权` : ""}`;
    case "certificate.install":
      return `${String(d.notAfter ?? "").slice(0, 10)} 到期${d.switchedToHttps ? ",同时切到 https" : ""}`;
    case "department.create":
    case "department.delete":
      return String(d.name ?? d.departmentId ?? "");
    case "department.update":
      return [
        d.fromName ? `“${String(d.fromName)}”改名为“${String(d.name)}”` : String(d.name ?? ""),
        d.parentId !== undefined && d.fromParentId !== undefined ? "调整了上级部门" : "",
      ]
        .filter(Boolean)
        .join(",");
    default:
      return "";
  }
}
