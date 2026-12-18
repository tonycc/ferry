import type { Contacts, ContactsDepartment, ContactsUser } from "../org/dingtalk";

/** 通讯录的数据来源:每次返回完整的一份。测试用假实现 */
export interface ContactsSource {
  fetch(): Promise<Contacts>;
}

/** 发钉钉工作通知(任务 3.12) */
export interface WorkNoticeSender {
  /** 以 agentId 这个应用的名义给这些钉钉 userid 发一条文本工作通知 */
  sendWorkNotice(agentId: string, userIds: readonly string[], content: string): Promise<void>;
}

/** “测试连接”的结果:只调几次接口,看凭据、权限范围和手机号权限是否都对 */
export interface ConnectionCheck {
  /** 最上级部门(dept_id 1)的名称,就是企业名称 */
  rootName: string;
  /** 最上级部门下面的直属子部门数 */
  subDepartments: number;
  /** 抽查的人数(最上级部门的直属成员,没有时取第一个子部门),和其中有手机号的人数 */
  sampled: number;
  withMobile: number;
}

export interface DingTalkOptions {
  /** 钉钉开发者后台的 Client ID(原 AppKey)和 Client Secret(原 AppSecret) */
  appKey: string;
  appSecret: string;
  /** 旧版服务端接口的地址,测试时换成本地的假钉钉 */
  apiUrl?: string;
  /** 取 accessToken 的新版接口地址 */
  tokenUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** 两次调用之间至少隔多久。钉钉每个应用每个接口每秒最多 20 次,留一半余量 */
  minIntervalMs?: number;
}

/** 根部门的 dept_id 固定是 1 */
const ROOT = "1";
/** 获取部门用户详情每页的人数 */
const PAGE_SIZE = 100;
/** 限流(应用维度 90018、全局 90002)和系统繁忙(-1):等 1 秒重试 */
const RETRYABLE = new Set([90018, 90002, -1]);
const MAX_RETRIES = 3;
/** accessToken 不合法(40014)或过期(42001);别的错误码文档里没写明是 token 的问题,不在这里重试 */
const BAD_TOKEN = new Set([40014, 42001]);
const TIMEOUT_MS = 20_000;
/** 发送工作通知每次最多 100 个接收人 */
const NOTICE_BATCH = 100;

/**
 * 从钉钉通讯录读出全部部门和人员。用的接口(按钉钉开放平台文档,2026-12 核对过;还没在真实企业上跑过):
 *
 * - POST https://api.dingtalk.com/v1.0/oauth2/accessToken {appKey, appSecret} → {accessToken, expireIn}(秒,一般 7200)
 * - POST /topapi/v2/department/listsubid {dept_id} → result.dept_id_list:逐层取子部门,根部门是 1
 * - POST /topapi/v2/department/get {dept_id} → result.name、result.parent_id
 * - POST /topapi/v2/user/list {dept_id, cursor, size, contain_access_limit} → result.list、has_more、next_cursor。
 *   只返回直属这个部门的人,所以每个部门都要取;contain_access_limit 要传 true,
 *   否则“访问受限”的员工不返回,同步时会被当成离职。手机号要应用开通“企业员工手机号信息”权限才返回。
 *
 * 错误信息里不带 AppSecret、accessToken 和接口返回的人员数据。
 */
export class DingTalkContacts implements ContactsSource, WorkNoticeSender {
  private readonly apiUrl: string;
  private readonly tokenUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly minIntervalMs: number;
  private token: { value: string; expiresAt: number } | undefined;
  private lastCall = 0;

  constructor(private readonly options: DingTalkOptions) {
    this.apiUrl = (options.apiUrl ?? "https://oapi.dingtalk.com").replace(/\/+$/, "");
    this.tokenUrl = options.tokenUrl ?? "https://api.dingtalk.com/v1.0/oauth2/accessToken";
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.minIntervalMs = options.minIntervalMs ?? 100;
  }

  async fetch(): Promise<Contacts> {
    const departments: ContactsDepartment[] = [];
    const queue = [ROOT];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const detail = await this.call<{ name?: string; parent_id?: number | string }>("/topapi/v2/department/get", { dept_id: Number(id) });
      const name = detail.name?.trim();
      if (!name) throw new Error(`钉钉部门 ${id} 没有名称`);
      departments.push({ id, parentId: id === ROOT ? null : String(detail.parent_id ?? ""), name });
      const sub = await this.call<{ dept_id_list?: (number | string)[] }>("/topapi/v2/department/listsubid", { dept_id: Number(id) });
      queue.push(...(sub.dept_id_list ?? []).map(String));
    }

