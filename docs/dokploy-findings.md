# Dokploy 接口实测结论(任务 1.1、1.3)

2026-11-17 在本机 Dokploy v0.31.3(`infra/dokploy/setup-local.sh` 安装)上,用 API key 逐个调用接口得出。
接口文档可以从实例导出:`GET /api/settings.getOpenApiDocument`(约 800KB,共 644 个接口)。

## 三个关键问题

| 问题 | 结论 | 做法 |
|---|---|---|
| 上传代码包部署能否用 API key 调用 | **能** | `application.dropDeployment`,multipart 表单,字段 `applicationId` 和 `zip` |
| 有无执行一次性命令的接口 | **没有专门的接口,但能做到** | 建一个不会自动触发的定时任务,再手动触发一次,见下文 |
| 有无按需备份的接口 | **有,但只能备份到 S3 兼容存储** | 先配置备份目的地,再给每个数据库建一条备份配置,用 `backup.manualBackupPostgres` 触发,见下文。**一期不用它**,改为备份到服务器本机,见“迁移前备份到服务器本机” |

## 鉴权

所有接口用请求头 `x-api-key` 鉴权,接口地址是 `/api/<模块>.<方法>`。读用 GET 加查询参数,写用 POST 加 JSON。
API key 在 Dokploy 管理页面的个人设置里生成,Ferry 从 `.env` 的 `DOKPLOY_API_KEY` 读取。

## 部署一个应用需要的调用

按顺序:

1. `project.create {name}`:返回 `project` 和默认的 `environment`。**应用和数据库都建在环境(environmentId)下,不是直接建在项目下。**
2. `postgres.create {name, appName, databaseName, databaseUser, databasePassword, dockerImage, environmentId}`,
   然后 `postgres.deploy {postgresId}` 才会真正启动数据库。
3. `application.create {name, appName, environmentId}`。
4. `application.saveBuildType`:设为 `dockerfile`。这个接口要求把所有字段都传上(`dockerfile`、`dockerContextPath`、
   `dockerBuildStage`、`herokuVersion`、`railpackVersion`),不需要的传空字符串或 null。
5. `application.saveEnvironment {applicationId, env, buildArgs, buildSecrets, createEnvFile}`:`env` 是 `KEY=value` 按行拼接的
   **整段文本,会覆盖原有的全部变量**,不是合并。Ferry 适配器里的 `setEnv` 要先读出原值、合并后再整体写回。
6. `domain.create {host, port, https: false, certificateType: "none", applicationId, domainType: "application"}`。
7. `application.dropDeployment`(multipart):上传 zip 并开始构建。**接口立即返回**,构建在后台进行。
8. 轮询 `deployment.all?applicationId=` 看最新一条的 `status`:`running` → `done` 或 `error`。

注意:

- **Dokploy 会给 `appName` 加随机后缀**,如传 `ferry-probe-db` 实际得到 `ferry-probe-db-mvxu36`。
  数据库在内部网络里的主机名就是这个带后缀的名字,拼连接串时要用接口返回的值。
- **连接串由 Ferry 自己拼**:`postgresql://<用户>:<密码>@<数据库 appName>:5432/<库名>`,用户名和密码是 Ferry 建库时传进去的。
- **部署显示 `done` 后,前几秒访问会返回 502**(容器还在启动)。健康检查要重试几次,不能只查一次。
- 新建应用时不用指定 `sourceType`,第一次上传代码包后会自动变成 `drop`。

## 执行一次性命令(数据库迁移)

1. `schedule.create {name, cronExpression, command, shellType: "sh", scheduleType: "application", applicationId, enabled: false}`。
   `enabled: false` 加上一个很少触发的 cron 表达式,保证它不会自动运行。
2. `schedule.runManually {scheduleId}`:**同步执行,命令结束才返回**,结果是 `{status: "done" | "error", deploymentId, logPath}`。
3. 命令以 `docker exec <应用容器> sh -c <命令>` 的方式在**正在运行的应用容器**里执行,能读到应用的环境变量(包括 `DATABASE_URL`)。

实测:`node migrate.js` 成功建表;不存在的脚本返回 `status: "error"`;用 `node -e` 写入一行数据后,应用页面显示 1 条记录。

对 Ferry 的影响:

- 迁移必须在应用容器启动之后执行,和发布状态机的顺序(BUILDING → MIGRATING)一致。
  但在迁移完成之前,新版本已经在对外提供服务,可能短暂报错(实测迁移前首页返回 500)。
- 每次执行都会留下一个定时任务记录。适配器应当每个应用只建一个“迁移”任务,之后用 `schedule.update` 改命令再触发,或执行完用 `schedule.delete` 删除。

