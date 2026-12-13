import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeAdapters } from "../adapters/fake";
import { buildServer } from "../api/server";
import { AuditLog } from "../audit/log";
import { createIdentity, SESSION_COOKIE } from "../identity";
import { PublisherService } from "../service";
import { storeCases, type StoreCase } from "../test/stores";
import { Engine } from "../workflow/engine";
import { canonicalCallback, CALLBACK_NOT_ALLOWED, checkCallbackInput, sameRedirect } from "./callbacks";
import { AuthService, OAuthGrantError } from "./service";

const ORIGIN = "http://ferry.test";
const CLOUD = "https://dsh.example.com/oauth/callback";
const OTHER = "https://other.example.com/cb";
const LOCAL = "http://localhost:43123/callback";
const verifier = "v".repeat(50);
const challenge = createHash("sha256").update(verifier).digest("base64url");

describe("回调地址的检查", () => {
  it("只接受完整的 https 地址,存规范化后的写法", () => {
    expect(checkCallbackInput({ name: " dsh-work ", url: " HTTPS://DSH.example.com:443/oauth/callback " })).toEqual({ name: "dsh-work", url: CLOUD });
    for (const url of ["http://dsh.example.com/cb", "https://*.example.com/cb", "https://u:p@dsh.example.com/cb", `${CLOUD}#`, `${CLOUD}#x`, "dsh.example.com/cb", "https:", "https:/a.com", ""]) {
      expect(() => checkCallbackInput({ name: "x", url }), url).toThrow();
    }
    expect(() => checkCallbackInput({ name: "x", url: "https://[fd00::1]:8443/cb" })).toThrow("IPv6");
    expect(() => checkCallbackInput({ name: " ", url: CLOUD })).toThrow("名称");
  });

  it("https 地址完整匹配,包括端口和查询参数;只有本机不看端口", () => {
    expect(sameRedirect(CLOUD, "https://dsh.example.com:443/oauth/callback")).toBe(true);
    for (const url of ["https://dsh.example.com:8443/oauth/callback", `${CLOUD}/`, `${CLOUD}?a=1`, "http://dsh.example.com/oauth/callback", LOCAL]) {
      expect(sameRedirect(CLOUD, url), url).toBe(false);
    }
    expect(sameRedirect(LOCAL, "http://localhost:5/callback")).toBe(true);
    expect(sameRedirect("乱写的", CLOUD)).toBe(false);
    expect(canonicalCallback("乱写的")).toBeUndefined();
  });
});

let storeCase: StoreCase;

