# 蓝图、沙盒与工单端到端活教具（`BLUEPRINT_KIT.md`）

本教具面向任意已接入外骨骼独立中枢的 AI 助手（Antigravity、Codex、Claude Code、Cursor、DSH 或自研薄壳），提供一套可直接照抄运行的端到端流程，覆盖**发现中枢 → 多工作区隔离 → 写总纲与章节 → 登记与切换 HTML 沙盒 → 草稿与批注 → 回读校验 → 历史回看与项目直达 URL → 退出注销**。

> **多工作区铁律**：每次面向具体项目读写蓝图、沙盒预览、工单或时间线时，都应显式传入该项目的真实目录绝对路径 `workspaceDir`。
> - 显式传入不存在的目录、无效路径或插件安装目录时，中枢会直接返回错误，不会静默回退到其他工作区。
> - 当 `sessionId` 已绑定工作区 A 而调用方显式传入工作区 B 时，中枢会返回冲突错误（HTTP `409`），不会串写。
> - 响应文本与结构化字段均会回传实际命中的 `workspaceDir`，可供调用方即时核对。

---

## 1. 发现运行中枢并注册中立薄壳

1. 读取 `~/.exoskeleton/runtime.json`（测试场景请设独立环境变量 `EXOSKELETON_HOME`）获取 `origin` 与 `apiBase`，并探活 `GET <origin>/health`（确认 HTTP 200 且 `ok === true`）。
2. 如需以代码接入，直接使用宿主中立的通用薄壳桥 `shells/core-bridge.mjs`（默认 `capabilities: []`，不虚报任何宿主私有权限）：

```js
import { createExoskeletonShellBridge } from "./shells/core-bridge.mjs";

const bridge = createExoskeletonShellBridge({
  hostId: "your-host-id",
  hostName: "你的 AI 客户端名称",
  workspaceDir: "C:/path/to/your-project",
  // 只申报真实支持的能力，默认空数组 []
  capabilities: [],
});

const reg = await bridge.register();
// reg.discovery 包含 apiBase / uiUrl / workspaceUrlTemplate / coreTools / hints
```

无原生侧栏的客户端，直接用浏览器打开带项目参数的直达链接即可查看蓝图树、沙盒预览、工单看板与撤销记录：

```text
<origin>/?workspaceDir=<URL编码的项目绝对路径>&panel=preview
```

---

## 2. 写入蓝图总纲与两个章节（`wb_plan`）

以下示例同时支持 **HTTP `POST <apiBase>/tool`** 与 **MCP `exo_organ(op="call", organId="wb_plan")`**（`args` 字段同时向下兼容 `payload`）。

### 2.1 写总纲与红线（`action="overview"`）

```json
POST <apiBase>/tool
{
  "name": "wb_plan",
  "workspaceDir": "C:\\path\\to\\project-b",
  "actor": "your-host-id",
  "args": {
    "action": "overview",
    "title": "项目 B 协作蓝图",
    "overview": "面向多软件协同的独立工作区蓝图与沙盒验证。",
    "principles": [
      "所有读写必须显式绑定 workspaceDir",
      "改文件前留底，随时可无损撤回"
    ]
  }
}
```

MCP 等价调用：

```json
{
  "tool": "exo_organ",
  "arguments": {
    "op": "call",
    "organId": "wb_plan",
    "workspaceDir": "C:\\path\\to\\project-b",
    "args": {
      "action": "overview",
      "title": "项目 B 协作蓝图",
      "overview": "面向多软件协同的独立工作区蓝图与沙盒验证。",
      "principles": ["所有读写必须显式绑定 workspaceDir"]
    }
  }
}
```

### 2.2 写入两节正式章节（`action="commit"`）

```json
POST <apiBase>/tool
{
  "name": "wb_plan",
  "workspaceDir": "C:\\path\\to\\project-b",
  "actor": "your-host-id",
  "args": {
    "action": "commit",
    "whyChanged": "建立第一章主架构",
    "node": {
      "id": "sec-arch",
      "title": "核心路由与隔离",
      "summary": "所有 HTTP 与 MCP 入口共用统一的多工作区解析与冲突校验。"
    }
  }
}
```