## 按需备份数据库

Dokploy 的备份只能存到 S3 兼容存储(AWS S3、MinIO、SeaweedFS 等),不能直接存到本地磁盘或网络目录。

1. `destination.create {name, provider, accessKey, secretAccessKey, bucket, region, endpoint, additionalFlags}`:
   整个平台配一次。自建存储用 `provider: "Other"`,`additionalFlags: ["--s3-force-path-style"]`。
   可以先用 `destination.testConnection`(参数相同)检查能否连上。
2. `backup.create {schedule, enabled: false, prefix, destinationId, database, databaseType: "postgres", postgresId, backupType: "database"}`:
   每个数据库建一次,`enabled: false` 表示不定时执行。**这个接口返回 null**,`backupId` 要从 `postgres.one` 返回的 `backups` 里取。
3. `backup.manualBackupPostgres {backupId}`:执行一次备份。
4. 结果:`deployment.allByType?id=<backupId>&type=backup` 看状态,`deployment.readLogs` 看日志;
   文件在存储里的路径是 `<数据库 appName>/<prefix>/<时间>.sql.gz`,`backup.listBackupFiles` 可以列出。

实测:小数据库 0.5 秒返回,状态 `done`,存储里有一个 1177 字节的 `.sql.gz` 文件。
**还没确认大数据库时接口是否等备份完成才返回**,适配器要以 `deployment.allByType` 的状态为准,不能只看接口返回。

对 Ferry 的影响:

- 产品设计里“备份存放在独立存储上”、任务规划里的 P7(“一块独立磁盘或一个网络存储目录”)要改成
  **一个 S3 兼容存储**。企业没有现成的,可以自己部署 SeaweedFS 等开源方案。
- 发布单里记的 `backupId` 应当是这次备份的 deploymentId 或文件路径,而不是 Dokploy 的备份配置 ID,
  否则以后找不到迁移前的那一份。
- MinIO 社区版的镜像从本机已经拉不下来(见下文),本机测试改用 SeaweedFS(`chrislusf/seaweedfs`,约 1GB)。
  它不配置身份时不校验密钥,只适合本机测试。

## 迁移前备份到服务器本机(一期采用)

一期不做异地备份(不需要 S3 兼容存储),迁移前的备份改为导出到 Dokploy 所在服务器的本机磁盘。
它防不了服务器硬盘损坏,但能在迁移写坏数据时恢复。2026-11-17 实测可行:

1. `schedule.create {name, cronExpression, scheduleType: "dokploy-server", shellType: "bash", command, script, enabled: false}`。
   **`dokploy-server` 类型执行的是 `script` 字段,`command` 字段不会被执行**(但不能为空)。只填 `command` 时,
   生成的脚本里只有一行 echo,接口照样返回 `done`,什么都没做。
2. `schedule.runManually {scheduleId}`:返回 `{status: "done" | "error", deploymentId}`,脚本输出在 `deployment.readLogs` 里。
3. 脚本在 Dokploy 容器里执行,能用 `docker` 命令,`/etc/dokploy` 就是服务器上的同一个目录。实测脚本:

```bash
set -euo pipefail
mkdir -p /etc/dokploy/ferry-backups/<数据库 appName>
cid=$(docker ps -q -f 'name=^<数据库 appName>\.' | head -n1)   # 要加引号,不然 bash 去掉反斜杠,点匹配任意字符
docker exec "$cid" pg_dump -U <用户> -d <库名> | gzip > <文件>.tmp
mv <文件>.tmp <文件>
```

实测结果:

- 成功时状态 `done`,得到一个 796 字节的 `.sql.gz`,解压后能看到建表语句和数据;导入一个新库后数据完整。
- 库名写错时状态 `error`,日志里有 pg_dump 的报错。但 `.tmp` 文件会留下来,脚本要在失败时删掉它(如用 `trap`)。
- 数据库容器里用本地连接执行 pg_dump,不需要密码。
- 小数据库 0.2 秒返回。**还没确认大数据库时是否等导出完成才返回。**

对 Ferry 的影响:

- 平台只需要一个这样的定时任务。适配器每次用 `schedule.update` 改脚本再触发,或者执行完删除。
- 发布单里记录备份文件的完整路径,恢复时就用它。
- 文件只增不减,要定期清理(如每个应用保留最近几份),和代码包的保留策略(任务 1.6)一起做。
- 本机开发时,`/etc/dokploy` 在 Docker Desktop 虚拟机里,Docker Desktop 重启后备份可能丢失;企业服务器上是真实磁盘。
- 二期要做异地备份时,把这个目录同步到 S3 兼容存储,或改用下面 Dokploy 自带的备份。

