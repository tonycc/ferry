<script setup lang="ts">
import { ArrowRight, CopyDocument, Grid, Key, List, Refresh, Search, TopRight, User } from "@element-plus/icons-vue";
import { ElMessage } from "element-plus";
import { computed, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { api, type MyAppView } from "../api";
import { copyText } from "../clipboard";
import AppAvatar from "../components/AppAvatar.vue";
import type { StatKey } from "../components/StatCards.vue";
import StatusTag from "../components/StatusTag.vue";
import TableFooter from "../components/TableFooter.vue";
import VisibilityChip from "../components/VisibilityChip.vue";
import { useLocalPagination } from "../composables/useLocalPagination";
import { appStatKey, appStatus } from "../labels";

const router = useRouter();
const apps = ref<MyAppView[]>([]);
/** 有下级员工的应用时(自己是部门负责人)按负责人筛选:全部 / 我负责的 / 下级的 */
const scope = ref<"all" | "mine" | "team">("all");
const hasTeam = computed(() => apps.value.some((a) => !a.isOwner));
// 不再有下级的应用时(比如不再是部门负责人)筛选器会隐藏,这时回到“全部”,免得列表空着又没法重置
watch(hasTeam, (has) => {
  if (!has) scope.value = "all";
});
const loading = ref(true);
const refreshing = ref(false);
/** 按状态筛选;undefined 是全部 */
const stat = ref<StatKey>();
const keyword = ref("");
const viewMode = ref<"cards" | "table">(localStorage.getItem("ferry:apps-view") === "table" ? "table" : "cards");

function setViewMode(mode: "cards" | "table") {
  viewMode.value = mode;
  localStorage.setItem("ferry:apps-view", mode);
}

const counts = computed(() => {
  const result: Record<StatKey, number> = { live: 0, pending: 0, offline: 0, disabled: 0 };
  for (const app of scoped.value) result[appStatKey(app)]++;
  return result;
});

/** 工具栏上的状态筛选,顺序即显示顺序 */
const STATUS_FILTERS: { key: StatKey; label: string }[] = [
  { key: "live", label: "在线" },
  { key: "pending", label: "未上线" },
  { key: "offline", label: "已下线" },
  { key: "disabled", label: "已停用" },
];

const scoped = computed(() =>
  apps.value.filter((a) => scope.value === "all" || (scope.value === "mine" ? a.isOwner : !a.isOwner)),
);

const sorted = computed(() => {
  const q = keyword.value.trim().toLowerCase();
  return scoped.value
    .filter((a) => !stat.value || appStatKey(a) === stat.value)
    .filter((a) => !q || [a.name, a.url, a.ownerName].some((v) => v.toLowerCase().includes(q)))
    .sort((a, b) => Number(b.isOwner) - Number(a.isOwner) || appStatus(a)[2] - appStatus(b)[2] || a.name.localeCompare(b.name));
});

const filtering = computed(() => !!stat.value || !!keyword.value.trim() || scope.value !== "all");
const { currentPage, pageSize, total, pagedItems } = useLocalPagination(sorted, [stat, keyword, scope], 30);

const reachable = (app: MyAppView) => app.live && !app.disabled && !app.unpublished;

function resetFilters() {
  stat.value = undefined;
  keyword.value = "";
  scope.value = "all";
}

const EXAMPLE_PROMPTS = [
  "用 Ferry 的模板帮我做一个部门周报汇总小工具，支持提交和按周查看，完成后发布给本部门同事用。",
  "帮我做一个活动报名与签到登记页面，支持导出表格，用 Ferry 发布到公司内网。",
];

async function load(isRefresh = false) {
  if (isRefresh) refreshing.value = true;
  else loading.value = true;
  try {
    apps.value = await api.get<MyAppView[]>("/api/apps");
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
    <!-- 新手零应用极速上手引导 -->
    <div v-if="!loading && apps.length === 0" class="content-panel onboarding">
      <div class="onboarding-hero">
        <span class="onboarding-pill">3 分钟上手</span>
        <h2>把你用 AI 做的小工具，一键“渡”给同事使用</h2>
        <p>无需懂服务器、数据库、域名或证书。在你的 AI Agent 里对话完成开发，说一句“发布”，Ferry 会自动搞定构建、建库、域名与登录鉴权。</p>
        <div class="onboarding-cta">
          <el-button type="primary" size="large" @click="router.push('/tokens')">
            第一步：生成个人令牌 <el-icon class="el-icon--right"><ArrowRight /></el-icon>
          </el-button>
        </div>
      </div>

      <div class="step-grid">
        <div class="step-card">
          <span class="step-num">01</span>
          <h3>领取个人令牌</h3>
          <p>在“个人令牌”页生成你的专属令牌，用来向 Ferry 确认发布者身份。</p>
        </div>
        <div class="step-card">
          <span class="step-num">02</span>
          <h3>接入常用 Agent</h3>
          <p>复制一条命令，即可接入 Claude Code、Antigravity、Codex 或其他支持 MCP 的客户端。</p>
        </div>
        <div class="step-card">
          <span class="step-num">03</span>
          <h3>对话创建并发布</h3>
          <p>向 Agent 描述你想做的内部应用，确认发布后几分钟内就能拿到可直接分享的内网地址。</p>
        </div>
      </div>

      <div class="prompt-box">
        <div class="prompt-title">试试这样对 Agent 说（点击复制）</div>
        <div class="prompt-list">
          <button
            v-for="prompt in EXAMPLE_PROMPTS"
            :key="prompt"
            type="button"
            class="prompt-item"
            @click="copyText(prompt, '已复制示例提示词')"
          >
            <span>“{{ prompt }}”</span>
            <el-icon><CopyDocument /></el-icon>
          </button>
        </div>
      </div>
    </div>

    <!-- 应用列表面板 -->
    <div v-else class="content-panel" v-loading="loading">
      <!-- 筛选和操作栏:左边筛选(状态、负责人、搜索),右边操作 -->
      <div class="panel-toolbar">
        <div class="filter-bar">
          <!-- 用真正的按钮(aria-pressed),键盘和读屏软件都能用 -->
          <div class="status-filter" role="group" aria-label="按状态筛选">
            <button type="button" :class="{ active: !stat }" :aria-pressed="!stat" @click="stat = undefined">
              全部<span class="filter-count">{{ scoped.length }}</span>
            </button>
            <button
              v-for="f in STATUS_FILTERS"
              :key="f.key"
              type="button"
              :class="{ active: stat === f.key }"
              :aria-pressed="stat === f.key"
              :disabled="counts[f.key] === 0 && stat !== f.key"
              @click="stat = f.key"
            >
              <span class="status-dot" :class="f.key" aria-hidden="true" />{{ f.label }}<span class="filter-count">{{ counts[f.key] }}</span>
            </button>
          </div>
          <el-select
            v-if="hasTeam"
            v-model="scope"
            style="width: 120px"
            aria-label="按负责人筛选"
            title="你是部门负责人：下级员工的应用也列在这里，可以查看和调整谁能看"
          >
            <el-option value="all" label="全部负责人" />
            <el-option value="mine" label="我负责的" />
            <el-option value="team" label="下级的" />
          </el-select>
          <el-input
            v-model="keyword"
            clearable
            :prefix-icon="Search"
            :placeholder="hasTeam ? '搜索应用名、地址或负责人' : '搜索应用名或访问地址'"
            style="width: 220px"
          />
          <el-button v-if="filtering" link type="primary" @click="resetFilters">重置</el-button>
        </div>
        <div class="filter-bar">
          <div class="view-switch" role="group" aria-label="切换视图">
            <button type="button" :class="{ active: viewMode === 'cards' }" :aria-pressed="viewMode === 'cards'" aria-label="卡片视图" title="卡片视图" @click="setViewMode('cards')">
              <el-icon><Grid /></el-icon>
            </button>
            <button type="button" :class="{ active: viewMode === 'table' }" :aria-pressed="viewMode === 'table'" aria-label="表格视图" title="表格视图" @click="setViewMode('table')">
              <el-icon><List /></el-icon>
            </button>
          </div>
          <el-button :icon="Refresh" :loading="refreshing" title="刷新" aria-label="刷新" @click="load(true)" />
          <el-button type="primary" :icon="Key" @click="router.push('/tokens')">配置 Agent 令牌</el-button>
        </div>
      </div>

      <!-- 卡片视图 -->
      <template v-if="viewMode === 'cards'">
        <div v-if="pagedItems.length > 0" class="app-grid">
          <article
            v-for="row in pagedItems"
            :key="row.name"
            class="app-card"
            :class="{ muted: !reachable(row) }"
            @click="router.push(`/apps/${row.name}`)"
          >
            <div class="app-card-top">
              <div class="app-cell">
                <AppAvatar :name="row.name" :size="38" :muted="!reachable(row)" />
                <div class="stack-cell">
                  <router-link class="app-cell-name" :to="`/apps/${row.name}`" @click.stop>{{ row.name }}</router-link>
                  <StatusTag :type="appStatus(row)[1]" :pulse="reachable(row)">{{ appStatus(row)[0] }}</StatusTag>
                </div>
              </div>
              <VisibilityChip :value="row.visibility" />
            </div>

            <div class="app-card-url" @click.stop>
              <a v-if="reachable(row)" class="url-link" :href="row.url" target="_blank" rel="noopener">
                {{ row.url }}<el-icon><TopRight /></el-icon>
              </a>
              <span v-else class="url-link muted">{{ row.url }}</span>
              <button
                type="button"
                class="copy-icon-btn"
                title="复制访问地址"
                @click="copyText(row.url, '已复制应用访问地址')"
              >
                <el-icon><CopyDocument /></el-icon>
              </button>
            </div>

            <p v-if="!row.isOwner" class="app-card-owner">
              <el-icon><User /></el-icon>负责人：{{ row.ownerName }}<span class="owner-tag">下级的应用</span>
            </p>

            <p v-if="row.disabled && row.disabledReason" class="app-card-reason">停用原因：{{ row.disabledReason }}</p>

            <div class="app-card-footer" @click.stop>
              <router-link :to="`/apps/${row.name}`" class="card-action">
                {{ row.isOwner ? "管理详情" : "查看详情" }} <el-icon><ArrowRight /></el-icon>
              </router-link>
              <el-button
                v-if="reachable(row)"
                tag="a"
                :href="row.url"
                target="_blank"
                rel="noopener"
                size="small"
                type="primary"
                plain
              >
                打开应用
              </el-button>
            </div>
          </article>
        </div>
        <div v-else-if="!loading" class="empty">
          <p class="empty-title">没有符合条件的应用</p>
          <p class="muted">可以清空搜索关键词或取消状态筛选查看全部应用。</p>
          <el-button v-if="filtering" link type="primary" @click="resetFilters">重置筛选</el-button>
        </div>
      </template>

      <!-- 表格视图 -->
      <el-table
        v-else
        class="data-table"
        :data="pagedItems"
        row-class-name="clickable"
        @row-click="(row: MyAppView) => router.push(`/apps/${row.name}`)"
      >
        <el-table-column label="应用" min-width="200">
          <template #default="{ row }">
            <div class="app-cell">
              <AppAvatar :name="row.name" :muted="!reachable(row)" />
              <div class="stack-cell">
                <router-link class="app-cell-name" :to="`/apps/${row.name}`" @click.stop>{{ row.name }}</router-link>
                <span v-if="row.disabled && row.disabledReason" class="status-note">停用：{{ row.disabledReason }}</span>
              </div>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="访问地址" min-width="280">
          <template #default="{ row }">
            <div class="url-row" @click.stop>
              <a v-if="reachable(row)" class="url-link" :href="row.url" target="_blank" rel="noopener">
                {{ row.url }}<el-icon><TopRight /></el-icon>
              </a>
              <span v-else class="url-link muted">{{ row.url }}</span>
              <button
                type="button"
                class="copy-icon-btn"
                title="复制访问地址"
                @click="copyText(row.url, '已复制应用访问地址')"
              >
                <el-icon><CopyDocument /></el-icon>
              </button>
            </div>
          </template>
        </el-table-column>
        <el-table-column v-if="hasTeam" label="负责人" width="140">
          <template #default="{ row }">
            <span>{{ row.isOwner ? "我" : row.ownerName }}</span>
            <span v-if="!row.isOwner" class="owner-tag">下级</span>
          </template>
        </el-table-column>
        <el-table-column label="谁能看" width="120">
          <template #default="{ row }"><VisibilityChip :value="row.visibility" /></template>
        </el-table-column>
        <el-table-column label="状态" width="115">
          <template #default="{ row }">
            <StatusTag :type="appStatus(row)[1]" :pulse="reachable(row)">{{ appStatus(row)[0] }}</StatusTag>
          </template>
        </el-table-column>
        <el-table-column width="100" align="right">
          <template #default="{ row }">
            <el-button link type="primary" @click.stop="router.push(`/apps/${row.name}`)">{{ row.isOwner ? "管理" : "查看" }}</el-button>
          </template>
        </el-table-column>
        <template #empty>
          <div v-if="!loading" class="empty">
            <p class="empty-title">没有符合条件的应用</p>
            <el-button v-if="filtering" link type="primary" @click="resetFilters">重置筛选</el-button>
          </div>
        </template>
      </el-table>

      <TableFooter
        v-model:current-page="currentPage"
        v-model:page-size="pageSize"
        :total="total"
        :page-sizes="[30, 60, 90]"
        unit="个应用"
        :summary="filtering ? `筛选出 ${total} 个，共 ${apps.length} 个应用` : hasTeam ? `共 ${apps.length} 个应用（含下级的 ${apps.length - apps.filter((a) => a.isOwner).length} 个）` : undefined"
      />
    </div>
  </section>
</template>

<style scoped>
:deep(.clickable) { cursor: pointer; }

/* 状态筛选:和视图切换同一种分段样式 */
.status-filter {
  display: inline-flex;
  padding: 3px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg-page);
}
.status-filter button {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--color-text-secondary);
  font: inherit;
  font-size: 13px;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.15s, color 0.15s, box-shadow 0.15s;
}
.status-filter button:hover:not(:disabled) { color: var(--color-text-heading); }
.status-filter button.active {
  background: #fff;
  color: var(--color-brand);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
}
.status-filter button:disabled { opacity: 0.45; cursor: not-allowed; }
.status-filter button:focus-visible,
.view-switch button:focus-visible { outline: 2px solid var(--color-brand); outline-offset: 1px; }
.filter-count { margin-left: 4px; color: var(--color-text-muted); font-weight: 400; font-variant-numeric: tabular-nums; }
.status-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 5px;
  border-radius: 50%;
  vertical-align: middle;
}
.status-dot.live { background: #10B981; }
.status-dot.pending { background: #F59E0B; }
.status-dot.offline { background: #94A3B8; }
.status-dot.disabled { background: #EF4444; }
.view-switch {
  display: inline-flex;
  padding: 3px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg-page);
}
.view-switch button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 28px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
  transition: background 0.15s, color 0.15s, box-shadow 0.15s;
}
.view-switch button.active {
  background: #fff;
  color: var(--color-brand);
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
}

/* ---- 卡片网格 ---- */
.app-grid {
  display: grid;
  /* 每行放几张卡片随宽度自动调整:每张至少 300px,剩余空间平均分给各列 */
  grid-template-columns: repeat(auto-fill, minmax(min(300px, 100%), 1fr));
  gap: 14px;
}

.app-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--color-border);
  border-radius: 14px;
  background: #fff;
  cursor: pointer;
  transition: transform 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease;
}
.app-card:hover {
  transform: translateY(-2px);
  border-color: var(--color-brand-border);
  box-shadow: var(--shadow-card-hover);
}
.app-card.muted { background: #FAFBFC; }
.app-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.app-card-url {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 7px 10px;
  border-radius: 9px;
  background: var(--color-bg-page);
  border: 1px solid #EEF2F6;
  font-size: 12px;
}
.app-card-owner {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: -4px 0 0;
  color: var(--color-text-secondary);
  font-size: 12px;
}
.owner-tag {
  margin-left: 6px;
  padding: 0 6px;
  border-radius: var(--radius-tag);
  background: var(--color-brand-soft);
  color: var(--color-brand);
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
}
.app-card-reason {
  margin: -4px 0 0;
  padding: 6px 10px;
  border-radius: 8px;
  background: #FEF2F2;
  color: #B91C1C;
  font-size: 12px;
  line-height: 1.5;
}
.app-card-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: auto;
  padding-top: 10px;
  border-top: 1px solid #F1F5F9;
}
.card-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 600;
}
.card-action:hover { color: var(--color-brand); text-decoration: none; }

