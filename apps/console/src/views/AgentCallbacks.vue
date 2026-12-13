<script setup lang="ts">
import { Plus } from "@element-plus/icons-vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { onMounted, ref } from "vue";
import { api, ApiError, type AgentCallback } from "../api";
import { time } from "../labels";

/** 云端 agent 的回调地址名单(任务 3.14)。在员工电脑上运行的 agent 不用配置,不在这里 */
const callbacks = ref<AgentCallback[]>([]);
const loading = ref(true);
const forbidden = ref(false);
const loadError = ref("");
const open = ref(false);
const saving = ref(false);
const form = ref({ name: "", url: "" });

async function load() {
  loading.value = true;
  try {
    callbacks.value = await api.get<AgentCallback[]>("/api/admin/agent-callbacks");
    loadError.value = "";
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    else loadError.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
}
onMounted(load);

function openCreate() {
  form.value = { name: "", url: "" };
  open.value = true;
}

async function create() {
  if (saving.value || !form.value.name.trim() || !form.value.url.trim()) return;
  saving.value = true;
  try {
    await api.post("/api/admin/agent-callbacks", form.value);
    open.value = false;
    ElMessage.success("已添加，立即生效");
    await load();
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    saving.value = false;
  }
}

async function remove(row: AgentCallback) {
  const confirmed = await ElMessageBox.confirm("用它授权过的员工会立即断开，重新加回来后也要重新授权。", `删除“${row.name}”？`, {
    type: "warning",
    confirmButtonText: "删除",
    cancelButtonText: "取消",
    confirmButtonClass: "el-button--danger",
  }).catch(() => undefined);
  if (!confirmed) return;
  try {
    await api.post(`/api/admin/agent-callbacks/${encodeURIComponent(row.id)}/delete`);
    ElMessage.success("已删除");
  } catch (err) {
    ElMessage.error((err as Error).message);
  }
  await load();
}
</script>

<template>
  <section class="ops-page">
    <el-result v-if="forbidden" icon="warning" title="只有平台管理员可以使用这个页面" />
    <el-result v-else-if="loadError" icon="error" :title="loadError">
      <template #extra><el-button type="primary" :loading="loading" @click="load">重试</el-button></template>
    </el-result>
    <div v-else class="content-panel">
      <div class="panel-toolbar">
        <el-button class="add" type="primary" :icon="Plus" @click="openCreate">添加</el-button>
      </div>
      <el-table v-loading="loading" class="data-table" :data="callbacks" :empty-text="loading ? ' ' : '还没有云端 Agent。在员工电脑上运行的 Agent 不用添加'">
        <el-table-column prop="name" label="名称" min-width="110" />
        <el-table-column label="回调地址" min-width="180">
          <template #default="{ row }"><span class="url">{{ row.url }}</span></template>
        </el-table-column>
        <el-table-column label="添加时间" width="165">
          <template #default="{ row }">{{ time(row.createdAt) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="70" align="right">
          <template #default="{ row }"><el-button link type="danger" @click="remove(row)">删除</el-button></template>
        </el-table-column>
      </el-table>
    </div>

    <el-dialog v-model="open" title="添加云端 Agent" width="min(520px, calc(100vw - 32px))" :close-on-click-modal="false">
      <el-form label-position="top" @submit.prevent="create">
        <el-form-item label="名称" required>
          <el-input v-model="form.name" maxlength="40" placeholder="员工授权时看到的名称" autofocus />
        </el-form-item>
        <el-form-item label="回调地址" required>
          <el-input v-model="form.url" maxlength="500" placeholder="https://agent.example.com/oauth/callback" @keyup.enter="create" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="open = false">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!form.name.trim() || !form.url.trim()" @click="create">添加</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.add { margin-left: auto; }
.url { overflow-wrap: anywhere; }
</style>
