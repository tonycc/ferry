<script setup lang="ts">
import { Search, WarningFilled } from "@element-plus/icons-vue";
import { ElMessage } from "element-plus";
import { computed, ref, watch } from "vue";
import { api, type TransferCandidates, type TransferResult, type Visibility } from "../api";

/**
 * 转交负责人的弹窗。负责人本人(应用详情)和管理员(管理全部应用)共用:
 * 名单从 /api/apps/:name/transfer 读(在职的人,不含现负责人;名额满了的标出来不能选),
 * 选中后说明转交会带来什么变化,确认后立即生效,不需要接收人确认。
 * 管理员转交时可以填原因(写进审计日志和通知)
 */
const open = defineModel<boolean>({ required: true });
const props = defineProps<{
  appName: string;
  visibility: Visibility;
  disabled?: boolean;
  /** 管理员在“管理全部应用”里转交:显示现负责人和原因输入框,说明写给管理员看 */
  asAdmin?: boolean;
}>();
const emit = defineEmits<{ done: [result: TransferResult] }>();

const data = ref<TransferCandidates>();
const loading = ref(false);
const keyword = ref("");
const picked = ref<string>();
const reason = ref("");
const saving = ref(false);
let seq = 0;

watch(open, async (visible) => {
  if (!visible) return;
  const current = ++seq;
  data.value = undefined;
  picked.value = undefined;
  keyword.value = "";
  reason.value = "";
  loading.value = true;
  try {
    const result = await api.get<TransferCandidates>(`/api/apps/${encodeURIComponent(props.appName)}/transfer`);
    if (current === seq) data.value = result;
  } catch (err) {
    if (current !== seq) return;
    ElMessage.error((err as Error).message);
    open.value = false;
  } finally {
    if (current === seq) loading.value = false;
  }
}, { immediate: true });

const candidates = computed(() => {
  const q = keyword.value.trim().toLowerCase();
  const list = data.value?.candidates ?? [];
  const matched = q
    ? list.filter((u) => u.name.toLowerCase().includes(q) || u.departmentNames.some((d) => d.toLowerCase().includes(q)))
    : list;
  return [...matched].sort((a, b) => Number(a.quotaFull) - Number(b.quotaFull) || a.name.localeCompare(b.name, "zh-CN"));
});

const target = computed(() => data.value?.candidates.find((u) => u.id === picked.value));
const deptText = (names: string[]) => (names.length ? names.join("、") : "（没有部门）");

/** 选中某人后,转交会带来的变化 */
const impact = computed(() => {
  const to = target.value;
  const owner = data.value?.owner;
  if (!to || !owner) return [];
  // 按部门 ID 比较:不同部门可能同名(如两个事业部下都有“综合组”)
  const sameDepts =
    to.departmentIds.length === owner.departmentIds.length && to.departmentIds.every((d) => owner.departmentIds.includes(d));
  const lines: string[] = [];
  switch (props.visibility) {
    case "department":
      lines.push(
        sameDepts
          ? `${to.name} 和现负责人在同样的部门，“本部门可见”的范围不变。`
          : `“本部门可见”改按 ${to.name} 所在的 ${deptText(to.departmentNames)} 判断，原来能看到的同事可能看不到了。`,
      );
      break;
    case "self":
      lines.push(`可见范围是“仅自己”：转交后只有 ${to.name} 和他的上级能打开。`);
      break;
    case "company":
      lines.push("可见范围是“全公司可见”，谁能访问不变。");
      break;
    case "custom":
      lines.push("可见范围是“指定范围”，名单不变。");
      break;
  }
  lines.push(
    sameDepts
      ? "上级（部门负责人）不变。"
      : `${to.name} 的上级（部门负责人）将能看到这个应用，现负责人的上级将不再看得到。`,
  );
  lines.push(
    `${to.name} 能发布、回滚、下线、看运行日志和管理密钥；密钥原样保留，看得到名称、看不到值。接手后让 Agent 用 download_app 下载在线版本的代码继续改。`,
  );
  if (!props.asAdmin) lines.push("你将不再能操作这个应用，之后按可见范围访问。");
  if (props.disabled) lines.push("这个应用已被停用，转交后仍是停用状态。");
  return lines;
});

function pick(user: TransferCandidates["candidates"][number]) {
  if (!user.quotaFull) picked.value = user.id;
}

