import { createHash, randomBytes, randomUUID } from "node:crypto";
import { manifestSchema, parseManifest, type Manifest } from "@ferry/manifest";
import type { Adapters, Directory } from "./adapters/types";
import { canAccess } from "./authz/decide";
import { UserError } from "./errors";
import type { User, WebUser } from "./identity";
import type { Engine } from "./workflow/engine";
import type { TemplateFile, TemplateLibrary, TemplateSummary } from "./templates";
import { pruneAppImages, pruneArchives } from "./workflow/retention";
import { checkArchiveEntries, checkArchiveLayout, hasCustomZipDockerfile, readZipFile, replaceZipDockerfile, zipEntryNames } from "./zip";
import {
  audienceKey,
  confirmationAuditDetail,
  openConfirmation,
  snapshotOf,
  staleReason,
  widens,
  type ConfirmationChange,
  type ConfirmationRecord,
  type ConfirmationResult,
  type VersionRef,
} from "./workflow/confirmation";
import { isTerminal, type ReleaseState } from "./workflow/states";
import type { AppRecord, AppVisibility, Audience, ExpectedApp, ReleaseError, ReleaseRecord, Store, StoreMutation, UploadTicket } from "./workflow/store";
import { MAX_SECRETS_PER_APP, validateSecretName, validateSecretValue, type SecretBox } from "./secrets";
import { memoryAuditLog, type AuditLog } from "./audit/log";
import type { AccessLog } from "./access/log";
import type { Alerts } from "./alerts";
import type { AppStorage } from "./storage/app-storage";
import type { Outage } from "./monitor/store";
import type { AuditAction } from "./audit/store";

export interface ServiceConfig {
  /** 应用地址的协议,默认 https */
  appsUrlScheme?: "http" | "https";
  appsDomain: string;
  maxAppsPerUser: number;
  /** agent 访问本服务用的地址 */
  publicUrl: string;
  /** agent 上传代码包用的地址前缀;不传时同 publicUrl(只有 agent 和浏览器访问 Ferry 的地址不同时才需要) */
  agentUrl?: string;
  uploadTtlMs: number;
  /** 上传后多久还没发布的代码包可以清理,默认 24 小时 */
  archiveGraceMs?: number;
  /** 每个应用保留最近几个上线版本的镜像,默认 3;0 表示不管镜像(平台也不会留) */
  imageKeep?: number;
  /** 应用模板。设置后发布时检查 app.yaml 的 template 是否存在 */
  templates?: TemplateLibrary;
  /** 加密应用密钥用;不传时不能保存密钥 */
  secretBox?: SecretBox;
  /** 审计日志;不传时记在内存里(只有测试可以不传) */
  audit?: AuditLog;
  /** 访问记录(任务 2.14):管理页显示最近访问时间,删除应用时丢掉它还没写库的记录 */
  access?: Pick<AccessLog, "lastAccess" | "forget">;
  /** 给平台管理员的告警(应用改为全公司可见时用);不传时不告警 */
  alerts?: Pick<Alerts, "send">;
  /** 应用文件空间(任务 5.11):删除应用时清掉它的上限和用量记录 */
  storage?: Pick<AppStorage, "forget">;
  /** 线上应用监控(任务 5.1):应用当前的故障;不传时不显示 */
  outageOf?: (appName: string) => Outage | undefined;
  now?: () => Date;
}

/** 控制台上显示的密钥:只有名称和更新时间,值保存后不再返回 */
export interface SecretView {
  name: string;
  updatedAt: string;
}

export interface PreparedUpload {
  name: string;
  /** 应用发布后的访问地址 */
  url: string;
  /** 这次上传对应的代码包版本,发布时要用 */
  version: string;
  /** 一次性上传地址:用 HTTP PUT 把 zip 传到这里 */
  uploadUrl: string;
  uploadExpiresAt: string;
}

export interface ReleaseView {
  releaseId: string;
  /** publish:发布新版本;rollback:回滚 */
  kind: "publish" | "rollback";
  app: string;
  state: ReleaseState;
  /** 发布流程是否已结束(成功或失败) */
  done: boolean;
  url?: string;
  error?: ReleaseError;
  /** 写给 agent 的下一步指引 */
  nextAction: string;
  /** 发布时需要 agent 知道、但不影响发布的情况(如 app.yaml 的可见范围被忽略) */
  notice?: string;
  /** 首次上线、app.yaml 的可见范围比“仅自己”大时生成的确认单 */
  confirmation?: ConfirmationView;
}

/**
 * 确认单的状态。pending 等负责人确认;executing 已确认、正在执行;done、failed 执行的结果;
 * rejected 已拒绝;expired 过期没处理;invalid 发起后应用变了,作废
 */
export type ConfirmationStatus = ConfirmationRecord["state"] | "expired" | "invalid";

/** 一张确认单(任务 3.13)。agent 和确认页看到的一样 */
export interface ConfirmationView {
  confirmationId: string;
  app: string;
  /** 要做的操作,以及改前改后的值(下线没有) */
  operation: ConfirmationChange["operation"];
  from?: unknown;
  to?: unknown;
  /** 发起的 agent:令牌或浏览器授权的名称 */
  agent?: string;
  status: ConfirmationStatus;
  /** 负责人确认用的网页 */
  confirmUrl: string;
  createdAt: string;
  expiresAt: string;
  /** 作废或执行失败的原因 */
  reason?: string;
  /** 回滚确认后的发布单 */
  releaseId?: string;
  /** 写给 agent 的下一步指引 */
  nextAction: string;
}

/** agent 发起需要确认的操作时返回:应用还没有任何变化 */
export interface NeedsConfirmation extends ConfirmationView {
  needsConfirmation: true;
}

export interface AppView {
  name: string;
  url: string;
  visibility: string;
  live: boolean;
  /** 已被管理员停用 */
  disabled: boolean;
  /** 已被负责人下线,数据保留,重新发布即恢复 */
  unpublished: boolean;
  disabledReason?: string;
  /** 线上应用监控确认它现在打不开;正常时没有这一项 */
  outage?: { since: string; reason: string };
}

/** 控制台“我的应用”里的一项:自己负责的,或下级员工负责的(自己是他的部门负责人) */
export interface MyAppView extends AppView {
  ownerId: string;
  /** 负责人姓名;已不在组织架构里时为 ownerId */
  ownerName: string;
  /**
   * true:自己负责的应用,全部操作都能做。
   * false:下级员工的应用,只能查看、调整可见范围;发布、回滚、下线、日志、密钥只有负责人本人能操作
   */
  isOwner: boolean;
  /**
   * 当前用户和这个应用的关系:owner 负责人本人;manager 负责人的上级(部门负责人);
   * admin 平台管理员(不是负责人也不是上级)。manager 和 admin 都只能查看、调整可见范围
   */
  viewerRole: "owner" | "manager" | "admin";
}

/** 控制台“可用应用”里的一项:当前用户能打开的在线应用(按可见范围判断,和登录网关一致) */
export interface AccessibleAppView {
  name: string;
  url: string;
  /** 负责人姓名;已不在组织架构里时为负责人 ID */
  ownerName: string;
  /** 负责人当前所属部门的名称 */
  ownerDepartments: string[];
  isOwner: boolean;
}

/** 指定范围的名单,带上名称(控制台显示用);已不在组织架构里的部门、人员显示 ID */
export interface AudienceView {
  departments: { id: string; name: string; includeSub: boolean }[];
  users: { id: string; name: string; active: boolean }[];
}

/** 控制台的应用详情 */
export interface AppDetailView extends MyAppView {
  /** 指定范围的名单。visibility 不是 custom 时也可能有(以前设过),用来在控制台上预先填好 */
  audience?: AudienceView;
  /** 为 true 时可见范围以控制台为准,发布时不再用 app.yaml 里的值 */
  visibilityPinned: boolean;
  createdAt: string;
  /** 最近一次发布用的清单里的设置;没发布过时没有 */
  port?: number;
  healthcheck?: string;
  database?: "none" | "postgres";
  /** 发布历史,最新的在前,最多 50 条。日志不在这里,用 releaseId 查单次发布 */
  releases: ReleaseSummary[];
}

export interface ReleaseSummary {
  releaseId: string;
  kind: "publish" | "rollback";
  state: ReleaseState;
  done: boolean;
  version: string;
  /** 这个版本正是线上运行的版本 */
  live: boolean;
  createdAt: string;
  /** 结束时间;进行中为空 */
  finishedAt?: string;
  error?: { stage: ReleaseState; type: string; message: string; hint?: string };
  /** 发起这次发布或回滚的人。转交过的应用里,较早的记录是前任负责人发起的 */
  initiatorId: string;
  /** 发起人姓名;已不在组织架构里时为 ID */
  initiatorName: string;
}

/** 回滚时返回:发起的回滚发布单,以及从哪个版本回到哪个版本(用上线时间让用户分辨) */
export interface RollbackView extends ReleaseView {
  from: VersionRef;
  to: VersionRef;
}

/** 管理员查看的一条审计记录 */
export interface AuditEventView {
  id: number;
  at: string;
  /** 为空表示 Ferry 自己(如发布结束) */
  actorId?: string;
  /** 操作当时的姓名 */
  actorName?: string;
  action: AuditAction;
  appName?: string;
  /** 应用当时的负责人 */
  appOwnerId?: string;
  /** 负责人现在的姓名;已不在组织架构里时没有 */
  appOwnerName?: string;
  detail: Record<string, unknown>;
}

export interface AuditPage {
  events: AuditEventView[];
  /** 还有更早的记录时,用它作为下一页的 before */
  nextBefore?: number;
}

export interface AdminAppView extends AppView {
  ownerId: string;
  /** 负责人姓名;已不在组织架构里时为 ownerId */
  ownerName: string;
  /** 负责人在职;已离职的负责人的应用要由管理员转交 */
  ownerActive: boolean;
  /** 负责人当前所属的部门 ID,来自组织架构 */
  departments: string[];
  /** 对应的部门名称;查不到名称的部门显示 ID */
  departmentNames: string[];
  createdAt: string;
  /** 负责人下线的时间;管理员据此决定要不要删除 */
  unpublishedAt?: string;
  disabledReason?: string;
  /** 最近一次有登录用户访问的时间;没有记录(从记录访问的版本起没人访问过)时没有这一项 */
  lastAccessedAt?: string;
}

/** 转交弹窗用:现负责人和可以转给的人 */
export interface TransferCandidates {
  owner: { id: string; name: string; active: boolean; departmentIds: string[]; departmentNames: string[] };
  /** 应用在线(没有下线):转交时要检查新负责人的名额 */
  online: boolean;
  /** 每人最多几个在线的应用 */
  maxAppsPerUser: number;
  /** 在职的人,不含现负责人 */
  candidates: { id: string; name: string; departmentIds: string[]; departmentNames: string[]; quotaFull: boolean }[];
}

/** 转交结果 */
export interface TransferResult {
  name: string;
  ownerId: string;
  ownerName: string;
}

/** 可以下载的代码包:在线版本,已下线的应用是最后一次上线的版本 */
export interface ArchiveDownload {
  name: string;
  version: string;
  /** 这个版本上线的时间和发起人 */
  publishedAt: string;
  publishedBy: string;
  zip: Buffer;
}

