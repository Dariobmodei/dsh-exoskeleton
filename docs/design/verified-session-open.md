# 指定新会话并确认能接着聊

这次改动增加了一条明确要求新建、指定目标、验证结果的本机通道。原来的 `sessions/send` 和 Codex 壳 `exo_send` 保持原用途。新通道不会退回旧通道或离线收件箱。未将新接口加入手机远程白名单。

**部署边界**　包含核心、Codex 调用壳、供有原生能力的接收宿主使用的接入库和离线草稿工具。没有随包提供能操纵 GPT Work 原生账户、指定 Persistent 并发送的官方驱动。只有本机实际注册并验证接收能力，才允许报告就绪。草稿工具永远返回 `ready: false`。

## 调用者

- Codex 专用壳 0.4.0 增加 `exo_state`、`exo_open`、`exo_open_status`。原四个入口保留。通用 MCP 的四颗顶级原语不变。只读提示供宿主决策，不保证免除宿主弹窗。
- 首先确认用户指定的目标和使用范围。投递内容用明确的本地文件入口及必要的摘要，勿附凭据。用户指定的模型和模式必须严格对应宿主声明的标识。展示名不能替代标识。
- `POST /api/exoskeleton/sessions/open` 使用如下字段。示例为虚构标识。通过 Codex 工具调用时不要填写 `fromHost` 和 `accountScope`，壳会添加它们。调用前替换为实际项目目录和接收宿主声明的值。

```json
{
  "workspaceDir": "C:\\Projects\\Example",
  "targetHostId": "example",
  "fromHost": "codex",
  "accountScope": "current",
  "requestId": "project-023-handoff1",
  "model": "example-model",
  "sessionMode": "persistent",
  "title": "开发接班",
  "message": "请读当前目录的交接文档并回复第一条验收标准。"
}
```

- `POST /api/exoskeleton/sessions/open-status` 只保留以上七个定位字段，去掉标题、正文。工具名为 `exo_open_status`。查询不再调用创建，不发送正文或其摘要。若首次获得超时创建的确切编号，只在本机收据中固定该编号。原始账号标识、消息、回复和工作区路径不落入本功能的收据。
- `200 ready` 表示宿主报告窗口可见、输入可用、正文匹配且有首答。另需核对首答语义。`202 pending` 等待窗口或回复，`202 uncertain` 先核实先前结果。两者都不能换请求号自动新建。错误码 `400` 表示输入不合法，`403` 表示本机规则拦截，`404` 表示没有原请求，`409` 表示请求冲突或账号变化，`422` 表示模型模式不匹配，`503` 表示宿主或记录不可用。创建阶段超时无法证明没有执行。
- 本机收据基于来源宿主和请求号排他创建。不要在尚未确认结果时删除收据。进程恰好在保留编号与发起创建之间退出，可能产生无会话记录。优先查原请求并人工核实，避免创建第二份。v1 以避免重复为先，不承诺所有故障下必定创建一次。

## 接收宿主

以现有 `shells/core-bridge.mjs` 注册单项 `{id:"session.open",mode:"rpc",endpoint:"http://127.0.0.1:<端口>/<本机路径>"}`。仅在宿主已实现原生接口、有明确的当前账号、同意接入且具备本机访问控制时才注册。只具备网页跳转、草稿、消息排队或模型调用时不注册。清单中的 `supportsVerifiedOpen` 是能力声明，具体模型和模式须实时预检。桌面中枢的本机访问检查和费用、分享规则继续生效。

`shells/session-open-receiver.mjs` 导出 `createOpenReceiver({hostId, describe, createOnce, inspect})`。把返回的函数接到宿主自己的本机 JSON POST 处理器。不得将未经授权的网络请求转入此处理器。下面三项必须由真实宿主实现。

| 原生函数 | 入参和返回值 | 必须满足 |
|---|---|---|
| `describe()` | 返回 `{accountRef,profiles:[{model,sessionMode,extraCost,externalShare}]}` | 账号标识为不含个人信息的稳定本地代号。禁止把令牌当作标识。仅列真实可选组合，费用与分享边界取自实际配置 |
| `createOnce(input)` | 收到来源、请求号、账号代号、工作区、模型、模式、标题和正文，返回 `{sessionId}` | 在原生创建时再次核对账号和目标，在宿主端原子去重。只发起一次，快速返回，耗时工作留给状态查询 |
| `inspect({fromHost,requestId,accountRef})` | 从真实会话取得实际的来源、请求号、账号代号、工作区、模型、模式、会话号和 `created, firstUserMessage, firstReply, nativeVisible, inputReady` | 不得从期望值拼出观察值。输入框能继续发送才允许设置 `inputReady`。返回首条用户消息的原始文本，由接入库计算摘要，禁止仅用文件名判定已读 |

回环协议版本为 `exo.session.open.v1`，依次调用 `describe`、`create` 与 `status`。预检不带项目和正文。核心对照回读值，不采信创建请求的即时成功提示。每次回环调用上限为 3.6 秒。超时后按原请求查询，不自动重复建窗。所有信任建立在真实、受信任的宿主实现之上，宿主回报不能替代独立实屏验收。

## 可单独使用的 Windows 草稿入口

在仓库根目录运行以下命令生成本地快捷方式。首条提示只放短说明。操作不会打开窗口、发送消息或更改模型。

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
'请读交接文档，说明下一步。' | node .\shells\codex\draft-link.mjs (Get-Location).Path Continue.url
```

[官方桌面链接](https://learn.chatgpt.com/docs/reference/commands)可指定本地工作区和输入框文字。打开后按[模式说明](https://learn.chatgpt.com/docs/long-running-work?surface=app)核对当前账号、模型和 Persistent，再发送。快捷方式可解码，避免放入私密内容。这条路径按“已备草稿”验收。

## 开发验证

```powershell
node --test shells/codex/test.mjs shells/codex/open.test.mjs shells/codex/draft-link.test.mjs daemon/session-open.test.mjs shells/session-open-receiver.test.mjs
node node_modules/vitest/vitest.mjs run --configLoader native --no-file-parallelism daemon/docs-agent-anti-drift.test.ts daemon/session-relay.test.ts daemon/agent-manifest.test.ts daemon/session-open.test.mjs shells/codex/open.test.mjs shells/codex/draft-link.test.mjs shells/session-open-receiver.test.mjs
```

在真实环境另测当前账号、切换账号、错模型、无模式、输入框锁定、重复请求、断线、首答内容和返回原生会话。不要把模拟接收器注册到真实用户环境。
