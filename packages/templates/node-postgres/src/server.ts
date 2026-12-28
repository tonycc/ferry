import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { finished } from "node:stream/promises";
import pg from "pg";
import { cleanupFiles, deleteFile, getFile, listFiles, MAX_FILE_BYTES, saveFile, sendFile, UploadError } from "./files.js";

const port = Number(process.env.PORT ?? 3000);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

interface Visitor {
  id: string;
  name: string;
  departments: string[];
  /** 部门名称,和 departments 一一对应 */
  departmentNames: string[];
  /** 是不是这个应用当前的负责人(转交后自动换成新负责人) */
  isOwner: boolean;
}

/**
 * 访问者是谁:由 Ferry 的登录网关放在请求头里,应用自己不用做登录。
 * 请求头只能由网关写入(访问者伪造的会被删掉),可以直接相信。
 */
function visitor(req: IncomingMessage): Visitor | undefined {
  const id = req.headers["x-ferry-user-id"];
  if (typeof id !== "string" || !id) return undefined;
  const name = req.headers["x-ferry-user-name"];
  const departments = req.headers["x-ferry-user-departments"];
  const departmentNames = req.headers["x-ferry-user-department-names"];
  return {
    id,
    // 姓名按 UTF-8 百分号编码
    name: decodeURIComponent(typeof name === "string" ? name : ""),
    departments: (typeof departments === "string" ? departments : "").split(",").filter(Boolean),
    // 每个名称单独百分号编码,用逗号分隔
    departmentNames: (typeof departmentNames === "string" ? departmentNames : "")
      .split(",")
      .filter(Boolean)
      .map(decodeURIComponent),
    isOwner: req.headers["x-ferry-app-owner-id"] === id,
  };
}

/**
 * 应用自己的角色(示例):负责人始终是管理员;其他人看 members 表,不在表里的只能看。
 * 权限一律在服务端接口里判断,只在页面上隐藏按钮没用(同事能直接调用接口)。
 * 按需要改角色名和各接口要求的角色,比如加一个只能审批的角色
 */
type Role = "admin" | "editor";
const ROLES: readonly Role[] = ["admin", "editor"];

