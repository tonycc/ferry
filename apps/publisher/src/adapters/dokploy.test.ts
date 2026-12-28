import { describe, expect, it, vi } from "vitest";
import { DokployClient, DokployError } from "./dokploy-client";
import { describeExitedContainer, DokployPlatform, formatEnv, lastStartLogs, parseEnv } from "./dokploy";

type Handler = (input: Record<string, unknown>, request: Request) => unknown;

/** 按接口名应答的假 Dokploy,记录每次调用 */
function fakeDokploy(overrides: Record<string, Handler>) {
  // 设置资源上限的接口默认成功
  const handlers: Record<string, Handler> = { "application.update": () => true, "postgres.update": () => true, ...overrides };
  const calls: { procedure: string; input: Record<string, unknown>; request: Request }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const request = new Request(url as string, init);
    const { pathname, searchParams } = new URL(request.url);
    const procedure = pathname.replace(/^\/api\//, "");
    let input: Record<string, unknown> = Object.fromEntries(searchParams);
    if (request.method === "POST" && request.headers.get("content-type")?.startsWith("application/json")) {
      input = (await request.clone().json()) as Record<string, unknown>;
    }
    calls.push({ procedure, input, request });
    const handler = handlers[procedure];
    if (!handler) return new Response(`no handler for ${procedure}`, { status: 404 });
    let result = await handler(input, request);
    // 默认已经挂好文件目录(任务 5.11);要测挂载过程的自己给 mounts
    if (procedure === "application.one" && result && !(result instanceof Response) && !("mounts" in (result as object))) {
      result = { ...(result as object), mounts: [{ type: "volume", volumeName: "ferry-files-ledger", mountPath: "/data" }] };
    }
    if (result instanceof Response) return result;
    return new Response(result === undefined ? "" : JSON.stringify(result), { status: 200 });
  };
  const logged: string[] = [];
  const client = new DokployClient({
    baseUrl: "http://dokploy.test/",
    apiKey: "test-key",
    fetch: fetchImpl,
    logError: (m) => logged.push(m),
  });
  const platform = new DokployPlatform(client, { isolateApps: false, pollIntervalMs: 0, deployTimeoutMs: 1000, stableMs: 0, sleep: async () => {} });
  const called = (procedure: string) => calls.filter((c) => c.procedure === procedure);
  return { client, platform, calls, called, logged };
}

const ARCHIVE = { version: "v1", zip: Buffer.from("PK\x03\x04fake") };
const APP_ONE = () => ({ applicationId: "a1", appName: "ledger-x1", env: null });
/** 新容器已在运行 */
const NEW_TASK_RUNNING = () => [{ containerId: "t-new", state: "running", currentState: "Running 2 seconds ago" }];

