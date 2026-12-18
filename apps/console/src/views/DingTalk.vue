<script setup lang="ts">
import { Bell, Connection, Refresh, View } from "@element-plus/icons-vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { computed, onMounted, reactive, ref } from "vue";
import { api, ApiError, type DingTalkConnection, type DingTalkPreview, type DingTalkPreviewKey, type DingTalkSettingsView } from "../api";
import StatusTag from "../components/StatusTag.vue";
import { NOTICE_KIND_GROUPS } from "../notifications";
import { relativeTime, time, type TagType } from "../labels";

/**
 * 钉钉配置(任务 3.10):填写凭据 → 测试连接 → 预览同步 → 确认后开启。
 * 换凭据后同步停下,要重新预览;预览只读钉钉,不改人员和部门
 */
const settings = ref<DingTalkSettingsView>();
const loading = ref(true);
const forbidden = ref(false);
const busy = ref<"save" | "test" | "preview" | "enable" | "pause" | "interval" | "clear" | "agent" | "notice" | "push">();

const form = reactive({ appKey: "", appSecret: "" });
const connection = ref<DingTalkConnection>();
const preview = ref<DingTalkPreview>();
const minutes = ref(60);
const agentId = ref("");
const pushKinds = ref<DingTalkSettingsView["pushKinds"]>([]);
const pushChanged = computed(() => {
  const saved = settings.value?.pushKinds ?? [];
  return pushKinds.value.length !== saved.length || pushKinds.value.some((k) => !saved.includes(k));
});
const noticeResult = ref<{ ok: true } | { ok: false; error: string }>();

const MODE: Record<DingTalkSettingsView["mode"], [TagType, string]> = {
  page: ["primary", "页面配置"],
  env: ["info", "服务配置(.env)"],
  none: ["info", "未配置"],
};

const syncTag = computed<[TagType, string]>(() => {
  const s = settings.value;
  if (!s || s.mode === "none") return ["info", "未配置"];
  if (s.enabled) return ["success", "同步已开启"];
  return s.status?.lastAppliedAt ? ["warning", "同步已暂停"] : ["info", "同步未开启"];
});

const lastRun = computed(() => {
  const st = settings.value?.status;
  if (!st?.lastRunAt) return "还没有同步过";
  const result = st.result === "applied" ? "成功" : st.result === "rejected" ? "数据有问题，没有应用" : "失败";
  return `${relativeTime(st.lastRunAt)}，${result}`;
});

/** 预览结果的各类名单:标题、颜色、说明 */
const GROUPS: { key: DingTalkPreviewKey; label: string; type: TagType; note?: string }[] = [
  { key: "linkedUsers", label: "对应上控制台已有的人", type: "primary", note: "按手机号对应，ID、应用、令牌、密码都不变" },
  { key: "joined", label: "新加入", type: "success" },
  { key: "returned", label: "会恢复在职", type: "success", note: "先作废旧密码和令牌，恢复后是普通员工" },
  { key: "missingOnce", label: "这次没取到", type: "warning", note: "先不动，下次同步还没有就标记离职" },
  { key: "departed", label: "会标记离职", type: "danger", note: "作废登录、令牌和密码" },
  { key: "unmatchedUsers", label: "钉钉里找不到的人", type: "warning", note: "控制台建的人，同步不动他们；核对手机号或在人员页处理" },
  { key: "keptFixedAdmins", label: "钉钉里找不到的固定管理员", type: "warning", note: "ADMIN_USERS 里的人，不会标记离职" },
  { key: "loginConflicts", label: "手机号或工号重复", type: "warning", note: "重复的那一项这次不写入" },
  { key: "linkedDepartments", label: "对应上控制台已有的部门", type: "primary", note: "同一上级下同名" },
  { key: "createdDepartments", label: "新建部门", type: "success" },
  { key: "removedDepartments", label: "会删除的部门", type: "danger" },
  { key: "releasedDepartments", label: "改为控制台管理的部门", type: "warning", note: "钉钉里删了，但还有人在用" },
  { key: "unmatchedDepartments", label: "控制台管理的部门", type: "info", note: "钉钉里没有，照常在部门页维护" },
];

