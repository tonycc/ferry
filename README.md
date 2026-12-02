# Ferry

把员工用 agent 做出的应用“渡”到企业内部服务器上。员工在 agent 里确认发布,Ferry 自动完成
密钥扫描、建数据库、绑域名、构建部署、数据库迁移和健康检查,最后返回访问地址。
发布不需要任何人审批;平台管理员可以随时停用任意应用。

Ferry 是夹在 agent 和 Dokploy 之间的发布编排层:只有它持有平台凭据,agent 和员工都只和它打交道。

文档:[部署指南](deploy/README.md) · [产品设计方案](docs/product-design.md) · [任务规划](docs/task-plan.md)

## 快速部署

在可访问 GitHub 的全新 Linux 服务器上(建议 4 核 8G 以上,80、443、3000 端口空闲):

```bash
git clone https://github.com/tonycc/ferry.git && cd ferry
bash scripts/install.sh
```

脚本会自动通过 `sudo` 提权安装 Docker、固定版本的 Dokploy(`v0.31.3`) 和 Ferry(优先拉取 `ghcr.io/tonycc/ferry` 预构建镜像,拉取失败时自动回退为本地 `docker build`),配置 Traefik 与防火墙,最后打印浏览器设置向导地址(`https://<服务器IP>/setup`)和设置码。离线服务器或手动部署见 [deploy/README.md](deploy/README.md)。

## 当前状态

核心发布编排、Dokploy 对接、登录网关、控制台、组织架构与钉钉同步、设置向导及一键安装均已实现并有测试覆盖(本地开发不设 `DATABASE_URL` / `FERRY_PLATFORM` 时仍可用内存假实现快速试用);真实域名与证书、Linux 防火墙及真实企业钉钉通讯录待在企业服务器环境验证:

