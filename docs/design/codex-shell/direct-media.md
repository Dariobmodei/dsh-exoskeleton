# 桌面直连模型混合附件适配约定（`direct-media`）

本文档定义 `POST /api/exoskeleton/desktop/direct-chat` 经 `daemon/direct-media.mjs` 与 `daemon/ai-discovery-routes.mjs` 适配桌面直连模型时的输入校验、限额、协议能力判定、三大协议正规载荷形状与失败阻断规则。

## 1. 请求与输入结构

路由沿用 `POST /api/exoskeleton/desktop/direct-chat`，由 `mountAiDiscoveryRoutes` 读取请求体：

- 请求体读取函数使用 `opts.readDirectBody || readJsonBody`（未注入自定义读取器时，直连聊天默认读取上限为 `20 MiB`，其余发现/连接接口继续沿用 `readJsonBody`）。建议 `server.mjs` 为 `mountAiDiscoveryRoutes` 注入的 `readDirectBody` 上限不低于 `20 MiB`（`12 MiB` 二进制 Base64 编码约 `16 MiB`，加 `10 万` 字符正文与 JSON 包装约 `17 MiB`）。
- 输入字段：
  - `message`（兼容旧字段 `text`）：用户正文字符串，完整保留全文与尾句，绝不截断。若无附件，正文必须非空；若携带有效附件且正文为空，使用默认提示语 `"请查看附带的文件。"`。
  - `history`：可选历史对话数组，保留最近 10 条有效 `user` / `assistant` 文本记录。
  - `attachments`：可选混合附件数组，支持以下两种对象混合提交：
    - 文本附件：`{ name: string, content: string }`（`name` 非空、`content` 为非空有效文本且不含 `\0`）。
    - 二进制附件：`{ name: string, mimeType: string, dataB64: string }`（`name` 非空、`mimeType` 命中白名单、`dataB64` 为完整无截断纯 Base64）。
  - 同一附件对象禁止同时提供 `content` 与 `dataB64`；仅有 `name` / `size` 而无正文或字节数据的占位项一律拒绝。

## 2. 服务端限额与字节完整性校验

所有校验在发起任何模型请求前完成，任一项不通过即返回 `400` JSON（附稳定 `reason` 与大白话中文 `error`），阻止整批发送、保留草稿、绝不降级发一半：

| 校验项 | 约定上限 / 规则 | 错误 `reason` |
|---|---|---|
| 附件总数量 | 最多 **8 个**（文字与二进制合并计数） | `too_many_attachments` |
| 单个二进制附件 | 解码后真实字节数不超过 **8 MiB**（`8,388,608 B`） | `binary_attachment_too_large` |
| 全部二进制附件合计 | 解码后真实字节总和不超过 **12 MiB**（`12,582,912 B`） | `total_binary_too_large` |
| 可见文字合计 | 正文与所有文本附件按 `[文件：<name>]\n<content>` 以 `\n\n` 拼接后不超过 **100,000 字符** | `text_too_long` |
| 允许的二进制 MIME | 仅 `image/png`、`image/jpeg`、`image/webp`、`application/pdf`（小写归一化） | `unsupported_mime_type` |
| Base64 完整性 | 仅允许标准 Base64 字符集与有效填充，长度须为 4 的倍数且 `Buffer.from(clean, "base64").toString("base64") === clean`，拦截非法字符与截断 | `invalid_base64` |
| 真实字节魔数校验 | 解码后校验真实字节头与完整性，确保与声明 `mimeType` 一致：<br>- `image/png`：`89 50 4E 47 0D 0A 1A 0A`（至少 16 B；若含标准 `IHDR` 块则须包含 `IEND` 结束块，防截断 PNG）<br>- `image/jpeg`：`FF D8 FF` 开头（至少 4 B）且尾部 32 B 内包含 `FF D9` 结束标记（防截断 JPEG）<br>- `image/webp`：`RIFF` + 偏移 8 处 `WEBP`（至少 12 B，若声明的 RIFF 长度非零则不得超出实际字节）<br>- `application/pdf`：`%PDF-` 开头（至少 10 B）且末尾 1024 B 内包含 `%%EOF`（防截断 PDF） | `mime_magic_mismatch` |