const shownGroups = computed(() => {
  const p = preview.value;
  return p && p.ok ? GROUPS.filter((g) => p.lists[g.key].count > 0) : [];
});

async function load() {
  try {
    settings.value = await api.get<DingTalkSettingsView>("/api/admin/dingtalk");
    form.appKey = settings.value.appKey ?? "";
    minutes.value = settings.value.syncMinutes;
    agentId.value = settings.value.agentId ?? "";
    pushKinds.value = [...settings.value.pushKinds];
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    else ElMessage.error((err as Error).message);
  } finally {
    loading.value = false;
  }
}

async function act<T>(kind: NonNullable<typeof busy.value>, action: () => Promise<T>, done?: string): Promise<T | undefined> {
  busy.value = kind;
  try {
    const result = await action();
    if (done) ElMessage.success(done);
    return result;
  } catch (err) {
    ElMessage.error((err as Error).message);
    return undefined;
  } finally {
    busy.value = undefined;
  }
}

async function confirm(message: string, title: string, button: string, type: "info" | "warning" = "warning") {
  try {
    await ElMessageBox.confirm(message, title, { confirmButtonText: button, cancelButtonText: "取消", type });
    return true;
  } catch {
    return false;
  }
}

async function test() {
  // 两项都填了就测填写的(还没保存的),否则测已保存的
  const draft = form.appKey.trim() && form.appSecret.trim() ? { appKey: form.appKey, appSecret: form.appSecret } : {};
  connection.value = await act("test", () => api.post<DingTalkConnection>("/api/admin/dingtalk/test", draft));
}

async function save() {
  const s = settings.value!;
  if (s.mode === "page") {
    const ok = await confirm(
      `替换钉钉凭据后同步会停下${s.enabled ? "（现在是开着的）" : ""}，要重新预览、确认后再开启。换成别的企业的凭据会让人员对不上。`,
      "替换凭据",
      "替换",
    );
    if (!ok) return;
  }
  const next = await act("save", () => api.post<DingTalkSettingsView>("/api/admin/dingtalk/credentials", form), "已保存凭据，下一步预览同步");
  if (!next) return;
  settings.value = next;
  form.appSecret = "";
  preview.value = undefined;
}

async function runPreview() {
  const result = await act("preview", () =>
    api.post<{ preview: DingTalkPreview; settings: DingTalkSettingsView }>("/api/admin/dingtalk/preview"),
  );
  if (!result) return;
  preview.value = result.preview;
  settings.value = result.settings;
}

async function enable() {
  const ok = await confirm(
    "开启后立即同步一次，之后按同步周期自动同步。从钉钉来的人员和部门在人员、部门页只能在钉钉里改。",
    "开启钉钉同步",
    "开启",
    "info",
  );
  if (!ok) return;
  const next = await act("enable", () => api.post<DingTalkSettingsView>("/api/admin/dingtalk/enable"), "已开启同步");
  if (next) settings.value = next;
  setTimeout(() => void load(), 1500);
}

async function pause() {
  const ok = await confirm("暂停后不再同步，人员和部门保持现状，从钉钉来的仍然只读。24 小时内恢复不用重新预览。", "暂停同步", "暂停");
  if (!ok) return;
  const next = await act("pause", () => api.post<DingTalkSettingsView>("/api/admin/dingtalk/pause"), "已暂停同步");
  if (next) settings.value = next;
}

async function saveInterval() {
  const next = await act("interval", () => api.post<DingTalkSettingsView>("/api/admin/dingtalk/interval", { syncMinutes: minutes.value }), "已保存同步周期");
  if (next) settings.value = next;
}

async function saveAgent() {
  const next = await act("agent", () => api.post<DingTalkSettingsView>("/api/admin/dingtalk/agent", { agentId: agentId.value }), agentId.value.trim() ? "已保存 AgentId" : "已关闭钉钉推送");
  if (!next) return;
  settings.value = next;
  agentId.value = next.agentId ?? "";
  noticeResult.value = undefined;
}

async function savePush() {
  const next = await act("push", () => api.post<DingTalkSettingsView>("/api/admin/dingtalk/push", { kinds: pushKinds.value }), "已保存推送内容");
  if (!next) return;
  settings.value = next;
  pushKinds.value = [...next.pushKinds];
}