| 部分 | 状态 |
|---|---|
| 发布状态机、配额、可见范围判定、失败回传与回滚 | 已实现,有测试 |
| 管理员停用和恢复应用(后端接口) | 已实现,有测试 |
| 代码包上传(一次性上传地址、本地目录存储、用旧包回滚) | 已实现,有测试,本地用真实 zip 验证过 |
| REST 接口、MCP 工具(10 个) | 已实现,本地验证过 |
| Dokploy 对接(`adapters/dokploy.ts`)、真实健康检查 | 已实现,对本机 Dokploy 的集成测试通过;经 MCP 完整发布模板应用已验证(M1 验收)。https 应用的健康检查改走 443(Dokploy 给 https 域名的 80 端口只做跳转),在本机用测试域名验证过 |
| 密钥扫描(gitleaks,外加钉钉、企业微信、飞书机器人 webhook,sk- 开头的大模型 key,带密码的连接串) | 已实现,有测试;发现密钥时按种类给出修复提示,用 Claude Code 盲测过。本机要装 gitleaks |
| 应用密钥(控制台上给应用配置第三方 API key、群机器人 webhook 等,发布和回滚时注入环境变量) | 已实现,有测试,在本机 Dokploy 上验证过。值只在网页上填写、加密存放、保存后不再显示,agent 碰不到;用数据库时要设置 `SECRETS_KEY` 才能保存。Ferry 是应用环境变量唯一的写入方:在 Dokploy 上手动加的变量下次发布时会被清掉 |
| 通知 | 一期没有对外发通知的渠道:给负责人的通知(停用、下线、删除)和给管理员的告警都只写进服务日志(`NOTIFY_VIA=log`) |
| 持久化(PostgreSQL) | 已实现,有测试;设置 `DATABASE_URL` 后启用,启动时自动执行数据库迁移。不设置时用内存存储 |
| 服务重启后继续执行未完成的发布 | 已实现,有测试(需要 PostgreSQL 存储;假定同一时间只运行一个 Ferry 实例) |
| 手机号 + 密码登录、agent 个人令牌 | 已实现,有测试,用浏览器验证过。员工用统一初始密码首次登录(管理员在控制台“人员”页查看、发到公司群),管理员用另一位管理员生成的专属初始密码,第一次登录后都必须改成自己的密码;第一个管理员用 `pnpm set-password <手机号> --name <姓名>` 建(内存存储时启动日志里会打印)。同一账号连续输错 5 次锁 15 分钟。开发用的 `x-ferry-user` 请求头身份默认关闭 |
| 登录网关(访问应用要先登录,按可见范围放行,把访问者身份传给应用) | 已实现,有测试,在本机 Dokploy 上端到端验证过。Ferry 停了时所有应用都无法访问 |
| 人员和部门管理、“本部门可见”判定(同部门或上级部门) | 已实现,有测试,用浏览器验证过。平台管理员在控制台“人员”“部门”页新增和修改人员、标记离职和恢复、设置管理员,维护部门树;在控制台“钉钉”页配置凭据、预览后开启,从钉钉通讯录定时同步(任务 3.9、3.10,只对假钉钉测过);存在 PostgreSQL 里,权限判定读内存里的一份。`ADMIN_USERS` 里的人始终是管理员 |
| 手动回滚和下线(`rollback_app`、`unpublish_app`) | 已实现,有测试,在本机 Dokploy 上端到端验证过。数据不自动删除,管理员在管理页上手动彻底删除(任务 2.12) |
| 控制台(`/console/`,Vue 3 + Element Plus) | 已实现,在本机 Dokploy 上用浏览器验证过:我的应用、应用详情(发布历史和失败日志、运行日志、修改可见范围、密钥、回滚、下线)、个人令牌、管理应用、人员、部门、审计日志。登录页仍是 Ferry 直接提供的普通网页 |
| 审计日志(谁在什么时候对哪个应用做了什么) | 已实现,有测试,用浏览器验证过。管理员在控制台“审计日志”页查看,接口 `GET /api/admin/audit`;应用被彻底删除后记录还在。没设 `DATABASE_URL` 时只记在内存里 |
| 告警(通知管理员) | 已实现,有测试,在本机 Dokploy 上验证过:应用连续发布失败、迁移前备份失败、部署平台出错、网关网络检查失败。发给 `ADMIN_USERS` 和控制台上设的管理员;一期没有对外发通知的渠道,告警只写进服务日志。定时备份失败的告警随任务 3.4 一起做 |
| 网络隔离(每个应用和数据库在自己的网络里,连不到 Dokploy 和别的应用) | 已实现,在本机 Dokploy 上按协议实测;`pnpm test:dokploy` 里有检查。已有应用在下次发布时自动隔离 |
| 设置向导(浏览器里 7 步:设置码、域名和 DNS 检测、证书(可跳过,先用 HTTP)、切到正式地址、公司和管理员、自检、完成,见 [docs/setup-wizard.md](docs/setup-wizard.md)) | 已实现,有测试,在本机 Dokploy 上用测试域名和测试 CA 验证过;自检会真实发布一个测试应用,检查未登录跳转登录页后删掉。还没在真实服务器上走过 |
| 控制台“证书”页(看证书、到期提醒、替换证书,先用 HTTP 的补装后切到 HTTPS) | 已实现,有测试,在本机 Dokploy 上用测试 CA 验证过上传、切换和提醒;切换后已有应用的域名改成 https 只有单元测试 |
| 安装命令(`scripts/install.sh`、`deploy/install.sh`:装 Docker、Dokploy 和 Ferry,打印设置向导的地址和设置码) | 已实现,只在本机检查过语法和脚本逻辑、在 Debian 容器里测过改 Traefik 配置和生成 `.env`;没有在 Linux 服务器上从零跑过 |
| 部署配置(镜像、compose、部署文档,见 [deploy/README.md](deploy/README.md);两种方式:安装命令加设置向导,或者手动部署) | 已实现,在本机用镜像接本机 Dokploy 完整验证过(登录、发布上线、经网关打开应用、重启后数据和登录都在);真实域名和证书、Linux 上的防火墙待企业环境验证 |

## 目录结构

