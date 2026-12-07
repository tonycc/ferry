<script setup lang="ts">
import { Check, CopyDocument, Refresh } from "@element-plus/icons-vue";
import { ElMessage } from "element-plus";
import { computed, onMounted, ref } from "vue";
import { ApiError } from "../api";
import { copyText } from "../clipboard";
import { relativeTime, time } from "../labels";
import { checkUpdateNow, loadUpdateStatus, updateStatus as status } from "../update";

const loading = ref(true);
const checking = ref(false);
const forbidden = ref(false);
const upgradeTab = ref<"script" | "source" | "offline">("script");
const copiedKey = ref<string>();

const targetVersion = computed(() => status.value?.latestVersion ?? "<版本号>");
const targetImage = computed(() => {
  const repo = status.value?.imageRepo ?? "ghcr.io/tonycc/ferry";
  return `${repo}:${targetVersion.value}`;
});
const safeReleaseUrl = computed(() => {
  const url = status.value?.releaseUrl;
  return url && /^https?:\/\//.test(url) ? url : undefined;
});

const statusTag = computed(() => {
  const s = status.value;
  if (!s) return { type: "info" as const, text: "加载中" };
  switch (s.status) {
    case "update_available":
      return { type: "warning" as const, text: `有新版本 ${s.latestVersion ?? ""}`.trim() };
    case "up_to_date":
      return { type: "success" as const, text: "已是最新" };
    case "disabled":
      return { type: "info" as const, text: "已关闭检查" };
    case "error":
      return { type: "danger" as const, text: "检查失败" };
    case "unknown":
      return { type: "info" as const, text: "开发 / 非正式版本" };
    default:
      return { type: "info" as const, text: "未检查" };
  }
});

const scriptCmd = computed(() => {
  const ver = status.value?.latestVersion;
  return ver ? `cd /opt/ferry/deploy && sudo ./upgrade.sh ${ver}` : "cd /opt/ferry/deploy && sudo ./upgrade.sh";
});
const sourceCmd = "git pull && FERRY_BUILD_LOCAL=1 bash scripts/install.sh";
const offlineExportCmd = computed(
  () =>
    `docker pull --platform linux/amd64 ${targetImage.value}\n` +
    `docker save --platform linux/amd64 -o ferry-${targetVersion.value}.tar ${targetImage.value}\n` +
    `scp ferry-${targetVersion.value}.tar root@<服务器IP>:/opt/ferry/`,
);
const offlineImportCmd = computed(
  () =>
    `docker load -i /opt/ferry/ferry-${targetVersion.value}.tar\n` +
    `cd /opt/ferry/deploy && sudo ./upgrade.sh ${targetVersion.value}`,
);

async function checkNow() {
  if (checking.value) return;
  checking.value = true;
  try {
    await checkUpdateNow();
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    else ElMessage.error((err as Error).message);
  } finally {
    checking.value = false;
  }
}

async function load() {
  try {
    const s = await loadUpdateStatus();
    if (s.checkEnabled && s.status === "unchecked") {
      await checkNow();
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) forbidden.value = true;
    else ElMessage.error((err as Error).message);
  } finally {
    loading.value = false;
  }
}

async function copyWithState(key: string, text: string) {
  const ok = await copyText(text, "已复制到剪贴板");
  if (ok) {
    copiedKey.value = key;
    setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = undefined;
    }, 2000);
  }
}

onMounted(() => void load());
</script>

