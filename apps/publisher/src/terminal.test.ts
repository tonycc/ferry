import { describe, expect, it } from "vitest";
import { describeDatabase, formatPinoLine, formatStartupSummary, StartupNotices, type StartupSummary } from "./terminal";
import { describeErrorBody } from "./adapters/dokploy-client";

const at = new Date(2026, 10, 30, 9, 5, 7).getTime();

describe("formatPinoLine", () => {
  it("普通日志:时间 级别 内容,附带额外字段", () => {
    expect(formatPinoLine(JSON.stringify({ level: 30, time: at, pid: 1, hostname: "h", msg: "继续执行", releases: ["r1"] }))).toBe(
      '09:05:07 INFO  继续执行 releases=["r1"]',
    );
    expect(formatPinoLine(JSON.stringify({ level: 50, time: at, msg: "清理失败" }))).toBe("09:05:07 ERROR 清理失败");
  });

  it("请求日志:不显示 incoming request,request completed 压成一行", () => {
    expect(formatPinoLine(JSON.stringify({ level: 30, time: at, msg: "incoming request", req: { method: "GET", url: "/" } }))).toBeUndefined();
    expect(
      formatPinoLine(
        JSON.stringify({ level: 30, time: at, msg: "request completed", req: { method: "GET", url: "/api/apps" }, res: { statusCode: 200 }, responseTime: 12.4 }),
      ),
    ).toBe("09:05:07 INFO  GET /api/apps 200 12ms");
    expect(
      formatPinoLine(JSON.stringify({ level: 30, time: at, msg: "request completed", req: { method: "POST", url: "/mcp" }, res: { statusCode: 500 } })),
    ).toBe("09:05:07 ERROR POST /mcp 500");
  });

  it("Fastify 的 request completed 不带 req:按 reqId 从 incoming request 取方法和路径;成功的 /healthz 不显示", () => {
    const requests = new Map<string, { method?: string; url?: string }>();
    const line = (record: object) => formatPinoLine(JSON.stringify({ level: 30, time: at, ...record }), false, requests);
    expect(line({ msg: "incoming request", reqId: "req-1", req: { method: "GET", url: "/console/" } })).toBeUndefined();
    expect(line({ msg: "request completed", reqId: "req-1", res: { statusCode: 304 }, responseTime: 1 })).toBe("09:05:07 INFO  GET /console/ 304 1ms");
    expect(requests.size).toBe(0);
    line({ msg: "incoming request", reqId: "req-2", req: { method: "GET", url: "/healthz" } });
    expect(line({ msg: "request completed", reqId: "req-2", res: { statusCode: 200 } })).toBeUndefined();
    line({ msg: "incoming request", reqId: "req-3", req: { method: "GET", url: "/healthz" } });
    expect(line({ msg: "request completed", reqId: "req-3", res: { statusCode: 503 } })).toBe("09:05:07 ERROR GET /healthz 503");
  });

  it("request errored:同样取出方法和路径并删掉记录,带上出错原因", () => {
    const requests = new Map<string, { method?: string; url?: string }>();
    const line = (record: object) => formatPinoLine(JSON.stringify({ time: at, ...record }), false, requests);
    line({ level: 30, msg: "incoming request", reqId: "req-9", req: { method: "GET", url: "/api/apps" } });
    expect(line({ level: 50, msg: "request errored", reqId: "req-9", res: { statusCode: 200 }, err: { message: "socket hang up" } })).toBe(
      "09:05:07 ERROR GET /api/apps 200 出错: socket hang up",
    );
    expect(requests.size).toBe(0);
    line({ level: 30, msg: "incoming request", reqId: "req-10", req: { method: "GET", url: "/healthz" } });
    expect(line({ level: 50, msg: "request errored", reqId: "req-10", res: { statusCode: 200 }, err: { message: "aborted" } })).toBe(
      "09:05:07 ERROR GET /healthz 200 出错: aborted",
    );
  });

  it("错误带上堆栈;不是 JSON 的行原样输出", () => {
    const line = formatPinoLine(JSON.stringify({ level: 50, time: at, msg: "出错", err: { message: "boom", stack: "Error: boom\n    at x" } }));
    expect(line).toBe("09:05:07 ERROR 出错\nError: boom\n    at x");
    expect(formatPinoLine("plain text\n")).toBe("plain text");
  });
});

