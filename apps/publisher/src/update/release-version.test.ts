import { describe, expect, it } from "vitest";
// @ts-expect-error 纯 ESM .mjs 构建脚本,无需独立类型声明
import { nextDailyVersion, resolveReleaseVersion } from "../../../../scripts/resolve-release-version.mjs";

describe("Publish image 版本解析脚本", () => {
  it("push 正式 v* 标签直接沿用并标记为正式发布", () => {
    expect(
      resolveReleaseVersion({
        eventName: "push",
        refName: "v2026.12.07.1",
        repository: "TonyCC/ferry",
      }),
    ).toEqual({
      version: "v2026.12.07.1",
      isRelease: true,
      image: "ghcr.io/tonycc/ferry:v2026.12.07.1",
    });

    expect(() =>
      resolveReleaseVersion({
        eventName: "push",
        refName: "v2026.12.07-rc1",
        repository: "tonycc/ferry",
      }),
    ).toThrow(/正式版本格式/);
  });

  it("workflow_dispatch release 模式留空时按当天日期自动递增(按数值非字典序)", () => {
    expect(nextDailyVersion([], "2026.12.07")).toBe("v2026.12.07.1");
    expect(nextDailyVersion(["v2026.12.07"], "2026.12.07")).toBe("v2026.12.07.1");
    expect(nextDailyVersion(["v2026.12.07.1", "v2026.12.07.2"], "2026.12.07")).toBe("v2026.12.07.3");
    expect(nextDailyVersion(["v2026.12.07.2", "v2026.12.07.9"], "2026.12.07")).toBe("v2026.12.07.10");

    expect(
      resolveReleaseVersion({
        eventName: "workflow_dispatch",
        refName: "main",
        mode: "release",
        inputVersion: "",
        existingTags: ["v2026.12.02.2", "v2026.12.07.1"],
        dateStr: "2026.12.07",
        repository: "tonycc/ferry",
      }),
    ).toEqual({
      version: "v2026.12.07.2",
      isRelease: true,
      image: "ghcr.io/tonycc/ferry:v2026.12.07.2",
    });
  });

  it("workflow_dispatch release 模式手填版本号时校验格式并拒绝重复标签", () => {
    expect(
      resolveReleaseVersion({
        eventName: "workflow_dispatch",
        refName: "main",
        mode: "release",
        inputVersion: "v2026.12.08.1",
        existingTags: ["v2026.12.07.1"],
        repository: "tonycc/ferry",
      }),
    ).toEqual({
      version: "v2026.12.08.1",
      isRelease: true,
      image: "ghcr.io/tonycc/ferry:v2026.12.08.1",
    });

    expect(() =>
      resolveReleaseVersion({
        eventName: "workflow_dispatch",
        refName: "main",
        mode: "release",
        inputVersion: "v2026.12.07.1",
        existingTags: ["v2026.12.07.1"],
        repository: "tonycc/ferry",
      }),
    ).toThrow(/已存在/);

    expect(() =>
      resolveReleaseVersion({
        eventName: "workflow_dispatch",
        refName: "main",
        mode: "release",
        inputVersion: "main",
        existingTags: [],
        repository: "tonycc/ferry",
      }),
    ).toThrow(/正式版本格式/);
  });

  it("workflow_dispatch test 模式产出分支名试验镜像,不创建 Release", () => {
    expect(
      resolveReleaseVersion({
        eventName: "workflow_dispatch",
        refName: "feat/demo-test",
        mode: "test",
        repository: "tonycc/ferry",
      }),
    ).toEqual({
      version: "feat-demo-test",
      isRelease: false,
      image: "ghcr.io/tonycc/ferry:feat-demo-test",
    });
  });
});
