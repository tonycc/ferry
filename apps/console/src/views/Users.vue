<script setup lang="ts">
import { CopyDocument, Key, Plus, Refresh, Search } from "@element-plus/icons-vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { computed, onMounted, reactive, ref } from "vue";
import { useRouter } from "vue-router";
import {
  api,
  ApiError,
  type AdminAppView,
  type AdminDepartment,
  type AdminOrg,
  type AdminUser,
  type DingTalkStatus,
  type InitialPasswordView,
} from "../api";
import { copyText } from "../clipboard";
import DingTalkSyncBar from "../components/DingTalkSyncBar.vue";
import StatusTag from "../components/StatusTag.vue";
import TableFooter from "../components/TableFooter.vue";
import { useLocalPagination } from "../composables/useLocalPagination";
import { me } from "../session";

const users = ref<AdminUser[]>([]);
const departments = ref<AdminDepartment[]>([]);
const loading = ref(true);
const refreshing = ref(false);
const forbidden = ref(false);
const filter = ref("");
const status = ref<"active" | "inactive" | "all">("active");
const busy = ref<string>();
/** 钉钉同步状态;没开同步时为 null */
const sync = ref<DingTalkStatus | null>(null);
/** 只看控制台建的、钉钉里找不到的在职人员 */
const onlyUnmatched = ref(false);
const unmatched = computed(() => new Set(sync.value?.unmatchedUserIds ?? []));
const conflicts = computed(() => new Set(sync.value?.loginConflictIds ?? []));
const missing = computed(() => new Set(sync.value?.missingOnceIds ?? []));
/** 开了钉钉同步时,从钉钉来的人资料、离职、恢复都在钉钉里改 */
const locked = (u: AdminUser) => !!sync.value && u.dingtalk;
const LOCKED_TIP = "从钉钉同步来的人员，请在钉钉里修改，下次同步后生效";

/** 统一初始密码;没开(服务没配 SECRETS_KEY)时 enabled 为 false */
const initial = ref<InitialPasswordView>({ enabled: false });
/** 这个人没有自己密码时能不能用统一初始密码首次登录(管理员不行) */
const onShared = (u: AdminUser) => initial.value.enabled && !u.isAdmin;

function passwordTag(u: AdminUser): [string, "info" | "warning" | "success", string?] {
  if (u.password === "set") return ["已设置", "success"];
  if (u.password === "initial") return ["专属初始密码", "warning", "管理员生成的专属初始密码，本人登录后要改"];
  return onShared(u)
    ? ["统一初始密码", "warning", "还没登录过：用统一初始密码首次登录，登录后要改成自己的密码"]
    : ["没设密码", "info", u.isAdmin ? "管理员不能用统一初始密码，请生成专属初始密码" : undefined];
}

const departmentName = computed(() => new Map(departments.value.map((d) => [d.id, d.name])));
const namesOf = (u: AdminUser) => u.departmentIds.map((id) => departmentName.value.get(id) ?? id);

/** 每个人担任负责人的部门(部门页设置;离职时自动去掉)。不同上级下有同名部门时带上上级部门,如“华东事业部 / 综合组” */
const managedDepartments = computed(() => {
  const nameCount = new Map<string, number>();
  for (const d of departments.value) nameCount.set(d.name, (nameCount.get(d.name) ?? 0) + 1);
  const label = (d: AdminDepartment) => {
    const parent = d.parentId ? departmentName.value.get(d.parentId) : undefined;
    return (nameCount.get(d.name) ?? 0) > 1 && parent ? `${parent} / ${d.name}` : d.name;
  };
  const result = new Map<string, string[]>();
  for (const d of departments.value) {
    for (const id of d.managerIds ?? []) result.set(id, [...(result.get(id) ?? []), label(d)]);
  }
  return result;
});
const managedOf = (u: AdminUser) => managedDepartments.value.get(u.id) ?? [];

/** 角色:平台管理员、部门负责人可以兼任;两者都不是的在职人员是员工。已离职的人没有角色 */
type Role = "admin" | "manager" | "staff";
const ROLE_LABEL: Record<Role, string> = { admin: "平台管理员", manager: "部门负责人", staff: "员工" };
const roleFilter = ref<Role | "">("");
const hasRole = (u: AdminUser, role: Role) =>
  role === "admin" ? u.isAdmin : role === "manager" ? managedOf(u).length > 0 : u.active && !u.isAdmin && managedOf(u).length === 0;

