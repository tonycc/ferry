/**
 * 服务启动和运行时的终端输出。
 *
 * - 在终端里运行(stdout 是 TTY)时,把 Fastify 的 JSON 日志改成一行一条的可读格式;
 *   不在终端里(容器、重定向到文件)时保持 JSON,方便日志系统采集。
 * - 启动完成后打印一段摘要:现在处于什么状态、从哪里打开、各组件是否接上、有哪些需要注意的警告。
 */

const LEVELS: Record<number, { label: string; color: string }> = {
  10: { label: "TRACE", color: "90" },
  20: { label: "DEBUG", color: "90" },
  30: { label: "INFO ", color: "36" },
  40: { label: "WARN ", color: "33" },
  50: { label: "ERROR", color: "31" },
  60: { label: "FATAL", color: "31" },
};

/** 是否给终端输出加颜色:要是 TTY,且没设 NO_COLOR */
export function useColor(stream: { isTTY?: boolean } = process.stdout, env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(stream.isTTY) && !env.NO_COLOR;
}

function paint(color: boolean, code: string, text: string): string {
  return color ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function clock(time: Date): string {
  return [time.getHours(), time.getMinutes(), time.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

/** 一条日志的可读格式:时间 级别 内容 */
export function formatLine(level: number, message: string, options: { time?: Date; color?: boolean } = {}): string {
  const color = options.color ?? false;
  const meta = LEVELS[level] ?? LEVELS[30]!;
  const time = paint(color, "90", clock(options.time ?? new Date()));
  const body = level >= 40 ? paint(color, meta.color, message) : message;
  return `${time} ${paint(color, meta.color, meta.label)} ${body}`;
}

interface PinoRecord {
  level?: number;
  time?: number;
  msg?: string;
  req?: { method?: string; url?: string };
  res?: { statusCode?: number };
  responseTime?: number;
  reqId?: string;
  err?: { message?: string; stack?: string };
  [key: string]: unknown;
}

/** pino 自带的字段,其余字段(如 releases)附在消息后面 */
const BASE_FIELDS = new Set(["level", "time", "pid", "hostname", "msg", "reqId", "req", "res", "responseTime", "err"]);

/**
 * 把一行 pino JSON 转成可读格式;返回 undefined 表示这一行不显示。
 * 每个请求的“incoming request”不显示,“request completed”压成一行“GET /path 200 12ms”:
 * 方法和路径只记在 incoming request 上,按 reqId 记在 requests 里等完成时取出。
 * 成功的 /healthz(Docker 和 Traefik 定时探测)不显示
 */
export function formatPinoLine(
  line: string,
  color = false,
  requests: Map<string, { method?: string; url?: string }> = new Map(),
): string | undefined {
  let record: PinoRecord;
  try {
    record = JSON.parse(line) as PinoRecord;
  } catch {
    return line.replace(/\n$/, "");
  }
  const level = record.level ?? 30;
  const time = record.time ? new Date(record.time) : new Date();
  if (record.msg === "incoming request") {
    if (record.reqId !== undefined && record.req) requests.set(String(record.reqId), record.req);
    return undefined;
  }
  // 响应出错(如客户端中途断开)时 Fastify 记的是 request errored,同样要按 reqId 取出并删掉
  if ((record.msg === "request completed" || record.msg === "request errored") && record.res) {
    const req = record.req ?? (record.reqId === undefined ? undefined : requests.get(String(record.reqId)));
    if (record.reqId !== undefined) requests.delete(String(record.reqId));
    const status = record.res.statusCode ?? 0;
    if (record.msg === "request completed" && status < 400 && req?.url?.split("?")[0] === "/healthz") return undefined;
    const ms = record.responseTime === undefined ? "" : ` ${Math.round(record.responseTime)}ms`;
    const statusText = paint(color, status >= 500 ? "31" : status >= 400 ? "33" : "32", String(status));
    let text = `${req?.method ?? ""} ${req?.url ?? ""} ${statusText}${ms}`.trim();
    const errored = record.msg === "request errored";
    if (errored) text += ` 出错: ${record.err?.message ?? "未知错误"}`;
    return formatLine(errored || status >= 500 ? 50 : 30, text, { time, color });
  }
  let message = record.msg ?? "";
  const extra = Object.entries(record).filter(([key]) => !BASE_FIELDS.has(key));
  if (extra.length > 0) message += ` ${extra.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ")}`;
  if (record.err) {
    const detail = record.err.stack ?? record.err.message ?? "";
    if (detail && !message.includes(detail)) message += message ? `\n${detail}` : detail;
  }
  return formatLine(level, message, { time, color });
}

/** 给 Fastify 的 logger.stream:按行转成可读格式写到 stdout */
export function prettyLogStream(out: NodeJS.WriteStream = process.stdout): { write(chunk: string): void } {
  const color = useColor(out);
  const requests = new Map<string, { method?: string; url?: string }>();
  return {
    write(chunk: string) {
      for (const line of chunk.split("\n")) {
        if (!line) continue;
        const text = formatPinoLine(line, color, requests);
        if (text !== undefined) out.write(`${text}\n`);
      }
    },
  };
}

/** 启动过程中的警告:立即输出(后面某一步出错退出时,这些是唯一的上下文),并收集起来在摘要里再列一遍 */
export class StartupNotices {
  readonly warnings: { summary: string; detail: string }[] = [];

  constructor(
    private readonly pretty: boolean,
    private readonly print: (line: string) => void = (line) => console.warn(line),
  ) {}

  /** summary 是摘要里显示的短句;detail 是完整说明,不传时同 summary */
  warn(summary: string, detail = summary): void {
    this.warnings.push({ summary, detail });
    this.print(this.pretty ? formatLine(40, detail, { color: useColor(process.stderr) }) : detail);
  }

  /** 需要看到、但不算警告的启动信息(比如设置码在哪个文件):只输出,不进摘要的警告列表 */
  info(message: string): void {
    this.print(this.pretty ? formatLine(30, message, { color: useColor(process.stderr) }) : message);
  }
}

/** 数据库地址只显示主机、端口和库名,不显示用户名和密码 */
export function describeDatabase(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl);
    return `PostgreSQL ${url.host}${url.pathname}`;
  } catch {
    return "PostgreSQL";
  }
}

export interface StartupSummary {
  /** initialized:已完成初始化;switched:切到正式地址、向导还没完成;setup:只开放设置向导 */
  state: "initialized" | "switched" | "setup";
  listen: string;
  ferryUrl: string;
  agentUrl: string;
  /** 没设 PUBLIC_URL 和 AGENT_URL、用的是本机默认地址 */
  localOnlyUpload: boolean;
  setupCodeFile?: string;
  appsUrl: string;
  storage: string;
  platform: string;
  /** undefined:没接 Dokploy,不配置登录网关 */
  gateway?: "ready" | "retrying";
  /** 网关配好了但有问题,比如有应用的域名没挂上网关(这些应用可能不用登录就能访问) */
  gatewayIssue?: string;
  scanner: string;
  notifier: string;
  resumed: number;
  warnings: string[];
}

/** 中日韩字符在终端里占两格 */
function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) width += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(char) ? 2 : 1;
  return width;
}

