import type { Notifier } from "./adapters/types";
import type { AlertNotice } from "./notify/store";

export interface AlertsOptions {
  /** 同一类可以合并的告警,多久内只发一次 */
  cooldownMs?: number;
  now?: () => Date;
  /** 告警内容总是同时写进服务日志:没配置通知方式时通知发不出去,日志里还能看到 */
  log?: (message: string) => void;
}

interface ThrottleState {
  sentAt: number;
  suppressed: number;
  subjects: Set<string>;
  /** 上次发出的告警,补发汇总时引用 */
  message: string;
}

/**
 * 给平台管理员的告警(任务 3.5),通过和其他通知一样的渠道发给全体平台管理员(ADMIN_USERS 里的人和控制台上设的管理员):
 * 站内只存一份,所有管理员共用(任务 3.12)。发送失败只记日志,不影响调用它的发布流程。
 *
 * 三种发法:
 * - send:每次都发。发布连续失败、备份失败这类每次都是一件独立的事,不能被合并掉。
 * - throttled:同一个 key 在冷却期内只发一次,期间压下的次数和涉及的应用在下一次发出时一起报
 *   (比如部署平台出故障时,每个应用的发布都会失败)。冷却期过了还没有新的同类告警时,
 *   由 flush(定时调用)把压下的部分单独补发,免得问题停了以后管理员一直不知道影响了多少。
 * - jobStatus:后台定时任务从正常变成失败时告警一次,不会每分钟重复;恢复时把那条告警自动标为已处理。
 */
export class Alerts {
  private readonly cooldownMs: number;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  private readonly throttle = new Map<string, ThrottleState>();
  private readonly failingJobs = new Map<string, string>();

  /** 收告警的管理员;传函数时每次发送前现取(控制台上新设的管理员也能收到) */
  private readonly recipients: () => readonly string[];

  constructor(
    private readonly notifier: Notifier,
    adminIds: readonly string[] | (() => readonly string[]),
    options: AlertsOptions = {},
  ) {
    this.recipients = typeof adminIds === "function" ? adminIds : () => adminIds;
    this.cooldownMs = options.cooldownMs ?? 30 * 60_000;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? ((m) => console.error(m));
  }

  /** extra.kind 默认是 alert;appName 让控制台能点到应用 */
  async send(message: string, extra: Partial<Omit<AlertNotice, "message">> = {}): Promise<void> {
    this.log(`[告警] ${message}`);
    const adminIds = this.recipients();
    if (adminIds.length === 0) {
      this.log("没有平台管理员(ADMIN_USERS 为空,控制台上也没有设),上面的告警没有发给任何人");
    }
    // 没有管理员也存一份:以后设了管理员就能在控制台看到
    await this.notifier
      .alert({ kind: "alert", ...extra, message }, adminIds)
      .catch((err: unknown) => this.log(`发送告警失败: ${(err as Error).message ?? String(err)}`));
  }

  /** subject 是这次涉及的对象(如应用名),被压下时记下来,下一次发出时列出 */
  async throttled(key: string, message: string, subject?: string, appName?: string): Promise<void> {
    const now = this.now().getTime();
    const state = this.throttle.get(key);
    if (state && now - state.sentAt < this.cooldownMs) {
      state.suppressed++;
      if (subject) state.subjects.add(subject);
      this.log(`[告警,冷却期内不重复发送] ${message}`);
      return;
    }
    const summary = state ? this.summary(state, now) : "";
    this.throttle.set(key, { sentAt: now, suppressed: 0, subjects: new Set(), message });
    await this.send(summary ? `${message}(${summary})` : message, appName && !summary ? { appName } : {});
  }

  /**
   * 定时调用:冷却期已过、期间有被压下的同类告警、又没有新告警把它们带出去的,单独补发一条汇总。
   * 补发后重新开始一个冷却期
   */
  async flush(): Promise<void> {
    const now = this.now().getTime();
    for (const [key, state] of this.throttle) {
      if (state.suppressed === 0 || now - state.sentAt < this.cooldownMs) continue;
      const summary = this.summary(state, now);
      this.throttle.set(key, { sentAt: now, suppressed: 0, subjects: new Set(), message: state.message });
      await this.send(`${summary}。上次告警是:${state.message}`);
    }
  }

  private summary(state: ThrottleState, now: number): string {
    if (state.suppressed === 0) return "";
    const minutes = Math.round((now - state.sentAt) / 60_000);
    const subjects = state.subjects.size > 0 ? `,涉及 ${[...state.subjects].join("、")}` : "";
    return `上次告警后的 ${minutes} 分钟里还有 ${state.suppressed} 次同类问题${subjects}`;
  }

  /** 问题已经解决:处理这个 key 下还没处理的告警 */
  async resolve(key: string, note: string): Promise<void> {
    await this.notifier.resolveAlerts?.(key, note)
      .catch((err: unknown) => this.log(`自动处理告警失败: ${(err as Error).message ?? String(err)}`));
  }

  /** 后台任务每次运行后调用:error 为空表示这次成功 */
  async jobStatus(job: string, error?: string): Promise<void> {
    const wasFailing = this.failingJobs.has(job);
    const key = `job:${job}`;
    if (error) {
      if (wasFailing) return;
      this.failingJobs.set(job, error);
      await this.send(`${job}失败:${error}`, { key });
    } else {
      if (wasFailing) {
        this.failingJobs.delete(job);
        this.log(`[告警] ${job}已恢复正常`);
      }
      // 每次成功都处理一遍:Ferry 重启后内存里不记得失败过,数据库里的告警仍要在恢复时关掉
      await this.resolve(key, `${job}已恢复正常`);
    }
  }
}
