import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Directory } from "../adapters/types";
import { CALLBACK_NOT_ALLOWED, isLoopbackRedirect, sameRedirect, type AgentCallback } from "../auth/callbacks";
import { OAuthGrantError, type AuthService, type OAuthTokens } from "../auth/service";
import { requireSameOrigin, sessionUserFrom } from "../identity";
import { PAGE_STYLE } from "./pages";

/**
 * MCP 的浏览器授权(OAuth 2.1 授权码 + PKCE,MCP 规范的 Authorization 一节)。
 *
 * agent 的配置里只写 /mcp 地址;第一次连接拿到 401 后,按 WWW-Authenticate 找到这里的元数据,
 * 自己注册客户端、打开浏览器。员工在 Ferry 的页面上用手机号和密码登录、点“允许”,agent 再用授权码换令牌。
 *
 * 每次授权在个人令牌页上是一行(名称是 agent 的名字):能作废,离职自动失效,记审计日志。
 * agent 拿到的是短期访问令牌(1 小时)和刷新令牌(30 天,每次使用换新的),到期前自己续期;
 * 授权码、令牌都存在数据库里(只存哈希),见 AuthService 的 OAuth 部分。
 *
 * 客户端注册不落库:客户端信息编码在 client_id 里,谁都能自己编一个,所以里面的内容都不能当作已经检查过。
 * 回调地址只接受本机,以及平台管理员加进名单的云端 agent 的 https 地址(任务 3.14,见 auth/callbacks.ts):
 * 注册、打开授权页、点“允许”、换令牌、续期时都按当前名单检查。本机 agent 的名称是它自己报的,名单里的用管理员填的
 */

export interface OAuthRouteOptions {
  /** 浏览器打开 Ferry 的地址(PUBLIC_URL):授权页在这里,登录 cookie 也在这里 */
  publicUrl: string;
  /**
   * 元数据里可以用的 Ferry 地址(PUBLIC_URL、AGENT_URL)。请求的 Host 不在其中时,元数据一律用 publicUrl,
   * 不把伪造的 Host 写进去。不传时(本机开发,没有正式地址)按请求的 Host
   */
  trustedOrigins?: readonly string[];
  allowedOrigins: ReadonlySet<string>;
}

/** registerOAuthRoutes 交给 /mcp 用的:没带令牌时的 WWW-Authenticate */
export interface OAuthRoutes {
  wwwAuthenticate(req: FastifyRequest): string;
}

const CLIENT_PREFIX = "fc_";
const MAX_REDIRECT_URIS = 5;
const MAX_CLIENT_NAME = 40;

interface Client {
  name: string;
  redirectUris: string[];
}

/** 授权请求里认得的参数;表单只回填这些,其他参数一律丢掉 */
const AUTHORIZE_PARAMS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "resource", "scope"] as const;

