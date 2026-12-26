# 反重力原会话的公开内容接入与插件交付

## 开发顺序与边界

对应跨端历史的第一阶段，先做原宿主的来源绑定、消息解析和项目技能。机主指定的原开发会话负责插件侧，Codex 负责中枢与独立验收。只用隔离目录和自己构造的测试原件验证，不触碰机主会话记录、密钥、前台、设备和权限。外骨骼提供的本次工单、方向和投递照常核对。插件不得自行安装。实现细节先写入同目录文档，引用[跨端阅读方案](visible-history.md)。

## 插件协议

1. 在 `shells/antigravity/hooks/exo-hook.mjs` 的既有反重力生命周期上报中增加可选的 `historyRef`。仅对本轮根会话、明确唯一的绝对项目和[宿主约定位置](https://antigravity.google/docs/hooks/)下的同号记录生效。上报值仅为 `{product,sessionId,workspaceDir}`，product 严格取 antigravity、antigravity-ide、antigravity-cli。拒绝路径跳转、同名异会话和子任务；不读原文、不扫目录、不传日志路径、不改授权。保持原有钩子时限与失败放行。中枢将独立核对挂载和普通目录。
2. 在 `daemon/ag-visible-message.mjs` 暴露纯函数 `export function agVisibleMessage(row)`。以公开的 USER_INPUT 与 PLANNER_RESPONSE 为可选来源，只返回 `null` 或 `{role:'user'|'assistant',phase:'user'|'commentary'|'final_answer',text:string,at?:string}`。保留完整可见文字。模糊来源跳过。绝不采集思考、工具、系统私有内容、注入指令、原始日志和凭据。标明实际支持的主机格式。中枢负责文件访问、身份、分页和总量。
3. `shells/antigravity/skills/exoskeleton/SKILL.md` 同步当前项目入口，覆盖新发信、一次回信可选插入但默认排队、群签收、汇报、席位分工和带条件保存。现有 `shells/antigravity/server/mcp-server.mjs` 与项目入口一并核对，若不需要调整可维持原文件。
4. 本单使用参与者交付。保留插件 server、hook、skill 三个文件、原项目入口测试、新解析器、独立测试及说明。由另一端按同版原件复验。跨端展示由另一张工单追踪。
