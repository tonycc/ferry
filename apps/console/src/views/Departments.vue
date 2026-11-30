<script setup lang="ts">
import { OfficeBuilding, Refresh } from "@element-plus/icons-vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { computed, onMounted, reactive, ref } from "vue";
import { api, ApiError, type AdminDepartment, type AdminOrg, type AdminUser } from "../api";

const departments = ref<AdminDepartment[]>([]);
const users = ref<AdminUser[]>([]);
const loading = ref(true);
const refreshing = ref(false);
const forbidden = ref(false);
const busy = ref(false);

interface TreeNode {
  id: string;
  label: string;
  memberCount: number;
  subtreeCount: number;
  managerIds: string[];
  isRoot: boolean;
  children: TreeNode[];
}

function buildTree(list: AdminDepartment[], skip?: string): TreeNode[] {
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

const tree = computed(() => buildTree(departments.value));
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
    <template v-else>
      <div v-loading="loading" class="content-panel">
        <div class="panel-toolbar">
          <div class="filter-bar">
            <div class="panel-title">组织架构树</div>
            <span class="status-note">共 {{ departments.length }} 个部门 · {{ totalMembers }} 人次</span>
          </div>
          <el-button :icon="Refresh" :loading="refreshing" @click="load(true)">刷新</el-button>
        </div>
        <p class="panel-note">
          只能删除没有下级部门、也没有成员（含已离职成员）的空部门。调整上级部门会立即影响相关应用的访问范围。
          部门负责人是本部门及全部下级部门员工的上级：能查看他们的全部应用、调整谁能看，也能打开这些应用。
        </p>
        <el-empty v-if="!loading && tree.length === 0" description="还没有部门：用命令行建第一个管理员时会建好最上级部门" />
        <el-tree v-else :data="tree" node-key="id" default-expand-all :expand-on-click-node="false" class="dept-tree">
          <template #default="{ data }">
            <div class="node">
              <span class="dept-icon" :class="{ root: data.isRoot }"><el-icon><OfficeBuilding /></el-icon></span>
              <span class="dept-name" :class="{ root: data.isRoot }">{{ data.label }}</span>
              <span v-if="data.isRoot" class="root-badge">根部门</span>
              <span class="count" :title="data.children.length ? `直属 ${data.memberCount} 人，含下级共 ${data.subtreeCount} 人次` : `直属 ${data.memberCount} 人`">
                {{ data.memberCount }} 人<template v-if="data.children.length && data.subtreeCount !== data.memberCount"> · 含下级 {{ data.subtreeCount }}</template>
              </span>
              <span v-if="data.managerIds.length" class="managers" :title="`负责人：${data.managerIds.map(userName).join('、')}`">
                负责人：{{ data.managerIds.map(userName).join("、") }}
              </span>
              <span class="spacer" />
              <div class="node-actions">
                <el-button link size="small" :disabled="busy" @click.stop="openManagers(data)">设置负责人</el-button>
                <el-button link type="primary" size="small" :disabled="busy" @click.stop="openCreate(data.id)">新建下级</el-button>
                <el-button link size="small" :disabled="busy" @click.stop="openEdit(data.id)">{{ data.isRoot ? "改名" : "编辑" }}</el-button>
                <el-button
                  v-if="!data.isRoot"
                  link
                  size="small"
                  type="danger"
                  :disabled="busy || data.memberCount > 0 || childrenOf(data.id).length > 0"
                  @click.stop="remove(data)"
                >
                  删除
                </el-button>
              </div>
            </div>
          </template>
        </el-tree>
      </div>
    </template>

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
.manager-option { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.managers {
  overflow: hidden;
  max-width: 320px;
  color: var(--color-text-secondary);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.node { display: flex; align-items: center; gap: 8px; flex: 1; padding-right: 10px; min-width: 0; }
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
.dept-name { color: var(--color-text-heading); font-weight: 500; }
.dept-name.root { font-weight: 700; }
.root-badge {
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--color-brand-soft);
  color: var(--color-brand);
  font-size: 11px;
  font-weight: 600;
}
.count {
  padding: 1px 8px;
  border-radius: var(--radius-tag);
  background: var(--color-bg-subtle);
  color: var(--color-text-secondary);
  font-size: var(--font-size-badge);
  line-height: 1.6;
}
.spacer { flex: 1; }
.node-actions { display: inline-flex; align-items: center; gap: 4px; }
:deep(.el-tree-node__content) { height: 44px; border-radius: 10px; transition: background 0.14s; }
:deep(.el-tree-node__content:hover) { background: var(--color-brand-hover); }
</style>