## 部署完成不等于新容器已运行(任务 1.10 发现)

端到端发布时发现,`deployment.all` 显示 `done` 时:

- **新容器可能还没启动**。实测部署记录完成后 16 秒,容器才创建。这时执行迁移会报“找不到容器”。
- **旧容器可能还在运行**。Dokploy 先启动新容器、再停旧容器,两者会同时运行十几秒。
  这期间迁移和健康检查可能落在旧容器上,把旧版本误判为新版本可用(实测出现过:发布显示成功时新容器还没启动)。
- `docker.getServiceContainersByAppName` 返回的 `state` 是**期望状态**,还在启动的容器也是 `running`;
  实际状态要看 `currentState`(如 `Running 9 seconds ago`、`Starting 1 second ago`)。

所以适配器的 `deploy` 在部署记录完成后,还要等到:一个上传前没有的容器 `currentState` 以 `Running` 开头,
并且上传前的容器都不再运行。等不到时返回失败,附上应用日志。

## 启动即崩溃的新版本(任务 2.5 发现)

- **崩溃的容器能看到**。`docker.getServiceContainersByAppName` 也会列出已退出的任务(`currentState` 为 `Failed 3 seconds ago`,
  `error` 为 `task: non-zero exit (1)`)。Swarm 大约每 20 秒重启一次,所以新任务退出两次就可以判定为启动即崩溃,
  不必等到启动超时(原来要等 3 分钟)。
- **这个接口出错时也返回空列表**(实测源码和行为)。它执行 `docker service ps`,命令出错或服务被缩到 0 个都返回 `[]`,分不出是停了还是没查到。
  线上应用监控(任务 5.1)看整轮:一个容器都没列出来时当作查询出错。`error` 在正常退出(`Complete`)的任务上可能是 `Error:`,没有内容。
- **崩溃时线上版本也没了**。Dokploy 的服务更新配置是 `start-first` 加 `FailureAction: rollback`,
  但每个版本的镜像标签都是 `<appName>:latest`,Swarm 回滚回去的还是新的坏镜像:旧容器被停掉,服务上只剩反复崩溃的新容器。
  所以 Ferry 在新版本启动即崩溃时,要自己把上一个版本部署回去(和健康检查失败时一样;切换镜像见“按版本切换镜像”)。构建失败时线上版本不受影响。
- **崩溃时读到的日志是几次启动混在一起的**。`application.readLogs` 返回所有任务的输出,每行带 Docker 的时间戳,顺序可能是乱的。
  按时间排序、只保留最后一次启动的输出后,通常只剩二三十行,第一屏就是报错。
- **`postgres.deploy` 只等 45 秒**。机器忙(多个应用同时构建)时新数据库启动更慢,接口返回 500
  (`did not converge within 45000ms`),但容器随后会正常运行。适配器在这种情况下继续等容器运行起来,不直接让发布失败。

## 按版本切换镜像(任务 5.3)

读 v0.31.3 的源码并实测:

- **不能让 Dokploy 直接“部署”一个本机镜像**:来源类型改成 `docker` 后 `application.deploy` 会先 `docker pull`,只在本机有的镜像拉不到。
  Dokploy 自带的回滚(`rollback`)要配镜像仓库。
- **`application.reload` 可以用**:它不构建、不拉取、不排构建队列,也不产生部署记录,只用 `<appName>:latest` 和现在的环境变量、
  资源上限更新 Swarm 服务。所以 Ferry 部署成功后打标签 `<appName>:ferry-<版本>`,回滚时先 `docker tag` 把 `latest` 指回去,再调 `reload`。
- **不要让服务直接用版本标签**。试过把 `dockerImage` 设成 `<appName>:ferry-v1` 再 `redeploy`,能切换;但下一次发布启动即崩溃时,
  Swarm 的 `FailureAction: rollback` 会真的换回 v1,起来一个新容器,Ferry 就把崩溃的新版本误判为部署成功。都用 `latest` 就没有这个问题。
- **Dokploy 默认每晚清理 Docker**(`settings.getWebServerSettings` 的 `enableDockerCleanup`,默认 `true`,23:50 执行),
  其中 `docker image prune --all` 会删掉所有没在运行的镜像。用 `settings.updateDockerCleanup` 关掉,当场生效。
  Ferry 自己清理时用 `--filter 'label!=ferry.app'` 留下应用镜像,标记写在模板的 Dockerfile 里。
- **旧镜像要用 `docker image rm --force` 删**:Swarm 会留着旧版本已退出的容器,不加就删不掉它们用过的镜像;还有容器在运行的镜像,加了也不会删。
- 用静态模板实测:切换约 20 到 30 秒,期间每 0.25 秒请求一次没有失败;基础镜像已被清掉、也拉不到时,重新构建会失败,切换仍然成功。


