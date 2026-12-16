<script setup lang="ts">
import { OfficeBuilding, Refresh, Search, User } from "@element-plus/icons-vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { computed, onMounted, reactive, ref, watch } from "vue";
import { api, ApiError, type AdminDepartment, type AdminOrg, type AdminUser, type DingTalkStatus } from "../api";
import DingTalkSyncBar from "../components/DingTalkSyncBar.vue";
import StatusTag from "../components/StatusTag.vue";
import TableFooter from "../components/TableFooter.vue";
import { useLocalPagination } from "../composables/useLocalPagination";

const departments = ref<AdminDepartment[]>([]);
const users = ref<AdminUser[]>([]);
const loading = ref(true);
const refreshing = ref(false);
const forbidden = ref(false);
const busy = ref(false);
/** 钉钉同步状态;没开同步时为 null */
const sync = ref<DingTalkStatus | null>(null);
const unmatched = computed(() => new Set(sync.value?.unmatchedDepartmentIds ?? []));
const LOCKED_TIP = "从钉钉同步来的部门，请在钉钉里修改，下次同步后生效";

interface TreeNode {
  id: string;
  label: string;
  memberCount: number;
  subtreeCount: number;
  managerIds: string[];
  isRoot: boolean;
  /** 开了钉钉同步、从钉钉来的部门:名称、上级、删除在钉钉里改 */
  locked: boolean;
  children: TreeNode[];
}

function buildTree(list: AdminDepartment[], skip?: string, syncing = false): TreeNode[] {
  const nodes = new Map(
    list
      .filter((d) => d.id !== skip)
      .map((d) => [
        d.id,
        {
          id: d.id,
          label: d.name,
          memberCount: d.memberCount,
          subtreeCount: d.memberCount,
          managerIds: d.managerIds ?? [],
          isRoot: d.parentId === null,
          locked: syncing && d.dingtalk,
          children: [] as TreeNode[],
        },
      ]),
  );
  const roots: TreeNode[] = [];
  for (const d of list) {
    const node = nodes.get(d.id);
    if (!node) continue;
    const parent = d.parentId ? nodes.get(d.parentId) : undefined;
    if (parent) parent.children.push(node);
    else if (d.parentId === null) roots.push(node);
  }
  const sortAndSum = (xs: TreeNode[]): number => {
    xs.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
    let sum = 0;
    for (const n of xs) {
      n.subtreeCount = n.memberCount + sortAndSum(n.children);
      sum += n.subtreeCount;
    }
    return sum;
  };
  sortAndSum(roots);
  return roots;
}

const tree = computed(() => buildTree(departments.value, undefined, !!sync.value));
const totalMembers = computed(() => departments.value.reduce((sum, d) => sum + d.memberCount, 0));
const childrenOf = (id: string) => departments.value.filter((d) => d.parentId === id);
const userName = (id: string) => users.value.find((u) => u.id === id)?.name ?? id;
const activeUsers = computed(() =>
  users.value.filter((u) => u.active).sort((a, b) => a.name.localeCompare(b.name, "zh-CN")),
);
const departmentName = (id: string) => departments.value.find((d) => d.id === id)?.name ?? id;

