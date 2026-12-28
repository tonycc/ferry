/** 调 Ferry 的接口。登录 cookie 由浏览器自动带上;未登录时跳到登录页,登录后回到当前页面 */

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    throw new ApiError("请先登录", 401);
  }
  const data = (await res.json().catch(() => ({}))) as { message?: string };
  if (!res.ok) throw new ApiError(data.message ?? `请求失败(${res.status})`, res.status);
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body: unknown = {}) => request<T>("POST", path, body),
};

/** custom 是“指定范围”:只给选中的部门和人员看,只能在控制台设置 */
export type Visibility = "self" | "department" | "company" | "custom";

/** 保存“指定范围”时提交的名单 */
export interface AudienceInput {
  departments: { id: string; includeSub: boolean }[];
  users: string[];
}

/** 选“指定范围”用的组织架构:全部部门和在职人员 */
export interface OrgPicker {
  departments: { id: string; parentId: string | null; name: string }[];
  users: { id: string; name: string; departmentIds: string[] }[];
}
export type ReleaseState =
  | "PENDING"
  | "VALIDATING"
  | "PROVISIONING"
  | "BUILDING"
  | "MIGRATING"
  | "VERIFYING"
  | "LIVE"
  | "FAILED_FIXABLE"
  | "ROLLED_BACK"
  | "FAILED";

export interface Me {
  id: string;
  name: string;
  isAdmin: boolean;
}

export interface AppView {
  name: string;
  url: string;
  visibility: Visibility;
  live: boolean;
  disabled: boolean;
  unpublished: boolean;
  disabledReason?: string;
  /** 监控确认它现在打不开 */
  outage?: { since: string; reason: string };
}

/** “我的应用”里的一项:自己负责的,或下级员工负责的(自己是他的部门负责人) */
export interface MyAppView extends AppView {
  ownerId: string;
  ownerName: string;
  /** false:下级员工的应用,只能查看和调整可见范围 */
  isOwner: boolean;
  /** owner 负责人本人;manager 负责人的上级;admin 平台管理员(在“管理应用”里打开的)。后两者只能查看和调整可见范围 */
  viewerRole: "owner" | "manager" | "admin";
}

/** “可用应用”里的一项:按可见范围能打开的在线应用 */
export interface AccessibleApp {
  name: string;
  url: string;
  ownerName: string;
  ownerDepartments: string[];
  isOwner: boolean;
}

/** 站内通知(任务 3.12);alert 为 true 的是给全体平台管理员的告警 */
export interface NotificationItem {
  id: number;
  at: string;
  kind:
    | "release.live"
    | "release.failed"
    | "app.visibility"
    | "app.unpublished"
    | "app.disabled"
    | "app.enabled"
    | "app.notify"
    | "app.deleted"
    | "app.transfer_in"
    | "app.transfer_out"
    | "app.down"
    | "app.recovered"
    | "app.storage"
    | "alert"
    | "alert.company";
  alert: boolean;
  message: string;
  appName?: string;
  releaseId?: string;
  read: boolean;
  resolvedAt?: string;
  resolvedByName?: string;
  resolvedNote?: string;
}

export interface NotificationSummary {
  unread: number;
  openAlerts: NotificationItem[];
}

export interface ReleaseSummary {
  releaseId: string;
  kind: "publish" | "rollback";
  state: ReleaseState;
  done: boolean;
  version: string;
  live: boolean;
  createdAt: string;
  finishedAt?: string;
  error?: { stage: ReleaseState; type: string; message: string; hint?: string };
  /** 发起这次发布或回滚的人;转交过的应用里较早的记录是前任负责人 */
  initiatorId: string;
  initiatorName: string;
}

export interface AppDetail extends MyAppView {
  /** 指定范围的名单(带名称);以前设过、现在不是指定范围时也会有 */
  audience?: {
    departments: { id: string; name: string; includeSub: boolean }[];
    users: { id: string; name: string; active: boolean }[];
  };
  visibilityPinned: boolean;
  createdAt: string;
  port?: number;
  healthcheck?: string;
  database?: "none" | "postgres";
  releases: ReleaseSummary[];
}

