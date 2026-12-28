import type { Directory } from "../adapters/types";
import type { AppRecord } from "../workflow/store";
import type { NotificationStore } from "./store";

/**
 * 应用发钉钉通知(任务 3.17,方案见 docs/app-notify.md)。应用后端带着 Ferry 注入的令牌调用 /__ferry/notify,
 * 按 Ferry 用户 ID 指定收件人;这里换成钉钉 userid,以 Ferry 的钉钉应用发出。
 */

/** 每个应用 24 小时内最多发给多少人次(管理员没改过时) */
export const DEFAULT_APP_DAILY_LIMIT = 500;
/** 管理员能设的上限 */
export const MAX_APP_DAILY_LIMIT = 100_000;
/** 一次最多发给多少人(钉钉工作通知一次最多 100 人) */
export const APP_NOTIFY_MAX_RECIPIENTS = 100;
/** 正文最长字节数:钉钉文本消息最长 2048 字节,留出【应用名】和链接的余量 */
export const APP_NOTIFY_MAX_TEXT_BYTES = 1500;
const WINDOW_MS = 24 * 3600_000;
const STATS_DAYS = 7;

export interface AppNotifyInput {
  to: string[];
  text: string;
  link?: string;
}

export interface AppNotifyResult {
  sent: string[];
  skipped: { id: string; reason: "unavailable" | "no_dingtalk" }[];
}

/** 应用详情里的发送统计 */
export interface AppNotifyStats {
  /** 这个应用能不能发:平台管理员可以整体关掉(platformEnabled),也可以只关这一个应用(enabled) */
  enabled: boolean;
  platformEnabled: boolean;
  /** 最近 24 小时发出的人次和上限 */
  sentToday: number;
  dailyLimit: number;
  /** 最近 7 天发出的人次 */
  sentWeek: number;
  /** 最近 7 天整次没发出去的次数,按原因从多到少;reason 是返回给应用的 error */
  failuresWeek: { reason: string; count: number }[];
}

/** 整次失败:带 HTTP 状态码和给应用看的 error */
export class AppNotifyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface AppNotifierOptions {
  store: NotificationStore;
  /** 平台管理员在“消息通知”页的设置,每次现取 */
  settings: () => { enabled: boolean; dailyLimit: number };
  /** 钉钉工作通知的发送方法;没配好时返回 undefined */
  messenger: () => { send(userIds: readonly string[], content: string): Promise<void> } | undefined;
  directory: Directory;
  /** 这个人能不能打开这个应用(和登录网关的规则一样) */
  canView: (app: AppRecord, viewer: { id: string; departments: readonly string[] }) => Promise<boolean>;
  /** 令牌是不是这个应用的;没有 SECRETS_KEY 时不传,一律不认 */
  tokenMatches?: (app: AppRecord, token: string) => boolean;
  /** 应用地址,如 https://expense.apps.corp.example */
  appUrl: (app: AppRecord) => string;
  now?: () => Date;
}

export class AppNotifier {
  constructor(private readonly options: AppNotifierOptions) {}

  /**
   * 已经占了额度、还没写进发送记录的人数(按应用)。查记录、比上限、占额度在同一个应用的锁里做,
   * 写完记录才放掉:任何时候一次发送不是在这里就是在记录里(短暂两边都算,只会更严),并发请求不会一起超过上限。
   * 前提是同一时间只有一个 Ferry 实例(和发布一样)
   */
  private readonly reserved = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();