<template>
  <section v-loading="loading" class="ops-page">
    <el-result v-if="forbidden" icon="warning" title="只有平台管理员可以使用这个页面" />

    <template v-else-if="status">
      <!-- 版本状态 -->
      <div class="content-panel">
        <div class="panel-toolbar">
          <div class="filter-bar">
            <div class="panel-title">系统版本</div>
            <el-tag :type="statusTag.type" effect="light" round>{{ statusTag.text }}</el-tag>
          </div>
          <el-button v-if="status.checkEnabled" type="primary" :icon="Refresh" :loading="checking" @click="checkNow">
            检查更新
          </el-button>
        </div>

        <div class="version-cards">
          <div class="version-card">
            <span class="version-label">当前运行版本</span>
            <div class="version-val">
              <code>{{ status.currentVersion }}</code>
              <span v-if="status.currentCommit" class="commit-pill">{{ status.currentCommit }}</span>
            </div>
          </div>
          <div class="version-card">
            <span class="version-label">远端最新版本</span>
            <div class="version-val">
              <template v-if="status.latestVersion">
                <code>{{ status.latestVersion }}</code>
                <a v-if="safeReleaseUrl" :href="safeReleaseUrl" target="_blank" rel="noopener noreferrer" class="release-link">
                  查看发布页
                </a>
              </template>
              <span v-else class="muted">—</span>
            </div>
          </div>
          <div class="version-card">
            <span class="version-label">上次检查</span>
            <div class="version-val">
              <span v-if="status.checkedAt" :title="time(status.checkedAt)">{{ relativeTime(status.checkedAt) }}</span>
              <span v-else class="muted">尚未检查</span>
            </div>
          </div>
        </div>

        <el-alert
          v-if="status.status === 'update_available' && status.latestVersion"
          type="warning"
          :closable="false"
          show-icon
          class="gap"
          :title="`发现新版本 ${status.latestVersion}，请登录服务器运行下方升级命令完成更新（升级前会自动备份数据库，启动失败会自动回滚镜像）。`"
        />
        <el-alert
          v-else-if="status.status === 'error' && status.error"
          type="warning"
          :closable="false"
          show-icon
          class="gap"
          :title="`${status.error}。若服务器长期处于离线内网，可在 deploy/.env 中设置 UPDATE_CHECK_ENABLED=false 关闭检查。`"
        />
        <el-alert
          v-else-if="status.status === 'disabled'"
          type="info"
          :closable="false"
          show-icon
          class="gap"
          title="当前已通过 UPDATE_CHECK_ENABLED=false 关闭远端版本检查，可直接按下方离线命令手动升级。"
        />

        <div v-if="status.releaseNotes" class="notes-block">
          <div class="notes-header">
            <span>{{ status.latestVersion }} 更新说明</span>
            <span v-if="status.publishedAt" class="muted">{{ time(status.publishedAt) }}</span>
          </div>
          <pre class="release-notes">{{ status.releaseNotes }}</pre>
        </div>
      </div>

      <!-- 服务器升级命令 -->
      <div class="content-panel">
        <div class="panel-toolbar">
          <div class="panel-title">服务器升级命令</div>
          <span class="status-note">为遵循最小权限隔离，Ferry 容器不持有宿主机 Docker 权限，升级需在服务器终端执行</span>
        </div>

        <el-tabs v-model="upgradeTab" class="upgrade-tabs">
          <el-tab-pane label="一键升级脚本（推荐）" name="script">
            <p class="tab-desc">
              在服务器运行下方命令：脚本会自动备份 PostgreSQL 数据库、拉取目标镜像、更新 <code>deploy/.env</code> 并等待健康检查通过，失败时自动回滚回旧镜像。不传版本号时默认升级到最新正式版：
            </p>
            <div class="terminal-box">
              <div class="terminal-header">
                <span class="terminal-dots"><i /><i /><i /></span>
                <span>Server Terminal</span>
                <el-button size="small" text class="term-copy" @click="copyWithState('script', scriptCmd)">
                  <el-icon><Check v-if="copiedKey === 'script'" /><CopyDocument v-else /></el-icon>
                  {{ copiedKey === "script" ? "已复制" : "复制命令" }}
                </el-button>
              </div>
              <pre class="terminal-body">{{ scriptCmd }}</pre>
            </div>
          </el-tab-pane>

          <el-tab-pane label="源码本地构建" name="source">
            <p class="tab-desc">适合在服务器上直接 <code>git clone</code> 部署且要体验未发版 <code>main</code> 源码的场景，在仓库根目录运行：</p>
            <div class="terminal-box">
              <div class="terminal-header">
                <span class="terminal-dots"><i /><i /><i /></span>
                <span>Server Terminal</span>
                <el-button size="small" text class="term-copy" @click="copyWithState('source', sourceCmd)">
                  <el-icon><Check v-if="copiedKey === 'source'" /><CopyDocument v-else /></el-icon>
                  {{ copiedKey === "source" ? "已复制" : "复制命令" }}
                </el-button>
              </div>
              <pre class="terminal-body">{{ sourceCmd }}</pre>
            </div>
          </el-tab-pane>

          <el-tab-pane label="离线 / 内网服务器" name="offline">
            <p class="tab-desc">1. 在可联网的机器上导出镜像并传到服务器（ARM 服务器把 <code>linux/amd64</code> 换成 <code>linux/arm64</code>）：</p>
            <div class="terminal-box">
              <div class="terminal-header">
                <span class="terminal-dots"><i /><i /><i /></span>
                <span>Local Machine</span>
                <el-button size="small" text class="term-copy" @click="copyWithState('offExport', offlineExportCmd)">
                  <el-icon><Check v-if="copiedKey === 'offExport'" /><CopyDocument v-else /></el-icon>
                  {{ copiedKey === "offExport" ? "已复制" : "复制命令" }}
                </el-button>
              </div>
              <pre class="terminal-body">{{ offlineExportCmd }}</pre>
            </div>
            <p class="tab-desc" style="margin-top: 12px">2. 在服务器上导入镜像并运行升级脚本（发现本机已有镜像会自动跳过拉取）：</p>
            <div class="terminal-box">
              <div class="terminal-header">
                <span class="terminal-dots"><i /><i /><i /></span>
                <span>Server Terminal</span>
                <el-button size="small" text class="term-copy" @click="copyWithState('offImport', offlineImportCmd)">
                  <el-icon><Check v-if="copiedKey === 'offImport'" /><CopyDocument v-else /></el-icon>
                  {{ copiedKey === "offImport" ? "已复制" : "复制命令" }}
                </el-button>
              </div>
              <pre class="terminal-body">{{ offlineImportCmd }}</pre>
            </div>
          </el-tab-pane>
        </el-tabs>
      </div>
    </template>
  </section>