## 应用的持久目录(任务 5.11)

2026-12-28 在 v0.31.3 上实测:

- `mounts.create {type: "volume", volumeName, mountPath, serviceType: "application", serviceId}` 给应用挂一个命名卷,下次部署或 `application.reload` 时生效;
  `application.one` 的返回里有 `mounts`。重新部署、`application.reload`(切换镜像)后都还挂着。
- `application.delete` 删掉应用和挂载记录,**不删卷**。同名的卷再挂到新建的应用上,文件都在。
- Swarm 自动建的卷属主是 root,应用以 `node`(uid 1000)运行,写不进去。所以部署前由 Ferry 先建好卷、改好属主。
- Dokploy 的容器看不到卷的内容。要读写卷时,用 Dokploy 自己的镜像再起一个一次性容器(`--volumes-from` Dokploy 的容器,加上要读写的卷),
  那个镜像里有 `rsync`,本机也一定有这个镜像。起一次约 0.3 秒。
- Traefik 默认 60 秒内没收完一个请求就断开:限速 700 KB/s 传 50 MB,第 60 秒失败(499);入口加 `respondingTimeouts.readTimeout: 20m` 后 73 秒传完。安装脚本会加上。
- Dokploy 的“清理卷”执行的是 `docker volume prune --all --force`,没有容器在用的卷(下线、停用的应用)会被删掉。Dokploy 不会自动执行它。

备份用 `rsync --link-dest` 做快照:每份都是完整的目录,没变过的文件是指向上一份的硬链接。先备份数据库、后复制文件:
应用里的文件写入后不改、删除后过几天才清理,所以备份里的数据库记录的文件,快照里都有。

## 健康检查(任务 1.9)

Ferry 经统一入口(Traefik,本机是 `http://127.0.0.1:80`)访问应用的健康检查路径,请求头 `Host` 设为应用域名。
这样 Ferry 所在的机器不需要能解析应用域名,也顺带验证了域名路由。部署完成后的几秒内会返回 502,
所以在限定时间内(默认 90 秒)反复检查,任意一次返回 2xx 即为健康。

接入登录网关(任务 2.3)后,未登录的请求会被拦下,健康检查请求需要网关放行。

## 登录网关(任务 2.3)

- `settings.updateTraefikFile {path, traefikConfig}` 能写 `/etc/dokploy/traefik/dynamic/` 下的文件,Traefik 自动加载。
  Ferry 启动时用它写 `ferry-gateway.yml`(中间件链:删身份头 → forwardAuth 到 `/authz` → 删健康检查口令)。
- 域名有 `middlewares` 字段(`domain.create`、`domain.update`),Ferry 给每个应用的域名挂 `ferry-gateway@file`。
  `domain.update` 需要 `domainId` 和 `host`,Ferry 每次传完整的期望状态;实测更新后路由、端口都正常。
- forwardAuth 的实测行为:
  - `/authz` 返回非 2xx 时,状态码、`Location`、`Set-Cookie` 都原样交给浏览器,所以“跳登录、回调设 cookie”可行。
  - **`/authz` 返回的相对地址会按 `/authz` 自己的地址补全**(实测跳到了 `host.docker.internal:28080/...`),所以必须返回完整地址。
  - 客户端的原始请求头(包括 Cookie、`X-Forwarded-Uri`)都会转给 `/authz`。
  - `authResponseHeaders` 只覆盖 `/authz` 返回了的请求头;**下划线写法(`X_Ferry_User_Id`)不会被删也不会被覆盖**,
    会原样到达应用,有的框架会把它当成 `X-Ferry-User-Id`。`/authz` 看到这类请求头就整个拒绝。
  - 放在 forwardAuth 之后的 headers 中间件能删掉请求头,健康检查口令就是这样不让应用收到的。
- 本机 Docker Desktop 里的容器能通过 `host.docker.internal` 访问只监听 127.0.0.1 的 Ferry。

## 读取日志

- `deployment.readLogs?deploymentId=&tail=`:构建日志和一次性命令的输出。失败时把它交给 agent。
- `application.readLogs?applicationId=&tail=&since=&search=`:应用运行时的日志。

## 删除

**`project.remove` 只删除 Dokploy 里的记录,不会停止和删除项目下的应用、数据库容器。** 实测删除项目后,
应用仍在运行,通过域名仍能访问;数据库的数据卷、Traefik 的路由文件也都留着。而且记录没了之后,
就再也无法通过接口删除它们,只能手动 `docker service rm`、删数据卷、删 `/etc/dokploy` 下的文件。

