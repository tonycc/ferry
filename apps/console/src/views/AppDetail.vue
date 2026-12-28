<script setup lang="ts">
import {
  Check,
  Close,
  CopyDocument,
  Download,
  Lock,
  Plus,
  Refresh,
  Search,
  Switch,
  TopRight,
} from "@element-plus/icons-vue";
import { secretNameProblem } from "@ferry/manifest/secrets";
import { ElMessage, ElMessageBox } from "element-plus";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { api, type AppDetail, type AppNotifyStats, type AppStorageView, type AudienceInput, type ReleaseDetail, type ReleaseState, type ReleaseSummary, type ReleaseView, type SecretView, type Visibility } from "../api";
import { me } from "../session";
import AudienceEditor from "../components/AudienceEditor.vue";
import { copyText } from "../clipboard";
import AppAvatar from "../components/AppAvatar.vue";
import TransferDialog from "../components/TransferDialog.vue";
import StatusTag from "../components/StatusTag.vue";
import TableFooter from "../components/TableFooter.vue";
import VisibilityChip from "../components/VisibilityChip.vue";
import { useLocalPagination } from "../composables/useLocalPagination";
import { appStatus, bytes, NOTIFY_FAILURE, relativeTime, STATE, time, VISIBILITY, VISIBILITY_HINT } from "../labels";

const props = defineProps<{ name: string }>();
const route = useRoute();
const router = useRouter();

const app = ref<AppDetail>();
const loading = ref(true);
const refreshing = ref(false);
const visibility = ref<Visibility>("self");
const savingVisibility = ref(false);
/** “指定范围”正在编辑的名单 */
const audience = ref<AudienceInput>({ departments: [], users: [] });

function savedAudience(detail?: AppDetail): AudienceInput {
  return {
    departments: (detail?.audience?.departments ?? []).map((d) => ({ id: d.id, includeSub: d.includeSub })),
    // 已离职的人保存时会被拒绝,编辑时先去掉
    users: (detail?.audience?.users ?? []).filter((u) => u.active).map((u) => u.id),
  };
}

/** 选项卡片上的一句话说明(比 VISIBILITY_HINT 短,竖排时不换太多行) */
const VISIBILITY_SHORT: Record<Visibility, string> = {
  self: "只有负责人和他的上级",
  department: "同部门和上级部门的同事",
  company: "公司所有同事",
  custom: "选中的部门和人员",
};

const audienceSummary = computed(() =>
  [
    ...(app.value?.audience?.departments ?? []).map((d) => (d.includeSub ? `${d.name}（含下级）` : d.name)),
    ...(app.value?.audience?.users ?? []).map((u) => (u.active ? u.name : `${u.name}（已离职）`)),
  ].join("、"),
);

const audienceEmpty = computed(() => audience.value.departments.length === 0 && audience.value.users.length === 0);
/** 选的档或名单和当前生效的不同:显示保存按钮 */
const visibilityDirty = computed(() => {
  if (!app.value) return false;
  if (visibility.value !== app.value.visibility) return true;
  return visibility.value === "custom" && JSON.stringify(audience.value) !== JSON.stringify(savedAudience(app.value));
});

function resetVisibility() {
  if (!app.value) return;
  visibility.value = app.value.visibility;
  audience.value = savedAudience(app.value);
}
const tab = ref<"releases" | "notify" | "logs" | "secrets">(route.hash === "#secrets" ? "secrets" : "releases");
const releaseLogs = ref<Record<string, string>>({});
/** 真实日志正文(不含空提示或报错占位,防止复制/下载导出占位文字) */
const rawLogs = ref("");
const logError = ref("");
const logLines = ref(200);
const logFilter = ref("");
const autoRefreshLogs = ref(false);
const loadingLogs = ref(false);
const logBoxRef = ref<HTMLElement>();
let timer: ReturnType<typeof setTimeout> | undefined;
let logTimer: ReturnType<typeof setInterval> | undefined;
let disposed = false;
let appSeq = 0;
let logSeq = 0;
let secretSeq = 0;
let notifySeq = 0;

/** 应用发钉钉通知的统计;能看详情的人都能看,开关只有平台管理员能改 */
const notifyStats = ref<AppNotifyStats>();
const savingNotify = ref(false);
/** 文件空间(任务 5.11);读不到时不显示用量,不影响页面其他部分 */
const storage = ref<AppStorageView>();
const storageFull = computed(() => (storage.value?.usedBytes ?? 0) >= (storage.value?.limitBytes ?? Infinity));
const notifyFailures = computed(() => (notifyStats.value?.failuresWeek ?? []).reduce((n, f) => n + f.count, 0));

/** 应用密钥:值只在这里输入,保存后不再显示 */
const secrets = ref<SecretView[]>([]);
const secretForm = ref<{ name: string; value: string }>({ name: "", value: "" });
/** 替换已有密钥时锁定名称 */
const replacing = ref(false);
const savingSecret = ref(false);
const secretDialog = ref(false);
/** 正在进行的操作;下线要等容器停止,可能要十几秒 */
const acting = ref<"rollback" | "unpublish" | "download">();
const transferOpen = ref(false);

/** 发布历史从新到旧,接口最多返回最近 50 条 */
const releases = computed(() => app.value?.releases ?? []);
const latestRelease = computed(() => releases.value[0]);
const { currentPage: releasePage, pageSize: releasePageSize, total: releaseTotal, pagedItems: pagedReleases } = useLocalPagination(releases, [], 10);
watch(releaseTotal, (next, prev) => {
  if (next > prev) releasePage.value = 1;
});