```json
POST <apiBase>/tool
{
  "name": "wb_plan",
  "workspaceDir": "C:\\path\\to\\project-b",
  "actor": "your-host-id",
  "args": {
    "action": "commit",
    "whyChanged": "建立第二章子节并挂载在第一章下",
    "node": {
      "id": "sec-preview",
      "parentId": "sec-arch",
      "title": "沙盒原型与验收",
      "summary": "支持多版本 HTML/Markdown/图集/表格预览及按章节直达。"
    }
  }
}
```

`wb_plan(overview | commit | preview)` 的返回结果会直接附带该工作区的 `workspaceDir`、`workbenchUrl`（含 `?workspaceDir=...`）及 `previewUrl`（如有对应版本）。

---

## 3. 登记 HTML 沙盒、绑定章节并切换预览

先在项目工作区内落盘一个可独立打开的原型文件（例如 `sandbox/demo-v1.html`，不要放在 `.git` 或 `.env` 等敏感目录中）。

### 3.1 登记预览版本（`versionId` 可显式指定，也可省略自动生成）

```json
POST <apiBase>/tool
{
  "name": "wb_plan",
  "workspaceDir": "C:\\path\\to\\project-b",
  "actor": "your-host-id",
  "args": {
    "action": "preview",
    "op": "register",
    "versionId": "demo-v1",
    "kind": "web",
    "filePath": "sandbox/demo-v1.html",
    "label": "交互沙盒 v1"
  }
}
```

也可以通过 MCP `exo_exec` 直接登记（省略 `versionId` 时会自动按文件名与时间戳生成合法版本号）：

```json
{
  "tool": "exo_exec",
  "arguments": {
    "op": "preview",
    "previewOp": "register",
    "workspaceDir": "C:\\path\\to\\project-b",
    "filePath": "sandbox/demo-v1.html",
    "label": "交互沙盒 v1"
  }
}
```

### 3.2 将预览版本绑定到对应章节

```json
POST <apiBase>/tool
{
  "name": "wb_plan",
  "workspaceDir": "C:\\path\\to\\project-b",
  "actor": "your-host-id",
  "args": {
    "action": "commit",
    "whyChanged": "将交互沙盒 v1 绑定到沙盒章节",
    "node": {
      "id": "sec-preview",
      "parentId": "sec-arch",
      "title": "沙盒原型与验收",
      "summary": "支持多版本 HTML/Markdown/图集/表格预览及按章节直达。",
      "previewVersionId": "demo-v1"
    }
  }
}
```

### 3.3 切换当前展示版本与定稿（`switch` / `approve`）

```json
POST <apiBase>/tool
{
  "name": "wb_plan",
  "workspaceDir": "C:\\path\\to\\project-b",
  "actor": "your-host-id",
  "args": {
    "action": "preview",
    "op": "switch",
    "versionId": "demo-v1"
  }
}
```

确认定稿时把 `op` 改为 `"approve"`。

---

## 4. 草稿、批注、章节管理与工单看板

### 4.1 记一条章节草稿（`draft`）与批注（`annotate`）

```json
POST <apiBase>/tool
{
  "name": "wb_plan",
  "workspaceDir": "C:\\path\\to\\project-b",
  "actor": "your-host-id",
  "args": {
    "action": "draft",
    "topic": "sec-preview",
    "summary": "下一版补充暗色主题对比与导出按钮。"
  }
}
```

```json
POST <apiBase>/tool
{
  "name": "wb_plan",
  "workspaceDir": "C:\\path\\to\\project-b",
  "actor": "your-host-id",
  "args": {
    "action": "annotate",
    "nodeId": "sec-preview",
    "text": "评审确认：预览链接需要携带 workspaceDir 参数以区分同名版本。"
  }
}
```

### 4.2 其余章节与草稿操作一览

