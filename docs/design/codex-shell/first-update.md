# 旧版 ShellMind 4.2.0/35 离机首次迁移至 4.2.1/36 设计方案

## 1. 问题与一手源码事实

手机上当前运行的是已安装且已配对公网加密中转的旧版 `ShellMind 4.2.0`（`versionCode 35`），现在处于拔线状态，需要安全、可靠地完成一次性的首次升级到 `4.2.1`（`versionCode 36`），之后即可切入新版内置的纯 E2EE 分块自更新通道（`PairedUpdate.java`）。

核对双方实际源码确认如下客观约束：

1. **旧版应用内更新器不可直接改源**：`AppSelfUpdater.java` 默认请求公开 GitHub Releases API，`isAllowedUpdateUrl()` 硬性拒绝除本机回环外的明文 `http://`，且旧版设置页没有公开修改 `update_feed_url` 的入口；本次也不能公开上传安装包。
2. **现有电脑文件通道不可直接传 49 MB APK**：`daemon/mobile-file-share.mjs` 写死单文件上限 `12 MiB` 且白名单不含 `.apk`；该通道与客户端 `ExoRemoteClient.downloadDesktopFile()` 均为全量读盘 + Base64 JSON + 整包入堆内存，直接传约 49 MB 的 APK 会造成严重内存压力且无法断点续传。
3. **公网外层门卫只允许极窄受控放行**：`daemon/frp-tunnel.mjs` 默认仅开放 `POST /api/exoskeleton/v1/e2ee`、`/api/exoskeleton/v1/e2ee/stream` 与健康探针，其余明文请求一律返回 `426`。绝对不能借升级之名放开明文中枢、ADB 或非更新文件目录。
4. **旧版 4.2.0/35 现成可用触点**：
   - **电脑文件浏览通道**：`MainActivity.showDesktopFilesBrowserDialog()` 经已配对 E2EE 调用 `/api/exoskeleton/mobile/files/recent` 与 `/api/exoskeleton/mobile/files/download`。其中 `.html` 已在桌面白名单内，旧版手机下载 `.html` 后经 `CameraCaptureProvider`（MIME `text/html`）直接命中 `openSharedFileExternally()` 拉起系统浏览器。
   - **远程引擎对话卡片**：`MainActivity` 通过已配对 E2EE 调用 `/api/exoskeleton/mobile/chat`，返回的 Markdown 文本由 `MarkdownRenderer` 渲染，其中代码块原生附带一键「复制」按钮，且正文支持长按选中复制。

## 2. 最短可靠架构：E2EE 签发受控票据 + 极窄流式 Range 下载桥

不改旧版客户端一行代码，不暴露明文中枢，不把 49 MB APK 读入内存。整条链路分三步：

1. **本机产物校验登记（归入外骨骼）**
   - 新版 `4.2.1/36` APK 在本机完成同签名核验后，由桌面中枢调用 `legacyUpdate.setVerifiedRelease(...)` 登记唯一允许下发的目标产物。
   - 模块强校验：`packageName === "io.github.shellmind"`、`versionCode > 35`、`versionName` 合法、`signatureVerified === true`、文件为真实普通文件（拒绝符号链接与目录）、体积 `1 B ~ 256 MiB`，并流式计算实盘 SHA-256 与登记指纹一致。

2. **仅对已配对手机经 E2EE 签发短期能力票据**
   - 仅已通过 `exo-e2ee-v1` + Bearer 鉴权的已配对手机（或本机主控）可调用签发接口 `POST /api/exoskeleton/mobile/legacy-update/issue`（也支持在收到旧版聊天指令或虚拟受控文件下载时按需签发）。
   - 生成 256-bit 随机能力票据（`base64url`），服务端内存仅保存其 `SHA-256` 哈希（不落明文到磁盘或日志，比对采用 `timingSafeEqual`）。
   - 票据绑定：目标产物 `sha256` / `versionCode`、接收设备 `deviceId`、短有效期（默认 15 分钟，上限 30 分钟）、有限流量/请求预算（默认允许 2.5 倍 APK 字节预算与最多 32 次 Range/GET 请求，覆盖 4G/5G 弱网重连和系统浏览器 `HEAD`+多段续传，同时防止无限刷流量）。
   - 同时产出两种对旧版 `4.2.0/35` 零改造可用的投递形态：
     - **受控 `.html` 引导卡（< 4 KB，零外链、零第三方脚本）**：可由桌面端经旧版电脑文件通道下发给已配对手机；点击后系统浏览器打开，展示版本号、大小、完整 SHA-256 与大号「下载并保存安装包」按钮及纯文本备用链接。
     - **大白话聊天指引 Markdown**：含独立代码块形式的下载链接（旧版代码块自带一键复制），若个别手机 ROM 限制 `content://` HTML 跳外链，直接复制粘贴进系统浏览器即可保存并覆盖安装。

