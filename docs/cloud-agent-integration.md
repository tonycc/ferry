# 云端 agent 接入 Ferry

给云端 agent(如 dsh-work)的开发者,以及要添加它的平台管理员。云端 agent 的服务端代表员工调用 Ferry,
代码在它的执行容器里编写和打包。在员工电脑上运行的 agent(Codex、WorkBuddy、Claude Code)看 [agent-onboarding.md](agent-onboarding.md)。

下文的 `<Ferry>` 是浏览器打开 Ferry 的地址,如 `https://ferry.example.com`。

## 分工

| 在哪里 | 做什么 | 要能访问 |
| --- | --- | --- |
| 员工的浏览器 | 登录 Ferry、点“允许”、处理确认链接 | `<Ferry>` |
| 云端 agent 的服务端 | 授权、保管令牌、调用 `<Ferry>/mcp` | `<Ferry>` |
| 执行容器 | 写代码、打包,用一次性地址上传和下载代码包 | 上传、下载地址(默认也在 `<Ferry>` 下) |

**令牌只放在服务端。** MCP 由服务端调用,把工具的返回结果交给模型。容器只需要 `uploadUrl` 和 `downloadUrl`,
它们自带一次性凭据,不用再带令牌。不要把令牌放进容器的环境变量、文件、命令行或日志,也不要放进给模型的内容。

## 准备

1. **Ferry 版本**:要包含两步确认(3.13)、Agent 接入页(3.14)和云端 agent 的使用说明(3.15)。
2. **网络**:服务端和执行容器都能访问 `<Ferry>`。在两边各执行一次,应返回 `{"ok":true}`:

   ```bash
   curl -sS <Ferry>/healthz
   ```

   Ferry 用企业内部 CA 的证书时,服务端和容器都要信任这个 CA,不要关闭证书校验。
3. **容器里的工具**:要有 `curl`、`zip`、`unzip`;最好有 Node.js 22 以上,发布前能先检查类型错误。
4. **回调地址**:平台管理员在 Ferry 控制台“系统配置 → Agent 接入”里添加名称和回调地址,如 `https://dsh.example.com/oauth/ferry/callback`。
   - 全公司共用一个,不要每个员工一个。测试和生产环境的地址不同时,分别添加,名称也要不同。
   - 必须是 https 域名,完整匹配:协议、域名、端口、路径、查询参数都要一致。不支持通配符和 IPv6。
   - 名称就是员工在授权页、个人令牌页、确认单和审计日志里看到的名称;agent 自己报的 `client_name` 不显示。

### 容器访问 Ferry 的地址不同时

默认情况下上传、下载地址用的是 `<Ferry>`。优先让容器能直接访问它,不用改 Ferry 的配置。

做不到时,在 Ferry 的 `.env` 里设 `AGENT_URL`。**它对所有 agent 生效**:员工电脑上的 Codex、WorkBuddy 拿到的上传地址也会变成它。
所以这个地址必须容器和员工电脑都能访问,不能填只有容器能访问的内网地址。它的域名要解析到 Ferry,用 https 时证书要包含这个域名。

## 授权

流程是 MCP 规范里的 OAuth 2.1:授权码 + PKCE,公开客户端,没有 `client_secret`。可以用 MCP 官方 SDK 的客户端,自己实现令牌的存取。

### 1. 找到接口

不带令牌请求 `<Ferry>/mcp`,返回 401,响应头 `WWW-Authenticate` 里有元数据地址。也可以直接读:

```bash
curl -sS <Ferry>/.well-known/oauth-authorization-server
```

里面有 `authorization_endpoint`、`token_endpoint`、`registration_endpoint`。不要写死这些地址。

### 2. 注册一次客户端

整个服务注册一次,把 `client_id` 存下来,所有员工共用:

```bash
curl -sS <Ferry>/oauth/register -H 'content-type: application/json' \
  -d '{"client_name":"dsh-work","redirect_uris":["https://dsh.example.com/oauth/ferry/callback"]}'
```