/* ---- 新手引导 ---- */
.onboarding {
  display: flex;
  flex-direction: column;
  gap: 22px;
  padding: 28px;
  background:
    radial-gradient(500px 260px at 100% 0%, rgba(96, 165, 250, 0.08), transparent 65%),
    radial-gradient(460px 240px at 0% 0%, rgba(59, 130, 246, 0.06), transparent 65%),
    #fff;
}
.onboarding-hero { max-width: 640px; }
.onboarding-pill {
  display: inline-block;
  margin-bottom: 10px;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--color-brand-soft);
  color: var(--color-brand);
  font-size: 12px;
  font-weight: 700;
}
.onboarding-hero h2 {
  margin: 0 0 8px;
  color: var(--color-text-heading);
  font-size: 22px;
  font-weight: 800;
  letter-spacing: -0.02em;
}
.onboarding-hero p {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: 14px;
  line-height: 1.7;
}
.onboarding-cta { margin-top: 18px; }

.step-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}
@media (max-width: 800px) { .step-grid { grid-template-columns: 1fr; } }
.step-card {
  padding: 16px 18px;
  border: 1px solid #E2E8F0;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.85);
}
.step-num {
  display: inline-block;
  margin-bottom: 8px;
  padding: 2px 8px;
  border-radius: 7px;
  background: var(--gradient-brand);
  color: #fff;
  font-family: "SF Mono", Menlo, monospace;
  font-size: 11px;
  font-weight: 700;
}
.step-card h3 { margin: 0 0 6px; color: var(--color-text-heading); font-size: 14px; font-weight: 700; }
.step-card p { margin: 0; color: var(--color-text-secondary); font-size: 13px; line-height: 1.6; }

.prompt-box {
  padding: 16px 18px;
  border: 1px dashed var(--color-brand-border-strong);
  border-radius: 14px;
  background: var(--color-brand-surface);
}
.prompt-title { margin-bottom: 10px; color: var(--color-text-heading); font-size: 13px; font-weight: 600; }
.prompt-list { display: grid; gap: 8px; }
.prompt-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  padding: 10px 14px;
  border: 1px solid var(--color-brand-border);
  border-radius: 10px;
  background: #fff;
  color: var(--color-text-primary);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}
.prompt-item:hover { border-color: var(--color-brand); background: var(--color-brand-soft); color: var(--color-brand-dark); }

.empty { padding: 36px 0; text-align: center; line-height: 1.6; }
.empty p { margin: 4px 0; }
.empty-title { color: var(--color-text-heading); font-size: var(--font-size-title); font-weight: 600; }
</style>