  private async locked<T>(appName: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(appName) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    this.locks.set(appName, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(appName) === tail) this.locks.delete(appName);
    }
  }

  private release(appName: string, n: number) {
    const left = (this.reserved.get(appName) ?? 0) - n;
    if (left > 0) this.reserved.set(appName, left);
    else this.reserved.delete(appName);
  }

  private now() {
    return (this.options.now ?? (() => new Date()))();
  }

  authenticate(app: AppRecord, token: string | undefined): boolean {
    return !!token && !!this.options.tokenMatches?.(app, token);
  }

  /** 参数校验:不合格时返回给人看的原因 */
  static parse(body: unknown): AppNotifyInput | string {
    if (typeof body !== "object" || body === null || Array.isArray(body)) return "请求体要是 JSON 对象:{ to, text, link? }";
    const { to, text, link } = body as Record<string, unknown>;
    if (!Array.isArray(to) || to.length === 0) return "to 要是非空的用户 ID 数组";
    if (to.length > APP_NOTIFY_MAX_RECIPIENTS) return `to 一次最多 ${APP_NOTIFY_MAX_RECIPIENTS} 个`;
    if (!to.every((id) => typeof id === "string" && id.length > 0 && id.length <= 200)) return "to 里每一项都要是用户 ID 字符串";
    if (new Set(to).size !== to.length) return "to 里有重复的用户 ID";
    if (typeof text !== "string" || text.trim() === "") return "text 不能为空";
    if (Buffer.byteLength(text) > APP_NOTIFY_MAX_TEXT_BYTES) return `text 最长 ${APP_NOTIFY_MAX_TEXT_BYTES} 字节(约 500 个汉字)`;
    if (link !== undefined && typeof link !== "string") return "link 要是字符串";
    return { to: to as string[], text: text.trim(), ...(link ? { link } : {}) };
  }

  /** 处理应用的一次调用(令牌已经核对过);整次没发出去的按原因计数 */
  async handle(app: AppRecord, body: unknown): Promise<AppNotifyResult> {
    try {
      const input = AppNotifier.parse(body);
      if (typeof input === "string") throw new AppNotifyError(400, "invalid_input", input);
      return await this.send(app, input);
    } catch (err) {
      if (err instanceof AppNotifyError) {
        // 计数写不进去不影响返回给应用的结果
        await this.options.store
          .addAppNotifyFailure(this.now(), app.name, err.code)
          .catch((e: Error) => console.error(`记录应用 ${app.name} 发通知失败次数时出错: ${e.message}`));
      }
      throw err;
    }
  }

  async stats(app: AppRecord): Promise<AppNotifyStats> {
    const { store } = this.options;
    const settings = this.options.settings();
    const now = this.now().getTime();
    // 应用彻底删除后可以同名重建:不把以前那个应用的算进来
    const weekStart = new Date(Math.max(now - STATS_DAYS * WINDOW_MS, app.createdAt.getTime()));
    const [sentToday, sentWeek, failuresWeek] = await Promise.all([
      store.appNotifySent(app.name, new Date(now - WINDOW_MS)),
      store.appNotifySent(app.name, weekStart),
      store.appNotifyFailures(app.name, weekStart),
    ]);
    return { enabled: !app.notifyOff, platformEnabled: settings.enabled, sentToday, dailyLimit: settings.dailyLimit, sentWeek, failuresWeek };
  }

  private async send(app: AppRecord, input: AppNotifyInput): Promise<AppNotifyResult> {
    const settings = this.options.settings();
    if (!settings.enabled) throw new AppNotifyError(403, "app_notify_off", "平台管理员关闭了应用发钉钉通知");
    if (app.notifyOff) throw new AppNotifyError(403, "app_notify_off", "平台管理员关闭了这个应用发钉钉通知");
    const base = this.options.appUrl(app);
    const link = input.link ?? `${base}/`;
    if (!sameOrigin(link, base)) throw new AppNotifyError(400, "invalid_input", `link 只能是这个应用自己的页面(${base}/ 下)`);
    // 正文里的网址钉钉也会显示成链接:同样只能是应用自己的,不能借 Ferry 的名义发钓鱼链接
    const foreign = foreignUrls(input.text, base);
    if (foreign.length > 0) {
      throw new AppNotifyError(400, "invalid_input", `text 里只能有这个应用自己的网址(${base}/ 下),不能有 ${foreign.join("、")}`);
    }
    const messenger = this.options.messenger();
    if (!messenger) throw new AppNotifyError(503, "dingtalk_unavailable", "Ferry 还没有配好钉钉工作通知,暂时发不了");

    const { directory } = this.options;
    const targets: string[] = [];
    const result: AppNotifyResult = { sent: [], skipped: [] };
    for (const id of input.to) {
      const viewable = (await directory.isActive(id)) && (await this.options.canView(app, { id, departments: await directory.departmentsOf(id) }));
      if (!viewable) {
        result.skipped.push({ id, reason: "unavailable" });
        continue;
      }
      const dingtalkId = directory.dingtalkIdOf?.(id);
      if (!dingtalkId) {
        result.skipped.push({ id, reason: "no_dingtalk" });
        continue;
      }
      targets.push(dingtalkId);
      result.sent.push(id);
    }
    const at = this.now();
    if (targets.length === 0) {
      await this.options.store.addAppNotifyLog({ at, appName: app.name, requested: input.to.length, sent: 0 });
      return result;
    }

    const count = targets.length;
    await this.locked(app.name, async () => {
      const used = (await this.options.store.appNotifySent(app.name, new Date(at.getTime() - WINDOW_MS))) + (this.reserved.get(app.name) ?? 0);
      if (used + count > settings.dailyLimit) {
        throw new AppNotifyError(
          429,
          "daily_limit",
          `这个应用 24 小时内最多发给 ${settings.dailyLimit} 人次,已经发了 ${used},这次要发 ${count},没有发送`,
        );
      }
      this.reserved.set(app.name, (this.reserved.get(app.name) ?? 0) + count);
    });
    let sent = 0;
    try {
      await messenger.send([...new Set(targets)], `【${app.name}】${input.text}\n${link}`);
      sent = count;
    } catch (err) {
      throw new AppNotifyError(502, "dingtalk_error", `钉钉没有发出去:${(err as Error).message}`);
    } finally {
      try {
        await this.options.store.addAppNotifyLog({ at, appName: app.name, requested: input.to.length, sent });
      } finally {
        this.release(app.name, count);
      }
    }
    return result;
  }
}

/** 正文里不是这个应用的网址(http://、https:// 开头,或 www. 开头的) */
function foreignUrls(text: string, base: string): string[] {
  const found = text.match(/(?:https?:\/\/|www\.)[^\s<>"'，。；、）)]+/gi) ?? [];
  return found.filter((url) => !sameOrigin(/^www\./i.test(url) ? `http://${url}` : url, base));
}

function sameOrigin(link: string, base: string): boolean {
  try {
    return new URL(link).origin === new URL(base).origin;
  } catch {
    return false;
  }
}
