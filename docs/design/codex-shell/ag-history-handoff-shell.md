# 反重力薄壳：原会话可见记录诊断与手机接班实现说明（T-0038）

本文档说明反重力插件薄壳在 `T-0038` 中的实现契约，配合双端约定 `docs/design/codex-shell/ag-history-handoff.md` 与中枢状态词表 `daemon/history-availability.mjs`、`daemon/ag-visible-source.mjs` 协同工作。

## 1. 插件实装源码清单（三份核心源文件）

本单交付覆盖反重力插件的三份实装源码：

1. `shells/antigravity/hooks/exo-hook.mjs`：生命周期钩子（`SessionStart`、`PreInvocation`、`Stop`、`PreToolUse`），负责根会话历史绑定与三态诊断提示、旧/新字段兼容，以及配对手机/项目协作只读提醒。
2. `shells/antigravity/server/mcp-server.mjs`：薄壳 MCP 服务入口，固定外层 `actor="antigravity"` 与可信环境 `sessionId`，校验显式项目目录（拦截插件目录及 `antigravity` / `antigravity-ide` / `antigravity-cli` 内部 `brain/` 目录），记录当前会话已显式操作过的项目绑定并原样透传 `project-team` 动作。
3. `shells/antigravity/skills/exoskeleton/SKILL.md`：反重力会话内操作说明，涵盖冷启动接班、配对手机来信专用回信、群聊签收与原会话可见记录诊断边界。

## 2. 生命周期兼容与 `historyRef` / `historyNotice` 状态规则

### 2.1 生命周期与字段兼容

反重力钩子沿用既有 `SessionStart`、`PreInvocation`、`Stop` 三个生命周期向本机回环 `/api/exoskeleton/vitals/telemetry` 上报状态，不新增后台轮询，所有异常保持 fail-open：

- 事件名兼容 `hookEventName`、`hook_event_name`（同时提供且不一致时安全忽略）以及命令行参数 `argv[2]`。
- 根会话标识兼容 `conversationId`、`conversation_id`、`sessionId`、`session_id` 与环境变量 `ANTIGRAVITY_CONVERSATION_ID`，要求所有已提供的非空值完全一致，且满足中枢安全标识规则（小写字母数字首字符、仅含 `a-z0-9._-`、长度 1~120、禁止 `strm_`、`..`、尾随 `.` 及 Windows 保留设备名）。
- 对话记录路径兼容 `transcriptPath` 与 `transcript_path`，要求所有已提供值均严格匹配本机用户目录下 `.gemini/<product>/brain/<sessionId>/.system_generated/logs/transcript.jsonl`（`<product>` 限于 `antigravity`、`antigravity-ide`、`antigravity-cli`），且路径与产品完全一致，禁止路径穿越或编码穿越。
- 工作区兼容显式字段 `workspacePaths`、`workspace_paths`、`workspaceDir`、`workspace_dir`、`projectDir`、`project_dir`，以及回退来源 `EXOSKELETON_WORKSPACE`、合法项目目录 `cwd`（含 `.workbench` 或 `.git`）和同会话已确认项目绑定 `~/.exoskeleton/cache/agy-session-projects.json`（不向任意父目录盲扫猜测）。
- 兼容无打开工作区的原会话场景：当项目已唯一确认，且宿主原始 `cwd` 为空或处于反重力默认内部目录（如 `.gemini/antigravity/brain/<sessionId>/scratch`、用户主目录或插件自身目录）时，上报给中枢的 `cwd` 归属为该唯一确认的项目路径；当原始 `cwd` 是其他真实非排除目录时原样保留，不掩盖跨项目冲突。

### 2.2 互斥输出与诊断三态

仅当根会话满足「唯一合法根会话、标识别名无冲突、非子任务」门槛时，钩子才评估历史来源，并严格遵守 **`historyRef` 与 `historyNotice` 互斥**（绝不同时出现；无需发出时彻底省略键名）：

| 条件 | 上报字段 | 说明 |
| --- | --- | --- |
| 记录路径合规一致 + 工作区唯一确认 | `historyRef: { product, sessionId, workspaceDir }` | 照旧注册可核对的原生记录来源，不发 `historyNotice` |
| 记录路径不合规、越界、未知产品、会话不匹配或同义字段冲突 | `historyNotice: "transcript_mismatch"` | 仅报告来源冲突诊断，不发 `historyRef`，且不读取该路径 |
| 记录路径未提供，且工作区已唯一确认 | `historyNotice: "transcript_missing"` | 缺少 `transcriptPath` 不等于没有对话；仅向中枢归属该状态 |
| 工作区缺失、多选、冲突、非法或无法唯一确认（且存在有效记录路径或显式工作区/绑定上下文） | `historyNotice: "workspace_uncertain"` | 提示工作区归属不确定，不发 `historyRef` |
| 无法识别会话、标识别名矛盾、属于子任务，或无工作区上下文且无记录路径 | 两者均省略 | 不绑定任何来源，不发出 `historyNotice` |