/** 启动摘要:状态、入口地址、各组件状态、警告 */
export function formatStartupSummary(info: StartupSummary, color = false): string {
  const rows: [string, string][] = [];
  if (info.state === "setup") {
    rows.push(["设置向导", `${info.ferryUrl}/setup`]);
    if (info.setupCodeFile) rows.push(["设置码", `在 ${info.setupCodeFile} 文件里`]);
  } else {
    rows.push(["控制台", `${info.ferryUrl}/console/`]);
    if (info.state === "switched") rows.push(["设置向导", `${info.ferryUrl}/setup`]);
    rows.push(["MCP", `${info.agentUrl}/mcp`]);
    rows.push(["上传地址", `${info.agentUrl}/uploads/…`]);
    if (info.localOnlyUpload) {
      rows.push(["", paint(color, "90", "只有本机直接运行的 agent 能访问;agent 在 Docker 里时设 AGENT_URL(如 http://host.docker.internal:<端口>)")]);
    }
    rows.push(["应用地址", info.appsUrl]);
  }
  rows.push(["监听", info.listen]);
  rows.push(["数据存储", info.storage]);
  rows.push(["部署平台", info.platform]);
  if (info.gateway) {
    const status =
      info.gateway === "retrying"
        ? paint(color, "33", "配置失败,每分钟重试(见上方日志)")
        : info.gatewayIssue
          ? paint(color, "33", `已就绪,但${info.gatewayIssue}`)
          : "已就绪";
    rows.push(["登录网关", status]);
  }
  rows.push(["密钥扫描", info.scanner]);
  rows.push(["通知", info.notifier]);
  if (info.resumed > 0) rows.push(["未完成发布", `继续执行 ${info.resumed} 个`]);

  const labelWidth = Math.max(...rows.map(([label]) => displayWidth(label)));
  const title = {
    initialized: "Ferry 已启动",
    switched: "Ferry 已启动 · 设置向导还没完成",
    setup: "Ferry 已启动 · 未完成初始化,只开放设置向导和 /healthz",
  }[info.state];
  const rule = paint(color, "90", "─".repeat(56));
  const lines = [rule, ` ${paint(color, "1;32", title)}`, rule];
  for (const [label, value] of rows) {
    lines.push(`  ${paint(color, "90", label + " ".repeat(labelWidth - displayWidth(label)))}  ${value}`);
  }
  if (info.warnings.length > 0) {
    lines.push("", `  ${paint(color, "33", `警告(${info.warnings.length})`)}`);
    for (const warning of info.warnings) lines.push(`  ${paint(color, "33", "·")} ${warning}`);
  }
  lines.push(rule);
  return lines.join("\n");
}
