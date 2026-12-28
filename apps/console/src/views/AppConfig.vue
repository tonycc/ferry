<script setup lang="ts">
import { Refresh, Search } from "@element-plus/icons-vue";
import { ElMessage } from "element-plus";
import { computed, onMounted, ref } from "vue";
import { api, ApiError, type AppSettingsView, type AppStorageView } from "../api";
import { filterStorage, limitWarning, USAGE_LEVEL, usageLevel, usagePercent, type StorageRow, type UsageLevel } from "../appStorage";
import AppAvatar from "../components/AppAvatar.vue";
import TableFooter from "../components/TableFooter.vue";
import { useLocalPagination } from "../composables/useLocalPagination";
import { bytes, time } from "../labels";

/** 应用配置(任务 5.11):每个应用的文件空间上限。改了马上生效,不用重新发布 */
const GB = 1024 ** 3;

const settings = ref<AppSettingsView>();
const loading = ref(true);
const refreshing = ref(false);
const saving = ref(false);
const forbidden = ref(false);
const loadError = ref("");

const apps = computed(() => settings.value?.apps ?? []);
const toGb = (n: number) => Number((n / GB).toFixed(1));
const fromGb = (gb: number) => Math.round(gb * GB);

const query = ref("");
const level = ref<UsageLevel | "">("");
const limit = ref<"default" | "custom" | "">("");
const state = ref<"active" | "unpublished" | "">("");
/** 除用量以外的筛选都用上的结果:用量下拉框的数量按它算,和选中后看到的行数一致 */
const exceptLevel = computed(() => filterStorage(apps.value, { query: query.value, limit: limit.value, state: state.value }));
const levelCounts = computed(() => {
  const result: Record<UsageLevel, number> = { full: 0, high: 0, normal: 0, none: 0 };
  for (const row of exceptLevel.value) result[usageLevel(row)]++;
  return result;
});
const shown = computed(() => filterStorage(exceptLevel.value, { level: level.value }));
const filtering = computed(() => !!(query.value.trim() || level.value || limit.value || state.value));
const { currentPage, pageSize, total, pagedItems } = useLocalPagination(shown, [query, level, limit, state]);

function resetFilters() {
  query.value = "";
  level.value = "";
  limit.value = "";
  state.value = "";
}

