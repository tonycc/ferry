/**
 * 假的钉钉通讯录接口,本机试钉钉同步用(任务 3.9;拿到真实的钉钉应用凭据 P5 之前)。
 *
 *   pnpm tsx scripts/fake-dingtalk/server.ts [通讯录文件] [端口]
 *
 * 默认读同目录的 contacts.json、监听 127.0.0.1:18090。每次请求都重新读文件:改文件(删一个人、改部门)后
 * 在控制台点“立即同步”就能看到效果。Ferry 这边这样配:
 *
 *   DINGTALK_APP_KEY=fake DINGTALK_APP_SECRET=fake
 *   DINGTALK_API_URL=http://127.0.0.1:18090
 *   DINGTALK_TOKEN_URL=http://127.0.0.1:18090/v1.0/oauth2/accessToken
 *
 * 只实现 Ferry 用到的几个接口,返回格式按钉钉开放平台文档。发工作通知只打印出来(要在钉钉页填 AgentId)。
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

interface Department {
  dept_id: number;
  parent_id?: number;
  name: string;
}
interface User {
  userid: string;
  name: string;
  mobile?: string;
  job_number?: string;
  dept_id_list: number[];
}

const file = process.argv[2] ?? fileURLToPath(new URL("contacts.json", import.meta.url));
const port = Number(process.argv[3] ?? 18090);
const read = () => JSON.parse(readFileSync(file, "utf8")) as { departments: Department[]; users: User[] };

createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const send = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const data = read();
    const dept = data.departments.find((d) => d.dept_id === Number(body.dept_id));
    console.log(`${req.method} ${path} ${body.dept_id ?? ""}`);
    switch (path) {
      case "/v1.0/oauth2/accessToken":
        return send({ accessToken: "fake-token", expireIn: 7200 });
      case "/topapi/v2/department/get":
        if (!dept) return send({ errcode: 60003, errmsg: "未找到对应部门" });
        return send({
          errcode: 0,
          result: { dept_id: dept.dept_id, name: dept.name, parent_id: dept.parent_id },
        });
      case "/topapi/v2/department/listsubid":
        if (!dept) return send({ errcode: 60003, errmsg: "未找到对应部门" });
        return send({ errcode: 0, result: { dept_id_list: data.departments.filter((d) => d.parent_id === dept.dept_id).map((d) => d.dept_id) } });
      case "/topapi/v2/user/list": {
        // 按 size 分页,检验 Ferry 的翻页
        const members = data.users.filter((u) => u.dept_id_list.includes(Number(body.dept_id)));
        const cursor = Number(body.cursor ?? 0);
        const size = Math.min(Number(body.size ?? 10), 2);
        const list = members.slice(cursor, cursor + size);
        const has_more = cursor + size < members.length;
        return send({ errcode: 0, result: { has_more, ...(has_more ? { next_cursor: cursor + size } : {}), list } });
      }
      case "/topapi/message/corpconversation/asyncsend_v2": {
        const msg = body.msg as { text?: { content?: string } } | undefined;
        console.log(`  工作通知 agent_id=${body.agent_id} → ${body.userid_list}\n  ${msg?.text?.content?.replace(/\n/g, "\n  ")}`);
        return send({ errcode: 0, task_id: Date.now(), request_id: "fake" });
      }
      default:
        return send({ errcode: 404, errmsg: "fake: 没有这个接口" }, 404);
    }
  });
}).listen(port, "127.0.0.1", () => console.log(`假钉钉:http://127.0.0.1:${port},通讯录文件 ${file}`));