describe("DokployClient", () => {
  it("带上 API key;报错信息只有接口名和状态码,响应内容只进服务端日志", async () => {
    const { client, calls, logged } = fakeDokploy({
      "application.one": () => new Response('{"env":"DATABASE_URL=postgres://u:secret@db/app"}', { status: 500 }),
    });
    const error = await client.query<unknown>("application.one", { applicationId: "a1" }).then(
      () => new Error("应当失败"),
      (e: Error) => e,
    );
    expect(error).toBeInstanceOf(DokployError);
    expect(error.message).toBe("调用部署平台接口 application.one 失败(HTTP 500)");
    expect(error.message).not.toContain("secret");
    expect(logged[0]).toContain("secret");
    expect(calls[0]?.request.headers.get("x-api-key")).toBe("test-key");
  });

  it("上传时用 multipart,不带 JSON 的 content-type", async () => {
    const { client, calls } = fakeDokploy({ "application.dropDeployment": () => true });
    const form = new FormData();
    form.set("applicationId", "a1");
    await client.upload("application.dropDeployment", form);
    expect(calls[0]?.request.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
  });
});

describe("DokployPlatform", () => {
  it("createProject:复用已有的同名 ferry- 项目,不碰别人手动建的同名项目", async () => {
    const { platform, called } = fakeDokploy({
      "project.all": () => [
        { projectId: "manual", name: "ledger" },
        { projectId: "p1", name: "ferry-ledger" },
      ],
      "project.create": () => ({ project: { projectId: "new" } }),
    });
    expect(await platform.createProject("ledger")).toBe("p1");
    expect(await platform.createProject("crm")).toBe("new");
    expect(called("project.create")[0]?.input).toEqual({ name: "ferry-crm" });
  });

  it("createApp:在默认环境里按名称复用,并设为 Dockerfile 构建", async () => {
    const { platform, called } = fakeDokploy({
      "project.one": () => ({
        projectId: "p1",
        environments: [
          { environmentId: "e-staging", name: "staging", applications: [] },
          { environmentId: "e1", name: "production", isDefault: true, applications: [{ applicationId: "a1", name: "ledger", appName: "ledger-x1" }] },
        ],
      }),
      "application.create": () => ({ applicationId: "a2", appName: "crm-y2" }),
      "application.saveBuildType": () => true,
    });
    expect(await platform.createApp({ projectId: "p1", name: "ledger", port: 3000 })).toBe("a1");
    expect(called("application.create")).toHaveLength(0);
    expect(await platform.createApp({ projectId: "p1", name: "crm", port: 3000 })).toBe("a2");
    expect(called("application.create")[0]?.input).toMatchObject({ name: "crm", environmentId: "e1" });
    expect(called("application.saveBuildType").map((c) => c.input.buildType)).toEqual(["dockerfile", "dockerfile"]);
  });

  it("attachDomain:新域名挂上登录网关;已一致时不动;没挂网关或端口变了就更新,保留原有中间件", async () => {
    let domains: Record<string, unknown>[] = [];
    const { platform, called } = fakeDokploy({
      "domain.byApplicationId": () => domains,
      "domain.create": () => ({ domainId: "d-new" }),
      "domain.update": () => true,
      "application.readTraefikConfig": () =>
        "http:\n  routers:\n    r:\n      rule: Host(`ledger.apps.localhost`)\n      middlewares:\n        - ferry-gateway@file\n",
    });
    await platform.attachDomain({ appId: "a1", host: "crm.apps.localhost", port: 8080 });
    expect(called("domain.create")[0]?.input).toMatchObject({
      host: "crm.apps.localhost",
      port: 8080,
      https: false,
      certificateType: "none",
      applicationId: "a1",
      middlewares: ["ferry-gateway@file"],
    });

    domains = [{ domainId: "d1", host: "ledger.apps.localhost", port: 3000, path: "/", middlewares: ["ferry-gateway@file"] }];
    await platform.attachDomain({ appId: "a1", host: "ledger.apps.localhost", port: 3000 });
    expect(called("domain.update")).toHaveLength(0);

    // 网关上线之前建的域名:没有中间件
    domains = [{ domainId: "d1", host: "ledger.apps.localhost", port: 3000, path: "/", middlewares: ["other@file"] }];
    await platform.attachDomain({ appId: "a1", host: "ledger.apps.localhost", port: 3000 });
    expect(called("domain.update")[0]?.input).toMatchObject({
      domainId: "d1",
      port: 3000,
      path: "/",
      middlewares: ["other@file", "ferry-gateway@file"],
    });

    // 端口变了
    domains = [{ domainId: "d1", host: "ledger.apps.localhost", port: 3000, path: "/", middlewares: ["ferry-gateway@file"] }];
    await platform.attachDomain({ appId: "a1", host: "ledger.apps.localhost", port: 8080 });
    expect(called("domain.update")[1]?.input).toMatchObject({ domainId: "d1", port: 8080 });

    // 协议不一致(比如从 http 切到了 https,或者反过来):按现在的设置改过来
    domains = [
      { domainId: "d1", host: "ledger.apps.localhost", port: 3000, path: "/", middlewares: ["ferry-gateway@file"], https: true, certificateType: "none" },
    ];
    await platform.attachDomain({ appId: "a1", host: "ledger.apps.localhost", port: 3000 });
    expect(called("domain.update")[2]?.input).toMatchObject({ domainId: "d1", https: false, certificateType: "none" });
  });

  it("attachDomain:域名记录一致但 Traefik 路由文件没了、没路由这个域名或没挂网关时原样再提交一次;读不到路由文件时不动、只提醒一次", async () => {
    const domain = { domainId: "d1", host: "ledger.apps.localhost", port: 3000, path: "/", middlewares: ["ferry-gateway@file"] };
    let config: unknown = null;
    const { platform, called, logged } = fakeDokploy({
      "domain.byApplicationId": () => [domain],
      "domain.update": () => true,
      "application.readTraefikConfig": () => config,
    });

    // Docker Desktop 重启清空了 dynamic/ 目录:Dokploy 返回 null
    await platform.attachDomain({ appId: "a1", host: "ledger.apps.localhost", port: 3000 });
    expect(called("application.readTraefikConfig")[0]?.input).toMatchObject({ applicationId: "a1" });
    expect(called("domain.update")[0]?.input).toMatchObject({
      domainId: "d1",
      host: "ledger.apps.localhost",
      port: 3000,
      path: "/",
      middlewares: ["ferry-gateway@file"],
    });

    // 文件在,但路由的不是这个域名
    config = "http:\n  routers:\n    r:\n      rule: Host(`other.apps.localhost`)\n";
    await platform.attachDomain({ appId: "a1", host: "ledger.apps.localhost", port: 3000 });
    expect(called("domain.update")).toHaveLength(2);

    // 路由了这个域名,但登录网关被去掉了:不补的话应用不用登录就能打开
    config = "http:\n  routers:\n    r:\n      rule: Host(`ledger.apps.localhost`)\n";
    await platform.attachDomain({ appId: "a1", host: "ledger.apps.localhost", port: 3000 });
    expect(called("domain.update")).toHaveLength(3);

    // 文件正常:不动
    config = "http:\n  routers:\n    r:\n      rule: Host(`ledger.apps.localhost`)\n      middlewares:\n        - ferry-gateway@file\n";
    await platform.attachDomain({ appId: "a1", host: "ledger.apps.localhost", port: 3000 });
    expect(called("domain.update")).toHaveLength(3);

    // 接口出错(如旧版 Dokploy 没有这个接口):当作没问题,不改域名;不记错误日志,只提醒一次
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    config = new Response("not found", { status: 404 });
    await platform.attachDomain({ appId: "a1", host: "ledger.apps.localhost", port: 3000 });
    await platform.attachDomain({ appId: "a1", host: "ledger.apps.localhost", port: 3000 });
    expect(called("domain.update")).toHaveLength(3);
    expect(logged).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("installCertificate:没有 ID 时新建(组织从 organization.all 取);有 ID 时原地更新;那张已经不在了就新建,不记错误日志", async () => {
    let updateMissing = false;
    let existing: { certificateId: string; name: string }[] = [];
    const { platform, called, logged } = fakeDokploy({
      "certificates.all": () => existing,
      "organization.all": () => [{ id: "org1" }],
      "certificates.create": () => ({ certificateId: "c-new", privateKey: "echoed" }),
      "certificates.update": () =>
        updateMissing ? new Response(JSON.stringify({ message: "Certificate not found" }), { status: 404 }) : true,
    });
    const input = { name: "ferry-example.com", chain: "CHAIN", privateKey: "KEY" };
    expect(await platform.installCertificate(input)).toBe("c-new");
    expect(called("certificates.create")[0]?.input).toMatchObject({ name: "ferry-example.com", certificateData: "CHAIN", privateKey: "KEY", organizationId: "org1" });

    expect(await platform.installCertificate({ ...input, id: "c1" })).toBe("c1");
    expect(called("certificates.update")[0]?.input).toMatchObject({ certificateId: "c1", certificateData: "CHAIN" });
    expect(called("certificates.create")).toHaveLength(1);

    updateMissing = true;
    expect(await platform.installCertificate({ ...input, id: "gone" })).toBe("c-new");
    expect(called("certificates.create")).toHaveLength(2);
    expect(logged).toEqual([]);

    // 没有 ID,但 Dokploy 里已有同名的(向导跳过证书后在控制台补装,或者记录丢了):原地更新,不再多建一张
    updateMissing = false;
    existing = [{ certificateId: "c-old", name: "other" }, { certificateId: "c-same", name: "ferry-example.com" }];
    expect(await platform.installCertificate(input)).toBe("c-same");
    expect(called("certificates.update").at(-1)?.input).toMatchObject({ certificateId: "c-same" });
    expect(called("certificates.create")).toHaveLength(2);
  });

  it("ensureGateway:写入网关配置,顺序是删身份头、问 /authz、删健康检查口令", async () => {
    const { platform, called } = fakeDokploy({ "settings.updateTraefikFile": () => true });
    await platform.ensureGateway({ authAddress: "http://host.docker.internal:8080/authz" });
    const input = called("settings.updateTraefikFile")[0]?.input as { path: string; traefikConfig: string };
    expect(input.path).toBe("/etc/dokploy/traefik/dynamic/ferry-gateway.yml");
    expect(input.traefikConfig).toContain('address: "http://host.docker.internal:8080/authz"');
    expect(input.traefikConfig).toMatch(/- ferry-strip-identity\n\s+- ferry-auth\n\s+- ferry-strip-health/);
    // 每个交给应用的身份头都要先删掉客户端带来的,再只接受 /authz 返回的
    for (const header of ["X-Ferry-User-Id", "X-Ferry-User-Name", "X-Ferry-User-Departments", "X-Ferry-User-Department-Names", "X-Ferry-App-Owner-Id"]) {
      expect(input.traefikConfig).toContain(`${header}: ""`);
      expect(input.traefikConfig).toContain(`- ${header}`);
    }
  });

  it("ensureGateway:给了应用域名时,把所有应用域名下的 /__ferry/(回调除外)直接转给 Ferry", async () => {
    const config = async (options: { https?: boolean; appsDomain?: string }) => {
      const { client, called } = fakeDokploy({ "settings.updateTraefikFile": () => true });
      await new DokployPlatform(client, options).ensureGateway({ authAddress: "http://ferry-publisher:8080/authz" });
      return (called("settings.updateTraefikFile")[0]?.input as { traefikConfig: string }).traefikConfig;
    };
    expect(await config({})).not.toContain("ferry-app-api");

    const http = await config({ appsDomain: "Apps.Corp.Example" });
    expect(http).toContain(
      `rule: ${JSON.stringify("HostRegexp(`^[a-z0-9-]+\\.apps\\.corp\\.example$`) && PathPrefix(`/__ferry/`) && !Path(`/__ferry/callback`)")}`,
    );
    expect(http).toContain("priority: 100000");
    expect(http).toContain("entryPoints: [web]");
    expect(http).not.toContain("tls:");
    expect(http).toContain('- url: "http://ferry-publisher:8080"');
    // 这条路由不挂登录网关:Ferry 自己用应用 cookie 认人
    expect(http.slice(http.indexOf("ferry-app-api:"))).not.toContain("middlewares");

    const https = await config({ appsDomain: "apps.corp.example", https: true });
    expect(https).toContain("entryPoints: [websecure]");
    expect(https).toContain("tls: {}");
  });

  it("setEnv:保留已有变量,只更新传入的", async () => {
    let saved = "";
    const { platform } = fakeDokploy({
      "application.one": () => ({ applicationId: "a1", env: "DATABASE_URL=postgres://u:p@db:5432/app?ssl=a=b\nPORT=3000" }),
      "application.saveEnvironment": (input) => {
        saved = input.env as string;
        return true;
      },
    });
    await platform.setEnv("a1", { PORT: "8080", NEW: "1" });
    expect(parseEnv(saved)).toEqual({ DATABASE_URL: "postgres://u:p@db:5432/app?ssl=a=b", PORT: "8080", NEW: "1" });
  });

  it("runtimeStatus:看实际状态,列出退出的容器和退出原因;服务名只查一次;数据库停了时列表是空的", async () => {
    const { platform, called } = fakeDokploy({
      "application.one": APP_ONE,
      "postgres.one": () => ({ postgresId: "p1", appName: "ledger-db-x" }),
      "docker.getServiceContainersByAppName": (input) =>
        input.appName === "ledger-db-x"
          ? []
          : [
              { containerId: "t3", state: "running", currentState: "Starting 1 second ago" },
              { containerId: "t2", state: "shutdown", currentState: "Failed 3 seconds ago", error: "task: non-zero exit (137)" },
              { containerId: "t1", state: "shutdown", currentState: "Shutdown 2 days ago" },
            ],
    });
    const expected = {
      app: { listed: true, running: false, exits: [{ id: "t2", error: "task: non-zero exit (137)" }] },
      database: { listed: false, running: false, exits: [] },
    };
    expect(await platform.runtimeStatus({ appId: "a1", databaseId: "p1" })).toEqual(expected);
    expect(await platform.runtimeStatus({ appId: "a1", databaseId: "p1" })).toEqual(expected);
    expect(called("application.one")).toHaveLength(1);
    expect(called("postgres.one")).toHaveLength(1);
  });

  it("deploy:先等之前的部署结束,再只跟踪这次新出现的部署记录", async () => {
    let listCalls = 0;
    let uploaded = false;
    const { platform, called } = fakeDokploy({
      "deployment.all": () => {
        listCalls++;
        if (listCalls === 1) return [{ deploymentId: "old", status: "running" }];
        if (listCalls === 2) return [{ deploymentId: "old", status: "error" }];
        // 上传后第一次查询时新记录还没出现
        if (listCalls === 3) return [{ deploymentId: "old", status: "error" }];
        if (listCalls === 4) return [{ deploymentId: "new", status: "running" }, { deploymentId: "old", status: "error" }];
        return [{ deploymentId: "new", status: "done" }, { deploymentId: "old", status: "error" }];
      },
      "application.dropDeployment": () => {
        uploaded = true;
        return true;
      },
      "application.one": APP_ONE,
      "docker.getServiceContainersByAppName": () => (uploaded ? NEW_TASK_RUNNING() : []),
    });
    expect(await platform.deploy("a1", ARCHIVE)).toEqual({ ok: true });
    expect(listCalls).toBe(5);
    expect(called("application.dropDeployment")).toHaveLength(1);
    // 上传发生在之前的部署结束之后
    expect(called("deployment.all").length).toBeGreaterThanOrEqual(2);
  });

  it("deploy:构建失败时取回这次部署的日志", async () => {
    let uploaded = false;
    const { platform, called } = fakeDokploy({
      "deployment.all": () =>
        uploaded ? [{ deploymentId: "new", status: "error" }, { deploymentId: "old", status: "done" }] : [{ deploymentId: "old", status: "done" }],
      "application.dropDeployment": () => {
        uploaded = true;
        return true;
      },
      "deployment.readLogs": () => "Step 3/5 : RUN npm install\nnpm ERR! missing script",
      "application.one": APP_ONE,
      "docker.getServiceContainersByAppName": () => [],
    });
    expect(await platform.deploy("a1", ARCHIVE)).toEqual({ ok: false, reason: "build", logs: "Step 3/5 : RUN npm install\nnpm ERR! missing script" });
    expect(called("deployment.readLogs")[0]?.input).toEqual({ deploymentId: "new", tail: "200" });
  });

  it("deploy:一直没有结果时按超时失败,而不是无限等待", async () => {
    const { client } = fakeDokploy({
      "deployment.all": () => [{ deploymentId: "old", status: "done" }],
      "application.dropDeployment": () => true,
      "application.one": APP_ONE,
      "docker.getServiceContainersByAppName": () => [],
    });
    let now = 0;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const platform = new DokployPlatform(client, { isolateApps: false,
        pollIntervalMs: 1000,
        deployTimeoutMs: 5000,
        sleep: async (ms) => {
          now += ms;
        },
      });
      const result = await platform.deploy("a1", ARCHIVE);
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.logs).toContain("没有看到新的部署记录");
    } finally {
      Date.now = realNow;
    }
  });

  it("deploy:构建完成后,等上传前没有的新容器运行起来才返回", async () => {
    let uploaded = false;
    let taskCalls = 0;
    const { platform } = fakeDokploy({
      "application.one": APP_ONE,
      "deployment.all": () => (uploaded ? [{ deploymentId: "new", status: "done" }] : []),
      "application.dropDeployment": () => {
        uploaded = true;
        return true;
      },
      "docker.getServiceContainersByAppName": () => {
        taskCalls++;
        const old = { containerId: "t-old", state: "running", currentState: "Running 5 minutes ago" };
        // 上传前:只有旧容器
        if (taskCalls === 1) return [old];
        // 新容器期望状态已是 running,但实际还在启动
        if (taskCalls === 2) return [old, { containerId: "t-new", state: "running", currentState: "Starting 1 second ago" }];
        // 新容器已运行,但旧容器还没停(先启动新的再停旧的)
        if (taskCalls === 3) return [old, { containerId: "t-new", state: "running", currentState: "Running 1 second ago" }];
        return [
          { containerId: "t-old", state: "shutdown", currentState: "Shutdown 1 second ago" },
          { containerId: "t-new", state: "running", currentState: "Running 2 seconds ago" },
        ];
      },
    });
    expect(await platform.deploy("a1", ARCHIVE)).toEqual({ ok: true });
    expect(taskCalls).toBe(4);
  });

  it("deploy:新容器启动即崩溃、被反复重启时,不等超时,返回最后一次启动的日志", async () => {
    let uploaded = false;
    let taskCalls = 0;
    const { platform } = fakeDokploy({
      "application.one": APP_ONE,
      "deployment.all": () => (uploaded ? [{ deploymentId: "new", status: "done" }] : []),
      "application.dropDeployment": () => {
        uploaded = true;
        return true;
      },
      "docker.getServiceContainersByAppName": () => {
        if (!uploaded) return [];
        taskCalls++;
        const failed = (id: string) => ({ containerId: id, state: "shutdown", currentState: "Failed 3 seconds ago" });
        return taskCalls === 1 ? [failed("t1")] : [failed("t1"), failed("t2")];
      },
      "application.readLogs": () =>
        [
          "2026-11-18T15:53:02.100Z Error: relation \"app_settings\" does not exist",
          "2026-11-18T15:52:16.100Z Error: relation \"app_settings\" does not exist",
          "2026-11-18T15:52:16.200Z Node.js v22",
          "2026-11-18T15:53:02.200Z Node.js v22",
        ].join("\n"),
    });
    const result = await platform.deploy("a1", ARCHIVE);
    expect(result).toEqual({
      ok: false,
      reason: "start",
      logs: '(容器启动后退出,被反复重启;下面是最后一次启动的输出)\nError: relation "app_settings" does not exist\nNode.js v22',
    });
    expect(taskCalls).toBe(2);
  });

  it("deploy:启动即崩溃时读退出容器自己的输出(更新时应用日志里只有还在运行的旧版本)", async () => {
    let uploaded = false;
    const { platform, called } = fakeDokploy({
      "application.one": APP_ONE,
      "deployment.all": () => (uploaded ? [{ deploymentId: "new", status: "done" }] : []),
      "application.dropDeployment": () => {
        uploaded = true;
        return true;
      },
      "docker.getServiceContainersByAppName": () => {
        const old = { containerId: "t-old", state: "running", currentState: "Running 5 minutes ago" };
        if (!uploaded) return [old];
        const failed = (id: string) => ({ containerId: id, state: "shutdown", currentState: "Failed 2 seconds ago" });
        return [old, failed("t1"), failed("t2")];
      },
      "schedule.create": () => ({ scheduleId: "s1" }),
      "schedule.runManually": () => ({ status: "done", deploymentId: "d1" }),
      "deployment.readLogs": () =>
        ["Initializing schedule", "2026-11-19T02:30:07.100Z Error: relation \"app_settings\" does not exist", "2026-11-19T02:30:07.200Z Node.js v22", "✅ done"].join("\n"),
      "schedule.delete": () => true,
      "application.readLogs": () => "2026-11-19T01:00:00.000Z listening on 3000",
    });
    const result = await platform.deploy("a1", ARCHIVE);
    expect(result).toEqual({
      ok: false,
      reason: "start",
      logs: '(应用启动后退出;下面是它最后一次启动的输出)\nError: relation "app_settings" does not exist\nNode.js v22',
    });
    expect(called("schedule.create")[0]?.input).toMatchObject({ scheduleType: "dokploy-server" });
    expect(String(called("schedule.create")[0]?.input.script)).toContain('docker logs --timestamps --tail 200 "$cid"');
    expect(String(called("schedule.create")[0]?.input.script)).toContain('docker inspect "$cid"');
    // 只找这次部署退出的容器(按任务 ID),不碰旧版本的
    const script = String(called("schedule.create")[0]?.input.script);
    expect(script).toContain("\\.t1$");
    expect(script).toContain("\\.t2$");
    expect(script).not.toContain("t-old");
    expect(called("schedule.delete")).toHaveLength(1);
  });

  it("deploy:新容器短暂显示为运行中随即崩溃,不算启动成功", async () => {
    let uploaded = false;
    let taskCalls = 0;
    let now = 0;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const { client } = fakeDokploy({
        "application.one": APP_ONE,
        "deployment.all": () => (uploaded ? [{ deploymentId: "new", status: "done" }] : []),
        "application.dropDeployment": () => {
          uploaded = true;
          return true;
        },
        "docker.getServiceContainersByAppName": () => {
          if (!uploaded) return [];
          taskCalls++;
          const failed = (id: string) => ({ containerId: id, state: "shutdown", currentState: "Failed 1 second ago" });
          if (taskCalls === 1) return [{ containerId: "t1", state: "running", currentState: "Running less than a second ago" }];
          if (taskCalls === 2) return [failed("t1"), { containerId: "t2", state: "running", currentState: "Running less than a second ago" }];
          return [failed("t1"), failed("t2")];
        },
        "application.readLogs": () => "Error: boom",
      });
      const platform = new DokployPlatform(client, { isolateApps: false, pollIntervalMs: 3000, stableMs: 8000, sleep: async (ms) => void (now += ms) });
      expect(await platform.deploy("a1", ARCHIVE)).toMatchObject({ ok: false, reason: "start" });
    } finally {
      Date.now = realNow;
    }
  });

  it("deploy:构建成功但新容器一直没起来时,返回失败和应用日志", async () => {
    let uploaded = false;
    const { client } = fakeDokploy({
      "application.one": APP_ONE,
      "deployment.all": () => (uploaded ? [{ deploymentId: "new", status: "done" }] : []),
      "application.dropDeployment": () => {
        uploaded = true;
        return true;
      },
      "docker.getServiceContainersByAppName": () =>
        uploaded ? [{ containerId: "t-new", state: "running", currentState: "Failed 2 seconds ago" }] : [],
      "application.readLogs": () => "Error: Cannot find module 'pg'",
    });
    let now = 0;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const platform = new DokployPlatform(client, { isolateApps: false,
        pollIntervalMs: 1000,
        startTimeoutMs: 5000,
        sleep: async (ms) => {
          now += ms;
        },
      });
      const result = await platform.deploy("a1", ARCHIVE);
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.reason).toBe("start");
      expect(result.ok === false && result.logs).toContain("Cannot find module 'pg'");
    } finally {
      Date.now = realNow;
    }
  });
});