/** 应用发钉钉通知的统计(任务 3.17) */
export interface AppNotifyStats {
  enabled: boolean;
  /** 平台管理员在“消息通知”页的总开关 */
  platformEnabled: boolean;
  /** 最近 24 小时发出的人次 */
  sentToday: number;
  dailyLimit: number;
  /** 最近 7 天 */
  sentWeek: number;
  failuresWeek: { reason: string; count: number }[];
}

/** 应用的文件空间(任务 5.11) */
export interface AppStorageView {
  limitBytes: number;
  /** 上限是管理员给这个应用单独设的 */
  custom: boolean;
  defaultLimitBytes: number;
  /** 还没有文件目录时没有:下次发布时建 */
  usedBytes?: number;
  /** 每小时统计一次 */
  measuredAt?: string;
}

/** “应用配置”页 */
export interface AppSettingsView {
  /** 每个应用的文件空间默认上限 */
  filesLimitBytes: number;
  /** 所有应用,占用多的在前 */
  apps: (AppStorageView & { name: string; ownerName: string; unpublished: boolean })[];
}

/** 转交弹窗:现负责人和可以转给的在职同事 */
export interface TransferCandidates {
  owner: { id: string; name: string; active: boolean; departmentIds: string[]; departmentNames: string[] };
  /** 应用在线:新负责人的在线应用满了就不能转 */
  online: boolean;
  maxAppsPerUser: number;
  candidates: { id: string; name: string; departmentIds: string[]; departmentNames: string[]; quotaFull: boolean }[];
}

export interface TransferResult {
  name: string;
  ownerId: string;
  ownerName: string;
}

export interface ReleaseView {
  releaseId: string;
  state: ReleaseState;
  done: boolean;
  error?: { stage: ReleaseState; type: string; message: string; logs?: string; hint?: string };
}

/** agent 发起、等负责人确认的操作(任务 3.13) */
export type Confirmation = {
  confirmationId: string;
  app: string;
  agent?: string;
  status: "pending" | "executing" | "done" | "failed" | "rejected" | "expired" | "invalid";
  expiresAt: string;
  /** 作废或执行失败的原因 */
  reason?: string;
} & (
  | { operation: "unpublish" }
  | { operation: "rollback"; from: VersionRef; to: VersionRef }
  | { operation: "visibility"; from: Visibility; to: Visibility }
);

export interface VersionRef {
  version: string;
  publishedAt: string;
}

export interface AdminAppView extends AppView {
  ownerId: string;
  ownerName: string;
  /** false:负责人已离职,应用要转交给别人 */
  ownerActive: boolean;
  /** 负责人当前所属的部门 ID */
  departments: string[];
  departmentNames: string[];
  createdAt: string;
  unpublishedAt?: string;
  /** 最近一次有登录用户访问的时间;从开始记访问起没人访问过时没有 */
  lastAccessedAt?: string;
}

export type AuditAction =
  | "app.create"
  | "app.publish"
  | "app.rollback"
  | "release.finish"
  | "app.unpublish"
  | "app.visibility"
  | "confirmation.create"
  | "confirmation.approve"
  | "confirmation.reject"
  | "secret.set"
  | "secret.delete"
  | "app.disable"
  | "app.enable"
  | "app.notify_off"
  | "app.notify_on"
  | "app.files_limit"
  | "app_config.update"
  | "app.delete"
  | "app.transfer"
  | "app.download"
  | "token.create"
  | "token.revoke"
  | "password.reset"
  | "password.initial"
  | "password.change"
  | "user.create"
  | "user.update"
  | "user.deactivate"
  | "user.reactivate"
  | "user.admin"
  | "department.create"
  | "department.update"
  | "department.delete"
  | "department.managers"
  | "org.sync"
  | "dingtalk.config"
  | "notification.config"
  | "setup.selfcheck"
  | "setup.complete"
  | "certificate.install"
  | "agent_callback.create"
  | "agent_callback.delete"
  | "alert.resolve";

/** 一条审计记录 */
export interface AuditEvent {
  id: number;
  at: string;
  /** 为空表示 Ferry 自己 */
  actorId?: string;
  /** 操作当时的姓名 */
  actorName?: string;
  action: AuditAction;
  appName?: string;
  /** 应用当时的负责人 */
  appOwnerId?: string;
  appOwnerName?: string;
  detail: Record<string, unknown>;
}

export interface AuditPage {
  events: AuditEvent[];
  nextBefore?: number;
}

