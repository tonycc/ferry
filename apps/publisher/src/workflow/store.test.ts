import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseManifest } from "@ferry/manifest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { storeCases, type StoreCase } from "../test/stores";
import { TERMINAL_STATES } from "./states";
import type { AppRecord, ReleaseRecord, UploadTicket } from "./store";

const parsed = parseManifest("name: ledger\ntemplate: node-postgres\ndatabase: postgres\nmigrate: npm run migrate\n");
if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
const manifest = parsed.manifest;

/** 时间取整到毫秒:PostgreSQL 精度是微秒,JS 是毫秒,整毫秒的值两边一致 */
const at = (iso: string) => new Date(iso);

function newApp(overrides: Partial<AppRecord> = {}): AppRecord {
  return {
    name: "ledger",
    ownerId: "dingtalk:alice",
    visibility: "self",
    host: "ledger.apps.test",
    platform: {},
    createdAt: at("2026-11-16T08:00:00.000Z"),
    ...overrides,
  };
}

function newRelease(overrides: Partial<ReleaseRecord> = {}): ReleaseRecord {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    kind: "publish",
    appName: "ledger",
    ownerId: "dingtalk:alice",
    version: "v1",
    manifest,
    state: "PENDING",
    history: [{ state: "PENDING", at: at("2026-11-16T08:00:01.000Z") }],
    createdAt: at("2026-11-16T08:00:01.000Z"),
    ...overrides,
  };
}

let storeCase: StoreCase;

