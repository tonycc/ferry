# 部署 Ferry(任务 3.6)

在一台装好 Dokploy 的 Linux 服务器上,用这个目录里的配置部署 Ferry。
这套配置在本机(Mac + Docker Desktop + 本机 Dokploy)上完整验证过:用镜像启动、经 Traefik 登录、用个人令牌发布模板应用并上线、
打开应用时跳转 Ferry 登录再回到应用、重启后数据和登录都在。**真实域名和证书、Linux 上的防火墙还没有在企业环境里验证**,见文末。

> **两种部署方式:**
> - **安装命令加设置向导**(见下面“用安装命令部署”):服务器上运行 `scripts/install.sh`(或 `deploy/install.sh`),再在浏览器里按向导设置域名、证书和管理员。
>   **安装命令和向导都还没在真实的 Linux 服务器上从零走过**,第一次用时留出排查的时间。
> - **手动部署**(“第一次部署”):自己装 Dokploy、在 `.env` 里写好地址,Ferry 启动时就当作已经初始化,不进向导。
>
> 两种方式不要混用:`.env` 里写了 `PUBLIC_URL`、`APPS_DOMAIN`、`APPS_URL_SCHEME` 时这些值优先,向导和证书页就改不了它们。

| 文件 | 用途 |
|---|---|
| `../Dockerfile` | Ferry 的镜像:发布服务、构建好的控制台、应用模板、固定版本的 gitleaks(按架构下载并校验) |
| `docker-compose.yml` | Ferry 和它自己的 PostgreSQL |
| `.env.example` | 配置模板,复制为 `.env` 后填写 |
| `install.sh` | 安装命令:装 Docker、Dokploy 和 Ferry,打印设置向导的地址和设置码 |
| `upgrade.sh` | 安全升级脚本:自动备份数据库、切换镜像、健康检查,启动失败自动回滚 |
| `set-password.sh` | 建第一个平台管理员,或给某人生成初始密码 |
| `firewall.example.sh` | 防火墙示例(未验证) |

## 架构

```
浏览器、agent ──https──▶ Dokploy 的 Traefik ──▶ Ferry(ferry.公司域名)
                               │                   │  ├─ 调用 Dokploy 接口 http://dokploy:3000
                               │                   │  └─ 健康检查经 Traefik http://dokploy-traefik:80
                               │                   └─ 自己的 PostgreSQL(只在内部网络)
                               └─ 员工应用(*.apps.公司域名):每个请求先问 Ferry 的 /authz(http://ferry-publisher:8080/authz)
```

- Ferry 接入 Dokploy 的 `dokploy-network`,别名 `ferry-publisher`。员工应用不在这个网络里(任务 3.2),碰不到 Ferry 的内部地址。
- Ferry 和它的数据库都不发布宿主机端口。Ferry 自己的域名由容器标签告诉 Traefik,不用往 `/etc/dokploy` 里放文件。
  这个路由不挂登录网关,并且排除了 `/authz`:它只给 Traefik 在内部调用。
- **同一套 Dokploy 只能有一个 Ferry。** 登录网关配置、按名称复用的 Dokploy 资源、登录锁定计数、告警合并都假定只有一个实例。
  在服务器上试验时也不要另外再起一个。

## 用安装命令部署

在一台全新的 Linux 服务器上(建议 4 核 8G 以上,80、443、3000 端口空着),先做这些外部的准备(安装命令不碰它们):

- 内网 DNS:`ferry.公司域名` 和 `*.apps.公司域名` 解析到这台服务器(也可以等向导第 2 步告诉你要加哪两条再加)。
- 证书(覆盖这两个名字)可以先不办:向导里能跳过,先用 HTTP,之后在控制台“证书”页补装。
- 服务器不能访问外网时,先准备 npm 和镜像仓库的内部代理(任务 1.2)。安装命令要从外网装 Docker 和拉镜像。

### 方式一:一键安装(服务器可访问 GitHub 时推荐)

```bash
git clone https://github.com/tonycc/ferry.git && cd ferry
bash scripts/install.sh
```

脚本会自动通过 `sudo` 提权并调用 `deploy/install.sh`,默认优先拉取 `ghcr.io/tonycc/ferry` 最新 `v*` 正式发布版本的预构建镜像,拉取失败时自动回退为使用当前源码本地 `docker build`。也可通过环境变量覆盖:

- `FERRY_IMAGE=ghcr.io/tonycc/ferry:v2026.12.02.1 bash scripts/install.sh`:指定固定镜像版本;
- `FERRY_BUILD_LOCAL=1 bash scripts/install.sh`:跳过拉取,直接本地构建镜像。

### 方式二:仅拷贝 `deploy/` 目录部署(离线或内网镜像仓库)

1. 准备 Ferry 的镜像,二选一:
   - 用 GitHub 上发布的镜像 `ghcr.io/tonycc/ferry:<版本>`(见下面“2. 构建镜像”里的“发布到 ghcr.io”),服务器能访问 `ghcr.io` 时最省事;
   - 按“2. 构建镜像”自己构建,拷到服务器上 `docker load`(或者推到内部镜像仓库)。