所以 Ferry 下线应用时(任务 2.6)要按这个顺序:先删定时任务(`schedule.delete`),再 `application.delete`、
`postgres.remove`,最后才 `project.remove`。实测按这个顺序删除后,服务、路由文件、应用文件都清理干净了。

**下线(任务 2.6)**:`application.delete` 删除应用和它的域名路由,之后查询容器会报“找不到服务”;
`postgres.stop` 停止数据库(约 5 秒),状态变为 `idle`,容器消失,数据卷保留。之后 `postgres.start`(约 22 秒)
或 `postgres.deploy` 都能重新启动,数据还在。Ferry 重新发布时用 `postgres.deploy`。

**`postgres.remove` 不删除数据库的数据卷**(`<数据库 appName>-data`)。下线后要保留数据时这正好合适;
真正要删除数据时(管理员删除应用),需要另外删除这个数据卷,目前没有找到对应的接口。
Ferry 的做法(任务 2.12,实测有效):先 `postgres.stop`,再用 `dokploy-server` 类型的一次性任务在服务器上
`docker volume rm <数据库 appName>-data`(容器停下来之前删不掉,最多重试 60 秒)并删掉备份目录,最后才 `postgres.remove`。
这样中途失败时 Dokploy 里的记录还在,重试时还能查到数据卷的名字。查不到的资源接口返回 404,重试时当作已经删掉。

## 停止、启动和其他

- `application.stop` 后通过域名无法访问,`application.start` 后恢复,不需要重新构建(任务 1.4 的集成测试覆盖)。
- **构建失败时,线上正在运行的旧版本不受影响**,仍能正常访问。所以只有健康检查失败(新版本已经替换上线)时才需要回滚。
- `postgres.stop` 等接口存在,还没有实测。

## 适配器的实现(任务 1.4)

`apps/publisher/src/adapters/dokploy.ts`,集成测试 `pnpm test:dokploy`。实现时的约定:

- 创建前先按名称查找,找到就复用。Ferry 建的项目统一加 `ferry-` 前缀,不会误用别人手动建的同名项目。
- 对外以项目 ID 作为引用,需要环境 ID 时在适配器里用 `project.one` 查默认环境。
- 部署前先等这个应用正在进行的部署结束;上传后只跟踪新出现的那条部署记录;有总的超时时间。
- 调用失败时,报错信息只有接口名和状态码,响应内容只写服务端日志:响应里可能有连接串和密码,而报错信息会经发布单传给 agent。
- 域名的 `https` 和证书类型是构造参数,本机默认 `false` 和 `none`,企业环境部署时(任务 3.6)再按证书情况设置。

任务 1.5 补充的部分:

- **数据库**:按名称 `<应用名>-db` 查找或新建,用户名和库名都是 `app`,密码随机生成。连接串用 `postgres.one` 读回的
  账号来拼,所以复用已有数据库时也能拿到。`postgres.deploy` 会等数据库启动后才返回,实测约 50 秒。
- **一次性命令**:每次新建一个定时任务、手动触发、执行完删除。执行前先找这个应用上次留下的 `ferry-command-*` 任务
  (进程中途退出时会留下),等它执行完再删掉,避免两次迁移同时作用于一个数据库。
- **迁移前备份**:同样新建、触发、删除一个 `dokploy-server` 任务。拼进脚本的名称只允许字母、数字和 `._-`。
  失败时抛出不含细节的错误(细节写服务端日志),发布终止,不会在没有备份的情况下迁移。
  返回值是备份文件在服务器上的路径,记在发布单里。
- 备份成功后,同一个脚本里删掉这个数据库更早的备份,只保留最新 `backupKeep` 份(默认 5,任务 1.6)。
- 进程在备份、连网络或读退出容器日志途中退出时,可能留下 `ferry-backup-*` 或 `ferry-command-logs-*` 任务。实测 v0.31.3 的 `schedule.list?id=<任意非空值>&scheduleType=dokploy-server` 会忽略 `id`,按当前 API key 所在组织返回全部 `dokploy-server` 任务;`id` 必填,传空串 `id=` 会被当成未传而返回 400(含 `createdAt` 和最近 `deployments`),Ferry 在启动时与每小时后台巡检中自动等待执行完毕并回收这些孤儿任务。

## 本机环境的问题

- Docker 配置了镜像加速(daocloud),部分镜像拉不下来:`minio/minio` 返回 403,`quay.io/minio/minio` 返回 401。
  `node:22-alpine`、`postgres:16`、Dokploy 自己的镜像都正常。
- 本机通过 `http://<名称>.apps.localhost` 访问应用,curl 和浏览器都能直接解析到本机。