/**
 * 统一初始密码(人员页):没有自己密码的员工用它首次登录。enabled 为 false 表示没开(服务没配 SECRETS_KEY);
 * error 是查看失败的原因(如 SECRETS_KEY 换过,解不开)
 */
export interface InitialPasswordView {
  enabled: boolean;
  password?: string;
  updatedAt?: string;
  error?: string;
}

/**
 * 管理员人员页上的一个人。password:none 没有自己的密码(非管理员用统一初始密码首次登录),
 * initial 专属初始密码还没改,set 已设置
 */
export interface AdminUser {
  id: string;
  name: string;
  mobile: string | null;
  jobNumber: string | null;
  departmentIds: string[];
  /** false 表示已离职 */
  active: boolean;
  isAdmin: boolean;
  /** 在服务配置 ADMIN_USERS 里指定的管理员,控制台上不能取消 */
  fixedAdmin: boolean;
  password: "none" | "initial" | "set";
  /** 从钉钉同步来的:开了钉钉同步时资料、离职和恢复要在钉钉里改 */
  dingtalk: boolean;
}

export interface AdminDepartment {
  id: string;
  /** 最上级部门为 null */
  parentId: string | null;
  name: string;
  /** 在职人数(只算直接属于这个部门的人) */
  memberCount: number;
  /** 部门负责人:本部门及全部下级部门员工的上级 */
  managerIds?: string[];
  /** 从钉钉同步来的:开了钉钉同步时名称、上级和删除要在钉钉里改 */
  dingtalk: boolean;
}

/** 钉钉通讯录同步的状态;没开同步时 AdminOrg.dingtalk 为 null */
export interface DingTalkStatus {
  /** false:配置了凭据,但同步暂停了或还没开启(到“钉钉”页开启) */
  enabled: boolean;
  running: boolean;
  lastRunAt: string | null;
  lastAppliedAt: string | null;
  /** applied 已应用;rejected 数据有问题没应用;failed 没取到数据;null 还没同步过 */
  result: "applied" | "rejected" | "failed" | null;
  message: string | null;
  /** 控制台建的在职人员、部门,钉钉里没有对应的 */
  unmatchedUserIds: string[];
  unmatchedDepartmentIds: string[];
  /** 手机号或工号和别人重复、这个字段没写入的钉钉人员 */
  loginConflictIds: string[];
  /** 钉钉里找不到、但在 ADMIN_USERS 里没有标记离职的人 */
  keptFixedAdminIds: string[];
  /** 上次同步在钉钉里没取到的人:下次同步还没有就标记离职 */
  missingOnceIds: string[];
}

/** 钉钉配置页(任务 3.10) */
export interface DingTalkSettingsView {
  /** page:页面上保存的凭据;env:服务配置(.env)里的;none:没有配置 */
  mode: "page" | "env" | "none";
  appKey: string | null;
  enabled: boolean;
  syncMinutes: number;
  /** 发工作通知用的 AgentId;没有时不推送到钉钉 */
  agentId: string | null;
  /** 服务设置了 SECRETS_KEY,能在页面上保存凭据 */
  canSave: boolean;
  envConfigured: boolean;
  /** 当前凭据最近一次预览的时间(24 小时内有效) */
  previewedAt: string | null;
  updatedAt: string | null;
  /** 上一次同步的结果;没有配置时为 null */
  status: {
    running: boolean;
    lastRunAt?: string;
    lastAppliedAt?: string;
    result?: "applied" | "rejected" | "failed";
    message?: string;
  } | null;
}

export type DingTalkConnection =
  | { ok: true; rootName: string; subDepartments: number; sampled: number; withMobile: number }
  | { ok: false; error: string };

export type DingTalkPreviewKey =
  | "joined"
  | "linkedUsers"
  | "unmatchedUsers"
  | "missingOnce"
  | "departed"
  | "returned"
  | "keptFixedAdmins"
  | "loginConflicts"
  | "createdDepartments"
  | "linkedDepartments"
  | "removedDepartments"
  | "releasedDepartments"
  | "unmatchedDepartments";

export type DingTalkPreview =
  | {
      ok: true;
      departments: number;
      active: number;
      lists: Record<DingTalkPreviewKey, { count: number; items: { id: string; name: string }[] }>;
      renamedLinks: { id: string; from: string; to: string }[];
      canEnable: boolean;
    }
  | { ok: false; problems: string[] };

