import { execFileSync } from "node:child_process";

/**
 * Ferry 自身版本检查:查询远端 GitHub Releases 与 Tags,与当前运行版本比较。
 * 设计约束:
 * - 不挂载 docker.sock,也不执行任何宿主机升级操作,仅做版本探测与展示;
 * - 离线/内网服务器友好:网络不通、超时或限流时返回可读中文 error,绝不抛未捕获异常;
 * - 支持 CalVer(v2026.12.02、v2026.12.02.1)与 SemVer(v1.2.3)两种正式版本格式,忽略预发布和分支名。
 */

export type UpdateCheckState =
  | "up_to_date"
  | "update_available"
  | "unknown"
  | "disabled"
  | "unchecked"
  | "error";

export interface UpdateStatus {
  currentVersion: string;
  currentCommit?: string;
  imageRepo: string;
  checkEnabled: boolean;
  status: UpdateCheckState;
  latestVersion?: string;
  publishedAt?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  checkedAt?: string;
  error?: string;
}

export interface UpdateCheckerOptions {
  currentVersion: string;
  currentCommit?: string;
  enabled: boolean;
  repo: string;
  apiUrl: string;
  imageRepo?: string;
  fetchFn?: typeof fetch;
  cacheTtlMs?: number;
  minRefreshMs?: number;
  timeoutMs?: number;
  now?: () => Date;
}

interface GitHubRelease {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
  html_url?: unknown;
  body?: unknown;
}

interface GitHubTag {
  name?: unknown;
}

const RELEASE_VERSION_RE = /^v?(\d+(?:\.\d+){1,3})$/;
const MAX_RELEASE_NOTES_LEN = 8 * 1024;

export interface RuntimeVersionOptions {
  version?: string;
  commit?: string;
  image?: string;
  git?: (args: string[]) => string | undefined;
}