describe.each(storeCases("ferry_test_store"))("存储契约:$name", (c) => {
  beforeAll(() => c.init());
  beforeEach(async () => {
    storeCase = c;
    await c.reset();
  });
  afterAll(() => c.close());

  describe("运营分析读发布记录", () => {
    it("按应用、创建先后列出全部发布,只有统计要用的字段", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      await store.createApp(newApp({ name: "atlas", host: "atlas.apps.test" }));
      const failed = newRelease({
        id: "00000000-0000-4000-8000-000000000002",
        state: "FAILED_FIXABLE",
        error: { stage: "BUILDING", type: "build_failed", message: "构建失败", logs: "很长的日志", hint: "修复提示" },
        history: [
          { state: "PENDING", at: at("2026-11-16T08:00:01.000Z") },
          { state: "FAILED_FIXABLE", at: at("2026-11-16T08:02:00.000Z") },
        ],
      });
      const later = newRelease({
        id: "00000000-0000-4000-8000-000000000003",
        version: "v2",
        state: "LIVE",
        createdAt: at("2026-11-16T09:00:00.000Z"),
        history: [{ state: "LIVE", at: at("2026-11-16T09:03:00.000Z") }],
      });
      const other = newRelease({ id: "00000000-0000-4000-8000-000000000004", appName: "atlas", kind: "rollback", state: "LIVE" });
      for (const r of [later, other, failed]) await store.saveRelease(r);

      const facts = await store.listReleaseFacts(at("2026-01-01T00:00:00.000Z"), 20);
      expect(facts.map((f) => [f.appName, f.version])).toEqual([
        ["atlas", "v1"],
        ["ledger", "v1"],
        ["ledger", "v2"],
      ]);
      expect(facts[1]).toEqual({
        id: failed.id,
        kind: "publish",
        appName: "ledger",
        ownerId: "dingtalk:alice",
        version: "v1",
        state: "FAILED_FIXABLE",
        error: { stage: "BUILDING", type: "build_failed", message: "构建失败" },
        history: failed.history,
        createdAt: failed.createdAt,
      });
      expect(facts[0]!.kind).toBe("rollback");
      expect(facts[2]!.error).toBeUndefined();

      // 只要 since 以后的,加上每个应用之前最近 lookback 次发布(不含回滚)
      const later2 = newRelease({ id: "00000000-0000-4000-8000-000000000005", version: "v3", state: "LIVE", createdAt: at("2026-11-17T09:00:00.000Z") });
      await store.saveRelease(later2);
      const bounded = await store.listReleaseFacts(at("2026-11-17T00:00:00.000Z"), 1);
      expect(bounded.map((f) => [f.appName, f.version])).toEqual([
        ["ledger", "v2"],
        ["ledger", "v3"],
      ]);
    });
  });

  describe("应用", () => {
    it("可选字段为空时原样读回,不存在的应用返回 undefined", async () => {
      const store = storeCase.create();
      const app = newApp();
      expect(await store.createApp(app)).toBe(true);
      const read = await store.getApp("ledger");
      expect(read).toEqual(app);
      expect(read?.liveVersion).toBeUndefined();
      expect(read?.disabled).toBeUndefined();
      expect(await store.getApp("missing")).toBeUndefined();
      expect(await store.getAppByHost("ledger.apps.test")).toEqual(app);
    });

    it("部署信息和停用状态写入后原样读回", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      const updated = newApp({
        visibility: "department",
        platform: { projectId: "proj_1", appId: "app_2", databaseId: "db_3", domainAttached: true },
        liveVersion: "v1",
      });
      await store.saveApp(updated);
      // 下线时间也随部署信息一起保存
      updated.unpublishedAt = at("2026-11-16T08:30:00.000Z");
      await store.saveApp(updated);
      const disabled = { by: "dingtalk:admin", at: at("2026-11-16T09:00:00.000Z"), reason: "存放了客户隐私数据" };
      await store.setAppDisabled("ledger", disabled);

      const read = await store.getApp("ledger");
      expect(read).toEqual({ ...updated, disabled });
      expect(read?.disabled?.at).toBeInstanceOf(Date);

      await store.setAppDisabled("ledger", undefined);
      expect((await store.getApp("ledger"))?.disabled).toBeUndefined();
    });

    it("应用名已被占用或域名冲突时不覆盖(域名不区分大小写)", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      expect(await store.createApp(newApp({ ownerId: "dingtalk:bob" }))).toBe(false);
      expect(await store.createApp(newApp({ name: "other", host: "LEDGER.APPS.TEST" }))).toBe(false);
      expect((await store.getApp("ledger"))?.ownerId).toBe("dingtalk:alice");
      expect((await store.getAppByHost("LEDGER.APPS.TEST"))?.name).toBe("ledger");
    });

    it("用旧数据保存部署信息时,不会冲掉期间写入的停用状态或已锁定的可见范围", async () => {
      const store = storeCase.create();
      await store.createApp(newApp({ visibility: "company" }));
      const stale = (await store.getApp("ledger"))!;
      await store.setAppDisabled("ledger", { by: "dingtalk:admin", at: at("2026-11-16T09:00:00.000Z") });
      await store.setAppVisibility("ledger", "self", true);

      stale.liveVersion = "v1";
      await store.saveApp(stale);

      const read = await store.getApp("ledger");
      expect(read?.liveVersion).toBe("v1");
      expect(read?.disabled?.by).toBe("dingtalk:admin");
      expect(read?.visibility).toBe("self");
      expect(read?.visibilityPinned).toBe(true);
    });

    it("关闭发钉钉通知:用旧数据保存部署信息时不会冲掉;能恢复", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      const stale = (await store.getApp("ledger"))!;
      expect(stale.notifyOff).toBeUndefined();
      await store.setAppNotifyOff("ledger", true);
      stale.liveVersion = "v1";
      await store.saveApp(stale);
      expect(await store.getApp("ledger")).toMatchObject({ liveVersion: "v1", notifyOff: true });
      await store.setAppNotifyOff("ledger", false);
      expect((await store.getApp("ledger"))?.notifyOff).toBeUndefined();
      await expect(store.setAppNotifyOff("ghost", true)).rejects.toThrow("不存在");
    });

    it("指定范围的名单:原样读回;改回三档不传名单时保留;用旧数据保存部署信息时不会冲掉", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      const stale = (await store.getApp("ledger"))!;
      const audience = { departments: [{ id: "dingtalk:sales", includeSub: true }], users: ["dingtalk:bob"] };
      await store.setAppVisibility("ledger", "custom", true, audience);
      expect((await store.getApp("ledger"))?.audience).toEqual(audience);

      stale.liveVersion = "v1";
      await store.saveApp(stale);
      let read = await store.getApp("ledger");
      expect(read?.visibility).toBe("custom");
      expect(read?.audience).toEqual(audience);

      await store.setAppVisibility("ledger", "self", true);
      read = await store.getApp("ledger");
      expect(read?.visibility).toBe("self");
      expect(read?.audience).toEqual(audience);
    });

    it("读出的是副本:改了不保存,存储里的数据不变", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      const read = (await store.getApp("ledger"))!;
      read.platform.appId = "changed";
      expect((await store.getApp("ledger"))?.platform).toEqual({});
    });

    it("按负责人列出应用", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      await store.createApp(newApp({ name: "crm", host: "crm.apps.test", ownerId: "dingtalk:bob" }));
      expect((await store.listAppsByOwner("dingtalk:alice")).map((a) => a.name)).toEqual(["ledger"]);
      expect((await store.listApps()).map((a) => a.name).sort()).toEqual(["crm", "ledger"]);
    });
  });

  describe("发布单", () => {
    it("可选字段为空和有值时都原样读回,历史里的时间是 Date", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      // 发布单类型在创建时确定,之后不变
      const release = newRelease({ kind: "rollback" });
      await store.saveRelease(release);
      expect(await store.getRelease(release.id)).toEqual(release);

      const done = newRelease({
        kind: "rollback",
        state: "FAILED_FIXABLE",
        backupId: "backup_1",
        error: { stage: "BUILDING", type: "build_failed", message: "构建失败", logs: "npm ERR!", hint: "修复后重新发布" },
        url: "https://ledger.apps.test",
        history: [...release.history, { state: "FAILED_FIXABLE", at: at("2026-11-16T08:01:00.000Z") }],
      });
      await store.saveRelease(done);
      const read = await store.getRelease(release.id);
      expect(read).toEqual(done);
      expect(read?.history[1]?.at).toBeInstanceOf(Date);
      expect(await store.getRelease("00000000-0000-4000-8000-000000000099")).toBeUndefined();
    });

    it("创建时间相同时,按写入顺序列出;listReleaseSummaries 按从新到旧分页并剥离 error.logs", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      const ids = [3, 1, 2].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
      for (const id of ids) {
        await store.saveRelease(
          newRelease({
            id,
            state: "FAILED_FIXABLE",
            error: { stage: "BUILDING", type: "build_failed", message: "构建失败", logs: "huge-log-output", hint: "修" },
          }),
        );
      }
      expect((await store.listReleases("ledger")).map((r) => r.id)).toEqual(ids);

      const top2 = await store.listReleaseSummaries("ledger", 2);
      expect(top2.map((r) => r.id)).toEqual([ids[2], ids[1]]);
      expect(top2[0]?.error).toEqual({ stage: "BUILDING", type: "build_failed", message: "构建失败", hint: "修" });
      expect(top2[0]?.error?.logs).toBeUndefined();
      expect(await store.listReleaseSummaries("ledger", Number.NaN)).toEqual([]);
      expect(await store.listReleaseSummaries("ledger", 0)).toEqual([]);
      expect((await store.listReleaseSummaries("ledger", 1.9)).map((r) => r.id)).toEqual([ids[2]]);
      // 按单条 ID 查询时完整的构建日志仍在
      expect((await store.getRelease(ids[2]!))?.error?.logs).toBe("huge-log-output");

      // 乱序 createdAt 写入时,MemoryStore 与 PostgresStore 均严格按 (createdAt, seq) 排列
      await store.createApp(newApp({ name: "out-of-order", host: "ooo.apps.test" }));
      const laterId = "00000000-0000-4000-8000-000000000091";
      const earlierId = "00000000-0000-4000-8000-000000000092";
      await store.saveRelease(newRelease({ id: laterId, appName: "out-of-order", state: "LIVE", createdAt: at("2026-11-16T08:10:00.000Z") }));
      await store.saveRelease(newRelease({ id: earlierId, appName: "out-of-order", state: "LIVE", createdAt: at("2026-11-16T08:02:00.000Z") }));
      expect((await store.listReleases("out-of-order")).map((r) => r.id)).toEqual([earlierId, laterId]);
      expect((await store.listReleaseSummaries("out-of-order")).map((r) => r.id)).toEqual([laterId, earlierId]);
    });

    it("同一应用不能同时有两个未结束的发布单;结束后可以新建,不同应用互不影响", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      await store.createApp(newApp({ name: "crm", host: "crm.apps.test" }));

      const first = newRelease({ id: "00000000-0000-4000-8000-000000000011", state: "BUILDING" });
      await store.saveRelease(first);
      await expect(
        store.saveRelease(newRelease({ id: "00000000-0000-4000-8000-000000000012", state: "PENDING" })),
      ).rejects.toThrow();
      // 不同应用可以同时有未结束的发布单
      await store.saveRelease(
        newRelease({ id: "00000000-0000-4000-8000-000000000013", appName: "crm", state: "PENDING" }),
      );
      // 原发布单结束后,同一应用可以写入新的未结束发布单
      await store.saveRelease({ ...first, state: "LIVE" });
      await store.saveRelease(newRelease({ id: "00000000-0000-4000-8000-000000000014", state: "PENDING" }));
      expect((await store.listReleases("ledger")).map((r) => r.state)).toEqual(["LIVE", "PENDING"]);
    });

    it("getActiveHealthchecks:放行线上 LIVE 与进行中发布单的路径,忽略失败或已回滚的记录", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      expect(await store.getActiveHealthchecks("ledger")).toEqual([]);
      await store.saveRelease(
        newRelease({
          id: "00000000-0000-4000-8000-000000000021",
          state: "LIVE",
          manifest: { ...manifest, healthcheck: "/ready-v1" },
        }),
      );
      // 失败或自动回滚的发布单改了 healthcheck,不能把线上 v1 的健康检查污染掉
      await store.saveRelease(
        newRelease({
          id: "00000000-0000-4000-8000-000000000022",
          state: "ROLLED_BACK",
          manifest: { ...manifest, healthcheck: "/broken-v2" },
        }),
      );
      expect(await store.getActiveHealthchecks("ledger")).toEqual(["/ready-v1"]);

      // 新版本正在 VERIFYING 时,新旧路径都可验证;新版本变为 LIVE 后只认最新 LIVE
      const verifying = newRelease({
        id: "00000000-0000-4000-8000-000000000023",
        state: "VERIFYING",
        manifest: { ...manifest, healthcheck: "/healthz-v3" },
      });
      await store.saveRelease(verifying);
      expect(new Set(await store.getActiveHealthchecks("ledger"))).toEqual(new Set(["/healthz-v3", "/ready-v1"]));

      await store.saveRelease({ ...verifying, state: "LIVE" });
      expect(await store.getActiveHealthchecks("ledger")).toEqual(["/healthz-v3"]);
    });

    it("并发配额与发布互斥:prepareAppSlot、startRelease、markAppUnpublished 原子串行", async () => {
      const store = storeCase.create();
      // 8 个不同应用并发抢占同一负责人的 3 个在线名额,精确只有 3 个成功
      const slots = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          store.prepareAppSlot(newApp({ name: `app-${i}`, host: `app-${i}.apps.test` }), 3),
        ),
      );
      expect(slots.filter((s) => s.ok)).toHaveLength(3);
      expect(slots.filter((s) => !s.ok && s.reason === "quota_exceeded")).toHaveLength(5);
      expect(await store.listAppsByOwner("dingtalk:alice")).toHaveLength(3);

      // 同一应用并发发起 5 次发布,精确只有 1 次进入 PENDING,其余全部返回 in_progress
      const [firstApp] = await store.listAppsByOwner("dingtalk:alice");
      const starts = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          store.startRelease(
            newRelease({
              id: `00000000-0000-4000-8000-00000000010${i}`,
              appName: firstApp!.name,
              version: `v${i}`,
            }),
            { maxActiveByOwner: 3 },
          ),
        ),
      );
      expect(starts.filter((r) => r.ok)).toHaveLength(1);
      expect(starts.filter((r) => !r.ok && r.reason === "in_progress")).toHaveLength(4);

      // 发布未结束时不能下线
      const blockedUnpublish = await store.markAppUnpublished(firstApp!.name, "dingtalk:alice", at("2026-11-16T09:00:00.000Z"));
      expect(blockedUnpublish).toEqual({ ok: false, reason: "in_progress" });

      // 发布结束后下线释放 1 个名额;再建 1 个新应用把 3 个名额占满后,尝试恢复已下线应用会被配额拦截
      const activeRelease = (await store.listReleases(firstApp!.name))[0]!;
      await store.saveRelease({ ...activeRelease, state: "LIVE" });
      const marked = await store.markAppUnpublished(firstApp!.name, "dingtalk:alice", at("2026-11-16T09:05:00.000Z"));
      expect(marked.ok).toBe(true);
      const extra = await store.prepareAppSlot(newApp({ name: "app-extra", host: "app-extra.apps.test" }), 3);
      expect(extra.ok).toBe(true);
      const reviveOverQuota = await store.startRelease(
        newRelease({ id: "00000000-0000-4000-8000-000000000199", appName: firstApp!.name, version: "v-revive" }),
        { maxActiveByOwner: 3 },
      );
      expect(reviveOverQuota).toEqual({ ok: false, reason: "quota_exceeded" });
    });
  });

  describe("应用密钥", () => {
    const secret = (name: string, ciphertext: string, updatedAt = at("2026-11-20T08:00:00.000Z")) => ({
      appName: "ledger",
      name,
      ciphertext,
      updatedAt,
      updatedBy: "dingtalk:alice",
    });

    it("按名称排序列出;同名再保存是替换;删除返回是否删掉了", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      await store.createApp(newApp({ name: "other", host: "other.apps.test" }));
      await store.saveSecret(secret("ZETA", "c1"), 50);
      await store.saveSecret(secret("ALPHA", "c2"), 50);
      await store.saveSecret({ ...secret("ALPHA", "c3"), appName: "other" }, 50);
      expect((await store.listSecrets("ledger")).map((s) => s.name)).toEqual(["ALPHA", "ZETA"]);
      expect(await store.listSecrets("ledger")).toEqual([secret("ALPHA", "c2"), secret("ZETA", "c1")]);

      await store.saveSecret(secret("ALPHA", "c4", at("2026-11-20T09:00:00.000Z")), 50);
      expect((await store.listSecrets("ledger"))[0]).toEqual(secret("ALPHA", "c4", at("2026-11-20T09:00:00.000Z")));

      expect(await store.deleteSecret("ledger", "ALPHA")).toBe(true);
      expect(await store.deleteSecret("ledger", "ALPHA")).toBe(false);
      expect((await store.listSecrets("ledger")).map((s) => s.name)).toEqual(["ZETA"]);
      // 别的应用的同名密钥不受影响
      expect((await store.listSecrets("other")).map((s) => s.ciphertext)).toEqual(["c3"]);
    });

    it("数量上限:超出时不写入;替换已有的不算新增;并发新增也不会超出", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      expect(await store.saveSecret(secret("A", "c"), 2)).toBe(true);
      expect(await store.saveSecret(secret("B", "c"), 2)).toBe(true);
      expect(await store.saveSecret(secret("C", "c"), 2)).toBe(false);
      expect(await store.saveSecret(secret("A", "c2"), 2)).toBe(true);
      expect((await store.listSecrets("ledger")).map((s) => s.ciphertext)).toEqual(["c2", "c"]);

      await store.createApp(newApp({ name: "race", host: "race.apps.test" }));
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => store.saveSecret({ ...secret(`K${i}`, "c"), appName: "race" }, 3)),
      );
      expect(results.filter(Boolean)).toHaveLength(3);
      expect(await store.listSecrets("race")).toHaveLength(3);
    });

    it("应用不存在时不能保存;删除应用时一起删掉", async () => {
      const store = storeCase.create();
      await expect(store.saveSecret(secret("KEY", "c"), 50)).rejects.toThrow();
      await store.createApp(newApp());
      await store.saveSecret(secret("KEY", "c"), 50);
      await store.deleteApp("ledger");
      expect(await store.listSecrets("ledger")).toEqual([]);
    });
  });

  describe("上传凭据", () => {
    it("按令牌哈希和按版本都能查到,收到代码包后记录时间", async () => {
      const store = storeCase.create();
      await store.createApp(newApp());
      const ticket: UploadTicket = {
        tokenHash: "a".repeat(64),
        appName: "ledger",
        ownerId: "dingtalk:alice",
        version: "v1",
        expiresAt: at("2026-11-16T08:15:00.000Z"),
      };
      await store.saveUpload(ticket);
      expect(await store.getUploadByTokenHash(ticket.tokenHash)).toEqual(ticket);
      expect((await store.getUpload("ledger", "v1"))?.receivedAt).toBeUndefined();

      const received = { ...ticket, receivedAt: at("2026-11-16T08:05:00.000Z") };
      await store.saveUpload(received);
      expect(await store.getUpload("ledger", "v1")).toEqual(received);
      expect(await store.getUpload("ledger", "v2")).toBeUndefined();

      // 清理过期且未上传的凭据:已上传过代码包的(哪怕上传地址本身已过 15 分钟)和未过期的凭据都保留
      await store.saveUpload({
        tokenHash: "b".repeat(64),
        appName: "ledger",
        ownerId: "dingtalk:alice",
        version: "v-expired-unused",
        expiresAt: at("2026-11-16T08:10:00.000Z"),
      });
      await store.saveUpload({
        tokenHash: "c".repeat(64),
        appName: "ledger",
        ownerId: "dingtalk:alice",
        version: "v-fresh-unused",
        expiresAt: at("2026-11-16T08:30:00.000Z"),
      });
      expect(await store.deleteExpiredUploads(at("2026-11-16T08:20:00.000Z"))).toBe(1);
      expect(await store.getUpload("ledger", "v-expired-unused")).toBeUndefined();
      expect(await store.getUpload("ledger", "v-fresh-unused")).toBeDefined();
      expect(await store.getUpload("ledger", "v1")).toBeDefined();
    });
  });
});

describe("数据库唯一部分索引终态集合一致性", () => {
  it("schema.ts 与 0014 迁移里的 NOT IN 终态列表和 TERMINAL_STATES 完全一致", async () => {
    const schemaText = await readFile(fileURLToPath(new URL("../db/schema.ts", import.meta.url)), "utf8");
    const migrationText = await readFile(
      fileURLToPath(new URL("../../drizzle/0014_active_release_unique.sql", import.meta.url)),
      "utf8",
    );
    for (const source of [schemaText, migrationText]) {
      const match = source.match(/NOT IN \(([^)]+)\)/);
      expect(match).toBeTruthy();
      const states = match![1]!.split(",").map((s) => s.trim().replace(/^'|'$/g, ""));
      expect(new Set(states)).toEqual(new Set(TERMINAL_STATES));
    }
  });
});