const running = computed(() => app.value?.releases.some((r) => !r.done) ?? false);
/** false:下级员工的应用。只能查看、调整可见范围;回滚、下线、日志、密钥只有负责人本人能操作 */
const isOwner = computed(() => app.value?.isOwner ?? false);
/** 失败日志:负责人能看;平台管理员也能看(从运营分析的接口取,只在网页上) */
const canSeeLogs = computed(() => isOwner.value || !!me.value?.isAdmin);
const canRollback = computed(() => isOwner.value && !!app.value && app.value.live && !app.value.disabled && !app.value.unpublished && !running.value);
const canUnpublish = computed(() => isOwner.value && !!app.value && !app.value.unpublished && !running.value);
/**
 * 上线过才有代码可以下载(在线版本,已下线的应用是最后一次上线的版本)。
 * releases 只有最近 50 条,所以先看应用状态;已下线但从没上线过时,点了由接口说明原因
 */
const canDownload = computed(
  () => isOwner.value && !!app.value && (app.value.live || app.value.unpublished || releases.value.some((r) => r.state === "LIVE")),
);
const reachable = computed(() => !!app.value && app.value.live && !app.value.disabled && !app.value.unpublished);

// ---- 可视化发布流水线阶段(回滚只执行检查代码、构建部署、健康检查三步) ----
const PUBLISH_STEPS: { state: ReleaseState; label: string }[] = [
  { state: "VALIDATING", label: "检查代码" },
  { state: "PROVISIONING", label: "准备资源" },
  { state: "BUILDING", label: "构建部署" },
  { state: "MIGRATING", label: "迁移数据库" },
  { state: "VERIFYING", label: "健康检查" },
];
const ROLLBACK_STEPS: { state: ReleaseState; label: string }[] = [
  { state: "VALIDATING", label: "检查代码" },
  { state: "BUILDING", label: "构建部署" },
  { state: "VERIFYING", label: "健康检查" },
];

type StepStatus = "done" | "active" | "failed" | "waiting";
const pipelineSteps = computed(() => {
  const r = latestRelease.value;
  if (!r) return [];
  const steps = r.kind === "rollback" ? ROLLBACK_STEPS : PUBLISH_STEPS;
  const order = steps.map((s) => s.state);
  const failedStage = r.error?.stage;
  const currentIndex = order.indexOf(r.state);
  const failedIndex = failedStage ? order.indexOf(failedStage) : -1;

  return steps.map((step, idx) => {
    let status: StepStatus = "waiting";
    if (r.state === "LIVE") {
      status = "done";
    } else if (r.done && failedIndex >= 0) {
      if (idx < failedIndex) status = "done";
      else if (idx === failedIndex) status = "failed";
    } else if (r.state === "PENDING") {
      status = idx === 0 ? "active" : "waiting";
    } else if (currentIndex >= 0) {
      if (idx < currentIndex) status = "done";
      else if (idx === currentIndex) status = "active";
    }
    return { ...step, status };
  });
});

// ---- 日志搜索过滤与导出内容 ----
const matchedLines = computed(() => {
  if (!rawLogs.value) return [];
  const lines = rawLogs.value.split("\n");
  const q = logFilter.value.trim().toLowerCase();
  return q ? lines.filter((line) => line.toLowerCase().includes(q)) : lines;
});

const exportableLogs = computed(() => (rawLogs.value && matchedLines.value.length > 0 ? matchedLines.value.join("\n") : ""));

const displayLogs = computed(() => {
  if (logError.value) return logError.value;
  if (!rawLogs.value) return loadingLogs.value ? "正在拉取运行日志…" : "(没有日志)";
  if (logFilter.value.trim() && matchedLines.value.length === 0) {
    return `(没有包含 “${logFilter.value.trim()}” 的日志行)`;
  }
  return exportableLogs.value;
});

async function load(manual = false) {
  const seq = ++appSeq;
  if (manual) refreshing.value = true;
  try {
    const detail = await api.get<AppDetail>(`/api/apps/${encodeURIComponent(props.name)}`);
    if (disposed || seq !== appSeq) return;
    // 正在编辑(还没保存)时不要用刷新的数据覆盖;是否在编辑要和刷新前的数据比
    const editing = visibilityDirty.value;
    app.value = detail;
    if (!savingVisibility.value && !editing) {
      visibility.value = detail.visibility;
      audience.value = savedAudience(detail);
    }
    if (!detail.isOwner && tab.value !== "releases" && tab.value !== "notify") tab.value = "releases";
  } catch (err) {
    if (disposed || seq !== appSeq) return;
    ElMessage.error((err as Error).message);
  } finally {
    if (!disposed && seq === appSeq) {
      loading.value = false;
      refreshing.value = false;
    }
  }
  if (disposed || seq !== appSeq) return;
  clearTimeout(timer);
  if (running.value) timer = setTimeout(() => void load(), 5000);
}

async function loadStorage() {
  const name = props.name;
  const view = await api.get<AppStorageView>(`/api/apps/${encodeURIComponent(name)}/storage`).catch(() => undefined);
  if (!disposed && name === props.name) storage.value = view;
}

async function loadNotify() {
  const seq = ++notifySeq;
  try {
    const stats = await api.get<AppNotifyStats>(`/api/apps/${encodeURIComponent(props.name)}/notify`);
    if (!disposed && seq === notifySeq) notifyStats.value = stats;
  } catch (err) {
    if (!disposed && seq === notifySeq) ElMessage.error((err as Error).message);
  }
}

async function toggleNotify(enabled: boolean) {
  if (savingNotify.value) return;
  if (!enabled) {
    try {
      await ElMessageBox.confirm("关闭后这个应用发不出钉钉通知，应用照常运行。立即生效，并通知负责人。", "关闭钉钉通知", {
        confirmButtonText: "关闭",
        cancelButtonText: "取消",
        type: "warning",
      });
    } catch {
      return;
    }
  }
  const seq = ++notifySeq;
  savingNotify.value = true;
  try {
    const stats = await api.post<AppNotifyStats>(`/api/admin/apps/${encodeURIComponent(props.name)}/notify`, { enabled });
    if (disposed || seq !== notifySeq) return;
    notifyStats.value = stats;
    ElMessage.success(enabled ? "已恢复" : "已关闭");
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    savingNotify.value = false;
  }
}