## 资源上限(任务 2.8)

- `application.update` 和 `postgres.update` 都有 `cpuLimit`、`memoryLimit`(以及 `cpuReservation`、`memoryReservation`),类型是字符串。
  Dokploy 原样交给 Docker:**CPU 是纳核**(`"1000000000"` 是 1 核),**内存是字节**。实测 `docker service inspect` 看到
  `{"NanoCPUs":1000000000,"MemoryBytes":536870912}`。
- 应用的上限在下次部署时生效,所以 Ferry 每次部署前都设一遍;数据库的上限在下次启动时生效(下线后重新发布)。
- 超出内存上限时,系统只杀掉容器里占内存最多的进程(实测应用的主进程还在,继续响应)。
  Docker 默认还允许再用同样大小的交换空间,所以实际能用到上限的大约两倍才被杀掉;Dokploy 没有提供设置交换空间的字段。
- CPU 上限只限速,不会杀进程:占满 CPU 的应用自己变慢,不影响别的应用。

## 读不到崩溃容器的日志(任务 2.7 发现)

`application.readLogs` 只返回**正在运行的容器**的输出(没有按容器读的参数)。首次发布时崩溃的新容器是唯一的容器,能读到;
但更新时旧版本还在运行(先启动新的再停旧的),读到的只有旧版本的 `listening on 3000`,新版本的崩溃信息丢了。
所以启动即崩溃时,Ferry 用 `dokploy-server` 类型的一次性任务在服务器上执行
`docker ps -a --filter "name=^<appName>\." --filter status=exited` 找到最近退出的容器,再 `docker logs --timestamps --tail N` 读它的输出;
任务日志里 Dokploy 自己加的行(不带时间戳)过滤掉。读不到时退回 `application.readLogs`。

## 网络隔离(任务 3.2)

**隔离前**:所有应用和它们的数据库都在 `dokploy-network` 里,和 Dokploy 自己的服务在一起。实测在一个应用的容器里
能连上 Dokploy 的接口(HTTP 401)、Dokploy 的数据库和 Redis、别的应用的数据库,还能直接连上别的应用的端口——
绕过登录网关,可以伪造访问者身份请求头。

**做法**:Dokploy 自带网络管理。`network.create {name, driver: "overlay", attachable: true}` 建一条记录,
应用和数据库用 `application.update` / `postgres.update` 设 `networkIds: [网络 ID]`、`detachDokployNetwork: true`,
重新部署后服务只接入这个网络。**`network.create` 当场就建出 Docker 网络**(记录里的 `dockerId` 一直是空的,别被它误导);
Docker 里已有同名网络时 `network.create` 返回 400(Docker 的 409),用 `network.import {names}` 把它导入成记录。
Ferry 给每个应用一个网络 `ferry-<应用名>`,应用和它的数据库都在里面。

- **Dokploy 不会把 Traefik 接入自定义网络**,接不上时健康检查失败、访问 502。Ferry 在**部署之前**(网络建好后)用
  `dokploy-server` 任务执行 `docker network connect ferry-<应用名> dokploy-traefik`:接不上就不部署,线上版本不受影响。
  先用 `docker.getConfig {containerId: "dokploy-traefik"}` 查 Traefik 已接入的网络,缺了才跑脚本。
- **不要建一个所有应用共用的“入口网络”**:共用的话应用之间又能直接互访。Traefik 接入每个应用自己的网络。
- **Traefik 的这些接入不记在 Dokploy 里**。重启容器(`settings.reloadTraefik`、`docker restart`)不会丢(实测);
  容器被重建(升级 Dokploy、在管理页面改 Traefik 设置)会丢。所以 Ferry 启动时和每分钟检查一次,
  把 Traefik 接回 Ferry 自己的应用的网络(按应用记录算名字,不按 `ferry-` 前缀,免得接进别人建的网络)。实测断开后 21 秒恢复。
- **已有的应用分两步挪**(隔离上线前建的应用,下次发布或回滚时):部署前先让数据库同时在 `dokploy-network` 和
  应用网络里(重启一次),线上的旧版本照样连得上;新版本跑起来以后,数据库才离开 `dokploy-network`(再重启一次)。
  构建失败时数据库留在两个网络里,旧版本不受影响(实测)。回滚不经过建库那一步,所以部署时由 Ferry 把数据库 ID 一起传进去。
  新建的数据库直接放进应用网络。
