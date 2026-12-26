# 反重力原会话可见记录来源与解析契约（`ag-visible-contract`）

本文档为 [反重力原会话公开内容接入规划](ag-visible-plan.md) 与 [跨端阅读方案](visible-history.md) 的实施契约，明确反重力生命周期钩子 `historyRef` 上报规则、`daemon/ag-visible-message.mjs` 纯解析器支持的主机格式与过滤红线，以及反重力插件三文件的协作边界。

## 1. 生命周期钩子 `historyRef` 上报契约

入口文件：`shells/antigravity/hooks/exo-hook.mjs`

在既有的反重力生命周期遥测上报（`SessionStart`、`PreInvocation`、`Stop` 发送至 `POST /api/exoskeleton/vitals/telemetry`）中，仅当全部门禁通过时附带可选字段 `historyRef`：

```json
{
  "historyRef": {
    "product": "antigravity",
    "sessionId": "conv-root-001",
    "workspaceDir": "C:\\path\\to\\project"
  }
}
```

### 1.1 严格门禁规则（任一不满足则省略 `historyRef`，绝不猜路径）

1. **仅限根会话，拒绝子任务（含所有别名逐一核对）**：
   - 负载含 `subagent === true`、`isSubagent === true`、`is_subagent === true` 时拒绝。
   - 负载含任意非空 `parentConversationId`、`parent_conversation_id`、`parentSessionId`、`parent_session_id`、`subagentId`、`subagent_id`、`subagentType`、`subagent_type`、`subagentRole`、`subagent_role` 时拒绝。
   - 负载的 `rootConversationId` 与 `root_conversation_id` 分别核对，任一非空且与本轮 `sessionId` 不一致时拒绝。
   - 负载的 `agentType` 与 `agent_type` 分别核对，任一非空且小写不在 `primary` / `root` / `main` 内时拒绝；或环境变量 `ANTIGRAVITY_PARENT_CONVERSATION_ID` 非空、`ANTIGRAVITY_IS_SUBAGENT=1` 时拒绝。
2. **唯一合法 `sessionId`，拒绝同名异会话**：
   - 从负载读取 `conversationId`、`conversation_id`、`sessionId`、`session_id` 及环境 `ANTIGRAVITY_CONVERSATION_ID`，凡提供的字段必须完全一致，冲突即拒绝。
   - `sessionId` 须匹配 `/^[A-Za-z0-9._-]{1,120}$/` 且不得为 `.` 或 `..`。