换了回调地址要重新注册。续期时的 `client_id` 必须和授权时的一样。

### 3. 把员工带到授权页

员工点“连接 Ferry”时,服务端为这次授权生成新的 `code_verifier` 和 `state`,连同当前登录的员工一起存下来(几分钟过期,只能用一次),
然后让浏览器打开 `authorization_endpoint`,参数如下:

| 参数 | 值 |
| --- | --- |
| `response_type` | `code` |
| `client_id` | 第 2 步的 |
| `redirect_uri` | 添加到 Ferry 的回调地址 |
| `code_challenge` | `code_verifier` 的 SHA-256,base64url 编码,不带 `=` |
| `code_challenge_method` | `S256` |
| `state` | 随机值,至少 128 位 |

要在当前页或新窗口打开。Ferry 的页面禁止嵌入,放在 iframe 里打不开。

### 4. 处理回调

回调地址收到 `code` 和 `state`(员工点“取消”时是 `error=access_denied`)。按顺序做:

1. 核对 `state`:存在、没过期、没用过,并且**这个浏览器里登录的员工就是当初发起授权的那个人**。
   不核对的话,有人把自己的授权链接发给同事,同事点了“允许”,同事的 Ferry 权限就会绑到他的账号上。
2. 在服务端用 `code` 换令牌。授权码 1 分钟内有效,只能用一次:

   ```bash
   curl -sS <token_endpoint> -d grant_type=authorization_code -d client_id=<client_id> \
     --data-urlencode redirect_uri=<回调地址> -d code=<code> -d code_verifier=<code_verifier>
   ```

3. 存好令牌后,用它请求 `<Ferry>/api/me`,返回 Ferry 里的 `id` 和 `name`。在页面上显示“已连接 Ferry:张三”,让员工看出有没有授权错账号。
   两边有可靠的共同标识时,不一致就丢掉令牌并报错。
4. 返回一个结果页。**不要马上再跳到别的域名**:Ferry 授权页的安全策略只放行回调地址自己的来源(协议、域名、端口),
   Chrome 会连后续的跳转一起拦。跳到同一来源的页面没问题;要回到别的域名时,在结果页上放一个链接给员工点。

### 5. 保管和续期

- 返回里有 `access_token`(`expires_in` 是有效秒数,现在是 1 小时)和 `refresh_token`(30 天)。按员工分开,加密存在服务端。
- 快过期时续期:`grant_type=refresh_token`,带上 `refresh_token` 和 `client_id`。
- **每次续期都会换一个新的刷新令牌**,要先存好新的一对再使用。旧的在 30 秒后再用会被当作泄露,整条授权作废。
- 同一员工的续期要排队:服务端有多个实例时用数据库或 Redis 加锁,拿到锁后先看是不是已经有人续好了。
  保存重新授权得到的令牌时也要拿同一把锁。
- 同一员工在同一个回调地址上只保留最近一次授权,重新授权后旧的令牌失效。

| 情况 | 处理 |
| --- | --- |
| `/mcp` 返回 401 | 续期一次再重试;仍是 401 就请员工重新连接 |
| 续期返回 `invalid_grant` | 存着的还是这次续期用的刷新令牌时,删掉并请员工重新连接;已经换成别的了(他刚重新授权),就用新的,不要删。原因可能是他在 Ferry 里作废了、已离职、30 天没用,或管理员删除了回调地址 |
| 续期时网络出错或返回 5xx | 保留令牌,稍后重试。30 秒内可以再用旧的刷新令牌 |
| 员工在云端 agent 里断开连接 | 删掉令牌,并提示他到 `<Ferry>/console/tokens` 作废这条授权 |

## 调用 MCP

- 地址是 `<Ferry>/mcp`,类型是 Streamable HTTP,无状态,每个请求都带 `Authorization: Bearer <access_token>`。
  用发起这次对话的员工的令牌,不要串用。
