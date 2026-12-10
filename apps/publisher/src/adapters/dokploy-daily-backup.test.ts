import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DokployClient } from "./dokploy-client";
import { DokployPlatform } from "./dokploy";

/**
 * 每天定时备份(任务 2.16)的脚本:用假 Dokploy 接口拿到 Ferry 生成的脚本,在本机用 bash 真的跑一遍,
 * docker 换成假的(记下调用、按场景输出),备份目录是临时目录
 */

const FAKE_DOCKER = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$FAKE_STATE/calls"
case "$1 $2" in
  "ps -q")
    case "$*" in
      *name=^ledger-db-x1*) [ -e "$FAKE_STATE/no-db" ] || echo dbcid ;;
      *com.docker.compose.service=postgres*) [ -e "$FAKE_STATE/no-ferry-db" ] || echo pgcid ;;
    esac ;;
  "inspect -f") [ -e "$FAKE_STATE/no-ferry" ] && exit 1; echo ferry-platform ;;
  "exec dbcid") [ -e "$FAKE_STATE/dump-fails" ] && { echo "pg_dump: connection failed" >&2; exit 1; }; echo "-- ledger dump" ;;
  "exec pgcid") echo "-- ferry dump" ;;
  "exec ferryc0ntainer")
    [ -e "$FAKE_STATE/tar-fails" ] && { echo "tar: /data/archives: Cannot open" >&2; exit 2; }
    printf 'TAR'
    # GNU tar:打包时文件被改动或删掉,照样打包,退出码 1
    [ -e "$FAKE_STATE/tar-changed" ] && { echo "tar: ./a.zip: file changed as we read it" >&2; exit 1; }
    exit 0 ;;
  *) echo "unexpected docker $*" >&2; exit 2 ;;