async function loadSecrets() {
  const seq = ++secretSeq;
  try {
    const list = await api.get<SecretView[]>(`/api/apps/${encodeURIComponent(props.name)}/secrets`);
    if (disposed || seq !== secretSeq) return;
    secrets.value = list;
  } catch (err) {
    if (disposed || seq !== secretSeq) return;
    ElMessage.error((err as Error).message);
  }
}

function openSecret(name?: string) {
  secretForm.value = { name: name ?? "", value: "" };
  replacing.value = !!name;
  secretDialog.value = true;
}

const secretNameError = computed(() => (secretForm.value.name ? secretNameProblem(secretForm.value.name) ?? "" : ""));

async function saveSecret() {
  if (savingSecret.value) return;
  const { name, value } = secretForm.value;
  if (!name || secretNameError.value || !value) return;
  savingSecret.value = true;
  try {
    secrets.value = await api.post<SecretView[]>(`/api/apps/${encodeURIComponent(props.name)}/secrets`, { name, value });
    secretDialog.value = false;
    ElMessage.success("已保存。下次发布或回滚后生效");
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    secretForm.value.value = "";
    savingSecret.value = false;
  }
}

async function deleteSecret(name: string) {
  try {
    await ElMessageBox.confirm(`删除后，应用下次发布或回滚时就读不到 ${name} 了。`, "删除密钥", {
      confirmButtonText: "删除",
      cancelButtonText: "取消",
      type: "warning",
    });
  } catch {
    return;
  }
  try {
    secrets.value = await api.post<SecretView[]>(`/api/apps/${encodeURIComponent(props.name)}/secrets/${encodeURIComponent(name)}/delete`);
    ElMessage.success("已删除。下次发布或回滚后生效");
  } catch (err) {
    ElMessage.error((err as Error).message);
  }
}

async function saveVisibility() {
  if (savingVisibility.value || !app.value || !visibilityDirty.value) return;
  const custom = visibility.value === "custom";
  if (custom && audienceEmpty.value) {
    ElMessage.warning("“指定范围”至少要选一个部门或一个人");
    return;
  }
  const scope = custom
    ? `${audience.value.departments.length} 个部门、${audience.value.users.length} 位同事能打开（负责人本人和他的上级也能）`
    : VISIBILITY_HINT[visibility.value];
  try {
    await ElMessageBox.confirm(`改为“${VISIBILITY[visibility.value]}”：${scope}。立即生效。`, "修改谁能看", {
      confirmButtonText: "确认修改",
      cancelButtonText: "取消",
    });
  } catch {
    return;
  }
  savingVisibility.value = true;
  try {
    await api.post(`/api/apps/${encodeURIComponent(props.name)}/visibility`, {
      visibility: visibility.value,
      ...(custom ? { audience: audience.value } : {}),
    });
    ElMessage.success("可见范围已更新");
    // 重新读一次;编辑中的值和保存的一样,读回来后就不再显示“保存”按钮
    await load();
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    savingVisibility.value = false;
  }
}

/** 下载在线版本的代码包:接手别人的应用后,拿到代码才能让 Agent 继续改 */
async function downloadCode() {
  if (acting.value) return;
  acting.value = "download";
  try {
    const res = await fetch(`/api/apps/${encodeURIComponent(props.name)}/archive`);
    if (res.status === 401) {
      location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
      return;
    }
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      throw new Error(data.message ?? `下载失败(${res.status})`);
    }
    const filename = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? `${props.name}.zip`;
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    ElMessage.success(`已开始下载 ${filename}`);
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    acting.value = undefined;
  }
}

/** 转交后自己不再是负责人,通常也看不到这个应用了,回到“我的应用” */
function onTransferred() {
  void router.replace("/apps");
}

async function rollback() {
  try {
    await ElMessageBox.confirm(
      "把应用恢复到上一个上线过的版本。只恢复代码，不恢复数据库：旧代码会运行在现在的数据库上。",
      "回到上一个版本",
      { confirmButtonText: "确认回滚", cancelButtonText: "取消", type: "warning" },
    );
  } catch {
    return;
  }
  acting.value = "rollback";
  try {
    await api.post(`/api/apps/${encodeURIComponent(props.name)}/rollback`);
    ElMessage.success("已开始回滚");
    await load();
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    acting.value = undefined;
  }
}

async function unpublish() {
  try {
    await ElMessageBox.prompt(
      `下线后访问地址立即失效，同事都无法再访问。数据库会停止，但数据保留；以后用同一个应用名重新发布即可恢复。` +
        `长期不用的已下线应用，平台管理员可能会彻底删除，删除后数据无法恢复。请输入应用名 ${props.name} 确认：`,
      "下线应用",
      {
        confirmButtonText: "下线",
        cancelButtonText: "取消",
        type: "warning",
        inputValidator: (value: string) => value === props.name || "应用名不一致",
      },
    );
  } catch {
    return;
  }
  acting.value = "unpublish";
  try {
    await api.post(`/api/apps/${encodeURIComponent(props.name)}/unpublish`);
    ElMessage.success("已下线");
    await load();
  } catch (err) {
    ElMessage.error((err as Error).message);
  } finally {
    acting.value = undefined;
  }
}

async function expand(row: ReleaseSummary) {
  if (!row.error || row.releaseId in releaseLogs.value || !canSeeLogs.value) return;
  try {
    const view = isOwner.value
      ? await api.get<ReleaseView>(`/api/releases/${row.releaseId}`)
      : await api.get<ReleaseDetail>(`/api/admin/analytics/releases/${row.releaseId}`);
    if (!disposed) releaseLogs.value[row.releaseId] = view.error?.logs || "(没有日志)";
  } catch (err) {
    if (!disposed) releaseLogs.value[row.releaseId] = (err as Error).message;
  }
}

