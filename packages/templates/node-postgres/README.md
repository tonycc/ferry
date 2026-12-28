# node-postgres

TypeScript(Node.js 标准库的 http 模块)加 PostgreSQL 的网页应用。适合表单、登记、清单、台账、报表这类需要保存数据的应用。

## 文件

- `app.yaml`:发布清单。`name` 改成应用名,`visibility` 改成用户选定的可见范围(self 仅自己、department 本部门、company 全公司;后两档第一次上线后要用户在 Ferry 网页上确认才生效)。
- `src/server.ts`:应用代码。`/healthz` 是健康检查接口,要保留,数据库连不上时返回非 200。
- `src/notify.ts`:给同事发钉钉工作通知的 `notify(收件人 ID 数组, 正文, 链接?)`,由 Ferry 代发。用不到时可以删掉。
- `src/files.ts`:保存、下载、删除用户上传的文件。用不到时连同 `migrations/003_files.sql`、`server.ts` 里的 `/files` 部分一起删掉。
- `src/migrate.ts`:执行迁移的脚本,每次发布都会运行,一般不用改。
- `migrations/`:数据库结构变更,按文件名顺序执行,每个文件只执行一次。改表结构时新增一个文件(如 `002_add_amount.sql`),不要改已经发布过的文件。
- `package.json`:依赖。运行时用的写在 `dependencies`,只在编译时用的(类型定义等)写在 `devDependencies`,版本号要真实存在。
- `package-lock.json`:依赖的确切版本,构建时按它安装。改了依赖后运行 `npm install` 会自动更新,不要手改;打包时要带上。
- `tsconfig.json`:TypeScript 设置(严格模式),一般不用改。
- `Dockerfile`:构建时运行 `package.json` 的 `build` 脚本(模板里是 `tsc`:类型检查并编译到 `dist/`),类型错误会让发布失败。由 Ferry 托管,改了也不生效。

## 发布前先自己检查

本地有 Node.js 时,发布前在应用目录里运行:

```bash
npm install && npm run build
```

没有报错再打包发布,类型错误(字段名写错、参数类型不对)和前端打包错误在这一步就能发现。
打包时带上 `package-lock.json`,不要把 `node_modules` 和 `dist` 打进代码包。

## 约定

- 端口从 `PORT` 环境变量读取,数据库连接串从 `DATABASE_URL` 读取,不要写死。
- 发布顺序是先启动新代码、再执行迁移:启动阶段不要查询业务表(`server.ts` 在收到请求时才查询),
  否则用到这次迁移才建的表时,应用会一启动就崩溃。
- 不要做注册登录:访问者是谁从请求头读取,见 `server.ts` 里的 `visitor()`。
- 角色和权限:模板带了一个成员和角色的示例(`migrations/002_members.sql`、`server.ts` 里的 `roleOf()` 和 `/members` 页面)。
  负责人始终是管理员(请求头 `X-Ferry-App-Owner-Id` 和访问者 ID 相同);管理员在 `/members` 页面里搜同事
  (页面调用 Ferry 的 `/__ferry/users`)、分配角色;不在成员表里的人只能看。权限在服务端每个接口里判断。
  用不到角色时可以删掉这部分;角色名和各接口要求的角色按需要改。
- 修改数据的请求(POST、PUT、DELETE 等)只接受本应用页面发来的 JSON 或文件内容:页面里调用时带上 `content-type: application/json`(上传文件时是 `application/octet-stream`)。
  所有员工应用在同一个上级域名下,别的应用的页面也能带着访问者的登录状态发请求,`server.ts` 的 `fromOwnPage()` 统一拦下这类请求,不要去掉。
- 上传的文件用 `src/files.ts`:内容存在 Ferry 给的持久目录里(环境变量 `FERRY_DATA_DIR`,换容器、下线后再发布都不会丢),
  文件名、大小、上传人存在 `files` 表里(`migrations/003_files.sql`)。`server.ts` 里的 `/files` 页面和 `/api/files` 接口是示例,按业务改权限和页面。
  不要把文件内容存进数据库,也不要写到别的目录(换容器时会丢)。
  - 页面把文件直接作为请求体发送,`content-type` 用 `application/octet-stream`,不转 base64、不用 `FormData`(`fromOwnPage()` 会拒绝)。
  - 单个文件不超过 100 MB。应用的总空间有上限,由平台管理员设置,`saveFile()` 每次上传时向 Ferry 查;到了上限只是不能再上传。
  - 文件写好后不再改动,替换就是上传新的、删掉旧的;删除后过 7 天才真正清理。这样用备份恢复数据后,文件和数据库对得上。
  - 下载用 `sendFile()`,调用前检查权限:png、jpeg、gif、webp 图片直接显示,其他文件(包括 SVG、HTML)一律下载。
  - 本地运行时文件存在系统的临时目录里,不检查总空间。
- 钉钉通知:在服务端调用 `src/notify.ts` 的 `notify()`,收件人用 Ferry 用户 ID(存下来的 `X-Ferry-User-Id`,
  或成员页查到的 ID),只发得到能打开这个应用的在职同事。不要让用户去建钉钉群机器人。
  `notify()` 发不出去时只返回 `ok: false`,不抛错;不要让通知失败影响保存、审批这些操作。
  本地运行时没有 `FERRY_NOTIFY_URL`,`notify()` 什么都不发。
