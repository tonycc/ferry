import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Directory } from "../adapters/types";
import type { AuthService } from "../auth/service";
import { UserError } from "../errors";
import { requireSameOrigin, sessionUserFrom } from "../identity";
import { PAGE_STYLE } from "./pages";

/**
 * MCP 的浏览器授权(OAuth 2.1 授权码 + PKCE,MCP 规范的 Authorization 一节)。
 *
 * agent 的配置里只写 /mcp 地址;第一次连接拿到 401 后,按 WWW-Authenticate 找到这里的元数据,
 * 自己注册客户端、打开浏览器。员工在 Ferry 的页面上用手机号和密码登录、点“允许”,agent 再用授权码换令牌。
 *
 * 换到的令牌就是个人令牌(名称是 agent 的名字):个人令牌页能看到、能作废,离职自动失效,记审计日志,
 * 和手动生成的令牌完全一样。
 *
 * 原型的取舍:客户端注册不落库(客户端信息编码在 client_id 里),授权码只在内存里(60 秒有效,只能用一次);
 * 令牌不过期、没有刷新令牌。
 */

export interface OAuthRouteOptions {
  /** 浏览器打开 Ferry 的地址(PUBLIC_URL):授权页在这里,登录 cookie 也在这里 */
  publicUrl: string;
  allowedOrigins: ReadonlySet<string>;
  now?: () => number;
}

const CODE_TTL_MS = 60_000;
const CLIENT_PREFIX = "fc_";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_CLIENT_NAME = 40;

interface Client {
  name: string;
  redirectUris: string[];
}

interface PendingCode {
  userId: string;
  clientId: string;
  client: Client;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
}

/** 请求方看到的 Ferry 地址:agent 用哪个地址连上来,元数据里就给哪个地址 */
export function requestOrigin(req: FastifyRequest): string {
  const forwarded = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
  const proto = forwarded === "https" || forwarded === "http" ? forwarded : req.protocol;
  return `${proto}://${req.headers.host}`;
}

/** /mcp 没带令牌或令牌无效时,告诉 agent 去哪里找授权信息 */
export function wwwAuthenticate(req: FastifyRequest): string {
  return `Bearer resource_metadata="${requestOrigin(req)}/.well-known/oauth-protected-resource/mcp"`;
}

export function registerOAuthRoutes(
  app: FastifyInstance,
  auth: AuthService,
  directory: Directory,
  options: OAuthRouteOptions,
): void {
  const now = options.now ?? Date.now;
  const publicOrigin = new URL(options.publicUrl).origin;
  const codes = new Map<string, PendingCode>();

  const sweep = () => {
    const t = now();
    for (const [key, code] of codes) if (code.expiresAt <= t) codes.delete(key);
  };

  // ---- 元数据 ----

  const protectedResource = async (req: FastifyRequest) => {
    const origin = requestOrigin(req);
    return { resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"] };
  };
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

  app.get("/.well-known/oauth-authorization-server", async (req) => {
    const origin = requestOrigin(req);
    return {
      issuer: origin,
      // 授权页要在浏览器里打开,用浏览器的地址;换令牌和注册由 agent 直接调用,用它连上来的地址
      authorization_endpoint: `${publicOrigin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    };
  });

  // ---- 动态客户端注册(RFC 7591):只接受回调到本机的公开客户端 ----

  app.post("/oauth/register", async (req, reply) => {
    const body = (req.body ?? {}) as { client_name?: unknown; redirect_uris?: unknown };
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (redirectUris.length === 0 || redirectUris.length > 5 || !redirectUris.every(isLoopbackRedirect)) {
      return oauthError(reply, "invalid_redirect_uri", "回调地址只能是本机地址(http://127.0.0.1、http://localhost)");
    }
    const name = (typeof body.client_name === "string" ? body.client_name.trim() : "").slice(0, MAX_CLIENT_NAME) || "agent";
    const client: Client = { name, redirectUris };
    return reply.status(201).send({
      client_id: encodeClient(client),
      client_name: name,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    });
  });

  // ---- 授权页 ----

  type AuthorizeQuery = Record<string, string | undefined>;

  /** 检查授权请求;回调地址不可信时不能跳回去,只能在页面上报错 */
  const checkRequest = (q: AuthorizeQuery) => {
    const client = q.client_id ? decodeClient(q.client_id) : undefined;
    if (!client) return { fatal: "agent 的注册信息无效,请在 agent 里重新发起授权" } as const;
    const redirectUri = q.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
    if (!redirectUri || !client.redirectUris.some((r) => sameRedirect(r, redirectUri))) {
      return { fatal: "回调地址和注册时的不一致,请在 agent 里重新发起授权" } as const;
    }
    if (q.response_type !== "code") return { client, redirectUri, error: "unsupported_response_type" } as const;
    if (!q.code_challenge || q.code_challenge_method !== "S256") {
      return { client, redirectUri, error: "invalid_request" } as const;
    }
    return { client, redirectUri, challenge: q.code_challenge } as const;
  };

  /** 当前浏览器登录的人;没有有效正式密码的残留会话不算 */
  const browserUser = async (req: FastifyRequest) => {
    const userId = await sessionUserFrom(req.headers, auth);
    return userId && (await auth.sessionEpoch(userId)) ? userId : undefined;
  };

  app.get<{ Querystring: AuthorizeQuery }>("/oauth/authorize", async (req, reply) => {
    const checked = checkRequest(req.query);
    if ("fatal" in checked) return page(reply, 400, errorBody(checked.fatal!));
    if ("error" in checked) return reply.redirect(withParams(checked.redirectUri, { error: checked.error, state: req.query.state }));

    const userId = await browserUser(req);
    if (!userId) return reply.redirect(`/login?next=${encodeURIComponent(req.url)}`);

    const name = (await directory.nameOf(userId)) ?? userId;
    const callback = new URL(checked.redirectUri);
    const hidden = Object.entries(req.query)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v!)}">`)
      .join("");
    return page(
      reply,
      200,
      `<h1>授权 ${esc(checked.client.name)}</h1>
<p class="subtitle">以 ${esc(name)} 的身份发布和管理你的应用</p>
<form method="post" action="/oauth/authorize">${hidden}
  <button type="submit" name="decision" value="allow">允许</button>
  <button type="submit" name="decision" value="deny" class="secondary">取消</button>
</form>
<p class="hint">授权后回到本机 ${esc(callback.host)}。不是你刚刚在 agent 里发起的,请点取消。</p>`,
    );
  });

  // 授权页的表单是普通的 urlencoded 表单,换令牌也按 OAuth 规范用 urlencoded:只在这个作用域里解析
  app.register(async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });

    scope.post<{ Body: AuthorizeQuery }>("/oauth/authorize", async (req, reply) => {
      requireSameOrigin(req, options.allowedOrigins);
      const form = req.body ?? {};
      const checked = checkRequest(form);
      if ("fatal" in checked) return page(reply, 400, errorBody(checked.fatal!));
      if ("error" in checked) return reply.redirect(withParams(checked.redirectUri, { error: checked.error, state: form.state }));

      const userId = await browserUser(req);
      if (!userId) throw new UserError("unauthenticated", "登录已过期,请回到 agent 重新发起授权");
      if (form.decision !== "allow") {
        return reply.redirect(withParams(checked.redirectUri, { error: "access_denied", state: form.state }));
      }

      sweep();
      const code = randomBytes(32).toString("base64url");
      codes.set(sha256(code), {
        userId,
        clientId: form.client_id!,
        client: checked.client,
        redirectUri: checked.redirectUri,
        challenge: checked.challenge,
        expiresAt: now() + CODE_TTL_MS,
      });
      return reply.redirect(withParams(checked.redirectUri, { code, state: form.state }));
    });

    // ---- 用授权码换令牌 ----

    scope.post<{ Body: Record<string, string | undefined> }>("/oauth/token", async (req, reply) => {
      const form = req.body ?? {};
      if (form.grant_type !== "authorization_code") return oauthError(reply, "unsupported_grant_type");
      if (!form.code || !form.code_verifier) return oauthError(reply, "invalid_request", "缺少 code 或 code_verifier");

      const key = sha256(form.code);
      const pending = codes.get(key);
      codes.delete(key); // 只能用一次,不管这次成不成功
      if (!pending || pending.expiresAt <= now()) return oauthError(reply, "invalid_grant", "授权码无效或已过期");
      if (form.client_id && form.client_id !== pending.clientId) {
        return oauthError(reply, "invalid_grant", "client_id 不一致");
      }
      if (form.redirect_uri && !sameRedirect(pending.redirectUri, form.redirect_uri)) {
        return oauthError(reply, "invalid_grant", "redirect_uri 不一致");
      }
      if (createHash("sha256").update(form.code_verifier).digest("base64url") !== pending.challenge) {
        return oauthError(reply, "invalid_grant", "code_verifier 不对");
      }

      const token = await auth.createToken(pending.userId, `${pending.client.name}(浏览器授权)`.slice(0, 60));
      return reply.header("cache-control", "no-store").send({ access_token: token.token, token_type: "Bearer" });
    });
  });
}