/** 把失败摘要、建议和日志整理成结构化文本,方便员工直接发给 Agent 修复 */
async function copyFailureForAgent(row: ReleaseSummary) {
  if (!row.error) return;
  if (!(row.releaseId in releaseLogs.value)) await expand(row);
  const stageLabel = STATE[row.error.stage]?.[0] ?? row.error.stage;
  const text = [
    `我的应用 ${props.name} 在 Ferry 发布失败，请帮我排查并修复后重新发布：`,
    `- 失败阶段：${stageLabel}`,
    `- 错误信息：${row.error.message}`,
    ...(row.error.hint ? [`- 平台建议：${row.error.hint}`] : []),
    `- 错误日志：`,
    "```",
    releaseLogs.value[row.releaseId] || "(无日志)",
    "```",
  ].join("\n");
  await copyText(text, "已复制报错上下文，可直接粘贴给 Agent 修复");
}

function isNearBottom(el?: HTMLElement): boolean {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
}

async function loadLogs(forceScrollBottom = false) {
  const seq = ++logSeq;
  const stickBottom = forceScrollBottom || isNearBottom(logBoxRef.value);
  loadingLogs.value = true;
  try {
    const result = await api.get<{ logs: string }>(`/api/apps/${encodeURIComponent(props.name)}/logs?lines=${logLines.value}`);
    if (disposed || seq !== logSeq) return;
    logError.value = "";
    rawLogs.value = result.logs ?? "";
    if (stickBottom) {
      await nextTick();
      if (logBoxRef.value) logBoxRef.value.scrollTop = logBoxRef.value.scrollHeight;
    }
  } catch (err) {
    if (disposed || seq !== logSeq) return;
    rawLogs.value = "";
    logError.value = (err as Error).message;
  } finally {
    if (!disposed && seq === logSeq) loadingLogs.value = false;
  }
}

