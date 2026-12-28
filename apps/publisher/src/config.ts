import { z } from "zod";

/** 可选的 http(s) 地址:空值当作没设(.env 里留着 NAME=),去掉末尾的 /(免得拼出 //uploads) */
function httpUrl(name: string) {
  return z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z
      .url({ protocol: /^https?$/, error: `${name} 必须是完整的 http(s) 地址,如 https://ferry.corp.example` })
      .transform((url) => url.replace(/\/+$/, ""))
      .optional(),
  );
}

const envSchema = z.object({
  PORT: z.coerce.number().int().default(18081),
  /** 监听地址。Traefik 要能访问到 /authz;本机 Docker Desktop 里的容器能访问到 127.0.0.1 */
  HOST: z.string().default("127.0.0.1"),
  /** Traefik 访问 Ferry 的 /authz 用的地址。默认是 Docker Desktop 里容器访问本机的地址 */
  GATEWAY_AUTH_URL: z.string().optional(),
  /**
   * 签网关 cookie、算健康检查口令的密钥。不设置时每次启动随机生成:重启后访问者要重新跳一次登录(已登录 Ferry 的话是自动的)
   */
  GATEWAY_SECRET: z.string().min(32).optional(),
  /** 访问应用的网关 cookie 有效期(小时)。退出 Ferry 不会让它提前失效,离职会(每个请求都检查) */
  GATEWAY_COOKIE_HOURS: z.coerce.number().positive().default(12),
  /**
   * PostgreSQL 连接地址。不设置时用内存存储,重启即丢失(只适合临时试用)。
   * 本地开发库:postgres://ferry:ferry-dev@127.0.0.1:55432/ferry
   */
  DATABASE_URL: z.string().optional(),
  /** 应用域名后缀:应用地址为 <APPS_URL_SCHEME>://<name>.<APPS_DOMAIN>。本机开发用 apps.localhost */
  APPS_DOMAIN: z
    .string()
    .default("apps.corp.example")
    .transform((v) => v.trim().toLowerCase().replace(/^\.+|\.+$/g, "")),
  /** 应用地址的协议。本机开发没有证书,用 http */
  APPS_URL_SCHEME: z.enum(["http", "https"]).default("https"),
  /**
   * 健康检查经由的统一入口(Traefik),按应用域名设置 Host 请求头访问。
   * 只在 FERRY_PLATFORM=dokploy 时使用;假平台下健康检查也是假的
   */
  HEALTHCHECK_GATEWAY: z.string().default("http://127.0.0.1:80"),
  /**
   * 同一台机器上 Traefik 的 https 入口端口。https 应用的 http 路由只做跳转,健康检查和自检要改走这个端口
   */
  HEALTHCHECK_TLS_PORT: z.coerce.number().int().min(1).max(65535).default(443),
  /** 部署完成后等应用变健康的最长时间 */
  HEALTHCHECK_TIMEOUT_SECONDS: z.coerce.number().int().default(90),
  /**
   * 浏览器和 agent 访问本服务用的完整地址,上传地址、控制台地址都按它拼。
   * 只在本机监听(HOST 是 127.0.0.1 等)时可以不设,默认 http://127.0.0.1:<PORT>;
   * 否则必须设置,不然交给 agent 的上传地址是别的机器访问不到的 127.0.0.1
   */
  PUBLIC_URL: httpUrl("PUBLIC_URL"),
  /**
   * 只给 agent 用的上传地址前缀,不设时同 PUBLIC_URL。agent 和浏览器访问 Ferry 的地址不一样时才需要,
   * 比如 agent 跑在 Docker 容器里(http://host.docker.internal:18081),而浏览器用 http://127.0.0.1:18081。
   * 不要为此去改 PUBLIC_URL:登录允许的来源、打开应用时的登录跳转都按 PUBLIC_URL 走
   */
  AGENT_URL: httpUrl("AGENT_URL"),
  /** 代码包的保存目录 */
  ARCHIVE_DIR: z.string().default("./data/archives"),
  /** 单个代码包大小上限(MB):已排除 node_modules 和 .git 的源码包通常不足 1MB,默认 25MB 防止并发大包占满控制面内存 */
  MAX_ARCHIVE_MB: z.coerce.number().int().positive().default(25),
  /** 上传后超过这个时间还没发布的代码包,会在该应用下次发布结束时清理 */
  ARCHIVE_GRACE_HOURS: z.coerce.number().default(24),
  /** 每个数据库在服务器上保留最近几份迁移前备份 */
  BACKUP_KEEP: z.coerce.number().int().min(1).default(5),
  /** 每天的定时备份保留几天(任务 2.16);更早的清掉,但每个应用至少留最新一份 */
  DAILY_BACKUP_KEEP_DAYS: z.coerce.number().int().min(1).default(14),
  /** 备份目录所在磁盘的剩余空间低于这个数(GB)时,定时备份跳过这一轮并告警 */
  BACKUP_MIN_FREE_GB: z.coerce.number().min(0).default(5),
  /** 线上应用打不开超过几分钟还没恢复,告警平台管理员(任务 5.1);负责人在确认打不开时就会收到通知 */
  APP_DOWN_ALERT_MINUTES: z.coerce.number().positive().default(30),
  /**
   * 每个应用保留最近几个上线版本的镜像,回滚时直接切换、不重新构建(任务 5.3)。大于 0 时 Ferry 会关掉 Dokploy 的
   * 每晚清理(它会删掉所有没在运行的镜像),改由自己清理。0 表示不留镜像,也不动 Dokploy 的设置
   */
  APP_IMAGE_KEEP: z.coerce.number().int().min(0).default(3),
  /** 上传地址的有效期 */
  UPLOAD_TTL_MINUTES: z.coerce.number().int().default(15),
  MAX_APPS_PER_USER: z.coerce.number().int().default(5),
  /**
   * 每个应用的资源上限(任务 2.8):CPU 核数(可以是小数)和内存(MB)。设为 0 表示不限制。
   * 超出内存上限的应用会被杀掉重启,不会拖垮同一台服务器上的其他应用和 Ferry
   */
  APP_CPU_LIMIT: z.coerce.number().min(0).default(1),
  APP_MEMORY_LIMIT_MB: z.coerce.number().int().min(0).default(512),
  /** 每个应用的数据库的资源上限,含义同上 */
  DB_CPU_LIMIT: z.coerce.number().min(0).default(1),
  DB_MEMORY_LIMIT_MB: z.coerce.number().int().min(0).default(512),
  /** 同一应用连续可修复失败达到这个次数后,不再让 agent 重试 */
  MAX_FIX_ATTEMPTS: z.coerce.number().int().default(3),
  /**
   * 发布前的密钥扫描(任务 3.1)。gitleaks:用 gitleaks 扫描代码包,启动时找不到 gitleaks 会直接退出;
   * off:不扫描,只用于没装 gitleaks 的临时试用
   */
  SECRET_SCAN: z.enum(["gitleaks", "off"]).default("gitleaks"),
  /** gitleaks 可执行文件,默认在 PATH 里找(macOS 上 brew install gitleaks) */
  GITLEAKS_PATH: z.string().default("gitleaks"),
  /**
   * 加密应用密钥(控制台上给应用配置的第三方 API key 等,任务 3.8)用的密钥,至少 32 个字符,
   * 生成:openssl rand -hex 32。用数据库时不设置就不能保存密钥;改了之后已保存的密钥都无法解密(要重新填写)。
   * 只用内存存储时可以不设置,每次启动随机生成
   */
  SECRETS_KEY: z.string().min(32).optional(),
  /** fake:全部用内存假实现,本地开发用;dokploy:对接真实 Dokploy */
  FERRY_PLATFORM: z.enum(["fake", "dokploy"]).default("fake"),
  DOKPLOY_URL: z.string().optional(),
  DOKPLOY_API_KEY: z.string().optional(),
  /**
   * 同一类可以合并的告警(部署平台或 Ferry 出错导致发布失败)多久内只发一次。
   * 发布连续失败、备份失败每次都发,不受它影响
   */
  ALERT_COOLDOWN_MINUTES: z.coerce.number().positive().default(30),
  /**
   * 固定的平台管理员(用户 ID,逗号分隔):始终是管理员,控制台上不能取消。可以不设,管理员都在控制台上设置;
   * 第一个管理员用 pnpm set-password <手机号> --name <姓名> 建。管理员可以管理全部应用、人员和部门,并接收告警
   */
  ADMIN_USERS: z.string().default(""),
  /**
   * true 时,没有带任何凭据的请求可以用 x-ferry-user 请求头自称是谁。只能用于本地开发,默认关闭
   */
  DEV_AUTH: z.enum(["true", "false"]).default("false"),
  /**
   * 通知(给负责人的通知、给管理员的告警)总会存进数据库,在控制台里看(站内通知)。
   * log:另外写一份进服务日志
   */
  NOTIFY_VIA: z.enum(["log"]).optional(),
  /**
   * 钉钉通讯录同步(任务 3.9):钉钉开发者后台企业内部应用的 Client ID(原 AppKey)和 Client Secret(原 AppSecret)。
   * 两个都设了才开启;应用要有“通讯录部门信息读权限”“通讯录部门成员读权限”和“企业员工手机号信息”权限。
   * 不设时人员和部门全部在控制台维护
   */
  DINGTALK_APP_KEY: z.string().optional(),
  DINGTALK_APP_SECRET: z.string().optional(),
  /** 发钉钉工作通知用的应用 AgentId(只在用上面两个环境变量里的凭据时;在控制台保存了凭据就在“钉钉”页填) */
  DINGTALK_AGENT_ID: z.string().regex(/^\d{1,20}$/, "DINGTALK_AGENT_ID 是一串数字").optional(),
  /** 多久同步一次(分钟) */
  DINGTALK_SYNC_MINUTES: z.coerce.number().int().min(5).default(60),
  /** 钉钉旧版服务端接口的地址,只在测试时换成本地的假钉钉 */
  DINGTALK_API_URL: z.string().default("https://oapi.dingtalk.com"),
  /** 取钉钉 accessToken 的地址,只在测试时换 */
  DINGTALK_TOKEN_URL: z.string().default("https://api.dingtalk.com/v1.0/oauth2/accessToken"),
  /** 登录有效期 */
  SESSION_DAYS: z.coerce.number().positive().default(7),
  /**
   * 允许用登录 cookie 发起修改请求的来源(Ferry 自己的页面),逗号分隔。
   * PUBLIC_URL 的来源总是允许;本地用控制台开发服务器时加上 http://localhost:5173
   */
  ALLOWED_ORIGINS: z.string().default(""),
  /**
   * 1:只在本机监听时也进入未初始化模式(只开放设置向导),用于在本机开发设置向导。要配合 DATABASE_URL。
   * 不设时,本机监听算作已初始化,见 setup/instance.ts
   */
  SETUP_DEV: z.enum(["0", "1"]).default("0"),
  /**
   * 未初始化时设置码写在这个文件里(chmod 600),不打进日志。安装命令从这里读出来显示给人;完成初始化后删除。
   * 部署时放在数据卷上,容器重建后还在
   */
  SETUP_CODE_FILE: z.string().default("./data/state/setup-code"),
  /** 当前运行版本(构建镜像时注入,本地开发为 dev) */
  FERRY_VERSION: z.string().default("dev"),
  /** 当前构建对应的 git 提交哈希(构建镜像时注入) */
  FERRY_COMMIT: z.string().optional(),
  /** 是否允许检查远端新版本;纯离线内网可设为 false 关闭所有版本检查外联 */
  UPDATE_CHECK_ENABLED: z.enum(["true", "false"]).default("true"),
  /** 版本检查目标 GitHub 仓库(owner/repo) */
  UPDATE_CHECK_REPO: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).default("tonycc/ferry"),
  /** GitHub API 根地址,可在测试或企业代理环境替换 */
  UPDATE_CHECK_API_URL: z.string().default("https://api.github.com"),
  /** 升级命令使用的默认镜像仓库前缀,默认 ghcr.io/<UPDATE_CHECK_REPO> */
  FERRY_IMAGE_REPO: z.string().optional(),
});
// PUBLIC_URL 什么时候必须设:要看是否已完成设置向导(数据库里的配置),在 setup/instance.ts 的 checkInstance 里检查

/** 只接受本机连接的监听地址 */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/^::ffff:/, "");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = envSchema.parse(env);
  if (!!config.DINGTALK_APP_KEY?.trim() !== !!config.DINGTALK_APP_SECRET?.trim()) {
    throw new Error("DINGTALK_APP_KEY 和 DINGTALK_APP_SECRET 要么都设,要么都不设");
  }
  return config;
}
