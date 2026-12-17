<script setup lang="ts">
import { CopyDocument, Refresh, Search, TopRight } from "@element-plus/icons-vue";
import { ElMessage } from "element-plus";
import { computed, onMounted, ref } from "vue";
import { api, type AccessibleApp } from "../api";
import { copyText } from "../clipboard";
import AppAvatar from "../components/AppAvatar.vue";
import TableFooter from "../components/TableFooter.vue";
import { useLocalPagination } from "../composables/useLocalPagination";

/** 我能打开的在线应用(按可见范围,和登录网关一致);点卡片直接打开应用 */
const apps = ref<AccessibleApp[]>([]);
const loading = ref(true);
const refreshing = ref(false);
const keyword = ref("");
/** 按负责人所在部门筛选;空是全部 */
const department = ref("");

const departments = computed(() =>
  [...new Set(apps.value.flatMap((a) => a.ownerDepartments))].sort((a, b) => a.localeCompare(b, "zh-CN")),
);

const sorted = computed(() => {
  const q = keyword.value.trim().toLowerCase();
  return apps.value
    .filter((a) => !department.value || a.ownerDepartments.includes(department.value))
    .filter((a) => !q || [a.name, a.ownerName, ...a.ownerDepartments].some((v) => v.toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name));
});

const filtering = computed(() => !!keyword.value.trim() || !!department.value);
const { currentPage, pageSize, total, pagedItems } = useLocalPagination(sorted, [keyword, department], 30);

function resetFilters() {
  keyword.value = "";
  department.value = "";
}

async function load(isRefresh = false) {
  if (isRefresh) refreshing.value = true;
  else loading.value = true;
  try {
    apps.value = await api.get<AccessibleApp[]>("/api/accessible-apps");
    if (department.value && !departments.value.includes(department.value)) department.value = "";
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

onMounted(() => void load());
</script>

<template>
  <section class="ops-page">
    <div class="content-panel" v-loading="loading">
      <div class="panel-toolbar">
        <div class="filter-bar">
          <el-select v-if="departments.length > 1" v-model="department" clearable placeholder="全部部门" style="width: 150px" aria-label="按负责人部门筛选">
            <el-option v-for="d in departments" :key="d" :value="d" :label="d" />
          </el-select>
          <el-input v-model="keyword" clearable :prefix-icon="Search" placeholder="搜索应用、负责人或部门" style="width: 240px" />
          <el-button v-if="filtering" link type="primary" @click="resetFilters">重置</el-button>
        </div>
        <el-button :icon="Refresh" :loading="refreshing" title="刷新" aria-label="刷新" @click="load(true)" />
      </div>

      <div v-if="pagedItems.length > 0" class="app-grid">
        <!-- 卡片本身不是链接:链接铺满卡片(::after),复制按钮叠在上面,链接里不嵌按钮 -->
        <div v-for="row in pagedItems" :key="row.name" class="app-card">
          <AppAvatar :name="row.name" :size="38" />
          <div class="app-card-body">
            <a class="app-card-name" :href="row.url" target="_blank" rel="noopener">{{ row.name }}<el-icon class="open-icon"><TopRight /></el-icon></a>
            <span class="app-card-owner">
              {{ row.isOwner ? "我" : row.ownerName }}<template v-if="row.ownerDepartments.length"> · {{ row.ownerDepartments.join("、") }}</template>
            </span>
          </div>
          <button
            type="button"
            class="copy-icon-btn"
            title="复制访问地址"
            aria-label="复制访问地址"
            @click="copyText(row.url, '已复制应用访问地址')"
          >
            <el-icon><CopyDocument /></el-icon>
          </button>
        </div>
      </div>
      <div v-else-if="!loading" class="empty">
        <template v-if="filtering">
          <p class="empty-title">没有符合条件的应用</p>
          <el-button link type="primary" @click="resetFilters">重置筛选</el-button>
        </template>
        <p v-else class="empty-title">还没有你能打开的应用</p>
      </div>

      <TableFooter
        v-model:current-page="currentPage"
        v-model:page-size="pageSize"
        :total="total"
        :page-sizes="[30, 60, 90]"
        unit="个应用"
        :summary="filtering ? `筛选出 ${total} 个，共 ${apps.length} 个应用` : undefined"
      />
    </div>
  </section>
</template>

<style scoped>
.app-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr));
  gap: 12px;
}
.app-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 14px 14px 16px;
  border: 1px solid var(--color-border);
  border-radius: 14px;
  background: #fff;
  transition: transform 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease;
}
.app-card:hover {
  transform: translateY(-2px);
  border-color: var(--color-brand-border);
  box-shadow: var(--shadow-card-hover);
}
.app-card:focus-within { border-color: var(--color-brand-border); }
.app-card-body {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.app-card-name {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--color-text-heading);
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
}
.app-card-name:hover { text-decoration: none; }
/* 整张卡片都能点开应用 */
.app-card-name::after { content: ""; position: absolute; inset: 0; border-radius: inherit; }
.app-card-name:focus-visible { outline: none; }
.app-card-name:focus-visible::after { outline: 2px solid var(--color-brand); outline-offset: 2px; border-radius: 14px; }
.app-card .copy-icon-btn { position: relative; z-index: 1; }
.open-icon { color: var(--color-text-muted); font-size: 12px; opacity: 0; transition: opacity 0.15s; }
.app-card:hover .open-icon { opacity: 1; }
.app-card-owner {
  overflow: hidden;
  color: var(--color-text-secondary);
  font-size: 12px;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.empty { padding: 36px 0; text-align: center; line-height: 1.6; }
.empty p { margin: 4px 0; }
.empty-title { color: var(--color-text-heading); font-size: var(--font-size-title); font-weight: 600; }
</style>