    const visible = new Set(departments.map((d) => d.id));
    const users = new Map<string, ContactsUser>();
    for (const department of departments) {
      let cursor = 0;
      for (;;) {
        const page = await this.call<UserPage>("/topapi/v2/user/list", {
          dept_id: Number(department.id),
          cursor,
          size: PAGE_SIZE,
          contain_access_limit: true,
        });
        for (const raw of page.list ?? []) {
          const id = raw.userid?.trim();
          if (!id || users.has(id)) continue;
          // 应用的通讯录权限范围只有一部分部门时,dept_id_list 里会有取不到的部门,去掉;都去掉了就算在这个部门
          const inScope = (raw.dept_id_list ?? []).map(String).filter((d) => visible.has(d));
          users.set(id, {
            id,
            name: raw.name?.trim() || id,
            ...(raw.mobile?.trim() ? { mobile: raw.mobile.trim() } : {}),
            ...(raw.job_number?.trim() ? { jobNumber: raw.job_number.trim() } : {}),
            departmentIds: inScope.length > 0 ? inScope : [department.id],
          });
        }
        if (page.has_more !== true && page.has_more !== "true") break;
        const next = Number(page.next_cursor);
        if (!Number.isFinite(next) || next <= cursor) throw new Error("钉钉返回的分页游标不对");
        cursor = next;
      }
    }
    return { departments, users: [...users.values()] };
  }

  /**
   * 测试连接:取 accessToken、读最上级部门和它的子部门、抽查一页人员。
   * 凭据不对、权限范围不含最上级部门时抛出错误(信息里不带密钥)
   */
  async check(): Promise<ConnectionCheck> {
    const root = await this.call<{ name?: string }>("/topapi/v2/department/get", { dept_id: Number(ROOT) });
    const sub = await this.call<{ dept_id_list?: (number | string)[] }>("/topapi/v2/department/listsubid", { dept_id: Number(ROOT) });
    const subIds = (sub.dept_id_list ?? []).map(String);
    let page = await this.call<UserPage>("/topapi/v2/user/list", { dept_id: Number(ROOT), cursor: 0, size: PAGE_SIZE, contain_access_limit: true });
    if ((page.list ?? []).length === 0 && subIds[0]) {
      page = await this.call<UserPage>("/topapi/v2/user/list", { dept_id: Number(subIds[0]), cursor: 0, size: PAGE_SIZE, contain_access_limit: true });
    }
    const list = page.list ?? [];
    return {
      rootName: root.name?.trim() || "(没有名称)",
      subDepartments: subIds.length,
      sampled: list.length,
      withMobile: list.filter((u) => u.mobile?.trim()).length,
    };
  }

  /**
   * 发工作通知:POST /topapi/message/corpconversation/asyncsend_v2 {agent_id, userid_list, msg}(2026-12 按文档核对)。
   * 接口返回成功只表示钉钉收下了这次发送任务:超出频率限制(同一人同样的内容一天一条、每人每天 500 条)时也返回成功,但收不到
   */
  async sendWorkNotice(agentId: string, userIds: readonly string[], content: string): Promise<void> {
    for (let i = 0; i < userIds.length; i += NOTICE_BATCH) {
      await this.call("/topapi/message/corpconversation/asyncsend_v2", {
        agent_id: Number(agentId),
        userid_list: userIds.slice(i, i + NOTICE_BATCH).join(","),
        msg: { msgtype: "text", text: { content } },
      });
    }
  }

  /** 调一个旧版服务端接口,返回 result。限流时等 1 秒重试,accessToken 失效时重新取一次 */
  private async call<T>(path: string, body: Record<string, unknown>): Promise<T> {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken();
      const json = await this.post(`${this.apiUrl}${path}?access_token=${encodeURIComponent(token)}`, body, path);
      const errcode = Number(json.errcode ?? 0);
      if (errcode === 0) return (json.result ?? {}) as T;
      if (BAD_TOKEN.has(errcode) && !refreshed) {
        refreshed = true;
        this.token = undefined;
        continue;
      }
      if (RETRYABLE.has(errcode) && attempt < MAX_RETRIES) {
        await this.sleep(1000);
        continue;
      }
      throw new Error(`钉钉接口 ${path} 返回错误 ${errcode}${typeof json.errmsg === "string" ? `: ${json.errmsg.slice(0, 200)}` : ""}`);
    }
  }

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value;
    const json = await this.post(this.tokenUrl, { appKey: this.options.appKey, appSecret: this.options.appSecret }, "accessToken");
    const value = typeof json.accessToken === "string" ? json.accessToken : "";
    if (!value) {
      const code = typeof json.code === "string" ? json.code : "没有返回 accessToken";
      throw new Error(`取钉钉 accessToken 失败: ${code}(检查 DINGTALK_APP_KEY、DINGTALK_APP_SECRET)`);
    }
    const seconds = Number(json.expireIn) || 7200;
    // 提前 5 分钟换新的
    this.token = { value, expiresAt: Date.now() + Math.max(60, seconds - 300) * 1000 };
    return value;
  }

  private async post(url: string, body: Record<string, unknown>, label: string): Promise<Record<string, unknown>> {
    const wait = this.lastCall + this.minIntervalMs - Date.now();
    if (wait > 0) await this.sleep(wait);
    this.lastCall = Date.now();
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      // 不带 URL:里面有 accessToken
      throw new Error(`连不上钉钉(${label}): ${(err as Error).name === "TimeoutError" ? "超时" : (err as Error).message}`);
    }
    const text = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      // IP 维度限流时钉钉返回一个 HTML 页面
      throw new Error(`钉钉接口(${label})返回的不是 JSON,HTTP ${response.status},可能触发了 IP 限流`);
    }
    if (!json || typeof json !== "object") throw new Error(`钉钉接口(${label})返回的格式不对`);
    // 取 accessToken 失败时是 HTTP 400 加 {code, message},交给调用方看 code
    if (!response.ok && !("code" in json)) throw new Error(`钉钉接口(${label})返回 HTTP ${response.status}`);
    return json as Record<string, unknown>;
  }
}

interface UserPage {
  has_more?: boolean | string;
  next_cursor?: number | string;
  list?: { userid?: string; name?: string; mobile?: string; job_number?: string; dept_id_list?: (number | string)[] }[];
}
