<script setup lang="ts">
import { Check, Close, Folder, Search } from "@element-plus/icons-vue";
import { ElMessage } from "element-plus";
import { computed, onMounted, ref } from "vue";
import { api, type AudienceInput, type OrgPicker } from "../api";

/**
 * “指定范围”的名单编辑:左边部门树,点一个部门,右边列出它的直属员工逐个勾选,
 * 或者勾“整个部门”(可再勾“含下级部门”)。下面汇总已选的部门和人员。
 * 组织架构从 /api/org/picker 读(全部部门和在职人员,只有姓名和部门)
 */
const model = defineModel<AudienceInput>({ required: true });
const props = defineProps<{ disabled?: boolean; /** 负责人总能打开,不用列出来 */ ownerId?: string }>();

const picker = ref<OrgPicker>({ departments: [], users: [] });
const loading = ref(true);
const current = ref<string>();
const keyword = ref("");

const byId = computed(() => new Map(picker.value.departments.map((d) => [d.id, d])));
const departmentName = (id: string) => byId.value.get(id)?.name ?? id;
const childrenOf = (id: string | null) =>
  picker.value.departments.filter((d) => d.parentId === id).sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
const hasChildren = (id: string) => picker.value.departments.some((d) => d.parentId === id);

/** 部门树按层级展开成一列(带缩进深度) */
const rows = computed(() => {
  const out: { id: string; name: string; depth: number }[] = [];
  const walk = (parent: string, depth: number) => {
    for (const d of childrenOf(parent)) {
      out.push({ id: d.id, name: d.name, depth });
      walk(d.id, depth + 1);
    }
  };
  // 根部门:上级为空,或上级不在列表里(数据不全时也能显示)
  for (const d of picker.value.departments.filter((x) => x.parentId === null || !byId.value.has(x.parentId))) {
    out.push({ id: d.id, name: d.name, depth: 0 });
    walk(d.id, 1);
  }
  return out;
});

const selectedDept = (id: string) => model.value.departments.find((d) => d.id === id);

/** 这个部门已经被整体选中(它自己,或某个勾了含下级的上级部门):返回选中的那个部门 */
function coveredBy(id: string): string | undefined {
  if (selectedDept(id)) return id;
  const seen = new Set<string>();
  let parent = byId.value.get(id)?.parentId;
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    if (selectedDept(parent)?.includeSub) return parent;
    parent = byId.value.get(parent)?.parentId;
  }
  return undefined;
}

const people = computed(() => picker.value.users.filter((u) => u.id !== props.ownerId));
/** 当前部门的直属员工;输入了关键字时是全部同事里匹配的人 */
const members = computed(() => {
  const q = keyword.value.trim().toLowerCase();
  const list = q
    ? people.value.filter((u) => u.name.toLowerCase().includes(q))
    : people.value.filter((u) => !!current.value && u.departmentIds.includes(current.value));
  return [...list].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
});
const pickedInDept = (id: string) =>
  people.value.filter((u) => u.departmentIds.includes(id) && model.value.users.includes(u.id)).length;

/** 员工所在部门里有被整体选中的:返回那个部门名(这时不用再单独勾他) */
function personCoveredBy(userId: string): string | undefined {
  const user = people.value.find((u) => u.id === userId);
  for (const d of user?.departmentIds ?? []) {
    const by = coveredBy(d);
    if (by) return departmentName(by);
  }
  return undefined;
}

function update(next: Partial<AudienceInput>) {
  model.value = { ...model.value, ...next };
}

function toggleUser(id: string, on: boolean) {
  const users = model.value.users.filter((u) => u !== id);
  update({ users: on ? [...users, id] : users });
}

/**
 * 勾“整个部门”:默认含下级部门(没有下级的部门也是,这样以后在它下面新建的部门也包括在内);
 * 已单独勾的直属员工不再需要,一并去掉
 */
function toggleWhole(on: boolean) {
  const id = current.value;
  if (!id) return;
  if (!on) {
    update({ departments: model.value.departments.filter((d) => d.id !== id) });
    return;
  }
  const direct = new Set(people.value.filter((u) => u.departmentIds.includes(id)).map((u) => u.id));
  update({
    departments: [...model.value.departments, { id, includeSub: true }],
    users: model.value.users.filter((u) => !direct.has(u)),
  });
}