3. **公网门卫极窄流式下载（零全量内存 + 断点续传）**
   - 公网 FRP 门卫仅对精确前缀 `GET|HEAD /api/exoskeleton/v1/legacy-update/<token>` 委托给 `legacyUpdate.handlePublicRequest(req, res)`；其余任意路径继续返回 `426`，非 `GET`/`HEAD` 返回 `405`。
   - 响应前复核票据未过期、未撤销、未超预算，且检查目标 APK 仍为普通文件（非符号链接）；若 `size`/`mtimeMs`/`ino` 相对登记时发生变化，立即流式重算 SHA-256，不符直接返回 `409` 并拒绝下发。
   - 完整支持 `HEAD`、`GET`（`200 OK`）与标准单段 `Range`（`206 Partial Content`、`Accept-Ranges: bytes`、`Content-Range`、越界 `416`）。
   - 传输全程使用 `fs.createReadStream(apkPath, { start, end, highWaterMark: 65536 })` 流式管道输出，服务端常驻内存开销与文件体积无关（49 MB 安装包占用 < 256 KB 缓冲）；客户端由手机系统浏览器/DownloadManager 边下边落盘，彻底规避应用堆内存 OOM。
   - 响应附带严格安全头：`Content-Type: application/vnd.android.package-archive`、`Content-Disposition: attachment; filename="ShellMind-<ver>-vc<code>.apk"`、`Cache-Control: no-store, private, max-age=0`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、`X-ShellMind-Sha256`、`X-ShellMind-Version-Code`。

## 3. 安全边界与诚实风险说明

1. **绝不暴露非更新资料与明文中枢**：模块不接收任何文件路径或 `fileId` 参数，只能吐出已登记的那唯一一份 APK；无效票据实行滑动窗口限流（返回 `429`），且统一拒绝不泄露内部状态。
2. **关于无 TLS 公网 HTTP 隧道的诚实边界**：
   - 当公网中转配置了 HTTPS 域名或 Cloudflare 隧道时，全链路具备传输加密。
   - 若公网 FRP 使用纯 TCP HTTP 映射（`http://<ip>:<port>`），票据派发仍严格走 `exo-e2ee-v1` 密文通道，仅 APK 二进制下载段为 HTTP。该 APK 不含任何个人凭据、记忆或项目数据；且 Android 系统安装器在原地覆盖升级 `4.2.0/35 -> 4.2.1/36` 时，会强制校验 v2/v3 APK 签名与旧版完全一致，传输中被篡改哪怕 1 字节也会被系统直接拒装，同时引导页附带完整 SHA-256 供人工核对。
3. **一次性退役**：手机覆盖安装 `4.2.1/36` 后，后续升级全部走 `PairedUpdate.java` 经 `POST /api/exoskeleton/mobile/update` 纯 E2EE 256 KiB 分块通道；旧过渡票据默认 15 分钟自动失效，也可随时调用 `revokeAll()` / `clearRelease()` 立即关闭。

## 4. 与 `daemon/server.mjs` / `frp-tunnel.mjs` / `remote-tunnel.mjs` 的最小接线约定

本模块（`daemon/legacy-update.mjs`）保持零外部依赖、单文件自足，供中枢侧 4 处极简接线：

1. **创建与挂载**（`daemon/server.mjs`）：
   ```js
   import { mountLegacyUpdateRoutes, LEGACY_UPDATE_ISSUE_PATH, LEGACY_UPDATE_STATUS_PATH } from "./legacy-update.mjs";
   const legacyUpdate = mountLegacyUpdateRoutes(webServer, {
     checkIssueAccess: checkCortexAccess,   // 要求本机或已配对 Bearer
     checkLocalAdmin: checkLocalDaemonAccess,
     getPublicBaseUrl: () => frpTunnel.getPublicBaseUrl() || remoteTunnel.getRemoteStatus().remoteUrls[0] || "",
     readJsonBody,
     sendJson,
   });
   ```
2. **登记同签名核验产物**（归入外骨骼时由中枢调用）：
   ```js
   await legacyUpdate.setVerifiedRelease({
     apkPath,
     packageName: "io.github.shellmind",
     versionName: "4.2.1",
     versionCode: 36,
     sha256,
     signatureVerified: true,
     notes: "支持纯 E2EE 分块升级与远程 Codex 原会话对话",
   });
   ```
3. **FRP 公网门卫单行放行**（`daemon/frp-tunnel.mjs` 的 `ingress` 请求回调中，置于 `426` 之前）：
   ```js
   if (opts.handleLegacyUpdate?.(req, res)) return;
   ```
   其中 `handleLegacyUpdate: (req, res) => legacyUpdate.handlePublicRequest(req, res)`。该函数仅匹配 `/api/exoskeleton/v1/legacy-update/<token>`，不匹配立即返回 `false`，绝不影响现有 `426` 门卫逻辑。
4. **E2EE 内层白名单**（`daemon/remote-tunnel.mjs` 的 `E2EE_ALLOWED_EXACT`）：
   加入 `/api/exoskeleton/mobile/legacy-update/issue` 与 `/api/exoskeleton/mobile/legacy-update/status`（仅允许已配对 E2EE 手机签发与查询状态，撤销/登记保留给本机控制面）。
   若要让旧版 4.2.0/35 直接在「电脑文件」里一键看到引导卡，中枢只需在 `issueTicket()` 后将返回的 `guideFile.utf8` 写入已批准共享目录（如工作区 `.exoskeleton` 外的临时导出或专用只读虚拟文件项）或直接在 `mobile/chat` 回复 `chatReplyMarkdown`。