- **删除应用**时,在删掉应用和数据库之后先断开 Traefik,再 `network.remove`,Docker 网络几秒后消失。下线不删网络(数据库还在里面)。
- **Traefik 的管理接口**:Dokploy 默认 `api.insecure: true`,在 Traefik 容器的 8080 端口。Traefik 接入了每个应用的网络后,
  所有应用都能读到全部路由配置。在 `traefik.yml` 里改成 `insecure: false` 后重启 Traefik;Dokploy 读 Traefik 状态不依赖它(实测)。
  Ferry 启动时如果发现还开着,会在日志里提醒。

**怎样验证**:要按协议判断,不能只看 TCP 能不能连上。本机装了“虚拟 IP”模式的代理(Clash、Surge 一类)时,
容器里解析不到的名字会被代理解析成 198.18.0.x,任何 TCP 连接都会成功,看起来像“能连上”。
`pnpm test:dokploy` 在应用容器里检查:Dokploy 的接口没有回 HTTP 响应,Dokploy 的数据库没有回 Postgres 的 SSL 协商。

**经宿主机绕过(部署时要处理)**:Dokploy 的 3000 端口默认发布在宿主机所有网卡上。隔离后的应用仍能经
`host.docker.internal:3000`(Docker Desktop)或宿主机的局域网地址访问到 Dokploy 的接口(HTTP 401)。
本机 Docker Desktop 上 `host.docker.internal` 总是通向本机,堵不住;Linux 服务器上要:Dokploy 只发布在管理网段或本机地址,
并用防火墙(`DOCKER-USER` 链)禁止容器访问宿主机的 3000 端口和 Ferry 的数据库端口。Ferry 自己的地址需要对容器开放
(Traefik 要访问 `/authz`),它的接口都要先登录。写进生产部署文档(任务 3.6)。

**本机 Docker Desktop 的限制**:Traefik 接着 overlay 网络重启后(包括 `settings.reloadTraefik`),从 macOS 访问 80、443 就没有响应,
接入的网络越多越明显(`--gw-priority` 也没用)。用 `infra/dokploy/restart-traefik-local.sh`:断开 overlay 网络、重启、再接回去。
Linux 服务器上没有这个问题。

## 无人值守安装:用接口建管理员和 API key(2026-11-23 验证)

为“安装脚本自动装好 Dokploy”做的验证。在本机另起一套一次性的 Dokploy v0.31.3(独立网络、端口 3100、不挂 Docker socket,
不影响正在用的那套),只用 curl 完成了原来要在网页上做的两步:

1. **建第一个管理员**:`POST /api/auth/sign-up/email`,JSON `{"email","password","name","lastName"}`,要带 `origin` 请求头。
   返回 200 和登录 cookie;同时自动建好组织 “My Organization”,这个用户是 owner。之后 `/` 不再跳转 `/register`。
2. **生成 API key**:用上一步的 cookie 调 `POST /api/trpc/user.createApiKey`,
   body `{"json":{"name":"ferry","rateLimitEnabled":false,"metadata":{"organizationId":"<组织 ID>"}}}`。
   组织 ID 从 `GET /api/trpc/organization.all` 取。返回里的 `key` 只出现这一次。
   better-auth 自己的 `/api/auth/api-key/create` 是 404,要走 tRPC。

要注意的:

- **一定要传 `rateLimitEnabled: false`。** 不传时 key 默认开启限流:**每天 10 次**,第 11 次起返回 429,Ferry 很快就不能用。
  实测:默认的 key 只用了五六次就开始返回 429(计数方式没细查,可能不止按请求次数算),关掉限流的 key 连续 15 次都是 200。网页上生成的 key 是关着的(`rate_limit_enabled = f`)。
  自托管版会原样采用传入的限流参数,云版才强制限流。
- **第二次注册会被拒绝**:管理员建好后再调注册接口,返回 400 `Admin is already created`,不会多出账号。
- **安装后到注册之前有个空档**:这时谁先访问 3000 端口谁就能注册成为 owner。安装脚本应该在 Dokploy 启动后立刻调注册接口,
  而且这段时间 3000 端口不要对外开放(比网页手动注册更安全,网页注册要等人打开页面)。
- 生成的密码和 key 只写进 `.env`(`chmod 600`)和提示用户备份,不要打印到终端或日志里。

## 设置向导要用的三项验证(2026-11-24)

为[设置向导](setup-wizard.md) PR 1 做的验证,在本机 Dokploy v0.31.3、Traefik v3.7.16 上。

### 证书接口能用 API key 调用,但 Traefik 不会自动加载

- `POST /api/certificates.create`,`x-api-key` 鉴权,必填 `name`、`certificateData`(证书链 PEM)、`privateKey`、`organizationId`
  (从 `organization.all` 取);`serverId` 不传表示本机。返回 `certificateId` 和 `certificatePath`。
  **返回内容里带着私钥原文**,Ferry 不能把响应写进日志。