describe("DokployPlatform:数据库、命令、备份", () => {
  const ENV = {
    projectId: "p1",
    environments: [{ environmentId: "e1", name: "production", isDefault: true, applications: [], postgres: [] as unknown[] }],
  };
  const PG = {
    postgresId: "pg1",
    appName: "ledger-db-x1",
    databaseName: "app",
    databaseUser: "app",
    databasePassword: "p@ss/word",
    applicationStatus: "idle",
  };

  it("createDatabase:新建、启动,并用读回的账号拼连接串(特殊字符会转义)", async () => {
    let status = "idle";
    const { platform, called } = fakeDokploy({
      "project.one": () => ENV,
      "postgres.create": () => ({ postgresId: "pg1" }),
      "postgres.one": () => ({ ...PG, applicationStatus: status }),
      "postgres.deploy": () => {
        status = "done";
        return true;
      },
    });
    const db = await platform.createDatabase({ projectId: "p1", name: "ledger" });
    expect(db).toEqual({ databaseId: "pg1", connectionUrl: "postgresql://app:p%40ss%2Fword@ledger-db-x1:5432/app" });
    expect(called("postgres.create")[0]?.input).toMatchObject({ name: "ledger-db", environmentId: "e1", dockerImage: "postgres:16" });
    expect(called("postgres.deploy")).toHaveLength(1);
  });

  it("createDatabase:Dokploy 等数据库启动超时报错,但容器随后起来了,继续用它", async () => {
    let taskCalls = 0;
    const { platform } = fakeDokploy({
      "project.one": () => ENV,
      "postgres.create": () => ({ postgresId: "pg1" }),
      "postgres.one": () => PG,
      "postgres.deploy": () => new Response("did not converge within 45000ms", { status: 500 }),
      "docker.getServiceContainersByAppName": () =>
        ++taskCalls < 3 ? [{ containerId: "d1", state: "running", currentState: "Preparing 40 seconds ago" }]
          : [{ containerId: "d1", state: "running", currentState: "Running 1 second ago" }],
    });
    expect((await platform.createDatabase({ projectId: "p1", name: "ledger" })).databaseId).toBe("pg1");
    expect(taskCalls).toBe(3);
  });

  it("createDatabase:数据库一直没起来时,把 Dokploy 的错误抛出去", async () => {
    let now = 0;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const { client } = fakeDokploy({
        "project.one": () => ENV,
        "postgres.create": () => ({ postgresId: "pg1" }),
        "postgres.one": () => PG,
        "postgres.deploy": () => new Response("boom", { status: 500 }),
        "docker.getServiceContainersByAppName": () => [],
      });
      const platform = new DokployPlatform(client, { isolateApps: false, pollIntervalMs: 1000, startTimeoutMs: 5000, sleep: async (ms) => void (now += ms) });
      await expect(platform.createDatabase({ projectId: "p1", name: "ledger" })).rejects.toThrow("postgres.deploy");
    } finally {
      Date.now = realNow;
    }
  });

  it("createDatabase:已有且在运行的数据库直接复用,不重复启动", async () => {
    const { platform, called } = fakeDokploy({
      "project.one": () => ({
        ...ENV,
        environments: [{ ...ENV.environments[0], postgres: [{ postgresId: "pg1", name: "ledger-db", appName: "ledger-db-x1" }] }],
      }),
      "postgres.one": () => ({ ...PG, applicationStatus: "done" }),
    });
    expect((await platform.createDatabase({ projectId: "p1", name: "ledger" })).databaseId).toBe("pg1");
    expect(called("postgres.create")).toHaveLength(0);
    expect(called("postgres.deploy")).toHaveLength(0);
  });

  it("runCommand:先等上次留下的任务执行完并删掉,再新建、执行、删除", async () => {
    let leftoverRuns = 0;
    const { platform, called } = fakeDokploy({
      "schedule.list": () => [
        { scheduleId: "old", name: "ferry-command-1" },
        { scheduleId: "other", name: "user-backup-job" },
      ],
      "deployment.allByType": () => (++leftoverRuns < 2 ? [{ deploymentId: "r1", status: "running" }] : [{ deploymentId: "r1", status: "done" }]),
      "schedule.delete": () => true,
      "schedule.create": () => ({ scheduleId: "s2" }),
      "schedule.runManually": () => ({ status: "done", deploymentId: "r2" }),
    });
    expect(await platform.runCommand("a1", "node migrate.js")).toEqual({ ok: true });
    expect(leftoverRuns).toBe(2);
    expect(called("schedule.delete").map((c) => c.input.scheduleId)).toEqual(["old", "s2"]);
    expect(called("schedule.create")[0]?.input).toMatchObject({
      command: "node migrate.js",
      scheduleType: "application",
      applicationId: "a1",
      enabled: false,
    });
  });

  it("runCommand:失败时返回这次执行的日志,任务照样删掉", async () => {
    const { platform, called } = fakeDokploy({
      "schedule.list": () => [],
      "schedule.create": () => ({ scheduleId: "s1" }),
      "schedule.runManually": () => ({ status: "error", deploymentId: "r1" }),
      "deployment.readLogs": () => 'relation "items" already exists',
      "schedule.delete": () => true,
    });
    expect(await platform.runCommand("a1", "node migrate.js")).toEqual({ ok: false, reason: "command", logs: 'relation "items" already exists' });
    expect(called("schedule.delete")).toHaveLength(1);
  });

  it("backupDatabase:在服务器上执行 pg_dump,写 script 字段,返回备份文件路径", async () => {
    const { client, called } = fakeDokploy({
      "postgres.one": () => ({
        postgresId: "pg1",
        appName: "ledger-db-x1",
        databaseName: "app",
        databaseUser: "app",
        databasePassword: "pw",
        applicationStatus: "done",
      }),
      "schedule.create": () => ({ scheduleId: "s1" }),
      "schedule.runManually": () => ({ status: "done", deploymentId: "r1" }),
      "schedule.delete": () => true,
    });
    const platform = new DokployPlatform(client, { isolateApps: false, now: () => new Date("2026-11-17T08:00:00.000Z") });
    const file = await platform.backupDatabase("pg1", "ledger");
    expect(file).toBe("/etc/dokploy/ferry-backups/ledger-db-x1/2026-11-17T08-00-00-000Z.sql.gz");
    const input = called("schedule.create")[0]?.input;
    expect(input).toMatchObject({ scheduleType: "dokploy-server", shellType: "bash", enabled: false });
    const script = input?.script as string;
    expect(script).toContain("set -euo pipefail");
    expect(script).toContain("name=^ledger-db-x1\\.");
    expect(script).toContain("pg_dump -U app -d app | gzip > " + file + ".tmp");
    expect(script).toContain(`trap 'rm -f ${file}.tmp' ERR`);
    // 默认只保留最新 5 份
    expect(script).toContain("ls -1 /etc/dokploy/ferry-backups/ledger-db-x1/*.sql.gz | sort -r | tail -n +6 | xargs -r rm -f");
    expect(script).not.toContain("p@ss");
  });

  it("backupDatabase:失败时抛出不含细节的错误,名称里有特殊字符时拒绝执行", async () => {
    let pg = { ...PG };
    const { platform, called } = fakeDokploy({
      "postgres.one": () => pg,
      "schedule.create": () => ({ scheduleId: "s1" }),
      "schedule.runManually": () => ({ status: "error", deploymentId: "r1" }),
      "deployment.readLogs": () => "pg_dump: error: connection failed",
      "schedule.delete": () => true,
    });
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      await expect(platform.backupDatabase("pg1", "ledger")).rejects.toThrow("迁移前备份数据库失败");
    } finally {
      console.error = original;
    }
    expect(errors).toHaveLength(1);
    expect(called("schedule.delete")).toHaveLength(1);

    pg = { ...PG, databaseUser: "app; rm -rf /" };
    await expect(platform.backupDatabase("pg1", "ledger")).rejects.toThrow("不支持的字符");
    expect(called("schedule.create")).toHaveLength(1);
  });
});

