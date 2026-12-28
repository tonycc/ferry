import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DokployClient } from "./dokploy-client";
import { DokployPlatform, parseEnv } from "./dokploy";

/**
 * 对本机真实 Dokploy 的集成测试(任务 1.4 的完成标准)。默认跳过,运行:
 *   pnpm test:dokploy
 * 需要先用 infra/dokploy/setup-local.sh 装好 Dokploy,并在根目录 .env 里配好 DOKPLOY_URL、DOKPLOY_API_KEY。
 * 会在 Dokploy 上建一个临时项目,结束时(包括失败时)按正确顺序删除。
 */

const enabled = process.env.DOKPLOY_INTEGRATION === "1";
const ROOT_ENV = fileURLToPath(new URL("../../../../.env", import.meta.url));
if (enabled && existsSync(ROOT_ENV)) process.loadEnvFile(ROOT_ENV);

const NAME = `it-${Date.now().toString(36)}`;
const HOST = `${NAME}.apps.localhost`;

const GOOD_DOCKERFILE = 'FROM node:22-alpine\nWORKDIR /app\nCOPY server.js .\nCMD ["node", "server.js"]\n';
const SERVER_JS = `require("node:http").createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, b: process.env.B ?? null }));
}).listen(3000, () => console.log("listening on 3000"));
`;
const BAD_DOCKERFILE = "FROM node:22-alpine\nRUN echo FERRY_BUILD_MARKER && exit 1\n";
/** 在应用容器里检查能否连上 DATABASE_URL 指向的数据库端口 */
const CHECK_DB_REACHABLE =
  "node -e \"const u=new URL(process.env.DATABASE_URL);require('net').connect(Number(u.port),u.hostname)" +
  ".on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))\"";

/**
 * 网络隔离:在应用容器里检查连不上 Dokploy 的接口和数据库。按协议判断,不只看 TCP 能不能连上
 * (有的电脑装了代理,连任何地址都能建立 TCP 连接):Dokploy 回了 HTTP 响应、Postgres 回了 SSL 协商的 N/S,才算连上
 */
const CHECK_ISOLATED = `node -e "
const net=require('net');
const pgAnswers=(h)=>new Promise(r=>{const s=net.connect(5432,h,()=>s.write(Buffer.from([0,0,0,8,4,210,22,47])));s.setTimeout(4000,()=>{s.destroy();r(false)});s.on('data',d=>{s.destroy();r(d[0]===78||d[0]===83)});s.on('error',()=>r(false));s.on('close',()=>r(false))});
(async()=>{
 const api=await fetch('http://dokploy:3000/api/settings.health',{signal:AbortSignal.timeout(4000)}).then(()=>true,()=>false);
 const db=await pgAnswers('dokploy-postgres');
 console.log('dokploy api reachable='+api+' dokploy-postgres reachable='+db);
 process.exit(api||db?1:0);
})()"`;

function docker(...args: string[]): string {
  return execFileSync("docker", args).toString();
}

/** 在 Docker Desktop 虚拟机里读写 /etc/dokploy(备份文件在那里) */
function inDokployDir(script: string): string {
  return docker("run", "--rm", "--entrypoint", "sh", "-v", "/etc/dokploy:/x", "postgres:16", "-c", script);
}

function zipOf(files: Record<string, string>): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "ferry-it-"));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    execFileSync("zip", ["-q", "-r", "app.zip", ...Object.keys(files)], { cwd: dir });
    return readFileSync(join(dir, "app.zip"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 经本机 80 端口的 Traefik 按域名访问应用 */
function get(host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port: 80, path: "/", headers: { host }, timeout: 5000 }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", () => resolve({ status: 0, body: "" }));
    req.on("timeout", () => req.destroy());
    req.end();
  });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 60_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

