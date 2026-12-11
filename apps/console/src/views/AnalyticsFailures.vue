<script setup lang="ts">
import { ElMessage } from "element-plus";
import { computed, ref, watch } from "vue";
import { useRoute, useRouter, type LocationQueryRaw } from "vue-router";
import { api, ApiError, type FailedRelease, type ReleaseDetail, type ReleaseState } from "../api";
import { chinaDay, duration, outcomeText } from "../analytics";
import { STATE, time } from "../labels";

const route = useRoute();
const router = useRouter();

const items = ref<FailedRelease[]>([]);
const total = ref(0);
const loading = ref(false);
const forbidden = ref(false);
const selectedId = ref<string>();
const detail = ref<ReleaseDetail>();
const detailLoading = ref(false);
let requestSeq = 0;
let detailSeq = 0;

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const filters = computed(() => ({
  from: str(route.query.from),
  to: str(route.query.to),
  app: str(route.query.app),
  owner: str(route.query.owner),
  reason: str(route.query.reason),
  stage: str(route.query.stage),
}));
const dateRange = computed<[string, string]>(() => [filters.value.from ?? chinaDay(-29), filters.value.to ?? chinaDay()]);

const STAGE_TEXT: Record<string, string> = { build: "构建", migration: "迁移", healthcheck: "健康检查", platform: "部署平台", ferry: "Ferry" };
/** 筛选条件的说明:原因的中文名从列表里取,列表为空时显示原因的键 */
const reasonLabel = computed(() => items.value[0]?.reasonLabel ?? filters.value.reason);
const owners = computed(() => [...new Map(items.value.map((i) => [i.ownerId, i.ownerName])).entries()]);

function setQuery(patch: Record<string, string | undefined>) {
  const next: LocationQueryRaw = { ...route.query, ...patch };
  for (const key of Object.keys(next)) if (!next[key]) delete next[key];
  void router.replace({ query: next });
}

