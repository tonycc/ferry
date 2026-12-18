<script setup lang="ts">
import { Bell } from "@element-plus/icons-vue";
import { ElMessage } from "element-plus";
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { api, type NotificationItem } from "../api";
import { relativeTime, time } from "../labels";
import { loadNotificationSummary, notificationLink, notificationSummary } from "../notifications";
import { me } from "../session";

/** 顶栏的通知铃铛:未读数,点开是通知列表(任务 3.12) */
const router = useRouter();
const open = defineModel<boolean>("open", { default: false });
const items = ref<NotificationItem[]>([]);
const loading = ref(false);
/** 还有更早的 */
const more = ref(false);
const PAGE = 30;

async function load(append = false) {
  loading.value = true;
  try {
    const before = append ? items.value.at(-1)?.id : undefined;
    const { items: page } = await api.get<{ items: NotificationItem[] }>(`/api/notifications${before ? `?before=${before}` : ""}`);
    items.value = append ? [...items.value, ...page] : page;
    more.value = page.length === PAGE;
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    loading.value = false;
  }
}

async function markRead(n: NotificationItem) {
  if (n.read) return;
  n.read = true;
  await api.post(`/api/notifications/${n.id}/read`).catch(() => undefined);
  void loadNotificationSummary().catch(() => undefined);
}

async function readAll() {
  await api.post("/api/notifications/read-all").catch((err: Error) => ElMessage.error(err.message));
  for (const n of items.value) n.read = true;
  void loadNotificationSummary().catch(() => undefined);
}

async function resolve(n: NotificationItem) {
  try {
    await api.post(`/api/notifications/${n.id}/resolve`);
    n.read = true;
    n.resolvedAt = new Date().toISOString();
    n.resolvedByName = me.value?.name;
    await loadNotificationSummary();
  } catch (err) {
    ElMessage.error((err as Error).message);
  }
}

function go(n: NotificationItem) {
  void markRead(n);
  const link = notificationLink(n, !!me.value?.isAdmin);
  if (!link) return;
  open.value = false;
  void router.push(link);
}

const openAlert = (n: NotificationItem) => n.alert && !n.resolvedAt;
/** 没处理的告警:读过了也一直在铃铛上标出,直到有管理员标为已处理 */
const openAlertCount = computed(() => notificationSummary.value.openAlerts.length);
</script>

<template>
  <el-popover v-model:visible="open" trigger="click" placement="bottom-end" :width="380" popper-class="notification-popper" @show="load()">
    <template #reference>
      <button
        type="button"
        class="bell"
        :class="{ open, alerting: openAlertCount > 0 }"
        :aria-label="`通知,${notificationSummary.unread} 条未读${openAlertCount > 0 ? `,${openAlertCount} 条告警没处理` : ''}`"
      >
        <el-icon :size="17"><Bell /></el-icon>
        <span v-if="notificationSummary.unread > 0" class="bell-count">{{ notificationSummary.unread > 99 ? "99+" : notificationSummary.unread }}</span>
        <span v-else-if="openAlertCount > 0" class="bell-dot" />
      </button>
    </template>

    <div class="panel-head">
      <span class="panel-head-title">通知</span>
      <el-button link type="primary" size="small" :disabled="notificationSummary.unread === 0" @click="readAll">全部标为已读</el-button>
    </div>
    <div v-loading="loading && items.length === 0" class="list">
      <div
        v-for="n in items"
        :key="n.id"
        class="item"
        :class="{ unread: !n.read, linked: !!notificationLink(n, !!me?.isAdmin), alert: openAlert(n) }"
        @click="go(n)"
      >
        <span class="dot" aria-hidden="true" />
        <div class="body">
          <p class="message">{{ n.message }}</p>
          <div class="meta">
            <span :title="time(n.at)">{{ relativeTime(n.at) }}</span>
            <template v-if="n.alert">
              <span v-if="n.resolvedAt" class="resolved">
                {{ n.resolvedByName ? `${n.resolvedByName} 已处理` : (n.resolvedNote ?? "已恢复") }}
              </span>
              <el-button v-else link type="primary" size="small" @click.stop="resolve(n)">标为已处理</el-button>
            </template>
          </div>
        </div>
      </div>
      <p v-if="!loading && items.length === 0" class="empty">没有通知</p>
      <div v-if="more" class="more">
        <el-button link size="small" :loading="loading" @click="load(true)">更早的</el-button>
      </div>
    </div>
  </el-popover>
</template>

<style scoped>
/* 和顶栏的快速跳转按钮同高、同样的边框 */
.bell {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  padding: 0;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg-page);
  color: var(--color-text-secondary);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}
.bell:hover,
.bell.open {
  border-color: var(--color-brand-border);
  background: #fff;
  color: var(--color-brand);
}
.bell.alerting { border-color: #FCA5A5; color: #DC2626; }
.bell-dot {
  position: absolute;
  top: -4px;
  right: -4px;
  width: 10px;
  height: 10px;
  border: 2px solid #fff;
  border-radius: 50%;
  background: #EF4444;
}
.bell-count {
  position: absolute;
  top: -6px;
  right: -7px;
  min-width: 17px;
  height: 17px;
  padding: 0 5px;
  border: 2px solid #fff;
  border-radius: 999px;
  background: #EF4444;
  color: #fff;
  font-size: 10px;
  font-weight: 600;
  line-height: 13px;
  text-align: center;
  box-sizing: border-box;
}
.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 4px 8px;
  border-bottom: 1px solid var(--color-border);
}
.panel-head-title { color: var(--color-text-heading); font-size: 14px; font-weight: 600; }
.list { max-height: min(460px, 70vh); min-height: 60px; overflow-y: auto; }
.item {
  display: flex;
  gap: 10px;
  padding: 10px 6px;
  border-bottom: 1px solid #F1F5F9;
  border-radius: 6px;
}
.item.linked { cursor: pointer; }
.item.linked:hover { background: var(--color-bg-page); }
.dot { flex-shrink: 0; width: 7px; height: 7px; margin-top: 7px; border-radius: 50%; background: transparent; }
.item.unread .dot { background: var(--color-brand); }
.item.alert .dot { background: #EF4444; }
.body { flex: 1; min-width: 0; }
.message {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: 13px;
  line-height: 1.55;
  word-break: break-all;
}
.item.unread .message { color: var(--color-text-heading); }
.meta { display: flex; align-items: center; gap: 10px; margin-top: 3px; color: var(--color-text-muted); font-size: 12px; }
.resolved { color: var(--color-text-muted); }
.empty { margin: 0; padding: 24px 0; color: var(--color-text-muted); font-size: 13px; text-align: center; }
.more { padding-top: 6px; text-align: center; }
</style>