- Dokploy 写到 `/etc/dokploy/traefik/dynamic/certificates/<certificatePath>/`:`chain.crt`、`privkey.key`、`certificate.yml`
  (`tls.certificates` 指向前两个文件)。
- `certificates.update`(`certificateId` 加新的证书和私钥)原地覆盖这三个文件;`certificates.remove` 删除目录。另有 `certificates.all`、`certificates.one`。
- **新建或更新后,Traefik 不会自己加载。** 等了 30 秒仍然是 TRAEFIK DEFAULT CERT。原因:文件写在 `dynamic` 下新建的子目录里,
  Traefik 的文件监听只看得到 `dynamic` 这一层的变化。只要 `dynamic` 下任何一个顶层文件有写入,Traefik 就重新读整个目录,
  新证书几秒内生效(更新也一样)。所以 Ferry 每次新建或更新证书后,用 `settings.updateTraefikFile` 把自己的
  `ferry-gateway.yml` 原样重写一次来触发加载,不用重启 Traefik。
- 证书按 SNI 选择,和有没有路由无关:装上覆盖 `ferry.x` 和 `*.apps.x` 的证书后,这两个名字握手都拿到它。

### 兜底路由的优先级符合预期

用一次性容器挂上两条兜底路由(标签方式,和 compose 里一样):`PathPrefix(/) && !PathPrefix(/authz)`,优先级 1,
一条 `websecure` + `tls=true`、一条 `web` 不带 tls。另加一条文件方式的 `Host(sim.apps.localhost)` 路由模拟员工应用(Dokploy 给应用写的就是这种,不设优先级时按规则长度算)。

| 请求 | 结果 |
|---|---|
| `sim.apps.localhost`(http、https) | 到应用,兜底路由不抢 |
| 没有应用的 `nope.apps.localhost`(http、https) | 到兜底,带着原来的 Host |
| `http://127.0.0.1/setup`、`https://127.0.0.1/setup` | 到兜底 |
| `/authz`(http、https) | 404,兜底路由不接 |
| Dokploy 自己的 `dokploy.docker.localhost` | 照常 |
| `/.well-known/acme-challenge/*` | Traefik 内部路由优先级最高,不受影响 |

### `https://IP` 用 Traefik 默认证书

不带 SNI(用 IP 访问)握手拿到的是 `CN=TRAEFIK DEFAULT CERT`,带 `tls=true` 的兜底路由能接住,浏览器提示一次证书警告。
Dokploy 默认的 `traefik.yml` 在 `websecure` 上全局设了 `certResolver: letsencrypt`,没有域名的规则不会触发申请,不影响;安装命令照计划去掉它。

### 本机环境:Docker Desktop 重启后 /etc/dokploy 被清空

这次验证时发现 Docker Desktop 重启过,虚拟机里的 `/etc/dokploy` 被重新生成:应用的路由文件、`ferry-gateway.yml` 都没了,
`traefik.yml` 又回到 `api.insecure: true`,所有应用 404(`setup-local.sh` 开头已提示过)。恢复:重新运行 `infra/dokploy/setup-local.sh`,
启动 Ferry(会重写 `ferry-gateway.yml`),再把应用各重新发布一次让 Dokploy 写回路由文件。Linux 服务器上没有这个问题。

### https 域名在 Traefik 上的样子(2026-11-25,读 Dokploy v0.31.3 的 `utils/traefik/domain.js` 并实测)

- 域名 `https: true` 时 Dokploy 写两个路由:`web` 上的只挂 `redirect-to-https`(其他中间件都不挂),`websecure` 上的挂登录网关等中间件。
  所以 Ferry 经 80 端口做的健康检查和自检会先拿到 3xx:Ferry 看到跳到同一个域名的 https 时,改走 443 再请求一次(按域名发 SNI,不校验证书)。
- `certificateType: "none"` 时 `websecure` 路由不带 `tls`,靠入口上的 TLS 设置接住 TLS 连接,证书按 SNI 从已加载的证书里选(装的公司证书)。
  Dokploy 默认的 `traefik.yml` 在 `websecure` 入口上设了 `certResolver: letsencrypt`:实测 Traefik 会去给应用域名申请 Let's Encrypt 证书,
  内网申请不到,日志里报 `Unable to obtain ACME certificate`,不影响使用。安装命令(阶段 4)去掉这个 resolver 时要保留入口上的 `http.tls: {}`,
  否则 `websecure` 上的应用路由不再接 TLS 连接。
- 实测:`APPS_URL_SCHEME=https` 的隔离实例跑设置向导的自检,测试应用发布、健康检查、未登录跳转登录页、删除都通过。