`SessionStart` 在存在 `agyChannel`、`historyRef` 或 `historyNotice` 任一项时上报遥测；`PreInvocation` 与 `Stop` 保持原有遥测节奏。

## 3. 来源冲突、子任务与原路径隔离

- **子任务与身份冲突全面隔离**：凡包含 `subagent` / `isSubagent` / `is_subagent` / `isChild` / `isWorker`、正数层级深度（`depth` / `agentDepth` / `nestingDepth`）、任意 `parent*` / `subagent*` / `child*` / `worker*` / `delegatedBy` / `spawnedBy` 标识（含 `parentAgentId`、`subagentSessionId` 等变体）、与当前会话不一致的 `rootConversationId` / `rootSessionId`、非 `primary|root|main` 的 `agentType` / `agent_type`、含 `subagent`/`worker`/`child`/`delegate` 的 `role` / `agentRole`，或对应子任务环境变量，以及任意标识别名冲突，均先物理隔离全部根会话动作：严格省略 `historyRef`、`historyNotice` 与 `agyChannel`，且在 `SessionStart` 和 `PreInvocation` 均禁止拉取/消费主会话消息、禁止代主会话查询 `project-team.status`。
- **原路径与未归属目录隔离**：遥测载荷与 `event.detail` 绝不传出 `transcriptPath`、`transcript_path`、`.system_generated` 及其子目录、`brain/` 内部目录、用户主目录、插件目录或未归属的非项目 `cwd` 路径，也绝不包含任何用户对话正文；仅在工作区已唯一确认或 `cwd` 本身为可归属的已标记项目目录（或跨项目冲突核查）时输出对应合法目录；不扫描本地目录，不另存凭据或标识清单，不拷贝用户对话。
- **不扩大授权**：`historyNotice` 仅为有限字符串诊断字段，绝不替代 `historyRef`，也不授予任何日志读取权限；当记录路径存在冲突或越界时，连本地 token 统计也不触碰该文件。

## 4. 配对手机来信引导、群聊签收与旧端兼容

- **老中枢混合批绝不整批消费**：`exo-hook.mjs` 的 `isProjectBoundDelivery` 识别工单、回复/回传、配对手机（`mobileTurn`/`pairedMobileTurn`/`replyChannel`/`replyGuide`/`fromHost="shellmind"`）、群聊（`fromHost="project-room"`/`roomId`）与席位派工；`SessionStart` 与 `PreInvocation` 均先发只读 `pull(consume: false)`，仅当整批全部为普通信时才调用 `consume: true`；一旦预览批中混入任意受保护信件（包括老中枢忽略 `skipProjectBound` 的普通+受保护混合批），直接跳过 `consume: true`，整批保留在队列中待显式查收，受保护件仅出只读摘要提示。
- **按 `replyChannel` 判定手机专用回信**：当 `project-team.status` 的 `unread[]`（或回退未消费项目邀请）中出现 `replyChannel === "paired_mobile"` 时，钩子使用本地固定提示文案（不将外部自由文本拼接为指令）明确指引：
  1. 先按原编号调用 `project-team.inbox` 核对原件；
  2. 由原收件会话本人调用 `project-team.ack` 签收，严禁代签或伪造 `actor`/`sessionId`；
  3. 依据 `replyChannel === "paired_mobile"` 判定为手机专用回信：可只签收，也可在 `ack` 后调 `project-team.reply`（默认 `wake: "queue"` 排队、带稳定 `requestId`，不反向唤醒）回一封给原手机；
  4. 机主未要求回复的群聊消息允许只 `room_ack` 签收；
  5. 手机来信/回信与本机读取原生记录彼此独立。
- **旧端兼容**：
  - 未重启的旧常驻插件窗口，可在同一原会话经 stdin 执行 `node scripts/exo-team.mjs inbox / ack / reply / room_ack`，自动沿用当前环境真实身份；
  - 新钩子向旧版中枢发送 `historyNotice` 或遇中枢离线时均保持 fail-open，不影响正常对话与项目协作。

## 5. 隔离验证边界

本单隔离测试 `shells/antigravity/test/ag-history-handoff.test.mjs` 仅使用临时沙箱目录、合成数据与本地回环模拟中枢（并联动导入 `daemon/ag-visible-source.mjs` 验证双端状态闭环），不读取真实用户对话日志、不触碰真实手机或桌面窗口、不安装覆盖宿主插件，也不重启任何运行中服务。真实反重力窗口重启加载新版插件后的现场表现留待独立安装验收核实。