describe("DokployPlatform:应用的文件目录(任务 5.11)", () => {
  function filesPlatform(mounts: unknown[], runStatus = "done") {
    let deployed = false;
    return fakeDokploy({
      "application.one": () => ({ applicationId: "a1", name: "ledger", appName: "ledger-x1", env: null, mounts }),
      "mounts.create": () => ({ mountId: "m1" }),
      "schedule.create": () => ({ scheduleId: "s1" }),
      "schedule.runManually": () => ({ status: runStatus, deploymentId: "r1" }),
      "schedule.delete": () => true,
      "deployment.readLogs": () => "",
      "deployment.all": () => (deployed ? [{ deploymentId: "d1", status: "done" }] : []),
      "application.dropDeployment": () => (deployed = true),
      "application.start": () => true,
      "docker.getServiceContainersByAppName": () => (deployed ? NEW_TASK_RUNNING() : []),
    });
  }

  it("部署前先建好卷再挂到 /data;已经挂了的不再动", async () => {
    const first = filesPlatform([]);
    expect(await first.platform.deploy("a1", ARCHIVE)).toEqual({ ok: true });
    expect(first.called("mounts.create").map((c) => c.input)).toEqual([
      { type: "volume", volumeName: "ferry-files-ledger", mountPath: "/data", serviceType: "application", serviceId: "a1" },
    ]);
    expect(String(first.called("schedule.create")[0]?.input.script)).toContain("docker volume create ferry-files-ledger");
    const order = first.calls.map((c) => c.procedure);
    expect(order.indexOf("schedule.create")).toBeLessThan(order.indexOf("mounts.create"));
    expect(order.indexOf("mounts.create")).toBeLessThan(order.indexOf("application.dropDeployment"));

    const again = filesPlatform([{ type: "volume", volumeName: "ferry-files-ledger", mountPath: "/data" }]);
    expect(await again.platform.deploy("a1", ARCHIVE)).toEqual({ ok: true });
    expect(again.called("mounts.create")).toEqual([]);
  });

  it("卷建不好时不部署", async () => {
    const { platform, called } = filesPlatform([], "error");
    const original = console.error;
    console.error = () => {};
    try {
      await expect(platform.deploy("a1", ARCHIVE)).rejects.toThrow("准备应用 ledger 的文件目录失败");
    } finally {
      console.error = original;
    }
    expect([called("mounts.create"), called("application.dropDeployment")]).toEqual([[], []]);
  });

  it("恢复停用的应用前确认卷还在、应用能写", async () => {
    const mounted = filesPlatform([{ type: "volume", volumeName: "ferry-files-ledger", mountPath: "/data" }]);
    await mounted.platform.startApp("a1");
    expect(mounted.calls.map((c) => c.procedure).filter((p) => p === "schedule.create" || p === "application.start")).toEqual(["schedule.create", "application.start"]);
    const old = filesPlatform([]);
    await old.platform.startApp("a1");
    expect(old.called("schedule.create")).toEqual([]);
  });
});