async function testNotice() {
  noticeResult.value = await act("notice", () => api.post<{ ok: true } | { ok: false; error: string }>("/api/admin/dingtalk/test-notice"));
}

async function clear() {
  const s = settings.value!;
  const ok = await confirm(
    (s.envConfigured ? "清除后改用服务配置（.env）里的凭据，并且同步一直开着。" : "清除后不再同步。") +
      "已经从钉钉来的人员和部门保留，之后在人员、部门页又能修改。",
    "清除页面上的钉钉配置",
    "清除",
  );
  if (!ok) return;
  const next = await act("clear", () => api.post<DingTalkSettingsView>("/api/admin/dingtalk/clear"), "已清除");
  if (!next) return;
  settings.value = next;
  form.appKey = next.appKey ?? "";
  form.appSecret = "";
  preview.value = undefined;
  connection.value = undefined;
}

onMounted(() => void load());
</script>

<template>
  <section v-loading="loading" class="ops-page">
    <el-result v-if="forbidden" icon="warning" title="只有平台管理员可以使用这个页面" />
    <template v-else-if="settings">
      <!-- 凭据 -->
      <div class="content-panel">
        <div class="panel-toolbar">
          <div class="filter-bar">
            <div class="panel-title">钉钉应用凭据</div>
            <StatusTag :type="MODE[settings.mode][0]">{{ MODE[settings.mode][1] }}</StatusTag>
            <span v-if="settings.updatedAt" class="status-note" :title="time(settings.updatedAt)">更新于 {{ relativeTime(settings.updatedAt) }}</span>
          </div>
          <div class="filter-bar">
            <el-button :icon="Connection" :loading="busy === 'test'" :disabled="!!busy" @click="test">测试连接</el-button>
            <el-button
              type="primary"
              :loading="busy === 'save'"
              :disabled="!!busy || !settings.canSave || !form.appKey.trim() || !form.appSecret.trim()"
              @click="save"
            >
              {{ settings.mode === "page" ? "替换凭据" : "保存凭据" }}
            </el-button>
            <el-button v-if="settings.mode === 'page'" type="danger" plain :disabled="!!busy" @click="clear">清除配置</el-button>
          </div>
        </div>
        <p class="panel-note">
          在钉钉开发者后台建企业内部应用，开通“通讯录部门信息读权限”“通讯录部门成员读权限”和“企业员工手机号信息”权限，
          通讯录权限范围选全部员工；要推送工作通知再开通“工作通知”权限。把应用的 Client ID 和 Client Secret 填在这里；Secret 加密保存，保存后不再显示。
        </p>
        <el-alert v-if="settings.mode === 'env'" type="info" :closable="false" show-icon class="gap">
          <template #title>
            现在用的是服务配置（.env）里的凭据（Client ID {{ settings.appKey }}），同步一直开着。在这里保存凭据后改为在页面上管理：先预览、确认后再开启。
          </template>
        </el-alert>
        <el-alert v-if="!settings.canSave" type="warning" :closable="false" show-icon class="gap" title="服务没有设置 SECRETS_KEY，不能在页面上保存凭据，要先在服务配置里设置（openssl rand -hex 32）。" />
        <el-form label-width="110px" class="cred-form" @submit.prevent>
          <el-form-item label="Client ID">
            <el-input v-model="form.appKey" maxlength="200" placeholder="原 AppKey，如 dingxxxxxxxx" />
          </el-form-item>
          <el-form-item label="Client Secret">
            <el-input
              v-model="form.appSecret"
              type="password"
              show-password
              maxlength="500"
              autocomplete="off"
              :placeholder="settings.mode === 'page' ? '已保存，替换时重新填写' : '原 AppSecret'"
            />
          </el-form-item>
        </el-form>
        <template v-if="connection">
          <el-alert v-if="connection.ok" type="success" :closable="false" show-icon class="gap">
            <template #title>
              连接正常：企业“{{ connection.rootName }}”，最上级部门下有 {{ connection.subDepartments }} 个子部门；抽查 {{ connection.sampled }} 人，{{ connection.withMobile }} 人有手机号
            </template>
          </el-alert>
          <el-alert
            v-if="connection.ok && connection.sampled > 0 && connection.withMobile < connection.sampled / 2"
            type="warning"
            :closable="false"
            show-icon
            class="gap"
            title="大多数人没有返回手机号：检查应用是否开通了“企业员工手机号信息”权限，否则同步会被拒绝"
          />
          <el-alert v-if="!connection.ok" type="error" :closable="false" show-icon class="gap" :title="`连接失败：${connection.error}`" />
        </template>
      </div>

      <!-- 同步 -->
      <div v-if="settings.mode !== 'none'" class="content-panel">
        <div class="panel-toolbar">
          <div class="filter-bar">
            <div class="panel-title">通讯录同步</div>
            <StatusTag :type="syncTag[0]">{{ syncTag[1] }}</StatusTag>
            <span class="status-note" :title="settings.status?.message ?? ''">上次同步：{{ lastRun }}</span>
          </div>
          <div class="filter-bar">
            <el-button :icon="View" :loading="busy === 'preview'" :disabled="!!busy" @click="runPreview">预览同步</el-button>
            <template v-if="settings.mode === 'page'">
              <el-button v-if="settings.enabled" :disabled="!!busy" :loading="busy === 'pause'" @click="pause">暂停同步</el-button>
              <el-button
                v-else
                type="primary"
                :disabled="!!busy || !settings.previewedAt"
                :loading="busy === 'enable'"
                :title="settings.previewedAt ? '' : '先预览同步，确认结果没问题再开启'"
                @click="enable"
              >
                开启同步
              </el-button>
            </template>
            <el-button :icon="Refresh" :disabled="!!busy" @click="load">刷新</el-button>
          </div>
        </div>
        <p class="panel-note">
          预览只从钉钉读数据、算出同步后会怎样，不改人员和部门。开启要求 24 小时内对当前凭据预览过；换凭据后同步会停下，要重新预览。
          连续两次同步都没取到的人才标记离职。
        </p>
        <el-alert v-if="settings.status?.message && settings.status.result !== 'applied'" type="error" :closable="false" show-icon class="gap" :title="settings.status.message" />
        <div v-if="settings.mode === 'page'" class="interval-row">
          <span class="field-label">同步周期</span>
          <el-input-number v-model="minutes" :min="5" :max="1440" :step="5" controls-position="right" />
          <span class="status-note">分钟</span>
          <el-button :disabled="!!busy || minutes === settings.syncMinutes" :loading="busy === 'interval'" @click="saveInterval">保存</el-button>
        </div>
        <p v-else class="status-note">同步周期 {{ settings.syncMinutes }} 分钟（服务配置 DINGTALK_SYNC_MINUTES）</p>
      </div>

      <!-- 工作通知 -->
      <div v-if="settings.mode !== 'none'" class="content-panel">
        <div class="panel-toolbar">
          <div class="filter-bar">
            <div class="panel-title">工作通知</div>
            <StatusTag :type="settings.agentId ? 'success' : 'info'">{{ settings.agentId ? "推送已开启" : "未开启" }}</StatusTag>
          </div>
          <el-button :icon="Bell" :loading="busy === 'notice'" :disabled="!!busy || !settings.agentId" @click="testNotice">发测试通知给我</el-button>
        </div>
        <p class="panel-note">下面勾选的通知会同时以这个钉钉应用的名义推送，收件人是从钉钉同步来的人；全部通知照常在控制台铃铛里能看到。</p>
        <div v-if="settings.mode === 'page'" class="interval-row">
          <span class="field-label">AgentId</span>
          <el-input v-model="agentId" maxlength="20" placeholder="应用详情页里的 AgentId，留空表示不推送" class="agent-input" />
          <el-button :disabled="!!busy || agentId.trim() === (settings.agentId ?? '')" :loading="busy === 'agent'" @click="saveAgent">保存</el-button>
        </div>
        <p v-else class="status-note">AgentId {{ settings.agentId ?? "未设置" }}（服务配置 DINGTALK_AGENT_ID）</p>
        <div class="push-kinds">
          <div v-for="group in NOTICE_KIND_GROUPS" :key="group.label" class="push-group">
            <span class="field-label">{{ group.label }}</span>
            <el-checkbox-group v-model="pushKinds" :disabled="settings.mode !== 'page'">
              <el-checkbox v-for="[kind, name] in group.kinds" :key="kind" :value="kind">{{ name }}</el-checkbox>
            </el-checkbox-group>
          </div>
          <div v-if="settings.mode === 'page'" class="push-actions">
            <el-button :disabled="!!busy || !pushChanged" :loading="busy === 'push'" @click="savePush">保存推送内容</el-button>
          </div>
        </div>
        <template v-if="noticeResult">
          <el-alert v-if="noticeResult.ok" type="success" :closable="false" show-icon class="gap" title="已发出，到钉钉“工作通知”里查看" />
          <el-alert v-else type="error" :closable="false" show-icon class="gap" :title="`没有发出：${noticeResult.error}`" />
        </template>
      </div>

      <!-- 预览结果 -->
      <div v-if="preview" class="content-panel">
        <div class="panel-toolbar">
          <div class="filter-bar">
            <div class="panel-title">预览结果</div>
            <StatusTag :type="preview.ok ? 'success' : 'danger'">{{ preview.ok ? "可以同步" : "数据有问题，不能同步" }}</StatusTag>
          </div>
          <el-button v-if="preview.ok && preview.canEnable && !settings.enabled" type="primary" :disabled="!!busy" @click="enable">确认无误，开启同步</el-button>
        </div>
        <template v-if="preview.ok">
          <div class="stat-row">
            <div class="stat"><span class="stat-num">{{ preview.departments }}</span><span class="stat-label">同步后部门</span></div>
            <div class="stat"><span class="stat-num">{{ preview.active }}</span><span class="stat-label">同步后在职</span></div>
          </div>
          <el-alert v-if="preview.renamedLinks.length" type="warning" :closable="false" show-icon class="gap">
            <template #title>按手机号对应上、但姓名和钉钉里不同，请核对是否手机号录错了：</template>
            <div class="renamed">
              <span v-for="r in preview.renamedLinks" :key="r.id">{{ r.from }} → {{ r.to }}</span>
            </div>
          </el-alert>
          <div v-for="g in shownGroups" :key="g.key" class="group">
            <div class="group-head">
              <StatusTag :type="g.type">{{ g.label }} {{ preview.lists[g.key].count }}</StatusTag>
              <span v-if="g.note" class="status-note">{{ g.note }}</span>
            </div>
            <div class="names">
              <span v-for="item in preview.lists[g.key].items" :key="item.id" class="name">{{ item.name }}</span>
              <span v-if="preview.lists[g.key].count > preview.lists[g.key].items.length" class="status-note">
                等 {{ preview.lists[g.key].count }} 个
              </span>
            </div>
          </div>
        </template>
        <el-alert v-else type="error" :closable="false" show-icon>
          <template #title>这份数据不会被应用，先处理下面的问题再预览：</template>
          <ul class="problems">
            <li v-for="p in preview.problems" :key="p">{{ p }}</li>
          </ul>
        </el-alert>
      </div>
    </template>
  </section>
</template>

<style scoped>
.gap { margin-top: 12px; }
.cred-form { max-width: 560px; margin-top: 16px; }
.interval-row { display: flex; align-items: center; gap: 10px; margin-top: 12px; }
.agent-input { width: 300px; }
.push-kinds { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--color-border); }
.push-group { display: flex; align-items: baseline; gap: 14px; margin-bottom: 6px; }
.push-group .field-label { flex-shrink: 0; width: 84px; }
.push-actions { margin-top: 6px; padding-left: 98px; }
.field-label { color: var(--color-text-secondary); font-size: 13px; }
.stat-row { display: flex; gap: 12px; margin: 4px 0 12px; }
.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 120px;
  padding: 10px 14px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg-page);
}
.stat-num { color: var(--color-text-heading); font-size: 20px; font-weight: 700; }
.stat-label { color: var(--color-text-muted); font-size: 12px; }
.group { padding: 10px 0; border-top: 1px solid var(--color-border); }
.group-head { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; }
.names { display: flex; flex-wrap: wrap; gap: 6px; }
.name {
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--color-bg-subtle);
  color: var(--color-text-primary);
  font-size: 12px;
}
.renamed { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 4px; }
.problems { margin: 6px 0 0; padding-left: 18px; }
</style>
