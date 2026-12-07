import { describe, expect, it, vi } from "vitest";
import { createFakeAdapters } from "../adapters/fake";
import { buildServer } from "../api/server";
import { UserError } from "../errors";
import { PublisherService } from "../service";
import { Engine } from "../workflow/engine";
import { MemoryStore } from "../workflow/store";
import {
  compareReleaseVersions,
  parseReleaseVersion,
  resolveRuntimeVersion,
  simplifyReleaseNotes,
  UpdateChecker,
} from "./checker";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("版本号解析与比较", () => {
  it("支持 CalVer 3/4 段与 SemVer 正式版本,忽略预发布与非版本号", () => {
    expect(parseReleaseVersion("v2026.12.02")).toEqual([2026, 12, 2]);
    expect(parseReleaseVersion("v2026.12.02.1")).toEqual([2026, 12, 2, 1]);
    expect(parseReleaseVersion("1.2.3")).toEqual([1, 2, 3]);
    expect(parseReleaseVersion("dev")).toBeUndefined();
    expect(parseReleaseVersion("main")).toBeUndefined();
    expect(parseReleaseVersion("v2026.12.02-rc.1")).toBeUndefined();
    expect(parseReleaseVersion("4f260c9")).toBeUndefined();
  });

  it("按数字段对齐比较(非字典序)", () => {
    expect(compareReleaseVersions("v2026.12.02.1", "v2026.12.02")).toBe(1);
    expect(compareReleaseVersions("v2026.12.02.2", "v2026.12.02.1")).toBe(1);
    expect(compareReleaseVersions("v2026.12.10", "v2026.12.02.2")).toBe(1);
    expect(compareReleaseVersions("v2026.12.02", "v2026.12.02.0")).toBe(0);
    expect(compareReleaseVersions("v2026.11.26", "v2026.12.02")).toBe(-1);
    expect(compareReleaseVersions("v2026.12.02", "dev")).toBeUndefined();
  });

  it("自动推导运行版本:FERRY_VERSION 优先,其次 FERRY_IMAGE 标签,再其次本地 git", () => {
    const noGit = () => undefined;
    expect(resolveRuntimeVersion({ version: "v2026.12.07.1", commit: "abcdef1234567890", git: noGit })).toEqual({
      version: "v2026.12.07.1",
      commit: "abcdef123456",
    });
    expect(
      resolveRuntimeVersion({ version: "dev", image: "ghcr.io/tonycc/ferry:v2026.12.02.2", git: noGit }),
    ).toEqual({ version: "v2026.12.02.2" });
    expect(
      resolveRuntimeVersion({ version: "dev", image: "ghcr.io/tonycc/ferry:v2026.12.02.2@sha256:abc", git: noGit }),
    ).toEqual({ version: "v2026.12.02.2" });
    // 忽略 latest / local 等非正式标签,回退到本地 git
    expect(
      resolveRuntimeVersion({
        version: "dev",
        image: "ferry:local",
        git: (args) => (args[0] === "rev-parse" ? "6429daad9603" : undefined),
      }),
    ).toEqual({ version: "dev", commit: "6429daad9603" });
    expect(
      resolveRuntimeVersion({
        version: "dev",
        git: (args) => (args[0] === "describe" ? "v2026.12.02.2" : "6429daad9603"),
      }),
    ).toEqual({ version: "v2026.12.02.2", commit: "6429daad9603" });
  });

  it("精简 GitHub 自动生成的 Release Notes,保留手写说明", () => {
    const ghAuto = [
      "## What's Changed",
      "* Update README and deployment docs by @tonycc in https://github.com/tonycc/ferry/pull/67",
      "* 修复统一初始密码问题 by @tonycc in https://github.com/tonycc/ferry/pull/71",
      "",
      "## New Contributors",
      "* @someone made their first contribution in https://github.com/tonycc/ferry/pull/1",
      "",
      "**Full Changelog**: https://github.com/tonycc/ferry/compare/v2026.12.02.1...v2026.12.02.2",
    ].join("\n");
    expect(simplifyReleaseNotes(ghAuto)).toBe(
      "- Update README and deployment docs\n- 修复统一初始密码问题",
    );

    expect(simplifyReleaseNotes("## 更新内容\n- 支持系统更新检查\n\n- 新增升级脚本")).toBe(
      "## 更新内容\n- 支持系统更新检查\n\n- 新增升级脚本",
    );
  });
});

