<script setup lang="ts">
import { CopyDocument, Refresh, Search, Switch, TopRight } from "@element-plus/icons-vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { api, ApiError, type AdminAppView, type Visibility } from "../api";
import { copyText } from "../clipboard";
import AppAvatar from "../components/AppAvatar.vue";
import StatCards, { type StatKey } from "../components/StatCards.vue";
import StatusTag from "../components/StatusTag.vue";
import TableFooter from "../components/TableFooter.vue";
import TransferDialog from "../components/TransferDialog.vue";
import VisibilityChip from "../components/VisibilityChip.vue";
import { useLocalPagination } from "../composables/useLocalPagination";
import { appStatKey, appStatus, relativeTime, time, VISIBILITY } from "../labels";

const route = useRoute();
const apps = ref<AdminAppView[]>([]);
const loading = ref(true);
const refreshing = ref(false);
const forbidden = ref(false);
const filter = ref("");
const visibilityFilter = ref<Visibility | "">("");
/** 点统计卡片只看这一种状态的应用,再点一次取消 */
const stat = ref<StatKey>();
/** 只看负责人已离职的应用(要转交给别人);?gone=1 打开时直接筛好 */
const goneOnly = ref(route.query.gone === "1");
/** 只看某个人负责的应用(人员页标记离职前“先去转交”跳过来,?owner=<ID>) */
const ownerFilter = ref(typeof route.query.owner === "string" ? route.query.owner : "");
const ownerFilterName = computed(() => apps.value.find((a) => a.ownerId === ownerFilter.value)?.ownerName ?? ownerFilter.value);
/** 正在转交的应用 */
const transferring = ref<AdminAppView>();
const transferOpen = ref(false);

/**
 * “操作”列只在宽屏上固定在右侧:窄屏(手机、平板竖屏)上它会盖住大半张表,
 * 这时跟着表格一起横向滚动。1200px 约等于侧边栏加上一屏放得下全部列
 */
const WIDE = "(min-width: 1200px)";
const wideQuery = typeof window !== "undefined" ? window.matchMedia(WIDE) : undefined;
const wide = ref(wideQuery?.matches ?? true);
const onWideChange = (e: MediaQueryListEvent) => (wide.value = e.matches);
wideQuery?.addEventListener("change", onWideChange);
onBeforeUnmount(() => wideQuery?.removeEventListener("change", onWideChange));
const deleting = ref<string>();
const acting = ref<{ name: string; action: "disable" | "enable" }>();
const busy = computed(() => !!deleting.value || !!acting.value);

const counts = computed(() => {
  const result: Record<StatKey, number> = { live: 0, pending: 0, offline: 0, disabled: 0 };
  for (const app of apps.value) result[appStatKey(app)]++;
  return result;
});

const goneCount = computed(() => apps.value.filter((a) => !a.ownerActive).length);

const companyVisibleCount = computed(
  () => apps.value.filter((a) => a.visibility === "company" && a.live && !a.disabled && !a.unpublished).length,
);

const shown = computed(() => {
  const q = filter.value.trim().toLowerCase();
  return apps.value
    .filter((a) => !stat.value || appStatKey(a) === stat.value)
    .filter((a) => !visibilityFilter.value || a.visibility === visibilityFilter.value)
    .filter((a) => !goneOnly.value || !a.ownerActive)
    .filter((a) => !ownerFilter.value || a.ownerId === ownerFilter.value)
    .filter((a) => !q || [a.name, a.ownerName, ...a.departmentNames].some((t) => t.toLowerCase().includes(q)))
    .sort((a, b) => appStatus(a)[2] - appStatus(b)[2] || a.name.localeCompare(b.name));
});

const { currentPage, pageSize, total, pagedItems } = useLocalPagination(shown, [filter, stat, visibilityFilter, goneOnly, ownerFilter]);
const filtering = computed(
  () => !!filter.value.trim() || !!stat.value || !!visibilityFilter.value || goneOnly.value || !!ownerFilter.value,
);

function resetFilters() {
  filter.value = "";
  stat.value = undefined;
  visibilityFilter.value = "";
  goneOnly.value = false;
  ownerFilter.value = "";
}

function openTransfer(app: AdminAppView) {
  transferring.value = app;
  transferOpen.value = true;
}

