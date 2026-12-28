import { describe, expect, it } from "vitest";
import { FakePlatform } from "../adapters/fake";
import { DockerCleanup } from "./cleanup";

function setup() {
  const platform = new FakePlatform();
  const jobs: [string, string | undefined][] = [];
  let now = new Date("2026-12-28T10:00:00+08:00");
  const cleanup = new DockerCleanup({
    platform,
    alerts: { jobStatus: async (job, error) => void jobs.push([job, error]) },
    log: { info: () => {} },
    now: () => now,
  });
  const at = (time: string) => {
    now = new Date(time);
    return cleanup.tick();
  };
  const cleaned = () => platform.calls.filter((c) => c === "cleanupDocker").length;
  return { platform, jobs, at, cleaned };
}

describe("接管每晚的 Docker 清理(任务 5.3)", () => {
  it("启动后马上关掉 Dokploy 的清理;白天不清理,北京时间 4 点清理一次", async () => {
    const { platform, at, cleaned } = setup();
    await at("2026-12-28T10:00:00+08:00");
    expect(platform.platformCleanup).toBe(false);
    expect(cleaned()).toBe(0);
    await at("2026-12-29T04:10:00+08:00");
    await at("2026-12-29T04:40:00+08:00");
    await at("2026-12-29T05:10:00+08:00");
    expect(cleaned()).toBe(1);
    await at("2026-12-30T04:10:00+08:00");
    expect(cleaned()).toBe(2);
  });

  it("清理失败时报给告警,第二天恢复", async () => {
    const { platform, jobs, at } = setup();
    platform.failCleanup = true;
    await at("2026-12-29T04:10:00+08:00");
    expect(jobs.at(-1)?.[1]).toContain("清理失败");
    platform.failCleanup = false;
    await at("2026-12-30T04:10:00+08:00");
    expect(jobs.at(-1)).toEqual(["每晚的 Docker 清理", undefined]);
  });
});
