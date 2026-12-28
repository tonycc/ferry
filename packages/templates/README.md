# 应用模板

agent 为员工新建应用时,从这里的模板起步。模板定得越死,自动部署的成功率越高。

每个模板必须满足的约定:

- 根目录有 `app.yaml`(结构见 `packages/manifest`)和 `Dockerfile`。
- 监听 `PORT` 环境变量指定的端口。
- 提供健康检查接口(默认 `/healthz`),正常时返回 200。
- 数据库连接串只从 `DATABASE_URL` 环境变量读取,不写在代码里。
- 迁移命令可以重复执行:每次发布都会跑一遍。
- 用户上传的文件存在 Ferry 给的持久目录里(`FERRY_DATA_DIR`),不要写到别的地方(换容器时会丢)。空间上限和已用多少,应用后端带着
  `FERRY_APP_TOKEN` 查 `FERRY_STORAGE_URL`,返回 `{ limitBytes, usedBytes, measuredAt }`。写法见 `node-postgres/src/files.ts`。
- 不要自己做注册登录。访问应用前 Ferry 的登录网关已经确认了访问者是谁,并按应用的可见范围放行,
  放行时把访问者身份放在请求头里:`X-Ferry-User-Id`(用户 ID)、`X-Ferry-User-Name`(姓名,UTF-8 百分号编码,
  用 `decodeURIComponent` 解码)、`X-Ferry-User-Departments`(所属部门 ID,逗号分隔)、`X-Ferry-User-Department-Names`(部门名称,和 ID 一一对应,每个名称单独百分号编码,逗号分隔)、`X-Ferry-App-Owner-Id`(应用当前负责人的用户 ID,转交后自动换成新负责人)。示例见 `node-postgres/src/server.ts` 的 `visitor()`;静态页面用 `fetch("/whoami")`,见 `static/public/app.js`。
- `/__ferry/` 开头的路径是网关保留的,应用收不到这些请求。页面里可以调用其中两个 Ferry 接口(浏览器带着登录状态,只能在应用自己的页面里调用,应用后端调不到):
  `GET /__ferry/users` 查能打开这个应用的在职同事(`q` 按姓名搜、`department` 按部门筛、`page`/`pageSize` 翻页,每页最多 50;`ids` 按 ID 批量查,离职的和不能打开应用的只返回 `{ id, unavailable: true }`);
  `GET /__ferry/app` 返回应用名和负责人。返回里没有手机号和工号。
- 应用内的角色(管理员、编辑等)由应用自己定义、存在自己的数据库里,只按用户 ID 判断;负责人默认是管理员。示例见 `node-postgres` 的成员管理页 `/members`。

模板只用 Node.js 一套运行环境,代码用 TypeScript,构建时做类型检查(以后内网镜像源只需要准备 npm 一套)。
每个模板的 README.md 第一段是给 agent 看的简介,`list_templates` 会返回它。
改模板的 Dockerfile 时,把改之前的版本放进模板目录的 `.retired-dockerfiles/`:已上线应用的代码包里还是旧版,
和这些一致时上传不会提示“自定义 Dockerfile 已忽略”。

依赖和基础镜像都固定到确切版本,随 Ferry 发版更新:

- 每个模板带 `package-lock.json`,构建时用 `npm ci` 按它安装。改了模板的 `package.json`,或者要更新依赖,在模板目录里运行
  `npm update --package-lock-only`(用 npm 官方源,不要用镜像源:锁文件里会记下下载地址)。
- 没有锁文件的老应用按 `package.json` 安装;锁文件用不了时(和 `package.json` 对不上、缺 Linux 用的依赖)去掉它再装,构建日志里有说明。
- Dockerfile 最后一个阶段要有 `LABEL ferry.app=1`:Ferry 每晚清理时靠它认出应用镜像,没有的话旧版本的镜像会被删掉,回滚要重新构建。
- Dockerfile 里的基础镜像写到小版本(如 `node:22.24.0-alpine3.25`),要更新时改所有模板。

改了 Dockerfile、依赖或基础镜像后运行 `bash scripts/check-template-builds.sh`(需要 Docker),它实际构建上面几种情况;CI 也会跑。

目前的模板:

- `node-postgres`:TypeScript 加 PostgreSQL,需要保存数据的网页应用。
- `static`:静态网页,没有数据库;页面通过 `/whoami` 读取访问者身份。