async function roleOf(who: Visitor): Promise<Role | undefined> {
  if (who.isOwner) return "admin";
  const { rows } = await pool.query<{ role: Role }>("select role from members where user_id = $1", [who.id]);
  return rows[0]?.role;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function send(res: ServerResponse, status: number, type: string, body: string) {
  res.writeHead(status, { "content-type": type });
  res.end(body);
}

const json = (res: ServerResponse, status: number, data: unknown) =>
  send(res, status, "application/json; charset=utf-8", JSON.stringify(data));

/**
 * JSON 请求体上限(要整个读进内存)。不设上限时,一个超大请求就能把应用的内存用完。
 * 上传文件不走这里,见 files.ts 的 saveFile()
 */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

class BodyTooLarge extends Error {}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** 读 JSON 请求体;不是合法的 JSON 对象时返回 undefined(调用方回 400),超过上限时抛出 BodyTooLarge(回 413) */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const text = await readBody(req);
  try {
    const value: unknown = JSON.parse(text || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 修改数据的请求只接受本应用页面发来的 JSON,或者上传的文件内容。所有员工应用在同一个上级域名下,浏览器把它们当成同站,
 * 登录状态会随别的应用页面发来的请求一起带上:
 * - 要求 Content-Type 是 application/json 或 application/octet-stream:别的网站发这两种请求要先预检,应用不回 CORS 头,
 *   浏览器就不会发出去。不要加 multipart/form-data、text/plain:别的网站的表单不用预检就能直接发;
 * - 浏览器带了 Sec-Fetch-Site 时只接受 same-origin。
 * 新增修改数据的接口也要走这里(createServer 里已经对所有非 GET 请求统一检查)
 */
function fromOwnPage(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin") return false;
  const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  return type === "application/json" || type === "application/octet-stream";
}

interface Item {
  id: number;
  title: string;
  created_at: Date;
}

const server = createServer(async (req, res) => {
  try {
    // 健康检查:数据库连不上时返回 500,Ferry 据此判断应用是否可用
    if (req.url === "/healthz") {
      await pool.query("select 1");
      return json(res, 200, { ok: true });
    }
    const url = new URL(req.url ?? "/", "http://app");
    const who = visitor(req);
    // 经 Ferry 打开时一定有身份;本地调试时自己带上请求头,见 README
    if (!who) return json(res, 401, { error: "没有访问者身份:请经 Ferry 打开应用(本地调试时带上 X-Ferry-User-Id 请求头)" });
    if (req.method !== "GET" && req.method !== "HEAD" && !fromOwnPage(req)) {
      return json(res, 403, { error: "只接受本应用页面发来的 JSON 请求和文件上传" });
    }
    const role = await roleOf(who);

    if (url.pathname === "/api/me") return json(res, 200, { id: who.id, name: who.name, role: role ?? null });

    // ---- 成员和角色:只有管理员能看、能改 ----
    if (url.pathname === "/members" || url.pathname.startsWith("/api/members")) {
      if (role !== "admin") return json(res, 403, { error: "只有管理员能管理成员" });
      if (url.pathname === "/members") return send(res, 200, "text/html; charset=utf-8", MEMBERS_PAGE);
      if (url.pathname === "/api/members" && req.method === "GET") {
        const { rows } = await pool.query("select user_id as id, name, role from members order by name");
        return json(res, 200, rows);
      }
      if (!url.pathname.startsWith("/api/members/")) return json(res, 404, { error: "没有这个接口" });
      let id: string;
      try {
        id = decodeURIComponent(url.pathname.slice("/api/members/".length));
      } catch {
        return json(res, 400, { error: "用户 ID 编码不对" });
      }
      if (!id) return json(res, 404, { error: "没有这个接口" });
      if (req.method === "PUT") {
        const input = await readJson(req);
        if (!input) return json(res, 400, { error: "请求内容要是 JSON 对象" });
        const name = String(input.name ?? "").trim();
        if (!name || !ROLES.includes(input.role as Role)) return json(res, 400, { error: "姓名不能为空,角色只能是 admin 或 editor" });
        await pool.query(
          `insert into members (user_id, name, role) values ($1, $2, $3)
           on conflict (user_id) do update set name = excluded.name, role = excluded.role, updated_at = now()`,
          [id, name, input.role],
        );
        return json(res, 200, { ok: true });
      }
      if (req.method === "DELETE") {
        await pool.query("delete from members where user_id = $1", [id]);
        return json(res, 200, { ok: true });
      }
      return json(res, 405, { error: "不支持的请求方法" });
    }

    // ---- 文件(示例):有角色的人能上传,上传人自己和管理员能删,能打开应用的人都能下载。按业务需要改 ----
    if (url.pathname === "/files") return send(res, 200, "text/html; charset=utf-8", FILES_PAGE);
    if (url.pathname === "/api/files" && req.method === "GET") return json(res, 200, await listFiles(pool));
    if (url.pathname === "/api/files" && req.method === "POST") {
      if (!role) throw new UploadError(403, "你只能查看,需要编辑权限请联系管理员");
      const file = await saveFile(pool, req, {
        name: url.searchParams.get("name") ?? "",
        type: url.searchParams.get("type") ?? "",
        uploaderId: who.id,
        uploaderName: who.name,
      });
      return json(res, 201, file);
    }
    if (url.pathname.startsWith("/api/files/")) {
      const file = await getFile(pool, url.pathname.slice("/api/files/".length));
      if (!file) return json(res, 404, { error: "文件不存在或已删除" });
      if (req.method === "GET") return await sendFile(res, file);
      if (req.method === "DELETE") {
        if (role !== "admin" && file.uploaderId !== who.id) return json(res, 403, { error: "只有上传人和管理员能删除" });
        await deleteFile(pool, file.id);
        return json(res, 200, { ok: true });
      }
      return json(res, 405, { error: "不支持的请求方法" });
    }

    if (url.pathname === "/items" && req.method === "POST") {
      if (!role) return json(res, 403, { error: "你只能查看,需要编辑权限请联系管理员" });
      const input = await readJson(req);
      if (!input) return json(res, 400, { error: "请求内容要是 JSON 对象" });
      const title = String(input.title ?? "").trim();
      if (!title) return json(res, 400, { error: "title 不能为空" });
      const { rows } = await pool.query<Item>(
        "insert into items (title) values ($1) returning id, title, created_at",
        [title],
      );
      return json(res, 201, rows[0]);
    }
    if (url.pathname === "/") {
      // 数据库只在收到请求时查询:发布时先启动新代码再执行迁移,启动阶段不能依赖这次迁移才建的表
      const { rows } = await pool.query<{ count: number }>("select count(*)::int as count from items");
      const manage = role === "admin" ? `<p><a href="/members">管理成员</a></p>` : "";
      return send(
        res,
        200,
        "text/html; charset=utf-8",
        `<h1>my-app</h1><p>你好,${escapeHtml(who.name)}</p>${manage}<p><a href="/files">文件</a></p><p>items 表里有 ${rows[0]?.count ?? 0} 条记录</p>`,
      );
    }
    res.writeHead(404).end();
  } catch (err) {
    if (err instanceof BodyTooLarge) {
      // 不再读剩下的内容,回完 413 就断开连接
      res.setHeader("connection", "close");
      return json(res, 413, { error: "请求内容太大,上限 5 MB" });
    }
    if (err instanceof UploadError) {
      // 没收完就回复并断开的话,浏览器往往只报“连接断开”,看不到原因:不太大时先收完(丢掉)再回复
      if (!req.destroyed && Number(req.headers["content-length"]) <= MAX_FILE_BYTES) await finished(req.resume()).catch(() => {});
      else if (!req.readableEnded) res.setHeader("connection", "close");
      return json(res, err.status, { error: err.message });
    }
    // 客户端中途断开(关了页面、断网):连接已经没了,不用回复,也不记错误日志
    if (req.socket.destroyed) return;
    console.error(err);
    // 下载发到一半出错:直接断开,让浏览器知道没下载完整
    if (res.headersSent) return void res.destroy();
    res.writeHead(500).end();
  }
});
// 网速慢的人传大文件可能超过 Node 默认的 5 分钟
server.requestTimeout = 20 * 60_000;

// 清理删掉几天的文件。不在启动时立刻执行:这时迁移可能还没跑,表还不存在;出错就等下一次
setInterval(() => void cleanupFiles(pool).catch((err: Error) => console.error(`清理文件失败:${err.message}`)), 6 * 3600_000).unref();

/**
 * 成员管理页:在这个应用能用的同事里搜人(Ferry 的 /__ferry/users,浏览器带着登录状态直接调用,
 * 只返回能打开这个应用的在职同事),给他分配角色;已有成员里离职或不再能打开应用的,标出来方便移除
 */
const MEMBERS_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>成员</title></head>
<body><p><a href="/">返回</a></p>
<input id="q" placeholder="按姓名搜索同事"> <button id="search">搜索</button>
<ul id="found"></ul>
<h2>成员</h2><ul id="members"></ul>
<script>
const roleNames = { admin: "管理员", editor: "编辑" };
const api = (url, options) => fetch(url, options).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))));
function item(text, buttons) {
  const li = document.createElement("li");
  li.textContent = text + " ";
  for (const [label, onClick] of buttons) {
    const b = document.createElement("button");
    b.textContent = label;
    b.onclick = onClick;
    li.append(b, " ");
  }
  return li;
}
const save = (user, role) =>
  api("/api/members/" + encodeURIComponent(user.id), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: user.name, role }) }).then(load);