function setIncludeSub(on: boolean) {
  update({ departments: model.value.departments.map((d) => (d.id === current.value ? { ...d, includeSub: on } : d)) });
}

const removeDepartment = (id: string) => update({ departments: model.value.departments.filter((d) => d.id !== id) });
const removeUser = (id: string) => update({ users: model.value.users.filter((u) => u !== id) });
const userName = (id: string) => picker.value.users.find((u) => u.id === id)?.name ?? id;

function openDepartment(id: string) {
  current.value = id;
  keyword.value = "";
}

const currentWhole = computed(() => (current.value ? selectedDept(current.value) : undefined));
const currentCoveredByParent = computed(() => {
  const by = current.value ? coveredBy(current.value) : undefined;
  return by && by !== current.value ? departmentName(by) : undefined;
});
const searching = computed(() => !!keyword.value.trim());

onMounted(async () => {
  try {
    picker.value = await api.get<OrgPicker>("/api/org/picker");
    // 先打开已选的第一个部门;没有选过就打开最上级部门
    current.value = model.value.departments[0]?.id ?? rows.value[0]?.id;
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    loading.value = false;
  }
});
</script>

<template>
  <div v-loading="loading" class="audience">
    <div class="columns">
      <!-- 部门树 -->
      <div class="pane tree">
        <div class="pane-title">部门</div>
        <button
          v-for="r in rows"
          :key="r.id"
          type="button"
          class="dept"
          :class="{ on: r.id === current && !searching }"
          :aria-pressed="r.id === current && !searching"
          :style="{ paddingLeft: `${8 + r.depth * 14}px` }"
          @click="openDepartment(r.id)"
        >
          <el-icon aria-hidden="true"><Folder /></el-icon>
          <span class="dept-name">{{ r.name }}</span>
          <el-icon v-if="selectedDept(r.id)" class="mark" title="整个部门已选" aria-label="整个部门已选"><Check /></el-icon>
          <span v-else-if="pickedInDept(r.id)" class="mark count" :title="`已选 ${pickedInDept(r.id)} 人`">{{ pickedInDept(r.id) }}</span>
        </button>
      </div>

      <!-- 部门员工 -->
      <div class="pane members">
        <div class="members-head">
          <span class="pane-title strong">{{ searching ? "搜索结果" : current ? departmentName(current) : "" }}</span>
          <template v-if="current && !searching">
            <el-checkbox
              :model-value="!!currentWhole || !!currentCoveredByParent"
              :disabled="disabled || !!currentCoveredByParent"
              @update:model-value="(v: string | number | boolean) => toggleWhole(!!v)"
            >
              整个部门
            </el-checkbox>
            <el-checkbox
              v-if="hasChildren(current)"
              :model-value="!!currentWhole?.includeSub || !!currentCoveredByParent"
              :disabled="disabled || !currentWhole"
              @update:model-value="(v: string | number | boolean) => setIncludeSub(!!v)"
            >
              含下级部门
            </el-checkbox>
          </template>
          <el-input v-model="keyword" class="search" size="small" clearable :prefix-icon="Search" placeholder="按姓名搜索全部同事" />
        </div>
        <p class="hint">
          <template v-if="searching">勾选要加入的同事。</template>
          <template v-else-if="currentCoveredByParent">已包含在“{{ currentCoveredByParent }}（含下级）”里，这个部门的人都能打开。</template>
          <template v-else-if="currentWhole">整个部门都能打开，以后新加入的人也能。</template>
          <template v-else>勾选具体员工；或勾“整个部门”。</template>
        </p>
        <div class="member-list">
          <div v-for="u in members" :key="u.id" class="member" :class="{ covered: !!personCoveredBy(u.id) }">
            <el-checkbox
              :model-value="!!personCoveredBy(u.id) || model.users.includes(u.id)"
              :disabled="disabled || !!personCoveredBy(u.id)"
              @update:model-value="(v: string | number | boolean) => toggleUser(u.id, !!v)"
            >
              {{ u.name }}
            </el-checkbox>
            <span v-if="searching" class="hint">{{ u.departmentIds.map(departmentName).join("、") }}</span>
            <span v-else-if="personCoveredBy(u.id)" class="hint">随部门</span>
          </div>
          <p v-if="!loading && members.length === 0" class="empty">
            {{ searching ? "没有找到这个同事" : "这个部门没有直属员工，可以点开下级部门" }}
          </p>
        </div>
      </div>
    </div>

    <!-- 已选 -->
    <div class="picked">
      <span class="hint">已选 {{ model.departments.length }} 个部门、{{ model.users.length }} 人</span>
      <span v-for="d in model.departments" :key="d.id" class="chip dept-chip">
        <el-icon aria-hidden="true"><Folder /></el-icon>{{ departmentName(d.id) }}{{ d.includeSub && hasChildren(d.id) ? "（含下级）" : "" }}
        <button type="button" :disabled="disabled" :aria-label="`移除 ${departmentName(d.id)}`" @click="removeDepartment(d.id)">
          <el-icon><Close /></el-icon>
        </button>
      </span>
      <span v-for="id in model.users" :key="id" class="chip user-chip">
        {{ userName(id) }}
        <button type="button" :disabled="disabled" :aria-label="`移除 ${userName(id)}`" @click="removeUser(id)">
          <el-icon><Close /></el-icon>
        </button>
      </span>
    </div>
  </div>
