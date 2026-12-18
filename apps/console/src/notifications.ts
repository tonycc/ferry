import { ref } from "vue";
import { api, type NotificationItem, type NotificationSummary } from "./api";

/** 顶栏的未读数和管理员页顶的告警提示;铃铛和 App.vue 共用 */
export const notificationSummary = ref<NotificationSummary>({ unread: 0, openAlerts: [] });

export async function loadNotificationSummary(): Promise<void> {
  notificationSummary.value = await api.get<NotificationSummary>("/api/notifications/summary");
}

/**
 * 通知能点到哪里;点不到(看不了的页面)时返回 undefined。
 * 转出的应用自己已经打不开;删除的应用只有管理员能在审计日志里查到
 */
export function notificationLink(n: NotificationItem, isAdmin: boolean): string | undefined {
  if (!n.appName) return undefined;
  const app = encodeURIComponent(n.appName);
  if (n.kind === "app.transfer_out") return undefined;
  if (n.kind === "app.deleted") return isAdmin ? `/audit?app=${app}` : undefined;
  if (n.alert) return isAdmin ? `/apps/${app}?from=admin` : undefined;
  return `/apps/${app}`;
}