async function load() {
  const seq = ++requestSeq;
  loading.value = true;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters.value)) if (value) params.set(key, value);
  try {
    const result = await api.get<{ items: FailedRelease[]; total: number }>(`/api/admin/analytics/failures?${params.toString()}`);
    if (seq !== requestSeq) return;
    items.value = result.items;
    total.value = result.total;
    if (!result.items.some((i) => i.releaseId === selectedId.value)) void select(result.items[0]?.releaseId);
  } catch (err) {
    if (seq !== requestSeq) return;
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    else ElMessage.error((err as Error).message);
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

async function select(id: string | undefined) {
  const seq = ++detailSeq;
  selectedId.value = id;
  detail.value = undefined;
  if (!id) return;
  detailLoading.value = true;
  try {
    const result = await api.get<ReleaseDetail>(`/api/admin/analytics/releases/${encodeURIComponent(id)}`);
    if (seq === detailSeq) detail.value = result;
  } catch (err) {
    if (seq === detailSeq) ElMessage.error((err as Error).message);
  } finally {
    if (seq === detailSeq) detailLoading.value = false;
  }
}

watch(
  () => JSON.stringify(filters.value),
  () => void load(),
  { immediate: true },
);

/** 每一步花了多久:到下一步开始为止;最后一项是结束时的状态 */
const steps = computed(() => {
  const d = detail.value;
  if (!d) return [];
  const history = d.history.filter((h) => h.state !== "PENDING" || d.history.length === 1);
  return history.map((h, i) => {
    const next = history[i + 1];
    const last = i === history.length - 1;
    const failedStep = !!d.error && !last && history[i + 1] && i === history.length - 2;
    return {
      state: h.state,
      label: STATE[h.state as ReleaseState]?.[0] ?? h.state,
      took: next ? duration(new Date(next.at).getTime() - new Date(h.at).getTime()) : time(h.at),
      tone: last ? (d.state === "LIVE" ? "ok" : "bad") : failedStep ? "bad" : "ok",
      last,
    };
  });
});

const rowClass = ({ row }: { row: FailedRelease }) => (row.releaseId === selectedId.value ? "selected-row" : "");
</script>

<template>
  <section class="ops-page">
    <el-result v-if="forbidden" icon="warning" title="只有平台管理员可以使用这个页面" />
    <div v-else class="failure-layout">
      <div class="content-panel list-panel">
        <div class="panel-toolbar">
          <div class="filter-bar">
            <el-date-picker
              :model-value="dateRange"
              type="daterange"
              value-format="YYYY-MM-DD"
              range-separator="至"
              :clearable="false"
              style="width: 260px"
              @update:model-value="(v: [string, string]) => setQuery({ from: v?.[0], to: v?.[1] })"
            />
            <el-tag v-if="filters.reason" closable disable-transitions @close="setQuery({ reason: undefined })">原因：{{ reasonLabel }}</el-tag>
            <el-tag v-if="filters.stage" closable disable-transitions @close="setQuery({ stage: undefined })">
              阶段：{{ STAGE_TEXT[filters.stage] ?? filters.stage }}
            </el-tag>
            <el-tag v-if="filters.app" closable disable-transitions @close="setQuery({ app: undefined })">应用：{{ filters.app }}</el-tag>
            <el-tag v-if="filters.owner" closable disable-transitions @close="setQuery({ owner: undefined })">
              负责人：{{ owners.find(([id]) => id === filters.owner)?.[1] ?? filters.owner }}
            </el-tag>
          </div>
          <span class="status-note">共 {{ total }} 次{{ total > items.length ? `,显示最近 ${items.length} 次` : "" }}</span>
        </div>
        <el-table
          v-loading="loading"
          class="data-table clickable"
          :data="items"
          :row-class-name="rowClass"
          :empty-text="loading ? ' ' : '这段时间没有符合条件的失败发布'"
          @row-click="(row: FailedRelease) => select(row.releaseId)"
        >
          <el-table-column label="时间" width="165">
            <template #default="{ row }">{{ time(row.createdAt) }}</template>
          </el-table-column>
          <el-table-column label="应用" prop="app" min-width="140" />
          <el-table-column label="负责人" prop="ownerName" width="100" />
          <el-table-column v-if="!filters.reason" label="原因" prop="reasonLabel" min-width="170" />
          <el-table-column label="第几次" width="80">
            <template #default="{ row }">第 {{ row.attempt }} 次</template>
          </el-table-column>
          <el-table-column label="后来" min-width="150">
            <template #default="{ row }">{{ outcomeText(row.outcome) }}</template>
          </el-table-column>
        </el-table>
      </div>

      <div v-loading="detailLoading" class="content-panel detail-panel">
        <template v-if="detail">
          <div class="panel-toolbar">
            <span class="panel-title">{{ detail.app }} · {{ detail.version }}</span>
            <router-link :to="{ path: `/apps/${encodeURIComponent(detail.app)}`, query: { from: 'admin' } }">打开应用详情</router-link>
          </div>
          <div class="status-note">{{ detail.ownerName }} · {{ time(detail.createdAt) }}</div>
          <ol class="steps">
            <li v-for="s in steps" :key="s.state + s.took" :class="s.tone">
              <span class="step-dot" aria-hidden="true">{{ s.tone === "ok" ? "✓" : "✕" }}</span>
              <span class="step-name">{{ s.label }}</span>
              <span class="step-took">{{ s.took }}</span>
            </li>
          </ol>
          <template v-if="detail.error">
            <div class="error-box">
              <span class="error-title">{{ detail.error.reasonLabel }} · <code>{{ detail.error.type }}</code></span>
              <span>{{ detail.error.message }}</span>
            </div>
            <div class="block">
              <span class="block-title">日志</span>
              <pre class="terminal-body detail-logs">{{ detail.error.logs || "(没有日志)" }}</pre>
            </div>
            <div v-if="detail.error.hint" class="block">
              <span class="block-title">给 agent 的修复提示</span>
              <span class="hint">{{ detail.error.hint }}</span>
            </div>
          </template>
        </template>
        <div v-else-if="!detailLoading" class="status-note">选一次发布查看经过和日志</div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.failure-layout {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacing-section);
  align-items: flex-start;
}
.list-panel { flex: 999 1 560px; min-width: 0; }
.detail-panel {
  flex: 1 1 380px;
  min-width: 0;
  min-height: 120px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.detail-panel .panel-toolbar { margin-bottom: 0; }
.clickable :deep(.el-table__row) { cursor: pointer; }
.clickable :deep(.selected-row > td.el-table__cell) { background: var(--color-brand-hover); }
.steps {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: var(--font-size-body);
}
.steps li { display: flex; align-items: center; gap: 10px; }
.step-dot {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
}
.ok .step-dot { background: #ECFDF5; color: #047857; }
.bad .step-dot { background: #FEE2E2; color: #B91C1C; }
.step-name { flex: 1; }
.step-took { color: var(--color-text-secondary); font-variant-numeric: tabular-nums; }
.error-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border-radius: 10px;
  background: #FEF2F2;
  font-size: var(--font-size-body);
  line-height: 1.6;
}
.error-title { color: #991B1B; font-weight: 600; }
.block { display: flex; flex-direction: column; gap: 6px; font-size: var(--font-size-body); }
.block-title { color: var(--color-text-secondary); font-size: var(--font-size-caption); font-weight: 600; }
.hint { line-height: 1.6; }
.detail-logs { max-height: 360px; margin: 0; white-space: pre-wrap; word-break: break-all; }
</style>