async function load(manual = false) {
  if (manual) refreshing.value = true;
  try {
    apps.value = await api.get<AdminAppView[]>("/api/admin/apps");
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    else ElMessage.error((err as Error).message);
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

async function disable(app: AdminAppView) {
  let reason: string;
  try {
    ({ value: reason } = await ElMessageBox.prompt(
      "访问地址立即失效，负责人不能再发布；数据保留，可以随时恢复。停用原因会通知负责人：",
      `停用 ${app.name}`,
      {
        confirmButtonText: "确认停用",
        cancelButtonText: "取消",
        type: "warning",
        inputPlaceholder: "填写停用原因（选填，最多 200 字）",
        inputValidator: (v: string) => (v ?? "").length <= 200 || "最多 200 字",
      },
    ));
  } catch {
    return;
  }
  await act(app.name, "disable", reason?.trim() ? { reason: reason.trim() } : {});
}

async function enable(app: AdminAppView) {
  try {
    await ElMessageBox.confirm("恢复后同事可以重新访问，负责人也能再次发布。", `恢复 ${app.name}`, {
      confirmButtonText: "确认恢复",
      cancelButtonText: "取消",
    });
  } catch {
    return;
  }
  await act(app.name, "enable", {});
}

function offlineDays(app: AdminAppView): number | undefined {
  if (!app.unpublishedAt) return undefined;
  return Math.floor((Date.now() - Date.parse(app.unpublishedAt)) / 86_400_000);
}

async function remove(app: AdminAppView) {
  try {
    await ElMessageBox.prompt(
      `彻底删除 ${app.name}：删除它的数据库（全部数据）、备份、代码包和发布记录，应用名释放给别人使用。` +
        `删除后无法恢复。负责人是 ${app.ownerName}，删除后会通知负责人。请输入应用名 ${app.name} 确认：`,
      "删除应用",
      {
        confirmButtonText: "彻底删除",
        cancelButtonText: "取消",
        type: "error",
        confirmButtonClass: "el-button--danger",
        inputValidator: (value: string) => value === app.name || "应用名不一致",
      },
    );
  } catch {
    return;
  }
  deleting.value = app.name;
  try {
    await api.post(`/api/admin/apps/${encodeURIComponent(app.name)}/delete`);
    ElMessage.success(`已彻底删除 ${app.name}`);
    await load();
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    deleting.value = undefined;
  }
}

async function act(name: string, action: "disable" | "enable", body: object) {
  acting.value = { name, action };
  try {
    await api.post(`/api/admin/apps/${encodeURIComponent(name)}/${action}`, body);
    ElMessage.success(action === "disable" ? `已停用 ${name}` : `已恢复 ${name}`);
    await load();
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    acting.value = undefined;
  }
}

onMounted(() => void load());
</script>

<template>
  <section class="ops-page">
    <el-result v-if="forbidden" icon="warning" title="只有平台管理员可以使用这个页面" />
    <template v-else>
      <StatCards v-if="apps.length > 0" :counts="counts" :selected="stat" @select="(k) => (stat = k)" />

      <div class="content-panel">
        <div class="panel-toolbar">
          <div class="filter-bar">
            <el-input
              v-model="filter"
              clearable
              :prefix-icon="Search"
              placeholder="按应用名、负责人或部门筛选"
              style="width: 280px"
            />
            <el-select v-model="visibilityFilter" clearable placeholder="全部可见范围" style="width: 150px">
              <el-option v-for="(label, key) in VISIBILITY" :key="key" :value="key" :label="label" />
            </el-select>
            <el-tag v-if="ownerFilter" closable @close="ownerFilter = ''">负责人：{{ ownerFilterName }}</el-tag>
            <el-button v-if="filtering" link type="primary" @click="resetFilters">重置筛选</el-button>
          </div>
          <div class="filter-bar">
            <el-button
              v-if="goneCount > 0 || goneOnly"
              plain
              :type="goneOnly ? 'warning' : undefined"
              :aria-pressed="goneOnly"
              @click="goneOnly = !goneOnly"
            >
              负责人已离职：{{ goneCount }} 个
            </el-button>
            <el-button
              v-if="companyVisibleCount > 0"
              plain
              :type="visibilityFilter === 'company' ? 'primary' : undefined"
              @click="visibilityFilter = visibilityFilter === 'company' ? '' : 'company'"
            >
              全公司可见在线：{{ companyVisibleCount }} 个
            </el-button>
            <el-button :icon="Refresh" :loading="refreshing" @click="load(true)">刷新</el-button>
          </div>
        </div>
        <el-table v-loading="loading" class="data-table" :data="pagedItems" :empty-text="loading ? ' ' : '没有符合条件的应用'">
          <el-table-column label="应用" min-width="210">
            <template #default="{ row }">
              <div class="app-cell">
                <AppAvatar :name="row.name" :muted="!row.live || row.disabled || row.unpublished" />
                <div class="stack-cell">
                  <div class="url-row">
                    <a v-if="row.live && !row.disabled && !row.unpublished" class="app-cell-name" :href="row.url" target="_blank" rel="noopener">{{ row.name }}</a>
                    <span v-else class="app-cell-name">{{ row.name }}</span>
                    <el-icon v-if="row.live && !row.disabled && !row.unpublished" class="ext-icon"><TopRight /></el-icon>
                    <button
                      type="button"
                      class="copy-icon-btn"
                      title="复制应用地址"
                      aria-label="复制应用地址"
                      @click="copyText(row.url, '已复制应用访问地址')"
                    >
                      <el-icon><CopyDocument /></el-icon>
                    </button>
                  </div>
                </div>
              </div>
            </template>
          </el-table-column>
          <el-table-column label="负责人" width="130">
            <template #default="{ row }">
              <span class="owner-cell">
                {{ row.ownerName }}
                <span v-if="!row.ownerActive" class="gone-tag">已离职</span>
              </span>
            </template>
          </el-table-column>
          <el-table-column label="负责人部门" min-width="140">
            <template #default="{ row }">{{ row.departmentNames.join("、") || "—" }}</template>
          </el-table-column>
          <el-table-column label="谁能看" width="115">
            <template #default="{ row }"><VisibilityChip :value="row.visibility" /></template>
          </el-table-column>
          <el-table-column label="状态" min-width="150">
            <template #default="{ row }">
              <div class="stack-cell">
                <span>
                  <StatusTag v-if="acting?.name === row.name" type="primary" pulse>
                    {{ acting?.action === "disable" ? "正在停用…" : "正在恢复…" }}
                  </StatusTag>
                  <StatusTag v-else :type="appStatus(row)[1]" :pulse="row.live && !row.disabled && !row.unpublished">
                    {{ appStatus(row)[0] }}
                  </StatusTag>
                </span>
                <span v-if="acting?.name === row.name && acting?.action === 'enable'" class="status-note">等待服务启动，约十几秒</span>
                <span v-if="row.disabled && row.disabledReason" class="status-note reason-text">{{ row.disabledReason }}</span>
                <span v-if="offlineDays(row) !== undefined" class="status-note">已下线 {{ offlineDays(row) }} 天</span>
              </div>
            </template>
          </el-table-column>
          <el-table-column label="创建时间" width="120">
            <template #default="{ row }">
              <span class="status-note" :title="time(row.createdAt)">{{ relativeTime(row.createdAt) }}</span>
            </template>
          </el-table-column>
          <!-- el-table 不跟随 fixed 的变化,宽窄切换时用 key 让这一列重新挂载 -->
          <el-table-column :key="wide ? 'ops-fixed' : 'ops'" label="操作" width="330" align="right" :fixed="wide ? 'right' : false">
            <template #default="{ row }">
              <router-link class="op-link" :to="{ path: `/apps/${encodeURIComponent(row.name)}`, query: { from: 'admin' } }">详情</router-link>
              <router-link class="op-link" :to="{ path: '/audit', query: { app: row.name } }">操作记录</router-link>
              <el-button
                size="small"
                :icon="Switch"
                :type="row.ownerActive ? undefined : 'warning'"
                :plain="!row.ownerActive"
                :disabled="busy"
                @click="openTransfer(row)"
              >转交</el-button>
              <el-button
                v-if="row.disabled"
                size="small"
                :loading="acting?.name === row.name"
                :disabled="busy && acting?.name !== row.name"
                @click="enable(row)"
              >恢复</el-button>
              <el-button
                v-else
                size="small"
                type="danger"
                plain
                :loading="acting?.name === row.name"
                :disabled="busy && acting?.name !== row.name"
                @click="disable(row)"
              >停用</el-button>
              <el-button
                v-if="row.disabled || row.unpublished"
                size="small"
                type="danger"
                :loading="deleting === row.name"
                :disabled="busy && deleting !== row.name"
                @click="remove(row)"
              >删除</el-button>
            </template>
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
    </template>

    <TransferDialog
      v-if="transferring"
      v-model="transferOpen"
      :app-name="transferring.name"
      :visibility="transferring.visibility"
      :disabled="transferring.disabled"
      as-admin
      @done="load()"
    />
  </section>
</template>

<style scoped>
.ext-icon { font-size: 12px; color: var(--color-text-muted); }
.op-link {
  margin-right: 12px;
  color: var(--color-brand-dark);
  font-size: var(--font-size-caption);
  font-weight: 500;
  white-space: nowrap;
}
.op-link:hover { color: var(--color-brand-deep); text-decoration: none; }
.reason-text { color: #B91C1C; }
.owner-cell { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.gone-tag { padding: 0 8px; border-radius: 999px; background: #FFF7ED; color: #9A3412; font-size: 11px; font-weight: 600; line-height: 1.8; }
</style>
