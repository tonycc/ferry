<script setup lang="ts">
import { Refresh } from "@element-plus/icons-vue";
import { ElMessage } from "element-plus";
import { computed, ref } from "vue";
import { api, type DingTalkStatus } from "../api";
import { relativeTime, time, type TagType } from "../labels";
import StatusTag from "./StatusTag.vue";

/** 人员页、部门页工具栏上的钉钉同步状态和“立即同步”按钮;没开同步时不显示 */
const props = defineProps<{ status: DingTalkStatus }>();
const emit = defineEmits<{ synced: [] }>();

const syncing = ref(false);

const tag = computed<[TagType, string]>(() => {
  if (!props.status.enabled) return ["warning", "钉钉同步未开启"];
  if (props.status.running || syncing.value) return ["primary", "钉钉同步中"];
  switch (props.status.result) {
    case "applied":
      return ["success", "钉钉同步正常"];
    case "rejected":
      return ["warning", "钉钉数据有问题，未应用"];
    case "failed":
      return ["danger", "钉钉同步失败"];
    default:
      return ["info", "钉钉还没同步过"];
  }
});

const title = computed(() =>
  [
    props.status.message,
    props.status.lastRunAt ? `上次同步：${time(props.status.lastRunAt)}` : "",
    props.status.lastAppliedAt ? `上次成功：${time(props.status.lastAppliedAt)}` : "",
    "人员和部门以钉钉为准，从钉钉同步来的要在钉钉里改；管理员和部门负责人在这里设。",
  ]
    .filter(Boolean)
    .join("\n"),
);

async function syncNow() {
  syncing.value = true;
  try {
    const result = await api.post<{ result: DingTalkStatus["result"]; message: string | null }>("/api/admin/org/sync");
    if (result.result === "applied") ElMessage.success("已和钉钉同步");
    else ElMessage.error(result.message ?? "同步没有成功");
    emit("synced");
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    syncing.value = false;
  }
}
</script>

<template>
  <span class="sync-bar" :title="title">
    <StatusTag :type="tag[0]" :pulse="status.running || syncing">{{ tag[1] }}</StatusTag>
    <span v-if="status.lastAppliedAt" class="status-note">{{ relativeTime(status.lastAppliedAt) }}</span>
    <el-button v-if="status.enabled" :icon="Refresh" :loading="syncing || status.running" @click="syncNow">立即同步</el-button>
    <router-link v-else to="/dingtalk" class="status-note">到“钉钉”页开启</router-link>
  </span>
</template>

<style scoped>
.sync-bar { display: inline-flex; align-items: center; gap: 8px; }
</style>