describe("DokployPlatform:下线", () => {
  it("removeApp:先删残留的命令任务,再删应用,等容器停掉;查询容器报错也算已停止", async () => {
    let deleted = false;
    let taskCalls = 0;
    const { platform, called } = fakeDokploy({
      "application.one": () => ({ applicationId: "a1", appName: "ledger-x1", env: null }),
      "schedule.list": () => [
        { scheduleId: "s1", name: "ferry-command-1" },
        { scheduleId: "s2", name: "user-job" },
      ],
      "schedule.delete": () => true,
      "application.delete": () => {
        deleted = true;
        return true;
      },
      "docker.getServiceContainersByAppName": () => {
        taskCalls++;
        if (!deleted || taskCalls === 1) return [{ containerId: "t1", state: "running", currentState: "Running 1 minute ago" }];
        return new Response("no such service", { status: 500 });
      },
    });
    await platform.removeApp("a1");
    expect(called("schedule.delete").map((c) => c.input.scheduleId)).toEqual(["s1"]);
    expect(called("application.delete")).toHaveLength(1);
    expect(taskCalls).toBe(2);
  });

  it("stopDatabase:调用 postgres.stop", async () => {
    const { platform, called } = fakeDokploy({ "postgres.stop": () => true });
    await platform.stopDatabase("pg1");
    expect(called("postgres.stop")[0]?.input).toEqual({ postgresId: "pg1" });
  });
});

describe("环境变量文本", () => {
  it("解析和拼接互为逆操作,值里可以有等号,跳过注释和空行", () => {
    const env = parseEnv("# comment\nA=1\n\nB=x=y\n");
    expect(env).toEqual({ A: "1", B: "x=y" });
    expect(parseEnv(formatEnv(env))).toEqual(env);
  });

  it("dotenv 会改动的值(#、首尾空格、引号开头)加引号原样写入;普通值不加", () => {
    const env = {
      PLAIN: "postgres://u:p@db:5432/app?ssl=a=b",
      HASH: "https://example.com/hook#frag",
      SPACES: "  padded  ",
      DOUBLE: '"quoted"',
      SINGLE: "it's",
      LEAD_SINGLE: "'x' #y",
    };
    const text = formatEnv(env);
    expect(text.split("\n")).toEqual([
      "PLAIN=postgres://u:p@db:5432/app?ssl=a=b",
      "HASH='https://example.com/hook#frag'",
      "SPACES='  padded  '",
      `DOUBLE='"quoted"'`,
      "SINGLE=it's",
      "LEAD_SINGLE=`'x' #y`",
    ]);
    expect(parseEnv(text)).toEqual(env);
    expect(() => formatEnv({ BAD: "' ` #" })).toThrow("单引号和反引号");
  });

  it("setEnv 传了 keep 时整体替换:只留下 env 和 keep 里已有的变量", async () => {
    let saved = "";
    const { platform } = fakeDokploy({
      "application.one": () => ({ applicationId: "a1", env: "DATABASE_URL=pg\nPORT=3000\nOLD_SECRET=x" }),
      "application.saveEnvironment": (input) => {
        saved = input.env as string;
        return true;
      },
    });
    await platform.setEnv("a1", { NEW: "1" }, ["DATABASE_URL", "PORT"]);
    expect(parseEnv(saved)).toEqual({ DATABASE_URL: "pg", PORT: "3000", NEW: "1" });
  });
});

describe("lastStartLogs", () => {
  it("没有时间戳的日志原样返回", () => {
    expect(lastStartLogs("plain line\nanother")).toBe("plain line\nanother");
  });
  it("只启动过一次时只去掉时间戳", () => {
    expect(lastStartLogs("2026-11-18T15:52:16.1Z a\n2026-11-18T15:52:16.2Z b\n")).toBe("a\nb");
  });
});

describe("资源上限", () => {
  it("每次部署前给应用设上限,创建数据库时给数据库设上限:CPU 按纳核、内存按字节;0 表示不限", async () => {
    let uploaded = false;
    const { client, called } = fakeDokploy({
      "application.one": APP_ONE,
      "deployment.all": () => (uploaded ? [{ deploymentId: "new", status: "done" }] : []),
      "application.dropDeployment": () => {
        uploaded = true;
        return true;
      },
      "docker.getServiceContainersByAppName": () => (uploaded ? NEW_TASK_RUNNING() : []),
      "project.one": () => ({ environments: [{ environmentId: "e1", isDefault: true, applications: [], postgres: [] }] }),
      "postgres.create": () => ({ postgresId: "pg1" }),
      "postgres.one": () => ({ appName: "x-db", databaseUser: "u", databasePassword: "p", databaseName: "d", applicationStatus: "done" }),
    });
    const platform = new DokployPlatform(client, { isolateApps: false,
      pollIntervalMs: 0,
      stableMs: 0,
      sleep: async () => {},
      appLimits: { cpus: 0.5, memoryMb: 256 },
      databaseLimits: { cpus: 1, memoryMb: 0 },
    });

    expect(await platform.deploy("a1", ARCHIVE)).toEqual({ ok: true });
    await platform.createDatabase({ projectId: "p1", name: "ledger" });

    expect(called("application.update")[0]?.input).toEqual({
      applicationId: "a1",
      cpuLimit: "500000000",
      memoryLimit: String(256 * 1024 * 1024),
      cpuReservation: null,
      memoryReservation: null,
    });
    expect(called("postgres.update")[0]?.input).toMatchObject({
      postgresId: "pg1",
      cpuLimit: "1000000000",
      memoryLimit: null,
    });
  });
});