</template>

<style scoped>
.version-cards {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.version-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg-page);
}
.version-label {
  color: var(--color-text-muted);
  font-size: 12px;
}
.version-val {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  color: var(--color-text-heading);
  font-size: 14px;
  font-weight: 600;
}
.commit-pill {
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--color-bg-subtle);
  color: var(--color-text-secondary);
  font-family: "SF Mono", "JetBrains Mono", Menlo, monospace;
  font-size: 11px;
  font-weight: 500;
}
.release-link {
  font-size: 12px;
  font-weight: 500;
  color: var(--color-brand);
}
.muted {
  color: var(--color-text-muted);
  font-weight: 400;
}
.gap {
  margin-top: 14px;
}
.notes-block {
  margin-top: 14px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  overflow: hidden;
}
.notes-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 14px;
  background: var(--color-bg-page);
  border-bottom: 1px solid var(--color-border);
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary);
}
.release-notes {
  margin: 0;
  padding: 12px 14px;
  max-height: 260px;
  overflow: auto;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--color-text-primary);
  background: #fff;
}
.tab-desc {
  margin: 4px 0 10px;
  color: var(--color-text-secondary);
  font-size: 13px;
  line-height: 1.6;
}
.term-copy {
  color: #cbd5e1 !important;
  font-size: 12px;
}
.term-copy:hover {
  color: #fff !important;
  background: rgba(255, 255, 255, 0.08) !important;
}
@media (max-width: 768px) {
  .version-cards {
    grid-template-columns: 1fr;
  }
}
</style>
