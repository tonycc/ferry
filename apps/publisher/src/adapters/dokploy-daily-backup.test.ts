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
  "inspect -f") [[ "$*" == *.Image* ]] && { echo sha256:dokploy; exit 0; }; [ -e "$FAKE_STATE/no-ferry" ] && exit 1; echo ferry-platform ;;
  "exec dbcid") [ -e "$FAKE_STATE/dump-fails" ] && { echo "pg_dump: connection failed" >&2; exit 1; }; echo "-- ledger dump" ;;
  "exec pgcid") echo "-- ferry dump" ;;
  "exec ferryc0ntainer")
    [ -e "$FAKE_STATE/tar-fails" ] && { echo "tar: /data/archives: Cannot open" >&2; exit 2; }
    printf 'TAR'
    # GNU tar:打包时文件被改动或删掉,照样打包,退出码 1
    [ -e "$FAKE_STATE/tar-changed" ] && { echo "tar: ./a.zip: file changed as we read it" >&2; exit 1; }
    exit 0 ;;
  # 应用文件(任务 5.11):卷是 $FAKE_STATE/vol-<应用名>,一次性容器里的脚本直接在本机跑
  "volume inspect") [ -d "$FAKE_STATE/vol-\${3#ferry-files-}" ] ;;
  "volume rm") rm -r "$FAKE_STATE/vol-\${3#ferry-files-}" ;;
  "volume ls") ls "$FAKE_STATE" | sed -n 's/^vol-/ferry-files-/p'; echo other-volume ;;
  "run --rm")
    script=$(cat); vol=none
    while [ "$1" != -s ]; do
      if [[ "$1" =~ ^ferry-files-([a-z0-9-]+):/ferry-files:ro$ ]]; then vol="$FAKE_STATE/vol-\${BASH_REMATCH[1]}"; fi
      if [[ "$1" =~ ^ferry-files-([a-z0-9-]+):/ferry-files/ ]]; then
        vol="$FAKE_STATE/all"; mkdir -p "$vol"; ln -sfn "$FAKE_STATE/vol-\${BASH_REMATCH[1]}/" "$vol/ferry-files-\${BASH_REMATCH[1]}"
      fi
      shift
    done
    shift
    bash -c "\${script//\\/ferry-files/$vol}" "\${@}" ;;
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

