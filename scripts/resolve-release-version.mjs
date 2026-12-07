#!/usr/bin/env node
/**
 * 解析 Publish image 工作流本次要发布的版本号与镜像标签(零依赖):
 * - push tag: 校验并沿用该 v* 标签
 * - workflow_dispatch (mode=release): 使用手填版本号,或按北京时间当天自动递增生成 vYYYY.MM.DD.N
 * - workflow_dispatch (mode=test): 使用当前分支名构建试验镜像,不打 tag、不建 Release
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const RELEASE_TAG_RE = /^v\d+(?:\.\d+){1,3}$/;

export function todayBeijing(now = new Date()) {
  // en-CA 输出 YYYY-MM-DD,替换连字符为点
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(now)
    .replaceAll("-", ".");
}

export function nextDailyVersion(existingTags, dateStr) {
  const prefix = `v${dateStr}`;
  const seqRe = new RegExp(`^v${dateStr.replaceAll(".", "\\.")}\\.(\\d+)$`);
  let maxSeq = 0;
  for (const raw of existingTags) {
    const tag = String(raw).trim();
    if (tag === prefix) {
      maxSeq = Math.max(maxSeq, 0);
      continue;
    }
    const m = seqRe.exec(tag);
    if (m) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n > maxSeq) maxSeq = n;
    }
  }
  return `${prefix}.${maxSeq + 1}`;
}

export function sanitizeBranchTag(refName) {
  const cleaned = String(refName ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 128);
  if (!cleaned) throw new Error(`无效的分支名: ${refName}`);
  return cleaned;
}

export function resolveReleaseVersion(params) {
  const eventName = String(params.eventName ?? "").trim();
  const refName = String(params.refName ?? "").trim();
  const mode = String(params.mode ?? "release").trim() || "release";
  const inputVersion = String(params.inputVersion ?? "").trim();
  const existingTags = Array.isArray(params.existingTags) ? params.existingTags.map((t) => String(t).trim()) : [];
  const dateStr = String(params.dateStr ?? todayBeijing()).trim();
  const repository = String(params.repository ?? "").trim();
  if (!repository || !repository.includes("/")) {
    throw new Error(`无效的仓库名: ${repository}`);
  }
  const imageRepo = `ghcr.io/${repository.toLowerCase()}`;

  if (eventName === "push") {
    if (!RELEASE_TAG_RE.test(refName)) {
      throw new Error(`推送的标签 "${refName}" 不符合正式版本格式(例如 v2026.12.07.1)`);
    }
    return { version: refName, isRelease: true, image: `${imageRepo}:${refName}` };
  }

  if (eventName === "workflow_dispatch") {
    if (mode === "test") {
      const tag = sanitizeBranchTag(refName);
      return { version: tag, isRelease: false, image: `${imageRepo}:${tag}` };
    }
    if (mode !== "release") {
      throw new Error(`不支持的发布模式: ${mode}`);
    }
    let version = inputVersion;
    if (version) {
      if (!RELEASE_TAG_RE.test(version)) {
        throw new Error(`版本号 "${version}" 不符合正式版本格式(须以 v 开头且为 2~4 段数字,例如 v2026.12.07.1)`);
      }
      if (existingTags.includes(version)) {
        throw new Error(`标签 "${version}" 已存在,请留空自动递增或换一个新版本号`);
      }
    } else {
      version = nextDailyVersion(existingTags, dateStr);
    }
    return { version, isRelease: true, image: `${imageRepo}:${version}` };
  }

  throw new Error(`不支持的触发事件: ${eventName}`);
}

function listGitTags() {
  const out = execFileSync("git", ["tag", "-l", "v*"], { encoding: "utf8" });
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function main() {
  const result = resolveReleaseVersion({
    eventName: process.env.GITHUB_EVENT_NAME || "workflow_dispatch",
    refName: process.env.GITHUB_REF_NAME || "main",
    mode: process.env.INPUT_MODE || "release",
    inputVersion: process.env.INPUT_VERSION || "",
    existingTags: listGitTags(),
    repository: process.env.GITHUB_REPOSITORY || "tonycc/ferry",
  });

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `version=${result.version}\nimage=${result.image}\nis_release=${result.isRelease}\n`,
    );
  }
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