describe.each(storeCases("ferry_test_auth_callbacks"))("云端 agent 的回调地址名单:$name", (c) => {
  beforeAll(() => c.init());
  beforeEach(async () => {
    storeCase = c;
    await c.reset();
  });
  afterAll(() => c.close());

  async function setup() {
    const adapters = createFakeAdapters();
    adapters.directory.replace({
      departments: [{ id: "root", parentId: null, name: "公司" }],
      users: ["alice", "admin"].map((n, i) => ({
        id: `local:${n}`, name: n, active: true, mobile: `1390000000${i}`, departmentIds: ["root"], isAdmin: n === "admin",
      })),
    });
    const store = storeCase.create();
    const authStore = storeCase.createAuth();
    const audit = new AuditLog(storeCase.createAudit(), adapters.directory);
    const auth = new AuthService(authStore, adapters.directory, {}, audit);
    const service = new PublisherService(store, new Engine(store, adapters, { maxFixAttempts: 3, audit }), adapters, {
      appsDomain: "apps.test", maxAppsPerUser: 5, publicUrl: ORIGIN, uploadTtlMs: 60_000, audit,
    });
    const allowedOrigins = new Set([ORIGIN]);
    const identity = createIdentity({ auth, directory: adapters.directory, adminIds: new Set(), devAuth: false, allowedOrigins });
    const app = buildServer(service, identity, {
      maxArchiveBytes: 1024 * 1024,
      auth: { service: auth, directory: adapters.directory, routes: { allowedOrigins, secureCookie: false }, oauth: { publicUrl: ORIGIN } },
    });
    app.log.level = "silent";
    const login = async (account: string) => {
      const userId = (await adapters.directory.findLogin(account))!;
      const first = await auth.login(account, await auth.resetPassword(undefined, userId));
      if (first.kind !== "must_change") throw new Error("应该先改密码");
      const { sessionToken } = await auth.changeInitialPassword(first.ticket, "own-password-1");
      return `${SESSION_COOKIE}=${sessionToken}`;
    };
    const alice = await login("13900000000");
    const admin = await login("13900000001");

    const form = { "content-type": "application/x-www-form-urlencoded", host: "ferry.test" };
    const manage = (method: "GET" | "POST", path = "", payload?: object, headers: Record<string, string> = { cookie: admin, origin: ORIGIN }) =>
      app.inject({ method, url: `/api/admin/agent-callbacks${path}`, headers, payload });
    const add = async (name: string, url: string) => {
      const res = await manage("POST", "", { name, url });
      expect(res.statusCode).toBe(201);
      return res.json() as { id: string; name: string; url: string };
    };
    const remove = (id: string) => manage("POST", `/${id}/delete`);
    const register = (redirectUris: string[], name = "WorkBuddy") =>
      app.inject({ method: "POST", url: "/oauth/register", payload: { client_name: name, redirect_uris: redirectUris } });
    const query = (clientId: string, redirectUri: string) =>
      new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state: "s" }).toString();
    const open = (clientId: string, redirectUri: string) =>
      app.inject({ method: "GET", url: `/oauth/authorize?${query(clientId, redirectUri)}`, headers: { cookie: alice } });
    const decide = (clientId: string, redirectUri: string) =>
      app.inject({ method: "POST", url: "/oauth/authorize", headers: { ...form, origin: ORIGIN, cookie: alice }, payload: `${query(clientId, redirectUri)}&decision=allow` });
    const token = (fields: Record<string, string>) =>
      app.inject({ method: "POST", url: "/oauth/token", headers: form, payload: new URLSearchParams(fields).toString() });
    const code = async (clientId: string, redirectUri: string) =>
      new URL(String((await decide(clientId, redirectUri)).headers.location)).searchParams.get("code")!;
    const exchange = (clientId: string, redirectUri: string, value: string) =>
      token({ grant_type: "authorization_code", code: value, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri });
    const refresh = (clientId: string, refreshToken: string) => token({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });
    const grant = async (clientId: string, redirectUri: string) => {
      const res = await exchange(clientId, redirectUri, await code(clientId, redirectUri));
      expect(res.statusCode).toBe(200);
      return { access: res.json().access_token as string, refresh: res.json().refresh_token as string };
    };
    return {
      auth, authStore, audit, service, app, alice, admin, manage, add, remove, register, open, decide, code, exchange, refresh, grant,
      labelOf: async (accessToken: string) => (await auth.tokenUser(accessToken))?.label,
    };
  }
  /** 谁都能自己编一个 client_id,不经过注册 */
  const forge = (redirectUris: string[]) => `fc_${Buffer.from(JSON.stringify({ n: "x", r: redirectUris })).toString("base64url")}`;

  it("添加后不用重启就能授权;各处用管理员填的名称,不顶掉员工本机的 WorkBuddy", async () => {
    const s = await setup();
    const local = (await s.register([LOCAL])).json().client_id;
    const mine = await s.grant(local, LOCAL);
    expect(await s.labelOf(mine.access)).toBe("WorkBuddy(浏览器授权)");

    expect((await s.register([CLOUD])).statusCode).toBe(400);
    await s.add("dsh-work", CLOUD);
    const reg = await s.register([CLOUD]);
    expect(reg.statusCode).toBe(201);
    const clientId = reg.json().client_id;

    const page = await s.open(clientId, CLOUD);
    expect(page.body).toContain("授权 dsh-work");
    expect(page.body).toContain("授权后回到 dsh.example.com");
    expect(page.body).not.toContain("WorkBuddy");
    expect(String(page.headers["content-security-policy"])).toMatch(/form-action 'self' [^;]* https:\/\/dsh\.example\.com;/);
    const localPage = await s.open(local, LOCAL);
    expect(localPage.body).toContain("授权后回到本机 localhost:43123");
    expect(String(localPage.headers["content-security-policy"])).not.toContain("https:");

    expect(String((await s.decide(clientId, CLOUD)).headers.location)).toMatch(/^https:\/\/dsh\.example\.com\/oauth\/callback\?code=.+&state=s$/);
    const first = await s.grant(clientId, CLOUD);
    expect(await s.labelOf(first.access)).toBe("dsh-work(浏览器授权)");
    // 云端重新授权只顶掉同一个地址的;本机重新授权也不动云端的
    const second = await s.grant(clientId, CLOUD);
    expect(await s.labelOf(first.access)).toBeUndefined();
    expect(await s.labelOf(mine.access)).toBe("WorkBuddy(浏览器授权)");
    const again = await s.grant(local, LOCAL);
    expect(await s.labelOf(mine.access)).toBeUndefined();
    expect(await s.labelOf(again.access)).toBe("WorkBuddy(浏览器授权)");
    expect(await s.labelOf(second.access)).toBe("dsh-work(浏览器授权)");
    expect((await s.refresh(clientId, second.refresh)).statusCode).toBe(200);

    const labels = (await s.audit.list({ limit: 50, action: "token.create" })).map((e) => e.detail.label);
    expect(labels).toContain("dsh-work(浏览器授权)");
  });

  it("本机 agent 自称和名单里的名称一样,重新授权也不顶掉云端的", async () => {
    const s = await setup();
    await s.add("dsh-work", CLOUD);
    const cloud = await s.grant((await s.register([CLOUD])).json().client_id, CLOUD);
    await s.grant((await s.register([LOCAL], "dsh-work")).json().client_id, LOCAL);
    expect(await s.labelOf(cloud.access)).toBe("dsh-work(浏览器授权)");
  });

  it("不在名单里的、只差端口或路径的、不是 https 的,注册、授权页、点允许都拒绝,不跳转", async () => {
    const s = await setup();
    await s.add("dsh-work", CLOUD);
    for (const url of ["https://evil.example/cb", "https://dsh.example.com:8443/oauth/callback", `${CLOUD}/x`, "http://dsh.example.com/oauth/callback"]) {
      const reg = await s.register([CLOUD, url]);
      expect(reg.json(), url).toEqual({ error: "invalid_redirect_uri", error_description: CALLBACK_NOT_ALLOWED });
      // 绕过注册,自己编 client_id
      for (const res of [await s.open(forge([url]), url), await s.decide(forge([url]), url)]) {
        expect(res.statusCode, url).toBe(400);
        expect(res.body).toContain(CALLBACK_NOT_ALLOWED);
        expect(res.headers.location).toBeUndefined();
      }
    }
    // 地址在名单里,但这个客户端没有注册它
    expect((await s.open(forge([LOCAL]), CLOUD)).body).toContain("和注册时的不一致");
  });

  it("删除后:访问令牌、刷新令牌、没用的授权码都失效,不能再授权;同一个客户端别的地址不受影响;加回来也要重新授权", async () => {
    const s = await setup();
    const entry = await s.add("dsh-work", CLOUD);
    await s.add("other", OTHER);
    const clientId = (await s.register([CLOUD, OTHER])).json().client_id;
    const gone = await s.grant(clientId, CLOUD);
    const kept = await s.grant(clientId, OTHER);
    const unused = await s.code(clientId, CLOUD);

    expect((await s.remove(entry.id)).statusCode).toBe(200);
    expect((await s.remove(entry.id)).statusCode).toBe(404);
    expect((await s.remove("不是 uuid")).statusCode).toBe(404);
    expect(await s.labelOf(gone.access)).toBeUndefined();
    expect((await s.refresh(clientId, gone.refresh)).json()).toEqual({ error: "invalid_grant", error_description: CALLBACK_NOT_ALLOWED });
    expect((await s.open(clientId, CLOUD)).body).toContain(CALLBACK_NOT_ALLOWED);
    expect(await s.labelOf(kept.access)).toBe("other(浏览器授权)");
    expect((await s.refresh(clientId, kept.refresh)).statusCode).toBe(200);

    await s.add("dsh-work", CLOUD);
    expect((await s.exchange(clientId, CLOUD, unused)).json()).toMatchObject({ error: "invalid_grant" });
    expect((await s.refresh(clientId, gone.refresh)).statusCode).toBe(400);
    expect(await s.labelOf(gone.access)).toBeUndefined();

    const events = (await s.audit.list({ limit: 50 })).filter((e) => e.action.startsWith("agent_callback.")).reverse();
    expect(events.map((e) => [e.action, e.actorId, e.detail])).toEqual([
      ["agent_callback.create", "local:admin", { name: "dsh-work", url: CLOUD }],
      ["agent_callback.create", "local:admin", { name: "other", url: OTHER }],
      ["agent_callback.delete", "local:admin", { name: "dsh-work", url: CLOUD, revoked: 1 }],
      ["agent_callback.create", "local:admin", { name: "dsh-work", url: CLOUD }],
    ]);
  });

  it("删除和授权同时发生:不会留下有效的授权;刚作废的授权不会被“最近使用时间”写回有效", async () => {
    const s = await setup();
    for (let i = 0; i < 10; i++) {
      const entry = await s.add("dsh-work", CLOUD);
      const [granted] = await Promise.allSettled([
        s.auth.grantOAuth("local:alice", "fc_x", "dsh-work(浏览器授权)", CLOUD),
        s.auth.deleteCallback("local:admin", entry.id),
      ]);
      if (granted.status === "fulfilled") expect(await s.labelOf(granted.value.accessToken)).toBeUndefined();
      else expect(granted.reason).toBeInstanceOf(OAuthGrantError);
    }
    const entry = await s.add("dsh-work", CLOUD);
    const { accessToken } = await s.auth.grantOAuth("local:alice", "fc_x", "dsh-work(浏览器授权)", CLOUD);
    // 读到令牌之后、写最近使用时间之前,地址被删除
    const touch = s.authStore.touchToken.bind(s.authStore);
    s.authStore.touchToken = async (id, at) => {
      await s.auth.deleteCallback("local:admin", entry.id);
      await touch(id, at);
    };
    await s.auth.tokenUser(accessToken);
    s.authStore.touchToken = touch;
    expect(await s.labelOf(accessToken)).toBeUndefined();
  });

  it("名单只有管理员在网页上能看、能改;令牌一律拒绝;名称和地址都不能重复", async () => {
    const s = await setup();
    const entry = await s.add("dsh-work", CLOUD);
    const { token } = await s.auth.createToken("local:admin", "agent");
    const denied: Record<string, string>[] = [
      { authorization: `Bearer ${token}` },
      { authorization: `Bearer ${token}`, cookie: s.admin, origin: ORIGIN },
      { cookie: s.alice, origin: ORIGIN },
    ];
    for (const headers of denied) {
      expect((await s.manage("GET", "", undefined, headers)).statusCode).toBe(403);
      expect((await s.manage("POST", "", { name: "x", url: OTHER }, headers)).statusCode).toBe(403);
      expect((await s.manage("POST", `/${entry.id}/delete`, undefined, headers)).statusCode).toBe(403);
    }
    expect((await s.manage("POST", "", { name: "x", url: OTHER }, { cookie: s.admin, origin: "http://evil.apps.test" })).statusCode).toBe(403);
    expect((await s.manage("GET", "", undefined, {})).statusCode).toBe(401);

    expect((await s.manage("POST", "", { name: "x", url: "https://DSH.example.com:443/oauth/callback" })).statusCode).toBe(409);
    expect((await s.manage("POST", "", { name: "dsh-work", url: OTHER })).statusCode).toBe(409);
    expect((await s.manage("POST", "", { name: "x", url: "http://a.example/cb" })).statusCode).toBe(400);
    const list = (await s.manage("GET")).json();
    expect(list).toEqual([{ id: entry.id, name: "dsh-work", url: CLOUD, createdAt: expect.any(String) }]);
  });

  it("确认单上发起的 agent 也是管理员填的名称", async () => {
    const s = await setup();
    await s.add("dsh-work", CLOUD);
    const { access } = await s.grant((await s.register([CLOUD])).json().client_id, CLOUD);
    const call = (method: "GET" | "POST", url: string, payload?: object) =>
      s.app.inject({ method, url, headers: { authorization: `Bearer ${access}` }, payload });
    await call("POST", "/api/apps/prepare", { name: "ledger" });
    const res = await call("POST", "/api/apps/ledger/visibility", { visibility: "company" });
    expect(res.statusCode).toBe(202);
    expect(res.json().agent).toBe("dsh-work(浏览器授权)");
  });
});