2. 把这个 `deploy` 目录拷到服务器上(比如 `/opt/ferry/deploy`),**不要**放 `.env`(安装命令会生成)。
3. 用 root 运行:

   ```bash
   cd /opt/ferry/deploy
   sudo FERRY_IMAGE=ghcr.io/tonycc/ferry:<版本> ./install.sh
   ```

   `<版本>` 换成已经发布的版本号(如 `v2026.12.02.1`),在 GitHub 仓库页面右侧的 Packages 里能看到有哪些。本机已有这个镜像(`docker load` 进来的)就直接用,没有时从镜像仓库拉。自己构建的镜像写成 `FERRY_IMAGE=ferry:2026-12-02` 这样。

   它会依次:装 Docker(没有时)、开启 Swarm、装固定版本的 Dokploy(v0.31.3)、马上用接口建 Dokploy 管理员并生成给 Ferry 用的 API key
   (登录信息写进 `dokploy-admin.txt`,只有 root 能读)、改 Traefik 的配置(关掉管理接口、去掉内网用不了的 Let's Encrypt)、
   生成 `.env`(随机的数据库密码、`GATEWAY_SECRET`、`SECRETS_KEY`,不写地址)、启动 Ferry、加上防火墙规则
   (不让容器经宿主机访问 Dokploy,同 `firewall.example.sh`;不要时设 `SKIP_FIREWALL=1`)。
   最后打印设置向导的地址 `https://服务器IP/setup` 和设置码。可以重复运行:已经装好的部分跳过,已有的 `.env` 不覆盖
   (再给一个新的 `FERRY_IMAGE` 就换成新镜像,可以用来升级;不给就用 `.env` 里的)。防火墙规则加不上时只提醒,不中止安装。
4. 在浏览器里打开向导地址(证书警告点继续),按 7 步做完:设置码、域名和 DNS 检测、证书(可跳过)、切到正式地址、
   公司和管理员、自检、完成。
5. **备份 `.env`**(`SECRETS_KEY` 丢了,员工保存过的应用密钥全部解不开),以及 `dokploy-admin.txt`。

之后的日常运维(升级、备份、证书到期)和手动部署一样,见“日常运维”;证书在控制台“证书”页换。
防火墙规则重启后不保留,要长期生效用 `iptables-persistent` 之类保存。

### 宿主机已有 Nginx 占用 80/443(前置反代共存)

如果服务器已经跑着其他业务、宿主机 Nginx 占用了 `80`/`443`(且 `3000` 端口空闲),可以把 Dokploy 的 Traefik 绑定到本机高端口,由现有 Nginx 按域名分流,不影响原有站点:

1. **安装 Ferry(Traefik 退到本机高端口)**:

   ```bash
   TRAEFIK_BIND_ADDR=127.0.0.1 TRAEFIK_HTTP_PORT=18080 TRAEFIK_HTTPS_PORT=18443 bash scripts/install.sh
   ```

   *(如果同机上的其他 Docker 容器需要访问云内网数据库/服务,按需加上 `ALLOW_EGRESS_V4_CIDRS="..."` 或 `BLOCK_PRIVATE_EGRESS=0`;公网服务器务必在云安全组禁止公网访问 `3000` 端口。)*

2. **在宿主机 Nginx 新增一个独立站点配置**(不动原有站点;注意 `443` 须反代到 `https://127.0.0.1:18443` 避免跳 HTTPS 死循环,且设置 `client_max_body_size`:员工往应用里传文件,单个最大 100 MB):

   ```nginx
   server {
       listen 80;
       server_name ferry.example.com *.apps.example.com;
       return 301 https://$host$request_uri;
   }

   server {
       listen 443 ssl http2;
       server_name ferry.example.com *.apps.example.com;

       ssl_certificate     /path/to/fullchain.pem;
       ssl_certificate_key /path/to/privkey.key;

       client_max_body_size 110m;

       location / {
           proxy_pass https://127.0.0.1:18443;
           proxy_ssl_server_name on;
           proxy_ssl_name $host;
           proxy_ssl_verify off;
           proxy_http_version 1.1;
           proxy_set_header Host $host;
           proxy_set_header X-Real-IP $remote_addr;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto https;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection "upgrade";
           proxy_read_timeout 300s;
       }
   }
   ```

   重载 Nginx(`sudo nginx -t && sudo systemctl reload nginx`)后,访问 `https://ferry.example.com/setup` 完成初始化即可。

## 第一次部署

### 1. 准备

- 一台 Linux 服务器(建议 4 核 8G 以上)。服务器的 80、443、3000 端口要空着(Traefik 和 Dokploy 用)。
- 安装 Dokploy:用 root 运行官方安装脚本并**固定已验证的版本 v0.31.3** `curl -sSL https://dokploy.com/install.sh | DOKPLOY_VERSION=v0.31.3 sh`(没有 Docker 时脚本会先装好 Docker 并初始化 Docker Swarm;已装过 Docker 的先升级到官方稳定版)。**不要将生产 Dokploy 设为 `:latest` 自动升级**:Ferry 适配器深度依赖已回归验证的内部路径、Swarm 容器命名及临时定时任务语义,升级 Dokploy 前须先在测试环境跑通 `pnpm test:dokploy`。(本机用的 `infra/dokploy/setup-local.sh` 是给 Mac 的,服务器上不用它。)
- 装好后用浏览器打开 `http://服务器IP:3000`,建 Dokploy 的管理员账号,再在个人设置里生成 API key(第 3 步要填)。
- 内网 DNS:`*.apps.公司域名` 和 `ferry.公司域名` 都解析到这台服务器(P2)。Ferry 的域名不要放在应用域名下面。
- 证书(P3):要同时覆盖 `ferry.公司域名` 和 `*.apps.公司域名`(一张多域名证书,或者两张)。内网用不了 Traefik 自动申请的证书
  (Let's Encrypt 要从公网访问到服务器;泛域名还要 DNS 验证,Ferry 不保存阿里云的凭据),所以由人申请后放到服务器上:
  - 证书要带中间证书(下载时选 Nginx 格式,`.pem` 里一般有两段);私钥不能有密码。
  - 装证书有两种做法:Ferry 启动后在控制台“证书”页上传(Ferry 检查后装进 Traefik,推荐);或者现在就在 Dokploy 管理页面的
    证书(Certificates)设置里添加:粘贴证书链和私钥。Dokploy 把它们写到 `/etc/dokploy/traefik/dynamic/certificates/` 下,
    **但 Traefik 不会自己加载**(见 `docs/dokploy-findings.md`),添加后运行 `docker restart dokploy-traefik`。
    两种做法只选一种:在 Dokploy 上加的证书和“证书”页装的名字不同,以后改用“证书”页时,先在 Dokploy 的证书设置里删掉原来那张,
    不然两张证书覆盖同样的域名,Traefik 出示哪张不确定,“证书”页会提示“出示的还是另一张证书”。
  - 证书装好之后检查(用“证书”页上传时页面会自己检查;还没装时这里看到的是 Traefik 的默认证书,不是出错):`openssl s_client -connect 服务器IP:443 -servername ferry.公司域名 </dev/null | openssl x509 -noout -subject -enddate`
    显示的应该是你的证书,不是 `TRAEFIK DEFAULT CERT`。
  - Dokploy 的 `traefik.yml` 给 `websecure` 入口设了默认的 `certResolver: letsencrypt`,内网域名的 ACME 验证永远不会成功,
    Traefik 会反复重试、刷日志。去掉它,但入口上的 `tls` 要留着:把

    ```yaml
        http:
          tls:
            certResolver: letsencrypt
    ```

    改成

    ```yaml
        http:
          tls: {}
    ```

    (整个 `tls` 删掉的话,https 应用的路由不再接 TLS 连接,应用全部打不开),再删掉文件末尾的 `certificatesResolvers` 一段,重启 Traefik。
    安装命令 `install.sh` 就是这样改的。
  - 证书没有自动续期(人工申请的证书最长约 200 天)。到期前 30 天起,Ferry 在控制台顶部给管理员提醒、日志里有告警,不到 7 天每天告警;
    换证书在控制台“证书”页上传新的。
  - **证书还没办下来**,可以先用 HTTP 部署,见下面“先用 HTTP”。
- 关掉 Traefik 的管理接口:`/etc/dokploy/traefik/traefik.yml` 里 `api.insecure: false`,重启 Traefik(见 `docs/dokploy-findings.md`)。
- 服务器不能访问外网时,先准备 npm 和镜像仓库的内部代理(任务 1.2),员工应用构建要用。

### 2. 构建镜像

在仓库根目录:

```bash
docker build -t ferry:2026-11-22 .
```

本机是 Apple 芯片、服务器是 x86 时:

```bash
docker buildx build --platform linux/amd64 -t ferry:2026-11-22 --load .
```

镜像可以推到内部镜像仓库,或者导出成文件拷到服务器上导入(见下面“服务器连不上镜像仓库时”)。镜像标签用日期或版本号,不要只用 latest,回退时才知道换回哪个。

**发布到 ghcr.io**:支持两种方式触发 `.github/workflows/publish-image.yml`(先跑一遍 CI,通过后构建 x86 和 ARM 两种架构的镜像推到 `ghcr.io/tonycc/ferry:<版本>`,镜像推成功后再自动创建 GitHub Release 及变更说明):

1. **在 GitHub Actions 页面一键发布(推荐)**:打开 “Publish image” → “Run workflow”,保持 `mode: release`,`version` 留空会自动按北京时间当天生成 `vYYYY.MM.DD.N`(也可手填版本号);仅需试验分支镜像时把 `mode` 改为 `test`(不打 tag、不建 Release)。
2. **命令行推送 `v` 开头的标签**:

```bash
git tag v2026.11.26
git push origin v2026.11.26
```

不发 `latest`,服务器上写明版本。仓库是公开的,镜像拉取不用登录;第一次发布后到 GitHub 上这个包的设置(Package settings)里
确认可见性是 Public,是 Private 的话改成 Public(只要改一次)。服务器在国内、访问 `ghcr.io` 慢或连不上时,
按下面导出成文件拷过去,或者推到国内的镜像仓库。

**服务器连不上镜像仓库时**:在能访问的电脑上拉下来、导出成文件,拷到服务器上导入。
`docker save` **要带 `--platform`**:ghcr.io 上的镜像同时有 x86 和 ARM 两种架构,只拉了其中一种时,
不带 `--platform` 的 `docker save` 会去导出两种,报 `content digest ... not found`(Docker Desktop 默认的镜像存储就是这样)。

```bash
docker pull --platform linux/amd64 ghcr.io/tonycc/ferry:v2026.11.26
docker save --platform linux/amd64 -o ferry-v2026.11.26.tar ghcr.io/tonycc/ferry:v2026.11.26
scp ferry-v2026.11.26.tar root@服务器IP:/opt/ferry/
```

服务器是 ARM 的,把两处 `linux/amd64` 都换成 `linux/arm64`。`docker save --platform` 要较新的 Docker(27 以后);
旧版报 `unknown flag: --platform` 时,去掉这个参数直接 `docker save` 就行(旧版的镜像存储本来只存拉下来的那一种架构)。在服务器上:

```bash
docker load -i /opt/ferry/ferry-v2026.11.26.tar
```

镜像名保持 `ghcr.io/tonycc/ferry:<版本>` 不变,`install.sh` 发现本机已有就直接用、不再去拉。

服务器连 Docker Hub 也上不去时,安装命令要用的另外四个镜像也这样导出导入(同样带 `--platform`):
`dokploy/dokploy:v0.31.3`、`traefik:v3.7.16`、`postgres:16`(Dokploy 的数据库)、`postgres:17-alpine`(Ferry 的数据库)。

服务器上还没有 Docker 时,`docker load` 要等 Docker 装好:先运行一次 `install.sh`,它装好 Docker 后会在第一个拉不到的镜像那里停下
(Docker Hub 上不去时停在 Dokploy,等 5 分钟后报“Dokploy 没有起来”;只是连不上 ghcr.io 时停在启动 Ferry)。
把上面要用的镜像都 `docker load` 进去,再运行一次,装好的部分会跳过。也可以先自己装好 Docker(比如用阿里云的 docker-ce 软件源),
导入镜像后只运行一次。

升级时同样:导出新版本、拷过去 `docker load`,再用新的 `FERRY_IMAGE` 重新运行 `install.sh`。

### 3. 填写配置

把这个目录拷到服务器上(比如 `/opt/ferry/deploy`),然后:

```bash
cp .env.example .env
chmod 600 .env
```

逐项填写 `.env`:

| 配置 | 怎么填 |
|---|---|
| `FERRY_IMAGE` | 上一步的镜像名和标签(不要用 latest) |
| `PUBLIC_URL` | Ferry 的完整地址(`https://ferry.公司域名`) |
| `APPS_DOMAIN`、`APPS_URL_SCHEME` | 应用域名后缀、`https` |
| `DOKPLOY_API_KEY` | Dokploy 管理页面 → 个人设置里生成 |
| `POSTGRES_PASSWORD`、`GATEWAY_SECRET`、`SECRETS_KEY` | 各运行一次 `openssl rand -hex 32` |
| `ADMIN_USERS` | 可以不填。固定的平台管理员(用户 ID,逗号分隔),控制台上不能取消;其余管理员在控制台“人员”页设置 |
| `DINGTALK_APP_KEY`、`DINGTALK_APP_SECRET` | 可以不填,建议在控制台“钉钉”页配置(要设置 `SECRETS_KEY`):先测试连接、预览,确认后再开启。这里填了且页面上没配置时用这里的,同步一直开着。钉钉开发者后台企业内部应用的 Client ID、Client Secret;应用要有通讯录部门信息读、部门成员读和“企业员工手机号信息”权限。填了之后人员和部门以钉钉为准,每小时同步一次(`DINGTALK_SYNC_MINUTES`),控制台“人员”页可以立即同步。钉钉里连续两次同步都没有的人才标记离职,所以离职最晚两个同步周期后生效。第一次同步时,控制台已有的人按手机号对应、部门按“同一上级下同名”对应,ID 不变;对不上的会标出来 |
| `DINGTALK_AGENT_ID` | 可以不填,建议在控制台“钉钉”页填。发钉钉工作通知用的应用 AgentId(钉钉开发者后台应用详情页),应用要开通“工作通知”权限;只在用上面两个变量里的凭据时读。填了之后告警,以及应用被停用、恢复、删除、转交、被别人改可见范围,会同时推送到钉钉 |

#### 先用 HTTP(证书还没办下来时)

把这几项改成 http 的值,其他照填:

```bash
PUBLIC_URL=http://ferry.公司域名
APPS_URL_SCHEME=http
```

这时员工的登录密码、agent 的令牌在内网里是明文传输的,只适合试用。以后换成 HTTPS:

1. 在控制台“证书”页上传证书(覆盖 `ferry.公司域名` 和 `*.应用域名后缀`),Ferry 检查后装进 Traefik,确认 Traefik 用上了这张。
   (地址写在 `.env` 里时 Ferry 不会自己切换,页面上会提示下一步。)
2. 把上面两项改回 `https://ferry.公司域名` 和 `https`,运行 `docker compose up -d ferry`。之后 Ferry 会把 http 的访问跳到 https,
   启动时把已经发布的应用在 Dokploy 上的域名也改成 https。
3. 告诉员工:agent 的 MCP 地址从 `http://` 改成 `https://`(“个人令牌”页上会提示 30 天,配置方法里是新地址)。

证书到期前 30 天起,控制台顶部给管理员提醒、日志里有告警,不到 7 天每天告警。换证书也在“证书”页上传新的。
健康检查要从 Ferry 的容器里访问 Traefik 的 https 入口(默认 443 端口);Traefik 用别的端口时设 `HEALTHCHECK_TLS_PORT`。

`GATEWAY_SECRET` 和 `SECRETS_KEY` 必须固定:不设置的话 compose 拒绝启动。`SECRETS_KEY` 丢了或换了,员工保存过的应用密钥全部解不开,
把 `.env` 另外备份到安全的地方。

### 4. 启动

```bash
docker compose up -d
docker compose ps
docker compose logs ferry
```

日志里应该有 `密钥扫描:gitleaks 8.30.1`、`登录网关已就绪(/authz 地址 http://ferry-publisher:8080/authz)`;第一次部署还会提示“还没有平台管理员”,按下一步建。
数据库迁移在启动时自动执行。

### 5. 第一个管理员

```bash
./set-password.sh <管理员手机号> --name <姓名> --org <公司名>
```

这条命令建好最上级部门(公司名)和第一个平台管理员,打印出的初始密码只显示一次。Ferry 每分钟从数据库重读一次组织架构,
最多一分钟后就能用它在 `https://ferry.公司域名/login` 登录,改成自己的密码。之后在控制台“部门”页建部门,在“人员”页添加员工
(或开钉钉同步),再在“人员”页工具栏“统一初始密码”复制通知发到公司群,员工用它首次登录、改成自己的密码;
要多一位管理员,在“人员”页把他设为管理员,再给他生成专属初始密码(管理员不能用统一初始密码)。

### 6. 检查

- 用模板发布一个测试应用(按 `docs/agent-onboarding.md` 配好 agent,或者用 `scripts/mcp-publish.py`),能上线、能打开,
  打开时会先跳到 Ferry 登录再回来。
- `curl -I https://ferry.公司域名/authz` 应该是 404(不对外开放)。
- 检查完在控制台下线测试应用,再由管理员在“管理全部应用”里删除。

## 防火墙(上线前必检)

网络隔离后,员工应用虽然连不到其他应用容器和 `dokploy-network`,但默认仍能经宿主机地址访问 Dokploy 的 3000 端口(见 `docs/dokploy-findings.md`“经宿主机绕过”),也能经宿主机网卡访问企业内网其他服务器或云元数据端点。

`firewall.example.sh` 通过临时链原子切换的 `FERRY-ISOLATION`、`FERRY-HOST-INPUT` 与 `mangle FERRY-PRE` 子链同时在 `iptables` 和 `ip6tables` 上做了三层拦截(可重复运行,早于 Docker 启动也可预建 `DOCKER-USER`):
- 禁止容器网桥(`docker0`、`br-*`、`docker_gwbridge`)直连宿主机 SSH(`:22`)、Dokploy(`:3000`)或经宿主机 IPv4/IPv6 地址 DNAT 绕过访问 `:3000`;
- 禁止容器访问云元数据与链路本地地址(`169.254.0.0/16`、阿里云 `100.100.100.200`、`fe80::/10`、`fd00:ec2::254`);
- 默认禁止容器主动向企业私网网段(`10/8`、`172.16/12`、`192.168/16`、`100.64/10`、`fc00::/7`)发起新连接(放行已建立连接的回包,并仅对 `/etc/resolv.conf` 中的上游 DNS 服务器地址放行 53 端口)。若企业使用内网 npm/镜像仓库代理,或将 `ferry.公司域名` 解析在内网前置 SLB/WAF 的私网 VIP 上(设置向导会从容器自检该地址),运行时需加入白名单:`sudo ALLOW_EGRESS_V4_CIDRS="10.10.2.10/32,10.10.0.100/32" ./firewall.example.sh`。

**上线前要在真实服务器上逐项实测**:员工应用容器里访问宿主机 `:3000`、云元数据和内网非白名单机器都应被拒绝,已上线应用和管理员管理网段访问 Dokploy 照常可用。

## 日常运维

**看日志**:通知和告警在控制台顶栏的铃铛里看,在“钉钉”页填了 AgentId 后还会推送到钉钉。Ferry 的日志里也有一份(已按 50MB × 10 份轮转)。

```bash
docker compose logs -f ferry | grep '告警'
```

**线上应用监控**:Ferry 每分钟检查一遍在线的应用(启动后等 2 分钟开始)。连续 3 次打不开、反复重启或数据库没在运行时通知负责人;
`APP_DOWN_ALERT_MINUTES`(默认 30)分钟还没恢复时告警平台管理员。恢复后告警自动标为已处理。停用、下线的应用不检查。
所有应用都打不开时先看 Traefik:统一入口没有响应时只告警管理员,不逐个通知负责人。

**镜像和每晚清理**:每个应用保留最近 `APP_IMAGE_KEEP`(默认 3)个上线版本的镜像,回滚和自动恢复直接切换,不重新构建、不用连 npm 源。
Dokploy 默认每晚(服务器时间 23:50)删掉所有没在运行的镜像,旧版本的留不住,所以 **Ferry 启动后会自动关掉 Dokploy 的这个设置**
(Dokploy 的“Daily Docker Cleanup”),改为自己每天北京时间凌晨 4 点清理:退出的容器、没用的镜像、构建缓存,只留下应用各版本的镜像。
之后在 Dokploy 里重新打开,Ferry 半小时内会再关掉。清理失败会告警。

要改回 Dokploy 自己清理:在 `.env` 里设 `APP_IMAGE_KEEP=0`,`docker compose up -d ferry`,再到 Dokploy 的服务器设置里打开 “Daily Docker Cleanup”。
这样回滚会重新构建,和以前一样。

升级到带这个功能的版本后,每个应用下次发布或回滚成功时才开始留镜像;之前的版本没有镜像,回滚到它们仍要重新构建。

**接入日志系统**:Ferry 不存储、不检索原始文本日志。发布指标和失败分析看控制台的“平台运维 → 运营分析”;
要按关键字搜日志、长期保存或按日志告警,由管理员把这台服务器的容器日志手动接入企业现有的日志系统(Ferry 和安装命令不会去配置它)。

- 要采集的日志都是容器的标准输出,Docker 用 json-file 写在本机:
  Ferry(容器标签 `com.docker.compose.project=ferry-platform`、`com.docker.compose.service=ferry`)、
  员工应用(Dokploy 用 Docker Swarm 运行,容器标签 `com.docker.swarm.service.name` 是应用在 Dokploy 上的名字)、Dokploy 自己的容器。
- Ferry 的日志一行一条 JSON:`level`(30 信息、40 警告、50 错误)、`time`(毫秒时间戳)、`msg`、`reqId`。
  日志系统里按 JSON 解析;给管理员的告警是 `msg` 里带“告警”的那几条。
- 阿里云 SLS:按阿里云文档在这台服务器上装采集器(LoongCollector 或 Logtail),采集方式选“容器标准输出”,用上面的标签筛选容器。
- Loki:在这台服务器上运行 Grafana Alloy(或 Promtail),用 Docker 服务发现读取容器日志,同样按标签筛选并加成 Loki 的标签。
- 采集器只读日志,不影响 Ferry 本机的日志轮转(50MB × 10 份)。

**人员和部门**:在控制台“人员”“部门”页维护,改了立即生效。员工离职时在“人员”页标记离职(立即不能登录、令牌失效),
他负责的应用照常运行,不需要的在“管理全部应用”里停用或删除。所有管理员都被取消或离职时,用 `./set-password.sh <手机号> --name <姓名>` 重新设一位。

**升级**:平台管理员可在控制台“系统配置 → 系统更新”页面查看当前版本、检查远端最新版本并复制升级命令。在服务器的 `deploy/` 目录推荐使用安全升级脚本:

```bash
# 自动查询最新正式版并升级(或在后面指定版本号,例如 sudo ./upgrade.sh v2026.12.07.1)
sudo ./upgrade.sh
```

脚本会自动完成:① 备份 PostgreSQL 数据库到 `deploy/backups/` → ② 检查本机或拉取目标镜像 → ③ 原子更新 `.env` 中的 `FERRY_IMAGE` → ④ 重建 `ferry` 容器并等待健康检查通过;若新版本健康检查失败,会自动回滚回旧镜像并输出备份路径。离线服务器先 `docker load` 导入新镜像后再运行 `sudo ./upgrade.sh <版本号>` 即可(会自动跳过拉取)。

也可手动升级:构建或拉取新镜像,改 `.env` 里的 `FERRY_IMAGE`,先按下面备份数据库,然后:

```bash
docker compose up -d ferry
```

新版本启动时自动执行数据库迁移。若服务器长期处于纯离线内网、不希望 Ferry 访问 GitHub 检查新版本,可在 `.env` 中设置 `UPDATE_CHECK_ENABLED=false`。

从 2026-11 下旬之前的版本升级时:compose 里 Ferry 的路由改成了兜底路由(`docker compose up -d` 时一起更新),
`.env` 里的 `FERRY_HOST`、`FERRY_ENTRYPOINT`、`FERRY_TLS` 不再使用,可以删掉,留着也没有影响。
之后用服务器 IP 或其他没配置的域名访问,Ferry 回 404;应用域名下不存在的应用回“应用不存在”;
应用只开了 http 却被用 https 打开时,跳到 http 的地址。

**升级到带应用文件空间的版本(任务 5.11)时**,有两处要手动改,`upgrade.sh` 不会改它们:

- **前置 Nginx 的 `client_max_body_size`**:以前文档里写的是 `30m`,改成 `110m` 再重载 Nginx。不改的话,员工往应用里传超过 30 MB 的文件会被 Nginx 拒绝(413),
  应用里会提示“服务器入口不允许上传这么大的文件,请联系平台管理员调大”。
- **Traefik 收请求的时限**(前面没有 Nginx、员工直接连 Traefik 时才要改):Traefik 默认 60 秒内没收完就断开,网速慢的人传不完大文件。
  在 `/etc/dokploy/traefik/traefik.yml` 的 `web`、`websecure` 两个入口的 `address` 下面各加上下面几行(和 `address` 对齐),
  再 `docker restart dokploy-traefik`(所有应用会断开几秒)。新装的服务器安装脚本已经加好了。

  ```yaml
      transport:
        respondingTimeouts:
          readTimeout: 20m
  ```

已经在用的应用不用动:下次发布或回滚时会自动得到文件目录;以前把文件存在数据库里的照常能用。

**回退**:把 `FERRY_IMAGE` 改回旧标签再 `docker compose up -d ferry`。如果新版本加了数据库迁移,旧版本可能读不了新的表结构,
这时要用升级前的备份恢复数据库(恢复会丢掉升级之后的记录)。
回退到 2026-11 下旬之前的版本时,`docker-compose.yml` 也要换回那个版本的(`deploy/` 目录和镜像标签一起取),
`.env` 里补回 `FERRY_HOST` 等变量:旧镜像不会按域名分流,配上新的兜底路由,服务器 IP 和任何没配置的域名都能打开它的登录页。

**备份**:都存在服务器本机,防不了服务器硬盘损坏(异地备份见任务 3.4)。建议定期把 `/etc/dokploy/ferry-backups` 复制到另一台机器。

- **每天的定时备份**:北京时间凌晨 3 点后,Ferry 备份每个应用的数据库和上传的文件(已下线的跳过,停用的照常备份),以及 Ferry 自己的数据库和代码包。
  存在 `/etc/dokploy/ferry-backups/` 下:

  | 内容 | 位置 |
  |---|---|
  | 应用的数据库 | `<数据库服务名>/daily/<日期>.sql.gz` |
  | 应用上传的文件 | `_app-files/<应用名>/daily/<日期>/` |
  | Ferry 自己的数据库 | `_ferry-db/daily/<日期>.sql.gz` |
  | 代码包(回滚要用) | `_ferry-archives/daily/<日期>.tar` |

  保留 `DAILY_BACKUP_KEEP_DAYS`(默认 14)天,每个目录至少留最新一份;管理员删除应用时,它的备份一起删掉。
  备份目录所在磁盘的剩余空间低于 `BACKUP_MIN_FREE_GB`(默认 5)时这一轮不备份;备份失败的每小时重试。这两种情况都告警,每个应用的备份分开告警(见上面“看日志”)。
  应用上传的文件每天一个目录,打开看都是完整的,但没变过的文件和前一天的共用(硬链接),只有新增和改动的占空间。
  复制到另一台机器时要保留硬链接(`rsync -aH`),不然每一天都会变成完整的一份。
- **迁移前备份**:应用每次迁移数据库前备份一份,在 `<数据库服务名>/` 下(定时备份的上一级),每个数据库留最近 `BACKUP_KEEP`(默认 5)份。
  上传的文件同时留一份,在 `_app-files/<应用名>/<时间>/`,`<时间>` 和数据库备份的文件名相同。
- **升级前备份**:`upgrade.sh` 每次升级前给 Ferry 的数据库备份一份,在 `deploy/backups/` 下,只留最近 `UPGRADE_BACKUP_KEEP`(默认 10,如 `sudo UPGRADE_BACKUP_KEEP=20 ./upgrade.sh`)份,
  新的备份成功后才删更早的;备份失败时中止升级,一份都不删。
  `upgrade.sh` 只在你把新的 `deploy/` 目录拷到服务器上时才会更新;换上新脚本后第一次升级,会把已经积下的升级前备份删到只剩 10 份,想保留的先挪到别处。
- `.env`:里面的 `SECRETS_KEY` 丢了无法补救,要另外保存。

**恢复**:在服务器上用 root 执行(先 `sudo -i`),备份文件只有 root 能读。下面的命令前一步失败就不往下做:
先确认备份文件完整,再把现在的库导出一份(`$saved`),然后才删库、导入。导入中途失败时,把 `file` 换成 `$saved` 再执行一遍就回到恢复前的样子。

数据库服务名就是 Dokploy 上这个应用的数据库的名称(形如 `ledger-db-x1y2z3`),可以按应用名找:`ls /etc/dokploy/ferry-backups/ | grep <应用名>`。

**恢复一个应用的数据库和文件**(会丢掉备份之后写进去的数据):

1. 在控制台“管理全部应用”里停用这个应用,免得恢复时还有人在写。
2. 执行(把 `<数据库服务名>`、`<日期>` 换成实际的):

   ```bash
   umask 077; set -o pipefail
   db=<数据库服务名>
   file=/etc/dokploy/ferry-backups/$db/daily/<日期>.sql.gz   # 用迁移前备份时换成 $db/ 下的那个文件
   saved=/root/$db-before-restore-$(date +%Y%m%d-%H%M%S).sql.gz
   cid=$(docker ps -q -f "name=^$db\." | head -n1)
   gunzip -t "$file" && [ -n "$cid" ] &&
     docker exec "$cid" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"' | gzip > "$saved" &&
     docker exec "$cid" sh -c 'dropdb -U "$POSTGRES_USER" --force "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"' &&
     gunzip -c "$file" | docker exec -i "$cid" sh -c 'psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' &&
     echo "恢复完成"
   ```

3. 应用有上传的文件时,把同一份备份里的文件也放回去(只补上现在没有的;应用里的文件写入后不会改动,所以已有的不用覆盖):

   ```bash
   app=<应用名>
   files=/etc/dokploy/ferry-backups/_app-files/$app/daily/<日期>   # 用迁移前备份时换成 $app/ 下时间相同的那个目录
   [ -d "$files" ] && docker run --rm -v "ferry-files-$app:/files" -v "$files:/backup:ro" postgres:16 cp -a -n /backup/. /files/ && echo "文件恢复完成"
   ```

4. 在控制台恢复这个应用。

恢复的是备份那天的表结构。如果备份之后发布过改了表结构的版本,恢复后线上的代码可能和表对不上:
让负责人重新发布一次(迁移会重新执行),或者回滚到备份那天的版本。

**恢复 Ferry 自己的数据库**(会丢掉备份之后的所有记录),在 `deploy/` 目录里执行。导入失败时 Ferry 保持停止:

```bash
umask 077; set -o pipefail
file=/etc/dokploy/ferry-backups/_ferry-db/daily/<日期>.sql.gz   # 或者 deploy/backups/ 下的升级前备份
saved=backups/before-restore-$(date +%Y%m%d-%H%M%S).sql.gz
mkdir -p backups
gunzip -t "$file" &&
  docker compose stop ferry &&
  docker compose exec -T postgres pg_dump -U ferry -d ferry | gzip > "$saved" &&
  docker compose exec -T postgres dropdb -U ferry ferry &&
  docker compose exec -T postgres createdb -U ferry ferry &&
  gunzip -c "$file" | docker compose exec -T postgres psql -q -v ON_ERROR_STOP=1 -U ferry -d ferry &&
  docker compose start ferry
```

**恢复代码包**:代码包在命名卷 `ferry-platform_archives` 里,只有回滚旧版本时用到。

```bash
docker run --rm -i -v ferry-platform_archives:/a alpine tar xf - -C /a < /etc/dokploy/ferry-backups/_ferry-archives/daily/<日期>.tar
```

数据库里有员工的个人数据:手机号、密码哈希、审计日志,以及谁哪天打开过哪个应用(访问记录,保留 180 天,过期自动删除)。备份文件也要按这类数据保管。

**应用上传的文件**:每个应用一个 Docker 卷 `ferry-files-<应用名>`,挂在应用容器的 `/data`。下线后还在,管理员彻底删除应用时才连同备份一起删掉。
每个应用能用多少空间在控制台“应用配置”页设置(默认 5 GB),也能给单个应用单独调。

**不要在 Dokploy 上点清理数据卷(Clean unused volumes)**,也不要运行 `docker volume prune --all`:已下线、已停用的应用没有容器在用它们的卷,
上传的文件和数据库会被一起删掉,只能从备份恢复。

## 还没在企业环境验证的

- 真实域名和证书:本机用的是 `http://ferry.localhost` 和 `*.apps.localhost`,没有走 https。
  经 Dokploy 证书接口装证书、Traefik 用上它,在本机用测试证书验证过(设置向导 PR 36);用 Dokploy 管理页面添加证书没有走过。
- 在全新的 Linux 服务器上用官方脚本安装 Dokploy(本机是 Mac,用的是 `infra/dokploy/setup-local.sh`)。
- 安装命令 `install.sh`:只在本机检查过语法,改 Traefik 配置和生成 `.env` 的部分在 Debian 容器里测过(改过的配置 Traefik 能正常加载);
  装 Docker、Dokploy、注册管理员、生成 API key、防火墙这些步骤没有在 Linux 服务器上跑过。
- 先用 HTTP 再换 HTTPS 的整个过程。
- Linux 上的防火墙规则(`firewall.example.sh`)。
- 服务器能否访问外网、员工实际用的 agent 客户端能否连上 Ferry。
- 钉钉通讯录同步:接口按钉钉开放平台文档写,只对本机的假钉钉(`scripts/fake-dingtalk/`)测过,没有连过真实的企业通讯录(要 P5)。第一次连之前核对:隐藏部门和成员、企业账号员工能否取到,权限范围是否包括根部门,钉钉里的人数和 Ferry 同步后的在职人数是否一致(少几个人时保护拦不住,会被标记离职)。