3. **宿主约定位置同号与别名一致性校验（不读原文、不扫目录、不传日志路径）**：
   - `transcriptPath` 与 `transcript_path` 均纳入检查；至少提供其一，若两者同时存在则必须都合法且指向完全一致的宿主记录（互斥别名直接拒绝）。绝不将该路径上报给中枢、不读取原文内容、不扫描目录。
   - 原始字面须为本机绝对路径（Windows 须带盘符，拒绝 UNC `\\`、控制字符、百分比编码跳转 `%2e`/`%2f`/`%5c` 以及任何 `.` / `..` 路径段）。
   - 必须严格匹配官方 [Antigravity Hooks 约定位置](https://antigravity.google/docs/hooks/)：
     `<homeDir>/.gemini/<product>/brain/<transcriptSessionId>/.system_generated/logs/transcript.jsonl`
   - `<product>` 严格限定为白名单三值：`antigravity`、`antigravity-ide`、`antigravity-cli`。
   - `<transcriptSessionId>` 必须与步骤 2 的 `sessionId` 逐字完全一致。
4. **明确唯一的绝对项目 `workspaceDir`（全别名一致性）**：
   - `workspacePaths` 与 `workspace_paths` 分别核对：凡出现的字段都必须是合法非空数组，所有项均须为合法无跳转本机绝对项目路径并合并去重；连同 `workspaceDir`、`workspace_dir`、`projectDir`、`project_dir` 在内，所有显式给出的路径去重后必须**严格唯一 1 个**（任一同义别名互斥、空数组或多项目立即拒绝）。
   - 若负载未提供上述显式工作区字段，则仅允许采用显式环境变量 `EXOSKELETON_WORKSPACE` 或明确带项目标记（`.workbench` / `.git`）的 `payload.cwd`；且若该路径与当前会话已有单项目绑定冲突则拒绝。
   - 最终 `workspaceDir` 原始字面须为本机绝对路径，不含 `.` / `..` 跳转段、UNC 路径或控制字符，且排除用户家目录、反重力插件自身目录与 `.gemini/antigravity/brain/<id>/scratch` 临时目录。
5. **只报三元指针、保时限与失败放行**：
   - `historyRef` 仅包含 `{ product, sessionId, workspaceDir }` 三键；保持既有超时上限与异常静默放行，不修改任何宿主权限或安全设置。中枢侧独立核对项目挂载、普通目录与后续文件读取权限。

## 2. 纯解析器 `agVisibleMessage(row)` 契约

模块文件：`daemon/ag-visible-message.mjs`  
导出签名：`export function agVisibleMessage(row)`

### 2.1 输出形状

只返回 `null`，或以下结构化对象（`at` 仅在存在有效时间戳时出现）：

```ts
type AgVisibleMessage = {
  role: "user" | "assistant";
  phase: "user" | "commentary" | "final_answer";
  text: string;
  at?: string;
} | null;
```

### 2.2 实际支持的主机行格式

仅接受符合 Antigravity `transcript.jsonl` / `transcript_full.jsonl` 公开 JSONL 行结构的两类事件（普通对象，`type` 大小写不敏感归一）：

1. **`type: "USER_INPUT"`**
   - **明确来源要求**：`source` 须为明确公开用户来源白名单 `USER_EXPLICIT`、`USER`、`HUMAN`（大小写不敏感）。缺失 `source` 或任何其他来源（`SYSTEM`、`HOOK`、`TOOL`、`AGENT`、`SUBAGENT`、`AUTO`、`UNKNOWN` 等）均视为模糊或非用户来源，返回 `null`。
   - **可见文本提取**：按顺序支持字符串或纯可见文本段数组：`row.content` -> `row.user_input` / `row.userInput`（字符串或含公开 `text`/`content`/`items` 文本段的对象）-> `row.text`。保留完整可见文字与尾句，不做截断。
   - **输出**：`{ role: "user", phase: "user", text, ...(at ? { at } : {}) }`。

2. **`type: "PLANNER_RESPONSE"`**
   - **明确来源要求**：`source` 须为明确公开模型来源白名单 `MODEL`、`ASSISTANT`、`PLANNER`（大小写不敏感）。缺失 `source` 或非白名单来源一律返回 `null`。
   - **可见文本提取**：仅读取公开模型回复字段 `row.response`（字符串或 `{ text | content | message }`）-> `row.content`（字符串或内容块数组中明确为公开文本块且不含 `thought: true` / `type: "thinking"|"thought"|"tool_use"|"tool_call"|"system"` 的段）-> `row.text` / `row.message`。
   - **绝不采集的隐藏/私有字段**：严格忽略 `thinking`、`thought`、`thoughts`、`reasoning`、`reasoning_content`、`scratchpad`、`tool_calls`、`toolCalls`、`tool_results`、`toolResults`、`system`、`system_message`、`systemInstruction`、`developer`、`raw`、`metadata`、`credentials`、`csrfToken`、`apiKey`、`usage`、`*_tokens`。仅含思考或工具调用而无公开可见文本的步必须返回 `null`。
   - **阶段 `phase` 严格白名单判定**：
     - 若显式提供非空 `row.phase`（或载荷对象 `phase`）：仅允许 `commentary` / `progress` / `intermediate`（映射为 `"commentary"`）及 `final_answer` / `final`（映射为 `"final_answer"`）；任何其他非公开阶段（如 `analysis`、`thinking`、`reasoning`、`thought`、`tool`、`internal`、`system` 或未知值）一律跳过返回 `null`。对 `USER_INPUT`，若存在非空 `phase`，仅允许 `"user"`，其余返回 `null`。
     - 若未显式提供 `phase`：伴随非空 `tool_calls` / `toolCalls`、`has_tool_calls === true` / `hasToolCalls === true`、`is_final === false` / `final === false`，或 `status` 处于中间态（`IN_PROGRESS` / `RUNNING` / `PENDING` / `STREAMING` / `PARTIAL`）时判为 `"commentary"`；其余判为 `"final_answer"`。
   - **输出**：`{ role: "assistant", phase, text, ...(at ? { at } : {}) }`。

### 2.3 统一逐层安全与完整性过滤红线

以下过滤规则**逐层适用于顶层行 `row`、用户/模型内层载荷对象以及内容块数组中的每一项**（顶层或载荷对象不通过时整条返回 `null`；数组内单个块不通过时跳过该块）：

- **只准明确公开文本类型白名单**：任意内层载荷对象或内容块若带 `type` 字段，仅接受 `text`、`output_text`、`response`、`user_text`、`input_text`（大小写不敏感）；`tool_call`、`tool_result`、`tool_use`、`thinking`、`thought`、`reasoning`、`analysis`、`system` 等任何其他类型一律拒绝。
- **非目标顶层类型一律跳过**：`TOOL_CALL`、`TOOL_RESULT`、`SYSTEM_MESSAGE`、`HOOK_OUTPUT`、`THINKING`、`METADATA`、`SUBAGENT_*` 及未知 `type` 均返回 `null`。
- **可见性、子任务与私有标记逐层拦截**：任意层出现 `visible: false` / `isVisible: false` / `is_visible: false` / `public: false` / `isPublic: false` / `userVisible: false`、`private` / `internal` / `hidden` / `synthetic` / `ephemeral` / `thought` / `thinking` / `redacted` / `secret` / `subagent` / `isSubagent` 为 `true`、`parentConversationId` / `parentSessionId` / `subagentId` 等任意子任务字段非空、`visibility` 存在且不在公开白名单（`public` / `visible` / `user`）内、或 `channel` 存在且不在公开白名单（`public` / `user` / `commentary` / `final` / `final_answer`）内，一律拦截。
- **系统与钩子注入文本与 NUL 字节一律跳过**：正文含 `\0` 或为 `<SYSTEM_MESSAGE>`、`<CONTEXT_SUMMARY>`、`[Message] timestamp=`、`[外骨骼项目协作提示`、`[外骨骼跨会话直达`、`[进度纪律敲钟]`、`[长对话防遗忘提醒]`、`The following is a <SYSTEM_MESSAGE> not actually sent by the user` 等注入信封时返回 `null`。
- **截断行防护**：若 `row.truncated_fields`（或 `truncatedFields`）包含本次实际提取可见文字所使用的字段名（如 `content` / `response` / `text`），返回 `null` 以防残缺文本丢失尾句；若仅截断 `thinking` / `tool_calls` 等非可见字段，则正常返回完整可见文字。

## 3. 反重力插件三文件交付边界

- `shells/antigravity/hooks/exo-hook.mjs`：在既有生命周期上报增加受门禁保护的可选 `historyRef`。
- `shells/antigravity/server/mcp-server.mjs`：保留既有 A21（含 `artifact_write` 条件保存）与 `project-team` 身份固定和全量动作透传，无需额外破坏性改动，一并纳入同版交付物复验。
- `shells/antigravity/skills/exoskeleton/SKILL.md`：同步当前 `project-team` 全部入口说明，涵盖新发信（`send`/`invite`/`wake`）、一次回信可选插入但默认排队（`reply`）、群聊与群签收（`room_context`/`room_history`/`room_send`/`room_ack`）、授权手机汇报（`report_devices`/`report`/`report_status`/`report_cancel`）、席位分工与认领收窄（`seat_plan`/`seat_send`/`seat_receipt`/`claim(replacesClaimId)`）及带条件保存（`artifact_track`/`artifact_check`/`artifact_write`）。