/** 每次读列表加一;保存成功也加一,让保存前发出、之后才返回的旧列表作废 */
let loadSeq = 0;
async function load(manual = false) {
  const seq = ++loadSeq;
  if (manual) refreshing.value = true;
  else loading.value = true;
  try {
    const view = await api.get<AppSettingsView>("/api/admin/app-settings");
    if (seq !== loadSeq) return;
    settings.value = view;
    loadError.value = "";
  } catch (err) {
    if (seq !== loadSeq) return;
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    // 刷新失败时保留已经读到的列表
    else if (manual) ElMessage.error((err as Error).message);
    else loadError.value = (err as Error).message;
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}
onMounted(() => void load());

const BAR_COLOR: Record<UsageLevel, string> = {
  full: "var(--color-danger)",
  high: "var(--color-warning)",
  normal: "var(--color-brand)",
  none: "var(--color-brand)",
};

/** 正在改上限的应用;没有时改的是默认上限 */
const editing = ref<StorageRow>();
const editOpen = ref(false);
const editGb = ref<number | undefined>(5);
function openEdit(row?: StorageRow) {
  if (!settings.value) return;
  editing.value = row;
  editGb.value = toGb(row ? row.limitBytes : settings.value.filesLimitBytes);
  editOpen.value = true;
}

const warning = computed(() => (editGb.value ? limitWarning(fromGb(editGb.value), apps.value, editing.value) : ""));

/** limitBytes 为 null:恢复成默认上限 */
async function save(limitBytes: number | null) {
  if (saving.value) return;
  const row = editing.value;
  saving.value = true;
  try {
    if (row) {
      const view = await api.post<AppStorageView>(`/api/admin/apps/${encodeURIComponent(row.name)}/storage`, { limitBytes });
      loadSeq++;
      if (settings.value) settings.value = { ...settings.value, apps: settings.value.apps.map((a) => (a.name === row.name ? { ...a, ...view } : a)) };
    } else {
      const view = await api.post<AppSettingsView>("/api/admin/app-settings", { filesLimitBytes: limitBytes });
      loadSeq++;
      settings.value = view;
    }
    editOpen.value = false;
    ElMessage.success("已保存，马上生效");
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    saving.value = false;
  }
}
function submit() {
  if (editGb.value) void save(fromGb(editGb.value));
}
</script>

<template>
  <section class="ops-page">
    <el-result v-if="forbidden" icon="warning" title="只有平台管理员可以使用这个页面" />
    <el-result v-else-if="loadError" icon="error" :title="loadError">
      <template #extra><el-button type="primary" :loading="loading" @click="load()">重试</el-button></template>
    </el-result>
    <div v-else class="content-panel">
      <div class="panel-toolbar">
        <div class="filter-bar">
          <el-input v-model="query" clearable :prefix-icon="Search" placeholder="按应用名或负责人查询" aria-label="按应用名或负责人查询" style="width: 240px" />
          <el-select v-model="level" clearable placeholder="全部用量" aria-label="用量" style="width: 130px">
            <el-option v-for="(label, key) in USAGE_LEVEL" :key="key" :value="key" :label="`${label} ${levelCounts[key]}`" />
          </el-select>
          <el-select v-model="limit" clearable placeholder="全部上限" aria-label="上限" style="width: 130px">
            <el-option value="default" label="默认上限" />
            <el-option value="custom" label="单独设置" />
          </el-select>
          <el-select v-model="state" clearable placeholder="全部状态" aria-label="状态" style="width: 120px">
            <el-option value="active" label="未下线" />
            <el-option value="unpublished" label="已下线" />
          </el-select>
          <el-button v-if="filtering" link type="primary" @click="resetFilters">重置筛选</el-button>
        </div>
        <div class="filter-bar">
          <el-button v-if="settings" @click="openEdit()">默认上限 {{ bytes(settings.filesLimitBytes) }}</el-button>
          <el-button :icon="Refresh" :loading="refreshing" @click="load(true)">刷新</el-button>
        </div>
      </div>
      <el-table
        v-loading="loading"
        class="data-table"
        :data="pagedItems"
        row-key="name"
        :empty-text="loading ? ' ' : filtering ? '没有符合条件的应用' : '还没有应用'"
      >
        <el-table-column label="应用" min-width="220">
          <template #default="{ row }">
            <div class="app-cell">
              <AppAvatar :name="row.name" :muted="row.unpublished" />
              <router-link class="app-cell-name" :title="row.name" :to="`/apps/${encodeURIComponent(row.name)}?from=admin`">{{ row.name }}</router-link>
              <span v-if="row.unpublished" class="tag">已下线</span>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="负责人" prop="ownerName" min-width="110" show-overflow-tooltip />
        <el-table-column label="已用" min-width="280">
          <template #default="{ row }">
            <span v-if="row.usedBytes === undefined" class="muted" title="下次发布时开通">未开通</span>
            <div v-else class="usage" :class="usageLevel(row)" :title="`${time(row.measuredAt)} 统计，每小时一次`">
              <el-progress :percentage="Math.min(100, usagePercent(row))" :show-text="false" :stroke-width="6" :color="BAR_COLOR[usageLevel(row)]" />
              <span class="percent">{{ usagePercent(row) }}%</span>
              <span class="used">{{ bytes(row.usedBytes) }}</span>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="上限" width="170">
          <template #default="{ row }">
            <span class="limit">{{ bytes(row.limitBytes) }}<span v-if="row.custom" class="tag custom">单独设置</span></span>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="100" align="right">
          <template #default="{ row }"><el-button link type="primary" @click="openEdit(row)">调整上限</el-button></template>
        </el-table-column>
      </el-table>
      <TableFooter
        v-model:current-page="currentPage"
        v-model:page-size="pageSize"
        :total="total"
        unit="个应用"
        :summary="filtering ? `筛选出 ${total} 个，共 ${apps.length} 个应用` : undefined"
      />
    </div>

    <!-- 保存中不能关:否则保存完成时会关掉后来打开的另一个应用的弹窗 -->
    <el-dialog
      v-model="editOpen"
      :title="editing ? `调整 ${editing.name} 的文件空间上限` : '每个应用的文件空间默认上限'"
      width="min(460px, calc(100vw - 32px))"
      :close-on-click-modal="false"
      :close-on-press-escape="!saving"
      :show-close="!saving"
    >
      <!-- novalidate:浏览器按 min 0.1、step 1 校验,会把 10 这样的整数当成无效,按回车没反应 -->
      <el-form class="edit-form" novalidate @submit.prevent="submit">
        <el-input-number v-model="editGb" :min="0.1" :max="10000" :step="1" :precision="1" aria-label="上限（GB）" />
        <span class="unit">GB</span>
      </el-form>
      <p v-if="warning" class="warn">{{ warning }}</p>
      <template #footer>
        <el-button v-if="editing?.custom" class="reset" :disabled="saving" @click="save(null)">恢复默认（{{ bytes(editing.defaultLimitBytes) }}）</el-button>
        <el-button :disabled="saving" @click="editOpen = false">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!editGb" @click="submit">保存</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.usage { display: flex; align-items: center; gap: 12px; font-variant-numeric: tabular-nums; }
.usage .el-progress { flex: 0 1 160px; }
.percent { width: 40px; color: var(--color-text-heading); font-weight: 600; text-align: right; }
.usage.high .percent { color: #B45309; }
.usage.full .percent { color: #DC2626; }
.used { color: var(--color-text-secondary); white-space: nowrap; }
.limit { display: inline-flex; align-items: center; gap: 8px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.tag {
  flex-shrink: 0;
  padding: 0 8px;
  border-radius: var(--radius-tag);
  background: var(--color-bg-subtle);
  color: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.8;
}
.tag.custom { background: var(--color-brand-soft); color: var(--color-brand-dark); }
.edit-form { margin-top: 16px; }
.unit { margin-left: 8px; color: var(--color-text-muted); }
.warn { margin: 12px 0 0; color: #B45309; font-size: 13px; }
.reset { float: left; }
</style>
