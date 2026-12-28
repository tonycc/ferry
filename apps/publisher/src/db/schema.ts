import { sql } from "drizzle-orm";
import { bigint, boolean, check, date, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/**
 * PostgreSQL 表结构,是数据库迁移的唯一来源。
 * 改了这里之后运行 `pnpm --filter @ferry/publisher db:generate` 生成新的迁移文件(在 drizzle/ 目录),
 * 服务启动时自动执行未执行过的迁移。
 */

export const apps = pgTable(
  "apps",
  {
    name: text("name").primaryKey(),
    ownerId: text("owner_id").notNull(),
    visibility: text("visibility").notNull().default("self"),
    /** 为 true 时可见范围以控制台为准,发布时不再用 app.yaml 里的值 */
    visibilityPinned: boolean("visibility_pinned").notNull().default(false),
    /** 指定范围的名单 { departments: [{ id, includeSub }], users: [id] };visibility 为 custom 时生效 */
    audience: jsonb("audience"),
    host: text("host").notNull().unique(),
    /** 部署平台上的资源 ID: { projectId, appId, databaseId, domainAttached } */
    platform: jsonb("platform").notNull().default({}),
    liveVersion: text("live_version"),
    /** 被管理员停用时: { by, at, reason } */
    disabled: jsonb("disabled"),
    /** 平台管理员关掉了这个应用发钉钉通知(任务 3.17) */
    notifyOff: boolean("notify_off").notNull().default(false),
    /** 负责人下线的时间;为空表示未下线 */
    unpublishedAt: timestamp("unpublished_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("apps_owner_id_idx").on(t.ownerId)],
);

export const releases = pgTable(
  "releases",
  {
    id: uuid("id").primaryKey(),
    /** publish 或 rollback */
    kind: text("kind").notNull().default("publish"),
    /** 写入顺序。创建时间可能相同(毫秒精度),排序时用它保证先后 */
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
    appName: text("app_name")
      .notNull()
      .references(() => apps.name),
    ownerId: text("owner_id").notNull(),
    /** 发起的 agent(个人令牌或浏览器授权的名称);在网页上发起的、3.13 以前的为空 */
    agent: text("agent"),
    version: text("version").notNull(),
    manifest: jsonb("manifest").notNull(),
    state: text("state").notNull(),
    backupId: text("backup_id"),
    error: jsonb("error"),
    url: text("url"),
    /** [{ state, at }],at 存为 ISO 时间字符串 */
    history: jsonb("history").notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("releases_app_name_idx").on(t.appName, t.createdAt, t.seq),
    // 数据库兜底互斥:同一应用最多只能有一条未结束的发布或回滚单
    uniqueIndex("releases_one_active_per_app_idx")
      .on(t.appName)
      .where(sql`${t.state} NOT IN ('LIVE', 'FAILED_FIXABLE', 'ROLLED_BACK', 'FAILED')`),
  ],
);

/** 一次性上传凭据;代码包本身存在文件存储里 */
export const uploads = pgTable(
  "uploads",
  {
    tokenHash: text("token_hash").primaryKey(),
    appName: text("app_name")
      .notNull()
      .references(() => apps.name),
    ownerId: text("owner_id").notNull(),
    version: text("version").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    /** 收到代码包时从里面读出的 app.yaml */
    manifest: jsonb("manifest"),
  },
  (t) => [
    uniqueIndex("uploads_app_version_idx").on(t.appName, t.version),
    index("uploads_pending_expires_idx")
      .on(t.expiresAt)
      .where(sql`${t.receivedAt} IS NULL`),
  ],
);

/** 应用密钥(任务 3.8):值用 SECRETS_KEY 加密后存放,见 src/secrets.ts */
export const appSecrets = pgTable(
  "app_secrets",
  {
    appName: text("app_name")
      .notNull()
      .references(() => apps.name),
    name: text("name").notNull(),
    ciphertext: text("ciphertext").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    updatedBy: text("updated_by").notNull(),
  },
  (t) => [primaryKey({ columns: [t.appName, t.name] })],
);

/** 确认单(任务 3.13):agent 发起的下线、回滚、扩大可见范围,等负责人在网页上确认。见 workflow/confirmation.ts */
export const appConfirmations = pgTable(
  "app_confirmations",
  {
    id: text("id").primaryKey(),
    appName: text("app_name")
      .notNull()
      .references(() => apps.name, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull(),
    /** 操作和改前改后的值:{ operation, from, to } */
    change: jsonb("change").notNull(),
    /** 发起时应用的状态,确认时不一样就作废 */
    snapshot: jsonb("snapshot").notNull(),
    /** confirmationKey:重复发起时找还没处理的那一张 */
    key: text("key").notNull(),
    agent: text("agent"),
    /** 首次发布上线时生成的:是哪次发布 */
    sourceReleaseId: text("source_release_id"),
    /** pending、executing、done、failed、rejected;过期和作废不写进来 */
    state: text("state").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** { releaseId, message } */
    result: jsonb("result"),
  },
  (t) => [
    index("app_confirmations_app_idx").on(t.appName, t.state),
    uniqueIndex("app_confirmations_release_idx").on(t.sourceReleaseId),
  ],
);

/**
 * 应用的访问记录(任务 2.14):某人某天(北京时间)访问过某个应用,同一天同一人一行。
 * 登录网关放行登录用户时在内存里记下,定时写入;删除应用时随应用一起删掉
 */
export const appAccessDays = pgTable(
  "app_access_days",
  {
    appName: text("app_name")
      .notNull()
      .references(() => apps.name, { onDelete: "cascade" }),
    day: date("day", { mode: "string" }).notNull(),
    userId: text("user_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.appName, t.day, t.userId] }), index("app_access_days_day_idx").on(t.day)],
);

/** 每个应用的最近访问时间(只往后改) */
export const appLastAccess = pgTable("app_last_access", {
  appName: text("app_name")
    .primaryKey()
    .references(() => apps.name, { onDelete: "cascade" }),
  at: timestamp("at", { withTimezone: true }).notNull(),
});

/** 组织架构:部门树,由平台管理员在控制台维护。服务启动时读进内存,权限判定只查内存 */
export const orgDepartments = pgTable("org_departments", {
  id: text("id").primaryKey(),
  /** 根部门为空 */
  parentId: text("parent_id"),
  name: text("name").notNull(),
  /** 部门负责人(人员 ID):是本部门及全部下级部门员工的上级,能查看他们的应用并调整可见范围 */
  managerIds: jsonb("manager_ids").notNull().default([]),
  /** 对应的钉钉部门 ID(dept_id);为空表示控制台建的,不归钉钉同步管 */
  dingtalkId: text("dingtalk_id").unique(),
});

/** 组织架构:人员。离职的人 active 为 false,保留最后所属的部门 */
export const orgUsers = pgTable("org_users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  active: boolean("active").notNull(),
  departmentIds: jsonb("department_ids").notNull().default([]),
  /** 工号、手机号:登录时用来找本人 */
  jobNumber: text("job_number"),
  mobile: text("mobile"),
  /** 在控制台设为平台管理员;.env 的 ADMIN_USERS 里的人不论这里是什么都是管理员 */
  isAdmin: boolean("is_admin").notNull().default(false),
  /** 对应的钉钉用户 ID(userid);为空表示控制台建的,不归钉钉同步管 */
  dingtalkId: text("dingtalk_id").unique(),
  /** 连续几次同步没在钉钉里取到;到 2 次标记离职 */
  dingtalkMissing: integer("dingtalk_missing").notNull().default(0),
});

/** 登录密码(手机号 + 密码登录):只存 scrypt 哈希;must_change 表示管理员生成的初始密码,登录后必须先改 */
export const userPasswords = pgTable("user_passwords", {
  userId: text("user_id").primaryKey(),
  hash: text("hash").notNull(),
  mustChange: boolean("must_change").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  updatedBy: text("updated_by"),
});

/**
 * 统一初始密码(单行):没有自己密码的员工用它首次登录,登录后必须先改成自己的密码。
 * hash 用来校验;secret 是 SecretBox 加密的明文,管理员在人员页上可以再次查看、转告新同事
 */
export const initialPassword = pgTable(
  "initial_password",
  {
    id: integer("id").primaryKey().default(1),
    hash: text("hash").notNull(),
    secret: text("secret").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    updatedBy: text("updated_by"),
  },
  (t) => [check("initial_password_single_row", sql`${t.id} = 1`)],
);

/** 浏览器登录会话:只存 cookie 令牌的哈希 */
export const sessions = pgTable(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: text("user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("sessions_expires_at_idx").on(t.expiresAt)],
);

/** 个人令牌:只存哈希 */
export const personalTokens = pgTable(
  "personal_tokens",
  {
    id: uuid("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    userId: text("user_id").notNull(),
    label: text("label").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /** 浏览器授权(OAuth)建的授权行;员工在网页上手动生成的令牌为 false */
    oauth: boolean("oauth").notNull().default(false),
    /** 浏览器授权实际用的回调地址;3.14 以前的授权为空,都是本机 */
    redirectUri: text("redirect_uri"),
  },
  (t) => [index("personal_tokens_user_idx").on(t.userId)],
);

/** 云端 agent 的回调地址名单(任务 3.14),平台管理员在控制台维护。本机的 agent 不在这里 */
export const agentCallbacks = pgTable("agent_callbacks", {
  id: uuid("id").primaryKey(),
  name: text("name").notNull().unique(),
  /** 规范化后的完整 https 地址 */
  url: text("url").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  createdBy: text("created_by").notNull(),
});

/**
 * MCP 浏览器授权(OAuth)签发的访问令牌和刷新令牌,只存哈希。
 * 每次授权对应 personal_tokens 里的一行(个人令牌页上看到的那一条),作废它就作废这里挂在它下面的全部令牌。
 * 刷新令牌用过一次就记下 used_at 并换新的;已用过的再被用,当作泄露,作废整条授权
 */
export const oauthTokens = pgTable(
  "oauth_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => personalTokens.id, { onDelete: "cascade" }),
    /** access 或 refresh */
    kind: text("kind").notNull(),
    clientId: text("client_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** 刷新令牌换过新令牌的时间 */
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => [index("oauth_tokens_grant_idx").on(t.grantId), index("oauth_tokens_expires_idx").on(t.expiresAt)],
);

/** OAuth 授权码:员工点“允许”时写入,agent 换令牌时取出并删除(只能用一次),很快过期。只存哈希 */
export const oauthCodes = pgTable(
  "oauth_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    userId: text("user_id").notNull(),
    clientId: text("client_id").notNull(),
    clientName: text("client_name").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    /** 授权请求里显式带了 redirect_uri:换令牌时也必须带上 */
    redirectUriGiven: boolean("redirect_uri_given").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("oauth_codes_expires_idx").on(t.expiresAt)],
);

/**
 * 审计日志(任务 3.3),只追加。不引用 apps 表:应用被彻底删除后记录还要保留。
 * 应用名会被重新使用,所以同时记下当时的负责人
 */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    /** 为空表示 Ferry 自己 */
    actorId: text("actor_id"),
    /** 操作当时的姓名 */
    actorName: text("actor_name"),
    action: text("action").notNull(),
    appName: text("app_name"),
    appOwnerId: text("app_owner_id"),
    detail: jsonb("detail").notNull().default({}),
  },
  (t) => [index("audit_events_app_idx").on(t.appName, t.id), index("audit_events_actor_idx").on(t.actorId, t.id)],
);

/**
 * 设置向导写入的本实例配置(单行,id 固定为 1)。环境变量里设了的以环境变量为准,见 setup/instance.ts。
 * 设置码只存哈希,明文在服务器上的文件里
 */
export const instanceSettings = pgTable(
  "instance_settings",
  {
    id: integer("id").primaryKey().default(1),
    publicUrl: text("public_url"),
    appsDomain: text("apps_domain"),
    appsUrlScheme: text("apps_url_scheme"),
    /** Dokploy 证书 ID、到期时间、覆盖的域名 */
    certificate: jsonb("certificate"),
    setupCodeHash: text("setup_code_hash"),
    setupCompletedAt: timestamp("setup_completed_at", { withTimezone: true }),
    /** 向导进度:第 2 步的域名、是否跳过证书、交接令牌的哈希(setup/store.ts 的 WizardState) */
    wizardState: jsonb("wizard_state"),
    /** 在控制台补装证书、从 http 切到 https 的时间:个人令牌页据此提醒员工改 MCP 地址 */
    httpsSince: timestamp("https_since", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("instance_settings_single_row", sql`${t.id} = 1`)],
);

/**
 * 钉钉配置(任务 3.10,单行,id 固定为 1):在控制台“钉钉”页填写。没有这一行时用环境变量 DINGTALK_APP_KEY、DINGTALK_APP_SECRET。
 * Client Secret 用 SECRETS_KEY 加密(secrets.ts 的 SecretBox),保存后不再返回
 */
export const dingtalkSettings = pgTable(
  "dingtalk_settings",
  {
    id: integer("id").primaryKey().default(1),
    appKey: text("app_key").notNull(),
    appSecret: text("app_secret").notNull(),
    /** 每次换凭据加一;预览记下预览时的版本,开启同步要求两者一致 */
    credentialsVersion: integer("credentials_version").notNull().default(1),
    enabled: boolean("enabled").notNull().default(false),
    syncMinutes: integer("sync_minutes").notNull().default(60),
    /** 发工作通知用的应用 AgentId;没填时不推送 */
    agentId: text("agent_id"),
    previewedVersion: integer("previewed_version"),
    previewedAt: timestamp("previewed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("dingtalk_settings_single_row", sql`${t.id} = 1`)],
);

/** 设置向导的会话:只存 cookie 令牌的哈希。存在数据库里,向导中途 Ferry 重启后仍然有效 */
export const setupSessions = pgTable("setup_sessions", {
  tokenHash: text("token_hash").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/**
 * 站内通知(任务 3.12,见 notify/store.ts):recipient_id 为空的是告警,发给全体平台管理员,只存一份。
 * 通知的已读时间在 read_at;告警各管理员的已读时间在 notification_reads
 */
export const notifications = pgTable(
  "notifications",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    recipientId: text("recipient_id"),
    kind: text("kind").notNull(),
    message: text("message").notNull(),
    appName: text("app_name"),
    releaseId: text("release_id"),
    /** 后台任务的告警:任务恢复正常时按它自动处理 */
    alertKey: text("alert_key"),
    readAt: timestamp("read_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by"),
    resolvedNote: text("resolved_note"),
  },
  (t) => [index("notifications_recipient_idx").on(t.recipientId, t.id), index("notifications_alert_key_idx").on(t.alertKey)],
);

export const notificationReads = pgTable(
  "notification_reads",
  {
    notificationId: bigint("notification_id", { mode: "number" })
      .notNull()
      .references(() => notifications.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.notificationId, t.userId] })],
);

/** “消息通知”页的设置:单行表 */
export const notificationSettings = pgTable(
  "notification_settings",
  {
    id: integer("id").primaryKey().default(1),
    /** 推送到钉钉的通知类型;为空时用默认的 */
    pushKinds: jsonb("push_kinds").$type<string[]>(),
    /** 平台管理员关掉了应用发钉钉通知(任务 3.17) */
    appNotifyOff: boolean("app_notify_off").notNull().default(false),
    /** 每个应用 24 小时内最多发给多少人次;为空时用默认的 */
    appDailyLimit: integer("app_daily_limit"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("notification_settings_single_row", sql`${t.id} = 1`)],
);

/** 应用发钉钉通知的记录(任务 3.17):只记人数,不存正文和收件人。限额按它算 */
export const appNotifyLog = pgTable(
  "app_notify_log",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    appName: text("app_name").notNull(),
    /** 请求里的收件人数 */
    requested: integer("requested").notNull(),
    /** 实际发出的人数 */
    sent: integer("sent").notNull(),
  },
  (t) => [index("app_notify_log_app_at_idx").on(t.appName, t.at)],
);

/**
 * 应用发通知整次没发出去的次数,按应用、小时、原因合计。不逐次记:出错的应用可能不停重试,逐次记会把表写得很大
 */
export const appNotifyFailures = pgTable(
  "app_notify_failures",
  {
    appName: text("app_name").notNull(),
    /** 整点 */
    hour: timestamp("hour", { withTimezone: true }).notNull(),
    /** 返回给应用的 error,如 daily_limit */
    reason: text("reason").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.appName, t.hour, t.reason] }), index("app_notify_failures_hour_idx").on(t.hour)],
);

/**
 * 正在发生的应用故障(任务 5.1,见 monitor/store.ts):有一行表示已确认打不开,恢复后删掉。
 * 不引用 apps:应用被删除后,由监控处理完对应的告警再删这一行
 */
export const appOutages = pgTable("app_outages", {
  appName: text("app_name").primaryKey(),
  since: timestamp("since", { withTimezone: true }).notNull(),
  reason: text("reason").notNull(),
  /** 告警平台管理员的时间;还没告警时为空 */
  escalatedAt: timestamp("escalated_at", { withTimezone: true }),
});

/**
 * 应用文件目录(任务 5.11)的上限和用量,见 storage/store.ts。不引用 apps,也不放进 apps 表:
 * 统计和发布各写各的
 */
export const appStorage = pgTable("app_storage", {
  appName: text("app_name").primaryKey(),
  /** 管理员给这个应用单独设的上限;为空时用默认的 */
  limitBytes: bigint("limit_bytes", { mode: "number" }),
  usedBytes: bigint("used_bytes", { mode: "number" }),
  measuredAt: timestamp("measured_at", { withTimezone: true }),
  /** 已经通知过负责人到了百分之几 */
  notifiedPercent: integer("notified_percent").notNull().default(0),
  /** 已经告警管理员“超过上限”,还没恢复 */
  alerted: boolean("alerted").notNull().default(false),
});

/** “应用配置”页的设置(单行) */
export const appSettings = pgTable(
  "app_settings",
  {
    id: integer("id").primaryKey().default(1),
    /** 每个应用的文件目录默认上限 */
    defaultFilesLimitBytes: bigint("default_files_limit_bytes", { mode: "number" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("app_settings_single_row", sql`${t.id} = 1`)],
);