describe.skipIf(!enabled)("Dokploy 适配器(真实实例)", () => {
  let client: DokployClient;
  let platform: DokployPlatform;
  let projectId: string | undefined;
  let appId: string | undefined;
  let databaseId: string | undefined;
  let connectionUrl = "";

  beforeAll(() => {
    const baseUrl = process.env.DOKPLOY_URL;
    const apiKey = process.env.DOKPLOY_API_KEY;
    if (!baseUrl || !apiKey) throw new Error("需要在 .env 里设置 DOKPLOY_URL 和 DOKPLOY_API_KEY");
    client = new DokployClient({ baseUrl, apiKey });
    // 单独测试适配器,不挂登录网关(登录网关见 README 里的端到端验证)
    platform = new DokployPlatform(client, {
      pollIntervalMs: 2000,
      deployTimeoutMs: 10 * 60_000,
      backupKeep: 2,
      gatewayMiddleware: null,
    });
  });

  // 按实测的顺序清理:先删应用,再删项目(只删项目会留下仍在运行的容器)
  afterAll(async () => {
    if (appId) await client.mutate("application.delete", { applicationId: appId }).catch(() => {});
    let dbAppName: string | undefined;
    if (databaseId) {
      dbAppName = (await client.query<{ appName: string }>("postgres.one", { postgresId: databaseId }).catch(() => undefined))?.appName;
      await client.mutate("postgres.remove", { postgresId: databaseId }).catch(() => {});
    }
    await platform.deleteAppNetwork(NAME).catch(() => {});
    if (projectId) {
      await new Promise((r) => setTimeout(r, 5000));
      await client.mutate("project.remove", { projectId }).catch(() => {});
    }
    // postgres.remove 不删数据卷,备份文件也要自己删
    if (dbAppName) {
      await new Promise((r) => setTimeout(r, 5000));
      try {
        execFileSync("docker", ["volume", "rm", `${dbAppName}-data`], { stdio: "ignore" });
      } catch {
        // 卷不存在或仍在占用时,下面的检查会报出来
      }
      inDokployDir(`rm -rf /x/ferry-backups/${dbAppName}`);
    }
    expect(docker("service", "ls", "--format", "{{.Name}}")).not.toContain(NAME);
    expect(docker("volume", "ls", "--format", "{{.Name}}")).not.toContain(NAME);
    // Docker 网络在 network.remove 之后过几秒才消失
    for (let i = 0; i < 10 && docker("network", "ls", "--format", "{{.Name}}").includes(NAME); i++) {
      await new Promise((r) => setTimeout(r, 2000));
    }
    expect(docker("network", "ls", "--format", "{{.Name}}")).not.toContain(NAME);
  }, 120_000);

  it("建项目、应用、域名:重复调用时复用,不会建出第二个", async () => {
    projectId = await platform.createProject(NAME);
    expect(await platform.createProject(NAME)).toBe(projectId);

    appId = await platform.createApp({ projectId, name: NAME, port: 3000 });
    expect(await platform.createApp({ projectId, name: NAME, port: 3000 })).toBe(appId);

    await platform.attachDomain({ appId, host: HOST, port: 3000 });
    await platform.attachDomain({ appId, host: HOST, port: 3000 });
    const domains = await client.query<{ host: string }[]>("domain.byApplicationId", { applicationId: appId });
    expect(domains.filter((d) => d.host === HOST)).toHaveLength(1);
  });

  it("建数据库:启动后返回连接串,重复调用时复用同一个", async () => {
    const db = await platform.createDatabase({ projectId: projectId!, name: NAME });
    databaseId = db.databaseId;
    connectionUrl = db.connectionUrl;
    expect(connectionUrl).toMatch(new RegExp(`^postgresql://app:[0-9a-f]+@${NAME}-db-[a-z0-9]+:5432/app$`));
    expect(await platform.createDatabase({ projectId: projectId!, name: NAME })).toEqual(db);
  }, 5 * 60_000);

  it("setEnv 合并写入,不覆盖已有变量", async () => {
    await platform.setEnv(appId!, { A: "1" });
    await platform.setEnv(appId!, { B: "from-ferry" });
    await platform.setEnv(appId!, { DATABASE_URL: connectionUrl });
    const app = await client.query<{ env: string | null }>("application.one", { applicationId: appId! });
    expect(parseEnv(app.env ?? "")).toEqual({ A: "1", B: "from-ferry", DATABASE_URL: connectionUrl });
  });

  it("上传代码包部署成功后,能通过域名访问,并读到注入的环境变量", async () => {
    const result = await platform.deploy(appId!, {
      version: "v1",
      zip: zipOf({ Dockerfile: GOOD_DOCKERFILE, "server.js": SERVER_JS }),
    });
    expect(result).toEqual({ ok: true });
    // 部署完成后的几秒内会返回 502
    let last = { status: 0, body: "" };
    expect(await waitFor(async () => (last = await get(HOST)).status === 200)).toBe(true);
    expect(JSON.parse(last.body)).toEqual({ ok: true, b: "from-ferry" });
    expect(await platform.getLogs(appId!, 50)).toContain("listening on 3000");
  }, 11 * 60_000);

  it("构建失败时返回失败和这次构建的日志,线上的旧版本不受影响", async () => {
    const result = await platform.deploy(appId!, { version: "v2", zip: zipOf({ Dockerfile: BAD_DOCKERFILE }) });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.logs).toContain("FERRY_BUILD_MARKER");
    expect((await get(HOST)).status).toBe(200);
  }, 11 * 60_000);

  it("网络隔离:应用只在自己的网络里,连不上 Dokploy 的接口和数据库,Traefik 接入了这个网络", async () => {
    const appName = (await client.query<{ appName: string }>("application.one", { applicationId: appId! })).appName;
    const container = docker("ps", "-q", "-f", `name=^${appName}\\.`).trim().split("\n")[0]!;
    expect(docker("inspect", container, "--format", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}").trim()).toBe(`ferry-${NAME}`);
    expect(docker("inspect", "dokploy-traefik", "--format", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}")).toContain(`ferry-${NAME}`);
    expect(await platform.runCommand(appId!, CHECK_ISOLATED)).toEqual({ ok: true });
  }, 3 * 60_000);

  it("在应用容器里执行命令:能连上数据库;失败时返回这次执行的日志", async () => {
    expect(await platform.runCommand(appId!, CHECK_DB_REACHABLE)).toEqual({ ok: true });
    const failed = await platform.runCommand(appId!, "echo FERRY_COMMAND_MARKER; exit 3");
    expect(failed.ok).toBe(false);
    expect(failed.ok === false && failed.logs).toContain("FERRY_COMMAND_MARKER");
    // 执行完的任务都已删除
    const left = await client.query<{ name: string }[]>("schedule.list", { id: appId!, scheduleType: "application" });
    expect(left.filter((s) => s.name.startsWith("ferry-command-"))).toEqual([]);
  }, 3 * 60_000);

  it("迁移前备份:导出到服务器本机,文件里有备份前的数据", async () => {
    const dbAppName = new URL(connectionUrl).hostname;
    const cid = docker("ps", "-q", "-f", `name=^${dbAppName}\\.`).trim().split("\n")[0]!;
    docker("exec", cid, "psql", "-U", "app", "-d", "app", "-qc", "create table items(title text); insert into items values ('before migration')");

    const file = await platform.backupDatabase(databaseId!, NAME);
    expect(file).toMatch(new RegExp(`^/etc/dokploy/ferry-backups/${dbAppName}/.+\\.sql\\.gz$`));
    const dump = inDokployDir(`gunzip -c /x/${file.slice("/etc/dokploy/".length)}`);
    expect(dump).toContain("CREATE TABLE public.items");
    expect(dump).toContain("before migration");
    // 没有留下半截的临时文件
    expect(inDokployDir(`ls /x/ferry-backups/${dbAppName}`)).not.toContain(".tmp");

    // 只保留最新的 2 份(backupKeep: 2)
    const second = await platform.backupDatabase(databaseId!, NAME);
    const third = await platform.backupDatabase(databaseId!, NAME);
    const left = inDokployDir(`ls /x/ferry-backups/${dbAppName}`).trim().split("\n").sort();
    expect(left).toEqual([second, third].map((f) => f.split("/").pop()).sort());
  }, 3 * 60_000);

  it("切换镜像:不重新构建就回到旧版本,用现在的环境变量;启动即崩溃后 1 分钟内恢复;多余的镜像清掉", async () => {
    const appName = (await client.query<{ appName: string }>("application.one", { applicationId: appId! })).appName;
    const images = () => docker("image", "ls", "--format", "{{.Tag}}", "--filter", `reference=${appName}:ferry-*`).trim().split("\n").sort();
    const v3 = zipOf({ Dockerfile: GOOD_DOCKERFILE, "server.js": SERVER_JS.replace("ok: true", 'ok: "v3"') });
    expect(await platform.deploy(appId!, { version: "v3", zip: v3 })).toEqual({ ok: true });
    expect(images()).toEqual(["ferry-v1", "ferry-v3"]);

    await platform.setEnv(appId!, { B: "changed" });
    const before = (await client.query<unknown[]>("deployment.all", { applicationId: appId! })).length;
    expect(await platform.switchVersion(appId!, "v1", { databaseId })).toEqual({ ok: true });
    expect(await waitFor(async () => (await get(HOST)).status === 200)).toBe(true);
    expect(JSON.parse((await get(HOST)).body)).toEqual({ ok: true, b: "changed" });
    // 没有新的部署记录:没有构建
    expect(await client.query<unknown[]>("deployment.all", { applicationId: appId! })).toHaveLength(before);
    expect(await platform.switchVersion(appId!, "v2")).toBeUndefined();

    const crash = zipOf({ Dockerfile: GOOD_DOCKERFILE, "server.js": 'console.log("FERRY_CRASH_MARKER"); process.exit(1);' });
    const crashed = await platform.deploy(appId!, { version: "v4", zip: crash });
    expect(crashed).toMatchObject({ ok: false, reason: "start" });
    expect(crashed.ok === false && crashed.logs).toContain("FERRY_CRASH_MARKER");
    const restoreStarted = Date.now();
    expect(await platform.switchVersion(appId!, "v3")).toEqual({ ok: true });
    expect(await waitFor(async () => (await get(HOST)).status === 200)).toBe(true);
    expect(Date.now() - restoreStarted).toBeLessThan(60_000);
    expect(JSON.parse((await get(HOST)).body)).toEqual({ ok: "v3", b: "changed" });

    await platform.pruneImages(appId!, ["v3"]);
    expect(images()).toEqual(["ferry-v3"]);
    expect((await get(HOST)).status).toBe(200);
  }, 10 * 60_000);

  it("停止后无法访问,启动后恢复", async () => {
    await platform.stopApp(appId!);
    expect(await waitFor(async () => (await get(HOST)).status !== 200)).toBe(true);
    await platform.startApp(appId!);
    expect(await waitFor(async () => (await get(HOST)).status === 200, 120_000)).toBe(true);
  }, 4 * 60_000);
});

describe.skipIf(!enabled)("每天的定时备份(真实实例,任务 2.16)", () => {
  const name = `${NAME}-daily`;
  // 用单独的备份目录,不碰本机 Dokploy 上别的应用的备份
  const root = `/etc/dokploy/ferry-backups-${name}`;
  const inRoot = (path: string) => `/x/ferry-backups-${name}/${path}`;
  const day = new Date().toISOString().slice(0, 10);
  const selfProject = `${name}-compose`;
  let client: DokployClient;
  let platform: DokployPlatform;
  let projectId: string | undefined;
  let databaseId: string | undefined;

  const isReady = (cid: string) => {
    try {
      execFileSync("docker", ["exec", cid, "sh", "-c", 'pg_isready -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"'], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  const psql = (cid: string, sql: string) => docker("exec", cid, "sh", "-c", `psql -qtA -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "${sql}"`);

  beforeAll(() => {
    const baseUrl = process.env.DOKPLOY_URL;
    const apiKey = process.env.DOKPLOY_API_KEY;
    if (!baseUrl || !apiKey) throw new Error("需要在 .env 里设置 DOKPLOY_URL 和 DOKPLOY_API_KEY");
    client = new DokployClient({ baseUrl, apiKey });
    platform = new DokployPlatform(client, { pollIntervalMs: 2000, backupRoot: root, gatewayMiddleware: null, isolateApps: false });
  });

  afterAll(async () => {
    if (databaseId) await platform.deleteDatabase(databaseId).catch(() => {});
    if (projectId) await platform.deleteProject(projectId).catch(() => {});
    for (const c of [`${name}-pg`, `${name}-ferry`]) {
      try {
        execFileSync("docker", ["rm", "-f", c], { stdio: "ignore" });
      } catch {
        // 没建出来
      }
    }
    inDokployDir(`rm -rf /x/ferry-backups-${name}`);
    expect(docker("volume", "ls", "--format", "{{.Name}}")).not.toContain(name);
  }, 120_000);

  it("备份应用的数据库,再按 deploy/README.md 的步骤恢复", async () => {
    projectId = await platform.createProject(name);
    const db = await platform.createDatabase({ projectId, name });
    databaseId = db.databaseId;
    const dbAppName = new URL(db.connectionUrl).hostname;
    const cid = docker("ps", "-q", "-f", `name=^${dbAppName}\\.`).trim().split("\n")[0]!;
    expect(await waitFor(async () => isReady(cid))).toBe(true);
    psql(cid, "create table daily_items(title text); insert into daily_items values ('before backup')");

    const prepared = await platform.prepareDailyBackup({ day, beforeDay: "2000-01-01" });
    expect(prepared.freeBytes).toBeGreaterThan(0);
    await platform.dailyBackupDatabase(databaseId, day);
    await platform.dailyBackupDatabase(databaseId, day);
    expect(inDokployDir(`ls ${inRoot(`${dbAppName}/daily`)}`).trim()).toBe(`${day}.sql.gz`);

    psql(cid, "insert into daily_items values ('after backup')");

    // 照 deploy/README.md“恢复一个应用的数据库”第 2 步的命令原样执行:在 Dokploy 容器里用 root 跑
    // (它和服务器一样能读 /etc/dokploy、能用 docker),只把备份目录换成这个测试的
    const readme = readFileSync(fileURLToPath(new URL("../../../../deploy/README.md", import.meta.url)), "utf8");
    const block = /\*\*恢复一个应用的数据库\*\*[\s\S]*?```bash\n([\s\S]*?)```/.exec(readme)![1]!;
    const steps = block
      .replace(/^ {3}/gm, "")
      .replaceAll("<数据库服务名>", dbAppName)
      .replaceAll("<日期>", day)
      .replaceAll("/etc/dokploy/ferry-backups/", `${root}/`);
    const dokploy = docker("ps", "-q", "-f", "name=^dokploy\\.").trim().split("\n")[0]!;
    try {
      const out = execFileSync("docker", ["exec", "-i", dokploy, "bash", "-s"], { input: steps }).toString();
      expect(out).toContain("恢复完成");
      expect(psql(cid, "select title from daily_items").trim()).toBe("before backup");
      // 恢复前的库导出到了 /root,里面有备份之后写进去的数据
      const saved = execFileSync("docker", ["exec", dokploy, "bash", "-c", `gunzip -c /root/${dbAppName}-before-restore-*.sql.gz`]).toString();
      expect(saved).toContain("after backup");

      // 备份文件坏了:什么都不动
      inDokployDir(`echo broken > ${inRoot(`${dbAppName}/daily/2000-01-01.sql.gz`)}`);
      const broken = spawnSync("docker", ["exec", "-i", dokploy, "bash", "-s"], { input: steps.replaceAll(day, "2000-01-01") });
      expect(broken.stdout.toString()).not.toContain("恢复完成");
      expect(psql(cid, "select title from daily_items").trim()).toBe("before backup");
      inDokployDir(`rm ${inRoot(`${dbAppName}/daily/2000-01-01.sql.gz`)}`);
    } finally {
      execFileSync("docker", ["exec", dokploy, "bash", "-c", `rm -f /root/${dbAppName}-before-restore-*.sql.gz`]);
    }
  }, 5 * 60_000);

  it("备份 Ferry 自己:按 compose 项目找到数据库容器,数据库和代码包各一份;旧的定时备份被清掉", async () => {
    const labels = (service: string) => ["--label", `com.docker.compose.project=${selfProject}`, "--label", `com.docker.compose.service=${service}`];
    docker("run", "-d", "--name", `${name}-pg`, ...labels("postgres"), "-e", "POSTGRES_USER=ferry", "-e", "POSTGRES_PASSWORD=pw", "-e", "POSTGRES_DB=ferry", "postgres:16");
    docker("run", "-d", "--name", `${name}-ferry`, ...labels("ferry"), "--entrypoint", "sh", "postgres:16", "-c", "mkdir -p /data/archives && echo zip > /data/archives/v1.zip && sleep 600");
    expect(await waitFor(async () => isReady(`${name}-pg`))).toBe(true);
    psql(`${name}-pg`, "create table releases(id text)");
    // Ferry 用自己的主机名(容器 ID 的前 12 位)当容器名
    const ferryId = docker("ps", "-q", "-f", `name=^${name}-ferry$`).trim();

    inDokployDir(`mkdir -p ${inRoot("_ferry-db/daily")} && touch ${inRoot("_ferry-db/daily/2000-01-01.sql.gz")}`);
    await platform.dailyBackupSelf({ day, container: ferryId, archiveDir: "/data/archives" });
    expect(inDokployDir(`gunzip -c ${inRoot(`_ferry-db/daily/${day}.sql.gz`)}`)).toContain("CREATE TABLE public.releases");
    expect(inDokployDir(`tar tf ${inRoot(`_ferry-archives/daily/${day}.tar`)}`)).toContain("./v1.zip");

    expect((await platform.prepareDailyBackup({ day, beforeDay: "2020-01-01" })).removed).toBe(1);
    expect(inDokployDir(`ls ${inRoot("_ferry-db/daily")}`).trim()).toBe(`${day}.sql.gz`);

    await expect(platform.dailyBackupSelf({ day: "2000-01-02", container: "no-such-container", archiveDir: "/data/archives" })).rejects.toThrow(
      "定时备份失败",
    );
  }, 5 * 60_000);
});