export interface AdminOrg {
  dingtalk: DingTalkStatus | null;
  departments: AdminDepartment[];
  users: AdminUser[];
}

/** 应用密钥:只有名称和更新时间,值保存后不再返回 */
export interface SecretView {
  name: string;
  updatedAt: string;
}

export interface TokenView {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt?: string;
  revoked: boolean;
}

/** 云端 agent 的回调地址(只给平台管理员) */
export interface AgentCallback {
  id: string;
  name: string;
  url: string;
  createdAt: string;
}

/** 证书页(只给平台管理员):现在的证书和到期情况 */
export interface CertificateStatus {
  ferryHost: string;
  appsDomain: string;
  https: boolean;
  /** 地址写在服务器的 .env 里,Ferry 改不了 */
  fixedByEnv: boolean;
  certificate?: { notAfter: string; domains: string[] };
  daysLeft?: number;
  /** ok;expiring 不到 30 天;urgent 不到 7 天;expired 已过期;none 还没有证书 */
  level: "ok" | "expiring" | "urgent" | "expired" | "none";
  httpsSince?: string;
}

export interface CertificateInstallResult {
  ok: boolean;
  installed: boolean;
  items: { key: string; state: "ok" | "bad" | "warn"; message: string }[];
  /** 同时切到了 https,Ferry 正在重启 */
  switchedTo?: string;
}

/** 系统更新状态(只给平台管理员) */
export interface UpdateStatus {
  currentVersion: string;
  currentCommit?: string;
  imageRepo: string;
  checkEnabled: boolean;
  status: "up_to_date" | "update_available" | "unknown" | "disabled" | "unchecked" | "error";
  latestVersion?: string;
  publishedAt?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  checkedAt?: string;
  error?: string;
}

/** 运营分析(任务 2.14):失败分到的阶段 */
export type FailureStage = "build" | "migration" | "healthcheck" | "platform" | "ferry";

export interface MetricValues {
  success: { rate: number | null; ok: number; total: number };
  fix: { rate: number | null; fixed: number; total: number };
  duration: { medianMs: number | null; p90Ms: number | null; count: number };
  manual: { per100: number | null; count: number; releases: number };
  active: { rate: number | null; active: number; total: number };
}

export interface AnalyticsOverview {
  from: string;
  to: string;
  grain: "week" | "month";
  releases: number;
  failures: number;
  metrics: MetricValues;
  previous: MetricValues;
  previousFrom: string;
  previousTo: string;
  trend: {
    start: string;
    end: string;
    label: string;
    success: number | null;
    fix: number | null;
    durationMedianMs: number | null;
    manualPer100: number | null;
    active: number | null;
  }[];
  stages: { stage: FailureStage; label: string; count: number }[];
  reasons: { key: string; label: string; type: string; stage: FailureStage; stageLabel: string; count: number }[];
  /** 活跃度用到的访问记录有一部分超过保留期(180 天)已被清理 */
  activeIncomplete: boolean;
  apps: string[];
  owners: { id: string; name: string }[];
}

/** 失败的发布在它那一轮里后来怎样了 */
export type FailureOutcome =
  | { kind: "fixed"; attempt: number }
  | { kind: "capped" }
  | { kind: "no_retry" }
  | { kind: "stopped" }
  | { kind: "running" };

export interface FailedRelease {
  releaseId: string;
  app: string;
  ownerId: string;
  ownerName: string;
  version: string;
  createdAt: string;
  type: string;
  message: string;
  reason: string;
  reasonLabel: string;
  stage: FailureStage;
  stageLabel: string;
  attempt: number;
  outcome: FailureOutcome;
}

export interface ReleaseDetail {
  releaseId: string;
  kind: "publish" | "rollback";
  app: string;
  ownerId: string;
  ownerName: string;
  version: string;
  state: ReleaseState;
  createdAt: string;
  history: { state: ReleaseState; at: string }[];
  error?: {
    stage: ReleaseState;
    type: string;
    message: string;
    hint?: string;
    logs?: string;
    reason: string;
    reasonLabel: string;
    failureStage: FailureStage;
    failureStageLabel: string;
  };
}
