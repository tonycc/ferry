<script setup lang="ts">
import { ArrowDown, CopyDocument, Refresh, Search, TopRight } from "@element-plus/icons-vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { api, ApiError, type AdminAppView, type OrgPicker, type Visibility } from "../api";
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
/** 只看这一种状态的应用:工具栏的状态下拉框和统计卡片共用,点卡片再点一次取消 */
const stat = ref<StatKey>();
const STAT_LABEL: Record<StatKey, string> = { live: "在线运行", pending: "未上线", offline: "已下线", disabled: "已停用" };
/** 只看负责人在这个部门或它的下级部门里的应用 */
const departmentFilter = ref("");
const orgDepartments = ref<OrgPicker["departments"]>([]);
/** 只看负责人已离职的应用(要转交给别人);?gone=1 打开时直接筛好 */
const goneOnly = ref(route.query.gone === "1");
/** 只看某个人负责的应用:负责人下拉框;人员页标记离职前“先去转交”跳过来时带 ?owner=<ID> */
const ownerFilter = ref(typeof route.query.owner === "string" ? route.query.owner : "");
/**
 * 见过的负责人(每次读列表时记下)。选中的人把应用都转交出去后就不在列表里了,
 * 下拉框仍要显示他的姓名,而不是用户 ID
 */
const knownOwners = new Map<string, { name: string; active: boolean }>();
/** 负责人下拉框的选项:现有应用的负责人,在职的在前;选中的人已经没有应用时也保留,显示 0 个 */
const owners = computed(() => {
  const byId = new Map<string, { id: string; name: string; active: boolean; count: number }>();
  for (const a of apps.value) {
    const o = byId.get(a.ownerId) ?? { id: a.ownerId, name: a.ownerName, active: a.ownerActive, count: 0 };
    o.count++;
    byId.set(a.ownerId, o);
  }
  // 列表还没读回来时(带 ?owner= 打开页面)显示“加载中…”,不显示用户 ID
  if (ownerFilter.value && !byId.has(ownerFilter.value)) {
    const known = knownOwners.get(ownerFilter.value);
    const name = known?.name ?? (loading.value ? "加载中…" : ownerFilter.value);
    byId.set(ownerFilter.value, { id: ownerFilter.value, name, active: known?.active ?? true, count: 0 });
  }
  return [...byId.values()].sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name, "zh-CN"));
});

interface TreeNode {
  value: string;
  label: string;
  children: TreeNode[];
}
/** 部门下拉框的树 */
const departmentTree = computed<TreeNode[]>(() => {
  const nodes = new Map(orgDepartments.value.map((d) => [d.id, { value: d.id, label: d.name, children: [] as TreeNode[] }]));
  const roots: TreeNode[] = [];
  for (const d of orgDepartments.value) {
    const parent = d.parentId ? nodes.get(d.parentId) : undefined;
    (parent ? parent.children : roots).push(nodes.get(d.id)!);
  }
  const sort = (list: TreeNode[]) => {
    list.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
    list.forEach((n) => sort(n.children));
  };
  sort(roots);
  return roots;
});
/** 选中的部门和它的全部下级部门 */
const departmentScope = computed(() => {
  if (!departmentFilter.value) return undefined;
  const scope = new Set([departmentFilter.value]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const d of orgDepartments.value) {
      if (d.parentId && scope.has(d.parentId) && !scope.has(d.id)) {
        scope.add(d.id);
        grew = true;
      }
    }
  }
  return scope;
});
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

/** 除状态以外的筛选都用上的结果:状态下拉框的数量按它算,和选中后看到的行数一致 */
const filteredExceptStat = computed(() => {
  const q = filter.value.trim().toLowerCase();
  return apps.value
    .filter((a) => !visibilityFilter.value || a.visibility === visibilityFilter.value)
    .filter((a) => !goneOnly.value || !a.ownerActive)
    .filter((a) => !ownerFilter.value || a.ownerId === ownerFilter.value)
    .filter((a) => !departmentScope.value || a.departments.some((d) => departmentScope.value!.has(d)))
    .filter((a) => !q || [a.name, a.ownerName, ...a.departmentNames].some((t) => t.toLowerCase().includes(q)));
});
const statOptionCounts = computed(() => {
  const result: Record<StatKey, number> = { live: 0, pending: 0, offline: 0, disabled: 0 };
  for (const app of filteredExceptStat.value) result[appStatKey(app)]++;
  return result;
});

const shown = computed(() =>
  filteredExceptStat.value
    .filter((a) => !stat.value || appStatKey(a) === stat.value)
    .sort((a, b) => appStatus(a)[2] - appStatus(b)[2] || a.name.localeCompare(b.name)),
);

const { currentPage, pageSize, total, pagedItems } = useLocalPagination(shown, [filter, stat, visibilityFilter, goneOnly, ownerFilter, departmentFilter]);
const filtering = computed(
  () =>
    !!filter.value.trim() ||
    !!stat.value ||
    !!visibilityFilter.value ||
    goneOnly.value ||
    !!ownerFilter.value ||
    !!departmentFilter.value,
);

function resetFilters() {
  filter.value = "";
  stat.value = undefined;
  visibilityFilter.value = "";
  goneOnly.value = false;
  ownerFilter.value = "";
  departmentFilter.value = "";
}