/** 给 agent 的下载地址(download_app) */
export interface PreparedDownload {
  name: string;
  version: string;
  publishedAt: string;
  publishedBy: string;
  bytes: number;
  /** 一次性下载地址:用 HTTP GET 下载 zip,用过或过期后失效 */
  downloadUrl: string;
  downloadExpiresAt: string;
}

/** 下载地址的有效期 */
const DOWNLOAD_TTL_MS = 10 * 60_000;
/** 同一个人同一个应用最多同时有几个没用过的下载地址;再签发时作废最早的 */
const MAX_DOWNLOADS_PER_APP = 3;
/** 内存里最多保留多少个没用过的下载地址;超出时作废最早的 */
const MAX_DOWNLOADS = 1000;

/** Ferry 地址对应的网页控制台地址。MCP 说明和密钥扫描提示都用它算,保证两处一致 */
export function consoleUrlOf(publicUrl: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/console`;
}

/** REST 和 MCP 共用的业务入口 */
export class PublisherService {
  private readonly running = new Map<string, Promise<unknown>>();
  /** 正在执行下线(调用部署平台删应用/停数据库期间)的应用,防止下线中途被并发重新发布或重复下线 */
  private readonly unpublishing = new Set<string>();
  /** 正在执行管理员删除的应用,防止两个管理员并发删除同一应用(负责人侧由数据库的停用标记拦截) */
  private readonly deleting = new Set<string>();
  /** 正在转交的应用:和下线、管理员删除互斥,免得新负责人接手一个同时被下线或删除的应用 */
  private readonly transferring = new Set<string>();
  /**
   * 给 agent 的一次性下载地址(令牌的哈希 → 下载谁的哪个应用)。只放在内存里:Ferry 是单实例,
   * 地址十分钟就过期,重启后失效也只需要 agent 再调用一次 download_app
   */
  private readonly downloads = new Map<string, { appName: string; ownerId: string; expiresAt: number }>();
  private readonly audit: AuditLog;

  /**
   * 登录网关路由与健康检查路径的内存缓存(/authz 热路径 100% 读内存,不再每次请求查库):
   * - 首次访问时批量载入全部应用(连不存在的域名探测也能直接 O(1) 返回 404,不穿透数据库);
   * - 任何经 Store 写入的应用/发布单变更(含 Engine 后台步骤与测试直接写 Store)都会把对应条目打脏,下次访问按单行刷新。
   */
  private appsHydrated = false;
  private hydratingApps?: Promise<void>;
  private appMutationGen = 0;
  private readonly refreshingHosts = new Map<string, Promise<void>>();
  private readonly appsByHost = new Map<string, AppRecord>();
  private readonly hostByApp = new Map<string, string>();
  private readonly dirtyApps = new Set<string>();
  private readonly dirtyHosts = new Set<string>();
  private readonly healthchecks = new Map<string, readonly string[]>();
  private readonly releaseGen = new Map<string, number>();

  constructor(
    private readonly store: Store,
    private readonly engine: Engine,
    private readonly adapters: Adapters,
    private readonly config: ServiceConfig,
  ) {
    this.audit = config.audit ?? memoryAuditLog();
    this.store.subscribe?.((mutation) => this.onStoreMutation(mutation));
  }

  private onStoreMutation(mutation: StoreMutation): void {
    if (mutation.kind === "app") {
      this.appMutationGen++;
      const host = (mutation.host ?? this.hostByApp.get(mutation.appName))?.toLowerCase();
      if (host) {
        this.dirtyApps.add(mutation.appName);
        this.dirtyHosts.add(host);
      } else if (this.appsHydrated && this.hostByApp.has(mutation.appName)) {
        this.appsHydrated = false;
      }
      return;
    }
    this.healthchecks.delete(mutation.appName);
    this.releaseGen.set(mutation.appName, (this.releaseGen.get(mutation.appName) ?? 0) + 1);
  }

  private assertNotUnpublishing(appName: string): void {
    if (this.unpublishing.has(appName)) {
      throw new UserError("conflict", `应用 ${appName} 正在下线中,请等下线完成后再操作`);
    }
  }

  /** 网页控制台的地址(给 agent 的说明里用,agent 自己不知道) */
  consoleUrl(): string {
    return consoleUrlOf(this.config.publicUrl);
  }

  /**
   * 占用应用名(已是自己的应用则复用),并签发一个一次性的代码包上传地址。
   * 每次发布前都要调用一次:agent 把代码包传到返回的地址,再用返回的 version 调用 publish。
   */
  async prepareApp(user: User, name: string): Promise<PreparedUpload> {
    const parsed = manifestSchema.shape.name.safeParse(name);
    if (!parsed.success) {
      throw new UserError("invalid_input", `应用名不合法: ${parsed.error.issues[0]?.message ?? ""}`);
    }
    this.assertNotUnpublishing(name);

    const candidate: AppRecord = {
      name,
      ownerId: user.id,
      visibility: "self",
      host: `${name}.${this.config.appsDomain.toLowerCase()}`,
      platform: {},
      createdAt: new Date(),
    };
    const slot = await this.store.prepareAppSlot(candidate, this.config.maxAppsPerUser);
    if (!slot.ok) {
      if (slot.reason === "conflict") throw new UserError("conflict", `应用名 ${name} 已被其他人使用,请换一个名字`);
      if (slot.reason === "disabled") throw new UserError("forbidden", `应用 ${name} 已被管理员停用,不能发布。请联系平台管理员`);
      throw new UserError("quota_exceeded", `每人最多 ${this.config.maxAppsPerUser} 个在线的应用,请先下线不用的应用`);
    }
    const { app } = slot;
    if (slot.created) await this.audit.record(user.id, "app.create", app);

    // 令牌只在这里返回一次,库里只存它的哈希
    const token = randomBytes(32).toString("hex");
    const ticket: UploadTicket = {
      tokenHash: hashToken(token),
      appName: name,
      ownerId: user.id,
      version: randomUUID(),
      expiresAt: new Date(Date.now() + this.config.uploadTtlMs),
    };
    await this.store.saveUpload(ticket);
    return {
      name,
      url: this.appUrl(app.host),
      version: ticket.version,
      uploadUrl: `${this.config.agentUrl ?? this.config.publicUrl}/uploads/${token}`,
      uploadExpiresAt: ticket.expiresAt.toISOString(),
    };
  }

  /** 接收代码包。上传地址里的令牌就是凭据:只能用一次,过期作废 */
  async receiveUpload(
    token: string,
    zip: Buffer,
  ): Promise<{ app: string; version: string; bytes: number; notice?: string }> {
    const ticket = await this.store.getUploadByTokenHash(hashToken(token));
    if (!ticket) throw new UserError("not_found", "上传地址无效");
    if (ticket.receivedAt) throw new UserError("conflict", "这个上传地址已经用过了,请重新调用 prepare_app");
    if (ticket.expiresAt.getTime() <= Date.now()) {
      throw new UserError("forbidden", "上传地址已过期,请重新调用 prepare_app");
    }
    const names = isZip(zip) ? zipEntryNames(zip) : undefined;
    if (!names) throw new UserError("invalid_input", "上传的内容不是 zip 文件");
    // 检查不通过时上传地址还能再用
    const entryProblem = checkArchiveEntries(zip);
    if (entryProblem) throw new UserError("invalid_input", entryProblem);
    const layoutProblem = checkArchiveLayout(names);
    if (layoutProblem) throw new UserError("invalid_input", layoutProblem);
    // 发布只认代码包里的 app.yaml:在这里读出并校验,写错了在上传时就报出来,并随凭据记下供发布使用
    const manifest = await this.manifestOf(zip, ticket.appName);

    // 平台强制托管 Dockerfile:剥离上传包里的任何根目录 Dockerfile 变体,注入平台对应模板的受信任 Dockerfile
    let archiveZip = zip;
    let notice: string | undefined;
    if (this.config.templates) {
      const templateDockerfile = await this.config.templates.dockerfile(manifest.template);
      if (!templateDockerfile) throw new Error(`找不到模板 ${manifest.template} 的托管 Dockerfile`);
      const retired = await this.config.templates.retiredDockerfiles(manifest.template);
      if (hasCustomZipDockerfile(zip, [templateDockerfile, ...retired])) {
        notice =
          `代码包里的 Dockerfile 与模板 ${manifest.template} 不一致,已忽略并替换为平台托管的模板 Dockerfile:` +
          "构建配置由平台统一托管,不支持自定义修改";
      }
      const rewritten = replaceZipDockerfile(zip, templateDockerfile);
      if (!rewritten) {
        throw new UserError(
          "invalid_input",
          "代码包压缩格式不支持(可能已损坏、加密或使用了不常见的压缩方式)。请用 zip 命令或系统自带的压缩工具重新打包上传",
        );
      }
      archiveZip = rewritten;
    }

    // 先原子地占用凭据再保存代码包:并发的两次上传只有一次能成功,不会互相覆盖代码包
    if (!(await this.store.claimUpload(ticket.tokenHash, new Date(), manifest))) {
      throw new UserError("conflict", "这个上传地址已经用过了,请重新调用 prepare_app");
    }
    try {
      await this.adapters.archives.save(ticket.appName, ticket.version, archiveZip);
    } catch (err) {
      // 代码包没存下来:把凭据恢复成未使用,同一个地址可以重新上传
      await this.store.saveUpload({ ...ticket, receivedAt: undefined, manifest: undefined });
      throw err;
    }
    return { app: ticket.appName, version: ticket.version, bytes: archiveZip.length, ...(notice ? { notice } : {}) };
  }

  /** 读出并校验代码包根目录的 app.yaml;有问题时抛出写给 agent 的修复说明 */
  private async manifestOf(zip: Buffer, appName: string): Promise<Manifest> {
    const text = readZipFile(zip, "app.yaml");
    if (!text) {
      throw new UserError(
        "invalid_input",
        "读不出代码包根目录的 app.yaml(文件可能过大、已损坏、加密或用了不常见的压缩方式)。请用 zip 命令或系统自带的压缩工具重新打包上传",
      );
    }
    const parsed = parseManifest(text.toString("utf8"));
    if (!parsed.ok) throw new UserError("invalid_input", `app.yaml 有问题:\n${parsed.errors.join("\n")}\n改好后重新打包上传`);
    const { manifest } = parsed;
    if (manifest.name !== appName) {
      throw new UserError(
        "invalid_input",
        `app.yaml 有问题:\nname: 是 ${manifest.name},但调用 prepare_app 时用的应用名是 ${appName}。把两者改成一致后重新打包上传`,
      );
    }
    await this.checkTemplate(manifest);
    return manifest;
  }

  private async checkTemplate(manifest: Manifest): Promise<void> {
    if (!this.config.templates) return;
    const templates = await this.config.templates.names();
    if (!templates.includes(manifest.template)) {
      throw new UserError(
        "invalid_input",
        `app.yaml 有问题:\ntemplate: 没有模板 ${manifest.template},可用的模板:${templates.join("、")}。改好后重新打包上传`,
      );
    }
  }

  async listTemplates(): Promise<TemplateSummary[]> {
    return this.config.templates ? this.config.templates.list() : [];
  }

  async getTemplate(name: string): Promise<TemplateFile[]> {
    const files = await this.config.templates?.get(name);
    if (!files) {
      const names = (await this.config.templates?.names()) ?? [];
      throw new UserError("not_found", `没有模板 ${name},可用的模板:${names.join("、") || "无"}`);
    }
    return files;
  }

  /**
   * 发布已上传的代码包。清单只取代码包根目录的 app.yaml,不另外传,免得两份不一致。
   */
  async publish(user: User, input: { name: string; version: string }): Promise<ReleaseView> {
    this.assertNotUnpublishing(input.name);
    const initialApp = await this.store.getApp(input.name);
    if (!initialApp) throw new UserError("not_found", `应用 ${input.name} 还没有创建,请先调用 prepare_app`);
    if (initialApp.ownerId !== user.id) throw new UserError("forbidden", `你不是应用 ${input.name} 的负责人`);
    if (initialApp.disabled) {
      throw new UserError("forbidden", `应用 ${initialApp.name} 已被管理员停用,不能发布。请联系平台管理员`);
    }

    const upload = await this.store.getUpload(initialApp.name, input.version);
    if (!upload?.receivedAt) {
      throw new UserError(
        "invalid_input",
        `应用 ${initialApp.name} 还没有收到 version 为 ${input.version} 的代码包。请先把 zip 上传到 prepare_app 返回的 uploadUrl,` +
          "并确认 name 和调用 prepare_app 时用的应用名一致",
      );
    }
    const archived = (await this.adapters.archives.list(initialApp.name)).some((a) => a.version === input.version);
    if (!archived) {
      throw new UserError(
        "invalid_input",
        `version 为 ${input.version} 的代码包已失效(上传后太久没有发布,已被清理)。请重新调用 prepare_app、上传,再用新的 version 发布`,
      );
    }
    let manifest = upload.manifest;
    if (manifest) {
      await this.checkTemplate(manifest);
    } else {
      // 记录清单之前收到的代码包:从代码包里读
      const zip = await this.adapters.archives.read(initialApp.name, input.version);
      if (!zip) throw new UserError("invalid_input", `version 为 ${input.version} 的代码包已失效,请重新调用 prepare_app 并上传`);
      manifest = await this.manifestOf(zip, initialApp.name);
    }

    this.assertNotUnpublishing(input.name);
    const release: ReleaseRecord = {
      id: randomUUID(),
      kind: "publish",
      appName: initialApp.name,
      ownerId: user.id,
      ...(user.agent !== undefined ? { agent: user.agent } : {}),
      version: input.version,
      manifest,
      state: "PENDING",
      history: [{ state: "PENDING", at: new Date() }],
      createdAt: new Date(),
    };
    const started = await this.store.startRelease(release, { maxActiveByOwner: this.config.maxAppsPerUser });
    if (!started.ok) {
      if (started.reason === "not_found") throw new UserError("not_found", `应用 ${input.name} 还没有创建,请先调用 prepare_app`);
      if (started.reason === "forbidden_owner") throw new UserError("forbidden", `你不是应用 ${input.name} 的负责人`);
      if (started.reason === "disabled") {
        throw new UserError("forbidden", `应用 ${input.name} 已被管理员停用,不能发布。请联系平台管理员`);
      }
      if (started.reason === "quota_exceeded") {
        throw new UserError("quota_exceeded", `每人最多 ${this.config.maxAppsPerUser} 个在线的应用,请先下线不用的应用`);
      }
      throw new UserError("conflict", `应用 ${input.name} 有一次发布还在进行中,请等它结束`);
    }
    const { app, revived } = started;
    await this.audit.record(user.id, "app.publish", app, {
      releaseId: release.id,
      version: release.version,
      ...(revived ? { revived: true } : {}),
    });
    this.schedule(release.id);
    const view = toView(release);
    if (app.visibility === "custom" && manifest.visibility !== "self") {
      view.notice =
        `app.yaml 里的 visibility(${manifest.visibility})已忽略:这个应用在控制台上设成了“指定范围”(只给选中的部门和人员看),` +
        "app.yaml 表达不了。可以把 app.yaml 的 visibility 改回 self;用户要改可见范围时请他到 Ferry 控制台的应用详情页修改";
    } else if (app.visibilityPinned && app.visibility !== "custom" && manifest.visibility !== app.visibility) {
      view.notice =
        `app.yaml 里的 visibility(${manifest.visibility})和应用当前的可见范围(${app.visibility})不同,已忽略:` +
        `应用上线后可见范围以控制台为准。请把 app.yaml 的 visibility 改成 ${app.visibility};` +
        "用户要改可见范围时用 set_visibility";
    } else if (!app.visibilityPinned && manifest.visibility !== "self") {
      view.notice =
        `第一次上线先只有用户自己能打开,app.yaml 里的 visibility(${manifest.visibility})要用户确认后才生效:` +
        "上线后 get_publish_status 会返回确认链接";
    }
    return view;
  }

  async status(user: User, releaseId: string): Promise<ReleaseView> {
    const release = await this.store.getRelease(releaseId);
    if (!release || release.ownerId !== user.id) throw new UserError("not_found", "发布单不存在");
    const view = toView(release);
    const record = release.state === "LIVE" ? await this.store.getConfirmationByRelease(release.id) : undefined;
    if (record) {
      view.confirmation = await this.confirmationView(record);
      const app = await this.store.getApp(release.appName);
      view.nextAction += firstLiveNextAction(view.confirmation, app?.visibility);
    }
    return view;
  }

  /** 负责人本人或他的上级(部门负责人)可以查看 */
  /** allowAdmin:平台管理员也能看(只在控制台网页上,个人令牌不行) */
  async appDetail(user: User, appName: string, options: { allowAdmin?: boolean } = {}): Promise<AppDetailView> {
    const app = await this.viewableApp(user, appName, options.allowAdmin);
    // 只取最新 50 条摘要(已剥离 error.logs 大字段,从新到旧排列)
    const releases = await this.store.listReleaseSummaries(app.name, 50);
    const latest = releases[0]?.manifest;
    return {
      ...(await this.toMyAppView(user, app)),
      visibilityPinned: app.visibilityPinned ?? false,
      ...(app.audience ? { audience: await this.audienceView(app.audience) } : {}),
      createdAt: app.createdAt.toISOString(),
      port: latest?.port,
      healthcheck: latest?.healthcheck,
      database: latest?.database,
      releases: await Promise.all(releases.map(async (r) => ({
        releaseId: r.id,
        kind: r.kind,
        state: r.state,
        done: isTerminal(r.state),
        version: r.version,
        live: !app.unpublishedAt && r.version === app.liveVersion && r.state === "LIVE",
        createdAt: r.createdAt.toISOString(),
        finishedAt: isTerminal(r.state) ? r.history.at(-1)?.at.toISOString() : undefined,
        error: r.error && { stage: r.error.stage, type: r.error.type, message: r.error.message, hint: r.error.hint },
        initiatorId: r.ownerId,
        initiatorName: await this.nameOf(r.ownerId),
      }))),
    };
  }

  /**
   * 负责人(allowManager 时也可以是他的上级,即部门负责人,或平台管理员)修改可见范围,立即生效(网关每个请求都按它判断);
   * 之后发布时不再用 app.yaml 里的值。上级或管理员改的时候通知负责人。
   * agent 缩小可见范围直接生效,扩大时只生成确认单
   */
  async setVisibility(user: WebUser, appName: string, visibility: AppVisibility, options?: VisibilityOptions): Promise<MyAppView>;
  async setVisibility(
    user: User,
    appName: string,
    visibility: AppVisibility,
    options?: VisibilityOptions,
  ): Promise<MyAppView | NeedsConfirmation>;
  async setVisibility(
    user: User,
    appName: string,
    visibility: AppVisibility,
    options: VisibilityOptions = {},
  ): Promise<MyAppView | NeedsConfirmation> {
    if (user.agent !== undefined) {
      if (visibility === "custom") throw new UserError("forbidden", "“指定范围”只能由本人在 Ferry 控制台网页上设置");
      const app = await this.ownApp(user, appName);
      if (widens(app.visibility, visibility)) {
        return this.requestConfirmation(user, app, { operation: "visibility", from: app.visibility, to: visibility });
      }
      // 按刚才看到的状态改:中间有人在网页上收窄过的话,这次就可能变成扩大,不能直接执行
      return this.applyVisibility(user, appName, visibility, options, { ownerId: app.ownerId, snapshot: snapshotOf(app) });
    }
    return this.applyVisibility(user, appName, visibility, options);
  }

  private async applyVisibility(
    user: User,
    appName: string,
    visibility: AppVisibility,
    options: VisibilityOptions,
    expected?: ExpectedApp,
    confirmed?: ConfirmationRecord,
  ): Promise<MyAppView> {
    // agent(MCP)只操作本人的应用;控制台上上级也能改
    // allowManager 只在控制台网页上传(个人令牌不传),这时管理员也能改
    const app = options.allowManager && user.agent === undefined ? await this.viewableApp(user, appName, true) : await this.ownApp(user, appName);
    let audience: Audience | undefined;
    if (visibility === "custom") {
      if (!options.audience) throw new UserError("invalid_input", "“指定范围”要选部门或人员");
      audience = await this.checkAudience(options.audience);
    }
    const from = app.visibility;
    const audienceChanged = !!audience && audienceKey(audience) !== (app.audience ? audienceKey(app.audience) : "");
    app.visibility = visibility;
    app.visibilityPinned = true;
    if (audience) app.audience = audience;
    if (!(await this.store.setAppVisibility(app.name, visibility, true, audience, expected))) throw staleError();
    if (from !== visibility || audienceChanged) {
      const role = await this.viewerRoleOf(user, app);
      const byManager = role === "manager";
      const byAdmin = role === "admin";
      await this.audit.record(user.id, "app.visibility", app, {
        from,
        to: visibility,
        ...(audience ? { audience: await this.audienceSummary(audience) } : {}),
        ...(byManager ? { byManager } : {}),
        ...(byAdmin ? { byAdmin } : {}),
        ...(user.agent !== undefined ? { agent: user.agent } : {}),
        ...confirmedBy(confirmed),
      });
      if (byManager || byAdmin) {
        const name = (await this.adapters.directory.nameOf(user.id)) ?? user.id;
        const who = byAdmin ? `管理员 ${name}` : `${name}(你的上级)`;
        await this.adapters.notifier
          .notify(app.ownerId, {
            kind: "app.visibility",
            message: `${who}把应用 ${app.name} 的可见范围改为了 ${VISIBILITY_TEXT[visibility]}`,
            appName: app.name,
          })
          .catch((err) => console.error(`通知应用 ${app.name} 的负责人时出错`, err));
      }
      // 没有审批,员工可以直接把应用开放给全公司:告诉管理员(产品设计方案第 8 节风险表)
      if (visibility === "company" && from !== "company") {
        const name = (await this.adapters.directory.nameOf(user.id)) ?? user.id;
        const owner = (await this.adapters.directory.nameOf(app.ownerId)) ?? app.ownerId;
        await this.config.alerts
          ?.send(
            `${name}把应用 ${app.name}(负责人 ${owner})改为了全公司可见`,
            { kind: "alert.company", appName: app.name },
          )
          .catch((err) => console.error(`应用 ${app.name} 改为全公司可见,告警管理员时出错`, err));
      }
    }
    return this.toMyAppView(user, app);
  }

  /**
   * 列出应用。默认只有自己负责的(给 agent 用:agent 只能操作本人的应用);
   * includeSubordinates 为 true 时(控制台)再加上下级员工负责的应用,用 isOwner 区分
   */
  async listApps(user: User, options: { includeSubordinates?: boolean } = {}): Promise<MyAppView[]> {
    const { directory } = this.adapters;
    const apps = options.includeSubordinates
      ? await filterAsync(await this.store.listApps(), async (app) => app.ownerId === user.id || (await directory.isManagerOf(user.id, app.ownerId)))
      : await this.store.listAppsByOwner(user.id);
    return Promise.all(apps.map((app) => this.toMyAppView(user, app)));
  }

  /**
   * 当前用户能打开的应用:在线(上线过、没停用、没下线),且按可见范围能访问,和登录网关放行的规则相同。
   * 只给控制台用,不显示可见范围和状态:那些只有负责人和上级能看
   */
  async listAccessibleApps(user: User): Promise<AccessibleAppView[]> {
    // 一次请求里同一个负责人、部门的查询只做一次:应用多了以后逐个查组织架构会很慢
    const directory = memoDirectory(this.adapters.directory);
    const viewer = { id: user.id, departments: user.departments };
    const apps = await filterAsync(
      await this.store.listApps(),
      // 和 canView 相同的规则,只是用带缓存的组织架构
      async (app) => !!app.liveVersion && !app.disabled && !app.unpublishedAt && (await canAccess(app, viewer, directory)),
    );
    return Promise.all(
      apps.map(async (app) => ({
        name: app.name,
        url: this.appUrl(app.host),
        ownerName: (await directory.nameOf(app.ownerId)) ?? app.ownerId,
        ownerDepartments: (
          await Promise.all((await directory.departmentsOf(app.ownerId)).map((id) => directory.departmentNameOf(id)))
        ).filter((n): n is string => !!n),
        isOwner: app.ownerId === user.id,
      })),
    );
  }

  /**
   * 回滚到上一个上线过的版本:只重新部署那个版本的代码并做健康检查,不动数据库,
   * 也不改可见范围等设置。上线过的版本最多保留两个,所以回滚一次之后再回滚,会回到回滚前的版本。
   * agent 调用时只生成确认单
   */
  async rollback(user: WebUser, appName: string): Promise<RollbackView>;
  async rollback(user: User, appName: string): Promise<RollbackView | NeedsConfirmation>;
  async rollback(user: User, appName: string): Promise<RollbackView | NeedsConfirmation> {
    if (user.agent === undefined) return this.startRollback(user, appName);
    const { app, from, to } = await this.planRollback(user, appName);
    return this.requestConfirmation(user, app, { operation: "rollback", from, to });
  }

  /** 检查能不能回滚,找出从哪个版本回到哪个版本 */
  private async planRollback(user: User, appName: string) {
    this.assertNotUnpublishing(appName);
    const initialApp = await this.ownApp(user, appName);
    if (initialApp.disabled) throw new UserError("forbidden", `应用 ${initialApp.name} 已被管理员停用,不能回滚。请联系平台管理员`);
    if (initialApp.unpublishedAt || !initialApp.liveVersion) {
      throw new UserError("invalid_input", `应用 ${initialApp.name} 现在没有在线的版本,不能回滚`);
    }
    const releases = await this.store.listReleaseSummaries(initialApp.name);
    if (releases.some((r) => !isTerminal(r.state))) {
      throw new UserError("conflict", `应用 ${initialApp.name} 有一次发布还在进行中,请等它结束`);
    }

    const live = releases.filter((r) => r.state === "LIVE");
    const current = live.find((r) => r.version === initialApp.liveVersion);
    const target = live.find((r) => r.version !== initialApp.liveVersion);
    if (!current || !target || !(await this.adapters.archives.read(initialApp.name, target.version))) {
      throw new UserError("not_found", `应用 ${initialApp.name} 没有可以回滚的上一个版本`);
    }
    if (target.manifest.port !== current.manifest.port) {
      throw new UserError(
        "invalid_input",
        `上一个版本监听的端口(${target.manifest.port})和现在的(${current.manifest.port})不同,不能直接回滚。请修复当前版本后重新发布`,
      );
    }
    const ref = (r: ReleaseRecord): VersionRef => ({ version: r.version, publishedAt: r.createdAt.toISOString() });
    return { app: initialApp, target, from: ref(current), to: ref(target) };
  }

  private async startRollback(user: User, appName: string, confirmed?: ConfirmationRecord): Promise<RollbackView> {
    const { app: initialApp, target, from, to } = await this.planRollback(user, appName);
    if (confirmed?.change.operation === "rollback") {
      const { change } = confirmed;
      if (staleReason(confirmed, initialApp) || change.from.version !== from.version || change.to.version !== to.version) {
        throw staleError();
      }
    }

    this.assertNotUnpublishing(appName);
    const release: ReleaseRecord = {
      id: randomUUID(),
      kind: "rollback",
      appName: initialApp.name,
      ownerId: user.id,
      ...(confirmed?.agent !== undefined ? { agent: confirmed.agent } : {}),
      version: target.version,
      manifest: target.manifest,
      state: "PENDING",
      history: [{ state: "PENDING", at: new Date() }],
      createdAt: new Date(),
    };
    const started = await this.store.startRelease(release, { expectedLiveVersion: from.version });
    if (!started.ok) {
      if (started.reason === "not_found" || started.reason === "forbidden_owner") {
        throw new UserError("not_found", `应用 ${appName} 不存在`);
      }
      if (started.reason === "disabled") {
        throw new UserError("forbidden", `应用 ${initialApp.name} 已被管理员停用,不能回滚。请联系平台管理员`);
      }
      if (started.reason === "not_live") {
        throw new UserError("invalid_input", `应用 ${initialApp.name} 现在没有在线的版本,不能回滚`);
      }
      throw new UserError("conflict", `应用 ${initialApp.name} 有一次发布还在进行中,请等它结束`);
    }
    await this.audit.record(user.id, "app.rollback", started.app, {
      releaseId: release.id,
      fromVersion: from.version,
      toVersion: to.version,
      ...confirmedBy(confirmed),
    });
    this.schedule(release.id);
    return { ...toView(release), from, to };
  }

  /** 应用的密钥名称和更新时间,不含值 */
  async listSecrets(user: User, appName: string): Promise<SecretView[]> {
    const app = await this.ownApp(user, appName);
    const secrets = await this.store.listSecrets(app.name);
    return secrets.map((s) => ({ name: s.name, updatedAt: s.updatedAt.toISOString() }));
  }

  /** 新增或替换一个密钥。下次发布或回滚时注入应用的环境变量 */
  async setSecret(user: User, appName: string, name: string, value: string): Promise<SecretView[]> {
    const app = await this.ownApp(user, appName);
    validateSecretName(name);
    validateSecretValue(value);
    if (!this.config.secretBox) throw new UserError("conflict", "平台没有配置 SECRETS_KEY,暂时不能保存密钥。请联系平台管理员");
    const saved = await this.store.saveSecret(
      {
        appName: app.name,
        name,
        ciphertext: this.config.secretBox.encrypt(app.name, name, value),
        updatedAt: this.now(),
        updatedBy: user.id,
      },
      MAX_SECRETS_PER_APP,
    );
    if (!saved) throw new UserError("quota_exceeded", `每个应用最多 ${MAX_SECRETS_PER_APP} 个密钥`);
    // 只记名称,不记值
    await this.audit.record(user.id, "secret.set", app, { name });
    return this.listSecrets(user, appName);
  }

  /** 删除一个密钥。下次发布或回滚时从应用的环境变量里移除 */
  async deleteSecret(user: User, appName: string, name: string): Promise<SecretView[]> {
    const app = await this.ownApp(user, appName);
    if (!(await this.store.deleteSecret(app.name, name))) throw new UserError("not_found", `密钥 ${name} 不存在`);
    await this.audit.record(user.id, "secret.delete", app, { name });
    return this.listSecrets(user, appName);
  }

  /**
   * 下线:删除部署平台上的应用(访问地址随即失效),停止数据库但保留数据。
   * 应用名仍归负责人所有,重新发布即恢复,原来的数据还在。被管理员停用的应用也可以下线。
   * agent 调用时只生成确认单;已经下线的(包括上次下线中途出错)不用再确认
   */
  async unpublish(user: WebUser, appName: string): Promise<AppView>;
  async unpublish(user: User, appName: string): Promise<AppView | NeedsConfirmation>;
  async unpublish(user: User, appName: string): Promise<AppView | NeedsConfirmation> {
    if (user.agent !== undefined) {
      const app = await this.ownApp(user, appName);
      if (!app.unpublishedAt) {
        this.assertIdle(app.name);
        await this.assertNoRelease(app.name);
        return this.requestConfirmation(user, app, { operation: "unpublish" });
      }
    }
    return this.applyUnpublish(user, appName);
  }

  private async applyUnpublish(user: User, appName: string, confirmed?: ConfirmationRecord): Promise<AppView> {
    this.assertIdle(appName);
    this.unpublishing.add(appName);
    try {
      // 原子地检查没有进行中的发布单并先标记下线(访问立即拒绝);上次下线中途出错时再调用会把剩下的做完,不再重复记审计
      const marked = await this.store.markAppUnpublished(appName, user.id, new Date(), confirmed);
      if (!marked.ok) {
        if (marked.reason === "stale") throw staleError();
        if (marked.reason === "not_found") throw new UserError("not_found", `应用 ${appName} 不存在`);
        throw new UserError("conflict", `应用 ${appName} 有一次发布还在进行中,请等它结束后再下线`);
      }
      if (marked.alreadyDone) return toAppView(marked.app, this.appUrl(marked.app.host));
      const { app, firstAttempt } = marked;
      if (firstAttempt) await this.audit.record(user.id, "app.unpublish", app, confirmedBy(confirmed));
      if (app.platform.appId) await this.adapters.platform.removeApp(app.platform.appId);
      if (app.platform.databaseId) await this.adapters.platform.stopDatabase(app.platform.databaseId);
      app.platform = { ...app.platform, appId: undefined, domainAttached: false };
      app.liveVersion = undefined;
      await this.store.saveApp(app);
      await this.adapters.notifier.notify(app.ownerId, {
        kind: "app.unpublished",
        message: `应用 ${app.name} 已下线,数据已保留,重新发布即可恢复`,
        appName: app.name,
      });
      return toAppView(app, this.appUrl(app.host));
    } finally {
      this.unpublishing.delete(appName);
    }
  }

  // ---- 两步确认(任务 3.13):agent 发起,负责人在网页上确认后才执行 ----

  private now(): Date {
    return (this.config.now ?? (() => new Date()))();
  }

  private async requestConfirmation(user: User, app: AppRecord, change: ConfirmationChange): Promise<NeedsConfirmation> {
    const record = await openConfirmation(this.store, this.audit, { app, change, agent: user.agent, now: this.now() });
    return { needsConfirmation: true, ...(await this.confirmationView(record)) };
  }

  /** 查确认单:只有发起时的负责人(和他的 agent)能看,别人一律当作不存在 */
  async confirmation(user: User, id: string): Promise<ConfirmationView> {
    return this.confirmationView(await this.ownConfirmation(user, id));
  }

  private async ownConfirmation(user: User, id: string): Promise<ConfirmationRecord> {
    const record = await this.store.getConfirmation(id);
    if (!record || record.ownerId !== user.id) throw new UserError("not_found", "确认单不存在");
    return record;
  }

  /** 本人在网页上确认:重新检查后立即执行,返回带执行结果的确认单 */
  async approveConfirmation(user: User, id: string): Promise<ConfirmationView> {
    const record = await this.pendingConfirmation(user, id);
    // 能预先发现的问题(如正好有一次发布在进行)在这里报错,确认单还留着,等一会儿可以再点
    this.assertIdle(record.appName);
    if (record.change.operation === "rollback") await this.planRollback(user, record.appName);
    if (record.change.operation === "unpublish") await this.assertNoRelease(record.appName);

    const claimed = await this.store.decideConfirmation(record.id, "executing", this.now());
    if (!claimed) throw new UserError("conflict", "这个请求已经处理过或已过期");
    const app = { name: claimed.appName, ownerId: claimed.ownerId };
    await this.audit.record(user.id, "confirmation.approve", app, confirmationAuditDetail(claimed));

    let result: ConfirmationResult = {};
    let state: "done" | "failed" = "done";
    try {
      result = await this.executeConfirmation(user, claimed);
    } catch (err) {
      state = "failed";
      if (!(err instanceof UserError)) console.error(`执行确认单 ${claimed.id} 出错`, err);
      result = { message: err instanceof UserError ? err.message : "Ferry 或部署平台出错,请联系平台管理员" };
    }
    await this.store.finishConfirmation(claimed.id, state, result);
    return this.confirmationView({ ...claimed, state, result });
  }

  async rejectConfirmation(user: User, id: string): Promise<ConfirmationView> {
    const record = await this.pendingConfirmation(user, id);
    const rejected = await this.store.decideConfirmation(record.id, "rejected", this.now());
    if (!rejected) throw new UserError("conflict", "这个请求已经处理过或已过期");
    const app = { name: rejected.appName, ownerId: rejected.ownerId };
    await this.audit.record(user.id, "confirmation.reject", app, confirmationAuditDetail(rejected));
    return this.confirmationView(rejected);
  }

  /** 启动时调用:上次确认后执行到一半 Ferry 就退出了的,记为失败,让 agent 查得到 */
  async failInterruptedConfirmations(): Promise<number> {
    return this.store.failInterruptedConfirmations("执行时 Ferry 重启了,可能只完成了一部分。请先看应用现在的状态,需要时重新发起");
  }

  private async executeConfirmation(user: User, record: ConfirmationRecord): Promise<ConfirmationResult> {
    const { change, appName } = record;
    switch (change.operation) {
      case "unpublish":
        await this.applyUnpublish(user, appName, record);
        return {};
      case "rollback":
        return { releaseId: (await this.startRollback(user, appName, record)).releaseId };
      case "visibility":
        await this.applyVisibility(user, appName, change.to, {}, record, record);
        return {};
    }
  }

  /** 还能处理的确认单。接口只认网页登录,这里再挡一次 agent */
  private async pendingConfirmation(user: User, id: string): Promise<ConfirmationRecord> {
    if (user.agent !== undefined) throw new UserError("forbidden", "只能由本人在 Ferry 网页上确认或拒绝");
    const record = await this.ownConfirmation(user, id);
    const { status, reason } = await this.confirmationStatus(record);
    if (status === "pending") return record;
    if (status === "expired") throw new UserError("conflict", "这个请求已经过期");
    if (status === "invalid") throw new UserError("conflict", `这个请求已经作废:${reason}`);
    throw new UserError("conflict", "这个请求已经处理过");
  }

  private async confirmationStatus(record: ConfirmationRecord): Promise<{ status: ConfirmationStatus; reason?: string }> {
    if (record.state !== "pending") return { status: record.state, reason: record.result?.message };
    if (record.expiresAt <= this.now()) return { status: "expired" };
    const reason = staleReason(record, await this.store.getApp(record.appName));
    return reason ? { status: "invalid", reason } : { status: "pending" };
  }

  private async confirmationView(record: ConfirmationRecord): Promise<ConfirmationView> {
    const { status, reason } = await this.confirmationStatus(record);
    const { operation, ...values } = record.change;
    const releaseId = record.result?.releaseId;
    return {
      confirmationId: record.id,
      app: record.appName,
      operation,
      ...values,
      ...(record.agent !== undefined ? { agent: record.agent } : {}),
      status,
      confirmUrl: `${this.consoleUrl()}/confirmations/${record.id}`,
      createdAt: record.createdAt.toISOString(),
      expiresAt: record.expiresAt.toISOString(),
      ...(reason ? { reason } : {}),
      ...(releaseId ? { releaseId } : {}),
      nextAction: confirmationNextAction(status, record.change),
    };
  }

  private assertIdle(appName: string): void {
    this.assertNotUnpublishing(appName);
    if (this.deleting.has(appName)) throw new UserError("conflict", `应用 ${appName} 正在被管理员删除`);
    this.assertNotTransferring(appName);
  }

  private async assertNoRelease(appName: string): Promise<void> {
    const releases = await this.store.listReleaseSummaries(appName);
    if (releases.some((r) => !isTerminal(r.state))) {
      throw new UserError("conflict", `应用 ${appName} 有一次发布还在进行中,请等它结束`);
    }
  }

  // ---- 管理员操作 ----

  async listAllApps(admin: User): Promise<AdminAppView[]> {
    requireAdmin(admin);
    const apps = await this.store.listApps();
    const lastAccess = (await this.config.access?.lastAccess()) ?? (await this.store.lastAccess());
    return Promise.all(
      apps.map(async (app) => {
        const { directory } = this.adapters;
        const departments = await directory.departmentsOf(app.ownerId);
        return {
          ...this.appView(app),
          ownerId: app.ownerId,
          ownerName: (await directory.nameOf(app.ownerId)) ?? app.ownerId,
          ownerActive: await directory.isActive(app.ownerId),
          departments,
          departmentNames: await Promise.all(departments.map(async (id) => (await directory.departmentNameOf(id)) ?? id)),
          createdAt: app.createdAt.toISOString(),
          unpublishedAt: app.unpublishedAt?.toISOString(),
          disabledReason: app.disabled?.reason,
          lastAccessedAt: lastAccess.get(app.name)?.toISOString(),
        };
      }),
    );
  }

  /**
   * 停用应用:立即停止服务、拒绝访问、禁止再发布。数据和配置保留,可以恢复。
   * 先写停用标记再停服务,这样正在进行的发布会在下一步检查时自行终止。
   */
  async disableApp(admin: User, appName: string, reason?: string): Promise<void> {
    requireAdminOnWeb(admin);
    if (this.deleting.has(appName)) return;
    const app = await this.store.getApp(appName);
    if (!app) throw new UserError("not_found", `应用 ${appName} 不存在`);
    if (app.disabled) return;

    await this.store.setAppDisabled(app.name, { by: admin.id, at: new Date(), reason });
    await this.audit.record(admin.id, "app.disable", app, reason ? { reason } : {});
    if (app.platform.appId) await this.adapters.platform.stopApp(app.platform.appId);
    await this.adapters.notifier.notify(app.ownerId, {
      kind: "app.disabled",
      message: `应用 ${app.name} 已被管理员停用${reason ? `,原因: ${reason}` : ""}`,
      appName: app.name,
    });
  }

  /**
   * 管理员彻底删除应用:删除部署平台上的应用、数据库(连同数据卷和备份)、文件目录(连同备份)和项目,
   * 删除代码包和全部记录,释放应用名。数据无法恢复。
   * 只能删除已下线或已停用的应用:在线的应用要先停用,免得误删正在使用的应用。
   * 每删完一类资源就记下来,中途失败时再删一次会接着做完
   */
  async deleteApp(admin: User, appName: string): Promise<void> {
    requireAdminOnWeb(admin);
    this.assertNotUnpublishing(appName);
    if (this.deleting.has(appName)) throw new UserError("conflict", `应用 ${appName} 正在删除中,请勿重复操作`);
    this.assertNotTransferring(appName);
    this.deleting.add(appName);
    try {
      const app = await this.store.getApp(appName);
      if (!app) throw new UserError("not_found", `应用 ${appName} 不存在`);
      if (!app.unpublishedAt && !app.disabled) {
        throw new UserError("invalid_input", `应用 ${app.name} 还在线,不能删除。请先停用,或者请负责人先下线`);
      }
      const releasesBefore = await this.store.listReleaseSummaries(app.name);
      if (releasesBefore.some((r) => !isTerminal(r.state))) {
        throw new UserError("conflict", `应用 ${app.name} 有一次发布还在进行中,请等它结束后再删除`);
      }
      // 先标记为停用:删除要十几秒,这期间负责人不能再发布(已下线的应用本来可以随时重新发布)。
      // 标记前刚好开始的发布(包括极短时间内刚恢复应用或结束的发布),在这里复核一次,有则撤回临时停用标记并不删
      const deleteMarkerReason = "管理员正在删除这个应用";
      if (!app.disabled) {
        await this.store.setAppDisabled(app.name, { by: admin.id, at: new Date(), reason: deleteMarkerReason });
        const [latestApp, releasesAfter] = await Promise.all([
          this.store.getApp(app.name),
          this.store.listReleaseSummaries(app.name),
        ]);
        const raced =
          releasesAfter.some((r) => !isTerminal(r.state)) ||
          releasesAfter.length > releasesBefore.length ||
          (app.unpublishedAt !== undefined && latestApp?.unpublishedAt === undefined);
        if (raced) {
          if (latestApp?.disabled?.reason === deleteMarkerReason) {
            await this.store.setAppDisabled(app.name, undefined);
          }
          throw new UserError("conflict", `应用 ${app.name} 有一次发布刚刚开始,请等它结束后再删除`);
        }
      }
      // 确定要删之后、删除任何资源之前记录:删除要十几秒,中途失败时应用已经被停用、部分资源已经删掉
      await this.audit.record(admin.id, "app.delete", app);

      const { platform } = this.adapters;
      if (app.platform.appId) {
        await platform.removeApp(app.platform.appId);
        app.platform = { ...app.platform, appId: undefined, domainAttached: false };
        await this.store.saveApp(app);
      }
      if (app.platform.databaseId) {
        await platform.deleteDatabase(app.platform.databaseId);
        app.platform = { ...app.platform, databaseId: undefined };
        await this.store.saveApp(app);
      }
      // 文件目录(任务 5.11)按应用名找:从没发布过的没有,重试时已经删掉的不报错
      await platform.deleteAppFiles(app.name);
      // 应用和数据库都删掉后才能删它们的网络;网络按应用名找,重试时已经删掉的不报错
      await platform.deleteAppNetwork(app.name);
      if (app.platform.projectId) {
        await platform.deleteProject(app.platform.projectId);
        app.platform = { ...app.platform, projectId: undefined };
        await this.store.saveApp(app);
      }
      await this.adapters.archives.removeAll(app.name);
      await this.store.deleteApp(app.name);
      this.config.access?.forget(app.name);
      await this.config.storage?.forget(app.name);
      // 删除已经完成,通知发不出去不影响结果,只记日志
      await this.adapters.notifier
        .notify(app.ownerId, { kind: "app.deleted", message: `应用 ${app.name} 已被管理员删除,数据已清除,应用名已释放`, appName: app.name })
        .catch((err: unknown) => console.error(`应用 ${app.name} 已删除,但通知负责人失败:`, err));
    } finally {
      this.deleting.delete(appName);
    }
  }

  // ---- 转交负责人 ----

  /** 转交弹窗用的名单。负责人本人和管理员能看 */
  async transferCandidates(user: User, appName: string): Promise<TransferCandidates> {
    const app = await this.transferableApp(user, appName);
    const { directory } = this.adapters;
    const apps = await this.store.listApps();
    const online = new Map<string, number>();
    for (const a of apps) if (!a.unpublishedAt) online.set(a.ownerId, (online.get(a.ownerId) ?? 0) + 1);
    const isOnline = !app.unpublishedAt;
    const departmentNames = (ids: string[]) => Promise.all(ids.map(async (id) => (await directory.departmentNameOf(id)) ?? id));
    const users = (await directory.listUsers()).filter((u) => u.active && u.id !== app.ownerId);
    const ownerDepartments = await directory.departmentsOf(app.ownerId);
    return {
      owner: {
        id: app.ownerId,
        name: await this.nameOf(app.ownerId),
        active: await directory.isActive(app.ownerId),
        departmentIds: ownerDepartments,
        departmentNames: await departmentNames(ownerDepartments),
      },
      online: isOnline,
      maxAppsPerUser: this.config.maxAppsPerUser,
      candidates: await Promise.all(
        users.map(async (u) => ({
          id: u.id,
          name: u.name,
          departmentIds: u.departmentIds,
          departmentNames: await departmentNames(u.departmentIds),
          quotaFull: isOnline && (online.get(u.id) ?? 0) >= this.config.maxAppsPerUser,
        })),
      ),
    };
  }

  /**
   * 把应用转交给另一位在职的同事,立即生效:之后只有新负责人能发布、回滚、下线、看日志、管密钥,
   * “本部门可见”和上级也改按新负责人算。负责人本人(调岗、离职前交接)和管理员(负责人已离职)能转交;
   * 不需要接收人确认。被停用的应用也能转交,仍是停用状态
   */
  async transferApp(user: User, appName: string, to: string, reason?: string): Promise<TransferResult> {
    const app = await this.transferableApp(user, appName);
    const byAdmin = app.ownerId !== user.id;
    if (to === app.ownerId) throw new UserError("invalid_input", "接收人已经是这个应用的负责人");
    const { directory } = this.adapters;
    if (!(await directory.isActive(to))) throw new UserError("invalid_input", "只能转交给在职的同事");
    const toName = await this.nameOf(to);

    // 检查和占位之间没有 await:和下线、管理员删除在本进程里互斥(它们也检查 transferring)
    this.assertNotUnpublishing(app.name);
    if (this.deleting.has(app.name)) throw new UserError("conflict", `应用 ${app.name} 正在被管理员删除`);
    this.assertNotTransferring(app.name);
    this.transferring.add(app.name);
    try {
      return await this.commitTransfer(user, app, to, toName, byAdmin, reason);
    } finally {
      this.transferring.delete(app.name);
    }
  }

  private assertNotTransferring(appName: string): void {
    if (this.transferring.has(appName)) {
      throw new UserError("conflict", `应用 ${appName} 正在转交给别人,请稍后再操作`);
    }
  }

  private async commitTransfer(
    user: User,
    app: AppRecord,
    to: string,
    toName: string,
    byAdmin: boolean,
    reason: string | undefined,
  ): Promise<TransferResult> {
    const appName = app.name;
    const { directory } = this.adapters;
    const result = await this.store.transferApp(app.name, to, {
      expectedOwnerId: app.ownerId,
      maxActiveByOwner: this.config.maxAppsPerUser,
    });
    if (!result.ok) {
      switch (result.reason) {
        case "not_found":
          throw new UserError("not_found", `应用 ${appName} 不存在`);
        case "stale_owner":
          throw new UserError("conflict", `应用 ${app.name} 的负责人刚刚变了,请刷新后再操作`);
        case "same_owner":
          throw new UserError("invalid_input", "接收人已经是这个应用的负责人");
        case "in_progress":
          throw new UserError("conflict", `应用 ${app.name} 有一次发布还在进行中,请等它结束后再转交`);
        case "quota_exceeded":
          throw new UserError(
            "quota_exceeded",
            `${toName} 在线的应用已达 ${this.config.maxAppsPerUser} 个上限,请他先下线不用的应用,再转交`,
          );
      }
    }
    const fromName = await this.nameOf(app.ownerId);
    await this.audit.record(user.id, "app.transfer", app, {
      from: app.ownerId,
      to,
      fromName,
      toName,
      ...(byAdmin ? { byAdmin } : {}),
      ...(reason ? { reason } : {}),
    });
    const by = byAdmin ? `管理员 ${await this.nameOf(user.id)}` : fromName;
    const why = reason ? `,原因: ${reason}` : "";
    const { notifier } = this.adapters;
    await notifier
      .notify(to, {
        kind: "app.transfer_in",
        message: `${by}把应用 ${app.name} 转交给了你,你现在是它的负责人${why}。修改前先让 Agent 用 download_app 下载在线版本的代码`,
        appName: app.name,
      })
      .catch((err) => console.error(`通知应用 ${app.name} 的新负责人时出错`, err));
    if (byAdmin && (await directory.isActive(app.ownerId))) {
      await notifier
        .notify(app.ownerId, { kind: "app.transfer_out", message: `${by}把你负责的应用 ${app.name} 转交给了 ${toName}${why}`, appName: app.name })
        .catch((err) => console.error(`通知应用 ${app.name} 的原负责人时出错`, err));
    }
    return { name: app.name, ownerId: to, ownerName: toName };
  }

  /** 负责人本人或管理员能转交;上级只能看,别人当作不存在 */
  private async transferableApp(user: User, appName: string): Promise<AppRecord> {
    const app = await this.store.getApp(appName);
    if (app && (app.ownerId === user.id || user.isAdmin)) return app;
    if (app && (await this.adapters.directory.isManagerOf(user.id, app.ownerId))) {
      throw new UserError("forbidden", "只有负责人本人和平台管理员能转交应用");
    }
    throw new UserError("not_found", `应用 ${appName} 不存在`);
  }

  // ---- 下载代码包:只有负责人能下载(接手的人拿到代码才能继续改) ----

  /** 控制台下载:在线版本的代码包 */
  async downloadArchive(user: User, appName: string): Promise<ArchiveDownload> {
    const app = await this.ownApp(user, appName);
    const download = await this.archiveOf(app);
    await this.audit.record(user.id, "app.download", app, { version: download.version, via: "console" });
    return download;
  }

  /** agent 下载:签发一次性下载地址 */
  async prepareDownload(user: User, appName: string): Promise<PreparedDownload> {
    const app = await this.ownApp(user, appName);
    const download = await this.archiveOf(app);
    const now = Date.now();
    for (const [hash, ticket] of this.downloads) if (ticket.expiresAt <= now) this.downloads.delete(hash);
    // Map 按插入顺序遍历,先遇到的是最早签发的
    const mine = [...this.downloads].filter(([, t]) => t.appName === app.name && t.ownerId === user.id);
    for (const [hash] of mine.slice(0, Math.max(0, mine.length - (MAX_DOWNLOADS_PER_APP - 1)))) this.downloads.delete(hash);
    for (const hash of this.downloads.keys()) {
      if (this.downloads.size < MAX_DOWNLOADS) break;
      this.downloads.delete(hash);
    }
    const token = randomBytes(32).toString("hex");
    const expiresAt = now + DOWNLOAD_TTL_MS;
    this.downloads.set(hashToken(token), { appName: app.name, ownerId: user.id, expiresAt });
    return {
      name: app.name,
      version: download.version,
      publishedAt: download.publishedAt,
      publishedBy: download.publishedBy,
      bytes: download.zip.length,
      downloadUrl: `${this.config.agentUrl ?? this.config.publicUrl}/downloads/${token}`,
      downloadExpiresAt: new Date(expiresAt).toISOString(),
    };
  }

  /** 用一次性下载地址取代码包。地址里的令牌就是凭据;用过、过期,或应用已经转交给别人,都不能再用 */
  async receiveDownload(token: string): Promise<ArchiveDownload> {
    const hash = hashToken(token);
    const ticket = this.downloads.get(hash);
    this.downloads.delete(hash);
    if (!ticket || ticket.expiresAt <= Date.now()) {
      throw new UserError("not_found", "下载地址无效或已过期,请重新调用 download_app");
    }
    const app = await this.store.getApp(ticket.appName);
    if (!app || app.ownerId !== ticket.ownerId) throw new UserError("not_found", `应用 ${ticket.appName} 不存在`);
    const download = await this.archiveOf(app);
    await this.audit.record(ticket.ownerId, "app.download", app, { version: download.version, via: "agent" });
    return download;
  }

  /** 在线版本的代码包;已下线的应用取最后一次上线的版本 */
  private async archiveOf(app: AppRecord): Promise<ArchiveDownload> {
    const live = (await this.store.listReleaseSummaries(app.name)).filter((r) => r.state === "LIVE");
    const release = (app.liveVersion && live.find((r) => r.version === app.liveVersion)) || live[0];
    if (!release) throw new UserError("not_found", `应用 ${app.name} 还没有上线过,没有可以下载的代码`);
    const zip = await this.adapters.archives.read(app.name, release.version);
    if (!zip) throw new UserError("not_found", `应用 ${app.name} 上线版本的代码包已被清理,没有可以下载的代码`);
    return {
      name: app.name,
      version: release.version,
      publishedAt: release.createdAt.toISOString(),
      publishedBy: await this.nameOf(release.ownerId),
      zip,
    };
  }

  private async nameOf(userId: string): Promise<string> {
    return (await this.adapters.directory.nameOf(userId)) ?? userId;
  }

  /** 审计日志,从新到旧分页。可以按应用名、操作人、操作类型筛选 */
  async listAudit(
    admin: User,
    query: { app?: string; actor?: string; action?: AuditAction; before?: number; limit?: number } = {},
  ): Promise<AuditPage> {
    requireAdmin(admin);
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const rows = await this.audit.list({
      appName: query.app,
      actorId: query.actor,
      action: query.action,
      beforeId: query.before,
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const ownerIds = [...new Set(page.map((e) => e.appOwnerId).filter((id): id is string => !!id))];
    const names = new Map(
      await Promise.all(ownerIds.map(async (id) => [id, await this.adapters.directory.nameOf(id)] as const)),
    );
    return {
      events: page.map((e) => ({
        id: e.id,
        at: e.at.toISOString(),
        actorId: e.actorId,
        actorName: e.actorName,
        action: e.action,
        appName: e.appName,
        appOwnerId: e.appOwnerId,
        appOwnerName: e.appOwnerId ? names.get(e.appOwnerId) : undefined,
        detail: e.detail,
      })),
      nextBefore: rows.length > limit ? page.at(-1)?.id : undefined,
    };
  }

  async enableApp(admin: User, appName: string): Promise<void> {
    requireAdminOnWeb(admin);
    this.assertNotUnpublishing(appName);
    if (this.deleting.has(appName)) throw new UserError("conflict", `应用 ${appName} 正在删除中,不能恢复`);
    const app = await this.store.getApp(appName);
    if (!app) throw new UserError("not_found", `应用 ${appName} 不存在`);
    if (!app.disabled) return;

    await this.store.setAppDisabled(app.name, undefined);
    await this.audit.record(admin.id, "app.enable", app);
    if (app.platform.appId && app.liveVersion) await this.adapters.platform.startApp(app.platform.appId);
    await this.adapters.notifier.notify(app.ownerId, { kind: "app.enabled", message: `应用 ${app.name} 已恢复`, appName: app.name });
  }

  /** 关闭或恢复一个应用发钉钉通知(任务 3.17):立即生效,应用照常运行。通知负责人 */
  async setAppNotify(admin: User, appName: string, enabled: boolean): Promise<void> {
    requireAdminOnWeb(admin);
    const app = await this.store.getApp(appName);
    if (!app) throw new UserError("not_found", `应用 ${appName} 不存在`);
    if (!app.notifyOff === enabled) return;

    await this.store.setAppNotifyOff(app.name, !enabled);
    await this.audit.record(admin.id, enabled ? "app.notify_on" : "app.notify_off", app);
    if (app.ownerId === admin.id) return;
    await this.adapters.notifier.notify(app.ownerId, {
      kind: "app.notify",
      message: enabled ? `应用 ${app.name} 可以继续发钉钉通知了` : `应用 ${app.name} 发钉钉通知已被管理员关闭,应用照常运行`,
      appName: app.name,
    });
  }

  async getLogs(user: User, appName: string, lines = 200): Promise<string> {
    const app = await this.store.getApp(appName);
    if (!app || app.ownerId !== user.id) throw new UserError("not_found", `应用 ${appName} 不存在`);
    if (!app.platform.appId) return "应用还没有部署过,没有日志";
    return this.adapters.platform.getLogs(app.platform.appId, lines);
  }

  /**
   * 服务启动时调用:确保每个在线应用的域名都挂着登录网关、指向当前端口,路由配置也在。
   * 网关上线之前建的域名没有挂网关,不处理的话这些应用会一直不用登录就能访问;
   * Docker Desktop 重启会清空 Traefik 的路由文件,不补回来应用就打不开。返回检查过的应用数
   */
  async ensureDomains(onError: (appName: string, err: Error) => void = () => {}): Promise<{ checked: number; failed: number }> {
    let checked = 0;
    let failed = 0;
    for (const app of await this.store.listApps()) {
      if (!app.platform.appId || !app.platform.domainAttached || app.unpublishedAt) continue;
      // 端口取最近一次发布的清单:域名就是那次发布绑的。没有发布记录的不猜端口,跳过
      const [latest] = await this.store.listReleaseSummaries(app.name, 1);
      if (!latest) continue;
      checked++;
      try {
        await this.adapters.platform.attachDomain({ appId: app.platform.appId, host: app.host, port: latest.manifest.port });
      } catch (err) {
        // 一个应用失败不影响其他应用
        failed++;
        onError(app.name, err as Error);
      }
    }
    return { checked, failed };
  }

  /** 网关用:域名对应的、没有下线的应用。稳态请求 100% 命中内存缓存,变更时按单域名单飞+代数校验增量刷新 */
  async gatewayApp(rawHost: string): Promise<AppRecord | undefined> {
    const host = rawHost.toLowerCase();
    if (!this.appsHydrated) {
      this.hydratingApps ??= this.hydrateGatewayApps().finally(() => {
        this.hydratingApps = undefined;
      });
      await this.hydratingApps;
    }
    const cachedAtHost = this.appsByHost.get(host);
    if (this.dirtyHosts.has(host) || (cachedAtHost && this.dirtyApps.has(cachedAtHost.name))) {
      let pending = this.refreshingHosts.get(host);
      if (!pending) {
        pending = this.refreshGatewayHost(host).finally(() => {
          if (this.refreshingHosts.get(host) === pending) this.refreshingHosts.delete(host);
        });
        this.refreshingHosts.set(host, pending);
      }
      await pending;
    }
    const app = this.appsByHost.get(host);
    if (!app || app.unpublishedAt) return undefined;
    return structuredClone(app);
  }

  private async hydrateGatewayApps(): Promise<void> {
    for (;;) {
      const gen = this.appMutationGen;
      const apps = await this.store.listApps();
      if (this.appMutationGen !== gen) continue;
      this.appsByHost.clear();
      this.hostByApp.clear();
      this.dirtyApps.clear();
      this.dirtyHosts.clear();
      for (const app of apps) {
        const h = app.host.toLowerCase();
        this.appsByHost.set(h, app);
        this.hostByApp.set(app.name, h);
      }
      this.appsHydrated = true;
      return;
    }
  }

  private async refreshGatewayHost(host: string): Promise<void> {
    for (;;) {
      const gen = this.appMutationGen;
      const previous = this.appsByHost.get(host);
      const fresh = await this.store.getAppByHost(host);
      if (this.appMutationGen !== gen) continue;
      if (fresh) {
        const h = fresh.host.toLowerCase();
        this.appsByHost.set(h, fresh);
        this.hostByApp.set(fresh.name, h);
        this.dirtyApps.delete(fresh.name);
      } else {
        this.appsByHost.delete(host);
        if (previous && this.hostByApp.get(previous.name) === host) {
          this.hostByApp.delete(previous.name);
        }
      }
      if (previous) this.dirtyApps.delete(previous.name);
      this.dirtyHosts.delete(host);
      return;
    }
  }

  /** 全部应用的名字(网关要接入它们的网络;下线的应用网络还在,数据库在里面) */
  async allAppNames(): Promise<string[]> {
    return (await this.store.listApps()).map((app) => app.name);
  }

  /** 每天定时备份的应用:部署过、没下线的(停用的应用数据库还在运行,也备份)。没有数据库的只备份文件目录 */
  async backupTargets(): Promise<{ name: string; databaseId?: string }[]> {
    return (await this.store.listApps())
      .filter((app) => (app.platform.databaseId || app.platform.appId) && !app.unpublishedAt)
      .map((app) => ({ name: app.name, ...(app.platform.databaseId ? { databaseId: app.platform.databaseId } : {}) }));
  }

  /** 网关用:应用当前允许的健康检查路径集合(正在验证或线上 LIVE 版本,忽略失败/已回滚记录,缓存在内存里) */
  async healthcheckPaths(appName: string): Promise<readonly string[]> {
    const cached = this.healthchecks.get(appName);
    if (cached !== undefined) return cached;
    for (;;) {
      const gen = this.releaseGen.get(appName) ?? 0;
      const paths = await this.store.getActiveHealthchecks(appName);
      if ((this.releaseGen.get(appName) ?? 0) !== gen) continue;
      this.healthchecks.set(appName, paths);
      return paths;
    }
  }

  /** 兼容保留:应用当前主健康检查路径 */
  async healthcheckPath(appName: string): Promise<string | undefined> {
    return (await this.healthcheckPaths(appName))[0];
  }

  /**
   * 清理已过期超过宽限期(默认 1 小时)且从未上传过代码包的上传凭据:
   * 保留刚过期的凭据以继续向 agent 返回明确的 403“上传地址已过期”提示,并避免临界点正在进行的上传被删行。
   */
  async pruneExpiredUploads(graceMs = 3600_000): Promise<number> {
    const now = (this.config.now ?? (() => new Date()))();
    return this.store.deleteExpiredUploads(new Date(now.getTime() - graceMs));
  }

  /** 网关用:viewer 能否访问这个应用(停用、下线的都不能;其余按可见范围和组织架构)。不再查存储 */
  async canView(app: AppRecord, viewer: { id: string; departments: readonly string[] }): Promise<boolean> {
    if (app.disabled || app.unpublishedAt) return false;
    return canAccess(app, viewer, this.adapters.directory);
  }

  /**
   * 服务启动时调用:在后台继续执行上次没跑完的发布,返回这些发布单的 ID。
   * 前提是同一时间只有一个 Ferry 实例在运行,否则同一个发布会被两个实例同时执行。
   */
  async resumeUnfinished(): Promise<string[]> {
    const unfinished = await this.store.listUnfinishedReleases();
    for (const release of unfinished) this.schedule(release.id, () => this.engine.resume(release.id));
    return unfinished.map((release) => release.id);
  }

  /** 发布结束后清理这个应用不再需要的代码包。清理失败只记日志,不影响发布结果 */
  private async cleanupArchives(releaseId: string): Promise<void> {
    try {
      const release = await this.store.getRelease(releaseId);
      if (!release) return;
      await pruneArchives(this.store, this.adapters.archives, release.appName, {
        now: (this.config.now ?? (() => new Date()))(),
        graceMs: this.config.archiveGraceMs ?? 24 * 3600_000,
      });
    } catch (err) {
      console.error(`清理发布单 ${releaseId} 所属应用的代码包时出错`, err);
    }
  }

  /** 发布结束后清理这个应用多余的镜像。清理失败只记日志:下次发布结束时再清 */
  private async cleanupImages(releaseId: string): Promise<void> {
    const keep = this.config.imageKeep ?? 3;
    if (keep === 0) return;
    try {
      const release = await this.store.getRelease(releaseId);
      if (release) await pruneAppImages(this.store, this.adapters.platform, release.appName, keep);
    } catch (err) {
      console.error(`清理发布单 ${releaseId} 所属应用的旧镜像时出错`, err);
    }
  }

  /** 检查并规范化指定范围:去重、部门和人员都要在组织架构里(人员要在职)、至少选一项 */
  private async checkAudience(input: Audience): Promise<Audience> {
    const { directory } = this.adapters;
    const departments = [...new Map(input.departments.map((d) => [d.id, { id: d.id, includeSub: !!d.includeSub }])).values()];
    const users = [...new Set(input.users)];
    if (departments.length === 0 && users.length === 0) throw new UserError("invalid_input", "“指定范围”至少要选一个部门或一个人");
    if (departments.length > MAX_AUDIENCE_DEPARTMENTS) throw new UserError("invalid_input", `最多选 ${MAX_AUDIENCE_DEPARTMENTS} 个部门`);
    if (users.length > MAX_AUDIENCE_USERS) throw new UserError("invalid_input", `最多选 ${MAX_AUDIENCE_USERS} 个人`);
    for (const d of departments) {
      if ((await directory.departmentNameOf(d.id)) === undefined) {
        throw new UserError("invalid_input", "选的部门不存在,可能刚被删除了,请刷新页面");
      }
    }
    for (const id of users) {
      if (!(await directory.isActive(id))) throw new UserError("invalid_input", "选的人员不存在或已离职,请刷新页面");
    }
    return { departments, users };
  }

  private async audienceView(audience: Audience): Promise<AudienceView> {
    const { directory } = this.adapters;
    return {
      departments: await Promise.all(
        audience.departments.map(async (d) => ({ ...d, name: (await directory.departmentNameOf(d.id)) ?? d.id })),
      ),
      users: await Promise.all(
        audience.users.map(async (id) => ({ id, name: (await directory.nameOf(id)) ?? id, active: await directory.isActive(id) })),
      ),
    };
  }

  /** 审计日志里记的名单:写当时的名称,以后部门改名、人员离职也看得懂 */
  private async audienceSummary(audience: Audience): Promise<{ departments: string[]; users: string[] }> {
    const view = await this.audienceView(audience);
    return {
      departments: view.departments.map((d) => (d.includeSub ? `${d.name}(含下级)` : d.name)),
      users: view.users.map((u) => u.name),
    };
  }

  /**
   * 选“指定范围”时用的组织架构:全部部门和在职人员(只有姓名和部门,不含手机号、工号)。
   * 任何登录的员工都能读,和钉钉里能看到的通讯录差不多
   */
  async audiencePicker(): Promise<{
    departments: { id: string; parentId: string | null; name: string }[];
    users: { id: string; name: string; departmentIds: string[] }[];
  }> {
    const { directory } = this.adapters;
    const users = (await directory.listUsers()).filter((u) => u.active);
    return {
      departments: await directory.listDepartments(),
      users: users.map((u) => ({ id: u.id, name: u.name, departmentIds: u.departmentIds })),
    };
  }

  /**
   * 负责人本人、他的上级(allowAdmin 时还有平台管理员)能看的应用;别人的应用一律当作不存在。
   * 管理员只在控制台网页上放行:个人令牌(agent)拿不到别人应用的详情
   */
  async viewableApp(user: User, appName: string, allowAdmin = false): Promise<AppRecord> {
    const app = await this.store.getApp(appName);
    const role = app && (await this.viewerRoleOf(user, app));
    if (!app || !role || (role === "admin" && !allowAdmin)) throw new UserError("not_found", `应用 ${appName} 不存在`);
    return app;
  }

  /** 负责人优先于上级,上级优先于管理员;都不是时为空 */
  private async viewerRoleOf(user: User, app: AppRecord): Promise<MyAppView["viewerRole"] | undefined> {
    if (app.ownerId === user.id) return "owner";
    if (await this.adapters.directory.isManagerOf(user.id, app.ownerId)) return "manager";
    return user.isAdmin ? "admin" : undefined;
  }

  private appView(app: AppRecord): AppView {
    const view = toAppView(app, this.appUrl(app.host));
    // 监控每分钟才跑一轮:刚停用、下线的应用不再显示故障
    const outage = view.live && !view.disabled && !view.unpublished ? this.config.outageOf?.(app.name) : undefined;
    return { ...view, ...(outage ? { outage: { since: outage.since.toISOString(), reason: outage.reason } } : {}) };
  }

  private async toMyAppView(user: User, app: AppRecord): Promise<MyAppView> {
    return {
      ...this.appView(app),
      ownerId: app.ownerId,
      ownerName: (await this.adapters.directory.nameOf(app.ownerId)) ?? app.ownerId,
      isOwner: app.ownerId === user.id,
      // 列表里只有自己和下级的应用,不会是 admin;详情页可能是
      viewerRole: (await this.viewerRoleOf(user, app)) ?? "manager",
    };
  }

  private async ownApp(user: User, appName: string): Promise<AppRecord> {
    const app = await this.store.getApp(appName);
    if (!app || app.ownerId !== user.id) throw new UserError("not_found", `应用 ${appName} 不存在`);
    return app;
  }

  private appUrl(host: string): string {
    return `${this.config.appsUrlScheme ?? "https"}://${host}`;
  }

  /** 等待某次发布的后台执行告一段落(测试用) */
  async settle(releaseId: string): Promise<void> {
    await this.running.get(releaseId);
  }

  /** 在后台推进发布 */
  private schedule(releaseId: string, start = () => this.engine.run(releaseId)): void {
    const task = start()
      .catch((err) => console.error(`发布单 ${releaseId} 执行出错`, err))
      .then(() => this.cleanupArchives(releaseId))
      .then(() => this.cleanupImages(releaseId))
      .finally(() => {
        if (this.running.get(releaseId) === task) this.running.delete(releaseId);
      });
    this.running.set(releaseId, task);
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** zip 文件以 "PK\x03\x04" 开头 */
function isZip(data: Buffer): boolean {
  return data.length > 4 && data.readUInt32LE(0) === 0x04034b50;
}

function requireAdmin(user: User): void {
  if (!user.isAdmin) throw new UserError("forbidden", "只有平台管理员可以执行这个操作");
}

/** 停用、恢复、彻底删除只能由管理员本人在网页上做,不能经过 agent */
function requireAdminOnWeb(user: User): void {
  if (user.agent !== undefined) throw new UserError("forbidden", "这个操作只能由平台管理员在 Ferry 控制台网页上完成");
  requireAdmin(user);
}

interface VisibilityOptions {
  allowManager?: boolean;
  audience?: Audience;
}

function staleError(): UserError {
  return new UserError("conflict", "应用刚刚有变化,这次没有执行");
}

/** 确认后执行的操作,审计里写明是哪个 agent 发起的、对应哪张确认单 */
function confirmedBy(record?: ConfirmationRecord): Record<string, unknown> {
  if (!record) return {};
  return { confirmationId: record.id, ...(record.agent !== undefined ? { agent: record.agent } : {}) };
}

/** 各个操作由哪个工具重新发起 */
const REQUEST_TOOL: Record<ConfirmationChange["operation"], string> = {
  unpublish: "unpublish_app",
  rollback: "rollback_app",
  visibility: "set_visibility",
};

function confirmationNextAction(status: ConfirmationStatus, change: ConfirmationChange): string {
  const tool = REQUEST_TOOL[change.operation];
  switch (status) {
    case "pending":
      return (
        "还没有执行,应用没有变化。把 confirmUrl 发给用户,请他在浏览器里打开、登录后自己确认(10 分钟内有效)。" +
        "不要自己打开链接或代替用户点确认。用户说处理好了之后,用 get_confirmation 查结果"
      );
    case "executing":
      return "用户已确认,正在执行,几秒后再用 get_confirmation 查询";
    case "done":
      if (change.operation === "rollback") return "用户已确认,回滚已经开始。用 get_publish_status 查询 releaseId 的进度";
      if (change.operation === "unpublish") return "用户已确认,应用已下线,数据保留,重新发布即可恢复。告诉用户";
      return `用户已确认,可见范围已改为 ${change.to}。告诉用户,并把 app.yaml 的 visibility 改成一致`;
    case "failed":
      // 已标记下线、剩下的没做完时,再下线一次会接着做完,不用再确认
      if (change.operation === "unpublish") {
        return (
          "用户已确认,但下线没有全部完成,原因见 reason。告诉用户,用 list_my_apps 看应用现在的状态:" +
          "已经下线的,等平台恢复后再调用一次 unpublish_app,会把剩下的做完,不用再确认;还没下线的,用户还需要时再重新发起"
        );
      }
      return "用户已确认,但执行没有成功,原因见 reason。告诉用户,先用 list_my_apps 看应用现在的状态,不要直接重试";
    case "rejected":
      return "用户拒绝了,应用没有变化。不要再次发起,除非用户重新要求";
    case "expired":
      return `确认链接已过期,应用没有变化。用户还需要时再调用 ${tool} 重新发起`;
    case "invalid":
      return `发起之后应用有变化(见 reason),这张确认单已作废,没有执行。用户还需要时再调用 ${tool} 重新发起`;
  }
}

/** 首次上线时接在“发布成功”后面:可见范围还要用户确认 */
function firstLiveNextAction(view: ConfirmationView, current?: AppVisibility): string {
  switch (view.status) {
    case "pending":
      return (
        `。现在只有用户自己和他的上级能打开;app.yaml 里的可见范围(${view.to})要用户确认后才生效:` +
        "把 confirmation.confirmUrl 一起发给用户,请他在浏览器里打开并确认(10 分钟内有效),不要自己打开或代替用户点确认"
      );
    case "done":
      return `。用户已确认,可见范围已改为 ${view.to}`;
    case "executing":
      return "";
    default:
      // 负责人没点链接,自己在控制台上改好了:确认单作废,但范围已经是要的
      if (current === view.to) return `。可见范围已经是 ${view.to},不用再确认`;
      return `。app.yaml 里的可见范围(${view.to})没有生效,情况见 confirmation;用户需要时用 set_visibility 重新发起`;
  }
}

const VISIBILITY_TEXT: Record<AppVisibility, string> = { self: "仅自己", department: "本部门", company: "全公司", custom: "指定范围" };
export const MAX_AUDIENCE_DEPARTMENTS = 100;
export const MAX_AUDIENCE_USERS = 500;

/** 给一次请求用的组织架构:只读的查询按参数缓存结果(存的是 Promise,并发的同一查询也只做一次) */
function memoDirectory(directory: Directory): Directory {
  const caches = new Map<string, Map<string, Promise<unknown>>>();
  const memo =
    <A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      let cache = caches.get(name);
      if (!cache) caches.set(name, (cache = new Map()));
      const key = args.join("\0");
      let hit = cache.get(key) as Promise<R> | undefined;
      if (!hit) cache.set(key, (hit = fn(...args)));
      return hit;
    };
  // 组织架构多半是类的实例,方法在原型上:用它做原型,没缓存的方法照常可用
  return Object.assign(Object.create(directory) as Directory, {
    departmentsOf: memo("departmentsOf", (id: string) => directory.departmentsOf(id)),
    ancestorsOf: memo("ancestorsOf", (id: string) => directory.ancestorsOf(id)),
    isManagerOf: memo("isManagerOf", (m: string, u: string) => directory.isManagerOf(m, u)),
    isWithin: memo("isWithin", (d: string, a: string) => directory.isWithin(d, a)),
    nameOf: memo("nameOf", (id: string) => directory.nameOf(id)),
    departmentNameOf: memo("departmentNameOf", (id: string) => directory.departmentNameOf(id)),
  });
}