esac
`;

let dir: string;
let root: string;
let state: string;
let platform: DokployPlatform;
let scripts: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ferry-daily-"));
  root = join(dir, "srv", "ferry-backups");
  state = join(dir, "state");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(state);
  writeFileSync(join(bin, "docker"), FAKE_DOCKER, { mode: 0o755 });
  writeFileSync(join(state, "calls"), "");
  scripts = [];
  let output = "";
  const handlers: Record<string, (input: Record<string, unknown>) => unknown> = {
    "postgres.one": () => ({ postgresId: "pg1", appName: "ledger-db-x1", databaseName: "app", databaseUser: "app", databasePassword: "pw" }),
    "schedule.create": (input) => {
      scripts.push(String(input.script));
      return { scheduleId: "s1" };
    },
    "schedule.runManually": () => {
      const run = spawnSync("bash", ["-c", scripts.at(-1)!], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_STATE: state },
      });
      output = run.stdout + run.stderr;
      return { status: run.status === 0 ? "done" : "error", deploymentId: "d1" };
    },
    "deployment.readLogs": () => output,
    "schedule.delete": () => true,
  };
  const fetchImpl: typeof fetch = async (url, init) => {
    const request = new Request(url as string, init);
    const procedure = new URL(request.url).pathname.replace(/^\/api\//, "");
    const input = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : Object.fromEntries(new URL(request.url).searchParams);
    const handler = handlers[procedure];
    if (!handler) return new Response(`no handler for ${procedure}`, { status: 404 });
    return new Response(JSON.stringify(handler(input)), { status: 200 });
  };
  const client = new DokployClient({ baseUrl: "http://dokploy.test/", apiKey: "k", fetch: fetchImpl, logError: () => {} });
  platform = new DokployPlatform(client, { isolateApps: false, backupRoot: root, pollIntervalMs: 0, sleep: async () => {} });
});

afterEach(() => {
  spawnSync("rm", ["-rf", dir]);
});

const touch = (path: string, content = "x") => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
};
const files = (path: string) => (existsSync(path) ? readdirSync(path).sort() : []);
const dockerCalls = () => readFileSync(join(state, "calls"), "utf8").trim().split("\n").filter(Boolean);
const quietly = async <T>(task: () => Promise<T>): Promise<T> => {
  const original = console.error;
  console.error = () => {};
  try {
    return await task();
  } finally {
    console.error = original;
  }
};

describe("每天的定时备份(在本机用 bash 跑生成的脚本)", () => {
  it("清理:只清 daily/ 下超过保留期的,每个目录至少留最新一份;迁移前备份和别的文件不动", async () => {
    const pre = join(root, "ledger-db-x1", "2026-10-01T03-00-00-000Z.sql.gz");
    touch(pre);
    for (const name of ["2026-11-01.sql.gz", "2026-11-20.sql.gz", "2026-12-10.sql.gz", "2026-12-09.sql.gz.tmp", "2026-12-11.sql.gz.tmp", "notes.txt"]) {
      touch(join(root, "ledger-db-x1", "daily", name));
    }
    // 下线很久的应用:不再有新备份,最后一份要留着
    touch(join(root, "old-db-y2", "daily", "2026-09-01.sql.gz"));
    touch(join(root, "_ferry-archives", "daily", "2026-11-01.tar"));
    touch(join(root, "_ferry-archives", "daily", "2026-12-10.tar"));

    const result = await platform.prepareDailyBackup({ day: "2026-12-11", beforeDay: "2026-11-27" });

    expect(result.removed).toBe(3);
    expect(result.freeBytes).toBeGreaterThan(0);
    expect(files(join(root, "ledger-db-x1", "daily"))).toEqual(["2026-12-10.sql.gz", "2026-12-11.sql.gz.tmp", "notes.txt"]);
    expect(files(join(root, "old-db-y2", "daily"))).toEqual(["2026-09-01.sql.gz"]);
    expect(files(join(root, "_ferry-archives", "daily"))).toEqual(["2026-12-10.tar"]);
    expect(existsSync(pre)).toBe(true);
  });

  it("清理:还没有任何备份时也能跑,返回剩余空间", async () => {
    const result = await platform.prepareDailyBackup({ day: "2026-12-11", beforeDay: "2026-11-27" });
    expect(result).toMatchObject({ removed: 0 });
    expect(result.freeBytes).toBeGreaterThan(0);
  });

  it("备份应用的数据库:存到 daily/<日期>.sql.gz,和迁移前备份分开;这天已经有了就不再 pg_dump", async () => {
    await platform.dailyBackupDatabase("pg1", "2026-12-11");
    const file = join(root, "ledger-db-x1", "daily", "2026-12-11.sql.gz");
    expect(gunzipSync(readFileSync(file)).toString()).toBe("-- ledger dump\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(scripts[0]).toContain("pg_dump -U app -d app");
    // 容器名的过滤条件加了引号,反斜杠留给 docker:点只匹配点
    expect(scripts[0]).toContain("docker ps -q -f 'name=^ledger-db-x1\\.'");
    expect(scripts[0]).not.toContain("pw");

    await platform.dailyBackupDatabase("pg1", "2026-12-11");
    expect(dockerCalls().filter((c) => c.startsWith("exec"))).toHaveLength(1);
    expect(files(join(root, "ledger-db-x1"))).toEqual(["daily"]);
  });

  it("备份应用的数据库:上一次还在服务器上跑时,两边各写各的临时文件", async () => {
    const running = join(root, "ledger-db-x1", "daily", "2026-12-11.sql.gz.4242.tmp");
    touch(running, "still writing");
    await platform.dailyBackupDatabase("pg1", "2026-12-11");
    expect(readFileSync(running, "utf8")).toBe("still writing");
    expect(gunzipSync(readFileSync(join(root, "ledger-db-x1", "daily", "2026-12-11.sql.gz"))).toString()).toBe("-- ledger dump\n");
  });

  it("备份应用的数据库:pg_dump 失败或找不到容器时抛错,不留下文件", async () => {
    writeFileSync(join(state, "no-db"), "");
    await expect(quietly(() => platform.dailyBackupDatabase("pg1", "2026-12-11"))).rejects.toThrow("定时备份失败");
    // 找不到容器(比如应用正在被删除)时连目录都不建
    expect(existsSync(join(root, "ledger-db-x1"))).toBe(false);
    rmSync(join(state, "no-db"));

    writeFileSync(join(state, "dump-fails"), "");
    await expect(quietly(() => platform.dailyBackupDatabase("pg1", "2026-12-11"))).rejects.toThrow("定时备份失败");
    expect(files(join(root, "ledger-db-x1", "daily"))).toEqual([]);

    await expect(platform.dailyBackupDatabase("pg1", "2026-12-11; rm -rf /")).rejects.toThrow("日期格式不对");
  });

  it("备份 Ferry 自己:按 compose 项目找数据库容器,数据库和代码包各存一份;这天已经有了就跳过", async () => {
    await platform.dailyBackupSelf({ day: "2026-12-11", container: "ferryc0ntainer", archiveDir: "/data/archives" });
    expect(gunzipSync(readFileSync(join(root, "_ferry-db", "daily", "2026-12-11.sql.gz"))).toString()).toBe("-- ferry dump\n");
    expect(readFileSync(join(root, "_ferry-archives", "daily", "2026-12-11.tar"), "utf8")).toBe("TAR");
    expect(statSync(join(root, "_ferry-db", "daily", "2026-12-11.sql.gz")).mode & 0o777).toBe(0o600);
    expect(dockerCalls()).toContain("ps -q -f label=com.docker.compose.project=ferry-platform -f label=com.docker.compose.service=postgres");
    expect(dockerCalls()).toContain("exec ferryc0ntainer tar cf - -C /data/archives .");

    await platform.dailyBackupSelf({ day: "2026-12-11", container: "ferryc0ntainer", archiveDir: "/data/archives" });
    expect(dockerCalls().filter((c) => c.startsWith("exec"))).toHaveLength(2);
  });

  it("备份 Ferry 自己:打包时有代码包正在写入(tar 退出码 1)照常保存,真正打包失败时抛错", async () => {
    writeFileSync(join(state, "tar-changed"), "");
    await platform.dailyBackupSelf({ day: "2026-12-11", container: "ferryc0ntainer", archiveDir: "/data/archives" });
    expect(readFileSync(join(root, "_ferry-archives", "daily", "2026-12-11.tar"), "utf8")).toBe("TAR");

    writeFileSync(join(state, "tar-fails"), "");
    await expect(quietly(() => platform.dailyBackupSelf({ day: "2026-12-12", container: "ferryc0ntainer", archiveDir: "/data/archives" }))).rejects.toThrow(
      "定时备份失败",
    );
    // 数据库那份已经存好,代码包没有留下半截文件,下次只重做代码包
    expect(files(join(root, "_ferry-db", "daily"))).toEqual(["2026-12-11.sql.gz", "2026-12-12.sql.gz"]);
    expect(files(join(root, "_ferry-archives", "daily"))).toEqual(["2026-12-11.tar"]);
  });

  it("备份 Ferry 自己:找不到 Ferry 的容器或数据库容器时抛错;参数不安全时不执行", async () => {
    writeFileSync(join(state, "no-ferry-db"), "");
    await expect(quietly(() => platform.dailyBackupSelf({ day: "2026-12-11", container: "ferryc0ntainer", archiveDir: "/data/archives" }))).rejects.toThrow(
      "定时备份失败",
    );
    expect(files(join(root, "_ferry-db", "daily"))).toEqual([]);

    writeFileSync(join(state, "no-ferry"), "");
    await expect(quietly(() => platform.dailyBackupSelf({ day: "2026-12-11", container: "ferryc0ntainer", archiveDir: "/data/archives" }))).rejects.toThrow(
      "定时备份失败",
    );

    const runs = scripts.length;
    await expect(platform.dailyBackupSelf({ day: "2026-12-11", container: "x; rm -rf /", archiveDir: "/data" })).rejects.toThrow("容器名不合法");
    await expect(platform.dailyBackupSelf({ day: "2026-12-11", container: "ferryc0ntainer", archiveDir: "/data/../etc" })).rejects.toThrow("代码包目录不合法");
    expect(scripts).toHaveLength(runs);
  });
});
