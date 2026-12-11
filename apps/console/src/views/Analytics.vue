<script setup lang="ts">
import { Refresh } from "@element-plus/icons-vue";
import { ElMessage } from "element-plus";
import { computed, ref, watch } from "vue";
import { useRoute, useRouter, type LocationQueryRaw } from "vue-router";
import { api, ApiError, type AnalyticsOverview, type FailureStage } from "../api";
import { chinaDay, METRIC_KEYS, METRICS, type MetricKey } from "../analytics";
import TrendChart from "../components/TrendChart.vue";

const route = useRoute();
const router = useRouter();

const data = ref<AnalyticsOverview>();
const loading = ref(false);
const forbidden = ref(false);
let requestSeq = 0;

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const filters = computed(() => ({
  from: str(route.query.from),
  to: str(route.query.to),
  app: str(route.query.app),
  owner: str(route.query.owner),
  grain: str(route.query.grain) === "month" ? "month" : "week",
}));
const metric = computed<MetricKey>(() => {
  const m = str(route.query.metric);
  return m && (METRIC_KEYS as string[]).includes(m) ? (m as MetricKey) : "success";
});

/** 查询参数里没写时间段就是最近 30 天(和接口的默认值一致) */
const dateRange = computed<[string, string]>(() => [filters.value.from ?? chinaDay(-29), filters.value.to ?? chinaDay()]);
/** 快捷项按北京时间的日期算(接口按北京时间分天),再换成本地时间的同一天交给日期选择器 */
const localDay = (day: string) => new Date(`${day}T00:00:00`);
const shortcuts = [7, 30, 90, 180].map((days) => ({
  text: `最近 ${days} 天`,
  value: () => [localDay(chinaDay(-(days - 1))), localDay(chinaDay())],
}));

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
    const result = await api.get<AnalyticsOverview>(`/api/admin/analytics?${params.toString()}`);
    if (seq === requestSeq) data.value = result;
  } catch (err) {
    if (seq !== requestSeq) return;
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    else ElMessage.error((err as Error).message);
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

// 只在时间段、筛选和粒度变了时重新读;点指标卡片只改 metric,不用重新读
watch(
  () => JSON.stringify(filters.value),
  () => void load(),
  { immediate: true },
);

const tiles = computed(() => {
  const d = data.value;
  if (!d) return [];
  return METRIC_KEYS.map((key) => {
    const def = METRICS[key];
    const value = def.value(d.metrics);
    const before = def.value(d.previous);
    const miss = def.target && value !== null && (def.higherIsBetter ? value < def.target.value : value > def.target.value);
    return {
      key,
      label: def.label,
      value: def.format(value),
      detail: def.detail(d.metrics),
      target: def.target?.label,
      miss,
      delta: value !== null && before !== null ? `较上期 ${def.delta(value - before)}` : "上期没有数据",
      incomplete: key === "active" && d.activeIncomplete,
    };
  });
});

const chart = computed(() => {
  const def = METRICS[metric.value];
  const d = data.value;
  const rate = metric.value === "success" || metric.value === "fix" || metric.value === "active";
  let domain: [number, number] | undefined = rate ? [0, 1] : undefined;
  if (metric.value === "duration") {
    // 纵轴分四格,上限取 4 的整数倍分钟,刻度正好落在整分钟上
    const max = Math.max(def.target?.value ?? 0, ...(d?.trend ?? []).map((p) => p.durationMedianMs ?? 0));
    domain = [0, Math.max(4, Math.ceil((max * 1.15) / 60_000 / 4) * 4) * 60_000];
  }
  return {
    title: `${def.label}(${filters.value.grain === "month" ? "按月" : "按周"})`,
    points: (d?.trend ?? []).map((p) => ({
      label: p.label,
      value: def.point(p),
      range: p.start === p.end ? p.start : `${p.start} 至 ${p.end}`,
    })),
    domain,
    target: def.target,
    format: def.format,
    axis: def.axis,
  };
});

const maxStage = computed(() => Math.max(1, ...(data.value?.stages ?? []).map((s) => s.count)));
const share = (count: number) => (data.value?.failures ? `${Math.round((count / data.value.failures) * 100)}%` : "—");

/** 下钻到失败的发布:带上当前的时间段和筛选 */
function drill(patch: { reason?: string; stage?: FailureStage }) {
  const query: LocationQueryRaw = { from: dateRange.value[0], to: dateRange.value[1], ...patch };
  if (filters.value.app) query.app = filters.value.app;
  if (filters.value.owner) query.owner = filters.value.owner;
  if (filters.value.grain === "month") query.grain = "month";
  void router.push({ path: "/analytics/failures", query });
}
</script>

<template>
  <section class="ops-page">
    <el-result v-if="forbidden" icon="warning" title="只有平台管理员可以使用这个页面" />
    <template v-else>
      <div class="content-panel">
        <div class="panel-toolbar">
          <div class="filter-bar">
            <el-date-picker
              :model-value="dateRange"
              type="daterange"
              value-format="YYYY-MM-DD"
              range-separator="至"
              :shortcuts="shortcuts"
              :clearable="false"
              style="width: 260px"
              @update:model-value="(v: [string, string]) => setQuery({ from: v?.[0], to: v?.[1] })"
            />
            <el-select
              :model-value="filters.app"
              clearable
              filterable
              placeholder="全部应用"
              style="width: 180px"
              @update:model-value="(v: string | undefined) => setQuery({ app: v || undefined })"
            >
              <el-option v-for="name in data?.apps ?? []" :key="name" :value="name" :label="name" />
            </el-select>
            <el-select
              :model-value="filters.owner"
              clearable
              filterable
              placeholder="全部负责人"
              style="width: 160px"
              @update:model-value="(v: string | undefined) => setQuery({ owner: v || undefined })"
            >
              <el-option v-for="o in data?.owners ?? []" :key="o.id" :value="o.id" :label="o.name" />
            </el-select>
          </div>
          <div class="filter-bar">
            <span v-if="data" class="status-note">{{ data.releases }} 次发布 · 失败 {{ data.failures }} 次</span>
            <el-button :icon="Refresh" :loading="loading" @click="load">刷新</el-button>
          </div>
        </div>

        <div v-loading="loading && !data" class="metric-grid">
          <button
            v-for="t in tiles"
            :key="t.key"
            type="button"
            class="metric-tile"
            :class="{ active: t.key === metric }"
            :aria-pressed="t.key === metric"
            @click="setQuery({ metric: t.key === 'success' ? undefined : t.key })"
          >
            <span class="metric-label">{{ t.label }}</span>
            <span class="metric-value">{{ t.value }}</span>
            <span class="metric-line">{{ t.detail }}</span>
            <span class="metric-line">
              <span v-if="t.miss" class="miss">▲ 未达{{ t.target }}</span>
              <span v-else-if="t.target">{{ t.target }}</span>
              <span>{{ t.delta }}</span>
            </span>
            <span v-if="t.incomplete" class="metric-line warn">访问记录只保留 180 天,更早的活跃度偏低</span>
          </button>
        </div>
      </div>

      <div class="content-panel">
        <div class="panel-toolbar">
          <span class="panel-title">{{ chart.title }}</span>
          <el-radio-group
            :model-value="filters.grain"
            size="small"
            @update:model-value="(v: string | number | boolean | undefined) => setQuery({ grain: v === 'month' ? 'month' : undefined })"
          >
            <el-radio-button value="week">按周</el-radio-button>
            <el-radio-button value="month">按月</el-radio-button>
          </el-radio-group>
        </div>
        <TrendChart
          v-if="data"
          :points="chart.points"
          :domain="chart.domain"
          :target="chart.target"
          :format="chart.format"
          :axis="chart.axis"
          :title="chart.title"
        />
      </div>

      <div class="failure-row">
        <div class="content-panel stage-panel">
          <div class="panel-toolbar"><span class="panel-title">失败按阶段</span></div>
          <button v-for="s in data?.stages ?? []" :key="s.stage" type="button" class="stage" :disabled="!s.count" @click="drill({ stage: s.stage })">
            <span class="stage-head">
              <span>{{ s.label }}</span>
              <span class="status-note">{{ s.count }} 次 · {{ share(s.count) }}</span>
            </span>
            <span class="stage-track"><span class="stage-bar" :style="{ width: `${(s.count / maxStage) * 100}%` }" /></span>
          </button>
        </div>

        <div class="content-panel reason-panel">
          <div class="panel-toolbar"><span class="panel-title">常见失败原因</span></div>
          <el-table class="data-table" :data="data?.reasons ?? []" :empty-text="loading ? ' ' : '这段时间没有失败的发布'">
            <el-table-column label="失败原因" min-width="200">
              <template #default="{ row }">
                <el-button link type="primary" @click="drill({ reason: row.key })">{{ row.label }}</el-button>
              </template>
            </el-table-column>
            <el-table-column label="类型" min-width="150">
              <template #default="{ row }"><code class="code">{{ row.type }}</code></template>
            </el-table-column>
            <el-table-column label="阶段" prop="stageLabel" width="100" />
            <el-table-column label="次数" prop="count" width="80" align="right" />
            <el-table-column label="占比" width="80" align="right">
              <template #default="{ row }">{{ share(row.count) }}</template>
            </el-table-column>
          </el-table>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.metric-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 14px;
}
.metric-tile {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 16px 18px;
  border: 1px solid var(--color-border);
  border-radius: 14px;
  background: var(--color-bg-base);
  color: var(--color-text-secondary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.metric-tile:hover { border-color: var(--color-brand-border-strong); }
.metric-tile.active {
  border-color: var(--color-brand);
  box-shadow: 0 0 0 1px var(--color-brand);
}
.metric-tile:focus-visible { outline: 2px solid var(--color-brand); outline-offset: 2px; }
.metric-label { font-size: var(--font-size-body); }
.metric-value {
  color: var(--color-text-heading);
  font-size: 26px;
  font-weight: 700;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
}
.metric-line {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: var(--font-size-caption);
}
.miss { color: #B45309; font-weight: 600; }
.warn { color: #B45309; }

.failure-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacing-section);
  align-items: flex-start;
}
.stage-panel { flex: 1 1 300px; display: flex; flex-direction: column; gap: 12px; }
.stage-panel .panel-toolbar { margin-bottom: 2px; }
.reason-panel { flex: 999 1 560px; min-width: 0; }
.stage {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 4px 0;
  border: 0;
  background: none;
  color: var(--color-text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.stage:disabled { cursor: default; }
.stage:not(:disabled):hover .stage-bar { background: var(--color-brand-dark); }
.stage-head { display: flex; justify-content: space-between; font-size: var(--font-size-body); }
.stage-track { display: block; height: 8px; border-radius: 4px; background: var(--color-bg-subtle); }
.stage-bar { display: block; height: 8px; border-radius: 4px; background: var(--color-brand); }
.code { font-family: "SF Mono", "JetBrains Mono", Menlo, monospace; font-size: 12px; color: var(--color-text-secondary); }
</style>