async function filterAsync<T>(items: T[], keep: (item: T) => Promise<boolean>): Promise<T[]> {
  const flags = await Promise.all(items.map(keep));
  return items.filter((_, i) => flags[i]);
}

function toAppView(app: AppRecord, url: string): AppView {
  return {
    name: app.name,
    url,
    visibility: app.visibility,
    live: app.liveVersion !== undefined,
    disabled: app.disabled !== undefined,
    unpublished: app.unpublishedAt !== undefined,
    disabledReason: app.disabled?.reason,
  };
}

function toView(release: ReleaseRecord): ReleaseView {
  return {
    releaseId: release.id,
    kind: release.kind,
    app: release.appName,
    state: release.state,
    done: isTerminal(release.state),
    url: release.url,
    error: release.error,
    nextAction: nextAction(release),
  };
}

function nextAction(release: ReleaseRecord): string {
  if (release.kind === "rollback") {
    switch (release.state) {
      case "LIVE":
        return `回滚成功,线上已恢复为之前的版本。告诉用户访问地址 ${release.url},并提醒数据库没有回滚`;
      case "FAILED":
        return "回滚没有成功,线上仍是原来的版本。不要修改代码,把情况告诉用户";
      default:
        return "回滚进行中,几秒后再查询";
    }
  }
  switch (release.state) {
    case "LIVE":
      return `发布成功,把访问地址 ${release.url} 告诉用户`;
    case "FAILED_FIXABLE":
      return "根据 error 里的日志和提示修复代码,然后重新走一遍 prepare_app、上传、publish_app";
    case "ROLLED_BACK":
      return "新版本有问题,线上已恢复为上一个版本。根据 error 修复后重新走一遍 prepare_app、上传、publish_app";
    case "FAILED":
      if (release.error?.type === "backup_failed") {
        return "不要修改代码,也不要马上重新发布。告诉用户迁移前备份数据库失败、平台管理员已收到告警;等管理员处理好、用户让你再发布时再重新发布";
      }
      return "不要再重试。用通俗的话向用户说明原因,并建议联系平台管理员";
    default:
      return "发布进行中,几秒后再查询";
  }
}