describe("UpdateChecker", () => {
  it("优先展示最新正式 Release 的说明和发布时间", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/releases")) {
        return jsonResponse([
          { tag_name: "v2026.12.08-rc1", draft: false, prerelease: true, body: "忽略" },
          { tag_name: "v2026.12.09", draft: true, prerelease: false, body: "草稿" },
          {
            tag_name: "v2026.12.07.1",
            draft: false,
            prerelease: false,
            published_at: "2026-12-07T08:00:00Z",
            html_url: "https://github.com/tonycc/ferry/releases/tag/v2026.12.07.1",
            body: "## 更新内容\n- 支持系统更新检查",
          },
        ]);
      }
      return jsonResponse([{ name: "v2026.12.07.1" }, { name: "v2026.12.02.2" }]);
    });

    const checker = new UpdateChecker({
      currentVersion: "v2026.12.02.2",
      currentCommit: "4f260c9123456789",
      enabled: true,
      repo: "tonycc/ferry",
      apiUrl: "https://api.github.test",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(checker.status()).toMatchObject({
      currentVersion: "v2026.12.02.2",
      currentCommit: "4f260c912345",
      imageRepo: "ghcr.io/tonycc/ferry",
      checkEnabled: true,
      status: "unchecked",
    });

    const res = await checker.check();
    expect(res).toMatchObject({
      status: "update_available",
      latestVersion: "v2026.12.07.1",
      publishedAt: "2026-12-07T08:00:00Z",
      releaseUrl: "https://github.com/tonycc/ferry/releases/tag/v2026.12.07.1",
      releaseNotes: "## 更新内容\n- 支持系统更新检查",
    });
    expect(res.checkedAt).toBeTruthy();
  });

  it("只打了新 tag 没建 Release 时仍能检测到新版本", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/releases")) {
        return jsonResponse([
          { tag_name: "v2026.12.02.1", draft: false, prerelease: false, body: "旧说明" },
        ]);
      }
      return jsonResponse([{ name: "v2026.12.07.1" }, { name: "v2026.12.02.1" }]);
    });

    const checker = new UpdateChecker({
      currentVersion: "v2026.12.02.1",
      enabled: true,
      repo: "tonycc/ferry",
      apiUrl: "https://api.github.test",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const res = await checker.check();
    expect(res).toMatchObject({
      status: "update_available",
      latestVersion: "v2026.12.07.1",
      releaseUrl: "https://github.com/tonycc/ferry/releases/tag/v2026.12.07.1",
    });
    expect(res.releaseNotes).toBeUndefined();
  });

  it("当前版本已是最新或更高时返回 up_to_date;dev 版本返回 unknown", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/releases")) return jsonResponse([]);
      return jsonResponse([{ name: "v2026.12.02.2" }]);
    });

    const upToDate = new UpdateChecker({
      currentVersion: "v2026.12.02.2",
      enabled: true,
      repo: "tonycc/ferry",
      apiUrl: "https://api.github.test",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect((await upToDate.check()).status).toBe("up_to_date");

    const devChecker = new UpdateChecker({
      currentVersion: "dev",
      enabled: true,
      repo: "tonycc/ferry",
      apiUrl: "https://api.github.test",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const devRes = await devChecker.check();
    expect(devRes.status).toBe("unknown");
    expect(devRes.latestVersion).toBe("v2026.12.02.2");
  });

  it("禁用检查时不发起任何网络请求", async () => {
    const fetchFn = vi.fn();
    const checker = new UpdateChecker({
      currentVersion: "v2026.12.02.2",
      enabled: false,
      repo: "tonycc/ferry",
      apiUrl: "https://api.github.test",
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(checker.status().status).toBe("disabled");
    expect((await checker.check({ force: true })).status).toBe("disabled");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("网络失败或触发限流时返回可读中文 error,不抛出异常", async () => {
    const netFail = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const c1 = new UpdateChecker({
      currentVersion: "v2026.12.02.2",
      enabled: true,
      repo: "tonycc/ferry",
      apiUrl: "https://api.github.test",
      fetchFn: netFail as unknown as typeof fetch,
    });
    const r1 = await c1.check();
    expect(r1.status).toBe("error");
    expect(r1.error).toContain("离线内网");

    const rateLimit = vi.fn(async () => jsonResponse({ message: "API rate limit exceeded" }, 403));
    const c2 = new UpdateChecker({
      currentVersion: "v2026.12.02.2",
      enabled: true,
      repo: "tonycc/ferry",
      apiUrl: "https://api.github.test",
      fetchFn: rateLimit as unknown as typeof fetch,
    });
    const r2 = await c2.check();
    expect(r2.status).toBe("error");
    expect(r2.error).toContain("频率限制");
  });

  it("命中缓存与并发单飞保护时只发一次请求", async () => {
    let nowMs = 1_000_000;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/releases")) return jsonResponse([]);
      return jsonResponse([{ name: "v2026.12.07.1" }]);
    });
    const checker = new UpdateChecker({
      currentVersion: "v2026.12.02.2",
      enabled: true,
      repo: "tonycc/ferry",
      apiUrl: "https://api.github.test",
      fetchFn: fetchFn as unknown as typeof fetch,
      cacheTtlMs: 60_000,
      minRefreshMs: 10_000,
      now: () => new Date(nowMs),
    });

    await Promise.all([checker.check(), checker.check()]);
    expect(fetchFn).toHaveBeenCalledTimes(2); // 一次 releases + 一次 tags

    // 缓存期内不重复请求
    nowMs += 5_000;
    await checker.check();
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // 手动刷新在冷却期内也复用缓存
    await checker.check({ force: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // 超过冷却期后手动刷新重新请求
    nowMs += 10_000;
    await checker.check({ force: true });
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });
});

describe("系统更新 HTTP 路由权限", () => {
  function setup(user: { id: string; departments: string[]; isAdmin: boolean }, allowConsole = true) {
    const adapters = createFakeAdapters();
    const store = new MemoryStore();
    const service = new PublisherService(store, new Engine(store, adapters, { maxFixAttempts: 3 }), adapters, {
      appsDomain: "apps.test",
      maxAppsPerUser: 5,
      publicUrl: "http://ferry.test",
      uploadTtlMs: 60_000,
    });
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/releases")) return jsonResponse([]);
      return jsonResponse([{ name: "v2026.12.07.1" }]);
    });
    const updates = new UpdateChecker({
      currentVersion: "v2026.12.02.2",
      enabled: true,
      repo: "tonycc/ferry",
      apiUrl: "https://api.github.test",
      fetchFn: fetchFn as unknown as typeof fetch,
      minRefreshMs: 0,
    });
    const app = buildServer(
      service,
      async (_req, channel) => {
        if (channel === "console" && !allowConsole) {
          throw new UserError("forbidden", "仅限控制台网页调用");
        }
        return user;
      },
      { maxArchiveBytes: 1024, updates, version: "v2026.12.02.2" },
    );
    app.log.level = "silent";
    return app;
  }

  it("非管理员访问 GET 和 POST 都返回 403", async () => {
    const app = setup({ id: "u1", departments: [], isAdmin: false });
    expect((await app.inject({ method: "GET", url: "/api/admin/update" })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/admin/update/check" })).statusCode).toBe(403);
  });

  it("管理员可查看状态并触发检查,个人令牌通道不能触发 POST", async () => {
    const app = setup({ id: "admin", departments: [], isAdmin: true }, true);
    const getRes = await app.inject({ method: "GET", url: "/api/admin/update" });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json()).toMatchObject({ currentVersion: "v2026.12.02.2", status: "unchecked" });

    const postRes = await app.inject({ method: "POST", url: "/api/admin/update/check" });
    expect(postRes.statusCode).toBe(200);
    expect(postRes.json()).toMatchObject({ status: "update_available", latestVersion: "v2026.12.07.1" });

    const tokenOnlyApp = setup({ id: "admin", departments: [], isAdmin: true }, false);
    expect((await tokenOnlyApp.inject({ method: "POST", url: "/api/admin/update/check" })).statusCode).toBe(403);
  });
});