describe("删除数据库和项目", () => {
  const PG_ONE = { appName: "ledger-db-x1", databaseUser: "app", databasePassword: "p", databaseName: "app", applicationStatus: "idle" };
  const schedule = (status: string) => ({
    "schedule.create": () => ({ scheduleId: "s1" }),
    "schedule.runManually": () => ({ status, deploymentId: "d1" }),
    "deployment.readLogs": () => "数据卷删不掉",
    "schedule.delete": () => true,
  });

  it("先停数据库、在服务器上删数据卷和备份,最后才删记录", async () => {
    const { platform, calls, called } = fakeDokploy({
      "postgres.one": () => PG_ONE,
      "postgres.stop": () => true,
      "postgres.remove": () => true,
      ...schedule("done"),
    });
    await platform.deleteDatabase("pg1");
    const order = calls.map((c) => c.procedure).filter((p) => /^(postgres\.(stop|remove)|schedule\.runManually)$/.test(p));
    expect(order).toEqual(["postgres.stop", "schedule.runManually", "postgres.remove"]);
    const script = String(called("schedule.create")[0]?.input.script);
    // 出错就停,不会在删备份失败时报成功;数据卷名从数据库服务的配置里读
    expect(script.split("\n")[0]).toBe("set -eu");
    expect(script).toContain("docker service inspect ledger-db-x1 --format");
    expect(script).toContain('vols="ledger-db-x1-data"');
    expect(script).toContain('docker volume rm "$v"');
    expect(script).toContain("rm -rf -- /etc/dokploy/ferry-backups/ledger-db-x1");
    expect(called("schedule.create")[0]?.input).toMatchObject({ scheduleType: "dokploy-server" });
  });

  it("服务器上删数据失败时不删记录,再调用一次能接着做", async () => {
    const { platform, called } = fakeDokploy({
      "postgres.one": () => PG_ONE,
      "postgres.stop": () => true,
      "postgres.remove": () => true,
      ...schedule("error"),
    });
    await expect(platform.deleteDatabase("pg1")).rejects.toThrow("删除数据库的数据失败");
    expect(called("postgres.remove")).toHaveLength(0);
  });

  it("已经删掉的数据库和项目不报错", async () => {
    const notFound = () => new Response('{"message":"not found"}', { status: 404 });
    const { platform, called } = fakeDokploy({ "postgres.one": notFound, "project.remove": notFound });
    await platform.deleteDatabase("gone");
    await platform.deleteProject("gone");
    expect(called("postgres.stop")).toHaveLength(0);
  });

  it("备份目录里有 .. 时拒绝删除", async () => {
    const { client, called } = fakeDokploy({ "postgres.one": () => PG_ONE });
    const platform = new DokployPlatform(client, { isolateApps: false, backupRoot: "/etc/dokploy/../..", sleep: async () => {} });
    await expect(platform.deleteDatabase("pg1")).rejects.toThrow("备份目录不安全");
    expect(called("postgres.stop")).toHaveLength(0);
  });

  it("应用已经删掉时,removeApp 当作完成(删除应用中途失败后重试)", async () => {
    const { platform, called } = fakeDokploy({
      "application.one": () => new Response('{"message":"not found"}', { status: 404 }),
    });
    await platform.removeApp("gone");
    expect(called("application.delete")).toHaveLength(0);
  });

  it("名称可能拼出上级目录时拒绝删除,不执行任何脚本", async () => {
    const { platform, called } = fakeDokploy({ "postgres.one": () => ({ ...PG_ONE, appName: ".." }) });
    await expect(platform.deleteDatabase("pg1")).rejects.toThrow("不支持的字符");
    expect(called("schedule.create")).toHaveLength(0);
  });
});

describe("按版本留镜像、切换镜像(任务 5.3)", () => {
  /** 假 Dokploy:missing 表示要切换的镜像已经不在了;reload 之后才出现新容器 */
  function world(options: { missing?: boolean; crash?: boolean; script?: string } = {}) {
    let updated = false;
    const update = () => (updated = true);
    const tasks = () => (options.crash ? ["t1", "t2"].map((id) => ({ containerId: id, state: "shutdown", currentState: "Failed 1 second ago" })) : NEW_TASK_RUNNING());
    const fake = fakeDokploy({
      "application.one": APP_ONE,
      "deployment.all": () => (updated ? [{ deploymentId: "new", status: "done" }] : []),
      "application.dropDeployment": update,
      "application.reload": update,
      "application.readLogs": () => "",
      "docker.getServiceContainersByAppName": () => (updated ? tasks() : []),
      "schedule.create": () => ({ scheduleId: "s1" }),
      "schedule.runManually": () => ({ status: options.script ?? "done", deploymentId: "d1" }),
      // Dokploy 的任务日志里可能带着脚本本身,只认单独一行的标记
      "deployment.readLogs": () => `docker image inspect x || echo FERRY_IMAGE_MISSING\n${options.missing ? "FERRY_IMAGE_MISSING\n" : ""}`,
      "schedule.delete": () => true,
    });
    const scripts = () => fake.called("schedule.create").map((c) => String(c.input.script));
    return { ...fake, scripts };
  }

  it("部署成功后给镜像打上版本标签;启动即崩溃的不打", async () => {
    const ok = world();
    expect(await ok.platform.deploy("a1", ARCHIVE)).toEqual({ ok: true });
    expect(ok.scripts()).toEqual(["set -eu\ndocker tag ledger-x1:latest ledger-x1:ferry-v1"]);

    const crashed = world({ crash: true });
    expect(await crashed.platform.deploy("a1", ARCHIVE)).toMatchObject({ ok: false, reason: "start" });
    expect(crashed.scripts().filter((s) => s.includes("docker tag"))).toEqual([]);
  });

  it("打标签失败不影响部署结果", async () => {
    const { platform } = world({ script: "error" });
    expect(await platform.deploy("a1", ARCHIVE)).toEqual({ ok: true });
  });

  it("切换:latest 指回那个版本的镜像,再 reload,不上传、不构建", async () => {
    const { platform, called, scripts, calls } = world();
    expect(await platform.switchVersion("a1", "v1")).toEqual({ ok: true });
    expect(scripts().at(-1)).toBe("set -eu\ndocker tag ledger-x1:ferry-v1 ledger-x1:latest");
    expect(called("application.reload")[0]?.input).toEqual({ applicationId: "a1", appName: "ledger-x1" });
    expect(called("application.dropDeployment")).toHaveLength(0);
    // 资源上限在更新服务之前设好
    const order = calls.map((c) => c.procedure);
    expect(order.indexOf("application.update")).toBeLessThan(order.indexOf("application.reload"));
  });

  it("镜像不在了:返回 undefined,线上什么都没动", async () => {
    const { platform, called, scripts } = world({ missing: true });
    expect(await platform.switchVersion("a1", "v1")).toBeUndefined();
    expect(scripts().filter((s) => s.includes("docker tag"))).toEqual([]);
    expect(called("application.update")).toHaveLength(0);
    expect(called("application.reload")).toHaveLength(0);
  });

  it("切换过去的版本启动即崩溃:返回失败", async () => {
    const { platform } = world({ crash: true });
    expect(await platform.switchVersion("a1", "v1")).toMatchObject({ ok: false, reason: "start" });
  });

  it("清理:只留下给出的版本;版本号不安全时不执行脚本", async () => {
    const { platform, scripts, called } = world();
    await platform.pruneImages("a1", ["v2", "v3"]);
    expect(scripts()[0]).toContain("--filter 'reference=ledger-x1:ferry-*'");
    expect(scripts()[0]).toContain('case "$image" in ledger-x1:ferry-v2|ledger-x1:ferry-v3) continue;; esac');
    await expect(platform.pruneImages("a1", ["v1; rm -rf /"])).rejects.toThrow("不合法");
    await expect(platform.switchVersion("a1", "$(id)")).rejects.toThrow("不合法");
    expect(called("schedule.create")).toHaveLength(1);
  });

  it("keepImages 关掉时不打标签、不切换、不清理", async () => {
    const { client, called } = world();
    const platform = new DokployPlatform(client, { isolateApps: false, keepImages: false, pollIntervalMs: 0, stableMs: 0, sleep: async () => {} });
    expect(await platform.deploy("a1", ARCHIVE)).toEqual({ ok: true });
    expect(await platform.switchVersion("a1", "v1")).toBeUndefined();
    await platform.pruneImages("a1", []);
    expect(called("schedule.create")).toHaveLength(0);
  });

  it("接管每晚清理:开着才关;自己清理时留下应用镜像", async () => {
    let enabled = true;
    const { platform, called } = fakeDokploy({
      "settings.getWebServerSettings": () => ({ enableDockerCleanup: enabled }),
      "settings.updateDockerCleanup": (input) => ((enabled = input.enableDockerCleanup as boolean), true),
      "schedule.create": () => ({ scheduleId: "s1" }),
      "schedule.runManually": () => ({ status: "done" }),
      "schedule.delete": () => true,
    });
    expect(await platform.takeOverDockerCleanup()).toBe(true);
    expect(await platform.takeOverDockerCleanup()).toBe(false);
    expect(called("settings.updateDockerCleanup").map((c) => c.input)).toEqual([{ enableDockerCleanup: false }]);
    await platform.cleanupDocker();
    expect(called("schedule.create")[0]?.input.script).toContain("docker image prune --all --force --filter 'label!=ferry.app'");
  });
});

