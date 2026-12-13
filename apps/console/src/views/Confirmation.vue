<script setup lang="ts">
import { ElMessage } from "element-plus";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { api, ApiError, type Confirmation } from "../api";
import StatusTag from "../components/StatusTag.vue";
import VisibilityChip from "../components/VisibilityChip.vue";
import { OPERATION, time, type TagType } from "../labels";

/** agent 发起的操作,由负责人在这里确认或拒绝(任务 3.13) */
const props = defineProps<{ id: string }>();

const item = ref<Confirmation>();
const missing = ref(false);
const acting = ref<"approve" | "reject">();
let timer: ReturnType<typeof setTimeout> | undefined;

const url = computed(() => `/api/confirmations/${encodeURIComponent(props.id)}`);

async function load() {
  clearTimeout(timer);
  try {
    item.value = await api.get<Confirmation>(url.value);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) missing.value = true;
    else ElMessage.error((err as Error).message);
    return;
  }
  // 停在页面上时状态也要跟上:到期后按钮消失,别的窗口确认后看得到结果
  const { status, expiresAt } = item.value;
  if (status === "executing") timer = setTimeout(() => void load(), 2000);
  else if (status === "pending") timer = setTimeout(() => void load(), Math.max(1000, Date.parse(expiresAt) - Date.now() + 500));
}
watch(
  () => props.id,
  () => {
    item.value = undefined;
    missing.value = false;
    void load();
  },
  { immediate: true },
);
onBeforeUnmount(() => clearTimeout(timer));

async function act(action: "approve" | "reject") {
  if (acting.value) return;
  acting.value = action;
  clearTimeout(timer);
  try {
    item.value = await api.post<Confirmation>(`${url.value}/${action}`);
  } catch (err) {
    ElMessage.error((err as Error).message);
    await load();
  } finally {
    acting.value = undefined;
  }
}

const STATUS: Record<Confirmation["status"], [string, TagType]> = {
  pending: ["待确认", "warning"],
  executing: ["执行中", "primary"],
  done: ["已执行", "success"],
  failed: ["执行失败", "danger"],
  rejected: ["已拒绝", "info"],
  expired: ["已过期", "info"],
  invalid: ["已作废", "info"],
};
const status = computed<[string, TagType]>(() => {
  if (!item.value) return ["", "info"];
  return item.value.status === "done" && item.value.operation === "rollback" ? ["回滚已开始", "primary"] : STATUS[item.value.status];
});

/** 执行后不容易想到的后果 */
const EFFECT = {
  unpublish: "访问地址立即失效，数据保留，重新发布即可恢复",
  rollback: "只恢复代码，数据库不回滚",
  visibility: "",
} as const;
</script>

<template>
  <section class="ops-page">
    <el-result v-if="missing" icon="warning" title="没有这个确认请求，或者它不属于当前登录的账号" />
    <div v-else v-loading="!item" class="content-panel">
      <template v-if="item">
        <div class="panel-toolbar">
          <StatusTag :type="status[1]">{{ status[0] }}</StatusTag>
          <div v-if="item.status === 'pending'" class="filter-bar">
            <el-button :loading="acting === 'reject'" :disabled="!!acting" @click="act('reject')">拒绝</el-button>
            <el-button
              :type="item.operation === 'unpublish' ? 'danger' : 'primary'"
              :loading="acting === 'approve'"
              :disabled="!!acting"
              @click="act('approve')"
            >
              确认{{ OPERATION[item.operation] }}
            </el-button>
          </div>
        </div>
        <el-descriptions class="detail" :column="1" border>
          <el-descriptions-item label="应用">
            <router-link :to="`/apps/${item.app}`">{{ item.app }}</router-link>
          </el-descriptions-item>
          <el-descriptions-item label="操作">{{ OPERATION[item.operation] }}</el-descriptions-item>
          <el-descriptions-item v-if="item.operation === 'visibility'" label="可见范围">
            <span class="change"><VisibilityChip :value="item.from" /> → <VisibilityChip :value="item.to" /></span>
          </el-descriptions-item>
          <template v-if="item.operation === 'rollback'">
            <el-descriptions-item label="从">{{ time(item.from.publishedAt) }} 发布（{{ item.from.version.slice(0, 8) }}）</el-descriptions-item>
            <el-descriptions-item label="回到">{{ time(item.to.publishedAt) }} 发布（{{ item.to.version.slice(0, 8) }}）</el-descriptions-item>
          </template>
          <el-descriptions-item v-if="item.status === 'pending' && EFFECT[item.operation]" label="影响">{{ EFFECT[item.operation] }}</el-descriptions-item>
          <el-descriptions-item v-if="item.agent" label="发起的 Agent">{{ item.agent }}</el-descriptions-item>
          <el-descriptions-item v-if="item.status === 'pending'" label="有效期至">{{ time(item.expiresAt) }}</el-descriptions-item>
          <el-descriptions-item v-if="item.reason" label="原因">{{ item.reason }}</el-descriptions-item>
        </el-descriptions>
      </template>
    </div>
  </section>
</template>

<style scoped>
.detail :deep(.el-descriptions__label) { width: 130px; }
.change { display: inline-flex; align-items: center; gap: 8px; }
</style>
