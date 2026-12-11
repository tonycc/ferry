import { describe, expect, it } from "vitest";
import { manifestSchema } from "@ferry/manifest";
import { createFakeAdapters } from "../adapters/fake";
import { AnalyticsService } from "../analytics/service";
import { UserError } from "../errors";
import { PublisherService } from "../service";
import { Engine } from "../workflow/engine";
import { MemoryStore } from "../workflow/store";
import { buildServer } from "./server";

const manifest = manifestSchema.parse({ name: "ledger", template: "node-postgres" });
const NOW = new Date("2026-12-11T04:00:00Z");

async function setup(user: { id: string; isAdmin: boolean }, allowConsole = true) {
  const adapters = createFakeAdapters();
  const store = new MemoryStore();
  const service = new PublisherService(store, new Engine(store, adapters, { maxFixAttempts: 3 }), adapters, {
    appsDomain: "apps.test",
    maxAppsPerUser: 5,
    publicUrl: "http://ferry.test",
    uploadTtlMs: 60_000,
  });
  await store.createApp({
    name: "ledger",
    ownerId: "alice",
    visibility: "self",
    host: "ledger.apps.test",
    platform: {},
    liveVersion: "v2",
    createdAt: new Date("2026-12-01T02:00:00Z"),
  });
  await store.saveRelease({
    id: "00000000-0000-4000-8000-000000000001",
    kind: "publish",
    appName: "ledger",
    ownerId: "alice",
    version: "v1",
    manifest,
    state: "FAILED_FIXABLE",
    error: { stage: "BUILDING", type: "build_failed", message: "构建失败(按模板 Dockerfile 构建镜像时出错)", logs: "error TS2339", hint: "看 logs" },
    history: [
      { state: "PENDING", at: new Date("2026-12-10T02:00:00Z") },
      { state: "BUILDING", at: new Date("2026-12-10T02:00:10Z") },
      { state: "FAILED_FIXABLE", at: new Date("2026-12-10T02:01:40Z") },
    ],
    createdAt: new Date("2026-12-10T02:00:00Z"),
  });
  await store.saveRelease({
    id: "00000000-0000-4000-8000-000000000002",
    kind: "publish",
    appName: "ledger",
    ownerId: "alice",
    version: "v2",
    manifest,
    state: "LIVE",
    history: [
      { state: "PENDING", at: new Date("2026-12-10T03:00:00Z") },
      { state: "LIVE", at: new Date("2026-12-10T03:02:00Z") },
    ],
    createdAt: new Date("2026-12-10T03:00:00Z"),
  });
  const app = buildServer(
    service,
    async (_req, channel) => {
      if (channel === "console" && !allowConsole) throw new UserError("forbidden", "仅限控制台网页调用");
      return { ...user, departments: [] };
    },
    { maxArchiveBytes: 1024, analytics: new AnalyticsService(store, adapters.directory, () => NOW) },
  );
  app.log.level = "silent";
  return app;
}

describe("运营分析接口", () => {
  it("只给平台管理员", async () => {
    const app = await setup({ id: "alice", isAdmin: false });
    for (const url of [
      "/api/admin/analytics",
      "/api/admin/analytics/failures",
      "/api/admin/analytics/releases/00000000-0000-4000-8000-000000000001",
    ]) {
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(403);
    }
  });

  it("个人令牌(agent)不能调用:能看到所有人的发布和日志", async () => {
    const app = await setup({ id: "admin", isAdmin: true }, false);
    expect((await app.inject({ method: "GET", url: "/api/admin/analytics" })).statusCode).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/admin/analytics/releases/00000000-0000-4000-8000-000000000001" })).statusCode,
    ).toBe(403);
  });

  it("默认看最近 30 天,按周", async () => {
    const app = await setup({ id: "admin", isAdmin: true });
    const res = await app.inject({ method: "GET", url: "/api/admin/analytics" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect([body.from, body.to, body.grain]).toEqual(["2026-11-12", "2026-12-11", "week"]);
    expect(body.metrics.success).toEqual({ rate: 0, ok: 0, total: 1 });
    expect(body.metrics.fix).toEqual({ rate: 1, fixed: 1, total: 1 });
    expect(body.apps).toEqual(["ledger"]);
    expect(body.activeIncomplete).toBe(false);
  });

  it("从失败原因下钻到发布和日志", async () => {
    const app = await setup({ id: "admin", isAdmin: true });
    const list = (await app.inject({ method: "GET", url: "/api/admin/analytics/failures?reason=build_failed:image" })).json();
    expect(list.total).toBe(1);
    expect(list.items[0]).toMatchObject({ app: "ledger", attempt: 1, outcome: { kind: "fixed", attempt: 2 }, stageLabel: "构建" });
    const detail = (await app.inject({ method: "GET", url: `/api/admin/analytics/releases/${list.items[0].releaseId}` })).json();
    expect(detail.error).toMatchObject({ logs: "error TS2339", hint: "看 logs", reasonLabel: "构建镜像失败" });
    expect(detail.history).toHaveLength(3);
  });

  it("日期不对时说明原因", async () => {
    const app = await setup({ id: "admin", isAdmin: true });
    expect((await app.inject({ method: "GET", url: "/api/admin/analytics?from=2026-12-10&to=2026-12-01" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/admin/analytics?from=2024-01-01&to=2026-12-01" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/admin/analytics?from=2026-02-30" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/admin/analytics/releases/missing" })).statusCode).toBe(404);
  });
});