/** “更多”菜单:转交、停用或恢复、删除 */
function onMore(app: AdminAppView, command: string) {
  if (command === "transfer") openTransfer(app);
  else if (command === "disable") void disable(app);
  else if (command === "enable") void enable(app);
  else if (command === "delete") void remove(app);
}

function openTransfer(app: AdminAppView) {
  transferring.value = app;
  transferOpen.value = true;
}

async function load(manual = false) {
  if (manual) refreshing.value = true;
  try {
    const [list, org] = await Promise.all([
      api.get<AdminAppView[]>("/api/admin/apps"),
      // 部门树只用来筛选,读不到时不影响列表
      api.get<OrgPicker>("/api/org/picker").catch(() => undefined),
    ]);
    apps.value = list;
    for (const a of list) knownOwners.set(a.ownerId, { name: a.ownerName, active: a.ownerActive });
    if (org) orgDepartments.value = org.departments;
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
      <StatCards v-if="apps.length > 0" :counts="counts" :down="apps.filter((a) => a.outage).length" :selected="stat" @select="(k) => (stat = k)" />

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
            <el-select v-model="stat" clearable placeholder="全部状态" style="width: 120px">
              <el-option v-for="(label, key) in STAT_LABEL" :key="key" :value="key" :label="`${label} ${statOptionCounts[key]}`" />
            </el-select>
            <el-select v-model="visibilityFilter" clearable placeholder="全部可见范围" style="width: 140px">
              <el-option v-for="(label, key) in VISIBILITY" :key="key" :value="key" :label="label" />
            </el-select>
            <el-tree-select
              v-model="departmentFilter"
              :data="departmentTree"
              check-strictly
              default-expand-all
              filterable
              clearable
              :render-after-expand="false"
              placeholder="全部部门(含下级)"
              style="width: 170px"
            />
            <el-select v-model="ownerFilter" filterable clearable placeholder="全部负责人" style="width: 150px">
              <el-option v-for="o in owners" :key="o.id" :value="o.id" :label="o.active ? o.name : `${o.name}（已离职）`">
                <span>{{ o.name }}</span>
                <span v-if="!o.active" class="gone-tag option-tag">已离职</span>
                <span class="option-count">{{ o.count }} 个</span>
              </el-option>
            </el-select>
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
          <el-table-column label="最近访问" width="120">
            <template #default="{ row }">
              <span class="status-note" :title="time(row.lastAccessedAt)">{{ relativeTime(row.lastAccessedAt) }}</span>
            </template>
          </el-table-column>
          <el-table-column label="创建时间" width="120">
            <template #default="{ row }">
              <span class="status-note" :title="time(row.createdAt)">{{ relativeTime(row.createdAt) }}</span>
            </template>
          </el-table-column>
          <!-- el-table 不跟随 fixed 的变化,宽窄切换时用 key 让这一列重新挂载 -->
          <el-table-column :key="wide ? 'ops-fixed' : 'ops'" label="操作" width="200" align="right" :fixed="wide ? 'right' : false">
            <template #default="{ row }">
              <router-link class="op-link" :to="{ path: `/apps/${encodeURIComponent(row.name)}`, query: { from: 'admin' } }">详情</router-link>
              <router-link class="op-link" :to="{ path: '/audit', query: { app: row.name } }">操作记录</router-link>
              <el-dropdown trigger="click" :disabled="busy" @command="(c: string) => onMore(row, c)">
                <el-button
                  size="small"
                  :type="row.ownerActive ? undefined : 'warning'"
                  :plain="!row.ownerActive"
                  :loading="acting?.name === row.name || deleting === row.name"
                  :title="row.ownerActive ? undefined : '负责人已离职，可以转交给接手的同事'"
                >
                  更多<el-icon class="el-icon--right"><ArrowDown /></el-icon>
                </el-button>
                <template #dropdown>
                  <el-dropdown-menu>
                    <el-dropdown-item command="transfer">{{ row.ownerActive ? "转交负责人" : "转交负责人（负责人已离职）" }}</el-dropdown-item>
                    <el-dropdown-item v-if="row.disabled" command="enable">恢复</el-dropdown-item>
                    <el-dropdown-item v-else command="disable">停用</el-dropdown-item>
                    <el-dropdown-item
                      command="delete"
                      divided
                      class="danger-item"
                      :disabled="!row.disabled && !row.unpublished"
                      :title="!row.disabled && !row.unpublished ? '在线的应用要先停用，或请负责人先下线' : undefined"
                    >删除</el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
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
.option-tag { margin-left: 6px; }
/* 下拉菜单挂在 body 上,作用域样式要用 :global */
:global(.el-dropdown-menu__item.danger-item:not(.is-disabled)) { color: var(--color-danger); }
.option-count { float: right; margin-left: 12px; color: var(--color-text-muted); font-size: var(--font-size-caption); }
.reason-text { color: #B91C1C; }
.owner-cell { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.gone-tag { padding: 0 8px; border-radius: 999px; background: #FFF7ED; color: #9A3412; font-size: 11px; font-weight: 600; line-height: 1.8; }
</style>