async function load(manual = false) {
  if (manual) refreshing.value = true;
  try {
    const org = await api.get<AdminOrg>("/api/admin/org");
    departments.value = org.departments;
    users.value = org.users;
    sync.value = org.dingtalk;
    // 选中的部门被删了(或第一次打开)时选最上级部门
    if (!org.departments.some((d) => d.id === selectedId.value)) {
      selectedId.value = org.departments.find((d) => d.parentId === null)?.id;
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    else ElMessage.error((err as Error).message);
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

const dialog = reactive({
  open: false,
  saving: false,
  editing: undefined as AdminDepartment | undefined,
  form: { name: "", parentId: null as string | null },
});

const parentChoices = computed(() => buildTree(departments.value, dialog.editing?.id));

function openCreate(parentId: string) {
  dialog.editing = undefined;
  dialog.form = { name: "", parentId };
  dialog.open = true;
}

function openEdit(id: string) {
  const department = departments.value.find((d) => d.id === id);
  if (!department) return;
  dialog.editing = department;
  dialog.form = { name: department.name, parentId: department.parentId };
  dialog.open = true;
}

const moving = computed(() => !!dialog.editing && dialog.editing.parentId !== null && dialog.form.parentId !== dialog.editing.parentId);

async function save() {
  if (dialog.saving) return;
  if (moving.value) {
    try {
      await ElMessageBox.confirm(
        "调整上级部门后，这个部门（和它的下级部门）里的人负责的“本部门可见”的应用，对谁可见会跟着变：新上级部门的人能看到，原来上级部门的人看不到了。" +
          "上级也跟着变：新上级部门的负责人能查看并调整这些人的应用，原来上级部门的负责人不能了。",
        "调整上级部门",
        { confirmButtonText: "确定调整", cancelButtonText: "取消", type: "warning" },
      );
    } catch {
      return;
    }
  }
  dialog.saving = true;
  try {
    if (dialog.editing) await api.post(`/api/admin/departments/${encodeURIComponent(dialog.editing.id)}`, dialog.form);
    else await api.post("/api/admin/departments", dialog.form);
    dialog.open = false;
    ElMessage.success("已保存");
    await load();
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    dialog.saving = false;
  }
}

// ---- 右侧:选中部门的成员 ----

const selectedId = ref<string>();
const includeSub = ref(false);
const showInactive = ref(false);
const memberKeyword = ref("");

const selected = computed(() => departments.value.find((d) => d.id === selectedId.value));
const selectedNode = computed(() => {
  const find = (xs: TreeNode[]): TreeNode | undefined => {
    for (const n of xs) {
      if (n.id === selectedId.value) return n;
      const hit = find(n.children);
      if (hit) return hit;
    }
    return undefined;
  };
  return find(tree.value);
});

/** 勾了“含下级部门”且选中的部门确实有下级(没有下级时复选框不显示,不能让它还起作用) */
const withSub = computed(() => includeSub.value && (selectedNode.value?.children.length ?? 0) > 0);

/** 选中部门(含下级时加上全部下级部门)的 ID */
const scopeIds = computed(() => {
  const ids = new Set<string>();
  if (!selectedId.value) return ids;
  const queue = [selectedId.value];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (ids.has(id)) continue;
    ids.add(id);
    if (withSub.value) queue.push(...childrenOf(id).map((d) => d.id));
  }
  return ids;
});

const members = computed(() => {
  const q = memberKeyword.value.trim().toLowerCase();
  const managers = new Set(selected.value?.managerIds ?? []);
  return users.value
    .filter((u) => u.departmentIds.some((id) => scopeIds.value.has(id)))
    .filter((u) => showInactive.value || u.active)
    .filter((u) => !q || [u.name, u.mobile ?? "", u.jobNumber ?? ""].some((v) => v.toLowerCase().includes(q)))
    .sort(
      (a, b) =>
        Number(b.active) - Number(a.active) ||
        Number(managers.has(b.id)) - Number(managers.has(a.id)) ||
        a.name.localeCompare(b.name, "zh-CN"),
    );
});
const inactiveCount = computed(
  () => users.value.filter((u) => !u.active && u.departmentIds.some((id) => scopeIds.value.has(id))).length,
);
const { currentPage, pageSize, total, pagedItems } = useLocalPagination(
  members,
  [selectedId, withSub, showInactive, memberKeyword],
  20,
);
const isManager = (userId: string) => !!selected.value?.managerIds?.includes(userId);

watch(selectedId, () => {
  memberKeyword.value = "";
});

/** 部门负责人:本部门及全部下级部门员工的上级 */
const managerDialog = reactive({ open: false, saving: false, id: "", name: "", isRoot: false, managerIds: [] as string[] });

function openManagers(node: TreeNode) {
  Object.assign(managerDialog, { open: true, id: node.id, name: node.label, isRoot: node.isRoot, managerIds: [...node.managerIds] });
}

async function saveManagers() {
  if (managerDialog.saving) return;
  managerDialog.saving = true;
  try {
    await api.post(`/api/admin/departments/${encodeURIComponent(managerDialog.id)}/managers`, { managerIds: managerDialog.managerIds });
    managerDialog.open = false;
    ElMessage.success("已保存，立即生效");
    await load();
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    managerDialog.saving = false;
  }
}

async function remove(node: TreeNode) {
  try {
    await ElMessageBox.confirm(`确认删除部门“${node.label}”？`, "删除部门", { confirmButtonText: "删除", cancelButtonText: "取消", type: "warning" });
  } catch {
    return;
  }
  busy.value = true;
  try {
    await api.post(`/api/admin/departments/${encodeURIComponent(node.id)}/delete`);
    ElMessage.success("已删除");
    await load();
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    busy.value = false;
  }
}

onMounted(() => void load());
</script>

<template>
  <section class="ops-page">
    <el-result v-if="forbidden" icon="warning" title="只有平台管理员可以使用这个页面" />
    <div v-else class="dept-layout">
      <div v-loading="loading" class="content-panel tree-panel">
        <div class="panel-toolbar">
          <div class="filter-bar">
            <div class="panel-title">组织架构树</div>
            <span class="status-note">共 {{ departments.length }} 个部门 · {{ totalMembers }} 人次</span>
          </div>
          <div class="filter-bar">
            <DingTalkSyncBar v-if="sync" :status="sync" @synced="load()" />
            <el-button :icon="Refresh" :loading="refreshing" @click="load(true)">刷新</el-button>
          </div>
        </div>
        <p v-if="sync" class="panel-note">
          部门从钉钉同步，要在钉钉里改名、调整或删除；部门负责人在这里设。
          标“本地”的是钉钉里没有、在这里建的部门，照常在这里维护。
        </p>
        <p class="panel-note">
          只能删除没有下级部门、也没有成员（含已离职成员）的空部门。调整上级部门会立即影响相关应用的访问范围。
          部门负责人是本部门及全部下级部门员工的上级：能查看他们的全部应用、调整谁能看，也能打开这些应用。
        </p>
        <el-empty v-if="!loading && tree.length === 0" description="还没有部门：用命令行建第一个管理员时会建好最上级部门" />
        <el-tree
          v-else
          :data="tree"
          node-key="id"
          default-expand-all
          highlight-current
          :current-node-key="selectedId"
          :expand-on-click-node="false"
          class="dept-tree"
          @node-click="(data: TreeNode) => (selectedId = data.id)"
        >
          <template #default="{ data }">
            <div class="node">
              <span class="dept-icon" :class="{ root: data.isRoot }"><el-icon><OfficeBuilding /></el-icon></span>
              <span class="dept-name" :class="{ root: data.isRoot }">{{ data.label }}</span>
              <span v-if="data.isRoot" class="root-badge">根部门</span>
              <StatusTag v-if="unmatched.has(data.id)" type="warning" title="控制台建的部门，钉钉里没有同一上级下同名的部门，在这里维护">本地</StatusTag>
              <span class="count" :title="data.children.length ? `直属 ${data.memberCount} 人，含下级共 ${data.subtreeCount} 人次` : `直属 ${data.memberCount} 人`">
                {{ data.memberCount }} 人<template v-if="data.children.length && data.subtreeCount !== data.memberCount"> · 含下级 {{ data.subtreeCount }}</template>
              </span>
              <span
                v-if="data.managerIds.length"
                class="mgr-badge"
                :title="`负责人：${data.managerIds.map(userName).join('、')}`"
                :aria-label="`负责人：${data.managerIds.map(userName).join('、')}`"
              >
                <el-icon><User /></el-icon>{{ data.managerIds.length }}
              </span>
              <span class="spacer" />
              <div class="node-actions">
                <el-button link type="primary" size="small" :disabled="busy" @click.stop="openCreate(data.id)">新建下级</el-button>
                <el-button link size="small" :disabled="busy || data.locked" :title="data.locked ? LOCKED_TIP : undefined" @click.stop="openEdit(data.id)">
                  {{ data.isRoot ? "改名" : "编辑" }}
                </el-button>
                <el-button
                  v-if="!data.isRoot"
                  link
                  size="small"
                  type="danger"
                  :disabled="busy || data.locked || data.memberCount > 0 || childrenOf(data.id).length > 0"
                  @click.stop="remove(data)"
                >
                  删除
                </el-button>
              </div>
            </div>
          </template>
        </el-tree>
      </div>

      <!-- 右侧:点左边的部门查看成员 -->
      <div v-loading="loading" class="content-panel member-panel">
        <template v-if="selected && selectedNode">
          <div class="panel-toolbar">
            <div class="filter-bar">
              <div class="panel-title">{{ selected.name }}</div>
              <span class="status-note">
                {{ withSub ? `含下级共 ${members.length} 人` : `直属 ${members.length} 人` }}
              </span>
            </div>
            <div class="filter-bar">
              <el-input
                v-model="memberKeyword"
                clearable
                :prefix-icon="Search"
                placeholder="按姓名、手机号或工号筛选"
                style="width: 220px"
              />
              <el-checkbox v-if="selectedNode.children.length" v-model="includeSub">含下级部门</el-checkbox>
              <el-checkbox v-model="showInactive" :disabled="inactiveCount === 0">
                显示已离职{{ inactiveCount ? `（${inactiveCount}）` : "" }}
              </el-checkbox>
            </div>
          </div>
          <div class="manager-line">
            <span class="manager-label">负责人</span>
            <span v-if="selected.managerIds?.length">{{ selected.managerIds.map(userName).join("、") }}</span>
            <span v-else class="status-note">未设置</span>
            <el-button link type="primary" size="small" :disabled="busy" @click="openManagers(selectedNode)">设置负责人</el-button>
          </div>
          <el-table class="data-table" :data="pagedItems" row-key="id">
            <el-table-column label="姓名" min-width="170">
              <template #default="{ row }">
                <div class="person-cell">
                  <span class="person-avatar" :class="{ muted: !row.active }">{{ Array.from(row.name as string)[0] ?? "?" }}</span>
                  <div>
                    <span class="person-name" :class="{ muted: !row.active }">{{ row.name }}</span>
                    <StatusTag v-if="isManager(row.id)" type="success" class="tag">负责人</StatusTag>
                    <StatusTag v-if="row.isAdmin" type="primary" class="tag">管理员</StatusTag>
                    <StatusTag v-if="!row.active" type="info" class="tag">已离职</StatusTag>
                  </div>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="手机号" width="130">
              <template #default="{ row }"><span class="mono">{{ row.mobile ?? "—" }}</span></template>
            </el-table-column>
            <el-table-column label="工号" width="100">
              <template #default="{ row }"><span class="mono">{{ row.jobNumber ?? "—" }}</span></template>
            </el-table-column>
            <el-table-column label="所属部门" min-width="150">
              <template #default="{ row }">{{ (row.departmentIds as string[]).map(departmentName).join("、") }}</template>
            </el-table-column>
            <template #empty>
              <span v-if="!loading">{{ memberKeyword.trim() ? "没有符合条件的人员" : withSub ? "这个部门和下级部门里还没有人" : "这个部门里还没有直属的人" }}</span>
            </template>
          </el-table>
          <TableFooter v-model:current-page="currentPage" v-model:page-size="pageSize" :total="total" unit="人" />
        </template>
        <el-empty
          v-else-if="!loading"
          :description="tree.length === 0 ? '还没有部门，也就没有人员可看' : '在左侧点一个部门，查看部门里的人员'"
        />
      </div>
    </div>

    <el-dialog
      v-model="dialog.open"
      :title="dialog.editing ? `编辑部门“${dialog.editing.name}”` : '新建下级部门'"
      width="min(440px, 92vw)"
      :close-on-click-modal="false"
    >
      <el-form label-width="80px" @submit.prevent="save">
        <el-form-item label="名称" required>
          <el-input v-model="dialog.form.name" maxlength="40" placeholder="输入部门名称" />
        </el-form-item>
        <el-form-item v-if="!dialog.editing || dialog.editing.parentId !== null" label="上级部门" required>
          <el-tree-select
            v-model="dialog.form.parentId"
            :data="parentChoices"
            :props="{ value: 'id', label: 'label', children: 'children' }"
            node-key="id"
            value-key="id"
            check-strictly
            default-expand-all
            :render-after-expand="false"
            style="width: 100%"
          />
        </el-form-item>
        <p v-if="moving" class="status-note">调整上级部门会改变这个部门里的人负责的“本部门可见”的应用对谁可见。</p>
      </el-form>
      <template #footer>
        <el-button @click="dialog.open = false">取消</el-button>
        <el-button type="primary" :loading="dialog.saving" @click="save">保存</el-button>
      </template>
    </el-dialog>
    <el-dialog
      v-model="managerDialog.open"
      :title="`设置“${managerDialog.name}”的负责人`"
      width="min(480px, 92vw)"
      :close-on-click-modal="false"
    >
      <el-form label-width="80px" @submit.prevent="saveManagers">
        <el-form-item label="负责人">
          <el-select v-model="managerDialog.managerIds" multiple filterable clearable placeholder="选择在职人员，可多选" style="width: 100%">
            <el-option v-for="u in activeUsers" :key="u.id" :value="u.id" :label="u.name">
              <div class="manager-option">
                <span>{{ u.name }}</span>
                <span class="status-note">{{ u.departmentIds.map(departmentName).join("、") }}</span>
              </div>
            </el-option>
          </el-select>
        </el-form-item>
      </el-form>
      <p class="status-note">
        {{
          managerDialog.isRoot
            ? "最上级部门的负责人是全公司所有人的上级，能查看和调整所有员工的应用。"
            : "负责人能查看本部门及全部下级部门员工的应用、调整谁能看，也能打开这些应用（不论可见范围）。负责人不必是本部门的成员。"
        }}
        人员离职后自动不再担任负责人。
      </p>
      <template #footer>
        <el-button @click="managerDialog.open = false">取消</el-button>
        <el-button type="primary" :loading="managerDialog.saving" @click="saveManagers">保存</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
/* 左边部门树,右边选中部门的人员;都铺满可用宽度,窄屏时上下排 */
.dept-layout {
  display: grid;
  grid-template-columns: minmax(380px, 5fr) minmax(0, 7fr);
  gap: var(--spacing-section);
  align-items: start;
}
@media (max-width: 1100px) { .dept-layout { grid-template-columns: 1fr; } }
.tree-panel, .member-panel { min-width: 0; }
.manager-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: -4px 0 12px;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--color-bg-page);
  color: var(--color-text-primary);
  font-size: 13px;
}
.manager-label { color: var(--color-text-muted); font-size: 12px; }
.person-cell { display: flex; align-items: center; gap: 10px; }
.person-avatar {
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  background: var(--color-brand-soft);
  color: var(--color-brand);
  font-size: 12px;
  font-weight: 700;
}
.person-avatar.muted { background: var(--color-bg-subtle); color: var(--color-text-muted); }
.person-name { font-weight: 600; color: var(--color-text-heading); }
.person-name.muted { font-weight: 400; color: var(--color-text-muted); }
.mono { font-family: "SF Mono", Menlo, monospace; font-size: 12px; }
.tag { margin-left: 6px; }
:deep(.el-tree-node.is-current > .el-tree-node__content) { background: var(--color-brand-soft); }
.manager-option { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
/* 背景跟着行(悬停、选中时变色),浮在右边的操作按钮用它盖住下面的标签 */
.node { position: relative; display: flex; align-items: center; gap: 8px; flex: 1; padding-right: 10px; min-width: 0; background: inherit; }
.dept-icon {
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  background: var(--color-bg-subtle);
  color: var(--color-text-secondary);
  flex-shrink: 0;
}
.dept-icon.root { background: var(--color-brand-soft); color: var(--color-brand); }
/* 名称优先完整显示:挤不下时先压缩后面的人数标签,还不够才把名称缩成省略号 */
.dept-name { flex: 0 1 auto; min-width: 2em; max-width: 14em; overflow: hidden; color: var(--color-text-heading); font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
.dept-name.root { font-weight: 700; }
.root-badge, .node .status-tag { flex-shrink: 0; white-space: nowrap; }
.root-badge {
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--color-brand-soft);
  color: var(--color-brand);
  font-size: 11px;
  font-weight: 600;
}
/* 比名称先收缩(收缩系数大),最窄留下开头的人数 */
.count {
  flex-shrink: 100;
  min-width: 2.5em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 8px;
  border-radius: var(--radius-tag);
  background: var(--color-bg-subtle);
  color: var(--color-text-secondary);
  font-size: var(--font-size-badge);
  line-height: 1.6;
}
/* 有负责人的部门:小图标加人数,悬停显示负责人姓名;没有这个标记的就是还没设负责人 */
.mgr-badge {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: 2px;
  padding: 1px 6px;
  border-radius: var(--radius-tag);
  background: #ECFDF5;
  color: #047857;
  font-size: var(--font-size-badge);
  line-height: 1.6;
}
.spacer { flex: 1; }
/* 浮在行的右边,不占名称和标签的宽度 */
.node-actions {
  position: absolute;
  top: 50%;
  right: 6px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding-left: 8px;
  background: inherit;
  opacity: 0;
  pointer-events: none;
  transform: translateY(-50%);
  transition: opacity 0.12s;
}
/* 节点上的操作在悬停或键盘聚焦时才显示,选中的行平时也能看到人数和负责人标记 */
:deep(.el-tree-node__content:hover) .node-actions,
:deep(.el-tree-node__content:has(:focus-visible)) .node-actions { opacity: 1; pointer-events: auto; }
/* 触屏没有悬停,点中的行常驻显示操作 */
@media (hover: none) {
  :deep(.el-tree-node.is-current > .el-tree-node__content) .node-actions { opacity: 1; pointer-events: auto; }
}
:deep(.el-tree-node__content) { height: 44px; border-radius: 10px; transition: background 0.14s; }
/* 只在键盘聚焦时加底色:鼠标点完按钮后按钮还有焦点,不能让这一行一直像悬停 */
:deep(.el-tree-node__content:hover),
:deep(.el-tree-node__content:has(:focus-visible)) { background: var(--color-brand-hover); }
</style>