async function submit() {
  if (!target.value || saving.value) return;
  saving.value = true;
  try {
    const result = await api.post<TransferResult>(`/api/apps/${encodeURIComponent(props.appName)}/transfer`, {
      to: target.value.id,
      ...(props.asAdmin && reason.value.trim() ? { reason: reason.value.trim() } : {}),
    });
    open.value = false;
    ElMessage.success(`${props.appName} 已转交给 ${result.ownerName}`);
    emit("done", result);
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <el-dialog v-model="open" :title="`转交 ${appName}`" width="min(600px, 94vw)" class="transfer-dialog" append-to-body>
    <div v-loading="loading" class="transfer-body">
      <template v-if="data">
        <div v-if="asAdmin" class="owner-row">
          <span class="field-label">现负责人</span>
          <b>{{ data.owner.name }}</b>
          <span v-if="!data.owner.active" class="gone-tag">已离职</span>
          <span class="muted">{{ deptText(data.owner.departmentNames) }}</span>
        </div>

        <div class="field-label">接收人（只列在职的同事）</div>
        <el-input v-model="keyword" clearable :prefix-icon="Search" placeholder="按姓名或部门搜索" />
        <div class="candidates" role="radiogroup" aria-label="选择接收人">
          <button
            v-for="u in candidates"
            :key="u.id"
            type="button"
            role="radio"
            class="candidate"
            :class="{ selected: picked === u.id }"
            :aria-checked="picked === u.id"
            :disabled="u.quotaFull || saving"
            @click="pick(u)"
          >
            <span class="radio" />
            <span class="candidate-main">
              <span class="candidate-name">{{ u.name }}</span>
              <span class="candidate-dept">{{ deptText(u.departmentNames) }}</span>
            </span>
            <span v-if="u.quotaFull" class="quota">在线应用已达 {{ data.maxAppsPerUser }} 个上限</span>
          </button>
          <div v-if="candidates.length === 0" class="empty">没有匹配的在职同事</div>
        </div>

        <template v-if="asAdmin">
          <label class="field-label" for="transfer-reason">原因（选填，写进审计日志和通知）</label>
          <el-input
            id="transfer-reason"
            v-model="reason"
            type="textarea"
            :rows="2"
            maxlength="500"
            placeholder="例如：原负责人已离职，由同组同事接手"
          />
        </template>

        <div v-if="impact.length" class="impact">
          <div class="impact-title"><el-icon><WarningFilled /></el-icon>转交后会发生什么</div>
          <ul>
            <li v-for="line in impact" :key="line">{{ line }}</li>
          </ul>
        </div>
        <p v-else class="status-note">
          转交直接生效，不需要对方确认。{{ data.online ? `应用在线，对方在线的应用不能超过 ${data.maxAppsPerUser} 个。` : "" }}
        </p>
      </template>
    </div>
    <template #footer>
      <el-button @click="open = false">取消</el-button>
      <el-button type="primary" :disabled="!target" :loading="saving" @click="submit">
        {{ target ? `确认转交给 ${target.name}` : "确认转交" }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.transfer-body { display: flex; flex-direction: column; gap: 12px; min-height: 120px; }
.field-label { color: var(--color-text-secondary); font-size: var(--font-size-caption); font-weight: 600; }
.owner-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border: 1px solid var(--color-border);
  border-radius: 12px;
  background: var(--color-brand-surface);
}
.gone-tag { padding: 0 8px; border-radius: 999px; background: #FFF7ED; color: #9A3412; font-size: 11px; font-weight: 600; line-height: 1.8; }
.candidates {
  display: flex;
  flex-direction: column;
  max-height: 260px;
  overflow-y: auto;
  border: 1px solid var(--color-border);
  border-radius: 12px;
}
.candidate {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 9px 14px;
  border: 0;
  border-bottom: 1px solid var(--color-bg-subtle);
  background: var(--color-bg-base);
  color: var(--color-text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.candidate:last-child { border-bottom: 0; }
.candidate:hover:not(:disabled) { background: var(--color-brand-hover); }
.candidate:focus-visible { outline: 2px solid var(--color-brand); outline-offset: -2px; }
.candidate.selected { background: var(--color-brand-soft); box-shadow: inset 3px 0 0 var(--color-brand); }
.candidate:disabled { cursor: not-allowed; background: #FAFBFD; color: var(--color-text-muted); }
.radio { flex-shrink: 0; width: 16px; height: 16px; border: 1.5px solid var(--color-border-strong); border-radius: 50%; }
.candidate.selected .radio { border: 5px solid var(--color-brand); }
.candidate-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.candidate-name { color: var(--color-text-heading); font-weight: 600; }
.candidate:disabled .candidate-name { color: var(--color-text-muted); }
.candidate-dept { color: var(--color-text-muted); font-size: var(--font-size-caption); }
.quota { margin-left: auto; color: #B45309; font-size: var(--font-size-caption); font-weight: 500; white-space: nowrap; }
.empty { padding: 18px; color: var(--color-text-muted); text-align: center; }
.impact {
  padding: 12px 14px;
  border: 1px solid #FDE68A;
  border-radius: 12px;
  background: #FFFBEB;
  color: #78350F;
  line-height: 1.65;
}
.impact-title { display: flex; align-items: center; gap: 6px; font-weight: 700; }
.impact ul { margin: 6px 0 0; padding-left: 20px; }
</style>