interface TreeNode {
  value: string;
  label: string;
  children: TreeNode[];
}
const tree = computed<TreeNode[]>(() => {
  const nodes = new Map(departments.value.map((d) => [d.id, { value: d.id, label: d.name, children: [] as TreeNode[] }]));
  const roots: TreeNode[] = [];
  for (const d of departments.value) {
    const node = nodes.get(d.id)!;
    const parent = d.parentId ? nodes.get(d.parentId) : undefined;
    (parent ? parent.children : roots).push(node);
  }
  const sort = (list: TreeNode[]) => {
    list.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
    list.forEach((n) => sort(n.children));
  };
  sort(roots);
  return roots;
});

const counts = computed(() => ({
  active: users.value.filter((u) => u.active).length,
  inactive: users.value.filter((u) => !u.active).length,
}));

const shown = computed(() => {
  const q = filter.value.trim().toLowerCase();
  return users.value
    .filter((u) => status.value === "all" || (status.value === "active") === u.active)
    .filter((u) => !roleFilter.value || hasRole(u, roleFilter.value))
    .filter((u) => !onlyUnmatched.value || unmatched.value.has(u.id))
    .filter((u) => !q || [u.name, u.mobile ?? "", u.jobNumber ?? "", ...namesOf(u)].some((t) => t.toLowerCase().includes(q)))
    .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name, "zh-CN"));
});

const { currentPage, pageSize, total, pagedItems } = useLocalPagination(shown, [status, filter, roleFilter, onlyUnmatched]);

