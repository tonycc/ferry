<div align="center">

<h1>Ferry</h1>

<p><strong>把员工用 AI Agent 做出的应用，“渡”到企业内部服务器上。</strong></p>

<p>
  <a href="https://github.com/tonycc/ferry/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/tonycc/ferry/ci.yml?branch=main&label=CI&style=flat-square" alt="CI"></a>
  <img src="https://img.shields.io/badge/自主部署-Docker%20%2B%20Dokploy-526ce8?style=flat-square&logo=docker&logoColor=white" alt="Docker 自主部署">
  <img src="https://img.shields.io/badge/协议-MCP%20(Streamable%20HTTP)-0ea5e9?style=flat-square" alt="MCP 协议">
  <a href="https://github.com/tonycc/ferry/stargazers"><img src="https://img.shields.io/github/stars/tonycc/ferry?style=flat-square&color=f59e0b" alt="GitHub stars"></a>
</p>

<p>
  <a href="#两种使用方式">两种使用方式</a> ·
  <a href="#为什么需要-ferry">为什么需要 Ferry</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#发布如何运行">发布如何运行</a> ·
  <a href="#功能一览">功能一览</a> ·
  <a href="#本地开发与测试">本地开发</a> ·
  <a href="#常见问题">FAQ</a> ·
  <a href="#文档">文档</a>
</p>

</div>

**Ferry** 是一个可自主部署的企业内部应用发布编排层与登录网关，专为普通员工使用 AI Agent 构建的内部小应用打造。员工在 Agent 中确认发布后，Ferry 自动完成密钥扫描、创建数据库、绑定域名、构建部署、数据库迁移和健康检查，最终返回一个可直接分享给同事的企业内网地址。全程无需任何人工审批；平台管理员可以随时查看、调整可见范围或停用任意应用。