</template>

<style scoped>
.audience { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.columns { display: grid; grid-template-columns: minmax(180px, 2fr) minmax(0, 3fr); gap: 12px; }
@media (max-width: 900px) { .columns { grid-template-columns: 1fr; } }
.pane { min-width: 0; border: 1px solid var(--color-border); border-radius: 10px; background: #fff; }
.pane-title { color: var(--color-text-muted); font-size: 12px; }
.pane-title.strong { color: var(--color-text-heading); font-size: 13px; font-weight: 600; }
.tree { display: flex; flex-direction: column; max-height: 320px; overflow: auto; padding: 8px; }
.tree > .pane-title { padding: 0 8px 6px; }
.dept {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  width: 100%;
  min-height: 32px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--color-text-primary);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.dept:hover { background: var(--color-brand-hover); }
.dept.on { background: var(--color-brand-soft); color: var(--color-brand); font-weight: 600; }
.dept:focus-visible { outline: 2px solid var(--color-brand); outline-offset: -2px; }
.dept-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mark { margin-left: auto; margin-right: 4px; color: var(--color-brand); }
.count { min-width: 18px; padding: 0 5px; border-radius: 999px; background: var(--color-brand-soft); font-size: 11px; line-height: 18px; text-align: center; }
.members { display: flex; flex-direction: column; }
.members-head { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 14px; padding: 10px 12px 0; }
.search { width: 180px; margin-left: auto; }
.hint { margin: 0; color: var(--color-text-muted); font-size: 12px; }
.members > .hint { padding: 6px 12px 8px; }
.member-list { max-height: 260px; overflow: auto; border-top: 1px solid var(--color-border); }
.member { display: flex; align-items: center; gap: 8px; padding: 0 12px; border-bottom: 1px solid #F1F5F9; }
.member.covered :deep(.el-checkbox__label) { color: var(--color-text-muted); }
.member .hint { margin-left: auto; }
.empty { margin: 0; padding: 18px 12px; color: var(--color-text-muted); font-size: 12px; text-align: center; }
.picked { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 4px 2px 10px; border-radius: 999px; font-size: 12px; }
.dept-chip { background: #F5F3FF; color: #6D28D9; }
.user-chip { background: var(--color-bg-subtle); color: var(--color-text-primary); }
.chip button { display: inline-grid; place-items: center; width: 18px; height: 18px; border: 0; border-radius: 50%; background: transparent; color: inherit; cursor: pointer; }
.chip button:hover:not(:disabled) { background: rgba(15, 23, 42, 0.08); }
</style>