async function load(manual = false) {
  if (manual) refreshing.value = true;
  try {
    const [org, shared] = await Promise.all([api.get<AdminOrg>("/api/admin/org"), loadInitial()]);
    if (shared) initial.value = shared;
    users.value = org.users;
    departments.value = org.departments;
    sync.value = org.dingtalk;
    if (unmatched.value.size === 0) onlyUnmatched.value = false;
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    else ElMessage.error((err as Error).message);
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

/**
 * 读统一初始密码。解不开(SECRETS_KEY 换过,服务返回 400)时功能还是开着的,打开弹窗时再提示;
 * 别的错误(网络断了、服务出错)不改变开没开,保留上一次读到的,只提示错误。返回 undefined 表示不更新
 */
async function loadInitial(): Promise<InitialPasswordView | undefined> {
  try {
    return await api.get<InitialPasswordView>("/api/admin/initial-password");
  } catch (err) {
    if (err instanceof ApiError && err.status === 400) return { enabled: true, error: err.message };
    // 只提示服务返回的错误;网络断了时人员列表也读不到,由 load() 提示一次就够了
    if (err instanceof ApiError && err.status !== 401 && err.status !== 403) ElMessage.error(`读取统一初始密码失败：${err.message}`);
    return undefined;
  }
}

const userPath = (u: AdminUser, action = "") => `/api/admin/users/${encodeURIComponent(u.id)}${action}`;

async function confirm(message: string, title: string, button: string, type: "info" | "warning" = "warning") {
  try {
    await ElMessageBox.confirm(message, title, { confirmButtonText: button, cancelButtonText: "取消", type });
    return true;
  } catch {
    return false;
  }
}

async function run(user: AdminUser, action: () => Promise<unknown>, done?: string) {
  busy.value = user.id;
  try {
    await action();
    if (done) ElMessage.success(done);
    await load();
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    busy.value = undefined;
  }
}

// ---- 专属初始密码展示弹窗(一键复制密码或整段私信指引) ----
const passwordModal = reactive({
  open: false,
  name: "",
  account: "",
  password: "",
});

function showPassword(user: AdminUser, password: string) {
  passwordModal.name = user.name;
  passwordModal.account = user.mobile ?? user.jobNumber ?? "";
  passwordModal.password = password;
  passwordModal.open = true;
}

const handoffMessage = computed(() => {
  const loginUrl = `${location.origin}/login`;
  return [
    `${passwordModal.name} 你好，这是你的 Ferry 登录凭据：`,
    `- 登录地址：${loginUrl}`,
    ...(passwordModal.account ? [`- 登录账号：${passwordModal.account}`] : []),
    `- 初始密码：${passwordModal.password}`,
    `首次登录后系统会提示你修改为自己的密码。`,
  ].join("\n");
});

async function reset(user: AdminUser) {
  if (onShared(user)) {
    const ok = await confirm(
      `把 ${user.name} 的密码重置为统一初始密码：原来的密码立即失效，已经登录的地方都会退出；个人令牌不受影响。本人用统一初始密码登录后要改成自己的密码。`,
      "重置密码",
      "重置",
    );
    if (!ok) return;
    await run(user, () => api.post(userPath(user, "/reset-password")), `已重置，${user.name} 用统一初始密码登录`);
    return;
  }
  const again = user.password !== "none";
  const ok = await confirm(
    again
      ? `给 ${user.name} 重新生成初始密码：原来的密码立即失效，已经登录的地方都会退出；个人令牌不受影响。`
      : `给 ${user.name} 生成初始密码。`,
    "生成初始密码",
    "生成",
    again ? "warning" : "info",
  );
  if (!ok) return;
  await run(user, async () => {
    const { password } = await api.post<{ password: string }>(userPath(user, "/reset-password"));
    showPassword(user, password);
  });
}

const router = useRouter();

async function deactivate(user: AdminUser) {
  const managed = departments.value.filter((d) => d.managerIds?.includes(user.id)).map((d) => d.name);
  // 他负责的应用:离职后照常运行,但没人能再发布、回滚、改密钥,提示先转交
  let owned: AdminAppView[] = [];
  try {
    owned = (await api.get<AdminAppView[]>("/api/admin/apps")).filter((a) => a.ownerId === user.id);
  } catch {
    // 读不到应用列表不影响标记离职,只是少了提示
  }
  const base =
    `把 ${user.name} 标记为离职：立即不能登录，已经登录的地方都会退出，个人令牌和密码作废${user.isAdmin ? "，管理员身份取消" : ""}` +
    `${managed.length ? `，不再担任 ${managed.join("、")} 的负责人（需要的话请在“部门”页另设负责人）` : ""}。\n\n`;
  if (owned.length === 0) {
    const ok = await confirm(base + "以后可以恢复在职。", "标记离职", "标记离职");
    if (ok) await run(user, () => api.post(userPath(user, "/deactivate")), `${user.name} 已标记为离职`);
    return;
  }
  const names = owned.slice(0, 5).map((a) => a.name).join("、") + (owned.length > 5 ? ` 等` : "");
  let action: "confirm" | "cancel" | "close";
  try {
    await ElMessageBox.confirm(
      base +
        `他负责 ${owned.length} 个应用（${names}）。离职后应用照常运行、同事照常访问，但没人能再发布、回滚或改密钥。` +
        "建议先转交给接手的同事，也可以离职后在“管理应用”里转交。以后可以恢复在职。",
      "标记离职",
      { confirmButtonText: "标记离职", cancelButtonText: "先去转交", distinguishCancelAndClose: true, type: "warning" },
    );
    action = "confirm";
  } catch (reason) {
    action = reason === "cancel" ? "cancel" : "close";
  }
  if (action === "cancel") void router.push({ path: "/admin", query: { owner: user.id } });
  if (action === "confirm") await run(user, () => api.post(userPath(user, "/deactivate")), `${user.name} 已标记为离职`);
}

async function reactivate(user: AdminUser) {
  const ok = await confirm(
    `恢复 ${user.name} 为在职：还是原来的账号和应用，恢复后是普通员工。密码和个人令牌已经作废，` +
      (initial.value.enabled ? "本人用统一初始密码重新登录、改密码，" : "要重新生成初始密码，本人登录后") +
      "重新领令牌。",
    "恢复在职",
    "恢复",
    "info",
  );
  if (ok) await run(user, () => api.post(userPath(user, "/reactivate")), `${user.name} 已恢复在职`);
}

async function toggleAdmin(user: AdminUser) {
  const make = !user.isAdmin;
  const ok = await confirm(
    make
      ? `把 ${user.name} 设为平台管理员：可以管理全部应用（查看、停用、转交、删除）、人员和部门，查看审计日志，并接收告警。`
      : `取消 ${user.name} 的平台管理员身份。`,
    make ? "设为管理员" : "取消管理员",
    make ? "设为管理员" : "取消管理员",
  );
  if (ok) await run(user, () => api.post(userPath(user, "/admin"), { isAdmin: make }), make ? "已设为管理员" : "已取消管理员");
}

function onCommand(user: AdminUser, command: string) {
  if (command === "admin") void toggleAdmin(user);
  else if (command === "deactivate") void deactivate(user);
  else if (command === "reactivate") void reactivate(user);
}

// ---- 统一初始密码弹窗:查看、复制群公告、换一个 ----
const sharedModal = reactive({ open: false, rotating: false });

const announcement = computed(() => {
  const password = initial.value.enabled ? initial.value.password : "";
  return [
    "Ferry 已开通，请尽快登录并修改密码：",
    `- 登录地址：${location.origin}/login`,
    "- 账号：你的手机号（或工号）",
    `- 初始密码：${password ?? ""}`,
    "首次登录后要改成你自己的密码。在你改密码之前，知道你手机号和这个初始密码的人都能登录你的账号，所以请今天就改。",
  ].join("\n");
});

async function rotateShared() {
  const ok = await confirm(
    "换一个统一初始密码：旧的立即不能用，还没改过密码的人要用新的登录；已经改过密码的人不受影响。",
    "换一个统一初始密码",
    "换一个",
  );
  if (!ok) return;
  sharedModal.rotating = true;
  try {
    initial.value = await api.post<InitialPasswordView>("/api/admin/initial-password/rotate");
    ElMessage.success("已换成新的统一初始密码");
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    sharedModal.rotating = false;
  }
}

const notChanged = computed(() => users.value.filter((u) => u.active && u.password === "none" && onShared(u)).length);

// ---- 新增和修改 ----
const dialog = reactive({
  open: false,
  saving: false,
  editing: undefined as AdminUser | undefined,
  form: { name: "", mobile: "", jobNumber: "", departmentIds: [] as string[], isAdmin: false },
});

function openCreate() {
  dialog.editing = undefined;
  dialog.form = { name: "", mobile: "", jobNumber: "", departmentIds: [], isAdmin: false };
  dialog.open = true;
}

function openEdit(user: AdminUser) {
  dialog.editing = user;
  dialog.form = {
    name: user.name,
    mobile: user.mobile ?? "",
    jobNumber: user.jobNumber ?? "",
    departmentIds: [...user.departmentIds],
    isAdmin: user.isAdmin,
  };
  dialog.open = true;
}

async function save() {
  if (dialog.saving) return;
  const { name, mobile, jobNumber, departmentIds, isAdmin } = dialog.form;
  const body = { name, mobile, jobNumber, departmentIds };
  dialog.saving = true;
  try {
    if (dialog.editing) {
      await api.post(userPath(dialog.editing), body);
      dialog.open = false;
      ElMessage.success("已保存");
      await load();
      return;
    }
    const { id } = await api.post<{ id: string }>("/api/admin/users", { ...body, isAdmin });
    dialog.open = false;
    await load();
    const created = users.value.find((u) => u.id === id);
    if (created && onShared(created)) {
      ElMessage.success(`已添加 ${created.name}，用统一初始密码首次登录`);
      return;
    }
    if (created && (await confirm(`已添加 ${created.name}。现在给他生成初始密码吗？`, "已添加", "生成初始密码", "info"))) {
      const { password } = await api.post<{ password: string }>(userPath(created, "/reset-password"));
      showPassword(created, password);
      await load();
    }
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    dialog.saving = false;
  }
}

onMounted(() => void load());
</script>

<template>
  <section class="ops-page">
    <el-result v-if="forbidden" icon="warning" title="只有平台管理员可以使用这个页面" />
    <template v-else>
      <div class="content-panel">
        <div class="panel-toolbar">
          <div class="filter-bar">
            <el-radio-group v-model="status">
              <el-radio-button value="active">在职 {{ counts.active }}</el-radio-button>
              <el-radio-button value="inactive">已离职 {{ counts.inactive }}</el-radio-button>
              <el-radio-button value="all">全部 {{ users.length }}</el-radio-button>
            </el-radio-group>
            <el-input
              v-model="filter"
              clearable
              :prefix-icon="Search"
              placeholder="按姓名、手机号、工号或部门筛选"
              style="width: 280px"
            />
            <el-select v-model="roleFilter" clearable placeholder="全部角色" style="width: 130px">
              <el-option v-for="(label, key) in ROLE_LABEL" :key="key" :value="key" :label="label" />
            </el-select>
            <el-check-tag v-if="unmatched.size" :checked="onlyUnmatched" type="warning" @change="onlyUnmatched = !onlyUnmatched">
              钉钉里找不到 {{ unmatched.size }}
            </el-check-tag>
          </div>
          <div class="filter-bar">
            <DingTalkSyncBar v-if="sync" :status="sync" @synced="load()" />
            <el-button v-if="initial.enabled" :icon="Key" @click="sharedModal.open = true">统一初始密码</el-button>
            <el-button :icon="Refresh" :loading="refreshing" @click="load(true)">刷新</el-button>
            <el-button type="primary" :icon="Plus" :disabled="loading || departments.length === 0" @click="openCreate">新增人员</el-button>
          </div>
        </div>
        <el-table v-loading="loading" class="data-table" :data="pagedItems" :empty-text="loading ? ' ' : status === 'inactive' ? '没有已离职的人员' : '还没有人员'">
          <el-table-column label="姓名" min-width="180">
            <template #default="{ row }">
              <div class="person-cell">
                <span class="person-avatar" :class="{ muted: !row.active }">{{ Array.from(row.name)[0] ?? "?" }}</span>
                <div>
                  <span :class="{ muted: !row.active }" class="person-name">{{ row.name }}</span>
                  <StatusTag v-if="!row.active" type="info" class="tag">已离职</StatusTag>
                  <StatusTag v-if="row.id === me?.id" type="info" plain class="tag">我</StatusTag>
                  <StatusTag v-if="sync && row.dingtalk" type="primary" plain class="tag" title="从钉钉同步来的">钉钉</StatusTag>
                  <StatusTag
                    v-if="unmatched.has(row.id)"
                    type="warning"
                    class="tag"
                    title="控制台建的人，钉钉里没有手机号相同的人。核对手机号（改对后下次同步会对应上），或者标记离职；外部人员可以留着"
                  >
                    钉钉里找不到
                  </StatusTag>
                  <StatusTag
                    v-if="missing.has(row.id)"
                    type="danger"
                    class="tag"
                    title="上次同步在钉钉里没取到这个人。下次同步还没有就标记离职；如果他还在职，检查钉钉应用的通讯录权限范围（隐藏部门、企业账号）"
                  >
                    下次同步离职
                  </StatusTag>
                  <StatusTag v-if="conflicts.has(row.id)" type="warning" class="tag" title="钉钉里的手机号或工号和别的在职人员重复，这一项没有写入">
                    账号重复
                  </StatusTag>
                </div>
              </div>
            </template>
          </el-table-column>
          <el-table-column label="手机号" width="135">
            <template #default="{ row }"><span class="mono">{{ row.mobile ?? "—" }}</span></template>
          </el-table-column>
          <el-table-column label="工号" width="110">
            <template #default="{ row }"><span class="mono">{{ row.jobNumber ?? "—" }}</span></template>
          </el-table-column>
          <el-table-column label="部门" min-width="160">
            <template #default="{ row }">{{ namesOf(row).join("、") || "—" }}</template>
          </el-table-column>
          <el-table-column label="角色" min-width="170">
            <template #default="{ row }">
              <div class="role-cell">
                <StatusTag
                  v-if="row.isAdmin"
                  type="primary"
                  :title="row.fixedAdmin ? '在服务配置 ADMIN_USERS 里指定，控制台上不能取消' : '在控制台设为管理员'"
                >
                  {{ row.fixedAdmin ? "平台管理员(配置)" : "平台管理员" }}
                </StatusTag>
                <span v-if="managedOf(row).length" class="role-line">
                  <StatusTag type="warning">部门负责人</StatusTag>
                  <span class="status-note">{{ managedOf(row).join("、") }}</span>
                </span>
                <span v-if="!row.isAdmin && !managedOf(row).length" class="muted">{{ row.active ? "员工" : "—" }}</span>
              </div>
            </template>
          </el-table-column>
          <el-table-column label="登录密码" width="155">
            <template #default="{ row }">
              <StatusTag v-if="row.active" :type="passwordTag(row)[1]" :title="passwordTag(row)[2]">
                {{ passwordTag(row)[0] }}
              </StatusTag>
              <span v-else class="muted">不能登录</span>
            </template>
          </el-table-column>
          <el-table-column width="260" align="right">
            <template #default="{ row }">
              <el-button size="small" :disabled="!!busy || locked(row)" :title="locked(row) ? LOCKED_TIP : undefined" @click="openEdit(row)">编辑</el-button>
              <el-button
                v-if="row.active && !(onShared(row) && row.password === 'none')"
                size="small"
                :loading="busy === row.id"
                :disabled="!!busy && busy !== row.id"
                @click="reset(row)"
              >
                {{ row.password === "none" ? "生成初始密码" : "重置密码" }}
              </el-button>
              <el-dropdown trigger="click" :disabled="!!busy" @command="(c: string) => onCommand(row, c)">
                <el-button size="small" :disabled="!!busy">更多</el-button>
                <template #dropdown>
                  <el-dropdown-menu>
                    <template v-if="row.active">
                      <el-dropdown-item command="admin" :disabled="row.fixedAdmin || (row.isAdmin && row.id === me?.id)">
                        {{ row.isAdmin ? "取消管理员" : "设为管理员" }}
                      </el-dropdown-item>
                      <el-dropdown-item command="deactivate" :disabled="row.id === me?.id || row.fixedAdmin || locked(row)" divided>
                        {{ locked(row) ? "离职在钉钉里处理" : "标记离职" }}
                      </el-dropdown-item>
                    </template>
                    <el-dropdown-item v-else command="reactivate" :disabled="locked(row)">
                      {{ locked(row) ? "恢复在钉钉里处理" : "恢复在职" }}
                    </el-dropdown-item>
                  </el-dropdown-menu>
                </template>
              </el-dropdown>
            </template>
          </el-table-column>
        </el-table>
        <TableFooter v-model:current-page="currentPage" v-model:page-size="pageSize" :total="total" unit="人" />
      </div>
    </template>

    <!-- 初始密码一键复制弹窗 -->
    <el-dialog
      v-model="passwordModal.open"
      title="初始密码已生成"
      width="min(460px, 92vw)"
      :close-on-click-modal="false"
      @closed="passwordModal.password = ''"
    >
      <div class="pw-modal-body">
        <el-alert type="warning" :closable="false" show-icon title="此密码仅展示这一次，请私下转交本人，切勿发在公开群聊中。" />
        <div class="pw-display">
          <div class="pw-display-label"><el-icon><Key /></el-icon> {{ passwordModal.name }} 的初始密码</div>
          <div class="pw-display-code">
            <code>{{ passwordModal.password }}</code>
            <el-button type="primary" size="small" :icon="CopyDocument" @click="copyText(passwordModal.password, '已复制初始密码')">
              复制密码
            </el-button>
          </div>
        </div>
        <div class="handoff-box">
          <div class="handoff-head">
            <span>发给员工的登录指引（可一键复制私信）</span>
            <el-button link type="primary" :icon="CopyDocument" @click="copyText(handoffMessage, '已复制完整登录指引')">复制整段</el-button>
          </div>
          <pre>{{ handoffMessage }}</pre>
        </div>
      </div>
      <template #footer>
        <el-button type="primary" @click="passwordModal.open = false">我已妥善记录</el-button>
      </template>
    </el-dialog>

    <!-- 统一初始密码 -->
    <el-dialog v-model="sharedModal.open" title="统一初始密码" width="min(500px, 92vw)">
      <div class="pw-modal-body">
        <el-alert
          type="warning"
          :closable="false"
          show-icon
          :title="`还没改过密码的人（现在 ${notChanged} 人）都用这个密码首次登录，登录后必须改成自己的。`"
          description="改密码之前，知道他手机号和这个密码的人都能抢先登录，所以请提醒大家尽快登录。发现账号被别人抢先改了密码，给他重置密码即可。平台管理员不能用统一初始密码。"
        />
        <el-alert v-if="initial.enabled && initial.error" type="error" :closable="false" show-icon :title="initial.error" />
        <template v-else-if="initial.enabled">
          <div class="pw-display">
            <div class="pw-display-label"><el-icon><Key /></el-icon> 统一初始密码</div>
            <div class="pw-display-code">
              <code>{{ initial.password }}</code>
              <el-button type="primary" size="small" :icon="CopyDocument" @click="copyText(initial.password ?? '', '已复制统一初始密码')">
                复制密码
              </el-button>
            </div>
          </div>
          <div class="handoff-box">
            <div class="handoff-head">
              <span>发到公司群的通知</span>
              <el-button link type="primary" :icon="CopyDocument" @click="copyText(announcement, '已复制通知')">复制整段</el-button>
            </div>
            <pre>{{ announcement }}</pre>
          </div>
        </template>
      </div>
      <template #footer>
        <el-button :loading="sharedModal.rotating" @click="rotateShared">换一个</el-button>
        <el-button type="primary" @click="sharedModal.open = false">关闭</el-button>
      </template>
    </el-dialog>

    <!-- 新增/编辑人员 -->
    <el-dialog v-model="dialog.open" :title="dialog.editing ? `编辑 ${dialog.editing.name}` : '新增人员'" width="min(480px, 92vw)" :close-on-click-modal="false">
      <el-form label-width="76px" @submit.prevent="save">
        <el-form-item label="姓名" required>
          <el-input v-model="dialog.form.name" maxlength="40" placeholder="员工真实姓名" />
        </el-form-item>
        <el-form-item label="手机号">
          <el-input v-model="dialog.form.mobile" maxlength="20" placeholder="登录用，和工号至少填一个" />
        </el-form-item>
        <el-form-item label="工号">
          <el-input v-model="dialog.form.jobNumber" maxlength="32" placeholder="选填，也可以用来登录" />
        </el-form-item>
        <el-form-item label="部门" required>
          <el-tree-select
            v-model="dialog.form.departmentIds"
            :data="tree"
            multiple
            check-strictly
            default-expand-all
            :render-after-expand="false"
            placeholder="选择所属部门（可多选）"
            style="width: 100%"
          />
        </el-form-item>
        <p v-if="sync && !dialog.editing" class="status-note">
          人员已从钉钉同步。这里只用来添加钉钉里没有的人（如外部人员）；手机号和钉钉里某人相同的，下次同步会对应上那个人。
        </p>
        <el-form-item v-if="!dialog.editing" label="">
          <el-checkbox v-model="dialog.form.isAdmin">设为平台管理员</el-checkbox>
        </el-form-item>
        <p v-if="dialog.editing && dialog.editing.departmentIds.join() !== dialog.form.departmentIds.join()" class="status-note">
          换部门后，“本部门可见”的应用对他是否可见、他的应用对谁可见，都将立即按新部门判定。
        </p>
      </el-form>
      <template #footer>
        <el-button @click="dialog.open = false">取消</el-button>
        <el-button type="primary" :loading="dialog.saving" @click="save">{{ dialog.editing ? "保存修改" : "确认添加" }}</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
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
.role-cell { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
.role-line { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; }

.pw-modal-body { display: flex; flex-direction: column; gap: 14px; }
.pw-display {
  padding: 14px 16px;
  border: 1px solid var(--color-brand-border-strong);
  border-radius: 12px;
  background: var(--color-brand-surface);
}
.pw-display-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  color: var(--color-brand-dark);
  font-size: 12px;
  font-weight: 700;
}
.pw-display-code { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.pw-display-code code {
  flex: 1;
  padding: 8px 12px;
  border: 1px solid var(--color-brand-border);
  background: #fff;
  color: var(--color-text-heading);
  font-size: 16px;
  font-weight: 700;
  letter-spacing: 0.04em;
}
.handoff-box {
  padding: 12px 14px;
  border: 1px solid var(--color-border);
  border-radius: 12px;
  background: var(--color-bg-page);
}
.handoff-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 600;
}
.handoff-box pre {
  margin: 0;
  color: var(--color-text-primary);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.65;
  white-space: pre-wrap;
}
</style>
