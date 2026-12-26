# 总群与项目群

## 目标

机主看到跨端原件和各收件人的回应，可在手机或桌面邀请其他会话，接收方自行取回上下文。项目群展示该项目共享的方向、广播、协商、寄给项目原会话的信与回执、回复和工单报告。总群自动列近期实际活动的参与者，只展示发到总群的消息。既有的项目材料不跨群倾倒。闲置仍可作为候选。机主邀请当刻冻结并递交同群接班材料，能够按指引往前翻。收件与处理分开，不能代签，显示未确认、部分失败。只向人明确选中的对象投递，普通发布只写共享讨论。入群与点名的原会话投递明确提示可能消耗订阅。

## 接口

已配对 POST /api/exoskeleton/mobile/room 或本机 POST /api/exoskeleton/project-room。后者在页面校验同源，原会话通过本地 CLI 附加由宿主读取的 actor（codex 或 antigravity）, sessionId。不要接受用户传入冒名字段。机主身份由已配对手机或本机页面使用，原会话仅可读或在所属群发布讨论，不能代机主拉人和触发目标。页面 GET /rooms?workspaceDir=...。手机、桌面项目默认从明确的项目选择进入，第一项固定总群 @all，任何缺失的工作区都不默默改为当前项目。返回 JSON 结构如下。

- projects 请求 {action:"projects"}，回 {ok,projects:[{workspaceDir,title,active}]}，总群 workspaceDir="@all"。
- history 请求 {action:"history",workspaceDir,cursor?}，回 {ok,workspaceDir,title,participants:[{id,name,hostId,sessionHint,canSend,active}],candidates:[{id,name,hostId,sessionHint,projectName,active}],messages:[{id,at,from,fromId,kind,title,text,replyTo?,ticketId?,broadcast:boolean,targets:[{id,name,status,deliveryId?,at?,reply?}]}],nextCursor?}。消息正序，默认最新一页，按 nextCursor 取更早。时间 ISO，status 为中文“已送达/已签收/已回复/已排队/未确认/发送失败/已发布/已完成”等。项目须能快速切换，详情可复制和展开。接班动作 context 返回 {ok,context}。
- send 请求 {action:"send",workspaceDir,text,requestId,targets?:[参与者id,...],replyTo?}，text 最长 6000 字。未点名为群内共享讨论。可多选 canSend 的收件人，说明会实际触发指定会话并可能消耗额度。成功或部分送达回 {ok,message,partial?,error?}，message 是上述消息对象，按真实结果展示并刷新。相同请求号只产生一条。
- join 请求 {action:"join",workspaceDir,participantId,requestId} 仅机主发起。先显示候选、同群上下文范围和消耗提示。返回格式同 send。邀请时送入同群接班内容。区分已加入和实际签收。
- ack 请求 {action:"ack",workspaceDir,messageId,summary,requestId}，仅被点名的原会话使用，留在所属群。回复用 send 带 replyTo，入群不要求手动重述旧资料。

## 实施与验收

开发接入本机已有的 timeline、sessionRelay、工作台和会话历史，不读取任何客户端的私有数据库。蜂群各自做本机页面、手机和接班上下文。主开发负责跨端公共群记录、实时收件状态、成员解析、实际分发和落地。按已配对真机验证项目选择和同群历史，隔离复核错群、冒签、并发、重复及未授权拦截。生产验证先给反重力原开发会话一件真实任务；不向无关群成员派发、不尝试无限催办。