function defaultGit(args: string[]): string | undefined {
  try {
    const out = execFileSync("git", args, {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function extractImageTag(image?: string): string | undefined {
  const raw = image?.trim();
  if (!raw) return undefined;
  // 去掉可选的 @sha256:... 摘要部分
  const withoutDigest = raw.split("@")[0] ?? "";
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  if (lastColon <= lastSlash) return undefined;
  const tag = withoutDigest.slice(lastColon + 1).trim();
  return tag || undefined;
}

/**
 * 推导当前运行版本与提交哈希:
 * 1. 显式非 "dev" 的 FERRY_VERSION(CI / install.sh 构建注入);
 * 2. FERRY_IMAGE 中的正式版本标签(如 ghcr.io/tonycc/ferry:v2026.12.02.2);
 * 3. 本地源码运行时若当前提交恰好在正式 v* 标签上则取该标签,并补齐短 commit;
 * 4. 以上均不可得时回退为 "dev"。
 */
export function resolveRuntimeVersion(options: RuntimeVersionOptions): { version: string; commit?: string } {
  const git = options.git ?? defaultGit;
  const rawCommit = options.commit?.trim();
  let commit = rawCommit ? rawCommit.slice(0, 12) : undefined;

  const rawVersion = options.version?.trim();
  if (rawVersion && rawVersion !== "dev") {
    return { version: rawVersion, ...(commit ? { commit } : {}) };
  }

  const imageTag = extractImageTag(options.image);
  if (imageTag && parseReleaseVersion(imageTag)) {
    return { version: imageTag, ...(commit ? { commit } : {}) };
  }

  const gitTag = git(["describe", "--tags", "--exact-match", "--match", "v*"]);
  if (!commit) {
    const gitSha = git(["rev-parse", "--short=12", "HEAD"]);
    if (gitSha) commit = gitSha.slice(0, 12);
  }
  if (gitTag && parseReleaseVersion(gitTag)) {
    return { version: gitTag, ...(commit ? { commit } : {}) };
  }

  return { version: "dev", ...(commit ? { commit } : {}) };
}

export function normalizeTag(tag: string): string {
  return tag.trim();
}

/**
 * 解析正式发布版本号(2~4 段纯数字,允许前缀 v),如 v2026.12.02、v2026.12.02.1、v1.2.3。
 * 含预发布后缀(-rc/-beta)或非版本号(dev/main/commit sha)返回 undefined。
 */
export function parseReleaseVersion(raw: string): number[] | undefined {
  const m = RELEASE_VERSION_RE.exec(raw.trim());
  if (!m?.[1]) return undefined;
  const parts = m[1].split(".").map((n) => Number(n));
  if (parts.some((n) => !Number.isSafeInteger(n) || n < 0)) return undefined;
  return parts;
}

/**
 * 比较两个正式版本号:a > b 返回 1,a < b 返回 -1,相等返回 0;任一不可解析返回 undefined。
 * 长度不同时末尾补 0 对齐,因此 v2026.12.02.1 > v2026.12.02。
 */
export function compareReleaseVersions(a: string, b: string): number | undefined {
  const pa = parseReleaseVersion(a);
  const pb = parseReleaseVersion(b);
  if (!pa || !pb) return undefined;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

function safeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol === "https:" || u.protocol === "http:") return u.toString();
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * 精简 GitHub Release Notes:去掉自动生成的样板标题、作者与 PR 长链接及 Full Changelog,
 * 仅保留干净的变更要点;手写中文说明尽量原样保留。
 */
export function simplifyReleaseNotes(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+new contributors\s*$/i.test(trimmed)) break;
    if (/^##\s+what's changed\s*$/i.test(trimmed)) continue;
    if (/^\*\*full changelog\*\*\s*:/i.test(trimmed)) continue;
    if (/^\s*[-*]\s+/.test(line)) {
      const cleaned = line
        .replace(/^\s*[-*]\s+/, "- ")
        .replace(/\s+by\s+@[\w-]+\s+in\s+https?:\/\/\S+\s*$/i, "")
        .trimEnd();
      if (cleaned !== "-") out.push(cleaned);
      continue;
    }
    if (trimmed === "") {
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      continue;
    }
    out.push(trimmed);
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  const joined = out.join("\n").trim();
  if (!joined) return undefined;
  return joined.length > MAX_RELEASE_NOTES_LEN ? `${joined.slice(0, MAX_RELEASE_NOTES_LEN)}\n…(已截断)` : joined;
}

function describeHttpFailure(status: number): string {
  if (status === 403 || status === 429) return "GitHub 接口请求受限(触发频率限制),请稍后再试";
  if (status === 404) return "找不到对应的发布仓库,请检查 UPDATE_CHECK_REPO 配置";
  return `检查更新失败(HTTP ${status})`;
}

function describeFetchError(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return "连接 GitHub 超时,若服务器处于离线内网请手动导入镜像升级";
  }
  return "无法连接 GitHub 检查更新,若服务器处于离线内网请手动导入镜像升级";
}

export class UpdateChecker {
  private readonly currentVersion: string;
  private readonly currentCommit?: string;
  private readonly enabled: boolean;
  private readonly repo: string;
  private readonly apiUrl: string;
  private readonly imageRepo: string;
  private readonly fetchFn: typeof fetch;
  private readonly cacheTtlMs: number;
  private readonly minRefreshMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  private cached?: UpdateStatus;
  private lastAttemptMs?: number;
  private inFlight?: Promise<UpdateStatus>;

  constructor(options: UpdateCheckerOptions) {
    this.currentVersion = options.currentVersion.trim() || "dev";
    const commit = options.currentCommit?.trim();
    this.currentCommit = commit ? commit.slice(0, 12) : undefined;
    this.enabled = options.enabled;
    this.repo = options.repo.trim();
    this.apiUrl = options.apiUrl.replace(/\/+$/, "");
    this.imageRepo = options.imageRepo?.trim() || `ghcr.io/${this.repo.toLowerCase()}`;
    this.fetchFn = options.fetchFn ?? fetch;
    this.cacheTtlMs = options.cacheTtlMs ?? 10 * 60_000;
    this.minRefreshMs = options.minRefreshMs ?? 15_000;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.now = options.now ?? (() => new Date());
  }

  private baseStatus(status: UpdateCheckState): UpdateStatus {
    return {
      currentVersion: this.currentVersion,
      ...(this.currentCommit ? { currentCommit: this.currentCommit } : {}),
      imageRepo: this.imageRepo,
      checkEnabled: this.enabled,
      status,
    };
  }

  /** 纯读内存快照,永不发起外网请求 */
  status(): UpdateStatus {
    if (!this.enabled) return this.baseStatus("disabled");
    return this.cached ? { ...this.cached } : this.baseStatus("unchecked");
  }

  /** 检查远端最新版本,带单飞保护、缓存和手动刷新防抖 */
  async check(options: { force?: boolean } = {}): Promise<UpdateStatus> {
    if (!this.enabled) return this.baseStatus("disabled");
    if (this.inFlight) return this.inFlight;

    const nowMs = this.now().getTime();
    if (this.cached && this.lastAttemptMs !== undefined) {
      const elapsed = nowMs - this.lastAttemptMs;
      if (!options.force && elapsed < this.cacheTtlMs) return { ...this.cached };
      if (options.force && elapsed < this.minRefreshMs) return { ...this.cached };
    }

    this.inFlight = this.runCheck().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async fetchJson<T>(path: string): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
    const url = `${this.apiUrl}${path}`;
    try {
      const res = await this.fetchFn(url, {
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": `ferry/${this.currentVersion}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return { ok: false, error: describeHttpFailure(res.status) };
      const data = (await res.json()) as T;
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: describeFetchError(err) };
    }
  }

  private async runCheck(): Promise<UpdateStatus> {
    const checkedAtDate = this.now();
    const checkedAt = checkedAtDate.toISOString();
    this.lastAttemptMs = checkedAtDate.getTime();

    const [releasesRes, tagsRes] = await Promise.all([
      this.fetchJson<GitHubRelease[]>(`/repos/${this.repo}/releases?per_page=10`),
      this.fetchJson<GitHubTag[]>(`/repos/${this.repo}/tags?per_page=30`),
    ]);

    if (!releasesRes.ok && !tagsRes.ok) {
      const result: UpdateStatus = {
        ...this.baseStatus("error"),
        checkedAt,
        error: releasesRes.error || tagsRes.error,
      };
      this.cached = result;
      return { ...result };
    }

    // 1. 选出最高版本的正式 Release(忽略 draft / prerelease 与非正式版本号)
    let bestRelease: { tag: string; publishedAt?: string; url?: string; notes?: string } | undefined;
    if (releasesRes.ok && Array.isArray(releasesRes.data)) {
      for (const item of releasesRes.data) {
        if (!item || item.draft === true || item.prerelease === true || typeof item.tag_name !== "string") continue;
        const tag = normalizeTag(item.tag_name);
        if (!parseReleaseVersion(tag)) continue;
        if (!bestRelease || (compareReleaseVersions(tag, bestRelease.tag) ?? -1) > 0) {
          bestRelease = {
            tag,
            publishedAt: typeof item.published_at === "string" ? item.published_at : undefined,
            url: safeHttpUrl(item.html_url),
            notes: simplifyReleaseNotes(item.body),
          };
        }
      }
    }

    // 2. 选出最高版本的正式 Tag(兼容只推 tag 发镜像、未手动创建 Release 的流程)
    let bestTag: string | undefined;
    if (tagsRes.ok && Array.isArray(tagsRes.data)) {
      for (const item of tagsRes.data) {
        if (!item || typeof item.name !== "string") continue;
        const tag = normalizeTag(item.name);
        if (!parseReleaseVersion(tag)) continue;
        if (!bestTag || (compareReleaseVersions(tag, bestTag) ?? -1) > 0) {
          bestTag = tag;
        }
      }
    }

    // 3. 综合 Release 与 Tag 取更高版本
    let latestVersion: string | undefined;
    let publishedAt: string | undefined;
    let releaseUrl: string | undefined;
    let releaseNotes: string | undefined;

    if (bestRelease && (!bestTag || (compareReleaseVersions(bestRelease.tag, bestTag) ?? 0) >= 0)) {
      latestVersion = bestRelease.tag;
      publishedAt = bestRelease.publishedAt;
      releaseUrl = bestRelease.url ?? `https://github.com/${this.repo}/releases/tag/${encodeURIComponent(bestRelease.tag)}`;
      releaseNotes = bestRelease.notes;
    } else if (bestTag) {
      latestVersion = bestTag;
      releaseUrl = `https://github.com/${this.repo}/releases/tag/${encodeURIComponent(bestTag)}`;
    }

    if (!latestVersion) {
      const result: UpdateStatus = {
        ...this.baseStatus("unknown"),
        checkedAt,
        error: "远端仓库暂无正式发布版本",
      };
      this.cached = result;
      return { ...result };
    }

    const cmp = compareReleaseVersions(latestVersion, this.currentVersion);
    const state: UpdateCheckState = cmp === undefined ? "unknown" : cmp > 0 ? "update_available" : "up_to_date";

    const result: UpdateStatus = {
      ...this.baseStatus(state),
      latestVersion,
      ...(publishedAt ? { publishedAt } : {}),
      ...(releaseUrl ? { releaseUrl } : {}),
      ...(releaseNotes ? { releaseNotes } : {}),
      checkedAt,
    };
    this.cached = result;
    return { ...result };
  }
}
