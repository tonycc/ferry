<script setup lang="ts">
import { ElMessage } from "element-plus";
import { computed, onMounted, ref } from "vue";
import { api, ApiError, type AppSettingsView, type AppStorageView } from "../api";
import TableFooter from "../components/TableFooter.vue";
import { useLocalPagination } from "../composables/useLocalPagination";
import { bytes, time } from "../labels";

/** 应用配置(任务 5.11):每个应用的文件空间上限。改了马上生效,不用重新发布 */
type Row = AppSettingsView["apps"][number];
const GB = 1024 ** 3;

const settings = ref<AppSettingsView>();
const defaultGb = ref(5);
const loading = ref(true);
const saving = ref(false);
const forbidden = ref(false);
const loadError = ref("");

const apps = computed(() => settings.value?.apps ?? []);
const { currentPage, pageSize, total, pagedItems } = useLocalPagination(apps);
const toGb = (n: number) => Number((n / GB).toFixed(1));
const fromGb = (gb: number) => Math.round(gb * GB);
const changed = computed(() => !!settings.value && !!defaultGb.value && defaultGb.value !== toGb(settings.value.filesLimitBytes));

function apply(view: AppSettingsView) {
  settings.value = view;
  defaultGb.value = toGb(view.filesLimitBytes);
}

async function load() {
  loading.value = true;
  try {
    apply(await api.get<AppSettingsView>("/api/admin/app-settings"));
    loadError.value = "";
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    else loadError.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
}
onMounted(load);

async function saveDefault() {
  saving.value = true;
  try {
    apply(await api.post<AppSettingsView>("/api/admin/app-settings", { filesLimitBytes: fromGb(defaultGb.value) }));
    ElMessage.success("已保存，没有单独设置过的应用马上按新上限执行");
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    saving.value = false;
  }
}

const percent = (row: Row) => Math.min(100, Math.round(((row.usedBytes ?? 0) / row.limitBytes) * 100));
const barColor = (row: Row) => (percent(row) >= 100 ? "#DC2626" : percent(row) >= 80 ? "#D97706" : "#2563EB");

const editing = ref<Row>();
const editOpen = ref(false);
const editGb = ref(5);
function openEdit(row: Row) {
  editing.value = row;
  editGb.value = toGb(row.limitBytes);
  editOpen.value = true;
}

/** limitBytes 为 null:恢复成默认上限 */
async function saveLimit(limitBytes: number | null) {
  const row = editing.value;
  if (!row || saving.value) return;
  saving.value = true;
  try {
    const view = await api.post<AppStorageView>(`/api/admin/apps/${encodeURIComponent(row.name)}/storage`, { limitBytes });
    if (settings.value) settings.value = { ...settings.value, apps: settings.value.apps.map((a) => (a.name === row.name ? { ...a, ...view } : a)) };
    editOpen.value = false;
    ElMessage.success("已保存，马上生效");
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <section class="ops-page">
    <el-result v-if="forbidden" icon="warning" title="只有平台管理员可以使用这个页面" />
    <el-result v-else-if="loadError" icon="error" :title="loadError">
      <template #extra><el-button type="primary" :loading="loading" @click="load">重试</el-button></template>
    </el-result>
    <template v-else>
      <div v-loading="loading" class="content-panel">
        <div class="panel-toolbar">
          <div class="panel-title">文件空间默认上限</div>
          <el-button type="primary" :loading="saving && !editOpen" :disabled="!changed" @click="saveDefault">保存</el-button>
        </div>
        <el-form label-width="100px" class="default-form" @submit.prevent>
          <el-form-item label="每个应用">
            <el-input-number v-model="defaultGb" :min="0.1" :max="10000" :step="1" :precision="1" aria-label="每个应用的文件空间默认上限" />
            <span class="unit">GB</span>
          </el-form-item>
        </el-form>
      </div>
      <div class="content-panel">
        <div class="panel-toolbar"><div class="panel-title">各应用的文件空间</div></div>
        <el-table v-loading="loading" class="data-table" :data="pagedItems" row-key="name" :empty-text="loading ? ' ' : '还没有应用'">
          <el-table-column label="应用" min-width="160">
            <template #default="{ row }">
              <router-link :to="`/apps/${encodeURIComponent(row.name)}?from=admin`">{{ row.name }}</router-link>
              <span v-if="row.unpublished" class="note">已下线</span>
            </template>
          </el-table-column>
          <el-table-column label="已用" min-width="220">
            <template #default="{ row }">
              <span v-if="row.usedBytes === undefined" class="note first" title="下次发布时开通">未开通</span>
              <div v-else class="usage" :title="`${time(row.measuredAt)} 统计，每小时一次`">
                <el-progress :percentage="percent(row)" :show-text="false" :stroke-width="6" :color="barColor(row)" />
                <span>{{ bytes(row.usedBytes) }}</span>
              </div>
            </template>
          </el-table-column>
          <el-table-column label="上限" width="170">
            <template #default="{ row }">{{ bytes(row.limitBytes) }}<span class="note">{{ row.custom ? "单独设置" : "默认" }}</span></template>
          </el-table-column>
          <el-table-column label="操作" width="100" align="right">
            <template #default="{ row }"><el-button link type="primary" @click="openEdit(row)">调整上限</el-button></template>
          </el-table-column>
        </el-table>
        <TableFooter v-model:current-page="currentPage" v-model:page-size="pageSize" :total="total" unit="个应用" />
      </div>
    </template>

    <el-dialog v-model="editOpen" :title="`调整 ${editing?.name ?? ''} 的文件空间上限`" width="min(460px, calc(100vw - 32px))" :close-on-click-modal="false">
      <el-form label-position="top" @submit.prevent="saveLimit(fromGb(editGb))">
        <el-form-item label="上限">
          <el-input-number v-model="editGb" :min="0.1" :max="10000" :step="1" :precision="1" aria-label="上限" />
          <span class="unit">GB</span>
        </el-form-item>
      </el-form>
      <p v-if="editing?.usedBytes !== undefined && editGb && fromGb(editGb) < editing.usedBytes" class="warn">
        已经用了 {{ bytes(editing.usedBytes) }}：改小后不能再上传，已有的文件不受影响。
      </p>
      <template #footer>
        <el-button v-if="editing?.custom" class="reset" :loading="saving" @click="saveLimit(null)">恢复默认（{{ bytes(editing.defaultLimitBytes) }}）</el-button>
        <el-button @click="editOpen = false">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!editGb" @click="saveLimit(fromGb(editGb))">保存</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.content-panel + .content-panel { margin-top: 16px; }
.default-form { padding: 8px 0; }
.default-form :deep(.el-form-item) { margin-bottom: 0; }
.unit { margin-left: 8px; color: var(--color-text-muted); }
.note { margin-left: 8px; color: var(--color-text-muted); font-size: 12px; }
.note.first { margin-left: 0; }
.usage { display: flex; align-items: center; gap: 10px; font-variant-numeric: tabular-nums; }
.usage .el-progress { flex: 0 1 140px; }
.warn { margin: 0; color: #B45309; font-size: 13px; }
.reset { float: left; }
</style>
