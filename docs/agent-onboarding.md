# 让 agent 接入 Ferry

员工用自己的 AI agent(Claude Code、Antigravity 或其他支持 MCP 的 agent)做应用,由 agent 通过 Ferry 发布到公司服务器。
云端 agent(如 dsh-work)的开发者看 [云端 agent 接入 Ferry](cloud-agent-integration.md)。
接入只需要做一次,有两种方式:

- **浏览器授权**:agent 的配置里只写 Ferry 的地址,第一次连接时在打开的网页上登录、点“允许”,不用手动填令牌。
  Claude Code、WorkBuddy 用这种方式;其他支持 MCP 浏览器授权(OAuth)的 agent 也可以。
- **个人令牌**:在 Ferry 网页上领一个令牌,填进 agent 的配置。Antigravity、Codex 用这种方式;
  浏览器授权连不上时也用它。

## 前提

agent 要能在你的电脑上读写文件、执行命令(打 zip 包、用 curl 上传)。Claude Code 可以;
其他 agent 如果只能聊天、不能执行命令,目前无法上传代码包(见任务计划 P6)。

不管用哪个 agent,它请你允许运行 `env`、`printenv` 这类列出环境变量的命令,或者读 `.env` 文件时,**选拒绝**:
里面可能有你的其他密钥,做 Ferry 的应用用不到。

## 第一步:领取个人令牌

用浏览器授权的(Claude Code、WorkBuddy)跳过这一步,直接看第二步。

1. 浏览器打开 Ferry 控制台的“个人令牌”页面 `<Ferry 地址>/console/tokens`,用手机号和密码登录(第一次用平台管理员给你的初始密码,登录后要改成自己的密码)。
2. 填一个名称(如“我的笔记本上的 Claude Code”),点“生成令牌”。
3. 页面会显示令牌和填好令牌的配置。**令牌只显示这一次**,请马上按第二步配好。

令牌等同于你本人:不要发给别人,不要提交到代码仓库。不用了或怀疑泄露了,在同一个页面点“作废”,再生成新的。
离职后令牌自动失效。

## 第二步:配置 agent

**Claude Code**(浏览器授权):复制“个人令牌”页 Claude Code 标签下的命令到终端运行,形如:

```bash
claude mcp add --transport http --scope user ferry <Ferry 地址>/mcp
mkdir -p ~/.claude && (grep -qsF '通过 ferry MCP 发布' ~/.claude/CLAUDE.md || printf '\n%s\n' '给公司做的内部应用,一律通过 ferry MCP 发布到公司服务器,不要用其他托管平台。' >> ~/.claude/CLAUDE.md)
```

第二行把第三步的规则写进 `~/.claude/CLAUDE.md`(已经写过就跳过,原有内容不动)。

然后打开 Claude Code,输入 `/mcp`,选 `ferry`,按提示授权:浏览器会打开 Ferry 的授权页,用手机号和密码登录
(第一次用平台管理员给你的初始密码,登录后要改成自己的密码),确认页面上写的是你本人,点“允许”。
回到 Claude Code,`ferry` 显示已连接即可。

授权后,“个人令牌”页的列表里会多一条“Claude Code(浏览器授权)”,和手动生成的令牌一样可以作废,离职后自动失效。
在另一台电脑上、或者清掉配置后重新授权时,之前那一条会自动作废。
授权页不是你刚刚在 Claude Code 里发起的,点“取消”。

浏览器授权连不上时,改用个人令牌:按第一步领一个令牌,在页面上把 Claude Code 标签切到“个人令牌”,
复制命令运行(命令末尾多了 `--header "Authorization: Bearer <令牌>"`)。

**Antigravity**(Gemini 应用里的 `agy` 命令行):在终端运行

```bash
agy mcp add --header "Authorization: Bearer <令牌>" ferry <Ferry 地址>/mcp
mkdir -p ~/.gemini && (grep -qsF '通过 ferry MCP 发布' ~/.gemini/GEMINI.md || printf '\n%s\n' '给公司做的内部应用,一律通过 ferry MCP 发布到公司服务器,不要用其他托管平台。' >> ~/.gemini/GEMINI.md)
```

第二行把第三步的规则写进 `~/.gemini/GEMINI.md`。

运行 `agy mcp list`,看到 `ferry` 显示 enabled 即可。这个配置对所有目录都生效。
在 Antigravity 里第一次用 Ferry 的工具、执行打包和上传命令时,它会请你允许,允许即可。