export function registerOAuthRoutes(
  app: FastifyInstance,
  auth: AuthService,
  directory: Directory,
  options: OAuthRouteOptions,
): OAuthRoutes {
  const publicOrigin = new URL(options.publicUrl).origin;
  const trusted = options.trustedOrigins ? new Set(options.trustedOrigins.map((o) => new URL(o).origin)) : undefined;

  /** 请求方看到的 Ferry 地址:agent 用哪个地址连上来,元数据里就给哪个地址;不是 Ferry 自己的地址时用 publicUrl */
  const requestOrigin = (req: FastifyRequest): string => {
    const forwarded = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
    const proto = forwarded === "https" || forwarded === "http" ? forwarded : req.protocol;
    let origin: string;
    try {
      origin = new URL(`${proto}://${req.headers.host ?? ""}`).origin;
    } catch {
      return publicOrigin;
    }
    return !trusted || trusted.has(origin) ? origin : publicOrigin;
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
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    };
  });

  /** 按当前名单检查回调地址:本机的返回 local,云端 agent 的返回名单里的那一条;都不是时返回 undefined */
  const allowedRedirect = async (redirectUri: string): Promise<"local" | AgentCallback | undefined> =>
    isLoopbackRedirect(redirectUri) ? "local" : auth.findCallback(redirectUri);

  // ---- 动态客户端注册(RFC 7591):只接受回调到本机或名单里地址的公开客户端 ----

  app.post("/oauth/register", async (req, reply) => {
    const body = (req.body ?? {}) as { client_name?: unknown; redirect_uris?: unknown };
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
      return oauthError(reply, "invalid_redirect_uri", `回调地址要有 1 到 ${MAX_REDIRECT_URIS} 个`);
    }
    for (const uri of redirectUris) {
      if (!(await allowedRedirect(uri))) return oauthError(reply, "invalid_redirect_uri", CALLBACK_NOT_ALLOWED);
    }
    const name = (typeof body.client_name === "string" ? body.client_name.trim() : "").slice(0, MAX_CLIENT_NAME) || "agent";
    const client: Client = { name, redirectUris };
    return reply.status(201).send({
      client_id: encodeClient(client),
      client_name: name,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  });

  // ---- 授权页 ----

  type AuthorizeQuery = Record<string, string | undefined>;

  /** 只留认得的参数;同一个参数出现多次(会被解析成数组)时返回 undefined */
  const pickParams = (raw: Record<string, unknown>): AuthorizeQuery | undefined => {
    const picked: AuthorizeQuery = {};
    for (const key of AUTHORIZE_PARAMS) {
      const value = raw[key];
      if (value === undefined) continue;
      if (typeof value !== "string") return undefined;
      picked[key] = value;
    }
    return picked;
  };
  const MISMATCH = "回调地址和注册时的不一致,请在 agent 里重新发起授权";
  const DUPLICATE = "授权请求的参数有重复,请在 agent 里重新发起授权";
  /** 回到授权页(GET)的站内地址:登录过期时登录后回到这里 */
  const authorizePath = (q: AuthorizeQuery) =>
    `/oauth/authorize?${new URLSearchParams(Object.entries(q).filter((e): e is [string, string] => e[1] !== undefined))}`;

  /** 检查授权请求;回调地址不可信时不能跳回去,只能在页面上报错 */
  const checkRequest = async (q: AuthorizeQuery) => {
    const client = q.client_id ? decodeClient(q.client_id) : undefined;
    if (!client) return { fatal: "agent 的注册信息无效,请在 agent 里重新发起授权" } as const;
    const requested = q.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
    if (!requested) return { fatal: MISMATCH } as const;
    const allowed = await allowedRedirect(requested);
    if (!allowed) return { fatal: CALLBACK_NOT_ALLOWED } as const;
    if (!client.redirectUris.some((r) => sameRedirect(r, requested))) return { fatal: MISMATCH } as const;
    const local = allowed === "local";
    const target = { name: local ? client.name : allowed.name, redirectUri: local ? requested : allowed.url, local };
    if (q.response_type !== "code") return { ...target, error: "unsupported_response_type" } as const;
    if (!q.code_challenge || q.code_challenge_method !== "S256") return { ...target, error: "invalid_request" } as const;
    return { ...target, challenge: q.code_challenge } as const;
  };

  /** 当前浏览器登录的人;没有有效正式密码的残留会话不算 */
  const browserUser = async (req: FastifyRequest) => {
    const userId = await sessionUserFrom(req.headers, auth);
    return userId && (await auth.sessionEpoch(userId)) ? userId : undefined;
  };

  app.get<{ Querystring: Record<string, unknown> }>("/oauth/authorize", async (req, reply) => {
    const query = pickParams(req.query);
    if (!query) return page(reply, 400, errorBody(DUPLICATE));
    const checked = await checkRequest(query);
    if ("fatal" in checked) return page(reply, 400, errorBody(checked.fatal!));
    if ("error" in checked) return reply.redirect(withParams(checked.redirectUri, { error: checked.error, state: query.state }));

    const userId = await browserUser(req);
    if (!userId) return reply.redirect(`/login?next=${encodeURIComponent(authorizePath(query))}`);

    const name = (await directory.nameOf(userId)) ?? userId;
    const callback = new URL(checked.redirectUri);
    const hidden = Object.entries(query)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v!)}">`)
      .join("");
    return page(
      reply,
      200,
      `<h1>授权 ${esc(checked.name)}</h1>
<p class="subtitle">以 ${esc(name)} 的身份发布和管理你的应用</p>
<form method="post" action="/oauth/authorize">${hidden}
  <button type="submit" name="decision" value="allow">允许</button>
  <button type="submit" name="decision" value="deny" class="secondary">取消</button>
</form>
<p class="hint">授权后回到${checked.local ? "本机" : ""} ${esc(callback.host)}。不是你刚刚在 agent 里发起的,请点取消。</p>`,
      // 点“允许”后表单的响应会跳到回调地址,浏览器按 form-action 检查;只放行到来源,地址的其余部分可能带有 CSP 的分隔符
      checked.local ? undefined : callback.origin,
    );
  });

  // 授权页的表单是普通的 urlencoded 表单,换令牌也按 OAuth 规范用 urlencoded:只在这个作用域里解析
  app.register(async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });

    scope.post<{ Body: AuthorizeQuery }>("/oauth/authorize", async (req, reply) => {
      requireSameOrigin(req, options.allowedOrigins);
      const body = req.body ?? {};
      const form = pickParams(body)!; // 表单解析时同名参数取最后一个,不会是数组
      const checked = await checkRequest(form);
      if ("fatal" in checked) return page(reply, 400, errorBody(checked.fatal!));
      if ("error" in checked) return reply.redirect(withParams(checked.redirectUri, { error: checked.error, state: form.state }));

      const userId = await browserUser(req);
      // 登录过期:登录后回到授权页再确认一次
      if (!userId) return reply.redirect(`/login?next=${encodeURIComponent(authorizePath(form))}`);
      if (body.decision !== "allow") {
        return reply.redirect(withParams(checked.redirectUri, { error: "access_denied", state: form.state }));
      }

      const code = await auth.createOAuthCode({
        userId,
        clientId: form.client_id!,
        clientName: checked.name,
        redirectUri: checked.redirectUri,
        // 授权请求里显式带了 redirect_uri:换令牌时也必须带上(RFC 6749 4.1.3)
        redirectUriGiven: form.redirect_uri !== undefined,
        codeChallenge: checked.challenge,
      });
      return reply.redirect(withParams(checked.redirectUri, { code, state: form.state }));
    });

    // ---- 换令牌:授权码,或者刷新令牌续期 ----

    scope.post<{ Body: Record<string, string | undefined> }>("/oauth/token", async (req, reply) => {
      const form = req.body ?? {};
      if (form.grant_type === "refresh_token") {
        if (!form.refresh_token) return oauthError(reply, "invalid_request", "缺少 refresh_token");
        // 公开客户端续期时必须带 client_id(OAuth 2.1),用来核对刷新令牌是不是发给这个客户端的
        if (!form.client_id) return oauthError(reply, "invalid_request", "缺少 client_id");
        try {
          return sendTokens(reply, await auth.refreshOAuth(form.refresh_token, form.client_id));
        } catch (err) {
          if (err instanceof OAuthGrantError) return oauthError(reply, "invalid_grant", err.message);
          throw err;
        }
      }
      if (form.grant_type !== "authorization_code") return oauthError(reply, "unsupported_grant_type");
      if (!form.code || !form.code_verifier) return oauthError(reply, "invalid_request", "缺少 code 或 code_verifier");

      // 取出即作废:只能用一次,不管这次成不成功
      const pending = await auth.takeOAuthCode(form.code);
      if (!pending) return oauthError(reply, "invalid_grant", "授权码无效或已过期");
      if (form.client_id && form.client_id !== pending.clientId) {
        return oauthError(reply, "invalid_grant", "client_id 不一致");
      }
      if (pending.redirectUriGiven && !form.redirect_uri) return oauthError(reply, "invalid_grant", "缺少 redirect_uri");
      if (form.redirect_uri && !sameRedirect(pending.redirectUri, form.redirect_uri)) {
        return oauthError(reply, "invalid_grant", "redirect_uri 不一致");
      }
      if (createHash("sha256").update(form.code_verifier).digest("base64url") !== pending.codeChallenge) {
        return oauthError(reply, "invalid_grant", "code_verifier 不对");
      }

      const allowed = await allowedRedirect(pending.redirectUri);
      if (!allowed) return oauthError(reply, "invalid_grant", CALLBACK_NOT_ALLOWED);

      const label = `${allowed === "local" ? pending.clientName : allowed.name}(浏览器授权)`.slice(0, 60);
      try {
        return sendTokens(reply, await auth.grantOAuth(pending.userId, pending.clientId, label, pending.redirectUri));
      } catch (err) {
        // 刚检查完,地址就被管理员删了
        if (err instanceof OAuthGrantError) return oauthError(reply, "invalid_grant", err.message);
        throw err;
      }
    });
  });

  return {
    wwwAuthenticate: (req) => `Bearer resource_metadata="${requestOrigin(req)}/.well-known/oauth-protected-resource/mcp"`,
  };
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
    return { name: raw.n.slice(0, MAX_CLIENT_NAME), redirectUris: raw.r.slice(0, MAX_REDIRECT_URIS).map(String) };
  } catch {
    return undefined;
  }
}

function withParams(base: string, params: Record<string, string | undefined>): string {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

function sendTokens(reply: FastifyReply, tokens: OAuthTokens) {
  return reply.header("cache-control", "no-store").send({
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: tokens.expiresIn,
    refresh_token: tokens.refreshToken,
  });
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

/** formTarget:授权页的表单提交后要跳去的来源(Ferry 自己和本机以外的) */
function page(reply: FastifyReply, status: number, body: string, formTarget?: string) {
  return reply
    .status(status)
    .type("text/html; charset=utf-8")
    .header("x-frame-options", "DENY")
    .header("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self' http://127.0.0.1:* http://localhost:*${formTarget ? ` ${formTarget}` : ""}; frame-ancestors 'none'`)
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