| `wb_plan` `action` | 作用 | 关键参数 |
| :--- | :--- | :--- |
| `overview` | 更新总纲、标题、红线与全局默认预览 | `title`, `overview`, `principles`, `previewVersionId` |
| `commit` | 新增或更新章节（保留既有批注） | `node: { id, title, summary, parentId?, previewVersionId?, dependsOn? }`, `draftId?`, `whyChanged?` |
| `remove` | 删除指定章节（子节点自动升为顶层） | `id` 或 `nodeId` |
| `draft` | 写入待定草稿至时间线 | `topic`, `summary` |
| `adopt_draft` | 将草稿收纳为正文/批注/新节 | `draftId`, `nodeId?`, `mode: "merge" \| "note" \| "new"`, `title?` |
| `discard_draft` | 丢弃指定草稿 | `draftId` |
| `annotate` | 给指定章节追加评审批注 | `nodeId`, `text` |
| `preview` | 预览版本管理 | `op: "list" \| "register" \| "switch" \| "approve"`, `versionId?`, `filePath?`, `label?`, `kind?`, `items?` |

### 4.3 按章节拆出工单与待派池开闸（`wb_ticket`）

```json
POST <apiBase>/tool
{
  "name": "wb_ticket",
  "workspaceDir": "C:\\path\\to\\project-b",
  "actor": "your-host-id",
  "args": {
    "action": "dispatch",
    "nodeId": "sec-preview",
    "title": "补齐暗色预览切换",
    "hold": true
  }
}
```

- `hold: true` 会将工单暂存在待派池，界面与人类可点击「一键开闸」，或由助手调用 `wb_ticket({ action: "release", ticketId: "T-0001" })` 放行。
- `wb_ticket` 完整合法 `action`：`dispatch` | `quick` | `release` | `start` | `rework` | `intervene` | `batch_plan` | `batch_checkpoint` | `defer` | `open_question` | `resolve_question` | `snapshot`。

---

## 5. 回读校验、历史回看与项目直达 URL

1. **HTTP 回读校验**：
   ```text
   GET <apiBase>/state?workspaceDir=<URL编码的项目绝对路径>
   ```
   核对返回的 `workspaceDir`、`blueprint.nodes[].id`、`previews.currentVersionId`、`tickets.columns` 与写入内容一致。
2. **MCP 回读校验**：
   - `exo_exec({ op: "state", workspaceDir: "C:\\path\\to\\project-b" })`
   - `exo_exec({ op: "preview", previewOp: "list", workspaceDir: "C:\\path\\to\\project-b" })`
   - `exo_bus({ op: "timeline", workspaceDir: "C:\\path\\to\\project-b" })`
3. **查看所有已挂载项目**：
   ```text
   GET <apiBase>/workspaces
   ```
4. **历史回看与纯文本导出**：
   所有项目状态均以纯文本落盘在 `<workspaceDir>/.workbench/` 下，重启中枢后完整保留，可直接归档或对比：
   - `<workspaceDir>/.workbench/blueprint.json`：蓝图总纲、红线、章节与批注
   - `<workspaceDir>/.workbench/preview/versions.json`：预览版本索引、当前版本与定稿记录
   - `<workspaceDir>/.workbench/timeline.jsonl`：决策、草稿、跨软件同步与工单完整时间线
   - `<workspaceDir>/.workbench/tickets/`：分列工单原件（`backlog` / `in-progress` / `in-review` / `done`）
5. **项目与预览直达 URL**：
   - 台面直达（自动聚焦蓝图与预览栏）：`<origin>/?workspaceDir=<URL编码的项目绝对路径>&panel=preview`
   - 预览原件直达：`<apiBase>/preview?workspaceDir=<URL编码的项目绝对路径>&versionId=<版本ID>`

---

## 6. 退出时干净注销

薄壳停止或会话结束时调用 `await bridge.dispose()`（或直接 `POST <apiBase>/shell/unregister` 传入 `{ "hostId": "your-host-id" }`），确保不残留僵尸登记项。