describe("网络隔离", () => {
  const scheduleOk = (status = "done") => ({
    "schedule.create": () => ({ scheduleId: "s1" }),
    "schedule.runManually": () => ({ status, deploymentId: "d1" }),
    "deployment.readLogs": () => "网络 ferry-ledger 不存在",
    "schedule.delete": () => true,
  });
  const traefikOn = (...nets: string[]) => ({
    "docker.getConfig": () => ({ NetworkSettings: { Networks: Object.fromEntries(["bridge", ...nets].map((n) => [n, {}])) } }),
  });

  /** 假 Dokploy:应用 ledger,可选一个数据库;postgres.update 会改数据库记录,方便看挪网络的过程 */
  function world(options: { networks?: { networkId: string; name: string }[]; db?: { networkIds: string[]; detach: boolean }; build?: "done" | "error"; traefik?: string[]; script?: string; appNetworks?: string[] } = {}) {
    let uploaded = false;
    const db = options.db && { postgresId: "pg1", appName: "ledger-db-x1", applicationStatus: "done", networkIds: [...options.db.networkIds], detachDokployNetwork: options.db.detach };
    const handlers: Record<string, Handler> = {
      "application.one": () => ({ ...APP_ONE(), name: "ledger", networkIds: options.appNetworks ?? [] }),
      "deployment.all": () => (uploaded ? [{ deploymentId: "new", status: options.build ?? "done" }] : []),
      "application.dropDeployment": () => {
        uploaded = true;
        return true;
      },
      "docker.getServiceContainersByAppName": () => (uploaded ? NEW_TASK_RUNNING() : []),
      "network.all": () => options.networks ?? [],
      "network.create": () => ({ networkId: "net1", name: "ferry-ledger" }),
      "postgres.one": () => db,
      "postgres.update": (input) => {
        Object.assign(db!, { networkIds: input.networkIds, detachDokployNetwork: input.detachDokployNetwork });
        return true;
      },
      "postgres.deploy": () => true,
      ...traefikOn(...(options.traefik ?? [])),
      ...scheduleOk(options.script ?? "done"),
    };
    const fake = fakeDokploy(handlers);
    const platform = new DokployPlatform(fake.client, { pollIntervalMs: 0, stableMs: 0, sleep: async () => {} });
    const order = () => fake.calls.map((c) => c.procedure).filter((p) => !/^(deployment\.all|docker\.getServiceContainers|application\.one|network\.all|postgres\.one)/.test(p));
    return { ...fake, platform, db, order };
  }

  it("先建网络、把 Traefik 接进去,再部署;应用离开 dokploy-network", async () => {
    const { platform, called, order } = world();
    expect(await platform.deploy("a1", ARCHIVE)).toEqual({ ok: true });
    expect(called("network.create")[0]?.input).toMatchObject({ name: "ferry-ledger", driver: "overlay", attachable: true });
    expect(called("application.update")[0]?.input).toMatchObject({ networkIds: ["net1"], detachDokployNetwork: true });
    const steps = order();
    expect(steps.indexOf("schedule.runManually")).toBeLessThan(steps.indexOf("application.dropDeployment"));
    expect(String(called("schedule.create")[0]?.input.script)).toContain("for n in ferry-ledger; do");
  });

  it("Traefik 已经在这个网络里就不跑脚本;网络已有就复用;管理员另加的网络保留", async () => {
    const { platform, called } = world({ networks: [{ networkId: "old", name: "ferry-ledger" }], traefik: ["ferry-ledger"], appNetworks: ["extra"] });
    await platform.deploy("a1", ARCHIVE);
    expect(called("network.create")).toHaveLength(0);
    expect(called("schedule.create").filter((c) => c.input.command === "ferry-network")).toHaveLength(0);
    expect(called("application.update")[0]?.input).toMatchObject({ networkIds: ["extra", "old"] });
  });

  it("Traefik 接不进去时不部署,线上版本不受影响,按平台问题失败", async () => {
    const { platform, called } = world({ script: "error" });
    expect(await platform.deploy("a1", ARCHIVE)).toMatchObject({ ok: false, reason: "platform" });
    expect(called("application.dropDeployment")).toHaveLength(0);
  });

  it("挪数据库分两步:部署前先同时在新旧网络里,新版本跑起来后才离开 dokploy-network", async () => {
    const { platform, called, db } = world({ db: { networkIds: [], detach: false } });
    expect(await platform.deploy("a1", ARCHIVE, { databaseId: "pg1" })).toEqual({ ok: true });
    const updates = called("postgres.update").map((c) => c.input);
    expect(updates).toEqual([
      { postgresId: "pg1", networkIds: ["net1"], detachDokployNetwork: false },
      { postgresId: "pg1", networkIds: ["net1"], detachDokployNetwork: true },
    ]);
    expect(called("postgres.deploy")).toHaveLength(2);
    expect(db).toMatchObject({ networkIds: ["net1"], detachDokployNetwork: true });
  });

  it("构建失败时数据库留在两个网络里,线上的旧版本照样连得上;已经隔离的数据库不再重启", async () => {
    const failed = world({ db: { networkIds: [], detach: false }, build: "error" });
    expect(await failed.platform.deploy("a1", ARCHIVE, { databaseId: "pg1" })).toMatchObject({ ok: false, reason: "build" });
    expect(failed.db).toMatchObject({ networkIds: ["net1"], detachDokployNetwork: false });

    const settled = world({ networks: [{ networkId: "net1", name: "ferry-ledger" }], traefik: ["ferry-ledger"], db: { networkIds: ["net1", "monitoring"], detach: true } });
    await settled.platform.deploy("a1", ARCHIVE, { databaseId: "pg1" });
    expect(settled.called("postgres.update")).toHaveLength(0);
    expect(settled.called("postgres.deploy")).toHaveLength(0);
  });

  it("Docker 里已有同名网络(Dokploy 建不了)时,把它导入后使用", async () => {
    let imported = false;
    const fake = fakeDokploy({
      "network.all": () => (imported ? [{ networkId: "imp", name: "ferry-ledger" }] : []),
      "network.create": () => new Response('{"message":"network with name ferry-ledger already exists"}', { status: 400 }),
      "network.import": (input) => {
        imported = true;
        expect(input).toEqual({ names: ["ferry-ledger"] });
        return true;
      },
      "project.one": () => ({ environments: [{ environmentId: "e1", isDefault: true, applications: [], postgres: [] }] }),
      "postgres.create": () => ({ postgresId: "pg1" }),
      "postgres.one": () => ({ appName: "ledger-db-x1", databaseUser: "u", databasePassword: "p", databaseName: "d", applicationStatus: "done" }),
    });
    await new DokployPlatform(fake.client, { sleep: async () => {} }).createDatabase({ projectId: "p1", name: "ledger" });
    expect(fake.called("postgres.update")[0]?.input).toMatchObject({ networkIds: ["imp"], detachDokployNetwork: true });
  });

  it("已有的数据库在建库这一步不挪网络(由部署时和应用一起挪)", async () => {
    const fake = fakeDokploy({
      "project.one": () => ({ environments: [{ environmentId: "e1", isDefault: true, applications: [], postgres: [{ postgresId: "pg1", name: "ledger-db" }] }] }),
      "postgres.one": () => ({ appName: "ledger-db-x1", databaseUser: "u", databasePassword: "p", databaseName: "d", applicationStatus: "done" }),
    });
    await new DokployPlatform(fake.client, { sleep: async () => {} }).createDatabase({ projectId: "p1", name: "ledger" });
    expect(fake.called("postgres.update")[0]?.input).not.toHaveProperty("networkIds");
    expect(fake.called("network.all")).toHaveLength(0);
  });

  it("把 Traefik 接入 Ferry 自己的应用的网络:不接别人建的 ferry- 网络,已经接入的跳过;管理接口开着时提醒", async () => {
    const { client, called } = fakeDokploy({
      "settings.readTraefikConfig": () => "api:\n  insecure: true\n",
      "network.all": () => [
        { networkId: "n1", name: "ferry-a" },
        { networkId: "n2", name: "ferry-internal" },
        { networkId: "n3", name: "ferry-b" },
      ],
      ...traefikOn("ferry-a"),
      ...scheduleOk(),
    });
    const result = await new DokployPlatform(client, { sleep: async () => {} }).ensureGatewayNetworks(["a", "b", "gone"]);
    expect(result.networks).toBe(2);
    expect(result.warnings[0]).toContain("api.insecure");
    expect(String(called("schedule.create")[0]?.input.script)).toContain("for n in ferry-b; do");
  });

  it("全都接好了就不跑脚本", async () => {
    const { client, called } = fakeDokploy({
      "settings.readTraefikConfig": () => "api:\n  insecure: false\n",
      "network.all": () => [{ networkId: "n1", name: "ferry-a" }],
      ...traefikOn("ferry-a"),
    });
    expect(await new DokployPlatform(client, { sleep: async () => {} }).ensureGatewayNetworks(["a"])).toEqual({ networks: 1, warnings: [] });
    expect(called("schedule.create")).toHaveLength(0);
  });

  it("删除应用的网络:先断开 Traefik 再删;没有这个网络时什么都不做", async () => {
    const present = fakeDokploy({ "network.all": () => [{ networkId: "n1", name: "ferry-ledger" }], "network.remove": () => true, ...scheduleOk() });
    await new DokployPlatform(present.client, { sleep: async () => {} }).deleteAppNetwork("ledger");
    expect(String(present.called("schedule.create")[0]?.input.script)).toContain("docker network disconnect ferry-ledger dokploy-traefik");
    expect(present.called("network.remove")[0]?.input).toEqual({ networkId: "n1" });

    const absent = fakeDokploy({ "network.all": () => [] });
    await new DokployPlatform(absent.client, { sleep: async () => {} }).deleteAppNetwork("ledger");
    expect(absent.called("schedule.create")).toHaveLength(0);
  });

  it("cleanupServerSchedules:定时备份中途退出留下的任务(ferry-backup-daily-*)也会回收", async () => {
    const nowMs = Date.parse("2026-12-11T10:00:00.000Z");
    const { client, called } = fakeDokploy({
      "schedule.list": () => [
        { scheduleId: "daily-left", name: `ferry-backup-daily-${nowMs - 45 * 60_000}-3`, enabled: false, deployments: [] },
        { scheduleId: "admin-named", name: "ferry-backup-daily", enabled: false, createdAt: "2026-11-01T00:00:00.000Z", deployments: [] },
      ],
      "schedule.delete": () => true,
    });
    const platform = new DokployPlatform(client, { isolateApps: false, sleep: async () => {}, now: () => new Date(nowMs) });
    expect(await platform.cleanupServerSchedules({ minAgeMs: 30 * 60_000 })).toBe(1);
    expect(called("schedule.delete").map((c) => c.input.scheduleId)).toEqual(["daily-left"]);
  });

  it("cleanupServerSchedules:防跨网创建竞态、跳过管理员自建/启用中/超时未停任务,单条报错不阻塞后续回收", async () => {
    let nowMs = Date.parse("2026-11-28T10:00:00.000Z");
    let runningChecks = 0;
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => (releaseCreate = r));
    let enteredCreate!: () => void;
    const createStarted = new Promise<void>((r) => (enteredCreate = r));
    let creatingName = "";

    const { client, called } = fakeDokploy({
      "postgres.one": () => ({
        postgresId: "pg1",
        appName: "ledger-db-x1",
        databaseName: "app",
        databaseUser: "app",
        databasePassword: "pw",
        applicationStatus: "done",
      }),
      "schedule.create": async (input) => {
        creatingName = String((input as { name: string }).name);
        enteredCreate();
        // 模拟服务端已落库、HTTP 响应尚未返回给 Ferry 的跨网络窗口
        await createGate;
        return { scheduleId: "in-flight-created", name: creatingName };
      },
      "schedule.runManually": async () => ({ status: "done", deploymentId: "d-active" }),
      "schedule.list": () => [
        // 1) 正在创建中(Ferry 尚未收到 scheduleId,但前置登记了 activeScheduleNames):minAgeMs=0 也绝不能误删
        { scheduleId: "server-assigned-id", name: creatingName, enabled: false, cronExpression: "0 0 1 1 *", deployments: [] },
        // 2) 上次崩溃留下的超龄任务,且还在 running:等它变成 done 后删掉
        { scheduleId: "stale-running", name: `ferry-backup-${nowMs - 45 * 60_000}-1`, enabled: false, deployments: [{ deploymentId: "d1", status: "running" }] },
        // 3) 仍在 running 且查询报错的任务:保守跳过,绝不强行删除截断 pg_dump
        { scheduleId: "still-running-err", name: `ferry-backup-${nowMs - 50 * 60_000}-2`, enabled: false, deployments: [{ deploymentId: "d-err", status: "running" }] },
        // 4) 单条删除报 500:记录日志后继续删后面的任务,不队头阻塞
        { scheduleId: "delete-500", name: `ferry-backup-net-${nowMs - 55 * 60_000}`, enabled: false, deployments: [] },
        // 5) 上次崩溃留下的日志读取临时任务(已结束):正常删掉
        { scheduleId: "stale-logs", name: `ferry-command-logs-${nowMs - 40 * 60_000}`, enabled: false, deployments: [{ deploymentId: "d2", status: "done" }] },
        // 6) 刚创建未满 minAgeMs 的任务:跳过
        { scheduleId: "recent", name: `ferry-backup-net-${nowMs - 5 * 60_000}`, enabled: false, deployments: [] },
        // 7) 管理员手动建的名为 ferry-backup-daily 或 enabled=true 的常驻定时任务:绝不触碰
        { scheduleId: "admin-named", name: "ferry-backup-daily", enabled: false, createdAt: "2026-11-01T00:00:00.000Z", deployments: [] },
        { scheduleId: "admin-enabled", name: `ferry-backup-${nowMs - 90 * 60_000}`, enabled: true, deployments: [] },
      ],
      "deployment.allByType": (input) => {
        if ((input as { id: string }).id === "still-running-err") return new Response("rpc blip", { status: 502 });
        return ++runningChecks < 2 ? [{ deploymentId: "d1", status: "running" }] : [{ deploymentId: "d1", status: "done" }];
      },
      "schedule.delete": (input) => {
        const id = (input as { scheduleId: string }).scheduleId;
        if (id === "delete-500") return new Response("internal", { status: 500 });
        return true;
      },
    });

    const platform = new DokployPlatform(client, {
      isolateApps: false,
      sleep: async () => {},
      now: () => new Date(nowMs),
    });
    const backupTask = platform.backupDatabase("pg1", "ledger");
    await createStarted;

    // 先测 minAgeMs=0(启动模式):creatingName 因前置登记不会被误删
    const originalError = console.error;
    console.error = () => {};
    let removed: number;
    try {
      removed = await platform.cleanupServerSchedules({ minAgeMs: 30 * 60_000 });
    } finally {
      console.error = originalError;
    }
    expect(removed).toBe(2); // stale-running 与 stale-logs 成功删除
    expect(runningChecks).toBe(2);
    expect(called("schedule.list")[0]?.input).toEqual({ id: "dokploy-server", scheduleType: "dokploy-server" });
    expect(called("schedule.delete").map((c) => c.input.scheduleId)).toEqual(["stale-running", "delete-500", "stale-logs"]);

    releaseCreate();
    await backupTask;
  });
});

