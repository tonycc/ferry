import type { Notifier } from "../adapters/types";
import { shortTime } from "../dingtalk/settings";
import type { AlertNotice, Notice, NoticeKind } from "./store";

/**
 * 推送到钉钉工作通知的类型:别人对你的应用做了什么、平台告警。
 * 发布结果、自己下线这些是用户自己在 agent 里发起的,当场就知道,不推送
 */
const PUSHED: ReadonlySet<NoticeKind> = new Set<NoticeKind>([
  "app.visibility",
  "app.disabled",
  "app.enabled",
  "app.deleted",
  "app.transfer_in",
  "app.transfer_out",
  "alert",
  "alert.company",
]);

/** 钉钉消息内容最长 2048 字节,留出前缀、链接和时间的余量 */
const MAX_MESSAGE_BYTES = 1500;

export interface DingTalkNotifierOptions {
  /** 当前的发送方法;没配好(没凭据、没 AgentId)时返回 undefined,不推送 */
  messenger: () => { send(userIds: readonly string[], content: string): Promise<void> } | undefined;
  /** Ferry 用户 → 钉钉 userid;不是从钉钉同步来的人返回 undefined */
  dingtalkIdOf: (userId: string) => string | undefined;
  /** 控制台地址,推送里附上链接;不传时不带链接 */
  consoleUrl?: string;
  now?: () => Date;
}

/**
 * 把站内通知同时推送到钉钉工作通知(任务 3.12)。NotificationCenter 在存进数据库后调用它,
 * 出错由 NotificationCenter 记日志,不影响站内通知
 */
export class DingTalkNotifier implements Notifier {
  constructor(private readonly options: DingTalkNotifierOptions) {}

  async notify(userId: string, notice: Notice): Promise<void> {
    if (!PUSHED.has(notice.kind)) return;
    const messenger = this.options.messenger();
    const target = this.options.dingtalkIdOf(userId);
    if (!messenger || !target) return;
    await messenger.send([target], this.content(notice.message));
  }

  /** 一条告警一次发给全部有钉钉账号的管理员 */
  async alert(alert: AlertNotice, adminIds: readonly string[]): Promise<void> {
    if (!PUSHED.has(alert.kind)) return;
    const messenger = this.options.messenger();
    if (!messenger) return;
    const targets = [...new Set(adminIds.flatMap((id) => this.options.dingtalkIdOf(id) ?? []))];
    if (targets.length === 0) return;
    await messenger.send(targets, this.content(`告警:${alert.message}`));
  }

  private content(message: string): string {
    const link = this.options.consoleUrl ? `\n${this.options.consoleUrl.replace(/\/+$/, "")}/console/` : "";
    const at = shortTime((this.options.now ?? (() => new Date()))());
    return `【Ferry】${truncate(message, MAX_MESSAGE_BYTES)}${link}\n${at}`;
  }
}

function truncate(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let out = "";
  for (const ch of text) {
    if (Buffer.byteLength(out + ch) > maxBytes - 3) break;
    out += ch;
  }
  return `${out}…`;
}