```
apps/
  publisher/            发布编排服务
    src/api/            REST 接口、控制台和向导的接口、按域名分流、MCP 入口
    src/mcp/            给 agent 的 MCP 工具
    src/workflow/       发布状态机(engine)、状态定义、存储接口
    src/adapters/       外部系统接口(types)、假实现(fake)、代码包存储、Dokploy 适配器和客户端、健康检查、密钥扫描
    src/gateway/        登录网关(/authz、登录跳转)和它在 Traefik 上的配置
    src/auth/           手机号 + 密码登录、个人令牌
    src/org/            人员和部门
    src/authz/          应用访问权限判定
    src/audit/          审计日志
    src/setup/          设置向导、自检、证书检查和“证书”页、实例配置
    src/db/             PostgreSQL 表结构和存储实现(迁移在 drizzle/)
    src/cli/            命令行(set-password)
    src/service.ts      REST 和 MCP 共用的业务入口
  console/              控制台(Vue 3 + Element Plus),构建后由 Ferry 在 /console/ 下提供
packages/
  manifest/             app.yaml 的结构定义与校验
  templates/            给 agent 用的应用模板(node-postgres、static,都用 TypeScript)
deploy/                 服务器部署:compose、安装命令、部署文档
infra/                  本地开发依赖、本机 Dokploy 安装脚本和登录网关配置示例
scripts/                一键安装脚本(`install.sh`)与测试用脚本(模拟 agent 发布、失败案例)
```

## 发布流程

```
PENDING → VALIDATING → PROVISIONING → BUILDING → MIGRATING → VERIFYING → LIVE
```

- 可修复的失败(扫描、构建、迁移、健康检查)进入 `FAILED_FIXABLE`,错误里带日志和修复提示,agent 改完代码重新发布。
- 健康检查失败且有上一个版本时,自动把上一个版本部署回去,进入 `ROLLED_BACK`。只回滚代码,不动数据库。
- 同一应用连续失败 3 次,或遇到不可修复的错误,进入 `FAILED` 并通知负责人。
- 没有审批环节。每一步开始前会检查应用是否已被管理员停用,停用后发布立即终止并停止服务。
- 每一步都先检查资源是否已创建,所以重新发布不会建出第二个数据库。例外:建好资源、还没记下 ID 时进程退出,
  恢复后会再建一个,旧的成为孤儿资源。接 Dokploy 时改为按名称查找已有资源(任务 1.4、1.5)。
- 服务重启后自动继续执行上次没跑完的发布。迁移中断时重跑迁移但不重复备份;
  健康检查阶段中断时退回构建,重新部署这次的版本(中断时可能正在回滚到旧版本)。

agent 的调用顺序:`prepare_app` → 把应用目录打成 zip 上传到返回的 `uploadUrl` → 用返回的 `version` 调用 `publish_app` → 轮询 `get_publish_status`。
每次发布都要重新走一遍,因为上传地址只能用一次,默认 15 分钟过期。员工不参与这些步骤,只需要确认发布。

```bash
curl -T app.zip "<uploadUrl>"
```

## 本地运行

需要 Node.js 22 以上、pnpm 和 gitleaks(发布前的密钥扫描用;macOS 上 `brew install gitleaks`)。
启动时找不到 gitleaks 会直接退出;`GITLEAKS_PATH` 指定可执行文件,临时试用可以设 `SECRET_SCAN=off` 跳过扫描。

```bash
pnpm install
```

启动本地 PostgreSQL(Docker,主机端口 55432):

```bash
pnpm db:up
```

配置写在项目根目录的 `.env` 里(从 `.env.example` 复制),`pnpm dev` 启动时自动读取;
终端里已设置的同名环境变量优先。`.env` 不会提交到 git,API key 等密钥只放在这里。

```bash
cp .env.example .env
```

在 `.env` 里取消 `DATABASE_URL` 那一行的注释,并设置 `SECRETS_KEY`(加密应用密钥用,`openssl rand -hex 32` 生成;用数据库时不设置就不能在控制台上保存应用密钥)后:

```bash
pnpm dev
```

不设置 `DATABASE_URL` 时用内存存储,重启后数据丢失。数据库迁移在服务启动时自动执行;
修改 `apps/publisher/src/db/schema.ts` 后,用 `pnpm --filter @ferry/publisher db:generate` 生成新的迁移文件。

服务监听 `http://127.0.0.1:8081`,MCP 入口是 `POST /mcp`。默认全部使用假实现,发布会立刻成功。
默认端口是 8081(8080 常被本机别的服务占用),用 `PORT` 可以改。以前默认是 8080:之前按 8080 配好的 agent,
要把 MCP 地址改成 `http://127.0.0.1:8081/mcp`(或者在 `.env` 里设 `PORT=8080` 沿用旧端口)。
管理员的用户 ID 通过环境变量 `ADMIN_USERS` 指定(逗号分隔)。管理员登录后打开 `/admin` 可以查看全部应用、停用和恢复;
接口在 `/api/admin/apps` 下。
每个应用和它的数据库默认最多用 1 核 CPU、512 MB 内存(`APP_CPU_LIMIT`、`APP_MEMORY_LIMIT_MB`、`DB_CPU_LIMIT`、`DB_MEMORY_LIMIT_MB`,设为 0 不限制),
在每次发布时生效。
上传的代码包保存在 `ARCHIVE_DIR`(默认 `apps/publisher/data/archives`),单个上限 `MAX_ARCHIVE_MB`(默认 25)。
每次发布结束后清理该应用的代码包:保留线上版本、最近两个上线过的版本、进行中的发布用到的版本,以及 `ARCHIVE_GRACE_HOURS`(默认 24)小时内上传的。
迁移前备份存在 Dokploy 所在服务器的 `/etc/dokploy/ferry-backups/<数据库>/`,每个数据库保留最新 `BACKUP_KEEP`(默认 5)份。

控制台要先构建一次,Ferry 才能在 `/console/` 下提供(改了控制台代码后重新构建):

```bash
pnpm --filter @ferry/console build
```

改控制台时可以用开发服务器(http://localhost:5173/console/,接口转给本机 8081 端口的 Ferry;
Ferry 的 `ALLOWED_ORIGINS` 要加上 `http://localhost:5173`,否则修改类操作会被拒绝):

```bash
pnpm dev:console
```

本机 Docker Desktop 的一个限制:Traefik 接着应用网络重启后,从 macOS 访问 80、443 会没有响应
(包括在 Dokploy 管理页面里重新加载 Traefik)。这时运行下面这条,它会断开网络、重启、再接回去:

```bash
infra/dokploy/restart-traefik-local.sh
```

```bash
pnpm test
```

推送到 main 和每个 PR 都会在 GitHub Actions 上自动跑类型检查和下面两套测试(`.github/workflows/ci.yml`);
对接 Dokploy 的集成测试只在本机跑。

上面只跑内存存储。下面这条把存储相关的测试在 PostgreSQL 上再跑一遍(需要先 `pnpm db:up`),
每个测试文件会建一个自己的测试库:

```bash
pnpm test:pg
```

下面这条对本机 Dokploy 跑适配器的集成测试(需要先用 `infra/dokploy/setup-local.sh` 安装,并在 `.env` 里配好
`DOKPLOY_URL`、`DOKPLOY_API_KEY`)。会建一个临时项目、数据库并真实构建两次,约 3 分钟,结束时自动删除(包括数据库的数据卷和备份文件):

```bash
pnpm test:dokploy
```

```bash
pnpm typecheck
```

### 登录和身份