**Codex**(OpenAI 的 Codex 命令行、桌面版和编辑器插件共用一份配置):用文本编辑器打开 `~/.codex/config.toml`
(没有就新建),在末尾加上下面三行。文件里已经有 `[mcp_servers.ferry]` 这一段(比如以前配过、现在换了新令牌)时,
把原来那一段替换掉,不要再加一段:同名的段落出现两次,Codex 会读不了整个配置文件。

```toml
[mcp_servers.ferry]
url = "<Ferry 地址>/mcp"
http_headers = { "Authorization" = "Bearer <令牌>" }
```

保存后重开 Codex,运行 `codex mcp list`(或在 Codex 里输入 `/mcp`),看到 `ferry` 即可。这个配置对所有目录都生效。
看不到 `ferry` 时,先把 Codex 升级到最新版再试。

**WorkBuddy**(腾讯 WorkBuddy 桌面版,浏览器授权):用文本编辑器打开 `~/.workbuddy/mcp.json`(没有就新建),
在 `mcpServers` 里加上 `ferry` 这一项(文件里已有其他服务的,和它们并列,别删掉原来的):

```json
{
  "mcpServers": {
    "ferry": {
      "type": "http",
      "url": "<Ferry 地址>/mcp"
    }
  }
}
```

保存后重开 WorkBuddy,在它的 MCP 设置里找到 `ferry`,点授权按钮:浏览器会打开 Ferry 的授权页,
用手机号和密码登录(第一次用初始密码,登录后要改成自己的密码),确认页面上写的是你本人,点“允许”。
回到 WorkBuddy,`ferry` 显示已连接即可。第一次用 Ferry 的工具时它会请你允许,允许即可。

授权后“个人令牌”页的列表里会多一条“WorkBuddy Connector(浏览器授权)”,作废、离职失效、重新授权时的处理和 Claude Code 一样。

浏览器授权连不上时,改用个人令牌:按第一步领一个令牌,在页面上把 WorkBuddy 标签切到“个人令牌”,
复制的片段里多了 `"headers": { "Authorization": "Bearer <令牌>" }`。

**其他 agent**:添加一个 HTTP(Streamable HTTP)类型的 MCP 服务,地址是 `<Ferry 地址>/mcp`。
agent 支持 MCP 浏览器授权(OAuth)时,配置里只写地址,第一次连接时按提示在网页上登录、点“允许”:

```json
{
  "mcpServers": {
    "ferry": {
      "type": "http",
      "url": "<Ferry 地址>/mcp"
    }
  }
}
```

不支持或连不上时,加上请求头 `Authorization: Bearer <令牌>`(令牌见第一步)。页面上“通用 MCP (JSON)”标签切到“个人令牌”,给出的就是这份配置:

```json
{
  "mcpServers": {
    "ferry": {
      "type": "http",
      "url": "<Ferry 地址>/mcp",
      "headers": { "Authorization": "Bearer <令牌>" }
    }
  }
}
```

配置只对新开的会话生效:已经开着的 agent 要退出重开。

## 第三步:让 agent 默认用 Ferry 发布

agent 连上 Ferry 后就知道怎么用它。但你没提“发布”或“公司服务器”时(比如只说“做个网站”),
它可能按习惯推荐 Vercel 之类的外部平台。所以要在 agent 的全局说明文件里加一句:

> 给公司做的内部应用,一律通过 ferry MCP 发布到公司服务器,不要用其他托管平台。

大多数情况下不用手动加:

- Claude Code、Antigravity:第二步复制的命令已经顺带写好了。
- Codex:控制台“个人令牌”页的 Codex 标签下有第二条命令,在终端运行即可写进 `~/.codex/AGENTS.md`。
- 漏了这一步(比如用的是以前复制的旧命令):agent 第一次帮你做 Ferry 的事时会发现没有这句,问你要不要加,同意即可。

上面的命令用于 macOS、Linux 的终端;Windows 或其他 agent 请手动加到下表的文件里,或者等 agent 来问。

| agent | 全局说明文件 |
| --- | --- |
| Claude Code | `~/.claude/CLAUDE.md` |
| Codex | `~/.codex/AGENTS.md` |
| Antigravity | `~/.gemini/GEMINI.md` |
| WorkBuddy | 在它的记忆或规则设置里加 |

## 第四步:用起来

直接用自然语言告诉 agent 要做什么,例如:

> 帮我做一个报销登记的小应用,能填报销人、金额、事由,本部门的同事可以看到。做好后发布。

agent 连上 Ferry 时会收到一份使用说明(何时向你确认、如何打包上传、发布失败后怎么修),
并能取到应用模板,不需要你提供其他资料。发布前它会请你确认应用名和谁能看到;
选了本部门或全公司时,应用第一次上线先只有你自己能打开,agent 会发来一个确认链接,你确认后同事才能访问;
发布失败时它会读日志自己修复,修不好会告诉你原因。