Ferry 夹在 AI Agent 与 [Dokploy](https://dokploy.com/) 之间：兼容 **Claude Code、Codex、Antigravity、WorkBuddy** 以及任意支持 Streamable HTTP 的 MCP Agent。只有 Ferry 持有部署平台凭据，Agent 与员工都只与 Ferry 打交道，全部运行在企业自己的内网环境里。

## 两种使用方式

| | **员工 · 在 AI Agent 中对话发布** | **管理员与负责人 · 在 Web 控制台治理** |
| --- | --- | --- |
| **适合** | 从零构建内部小工具、登记表、看板，一键发布与迭代修复 | 应用治理、权限与密钥配置、人员与部门维护、证书与审计运维 |
| **如何交互** | 浏览器授权或配置个人令牌后，通过 MCP 工具在对话中自动拉模板、打包上传、发布、看日志、回滚与下线 | 访问 `<Ferry 地址>/console/`（Vue 3 + Element Plus）进行可视化管理 |
| **如何把控** | 发布前由员工确认应用名与可见范围；失败时 Agent 自动读取结构化日志修复并重试 | 无需发布前审批；管理员可随时停用/恢复/转交/彻底删除任意应用，全程审计留痕 |
| **典型动作** | “做个报销登记表并发布给本部门用”、“看看线上报错日志”、“回滚到上一版本” | 配置应用密钥、设置指定范围可见、同步钉钉通讯录、上传/替换 HTTPS 证书、查看审计日志 |

两种方式共享同一套应用生命周期与权限体系：员工可以在对话中完成绝大多数日常操作，也可以随时在控制台查看发布历史、运行日志与密钥配置。

## 为什么需要 Ferry

企业里的普通员工已经可以用 AI Agent 做出能用的小应用，但做完之后往往卡在“最后一公里”——部署需要懂服务器、数据库、域名、HTTPS 证书、登录鉴权与安全合规；交给 IT 走传统研发流程太慢，放到公有云托管又存在企业数据外泄风险。

- **零门槛一键发布。** 员工从确认发布到拿到内网地址，全程不接触服务器、容器或数据库概念，也无需等待审批。
- **失败自愈与自动回滚。** 扫描、构建、迁移或健康检查失败时，Ferry 将日志和修复建议结构化回传给 Agent 自动修复（最多 3 次）；新版本健康检查失败且存在旧版本时，自动回滚代码，同事不会看到坏掉的应用。
- **凭据隔离与发布前安全防线。** 只有 Ferry 持有 Dokploy 凭据；应用密钥在控制台加密存放、保存后不可回显，Agent 碰不到；发布前内置 `gitleaks` 及国内 IM Webhook、模型 Key、数据库连接串扫描；每个应用及其数据库拥有独立网络隔离与资源配额。
- **免开发的企业登录网关。** 员工应用无需自己实现登录。访问者经 Traefik 与 Ferry `/authz` 统一登录并按可见范围（仅自己 / 本部门 / 全公司 / 指定范围）放行，网关自动通过请求头透传访问者身份与所属部门。
- **无审批但完全可控。** 平台管理员可在控制台实时查看全部应用、调整可见范围、一键停用或恢复、转交离职员工应用、手动彻底删除已下线应用，所有关键操作均写入审计日志。

## 快速开始

### 1. 在企业服务器上部署 Ferry

在一台可访问 GitHub 的全新 Linux 服务器上（建议 4 核 8G 以上，80、443、3000 端口空闲）：

```bash
git clone https://github.com/tonycc/ferry.git && cd ferry
bash scripts/install.sh
```

安装脚本会自动通过 `sudo` 提权完成以下工作：
1. 安装 Docker、初始化 Swarm，并安装已验证固定版本的 Dokploy（`v0.31.3`）。
2. 启动 Ferry（默认优先拉取 `ghcr.io/tonycc/ferry` 预构建镜像，拉取失败时自动回退为本地 `docker build`）及其内置 PostgreSQL。
3. 配置 Traefik 与容器隔离防火墙规则，最后打印 7 步浏览器设置向导地址（`https://<服务器IP>/setup`）和设置码。

在浏览器中打开向导地址，按提示完成设置码验证、域名与 DNS 检测、HTTPS 证书配置（可先跳过使用 HTTP，后续在控制台“证书”页补装）、公司与管理员初始化以及端到端自检，即可投入使用。

> 离线服务器、指定镜像版本、内网镜像仓库或手动部署方式，请参考[部署指南](deploy/README.md)。

### 2. 让员工的 AI Agent 接入（3 步上手）

每位员工只需接入一次即可开始用自然语言发布应用：

1. **添加 MCP 服务**（以 Claude Code 为例，其他 Agent 见[Agent 接入指南](docs/agent-onboarding.md)）：

   ```bash
   claude mcp add --transport http --scope user ferry <Ferry 地址>/mcp
   ```

2. **浏览器授权**：在 Claude Code 里输入 `/mcp`，选 `ferry`，在打开的 Ferry 页面上用手机号和密码登录（首次登录须修改密码），点“允许”。
   WorkBuddy 在 MCP 设置里点授权按钮，同样在网页上登录授权。不支持浏览器授权的 Agent（如 Antigravity）改为在 `<Ferry 地址>/console/tokens` 生成个人令牌，填进 MCP 配置的 `Authorization` 请求头。
3. **对话发布应用**：直接告诉 Agent 你想做的工具，例如：

   > 帮我做一个报销登记的小应用，能填报销人、金额、事由，本部门的同事可以看到。做好后发布。

Agent 连接 Ferry 时会自动收到内置使用说明并获取标准应用模板（`node-postgres` / `static`），无需额外配置。

### 不同场景需要准备什么

| 我想要… | 需要准备 |
| --- | --- |
| 本地零依赖快速试用接口与控制台 | Node.js 22+、pnpm、gitleaks（不设 `DATABASE_URL` 时使用内存假实现） |
| 本机体验真实构建、部署与登录网关 | Docker Desktop + 本机 Dokploy（`infra/dokploy/setup-local.sh`）+ 本地 PostgreSQL（`pnpm db:up`） |
| 在企业内网服务器正式部署 | 4 核 8G+ Linux 服务器、内网 DNS（`ferry.<域名>` 与 `*.apps.<域名>`）、泛域名证书（可选，可后补） |
| 自动同步企业员工与部门 | 钉钉企业内部应用凭据（在控制台“钉钉”页测试预览后开启；也可纯手动在控制台维护） |

<details>
<summary><b>更多部署与配置说明</b>：镜像覆盖、登录与组织架构、登录网关、备份与清理</summary>

<br>

- **安装镜像与构建控制**：
  - 指定固定镜像版本：`FERRY_IMAGE=ghcr.io/tonycc/ferry:<版本> bash scripts/install.sh`
  - 跳过拉取、直接本地构建：`FERRY_BUILD_LOCAL=1 bash scripts/install.sh`
  - **同一套 Dokploy 只能运行一个 Ferry 实例**：登录网关配置、按名称复用的资源、登录锁定计数与告警合并均假定单实例。
- **登录与组织架构**：
  - 员工首次登录使用“统一初始密码”（管理员在控制台“人员”页查看并发放），管理员使用专属初始密码；首次登录后均须修改密码。连续输错 5 次锁定 15 分钟。
  - 命令行初始化首个管理员（需要 `DATABASE_URL`）：`pnpm set-password <手机号> --name <姓名>`（组织架构为空时自动创建顶级部门，支持 `--org <公司名>`）。内存模式下启动日志会自动打印默认管理员账号（`13800000000`）与初始密码。
  - `ADMIN_USERS` 环境变量中指定的用户 ID 始终拥有平台管理员权限，不可在控制台取消；开发调试用的 `x-ferry-user` 请求头身份（`DEV_AUTH=true`）默认关闭。
  - 支持在控制台“人员”“部门”页手动维护组织架构，或在“钉钉”页配置凭据、预览核对后开启定时同步（默认每 60 分钟，可由 `DINGTALK_SYNC_MINUTES` 调整）。
- **登录网关与身份透传**：
  - Ferry 启动时（`FERRY_PLATFORM=dokploy`）自动向 Traefik 写入登录网关配置并挂载到全部在线应用域名。
  - 放行请求时，网关会向应用注入请求头：`X-Ferry-User-Id`、`X-Ferry-User-Name`（百分号编码）、`X-Ferry-User-Departments`、`X-Ferry-User-Department-Names`。
  - 建议配置固定的 `GATEWAY_SECRET`（至少 32 位），否则服务重启后访问者需重新跳转一次。应用网关 cookie 默认有效期 12 小时（`GATEWAY_COOKIE_HOURS`）。
  - 登录 cookie 仅签发给 Ferry 自身域名，修改类请求校验来源（非 `PUBLIC_URL` 时需加入 `ALLOWED_ORIGINS`）。
- **应用密钥与环境变量**：
  - 使用 PostgreSQL 时必须设置 `SECRETS_KEY`（`openssl rand -hex 32`）才能在控制台保存加密的应用密钥，请妥善备份 `.env`，密钥丢失后已存密钥无法解密。
  - Ferry 是应用环境变量的唯一写入方：在 Dokploy 后台手动添加的变量会在下次发布时被覆盖清除。
- **资源配额、代码包清理与备份**：
  - 每个应用及其数据库默认上限为 1 核 CPU、512 MB 内存（`APP_CPU_LIMIT`、`APP_MEMORY_LIMIT_MB`、`DB_CPU_LIMIT`、`DB_MEMORY_LIMIT_MB`，设为 `0` 不限制）。
  - 代码包默认存于 `ARCHIVE_DIR`（默认 `apps/publisher/data/archives`），单包上限 `MAX_ARCHIVE_MB`（默认 25 MB）。每次发布后自动清理旧包，保留线上版本、最近两个上线版本、进行中的版本以及 `ARCHIVE_GRACE_HOURS`（默认 24 小时）内上传的包。
  - 每个应用保留最近 `APP_IMAGE_KEEP`（默认 3）个上线版本的镜像，回滚时直接切换、不重新构建。为此 **Ferry 会关掉 Dokploy 的每晚 Docker 清理、改由自己清理**，改回的办法见[部署指南](deploy/README.md)“镜像和每晚清理”。
  - 应用上传的文件存在各自的 Docker 卷 `ferry-files-<应用名>`（挂在应用的 `/data`），重新发布、回滚、下线再发布都保留，彻底删除应用时才删除。默认每个应用最多 5 GB，管理员在控制台“应用配置”页调整默认值或单个应用的上限，不用重新发布。
  - 迁移前自动备份数据库到 Dokploy 服务器的 `/etc/dokploy/ferry-backups/<数据库>/`，每个数据库默认保留最新 `BACKUP_KEEP`（默认 5）份。
  - 应用文件的备份在 `/etc/dokploy/ferry-backups/_app-files/<应用名>/`，和数据库备份同一时刻各留一份，没变的文件不重复占空间。
  - 每天凌晨 3 点后（北京时间）把在运行的应用数据库和文件、Ferry 自己的数据库和代码包备份到同一目录下的 `daily/`，保留 `DAILY_BACKUP_KEEP_DAYS`（默认 14）天；磁盘剩余低于 `BACKUP_MIN_FREE_GB`（默认 5）时跳过并告警。恢复步骤见 [deploy/README.md](deploy/README.md)。
  - 完整配置项见 [apps/publisher/src/config.ts](apps/publisher/src/config.ts)。

</details>

## 发布如何运行

### 整体架构

```mermaid
flowchart LR
  User["员工浏览器 / AI Agent"] -->|HTTPS| Traefik["Dokploy Traefik"]
  Traefik -->|"ferry.企业域名"| Ferry["Ferry 发布编排服务"]
  Traefik -->|"*.apps.企业域名 (先经 /authz 鉴权)"| Apps["员工应用容器 (独立网络隔离)"]
  Ferry -->|"编排与部署"| Dokploy["Dokploy API"]
  Ferry -->|"持久化状态与审计"| PG["Ferry PostgreSQL"]
  Ferry -.->|"健康检查"| Traefik
  Apps --> AppDB["应用专属 PostgreSQL"]
```

### 发布状态机

```mermaid
flowchart LR
  P[PENDING] --> V[VALIDATING]
  V --> PR[PROVISIONING]
  PR --> B[BUILDING]
  B --> M[MIGRATING]
  M --> VR[VERIFYING]
  VR --> L[LIVE]

  V -.->|"可修复错误"| FF[FAILED_FIXABLE]
  B -.->|"构建失败"| FF
  M -.->|"迁移失败"| FF
  VR -.->|"无旧版本"| FF
  VR -.->|"有旧版本: 自动回滚代码"| RB[ROLLED_BACK]
  FF -.->|"连续失败 3 次 / 不可修复"| F[FAILED]
```

| 阶段 | 执行内容 | 异常与恢复策略 |
| --- | --- | --- |
| **VALIDATING** | 校验 `app.yaml` 清单，使用 `gitleaks` 与内置规则扫描代码包中的密钥、Webhook 与连接串 | 发现密钥或配置问题进入 `FAILED_FIXABLE`，按密钥类型给出修复提示回传 Agent |
| **PROVISIONING** | 幂等检查并创建应用项目、独立网络、专属数据库与域名绑定，注入应用密钥与资源配额 | 按名称复用已有资源，重复发布不会建出第二个数据库 |
| **BUILDING** | 按模板强制托管的 Dockerfile 构建镜像并部署容器 | 构建失败返回完整日志给 Agent 自动修复 |
| **MIGRATING** | 迁移前自动备份数据库，随后执行 `app.yaml` 声明的数据库迁移命令 | 迁移失败进入 `FAILED_FIXABLE`；服务重启续跑时重跑迁移但不重复备份 |
| **VERIFYING** | 通过 Traefik 对应用执行真实 HTTP/HTTPS 健康检查 | 健康检查失败且有上一个上线版本时，自动将旧版本代码部署回去并进入 `ROLLED_BACK`（不回滚数据库） |
| **LIVE** | 挂载登录网关路由，应用正式上线并返回内网访问地址 | 每一步开始前都会检查应用是否被管理员停用；一旦停用立即终止发布并停止服务 |

- **断点续跑**：启用 PostgreSQL 后，Ferry 服务重启会自动继续执行未完成的发布任务。
- **Agent 调用链路**：`prepare_app` → 将应用目录打包为 zip 并 `curl -T app.zip "<uploadUrl>"`（一次性上传地址，默认 15 分钟过期）→ 调用 `publish_app` → 轮询 `get_publish_status`。

<details>
<summary><b>内置 11 个 MCP 工具一览</b></summary>

<br>

| 工具名 | 用途 |
| --- | --- |
| `list_templates` | 列出平台提供的标准应用模板（`node-postgres`、`static`） |
| `get_template` | 获取指定模板的全部源码文件与说明 |
| `prepare_app` | 为应用占名（或复用已有应用），返回一次性 `uploadUrl` 与 `version` |
| `publish_app` | 用户确认后，基于已上传的代码包发起发布，返回 `releaseId` |
| `get_publish_status` | 轮询发布进度、阶段结果、失败日志与修复建议 |
| `list_my_apps` | 列出当前用户的全部应用、状态与内网访问地址 |
| `download_app` | 获取一次性下载链接，拉取线上版本源码（便于修改转交来的应用） |
| `get_app_logs` | 读取已上线应用的最新运行日志，辅助排查线上问题 |
| `set_visibility` | 修改应用可见范围（`self` / `department` / `company`）；缩小即时生效，扩大要负责人在网页上确认 |
| `rollback_app` | 发起回滚到上一个上线过的版本，负责人在网页上确认后执行 |
| `unpublish_app` | 发起下线，负责人在网页上确认后执行（访问地址立即失效，保留数据与名称，随时可重新发布恢复） |
| `get_confirmation` | 查询确认单的结果（待确认、已执行、已拒绝、已过期等） |

</details>

## 功能一览

| 方向 | 核心能力 |
| --- | --- |
| **发布编排** | 完整状态机、幂等建库与域名绑定、迁移前自动备份、健康检查、失败结构化回传重试、自动与手动回滚、下线与恢复、服务重启断点续跑 |
| **Agent 与模板** | 12 个 Streamable HTTP MCP 工具、随连接下发的 Agent 使用指南、内置 TypeScript 应用模板（`node-postgres`、`static`）、支持源码下载以接手转交应用 |
| **安全与隔离** | 平台凭据完全隔离、Agent 下线/回滚/扩大可见范围需负责人网页确认、发布前 `gitleaks` + 敏感凭据扫描、控制台加密管理应用密钥、按应用隔离的独立 Docker 网络、CPU/内存资源上限、防火墙隔离示例 |
| **登录网关与权限** | 统一手机号+密码登录、一次性票据与单应用 Cookie、4 档可见范围（仅自己 / 本部门 / 全公司 / 指定部门与成员）、访问者身份与部门请求头透传 |
| **组织架构与钉钉同步** | 控制台人员管理（新建、改密重置、离职/恢复、管理员设置）、部门树维护、钉钉企业通讯录定时同步（支持连接测试与差异预览） |
| **Web 控制台** | 我的应用、应用详情（发布历史、失败日志、运行日志、可见范围、密钥、回滚、下线）、个人令牌、管理全部应用（停用/恢复/转交/彻底删除）、人员、部门、钉钉、Agent 接入（云端 Agent 的回调地址）、证书管理、运营分析、审计日志 |
| **部署与运维** | 一键安装脚本（`scripts/install.sh`）、7 步浏览器设置向导（含真实发布自检）、证书到期提醒与无感切换 HTTPS、异常告警（日志输出） |

<details>
<summary><b>当前实现状态与验证覆盖</b></summary>

<br>

核心发布编排、Dokploy 对接、登录网关、控制台、组织架构与钉钉同步、设置向导及一键安装均已实现并有自动化测试覆盖。**已部署到企业环境，在生产环境全面使用（2026-12-11 确认）**；真实企业钉钉通讯录待接入后验证。

| 模块 | 状态与验证情况 |
| --- | --- |
| 发布状态机、配额、可见范围判定、失败回传与自动回滚 | 已实现，有单元测试与集成测试 |
| 代码包上传（一次性上传地址、本地存储、旧包回滚与清理） | 已实现，有测试，本机真实 zip 验证通过 |
| REST 接口与 MCP 工具（11 个） | 已实现，本机端到端验证通过 |
| Dokploy 适配器与真实 HTTP/HTTPS 健康检查 | 已实现，本机 Dokploy 集成测试与 MCP 完整发布验证通过 |
| 密钥扫描（`gitleaks` + IM Webhook / 大模型 Key / 连接串） | 已实现，有测试，已用 Claude Code 盲测修复提示 |
| 应用密钥（加密存储、发布与回滚注入环境变量） | 已实现，有测试，本机 Dokploy 验证通过 |
| PostgreSQL 持久化与服务重启断点续跑 | 已实现，有测试（启动自动迁移；未设 `DATABASE_URL` 时回退内存存储） |
| 手机号 + 密码登录、个人令牌、登录网关与身份透传 | 已实现，有测试，本机 Dokploy + 浏览器端到端验证通过 |
| 人员与部门管理、钉钉通讯录同步 | 已实现，有测试；钉钉同步已在生产环境开启 |
| 线上应用监控（每分钟检查能否打开、是否反复重启、数据库是否在运行，通知负责人和管理员） | 已实现，有测试，生产环境已在用 |
| 控制台（`/console/`）、审计日志、站内通知和告警（控制台顶栏铃铛；`NOTIFY_VIA=log` 时另写服务日志） | 已实现，有测试，本机浏览器验证通过 |
| 运营分析页（五项指标的趋势、失败按阶段和原因、下钻到发布和日志） | 已实现，有测试，本机浏览器用模拟数据验证通过 |
| 网络隔离（每应用独立网络，隔离 Dokploy 与其他应用） | 已实现，本机 Dokploy 实测通过（包含在 `pnpm test:dokploy` 中） |
| 7 步设置向导与控制台“证书”页 | 已实现，有测试，本机测试域名与测试 CA 验证通过；已部署到企业环境，部署方式与实测结论待补 |
| 一键安装脚本（`scripts/install.sh` / `deploy/install.sh`）与部署配置 | 已实现，镜像部署已在本机验证；安装脚本已在 Debian 容器测试；已部署到企业环境，部署方式与实测结论待补 |

**近期建议推进项**（详见[任务规划](docs/task-plan.md)）：
已在生产环境全面使用（2026-12-11 确认），没有单独的试用阶段。
1. 平台增强（M5）：按编号逐个做，下一个是更新时请求不失败（任务 5.4）。
2. 在企业服务器上实测防火墙规则（[deploy/firewall.example.sh](deploy/firewall.example.sh)），把企业环境的部署过程与结论补进文档；服务器不能访问外网时先做依赖镜像源（任务 1.2）。
3. 异地 S3 备份与恢复演练（任务 3.4）。

</details>

## 本地开发与测试

### 目录结构

```text
apps/
  publisher/            发布编排服务（TypeScript / Node.js）
    src/api/            REST 接口、控制台与向导接口、按域名分流、MCP 入口
    src/mcp/            给 Agent 的 11 个 MCP 工具与内置使用说明
    src/workflow/       发布状态机（engine）、状态定义、存储接口
    src/adapters/       外部系统抽象、假实现、代码包存储、Dokploy 适配器、健康检查、密钥扫描
    src/gateway/        登录网关（/authz、登录跳转）与 Traefik 动态配置
    src/auth/           手机号 + 密码登录、个人令牌
    src/org/            人员、部门与钉钉通讯录同步
    src/authz/          应用访问权限判定
    src/audit/          审计日志
    src/setup/          7 步设置向导、自检、证书检查与实例配置
    src/db/             PostgreSQL 表结构与 Drizzle 迁移（drizzle/）
    src/cli/            命令行工具（set-password）
    src/service.ts      REST 与 MCP 共用的核心业务入口
  console/              Web 控制台（Vue 3 + Element Plus），构建后由 Ferry 在 /console/ 提供
packages/
  manifest/             app.yaml 清单结构定义与校验
  templates/            给 Agent 用的应用模板（node-postgres、static）
deploy/                 生产部署配置：compose、install.sh、firewall 示例与部署指南
infra/                  本地开发依赖（PostgreSQL）、本机 Dokploy 安装脚本与网关配置示例
scripts/                一键安装入口（install.sh）与测试辅助脚本（模拟 Agent 发布、假钉钉等）
```

### 启动本地环境

环境要求：**Node.js 22+**、**pnpm**、**gitleaks**（macOS 可执行 `brew install gitleaks`；临时试用可设 `SECRET_SCAN=off` 跳过扫描）。

```bash
pnpm install
cp .env.example .env

# （可选）启动本地 PostgreSQL（主机端口 55432），并在 .env 中启用 DATABASE_URL 与 SECRETS_KEY
pnpm db:up

# 启动发布编排服务（默认监听 http://127.0.0.1:18081，MCP 入口 POST /mcp）
pnpm dev
```

- **构建或调试控制台**：
  - 构建静态资源供 Ferry 在 `/console/` 提供：`pnpm --filter @ferry/console build`
  - 启动前端热更新开发服务器（`http://localhost:5173/console/`，需在 `.env` 的 `ALLOWED_ORIGINS` 中加入 `http://localhost:5173`）：`pnpm dev:console`
- **生成数据库迁移**：修改 `apps/publisher/src/db/schema.ts` 后运行 `pnpm --filter @ferry/publisher db:generate`（启动时自动执行迁移）。
- **macOS Docker Desktop 提示**：Traefik 接入应用网络后若重启导致本机 80/443 无响应，可运行 `infra/dokploy/restart-traefik-local.sh` 恢复。

### 运行测试与本地端到端验证

```bash
pnpm typecheck      # 全局 TypeScript 类型检查
pnpm test           # 单元测试（内存存储）
pnpm test:pg        # PostgreSQL 存储测试（需先运行 pnpm db:up）
pnpm test:dokploy   # 本机 Dokploy 真实构建集成测试（约 3 分钟，结束自动清理）
```

> 推送到 `main` 和每个 PR 都会通过 GitHub Actions（[.github/workflows/ci.yml](.github/workflows/ci.yml)）自动执行类型检查、`pnpm test` 与 `pnpm test:pg`；对接 Dokploy 的集成测试在本地运行。

**对接本机 Dokploy 完整发布一次**：使用 [infra/dokploy/setup-local.sh](infra/dokploy/setup-local.sh) 安装本机 Dokploy 后，在 `.env` 中配置 `DOKPLOY_URL`、`DOKPLOY_API_KEY`、`DATABASE_URL` 并取消 `FERRY_PLATFORM=dokploy`、`APPS_DOMAIN=apps.localhost`、`APPS_URL_SCHEME=http` 的注释，启动 `pnpm dev` 后运行模拟脚本：

```bash
FERRY_TOKEN=fry_你的个人令牌 python3 -I scripts/mcp-publish.py http://127.0.0.1:18081 packages/templates/node-postgres ledger-demo /tmp
```

发布成功后即可访问 `http://ledger-demo.apps.localhost`。完整本地试用步骤见[本地试用指南](docs/local-trial.md)。

## 常见问题

**为什么不做发布前审批？如何保证企业可控？**
审批会拖慢普通员工验证和迭代内部小工具的节奏。Ferry 用“事前自动化防线 + 事后即时管控”替代人工审批：发布前自动扫描密钥、强制托管 Dockerfile、独立网络与资源配额隔离、强制挂接企业登录网关；发布后全部操作留痕审计，管理员随时可一键停用、调整可见范围或删除任意应用。

**员工写的应用需要自己实现登录和权限吗？**
不需要。Traefik 与 Ferry 登录网关会统一拦下未登录或无权限的访问者。需要区分当前使用者（如“我的报销记录”）时，应用直接读取网关透传的 `X-Ferry-User-Id`、`X-Ferry-User-Name` 等请求头即可，内置模板已写好读取示例。

**支持哪些 AI Agent？员工必须懂 Git 或 Docker 吗？**
支持 Claude Code、Codex、Antigravity、WorkBuddy 以及任何支持 Streamable HTTP MCP 协议且能在本地执行打包上传命令的 Agent。员工不需要懂 Git、Docker 或服务器，只需自然语言描述需求并确认发布。

**发布失败或新版本上线有问题怎么办？**
构建、迁移或健康检查失败时，Ferry 会把日志和修复提示返回给 Agent，由 Agent 自动改代码重试（最多 3 次）。如果更新应用时新版本健康检查不通过，Ferry 会自动把代码回滚回上一个正常版本；员工也可以随时让 Agent 或在控制台手动回滚。

**Ferry 服务停了会影响已上线的应用吗？**
会。所有员工应用都依赖 Ferry 的 `/authz` 登录网关进行访问鉴权，因此 Ferry 停止期间应用将无法访问。生产环境建议配合 Docker 重启策略与健康监控运行。

**可以直接暴露到公网吗？和传统 CI/CD 或 Vercel 有什么区别？**
Ferry 面向**企业内网**，不设计用于公网暴露，也不替代专业研发团队的生产级 CI/CD。它专注解决普通员工用 AI Agent 做出的企业内部小应用“安全、零门槛上线给同事用”的最后一公里问题。

## 文档

| 我想了解 | 从这里开始 |
| --- | --- |
| 生产服务器部署、离线安装、升级与日常运维 | [部署指南](deploy/README.md) |
| 7 步浏览器初始化设置向导 | [设置向导说明](docs/setup-wizard.md) |
| 员工如何在各款 AI Agent 中接入 Ferry | [Agent 接入指南](docs/agent-onboarding.md) |
| 云端 Agent（如自研的 Agent 平台）如何接入 Ferry | [云端 agent 接入 Ferry](docs/cloud-agent-integration.md) |
| 在本机完整试用发布与登录网关 | [本地试用指南](docs/local-trial.md) |
| 产品背景、角色权限与功能边界 | [产品设计方案](docs/product-design.md) · [应用转交设计](docs/app-transfer.md) |
| 架构质量约束与 Dokploy 底层适配记录 | [质量约束说明](docs/quality-constraints.md) · [Dokploy 适配调研](docs/dokploy-findings.md) |
| 里程碑进度与后续演进计划 | [任务规划](docs/task-plan.md) |
