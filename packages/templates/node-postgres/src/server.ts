import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import pg from "pg";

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

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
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
    if (!who) return json(res, 401, { error: "没有访问者身份" });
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
      const id = decodeURIComponent(url.pathname.slice("/api/members/".length));
      if (!url.pathname.startsWith("/api/members/") || !id) return json(res, 404, { error: "没有这个接口" });
      if (req.method === "PUT") {
        const input = JSON.parse((await readBody(req)) || "{}") as { name?: unknown; role?: unknown };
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

    if (url.pathname === "/items" && req.method === "POST") {
      if (!role) return json(res, 403, { error: "你只能查看,需要编辑权限请联系管理员" });
      const input = JSON.parse((await readBody(req)) || "{}") as { title?: unknown };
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
        `<h1>my-app</h1><p>你好,${escapeHtml(who.name)}</p>${manage}<p>items 表里有 ${rows[0]?.count ?? 0} 条记录</p>`,
      );
    }
    res.writeHead(404).end();
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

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
  if (members.length === 0) return;
  // 按 ID 批量查:离职的和不再能打开应用的都返回 unavailable
  const { users } = await api("/__ferry/users?ids=" + members.map((m) => encodeURIComponent(m.id)).join(","));
  const unavailable = new Set(users.filter((u) => u.unavailable).map((u) => u.id));
  for (const m of members) {
    const note = unavailable.has(m.id) ? "(已不能使用这个应用,可以移除)" : "";
    list.append(item(m.name + " - " + roleNames[m.role] + note, [["移除", () => api("/api/members/" + encodeURIComponent(m.id), { method: "DELETE" }).then(load)]]));
  }
}
document.getElementById("search").onclick = async () => {
  const { users } = await api("/__ferry/users?q=" + encodeURIComponent(document.getElementById("q").value));
  const found = document.getElementById("found");
  found.replaceChildren(...users.map((u) => item(u.name + "(" + departments(u) + ")", [["设为编辑", () => save(u, "editor")], ["设为管理员", () => save(u, "admin")]])));
};
load();
</script></body></html>`;

server.listen(port, () => console.log(`listening on ${port}`));