- **网页**:打开 http://127.0.0.1:8081/login ,用手机号和密码登录。员工第一次用统一初始密码登录(管理员在控制台“人员”页 http://127.0.0.1:8081/console/users 的“统一初始密码”里查看),
  管理员用专属初始密码,第一次登录后都要改成自己的密码。第一个管理员还进不了控制台,用命令行给自己设初始密码(需要 `DATABASE_URL`):

  ```bash
  pnpm set-password 13800000005 --name 管理员
  ```

  这条命令在组织架构是空的时候顺便建好最上级部门(`--org <公司名>`,默认“公司”)。之后的人员和部门都由管理员在控制台“人员”“部门”页维护,
  忘记密码的人由管理员在“人员”页重置(员工回到统一初始密码,管理员生成新的专属初始密码)。不设 `DATABASE_URL`(内存存储)时,Ferry 启动时建一个管理员(手机号 13800000000),初始密码打印在日志里。
  登录后在控制台的“个人令牌”(http://127.0.0.1:8081/console/tokens)生成个人令牌。
- **agent**:把个人令牌配进 agent 的 MCP 配置,请求头 `Authorization: Bearer fry_...`。MCP 只认个人令牌。
- **开发用请求头**:`DEV_AUTH=true` 时,没带凭据的请求可以用 `x-ferry-user` 自称是谁,方便调试;默认关闭。
- 所属部门一律从组织架构查(控制台“人员”“部门”页维护,改了立即生效)。控制台新建的人和部门 ID 以 `local:` 开头;
  钉钉同步新建的以 `dingtalk:` 开头(早期从组织架构文件导入的也是,只是历史命名)。和钉钉的对应关系记在单独的字段里,不看 ID 前缀。
- **访问员工应用**:Ferry 启动时(`FERRY_PLATFORM=dokploy`)把登录网关写进 Traefik,并给所有在线应用的域名挂上。
  没登录的访问者会被带到 Ferry 登录,再带着一次性票据回到应用,拿到只对这个应用有效的 cookie(12 小时,`GATEWAY_COOKIE_HOURS`)。
  应用从请求头 `X-Ferry-User-Id`、`X-Ferry-User-Name`(百分号编码)、`X-Ferry-User-Departments`、`X-Ferry-User-Department-Names`(部门名称)读到访问者,见模板。
  Traefik 访问 `/authz` 的地址默认是 `http://host.docker.internal:<PORT>/authz`(`GATEWAY_AUTH_URL`);
  建议设置固定的 `GATEWAY_SECRET`,否则每次重启后访问者要重新跳转一次。**Ferry 停了时所有应用都无法访问。**
- 组织架构为空时谁都无法登录(包括管理员),所以接入真实环境前要先能同步到组织架构。
- 登录 cookie 只发给 Ferry 自己的域名,不发给员工应用;用 cookie 做修改操作时要求请求来自 Ferry 自己的页面
  (来源不是 `PUBLIC_URL` 时,加到 `ALLOWED_ORIGINS`)。

配置项见 `apps/publisher/src/config.ts`。

### 对接本机 Dokploy 完整发布一次

先用 `infra/dokploy/setup-local.sh` 装好 Dokploy,在 `.env` 里配好 `DOKPLOY_URL`、`DOKPLOY_API_KEY`、`DATABASE_URL`,
并取消 `FERRY_PLATFORM=dokploy`、`APPS_DOMAIN=apps.localhost`、`APPS_URL_SCHEME=http` 的注释,然后 `pnpm dev`。
下面这条模拟 agent,经 MCP 把模板应用发布为 `ledger-demo`,成功后访问 http://ledger-demo.apps.localhost:

```bash
FERRY_TOKEN=fry_你的个人令牌 python3 -I scripts/mcp-publish.py http://127.0.0.1:8081 packages/templates/node-postgres ledger-demo /tmp
```

## 建议的下一步

详见[任务规划](docs/task-plan.md)和[部署指南](deploy/README.md):

1. 在真实企业 Linux 服务器上跑通一键安装(`scripts/install.sh`)、7 步设置向导(真实域名与 HTTPS 证书)及防火墙隔离规则(`deploy/firewall.example.sh`)实测。
2. 对接真实钉钉企业内部应用,在控制台“钉钉”页完成连接测试、预览核对并开启通讯录同步。
3. 实现定时备份与异地 S3 备份及恢复演练(任务 3.4)。