- 本地调试:直接运行时没有 Ferry 的网关,除了 `/healthz` 都返回 401。请求时自己带上身份请求头,例如
  `curl -H 'X-Ferry-User-Id: me' -H 'X-Ferry-App-Owner-Id: me' http://localhost:3000/`(两个 ID 相同表示负责人)。
- 页面可以直接在 `server.ts` 里拼 HTML(记得用 `escapeHtml` 转义用户输入),
  也可以在页面里用浏览器端的 JavaScript 调用应用自己的 JSON 接口。

## 用 Vue 或 React 写页面

页面多、交互复杂,或者用户要用 Vue、React 时,仍用这个模板,在里面加一个 Vite 前端,不要换别的模板或框架:

1. 前端源码放在 `web/`(入口 `web/index.html`),在应用根目录加 `vite.config.ts`,把产物输出到 `dist/public`:

   ```ts
   import { defineConfig } from "vite";
   import vue from "@vitejs/plugin-vue"; // React 用 @vitejs/plugin-react

   export default defineConfig({
     root: "web",
     plugins: [vue()],
     build: { outDir: "../dist/public", emptyOutDir: true },
     // 本地开发时把接口转给 server.ts。没有 Ferry 的网关,要自己带上身份请求头(两个 ID 相同表示负责人)
     server: {
       proxy: { "/api": { target: "http://localhost:3000", headers: { "X-Ferry-User-Id": "me", "X-Ferry-App-Owner-Id": "me" } } },
     },
   });
   ```

2. `package.json` 的 `build` 改成 `"vite build && tsc"`。`vite`、插件和 `vue` / `react`、`react-dom` 等前端依赖
   都写在 `devDependencies`:它们在构建时打包进页面,运行时用不到。改完运行 `npm install` 更新 `package-lock.json`。`tsconfig.json` 不用改,它只编译 `src/`。
   不打包、原样复制的文件(图标、图片等)放在 `web/public/`,但不要在里面建 `assets` 目录:它会和打包产物混在一起。
3. 服务端仍是 `src/server.ts`,接口都放在 `/api/` 下(页面里调用时同样要带 `content-type: application/json`),
   删掉模板里返回 HTML 的 `/` 路由,在 `createServer` 的最后、`404` 之前加上返回页面的代码:

   ```ts
   import { readFile } from "node:fs/promises";
   import { extname, join, resolve, sep } from "node:path";
   import { fileURLToPath } from "node:url";

   /** Vite 打包出的页面:编译后 server.js 在 dist/,页面在 dist/public/ */
   const PUBLIC_DIR = fileURLToPath(new URL("./public/", import.meta.url));
   const ASSETS_DIR = join(PUBLIC_DIR, "assets") + sep;
   /** Vite 打包产物的文件名带内容哈希,如 index-BtVYyJRG.js */
   const HASHED = /-[\w-]{8}\.\w+$/;
   const TYPES: Record<string, string> = {
     ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
     ".css": "text/css; charset=utf-8", ".json": "application/json", ".map": "application/json",
     ".txt": "text/plain; charset=utf-8", ".webmanifest": "application/manifest+json", ".wasm": "application/wasm",
     ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
     ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon",
     ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf",
   };

   /**
    * 返回页面文件。找不到文件时,前端路由(没有扩展名的路径,或浏览器直接打开的页面,如 /orders/3、/users/zhang.san)
    * 都返回 index.html;其他找不到的返回 false
    */
   async function servePage(req: IncomingMessage, pathname: string, res: ServerResponse): Promise<boolean> {
     let file: string;
     try {
       file = resolve(PUBLIC_DIR, "." + decodeURIComponent(pathname));
     } catch {
       return false;
     }
     if (!file.startsWith(PUBLIC_DIR) && file + sep !== PUBLIC_DIR) return false;
     let body = await readFile(file).catch(() => undefined);
     if (!body) {
       const isPage = !extname(file) || (req.headers.accept ?? "").includes("text/html");
       if (!isPage || file.startsWith(ASSETS_DIR)) return false;
       file = join(PUBLIC_DIR, "index.html");
       body = await readFile(file).catch(() => undefined);
       if (!body) return false;
     }
     res.writeHead(200, {
       "content-type": TYPES[extname(file)] ?? "application/octet-stream",
       "x-content-type-options": "nosniff",
       // 带哈希的打包产物内容变了文件名就变,可以长期缓存;
       // 其他文件(index.html、web/public/ 里原样复制的文件)每次都要取新的,发布后同事才能看到新版本
       "cache-control": file.startsWith(ASSETS_DIR) && HASHED.test(file) ? "public, max-age=31536000, immutable" : "no-cache",
     });
     res.end(req.method === "HEAD" ? undefined : body);
     return true;
   }
   ```

   ```ts
   // createServer 里,其他路由之后:
   if ((req.method === "GET" || req.method === "HEAD") && !url.pathname.startsWith("/api/") && (await servePage(req, url.pathname, res))) return;
   res.writeHead(404).end();
   ```

4. 本地开发:一个终端运行 `npm run build && node dist/server.js`(改了服务端后重新运行),另一个运行 `npx vite` 调页面。