下面这些说法 agent 都会理解成要用 Ferry,不用特意提 Ferry:

| 想做的事 | 可以这样说 |
| --- | --- |
| 新做应用 | “做个登记表/报名表/看板/台账给同事用”“部门要个网页填数据” |
| 发布 | “发布”“上线”“部署到公司服务器”“给我个链接让同事打开” |
| 查应用 | “我有哪些应用?”“xxx 的地址是多少?” |
| 排查问题 | “xxx 打不开了”“xxx 报错了” —— agent 会先看线上日志 |
| 改谁能看 | “xxx 改成全公司都能看”“xxx 只给本部门看” —— 扩大范围要你确认 |
| 回滚 | “把 xxx 回到上一个版本” —— 只恢复代码,不恢复数据;要你确认 |
| 下线 | “把 xxx 下线” —— 访问地址立即失效,数据保留,重新发布即可恢复;要你确认 |

“要你确认”的操作,agent 只能发起:它会发来一个 Ferry 的链接,你在浏览器里打开、登录,看清楚要做什么,再点确认或拒绝。
链接 10 分钟内有效,只能用一次,过期了让 agent 重新发起。处理完告诉 agent 一声,它会去查结果。
请自己点,不要让 agent 代点。在 Ferry 控制台上自己下线、回滚、改可见范围时不用这一步。

只说“做个网站”这类不明确的话时,agent 不一定会想到 Ferry。想让它直接用 Ferry,说一句“用 Ferry 发布”最稳妥。

## 给维护者

- 浏览器授权是 MCP 规范里的 OAuth 2.1(授权码 + PKCE),在 [apps/publisher/src/api/oauth-routes.ts](../apps/publisher/src/api/oauth-routes.ts)。
  `/mcp` 没带令牌时返回 401 和 `WWW-Authenticate`,agent 据此找到元数据、自己注册、打开授权页;换到的令牌就是个人令牌。
  回调地址只接受本机(`127.0.0.1`、`localhost`),以及平台管理员在控制台“Agent 接入”页添加的云端 agent 的 https 地址
  (完整匹配,包括端口;规则在 [callbacks.ts](../apps/publisher/src/auth/callbacks.ts))。云端 agent 在各处显示管理员填的名称;
  从名单里删除后,用这个地址的授权立即作废。云端 agent 怎么接入、怎么验收见 [cloud-agent-integration.md](cloud-agent-integration.md)。已验证:WorkBuddy 5.12(在 MCP 设置里点授权按钮发起,不会自动打开浏览器)、
  MCP 官方 SDK 的客户端。已知 Antigravity(`agy`)不支持:配置里没有令牌时它直接忽略这个服务。
  换令牌的响应要带 `expires_in`:WorkBuddy 缺省按 0 计算,不带就当作令牌立刻过期。
- 每次浏览器授权在个人令牌页上是一行;agent 拿到的是访问令牌(1 小时)和刷新令牌(30 天,每次续期换新的),
  都只存哈希,和授权码一起放在 `oauth_tokens`、`oauth_codes` 两张表里。agent 到期前自己续期,员工无感;
  连续 30 天没用才要重新授权。已经换过的刷新令牌在 30 秒宽限期内再被用(响应丢了重试、两个进程同时续期)照常续期,
  超过宽限期再被用当作泄露,整条授权作废。续期必须带 `client_id`。

- 两步确认(任务 3.13):带令牌的请求(MCP 和 REST 都一样)下线、回滚、扩大可见范围时只生成确认单,REST 返回 202;
  负责人在 `/console/confirmations/<ID>` 上确认后执行。判断在 [service.ts](../apps/publisher/src/service.ts),
  确认单的数据和作废条件在 [confirmation.ts](../apps/publisher/src/workflow/confirmation.ts)。
  能操作员工浏览器的本机 agent 可以在已登录的页面上自己点确认,这一点挡不住,只在使用说明里禁止。
  平台管理员的停用、恢复、彻底删除接口不认令牌。
- agent 收到的使用说明是 [apps/publisher/src/mcp/agent-guide.md](../apps/publisher/src/mcp/agent-guide.md),
  作为 MCP 的 `instructions` 在连接时发出。改流程时同步改它。
- 模板来自 [packages/templates](../packages/templates),agent 通过 `list_templates` 和 `get_template` 取用,
  每个模板的 README.md 第一段是给 agent 看的简介。
- 验收方法:在一个空目录里用 `claude -p --strict-mcp-config --mcp-config <配置>` 让 Claude Code 只连 Ferry,
  不给它看 Ferry 的仓库,看它能否独立完成新建、发布和修复。