// ---- 工具函数 ----

function encodeClient(client: Client): string {
  return CLIENT_PREFIX + Buffer.from(JSON.stringify({ n: client.name, r: client.redirectUris })).toString("base64url");
}

function decodeClient(clientId: string): Client | undefined {
  if (!clientId.startsWith(CLIENT_PREFIX)) return undefined;
  try {
    const raw = JSON.parse(Buffer.from(clientId.slice(CLIENT_PREFIX.length), "base64url").toString("utf8"));
    if (typeof raw?.n !== "string" || !Array.isArray(raw?.r)) return undefined;
    const redirectUris = raw.r.map(String);
    if (!redirectUris.every(isLoopbackRedirect)) return undefined;
    return { name: raw.n.slice(0, MAX_CLIENT_NAME), redirectUris };
  } catch {
    return undefined;
  }
}

function isLoopbackRedirect(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && LOOPBACK.has(url.hostname) && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

/** 本机回调的端口是 agent 每次临时挑的(RFC 8252 7.3),比较时不看端口 */
function sameRedirect(registered: string, requested: string): boolean {
  if (!isLoopbackRedirect(requested)) return false;
  const a = new URL(registered);
  const b = new URL(requested);
  return a.protocol === b.protocol && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

function withParams(base: string, params: Record<string, string | undefined>): string {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function oauthError(reply: FastifyReply, error: string, description?: string) {
  return reply
    .status(400)
    .header("cache-control", "no-store")
    .send(description ? { error, error_description: description } : { error });
}

function errorBody(message: string): string {
  return `<h1>无法授权</h1><p class="error">${esc(message)}</p>`;
}

function page(reply: FastifyReply, status: number, body: string) {
  return reply
    .status(status)
    .type("text/html; charset=utf-8")
    .header("x-frame-options", "DENY")
    .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self' http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'")
    .header("cache-control", "no-store")
    .send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>授权 · Ferry</title>
<style>${PAGE_STYLE}
  form { display: flex; gap: 10px; margin-top: 8px; }
  form button[type="submit"] { margin-top: 0; }
  button.secondary { background: #fff; color: #334155; border: 1px solid #D5DFEB; box-shadow: none; }
  button.secondary:hover { background: #F2F6FA; }
</style></head><body>${body}</body></html>`);
}

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