describe("StartupNotices", () => {
  it("立即输出完整说明,摘要里用短句", () => {
    const printed: string[] = [];
    const notices = new StartupNotices(false, (line) => printed.push(line));
    notices.warn("短句", "完整说明");
    notices.warn("只有一句");
    notices.info("设置码在某文件");
    expect(printed).toEqual(["完整说明", "只有一句", "设置码在某文件"]);
    expect(notices.warnings.map((w) => w.summary)).toEqual(["短句", "只有一句"]);
  });
});

describe("describeDatabase", () => {
  it("不显示用户名和密码", () => {
    expect(describeDatabase("postgres://ferry:ferry-dev@127.0.0.1:55432/ferry")).toBe("PostgreSQL 127.0.0.1:55432/ferry");
    expect(describeDatabase("not a url")).toBe("PostgreSQL");
  });
});

describe("describeErrorBody", () => {
  it("校验错误只留 message 和字段;其他内容原样截断", () => {
    const body = JSON.stringify({
      message: "Input validation failed",
      code: "BAD_REQUEST",
      data: { zodError: { formErrors: [], fieldErrors: { id: ["Invalid input: expected string, received undefined"] } } },
      issues: [{ path: ["id"] }],
    });
    expect(describeErrorBody(body)).toBe("Input validation failed(id: Invalid input: expected string, received undefined)");
    expect(describeErrorBody('{"message":"Application not found"}')).toBe("Application not found");
    expect(describeErrorBody("x".repeat(3000))).toHaveLength(2000);
  });
});

describe("formatStartupSummary", () => {
  const base: StartupSummary = {
    state: "initialized",
    listen: "127.0.0.1:18081",
    ferryUrl: "http://127.0.0.1:18081",
    agentUrl: "http://127.0.0.1:18081",
    localOnlyUpload: true,
    appsUrl: "http://<应用名>.apps.localhost",
    storage: "PostgreSQL 127.0.0.1:55432/ferry",
    platform: "Dokploy http://localhost:3000",
    gateway: "ready",
    scanner: "gitleaks 8.30.1",
    notifier: "写进服务日志",
    resumed: 0,
    warnings: [],
  };

  it("已初始化:列出控制台、MCP、上传地址和各组件", () => {
    const text = formatStartupSummary(base);
    expect(text).toContain("Ferry 已启动");
    expect(text).toContain("控制台    http://127.0.0.1:18081/console/");
    expect(text).toContain("MCP       http://127.0.0.1:18081/mcp");
    expect(text).toContain("agent 在 Docker 里时设 AGENT_URL");
    expect(text).toContain("登录网关  已就绪");
    expect(text).not.toContain("警告");
    expect(text).not.toContain("设置向导");
  });

  it("未初始化:只列设置向导和设置码文件;有警告时列出", () => {
    const text = formatStartupSummary({ ...base, state: "setup", setupCodeFile: "./data/state/setup-code", gateway: undefined, warnings: ["未设置 SECRETS_KEY"] });
    expect(text).toContain("只开放设置向导");
    expect(text).toContain("设置向导  http://127.0.0.1:18081/setup");
    expect(text).toContain("./data/state/setup-code");
    expect(text).not.toContain("/console/");
    expect(text).not.toContain("登录网关");
    expect(text).toContain("警告(1)");
    expect(text).toContain("· 未设置 SECRETS_KEY");
  });

  it("登录网关:配好但有应用域名没挂上时提示", () => {
    expect(formatStartupSummary({ ...base, gatewayIssue: "1 个在线应用的域名没能挂上登录网关,这些应用可能不用登录就能访问" })).toContain(
      "登录网关  已就绪,但1 个在线应用的域名没能挂上登录网关",
    );
    expect(formatStartupSummary({ ...base, gateway: "retrying" })).toContain("配置失败,每分钟重试");
  });

  it("设了 AGENT_URL:上传和 MCP 用它,不再提示", () => {
    const text = formatStartupSummary({ ...base, agentUrl: "http://host.docker.internal:18081", localOnlyUpload: false, resumed: 2 });
    expect(text).toContain("http://host.docker.internal:18081/uploads/…");
    expect(text).not.toContain("设 AGENT_URL");
    expect(text).toContain("继续执行 2 个");
  });
});