## 3. 协议能力判定与阻止整批原则

直连模型仅依据当前用户已选配置 `cfg`（`provider` 与 `model`）进行协议能力判定，绝不把私有素材改投给其他模型提供方或本机宿主：

- **支持文字 + PNG/JPEG/WebP + PDF**：
  - `gemini`（Google Gemini `generateContent`）
  - `anthropic`（Anthropic `messages`）
  - `openai`（OpenAI `chat/completions`；显式旧纯文本模型如 `gpt-3.5-*` / `davinci*` / `babbage*` 除外）
- **仅支持文字（兼容 `{ name, content }` 文本附件）**：
  - `deepseek`、`moonshot`、`zhipu`、`qwen` 及未知提供方。
- 当请求包含图片或 PDF，而当前所选协议/模型不支持对应附件类型时，服务端在调用 `fetch` 前直接返回 `400`（`reason: "unsupported_media_protocol"`），阻止整批请求、保留原草稿、不触发记忆写入、不改投其他协议。

## 4. 三大直连协议的正规请求体形状

- **纯文字或仅含文本附件**：沿用原有字符串消息形状，确保既有文本流程零回归。
- **包含图片或 PDF 时**：正文与所有文本附件先按 `[文件：<name>]\n<content>` 全文拼接为 `combinedText`（原样保留尾句），再按用户提交顺序拼装二进制媒体块：

### 4.1 Gemini（`POST {base}/models/{model}:generateContent`）

Headers：`content-type: application/json`、`x-goog-api-key: <apiKey>`。当前轮 `contents` 末项为 `role: "user"`，其 `parts` 数组为：

```json
[
  { "text": "<combinedText>" },
  { "inlineData": { "mimeType": "image/png", "data": "<cleanBase64>" } },
  { "inlineData": { "mimeType": "application/pdf", "data": "<cleanBase64>" } }
]
```

### 4.2 Anthropic（`POST {base}/messages`）

Headers：`content-type: application/json`、`x-api-key: <apiKey>`、`anthropic-version: 2023-06-01`。当前轮 `messages` 末项为 `role: "user"`，其 `content` 数组为：

```json
[
  { "type": "text", "text": "<combinedText>" },
  {
    "type": "image",
    "source": { "type": "base64", "media_type": "image/png", "data": "<cleanBase64>" }
  },
  {
    "type": "document",
    "title": "report.pdf",
    "source": { "type": "base64", "media_type": "application/pdf", "data": "<cleanBase64>" }
  }
]
```

### 4.3 OpenAI（`POST {base}/chat/completions`）

Headers：`content-type: application/json`、`authorization: Bearer <apiKey>`。当前轮 `messages` 末项为 `role: "user"`，其 `content` 数组为：

```json
[
  { "type": "text", "text": "<combinedText>" },
  {
    "type": "image_url",
    "image_url": { "url": "data:image/png;base64,<cleanBase64>" }
  },
  {
    "type": "file",
    "file": {
      "filename": "report.pdf",
      "file_data": "data:application/pdf;base64,<cleanBase64>"
    }
  }
]
```

## 5. 响应字段与隔离验证约定

- 响应保留原有字段：`{ ok: true, reply, provider, providerName, model, savedMemory, memoryAssembled }`，并附加轻量统计 `attachmentsAccepted: { total, textCount, binaryCount, binaryBytes }`（绝不回显 API Key 或原始 Base64）。
- 全部自动化测试仅使用本地合成图片、合成 PDF、合成文本与注入的 `fetch` 替身完成，不接触真实密钥、真实模型服务、用户前台或实机。