function downloadLogs() {
  if (!exportableLogs.value) return;
  const blob = new Blob([exportableLogs.value], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${props.name}-logs.log`;
  a.click();
  URL.revokeObjectURL(url);
}

function duration(r: ReleaseSummary): string {
  if (!r.finishedAt) return running.value && !r.done ? "进行中…" : "—";
  const s = Math.round((Date.parse(r.finishedAt) - Date.parse(r.createdAt)) / 1000);
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}

watch(tab, (t) => {
  if (t === "notify") void loadNotify();
  if (!isOwner.value) return;
  if (t === "logs" && !rawLogs.value && !logError.value) void loadLogs(true);
  if (t === "secrets") void loadSecrets();
  if (t !== "logs") autoRefreshLogs.value = false;
});

watch(autoRefreshLogs, (on) => {
  clearInterval(logTimer);
  if (on) {
    logTimer = setInterval(() => {
      if (!loadingLogs.value) void loadLogs(false);
    }, 5000);
  }
});

watch(
  () => route.hash,
  (hash) => {
    if (hash === "#secrets") tab.value = "secrets";
  },
);

watch(
  () => props.name,
  () => {
    clearTimeout(timer);
    appSeq++;
    logSeq++;
    secretSeq++;
    notifySeq++;
    notifyStats.value = undefined;
    storage.value = undefined;
    app.value = undefined;
    loading.value = true;
    rawLogs.value = "";
    logError.value = "";
    logFilter.value = "";
    autoRefreshLogs.value = false;
    releaseLogs.value = {};
    secrets.value = [];
    if (route.hash === "#secrets") tab.value = "secrets";
    void loadWithTab();
  },
);

function refresh() {
  void load(true);
  void loadStorage();
  if (tab.value === "notify") void loadNotify();
}

/** 应用详情读到之后再读密钥、日志:下级员工的应用不读(只有负责人本人能看) */
async function loadWithTab() {
  void loadStorage();
  await load();
  if (tab.value === "notify") void loadNotify();
  if (!isOwner.value) return;
  if (tab.value === "secrets") void loadSecrets();
  if (tab.value === "logs") void loadLogs(true);
}

onMounted(() => void loadWithTab());

onBeforeUnmount(() => {
  disposed = true;
  clearTimeout(timer);
  clearInterval(logTimer);
});
</script>

<template>
  <section v-loading="loading" class="ops-page">
    <template v-if="app">
      <el-alert
        v-if="app.disabled"
        type="error"
        :closable="false"
        show-icon
        title="应用已被管理员停用：同事无法访问，也不能发布。请联系平台管理员。"
        :description="app.disabledReason ? `原因：${app.disabledReason}` : undefined"
      />
      <el-alert
        v-else-if="app.unpublished"
        type="info"
        :closable="false"
        show-icon
:title="isOwner ? '应用已下线，数据保留。让 Agent 用同一个应用名重新发布即可恢复。' : `应用已下线，数据保留。负责人 ${app.ownerName} 重新发布即可恢复。`"
        description="长期不用的已下线应用，平台管理员可能会彻底删除，删除后数据无法恢复。"
      />
      <el-alert
        v-else-if="app.outage"
        type="error"
        :closable="false"
        show-icon
        :title="`从 ${time(app.outage.since)} 起无法访问：${app.outage.reason}`"
      />

      <!-- 顶部 Hero 概览卡(遵守 AGENTS.md:页面内不使用 h1 标题) -->
      <div class="content-panel hero-panel">
        <div class="hero-top">
          <div class="hero-identity">
            <AppAvatar :name="app.name" :size="48" :muted="!reachable" />
            <div class="hero-title-wrap">
              <div class="hero-name-row">
                <span class="hero-app-name">{{ app.name }}</span>
                <StatusTag :type="appStatus(app)[1]" :pulse="reachable || running">{{ appStatus(app)[0] }}</StatusTag>
                <VisibilityChip :value="app.visibility" />
                <span v-if="app.viewerRole === 'manager'" class="team-tag" title="你是负责人的上级（部门负责人），可以查看并调整谁能看">下级的应用</span>
                <span v-else-if="app.viewerRole === 'admin'" class="team-tag" title="你是平台管理员，可以查看并调整谁能看；发布、回滚、日志和密钥只有负责人能操作。能否打开应用仍按可见范围判断">管理员查看</span>
              </div>
              <div class="hero-url-row">
                <a v-if="reachable" class="url-link" :href="app.url" target="_blank" rel="noopener">
                  {{ app.url }}<el-icon><TopRight /></el-icon>
                </a>
                <span v-else class="muted">{{ app.url }}</span>
                <button
                  type="button"
                  class="copy-icon-btn"
                  title="复制访问地址"
                  aria-label="复制访问地址"
                  @click="copyText(app.url, '已复制应用访问地址')"
                >
                  <el-icon><CopyDocument /></el-icon>
                </button>
              </div>
            </div>
          </div>

          <div class="actions">
            <el-button :icon="Refresh" :loading="refreshing" @click="refresh">刷新</el-button>
            <!-- 管理员能看详情不代表能打开应用(网关按可见范围放行),所以管理员这里不显示 -->
            <el-button v-if="reachable && app.viewerRole !== 'admin'" tag="a" :href="app.url" target="_blank" rel="noopener" type="primary">
              打开应用 <el-icon class="el-icon--right"><TopRight /></el-icon>
            </el-button>
            <template v-if="isOwner">
              <el-button
                v-if="canDownload"
                :icon="Download"
                :loading="acting === 'download'"
                :disabled="!!acting"
                title="下载在线版本的代码包（已下线的应用是最后一次上线的版本）"
                @click="downloadCode"
              >下载代码</el-button>
              <el-button :icon="Switch" :disabled="running || !!acting" :title="running ? '有一次发布还在进行中，结束后才能转交' : '把应用交给另一位在职同事负责'" @click="transferOpen = true">转交负责人</el-button>
              <el-button :disabled="!canRollback || !!acting" :loading="acting === 'rollback'" @click="rollback">回到上一版本</el-button>
              <el-button :disabled="!canUnpublish || !!acting" :loading="acting === 'unpublish'" type="danger" plain @click="unpublish">
                {{ acting === "unpublish" ? "正在下线…" : "下线应用" }}
              </el-button>
            </template>
          </div>
        </div>

        <!-- 运行环境摘要胶囊 -->
        <div class="meta-strip">
          <div class="meta-item">
            <span class="meta-label">负责人</span>
            <span class="meta-value">{{ isOwner ? `${app.ownerName}（我）` : app.ownerName }}</span>
          </div>
          <div class="meta-item">
            <span class="meta-label">监听端口</span>
            <span class="meta-value code-val">{{ app.port ?? "—" }}</span>
          </div>
          <div class="meta-item">
            <span class="meta-label">健康检查</span>
            <span class="meta-value code-val">{{ app.healthcheck ?? "—" }}</span>
          </div>
          <div class="meta-item">
            <span class="meta-label">数据库</span>
            <span class="meta-value">{{ app.database === "postgres" ? "PostgreSQL" : app.database ? "无数据库" : "—" }}</span>
          </div>
          <div class="meta-item">
            <span class="meta-label">文件空间</span>
            <span v-if="!storage" class="meta-value">—</span>
            <span v-else class="meta-value" :class="{ full: storageFull }" :title="storage.measuredAt ? `${time(storage.measuredAt)} 统计，每小时一次` : '下次发布时开通'">
              {{ storage.usedBytes === undefined ? "未开通" : `${bytes(storage.usedBytes)} / ${bytes(storage.limitBytes)}` }}
            </span>
          </div>
          <div class="meta-item">
            <span class="meta-label">创建时间</span>
            <span class="meta-value" :title="time(app.createdAt)">{{ relativeTime(app.createdAt) }}</span>
          </div>
          <div class="meta-item">
            <span class="meta-label">累计发布</span>
            <span class="meta-value">{{ releases.length }} 次</span>
          </div>
        </div>

        <!-- 可视化发布流水线(有发布记录且正在进行或最近失败时展示) -->
        <div v-if="latestRelease && (!latestRelease.done || latestRelease.error)" class="pipeline-card">
          <div class="pipeline-head">
            <div class="pipeline-title">
              <span>最近一次{{ latestRelease.kind === "rollback" ? "回滚" : "发布" }}进度</span>
              <StatusTag :type="STATE[latestRelease.state][1]" :pulse="!latestRelease.done">
                {{ STATE[latestRelease.state][0] }}
              </StatusTag>
            </div>
            <span class="status-note">
              {{ !latestRelease.done ? "页面每 5 秒自动刷新" : `耗时 ${duration(latestRelease)}` }}
            </span>
          </div>
          <div class="pipeline-steps" :style="{ '--step-cols': pipelineSteps.length }">
            <div v-for="(step, i) in pipelineSteps" :key="step.state" class="pipeline-step" :class="step.status">
              <span class="step-dot">
                <el-icon v-if="step.status === 'done'"><Check /></el-icon>
                <el-icon v-else-if="step.status === 'failed'"><Close /></el-icon>
                <span v-else>{{ i + 1 }}</span>
              </span>
              <span class="step-label">{{ step.label }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 访问控制(卡片化选择) -->
      <div class="content-panel">
        <div class="panel-toolbar">
          <div>
            <div class="panel-title">谁能访问这个应用</div>
            <p class="vis-sub">
              {{
                (app.visibilityPinned
                  ? "以这里的设置为准，Agent 重新发布时 app.yaml 里的 visibility 不再覆盖。"
                  : "首次上线先仅自己可见，app.yaml 里更大的范围要负责人确认后生效；在这里修改一次后将锁定以控制台为准。") +
                (isOwner ? "" : `你修改后会通知负责人 ${app.ownerName}。`)
              }}
            </p>
          </div>
          <div v-if="visibilityDirty" class="vis-actions">
            <el-button @click="resetVisibility">取消</el-button>
            <el-button type="primary" :loading="savingVisibility" @click="saveVisibility">保存并立即生效</el-button>
          </div>
        </div>
        <!-- 左边四个选项竖排,右边是选中那一项的说明;指定范围时右边是部门和人员选择 -->
        <div class="vis-layout">
          <div class="vis-options" role="radiogroup" aria-label="选择谁能访问应用">
            <button
              v-for="(_label, key) in VISIBILITY"
              :key="key"
              type="button"
              role="radio"
              :aria-checked="visibility === key"
              :aria-label="`${VISIBILITY[key]}：${VISIBILITY_HINT[key]}`"
              class="vis-card"
              :class="{ active: visibility === key }"
              :disabled="savingVisibility"
              @click="visibility = key"
            >
              <div class="vis-card-head">
                <VisibilityChip :value="key" />
                <span v-if="app.visibility === key" class="vis-current">当前生效</span>
              </div>
              <p>{{ VISIBILITY_SHORT[key] }}</p>
            </button>
          </div>
          <div class="vis-detail">
            <AudienceEditor v-if="visibility === 'custom'" v-model="audience" :owner-id="app.ownerId" :disabled="savingVisibility" />
            <div v-else class="vis-explain">
              <VisibilityChip :value="visibility" />
              <p>{{ VISIBILITY_HINT[visibility] }}。</p>
              <p class="vis-sub">负责人本人和他的上级（部门负责人）不论选哪一项都能打开。</p>
              <p v-if="app.visibility === 'custom' && app.audience" class="vis-sub">
                现在生效的是指定范围：{{ audienceSummary }}。改成“{{ VISIBILITY[visibility] }}”后这份名单不再生效，但会保留，以后再选“指定范围”时自动填回。
              </p>
            </div>
          </div>
        </div>
      </div>

      <!-- 详情功能区:发布历史 / 密钥 / 运行日志 -->
      <div class="content-panel tabs-panel">
        <el-tabs v-model="tab">
          <el-tab-pane :label="`发布历史 (${releases.length})`" name="releases">
            <el-table :data="pagedReleases" class="data-table" row-key="releaseId" @expand-change="expand">
              <el-table-column type="expand">
                <template #default="{ row }">
                  <div class="expand">
                    <template v-if="row.error">
                      <div class="expand-error-head">
                        <div>
                          <p class="expand-msg">{{ row.error.message }}</p>
                          <p v-if="row.error.hint" class="muted">处理建议：{{ row.error.hint }}</p>
                        </div>
                        <el-button v-if="isOwner" size="small" type="primary" plain :icon="CopyDocument" @click="copyFailureForAgent(row)">
                          复制报错给 Agent 修复
                        </el-button>
                      </div>
                      <div v-if="canSeeLogs" class="terminal-box">
                        <div class="terminal-header">
                          <span class="terminal-dots"><i /><i /><i /></span>
                          <span>失败日志</span>
                        </div>
                        <pre class="terminal-body expand-logs">{{ releaseLogs[row.releaseId] ?? "读取中…" }}</pre>
                      </div>
                    </template>
                    <p v-else class="muted">版本哈希：<code>{{ row.version }}</code></p>
                  </div>
                </template>
              </el-table-column>
              <el-table-column label="时间" width="180">
                <template #default="{ row }">
                  <span :title="time(row.createdAt)">{{ relativeTime(row.createdAt) }}</span>
                  <div class="status-note">{{ time(row.createdAt) }}</div>
                </template>
              </el-table-column>
              <el-table-column label="类型" width="84">
                <template #default="{ row }">
                  <el-tag size="small" :type="row.kind === 'rollback' ? 'warning' : 'info'" effect="plain">
                    {{ row.kind === "rollback" ? "回滚" : "发布" }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="结果" width="210">
                <template #default="{ row }">
                  <StatusTag :type="STATE[row.state as keyof typeof STATE][1]" :pulse="!row.done">
                    {{ STATE[row.state as keyof typeof STATE][0] }}
                  </StatusTag>
                  <StatusTag v-if="row.live" type="success" plain class="live">线上版本</StatusTag>
                </template>
              </el-table-column>
              <el-table-column label="发布人" width="120" show-overflow-tooltip>
                <template #default="{ row }">{{ row.initiatorName }}</template>
              </el-table-column>
              <el-table-column label="用时" width="100">
                <template #default="{ row }">{{ duration(row) }}</template>
              </el-table-column>
              <el-table-column label="说明" min-width="220" show-overflow-tooltip>
                <template #default="{ row }">
                  <span v-if="row.error" class="err-summary">{{ row.error.message }}</span>
                  <span v-else class="status-note">版本 {{ row.version.slice(0, 8) }}</span>
                </template>
              </el-table-column>
              <template #empty>还没有发布记录</template>
            </el-table>
            <TableFooter v-model:current-page="releasePage" v-model:page-size="releasePageSize" :total="releaseTotal" unit="次发布" :page-sizes="[10, 20, 50]" />
          </el-tab-pane>

          <el-tab-pane label="钉钉通知" name="notify">
            <template v-if="notifyStats">
              <div class="notify-strip">
                <div class="meta-item">
                  <span class="meta-label">近 24 小时发出</span>
                  <span class="notify-value">{{ notifyStats.sentToday }}<small> / {{ notifyStats.dailyLimit }} 人次</small></span>
                </div>
                <div class="meta-item">
                  <span class="meta-label">近 7 天发出</span>
                  <span class="notify-value">{{ notifyStats.sentWeek }}<small> 人次</small></span>
                </div>
                <div class="meta-item">
                  <span class="meta-label">近 7 天未发出</span>
                  <span class="notify-value" :class="{ failed: notifyFailures > 0 }">{{ notifyFailures }}<small> 次</small></span>
                </div>
                <div class="meta-item">
                  <span class="meta-label">允许发送</span>
                  <StatusTag v-if="!notifyStats.platformEnabled" type="info">平台已关闭</StatusTag>
                  <el-switch
                    v-else-if="me?.isAdmin"
                    :model-value="notifyStats.enabled"
                    :loading="savingNotify"
                    aria-label="允许这个应用发钉钉通知"
                    @update:model-value="(on: string | number | boolean) => toggleNotify(!!on)"
                  />
                  <StatusTag v-else :type="notifyStats.enabled ? 'success' : 'danger'">{{ notifyStats.enabled ? "允许" : "已被管理员关闭" }}</StatusTag>
                </div>
              </div>
              <el-table v-if="notifyStats.failuresWeek.length" :data="notifyStats.failuresWeek" class="data-table" row-key="reason">
                <el-table-column label="未发出原因" min-width="160">
                  <template #default="{ row }">{{ NOTIFY_FAILURE[row.reason] ?? row.reason }}</template>
                </el-table-column>
                <el-table-column prop="count" label="次数" width="88" align="right" />
              </el-table>
            </template>
          </el-tab-pane>

          <el-tab-pane v-if="isOwner" :label="secrets.length ? `应用密钥 (${secrets.length})` : '应用密钥'" name="secrets">
            <div class="secret-banner">
              <div class="secret-banner-icon"><el-icon><Lock /></el-icon></div>
              <div>
                <div class="secret-banner-title">安全注入第三方密钥，Agent 无法触碰明文</div>
                <p>
                  大模型 API Key、群机器人 Webhook 等敏感配置请填在这里，在代码中通过 <code>process.env.名称</code> 读取。
                  密钥经加密存储且保存后不再显示，<b>新增、替换或删除会在下次发布或回滚后生效</b>。
                </p>
              </div>
              <el-button type="primary" :icon="Plus" @click="openSecret()">添加密钥</el-button>
            </div>
            <el-table :data="secrets" class="data-table" row-key="name">
              <el-table-column label="环境变量名称" min-width="240">
                <template #default="{ row }">
                  <div class="url-row">
                    <code>{{ row.name }}</code>
                    <button
                      type="button"
                      class="copy-icon-btn"
                      title="复制 process.env 引用代码"
                      aria-label="复制 process.env 引用代码"
                      @click="copyText(`process.env.${row.name}`, `已复制 process.env.${row.name}`)"
                    >
                      <el-icon><CopyDocument /></el-icon>
                    </button>
                  </div>
                </template>
              </el-table-column>
              <el-table-column label="更新时间" width="200">
                <template #default="{ row }">
                  <span :title="time(row.updatedAt)">{{ relativeTime(row.updatedAt) }}</span>
                  <span class="status-note"> · {{ time(row.updatedAt) }}</span>
                </template>
              </el-table-column>
              <el-table-column label="" width="150" align="right">
                <template #default="{ row }">
                  <el-button link type="primary" @click="openSecret(row.name)">替换值</el-button>
                  <el-button link type="danger" @click="deleteSecret(row.name)">删除</el-button>
                </template>
              </el-table-column>
              <template #empty>还没有配置应用密钥</template>
            </el-table>
          </el-tab-pane>

          <el-tab-pane v-if="isOwner" label="运行日志" name="logs">
            <div class="log-toolbar">
              <div class="filter-bar">
                <el-input
                  v-model="logFilter"
                  clearable
                  :prefix-icon="Search"
                  placeholder="按关键字过滤日志行…"
                  style="width: 240px"
                />
                <span v-if="logFilter.trim() && rawLogs" class="status-note">匹配 {{ matchedLines.length }} 行</span>
                <el-select v-model="logLines" style="width: 110px" @change="loadLogs(true)">
                  <el-option v-for="n in [100, 200, 500, 1000]" :key="n" :value="n" :label="`最近 ${n} 行`" />
                </el-select>
              </div>
              <div class="filter-bar">
                <el-switch v-model="autoRefreshLogs" active-text="每 5 秒刷新" />
                <el-button :icon="Refresh" :loading="loadingLogs" @click="loadLogs(true)">刷新</el-button>
                <el-button :icon="CopyDocument" :disabled="!exportableLogs" @click="copyText(exportableLogs, '已复制当前日志')">复制</el-button>
                <el-button :icon="Download" :disabled="!exportableLogs" @click="downloadLogs">下载</el-button>
              </div>
            </div>
            <div class="terminal-box">
              <div class="terminal-header">
                <span class="terminal-dots"><i /><i /><i /></span>
                <span>{{ app.name }} · stdout / stderr</span>
                <span>{{ autoRefreshLogs ? "自动轮询中" : `显示最近 ${logLines} 行` }}</span>
              </div>
              <pre ref="logBoxRef" class="terminal-body tall-logs">{{ displayLogs }}</pre>
            </div>
          </el-tab-pane>
        </el-tabs>
      </div>
    </template>

    <el-dialog
      v-model="secretDialog"
      :title="replacing ? `替换密钥 ${secretForm.name}` : '添加应用密钥'"
      width="min(480px, 92vw)"
      @closed="secretForm = { name: '', value: '' }"
    >
      <el-form label-position="top" @submit.prevent="saveSecret">
        <el-form-item label="环境变量名称" :error="secretNameError">
          <el-input v-model.trim="secretForm.name" :disabled="replacing" placeholder="如 LLM_API_KEY、DINGTALK_WEBHOOK" autocomplete="off" spellcheck="false" />
        </el-form-item>
        <el-form-item label="密钥值">
          <el-input v-model="secretForm.value" type="password" show-password placeholder="单行文本，保存后不再显示明文" autocomplete="new-password" spellcheck="false" />
        </el-form-item>
        <p v-if="!replacing && secrets.some((s) => s.name === secretForm.name)" class="status-note">已有同名密钥，保存将会覆盖原值。</p>
      </el-form>
      <template #footer>
        <el-button @click="secretDialog = false">取消</el-button>
        <el-button type="primary" :loading="savingSecret" :disabled="!secretForm.name || !!secretNameError || !secretForm.value" @click="saveSecret">保存密钥</el-button>
      </template>
    </el-dialog>

    <TransferDialog
      v-if="app && isOwner"
      v-model="transferOpen"
      :app-name="app.name"
      :visibility="app.visibility"
      :disabled="app.disabled"
      @done="onTransferred"
    />
  </section>
</template>

<style scoped>
.hero-panel {
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.hero-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 16px;
}
.hero-identity { display: flex; align-items: center; gap: 14px; min-width: 0; }
.hero-title-wrap { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.hero-name-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.team-tag {
  padding: 1px 8px;
  border-radius: var(--radius-tag);
  background: var(--color-brand-soft);
  color: var(--color-brand);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.6;
}
.hero-app-name {
  color: var(--color-text-heading);
  font-size: 20px;
  font-weight: 800;
  letter-spacing: -0.02em;
  line-height: 1.2;
}
.hero-url-row { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; }
.actions .el-button + .el-button { margin-left: 0; }

.meta-strip {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid #EEF2F6;
  border-radius: 12px;
  background: var(--color-bg-page);
}
@media (max-width: 900px) { .meta-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.meta-item { display: flex; flex-direction: column; gap: 3px; }
.meta-label { color: var(--color-text-muted); font-size: 11px; font-weight: 500; }
.meta-value { color: var(--color-text-heading); font-size: 13px; font-weight: 600; }
.meta-value.full { color: #DC2626; }
.code-val { font-family: "SF Mono", Menlo, monospace; }

/* ---- 钉钉通知 ---- */
.notify-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 12px;
  padding: 14px 16px;
  border: 1px solid #EEF2F6;
  border-radius: 12px;
  background: var(--color-bg-page);
}
@media (max-width: 900px) { .notify-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.notify-strip .meta-item { align-items: flex-start; }
.notify-strip :deep(.status-tag) { margin-top: 4px; }
.notify-value { color: var(--color-text-heading); font-size: 22px; font-weight: 700; line-height: 32px; font-variant-numeric: tabular-nums; }
.notify-value small { color: var(--color-text-muted); font-size: 12px; font-weight: 500; }
.notify-value.failed { color: #DC2626; }

/* ---- 可视化发布流水线 ---- */
.pipeline-card {
  padding: 14px 16px;
  border: 1px solid var(--color-brand-border);
  border-radius: 12px;
  background: linear-gradient(135deg, var(--color-brand-surface), var(--color-brand-soft));
}
.pipeline-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}
.pipeline-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--color-text-heading);
  font-size: 13px;
  font-weight: 700;
}
.pipeline-steps {
  display: grid;
  grid-template-columns: repeat(var(--step-cols, 5), minmax(0, 1fr));
  gap: 8px;
}
@media (max-width: 680px) { .pipeline-steps { grid-template-columns: 1fr; } }
.pipeline-step {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: #fff;
  font-size: 12px;
  color: var(--color-text-muted);
}
.step-dot {
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--color-bg-subtle);
  color: var(--color-text-muted);
  font-size: 11px;
  font-weight: 700;
  flex-shrink: 0;
}
.pipeline-step.done { border-color: #A7F3D0; color: #059669; }
.pipeline-step.done .step-dot { background: #10B981; color: #fff; }
.pipeline-step.active {
  border-color: var(--color-brand);
  box-shadow: 0 0 0 3px var(--color-brand-soft);
  color: var(--color-brand-dark);
  font-weight: 600;
}
.pipeline-step.active .step-dot { background: var(--gradient-brand); color: #fff; }
.pipeline-step.failed { border-color: #FECACA; background: #FEF2F2; color: #DC2626; font-weight: 600; }
.pipeline-step.failed .step-dot { background: #EF4444; color: #fff; }

/* ---- 卡片化可见范围 ---- */
.vis-sub { margin: 4px 0 0; color: var(--color-text-muted); font-size: 12px; }
.vis-actions { display: flex; gap: 8px; }
.vis-layout {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
@media (max-width: 900px) { .vis-layout { grid-template-columns: 1fr; } }
.vis-options { display: flex; flex-direction: column; gap: 8px; }
.vis-detail { min-width: 0; }
.vis-explain {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  padding: 16px;
  border: 1px solid var(--color-border);
  border-radius: 12px;
  background: var(--color-bg-page);
}
.vis-explain p { margin: 0; color: var(--color-text-primary); font-size: 13px; line-height: 1.6; }
.vis-explain p.vis-sub { color: var(--color-text-muted); font-size: 12px; }
.vis-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: 12px;
  background: #fff;
  text-align: left;
  font: inherit;
  cursor: pointer;
  transition: border-color 0.15s, box-shadow 0.15s, background 0.15s;
}
.vis-card:hover { border-color: var(--color-brand-border-strong); background: var(--color-brand-surface); }
.vis-card.active {
  border-color: var(--color-brand);
  background: var(--color-brand-surface);
  box-shadow: 0 0 0 3px var(--color-brand-soft);
}
.vis-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.vis-current { color: #059669; font-size: 11px; font-weight: 600; }
.vis-card p { margin: 0; color: var(--color-text-secondary); font-size: 12px; line-height: 1.5; }

/* ---- 标签页、密钥与日志 ---- */
.tabs-panel { padding-top: 8px; }
.live { margin-left: 6px; }
.err-summary { color: #DC2626; }
.expand { padding: 8px 16px; }
.expand-error-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 10px;
}
.expand-msg { margin: 0 0 4px; color: #DC2626; font-weight: 600; }
.expand-logs { max-height: 320px; }

.secret-banner {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  margin: 4px 0 16px;
  padding: 14px 16px;
  border: 1px solid var(--color-brand-border);
  border-radius: 12px;
  background: var(--color-brand-surface);
}
.secret-banner-icon {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  border-radius: 10px;
  background: var(--color-brand-soft);
  color: var(--color-brand-dark);
  flex-shrink: 0;
}
.secret-banner > div:nth-child(2) { flex: 1; min-width: 240px; }
.secret-banner-title { color: var(--color-text-heading); font-size: 13px; font-weight: 700; margin-bottom: 3px; }
.secret-banner p { margin: 0; color: var(--color-text-secondary); font-size: 12px; line-height: 1.6; }

.log-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 12px;
}
.tall-logs { max-height: 540px; min-height: 180px; }
</style>
