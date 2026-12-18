import type { AlertNotice, Notice } from "../notify/store";
import type { Notifier } from "./types";

/**
 * 把通知(给负责人的通知、给管理员的告警)打印到服务日志里(NOTIFY_VIA=log)。
 * 站内通知(任务 3.12)之外的又一份记录,接入日志系统后可以按关键字告警
 */
export class LogNotifier implements Notifier {
  async notify(userId: string, notice: Notice): Promise<void> {
    console.log(`[通知 → ${userId}] ${notice.message}`);
  }

  async alert(alert: AlertNotice, adminIds: readonly string[]): Promise<void> {
    console.log(`[告警 → ${adminIds.join(",") || "没有平台管理员"}] ${alert.message}`);
  }
}