describe("describeExitedContainer", () => {
  const state = (exitCode: number, oom = false) =>
    [
      `FERRY_STATE "ExitCode": ${exitCode},`,
      `FERRY_STATE "OOMKilled": ${oom},`,
      'FERRY_STATE "StartedAt": "2026-11-23T11:25:35.711935427Z",',
      'FERRY_STATE "FinishedAt": "2026-11-23T11:25:35.907137885Z",',
    ];

  it("退出码 0、没有输出:给出退出码、运行时长,并说明多半是没有调用 listen", () => {
    const text = describeExitedContainer(["Initializing schedule", ...state(0), "✅ done"].join("\n"))!;
    expect(text).toContain("退出码 0");
    expect(text).toContain("运行了约 0.2 秒");
    expect(text).toContain("没有任何输出");
    expect(text).toContain("server.listen");
  });

  it("有输出时附上最后一次启动的输出;内存超限时说明原因", () => {
    const text = describeExitedContainer(
      [...state(137, true), "2026-11-23T11:25:35.800Z FATAL ERROR: heap out of memory"].join("\n"),
    )!;
    expect(text).toContain("退出码 137");
    expect(text).toContain("内存上限");
    expect(text).toContain("FATAL ERROR: heap out of memory");
    expect(text).not.toContain("server.listen");
  });

  it("其他退出码只列事实,不猜原因", () => {
    const text = describeExitedContainer([...state(1), "2026-11-23T11:25:35.800Z Error: boom"].join("\n"))!;
    expect(text.split("\n")[0]).toBe("(应用启动后退出,退出码 1,运行了约 0.2 秒;下面是它最后一次启动的输出)");
    expect(text).toContain("Error: boom");
  });

  it("容器被反复重启时并进同一行说明,不出现两行开头", () => {
    const text = describeExitedContainer(
      [...state(1), "2026-11-23T11:25:30.000Z Error: first", "2026-11-23T11:25:35.800Z Error: boom"].join("\n"),
    )!;
    expect(text.split("\n")[0]).toBe("(应用启动后退出,退出码 1,运行了约 0.2 秒,被反复重启;下面是它最后一次启动的输出)");
    expect(text).not.toContain("容器启动后退出");
    expect(text).toContain("Error: boom");
    expect(text).not.toContain("Error: first");
  });

  it("没有找到退出的容器时返回 undefined", () => {
    expect(describeExitedContainer("Initializing schedule\n✅ done")).toBeUndefined();
  });
});
