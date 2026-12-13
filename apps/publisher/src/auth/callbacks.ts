import { UserError } from "../errors";

/**
 * 浏览器授权的回调地址(任务 3.14)。只有两种:
 * - 本机:在员工电脑上运行的 agent,不用配置,端口是每次临时挑的;
 * - 云端 agent 的 https 地址:平台管理员先在控制台“Agent 接入”页加进名单,完整匹配(包括端口)。
 */
export interface AgentCallback {
  id: string;
  /** 管理员填的名称。授权页、个人令牌页、审计、确认单上都用它,不用 agent 自己报的 */
  name: string;
  /** 规范化后的地址(new URL().href) */
  url: string;
  createdAt: Date;
  createdBy: string;
}

export const CALLBACK_NOT_ALLOWED = "这个回调地址未被允许,请联系平台管理员";
const MAX_CALLBACK_NAME = 40;
const MAX_CALLBACK_URL = 500;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function isLoopbackRedirect(value: string): boolean {
  const url = parse(value);
  return !!url && url.protocol === "http:" && LOOPBACK.has(url.hostname) && !url.username && !url.password && !url.hash;
}

/** 可以放进名单的地址,返回规范化后的写法(域名小写、去掉默认端口等);不符合时返回 undefined */
export function canonicalCallback(value: string): string | undefined {
  const url = parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password) return undefined;
  if (/[#*]/.test(value)) return undefined;
  return url.href;
}

/** 本机回调的端口是 agent 每次临时挑的(RFC 8252 7.3),比较时不看端口;https 地址完整匹配 */
export function sameRedirect(registered: string, requested: string): boolean {
  if (isLoopbackRedirect(requested)) {
    if (!isLoopbackRedirect(registered)) return false;
    const a = new URL(registered);
    const b = new URL(requested);
    return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  }
  const url = canonicalCallback(requested);
  return url !== undefined && url === canonicalCallback(registered);
}

/** 管理员填写的名称和地址 */
export function checkCallbackInput(input: { name: string; url: string }): { name: string; url: string } {
  const name = input.name.trim();
  if (!name) throw new UserError("invalid_input", "请填写名称");
  if (name.length > MAX_CALLBACK_NAME) throw new UserError("invalid_input", `名称最多 ${MAX_CALLBACK_NAME} 个字`);
  const raw = input.url.trim();
  if (raw.length > MAX_CALLBACK_URL) throw new UserError("invalid_input", `回调地址最长 ${MAX_CALLBACK_URL} 个字符`);
  if (raw.includes("*")) throw new UserError("invalid_input", "回调地址不支持通配符,请填完整的地址");
  const url = /^https:\/\//i.test(raw) ? canonicalCallback(raw) : undefined;
  if (!url) throw new UserError("invalid_input", "请填完整的 https 地址,不能带用户名、密码或 #");
  // 授权页的 CSP(form-action)写不了 IPv6 主机,浏览器会拦下点“允许”后的跳转
  if (new URL(url).hostname.startsWith("[")) throw new UserError("invalid_input", "回调地址不支持 IPv6,请改用域名");
  return { name, url };
}

function parse(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}
