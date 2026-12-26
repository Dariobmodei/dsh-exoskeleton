# 反重力薄壳：活跃原会话 PreToolUse 来源元数据实现说明（T-0046）

本文档说明反重力插件薄壳在 `T-0046` 中的实现契约，配合双端约定 `docs/design/codex-shell/active-ag-history.md` 协同工作，中枢侧接收与去重由 `T-0047` 独立承担。

## 1. 交付与锁定源码清单

1. `shells/antigravity/hooks/exo-hook.mjs`：在既有 `PreToolUse`（`run_command`）允许路径接入严格五字段来源元数据上报、单向摘要节流与短超时 fail-open，保留全部既有命令保护与生命周期行为。
2. `shells/antigravity/skills/exoskeleton/SKILL.md`：同步说明活跃原会话在允许的 `run_command` 路径下仅静默上报受限来源元数据，不读对话或命令内容、不扩权。
3. `shells/antigravity/server/mcp-server.mjs`：本单未改动，随卷一并锁定以供安装对齐核对。
4. `shells/antigravity/test/active-ag-history.test.mjs`：本单全隔离单测套件。
5. `docs/design/codex-shell/active-ag-history-shell.md`：本说明文档。

## 2. 命令保护不变与准入闸门

- **原命令决策完全不变**：`PreToolUse` 的命令守卫函数原封不动保留既有 `payload.toolCall` 判断与返回逻辑（拒绝手工 `adb reverse` 与直连 `8952`/`8953`，继续放行 `emulator-5554` 及正常命令；对非标准格式如 `tool_call` 或顶层 `toolName`/`args` 保持原有行为不变）。
- **拒绝路径零遥测**：一旦命中拒绝返回 `{ decision: "deny", reason }`，立刻原值返回，不读取节流文件，不发起任何网络请求。
- **独立附加来源登记与标准格式闸门**：新增五字段来源登记逻辑与原命令守卫完全解耦，仅接受标准 `payload.toolCall` 且 `toolCall.name` 严格等于 `run_command` 的输入；凡出现非标准或矛盾字段（如 `tool_call`、`toolName`、`tool_name`、顶层 `args`）、其他工具名或缺失 `toolCall.name`，一律不推断、不附加来源登记，也不改变原有决策。
- **不改宿主配置与生命周期**：不改动 `hooks.json`，不扩大工具匹配范围，`SessionStart`、`PreInvocation`、`Stop` 的既有行为与权限保持不变。

## 3. 严格五字段载荷与隔离红线

仅当同时满足「允许路径、工具名为 `run_command`、唯一合法根会话、标识别名无冲突、非子任务、合法本会话记录路径、工作区唯一归属且 `cwd` 归属该唯一项目无冲突」时，才向本机回环 `/api/exoskeleton/vitals/telemetry` 发送严格限定的五个顶层字段：

```json
{
  "source": "antigravity",
  "hookEvent": "PreToolUse",
  "conversationId": "<sessionId>",
  "cwd": "<workspaceDir 或其子目录>",
  "historyRef": {
    "product": "antigravity | antigravity-ide | antigravity-cli",
    "sessionId": "<sessionId>",
    "workspaceDir": "<唯一确认项目绝对路径>"
  }
}
```

- **零多余字段**：绝不附带工具名、命令文本、参数、`historyNotice`、`agyChannel`、token 用量、`event`、`modelName`、原始 `transcriptPath` 或对话正文。
- **零读取与零签收**：`PreToolUse` 绝不读取 `transcript.jsonl` 内容，绝不拉取或消费消息，绝不查询 `project-team` 或返回 `injectSteps`；允许路径固定返回 `{}`。
- **异常与冲突一律不发**：缺少记录路径或工作区、跨项目 `cwd` 冲突、非法 `cwd`（相对路径/路径穿越/UNC）、标识别名冲突或任意子任务（含 `parent*`/`subagent*`/`worker*` 等）均不发遥测。

## 4. 轻量同源节流与短超时 fail-open

- **单向摘要节流**：在 `~/.exoskeleton/cache/hook-pretool-source-throttle.json` 仅存单向 SHA-256 摘要到毫秒时间戳的映射（默认 2 分钟窗口，上限 64 条自动清理过期项），磁盘不落盘任何 `sessionId`、`workspaceDir`、`cwd`、`product` 或 `origin` 原文。仅在收到中枢 2xx 应答后才记录节流时间；网络失败或非 2xx 不写入节流，以便中枢恢复后可重试补报。
- **短超时与失败隔离**：`PreToolUse` 遥测默认使用极短本地超时（150 ms，上限 250 ms），断网、中枢离线、返回错误或响应挂起时均快速放弃并保持原允许决策 `{}`，退出码 0。

## 5. 隔离验证与诚实未核实边界

本单隔离测试 `shells/antigravity/test/active-ag-history.test.mjs` 仅使用临时沙箱目录、合成数据与本地回环模拟中枢，覆盖允许/拒绝路径反例、严格五字段断言、零参数与正文外泄、缺项/冲突/子任务/跨项目拦截、单向摘要节流与失败不节流、以及挂起中枢短超时隔离。

本单不读取真实用户历史日志或配置，不触碰真机或桌面前台，不安装覆盖插件或重启窗口；真实反重力客户端安装新版插件后是否由宿主触发 `PreToolUse` 并完成中枢来源观测，需待独立验收与安装后现场确认，未经现场观测前保留未核实状态。