- 连接时返回的 `instructions` 是给模型的使用说明,**要完整放进模型的提示词**,不要截断,也不要自己另存一份:Ferry 升级时会改它。
  流程、打包方法、失败后怎么修、哪些操作要确认都在里面,也写了在云端容器里的做法。
- 在系统提示里告诉模型:代码和命令运行在云端容器里,不在用户电脑上。使用说明按这一点决定怎么做。
- 上传地址默认 15 分钟过期,下载地址 10 分钟过期,都只能用一次。代码包默认不超过 25 MB。
- 一次发布一般要一到三分钟,模型会每隔几秒查一次进度。一轮对话的时长和工具调用次数上限要够用。

### 确认链接

下线、回滚、扩大可见范围时,工具只返回 `confirmUrl`,员工本人在 Ferry 网页上确认后才执行。

第一次上线不用等确认:应用直接上线,先只有本人能打开(他的上级也能)。`app.yaml` 里写的是本部门或全公司时,
上线成功后 `get_publish_status` 的 `confirmation` 里有 `confirmUrl`,员工确认后可见范围才扩大。

- 把链接原样显示给员工,在新窗口打开。放在 iframe 里打不开。
- 服务端、容器和 agent 的浏览器工具都不要打开它,更不要代替员工点确认。
- 链接 10 分钟内有效,只能用一次。员工处理后回到对话里说一声,模型用 `get_confirmation` 查结果;Ferry 不会主动通知。

## 实测清单

在云端 agent 的项目里做。先用测试环境的 Ferry;用生产环境时要用专门的测试应用名。

**授权**

- [ ] 管理员添加回调地址后,不重启 Ferry 就能授权。授权页显示管理员填的名称和回调域名。
- [ ] 点“允许”后,在 Chrome 里能回到云端 agent,页面显示的 Ferry 姓名正确。
- [ ] 点“取消”后有明确的提示,可以重新发起。
- [ ] 员工 A 发起的授权链接由员工 B 打开并点“允许”,回调被拒绝,B 的授权没有绑到 A 上。
- [ ] 两个员工分别授权后,各自只看得到自己的应用。
- [ ] 访问令牌过期后自动续期,员工无感;同时发起多个请求时授权没有作废。
- [ ] 员工在 Ferry 作废授权后,云端 agent 提示重新连接。

**发布**

- [ ] 新做一个带数据库的应用,全公司可见。上线后先只有本人能打开,收到确认链接,确认后同事能打开。
- [ ] 清空容器、换一个新会话,让 agent 改这个应用:它先用 `download_app` 取回代码,改完再发布,原来的数据还在。
- [ ] 让 agent 给已上线的应用加一个功能,并把端口写死(不读 `PORT`,也不用模板的默认端口)。类型检查发现不了,发布时健康检查失败,线上仍是旧版本。
      agent 读错误后在原来的代码上修好,再发布成功,新功能还在。
- [ ] 回滚:确认前没有变化,确认后回到上一个版本。
- [ ] 下线:先拒绝一次,应用照常能打开;再发起并确认,访问地址失效。

**安全**

- [ ] 在执行容器的环境变量、文件、进程参数和日志里搜索 `fra_`、`frr_`,都没有。对话记录和给模型的内容里也没有。
- [ ] agent 没有自己打开确认链接。
- [ ] 管理员删除回调地址后,云端 agent 的令牌立即失效,员工本机 agent 的授权不受影响。重新添加后要重新授权。

**员工电脑上的 agent 回归**

- [ ] Codex、WorkBuddy 各发布一次、下线一次,下线要先确认。设了 `AGENT_URL` 时尤其要测上传。

没通过的项,记下时间、应用名、`releaseId` 或 `confirmationId`、Ferry 返回的错误原文,不要附上令牌或授权码。
