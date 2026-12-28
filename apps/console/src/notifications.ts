import { ref } from "vue";
import { api, type NotificationItem, type NotificationSummary } from "./api";

/** 顶栏的未读数和管理员页顶的告警提示;铃铛和 App.vue 共用 */
export const notificationSummary = ref<NotificationSummary>({ unread: 0, openAlerts: [] });

export async function loadNotificationSummary(): Promise<void> {
  notificationSummary.value = await api.get<NotificationSummary>("/api/notifications/summary");
}

type Kind = NotificationItem["kind"];

/** 通知类型的名称,按收件人分组(“消息通知”页用) */
export const NOTICE_KIND_GROUPS: { label: string; kinds: [Kind, string][] }[] = [
  {
    label: "应用负责人",
    kinds: [
      ["release.live", "发布成功"],
      ["release.failed", "发布或回滚失败"],
      ["app.down", "应用无法访问"],
      ["app.recovered", "应用恢复访问"],
      ["app.storage", "文件空间快用完或已用完"],
      ["app.unpublished", "应用下线"],
      ["app.disabled", "被管理员停用"],
      ["app.enabled", "停用后恢复"],
      ["app.notify", "应用发钉钉通知被关闭或恢复"],
      ["app.deleted", "被管理员删除"],
      ["app.visibility", "可见范围被上级或管理员修改"],
      ["app.transfer_in", "应用转给自己"],
      ["app.transfer_out", "应用从自己名下转出"],
    ],
  },
  {
    label: "平台管理员",
    kinds: [
      ["alert", "平台告警"],
      ["alert.company", "应用改为全公司可见"],
    ],
  },
];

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