// 脚本在 Dokploy 的容器(Debian)里执行,用的是 GNU 工具和 rsync;Mac 自带的参数不一样,只在 Linux(CI)上跑
describe.skipIf(process.platform !== "linux")("应用文件目录的备份和统计(在本机用 bash 跑生成的脚本)", () => {
  const volume = (app: string) => join(state, `vol-${app}`);
  const backups = (app: string) => join(root, "_app-files", app);

  it("每天的快照:每份都完整,没变的文件和上一份共用,只有新增的占空间;/data/tmp 不备份;这天已经有了就跳过", async () => {
    touch(join(volume("ledger"), "files", "a.pdf"), "aaa");
    touch(join(volume("ledger"), "tmp", "half"), "uploading");
    await platform.dailyBackupFiles("ledger", "2026-12-10");
    touch(join(volume("ledger"), "files", "b.pdf"), "bbb");
    await platform.dailyBackupFiles("ledger", "2026-12-11");

    const day = (d: string) => join(backups("ledger"), "daily", d);
    expect(files(join(day("2026-12-10"), "files"))).toEqual(["a.pdf"]);
    expect(files(join(day("2026-12-11"), "files"))).toEqual(["a.pdf", "b.pdf"]);
    expect(files(day("2026-12-11"))).toEqual(["files"]);
    expect(statSync(join(day("2026-12-11"), "files", "a.pdf")).ino).toBe(statSync(join(day("2026-12-10"), "files", "a.pdf")).ino);
    expect(statSync(backups("ledger")).mode & 0o777).toBe(0o700);

    // 应用删了文件,以前的快照里还在
    rmSync(join(volume("ledger"), "files", "a.pdf"));
    await platform.dailyBackupFiles("ledger", "2026-12-11");
    await platform.dailyBackupFiles("ledger", "2026-12-12");
    expect(files(join(day("2026-12-11"), "files"))).toEqual(["a.pdf", "b.pdf"]);
    expect(files(join(day("2026-12-12"), "files"))).toEqual(["b.pdf"]);
  });

  it("还没有目录的应用什么都不做;名称和日期不安全时不执行", async () => {
    await platform.dailyBackupFiles("static-site", "2026-12-11");
    expect(existsSync(backups("static-site"))).toBe(false);
    const runs = scripts.length;
    await expect(platform.dailyBackupFiles("x; rm -rf /", "2026-12-11")).rejects.toThrow("应用名不合法");
    await expect(platform.dailyBackupFiles("ledger", "../..")).rejects.toThrow("日期格式不对");
    await expect(platform.deleteAppFiles("..")).rejects.toThrow("应用名不合法");
    expect(scripts).toHaveLength(runs);
  });

  it("迁移前备份:数据库和文件各一份,时间相同;各自只留最近几份,和每天的共用没变的文件", async () => {
    touch(join(volume("ledger"), "files", "a.pdf"), "aaa");
    await platform.dailyBackupFiles("ledger", "2026-12-11");
    const made: string[] = [];
    for (let i = 0; i < 6; i++) {
      made.push((await platform.backupDatabase("pg1", "ledger")).split("/").pop()!.replace(".sql.gz", ""));
      await new Promise((r) => setTimeout(r, 2));
    }
    const kept = made.slice(1);
    expect(files(join(root, "ledger-db-x1"))).toEqual(kept.map((s) => `${s}.sql.gz`));
    expect(files(backups("ledger"))).toEqual([...kept, "daily"]);
    expect(statSync(join(backups("ledger"), kept[4]!, "files", "a.pdf")).ino).toBe(
      statSync(join(backups("ledger"), "daily", "2026-12-11", "files", "a.pdf")).ino,
    );
  });

  it("清理:超过保留期的快照整个目录删掉,至少留最新一份;半截的也删掉", async () => {
    for (const [app, name] of [["ledger", "2026-11-01"], ["ledger", "2026-12-10"], ["ledger", "2026-12-09.77.tmp"], ["ledger", "2026-12-11.88.tmp"], ["old", "2026-09-01"]] as const) {
      touch(join(backups(app), "daily", name, "files", "a.pdf"));
    }
    touch(join(backups("ledger"), "2026-10-01T03-00-00-000Z", "files", "a.pdf"));
    expect((await platform.prepareDailyBackup({ day: "2026-12-11", beforeDay: "2026-11-27" })).removed).toBe(1);
    expect(files(join(backups("ledger"), "daily"))).toEqual(["2026-12-10", "2026-12-11.88.tmp"]);
    expect(files(join(backups("old"), "daily"))).toEqual(["2026-09-01"]);
    expect(files(backups("ledger"))).toEqual(["2026-10-01T03-00-00-000Z", "daily"]);
  });

  it("统计占用:每个应用一项,别的卷不算;一个目录都没有时是空的", async () => {
    expect(await platform.measureAppFiles()).toEqual(new Map());
    touch(join(volume("ledger"), "a"), "x".repeat(300_000));
    touch(join(volume("crm-2"), "a"), "x");
    // 假的卷是链接,du 只算链接本身:这里只看有哪些应用
    expect([...(await platform.measureAppFiles()).keys()].sort()).toEqual(["crm-2", "ledger"]);
  });

  it("彻底删除:卷和它的全部备份都删掉,可以重复调用;别的应用的不动", async () => {
    for (const app of ["ledger", "crm"]) {
      touch(join(volume(app), "a"));
      await platform.dailyBackupFiles(app, "2026-12-11");
    }
    await platform.deleteAppFiles("ledger");
    await platform.deleteAppFiles("ledger");
    expect([existsSync(volume("ledger")), existsSync(backups("ledger"))]).toEqual([false, false]);
    expect([existsSync(volume("crm")), existsSync(backups("crm"))]).toEqual([true, true]);
  });
});
