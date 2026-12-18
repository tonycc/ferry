<script setup lang="ts">
import { ElMessage } from "element-plus";
import { computed, onMounted, ref } from "vue";
import { api, ApiError, type NotificationItem } from "../api";
import { NOTICE_KIND_GROUPS } from "../notifications";

/** 消息通知(任务 3.12):每种通知都在控制台铃铛里;管理员选择哪些同时推送到钉钉 */
type Kind = NotificationItem["kind"];
interface AppNotify {
  enabled: boolean;
  dailyLimit: number;
}
interface SettingsView {
  pushKinds: Kind[];
  /** 应用发钉钉通知(任务 3.17) */
  appNotify: AppNotify;
  dingtalkReady: boolean;
}

const settings = ref<SettingsView>();
const pushKinds = ref<Kind[]>([]);
const loading = ref(true);
const saving = ref(false);
const appNotify = ref<AppNotify>({ enabled: true, dailyLimit: 500 });
const savingApp = ref(false);
const forbidden = ref(false);

const rows = NOTICE_KIND_GROUPS.flatMap((g) => g.kinds.map(([kind, name]) => ({ kind, name, recipient: g.label })));
const changed = computed(() => {
  const saved = settings.value?.pushKinds ?? [];
  return pushKinds.value.length !== saved.length || pushKinds.value.some((k) => !saved.includes(k));
});

const appChanged = computed(() => {
  const saved = settings.value?.appNotify;
  return !!saved && (saved.enabled !== appNotify.value.enabled || saved.dailyLimit !== appNotify.value.dailyLimit);
});

function apply(view: SettingsView) {
  settings.value = view;
  pushKinds.value = [...view.pushKinds];
  appNotify.value = { ...view.appNotify };
}

async function load() {
  loading.value = true;
  try {
    apply(await api.get<SettingsView>("/api/admin/notification-settings"));
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    else ElMessage.error((err as Error).message);
  } finally {
    loading.value = false;
  }
}

/** 收件人一列按组合并 */
function span({ rowIndex, columnIndex }: { rowIndex: number; columnIndex: number }): [number, number] {
  if (columnIndex !== 1) return [1, 1];
  let start = 0;
  for (const g of NOTICE_KIND_GROUPS) {
    if (rowIndex === start) return [g.kinds.length, 1];
    if (rowIndex < start + g.kinds.length) return [0, 0];
    start += g.kinds.length;
  }
  return [1, 1];
}

function toggle(kind: Kind, on: boolean) {
  pushKinds.value = on ? [...pushKinds.value, kind] : pushKinds.value.filter((k) => k !== kind);
}

async function save() {
  saving.value = true;
  try {
    // 只更新这个面板:另一个面板里没保存的改动留着
    const view = await api.post<SettingsView>("/api/admin/notification-settings", { pushKinds: pushKinds.value });
    settings.value = { ...view, appNotify: settings.value?.appNotify ?? view.appNotify };
    pushKinds.value = [...view.pushKinds];
    ElMessage.success("已保存");
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    saving.value = false;
  }
}

async function saveAppNotify() {
  savingApp.value = true;
  try {
    const view = await api.post<SettingsView>("/api/admin/notification-settings", { appNotify: appNotify.value });
    settings.value = { ...view, pushKinds: settings.value?.pushKinds ?? view.pushKinds };
    appNotify.value = { ...view.appNotify };
    ElMessage.success("已保存");
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    savingApp.value = false;
  }
}

onMounted(() => void load());
</script>

<template>
  <section class="ops-page">
    <el-result v-if="forbidden" icon="warning" title="只有平台管理员可以使用这个页面" />
    <div v-else v-loading="loading" class="content-panel">
      <div class="panel-toolbar">
        <div class="panel-title">通知类型</div>
        <el-button type="primary" :loading="saving" :disabled="!changed" @click="save">保存</el-button>
      </div>
      <el-alert v-if="settings && !settings.dingtalkReady" type="info" :closable="false" show-icon class="gap">
        <template #title>钉钉推送还没接通：在<router-link to="/dingtalk">钉钉</router-link>页配置应用凭据并填写 AgentId 后，打开的通知会推送到钉钉。</template>
      </el-alert>
      <el-table class="data-table" :data="rows" :span-method="span">
        <el-table-column prop="name" label="通知" min-width="200" />
        <el-table-column prop="recipient" label="收件人" width="140" />
        <el-table-column label="控制台" width="100" align="center">
          <span class="always">始终</span>
        </el-table-column>
        <el-table-column label="钉钉" width="100" align="center">
          <template #default="{ row }">
            <el-switch :model-value="pushKinds.includes(row.kind)" :aria-label="`${row.name}推送到钉钉`" @update:model-value="(on: string | number | boolean) => toggle(row.kind, !!on)" />
          </template>
        </el-table-column>
      </el-table>
    </div>
    <div v-if="!forbidden" v-loading="loading" class="content-panel">
      <div class="panel-toolbar">
        <div class="panel-title">应用发送的通知</div>
        <el-button type="primary" :loading="savingApp" :disabled="!appChanged" @click="saveAppNotify">保存</el-button>
      </div>
      <el-form label-width="160px" class="app-notify">
        <el-form-item label="允许应用发钉钉通知">
          <el-switch v-model="appNotify.enabled" />
        </el-form-item>
        <el-form-item label="每个应用 24 小时上限">
          <el-input-number v-model="appNotify.dailyLimit" :min="1" :max="100000" :step="100" :disabled="!appNotify.enabled" />
          <span class="unit">人次</span>
        </el-form-item>
      </el-form>
    </div>
  </section>
</template>

<style scoped>
.gap { margin-bottom: 12px; }
.always { color: var(--color-text-muted); font-size: 12px; }
.content-panel + .content-panel { margin-top: 16px; }
.app-notify { padding: 8px 0; }
.unit { margin-left: 8px; color: var(--color-text-muted); }
</style>