const departments = (user) => user.departments.map((d) => d.name).join("、");
async function load() {
  const members = await api("/api/members");
  const list = document.getElementById("members");
  list.replaceChildren();
  // 按 ID 批量查(一次最多 50 个):离职的和不再能打开应用的都返回 unavailable。查不到时照样列出成员,只是不标
  const unavailable = new Set();
  try {
    for (let i = 0; i < members.length; i += 50) {
      const ids = members.slice(i, i + 50).map((m) => encodeURIComponent(m.id)).join(",");
      const { users } = await api("/__ferry/users?ids=" + ids);
      for (const u of users) if (u.unavailable) unavailable.add(u.id);
    }
  } catch (err) {
    console.warn("查成员是否还能使用失败", err);
  }
  for (const m of members) {
    const note = unavailable.has(m.id) ? "(已不能使用这个应用,可以移除)" : "";
    list.append(item(m.name + " - " + roleNames[m.role] + note, [["移除", () => api("/api/members/" + encodeURIComponent(m.id), { method: "DELETE", headers: { "content-type": "application/json" } }).then(load)]]));
  }
}
document.getElementById("search").onclick = async () => {
  const { users } = await api("/__ferry/users?q=" + encodeURIComponent(document.getElementById("q").value));
  const found = document.getElementById("found");
  found.replaceChildren(...users.map((u) => item(u.name + "(" + departments(u) + ")", [["设为编辑", () => save(u, "editor")], ["设为管理员", () => save(u, "admin")]])));
};
load();
</script></body></html>`;

/**
 * 文件页:上传、列表、下载、删除。文件内容直接作为请求体发送(不转 base64、不用 FormData)。
 * 上传失败时要让用户看得懂原因:应用自己拒绝时返回 { error };返回 413 又不是 JSON 的,是 Ferry 前面的 Nginx 拦下的
 */
const FILES_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>文件</title></head>
<body><p><a href="/">返回</a></p>
<input id="file" type="file" multiple> <button id="upload">上传</button> <span id="status" role="status"></span>
<ul id="files"></ul>
<script>
const MAX_BYTES = ${MAX_FILE_BYTES};
const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1) + " MB";
const GATEWAY_LIMIT = "服务器入口不允许上传这么大的文件,请联系平台管理员调大(前置 Nginx 的 client_max_body_size)";
async function uploadFile(file) {
  if (file.size > MAX_BYTES) throw new Error("文件太大:单个文件不能超过 " + mb(MAX_BYTES));
  const url = "/api/files?name=" + encodeURIComponent(file.name) + "&type=" + encodeURIComponent(file.type);
  let res;
  try {
    res = await fetch(url, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file });
  } catch {
    // 入口拒绝大文件时,有的浏览器只报连接断开,看不到 413
    throw new Error("上传中断了,请检查网络后重试。" + (file.size > 20 * 1024 * 1024 ? "每次都失败的话,可能是" + GATEWAY_LIMIT : ""));
  }
  const body = await res.json().catch(() => undefined);
  if (res.ok) return body;
  throw new Error((body && body.error) || (res.status === 413 ? GATEWAY_LIMIT : "上传失败(" + res.status + "),请稍后重试"));
}
async function load() {
  const files = await (await fetch("/api/files")).json();
  document.getElementById("files").replaceChildren(...files.map((f) => {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = "/api/files/" + f.id;
    a.textContent = f.name;
    const b = document.createElement("button");
    b.textContent = "删除";
    b.onclick = async () => {
      const res = await fetch(a.href, { method: "DELETE", headers: { "content-type": "application/json" } });
      if (!res.ok) document.getElementById("status").textContent = (await res.json()).error;
      await load();
    };
    li.append(a, " " + mb(f.size) + " " + f.uploaderName + " ", b);
    return li;
  }));
}
document.getElementById("upload").onclick = async () => {
  const input = document.getElementById("file");
  const status = document.getElementById("status");
  const button = document.getElementById("upload");
  button.disabled = true;
  const failed = [];
  for (const file of input.files) {
    status.textContent = "正在上传 " + file.name + "(" + mb(file.size) + ")";
    try {
      await uploadFile(file);
    } catch (err) {
      failed.push(file.name + ":" + err.message);
    }
  }
  status.textContent = failed.length ? failed.join(";") : "上传完成";
  input.value = "";
  button.disabled = false;
  await load();
};
load();
</script></body></html>`;

server.listen(port, () => console.log(`listening on ${port}`));
