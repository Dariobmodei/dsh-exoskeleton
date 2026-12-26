/**
 * Direct-model mixed text + image/PDF attachment validation and protocol adaptation
 * (`daemon/direct-media.mjs`).
 *
 * Pure Node ESM, zero external dependencies:
 * - Validates mixed `{ name, content }` text attachments and `{ name, mimeType, dataB64 }`
 *   PNG / JPEG / WebP / PDF binary attachments against strict counts, byte/char budgets,
 *   canonical Base64 integrity, and real magic bytes / truncation checks.
 * - Adapts validated drafts to official Gemini, Anthropic, and OpenAI direct request shapes.
 * - Fails closed for protocols/models that do not support selected binary attachments:
 *   blocks the whole batch before any network call and never reroutes to another provider.
 */

export const MAX_DIRECT_ATTACHMENTS = 8;
export const MAX_SINGLE_BINARY_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_BINARY_BYTES = 12 * 1024 * 1024;
export const MAX_DIRECT_TEXT_CHARS = 100_000;
export const MAX_DIRECT_BODY_BYTES = 20 * 1024 * 1024;

export const ALLOWED_BINARY_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
]);

const MAX_SINGLE_B64_CHARS = Math.ceil(MAX_SINGLE_BINARY_BYTES / 3) * 4 + 4;
const B64_CANONICAL_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR_TAG = Buffer.from("IHDR", "ascii");
const IEND_TAG = Buffer.from("IEND", "ascii");
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const PDF_MAGIC = Buffer.from("%PDF-", "ascii");
const OPENAI_TEXT_ONLY_MODEL_RE = /^(gpt-3\.5|davinci|babbage|curie|ada|text-embedding|whisper|tts)/i;

export class DirectMediaError extends Error {
  constructor(reason, message, status = 400, details = undefined) {
    super(message);
    this.name = "DirectMediaError";
    this.reason = reason;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

function cleanName(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(/[\r\n\0]+/g, " ").trim();
  return cleaned.length > 240 ? cleaned.slice(0, 240) : cleaned;
}

function decodeStrictBase64(raw, fileName) {
  if (typeof raw !== "string") {
    throw new DirectMediaError("invalid_base64", `附件「${fileName}」缺少有效的字节内容，整批未发送。`);
  }
  const compact = raw.replace(/[\r\n\t ]+/g, "");
  if (!compact) {
    throw new DirectMediaError("invalid_base64", `附件「${fileName}」内容为空，整批未发送。`);
  }
  if (compact.length > MAX_SINGLE_B64_CHARS) {
    throw new DirectMediaError(
      "binary_attachment_too_large",
      `附件「${fileName}」超过单个 8 MiB 上限，整批未发送，草稿已保留。`,
    );
  }
  if (compact.length % 4 !== 0 || !B64_CANONICAL_RE.test(compact)) {
    throw new DirectMediaError(
      "invalid_base64",
      `附件「${fileName}」编码损坏或已截断，整批未发送，草稿已保留。`,
    );
  }
  const buf = Buffer.from(compact, "base64");
  if (buf.length === 0 || buf.toString("base64") !== compact) {
    throw new DirectMediaError(
      "invalid_base64",
      `附件「${fileName}」编码不完整或已截断，整批未发送，草稿已保留。`,
    );
  }
  return { buf, cleanB64: compact };
}

export function verifyBinaryMagic(mimeType, buf, fileName = "附件") {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw new DirectMediaError("mime_magic_mismatch", `附件「${fileName}」没有有效字节数据，整批未发送。`);
  }
  if (mimeType === "image/png") {
    if (buf.length < 16 || buf.subarray(0, 8).compare(PNG_MAGIC) !== 0) {
      throw new DirectMediaError("mime_magic_mismatch", `附件「${fileName}」并非有效的 PNG 图片，整批未发送。`);
    }
    const hasIhdr = buf.length >= 16 && buf.subarray(12, 16).compare(IHDR_TAG) === 0;
    if (hasIhdr && (buf.length < 33 || buf.lastIndexOf(IEND_TAG) < 0)) {
      throw new DirectMediaError("mime_magic_mismatch", `PNG 图片「${fileName}」文件不完整或已截断，整批未发送。`);
    }
    return;
  }
  if (mimeType === "image/jpeg") {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
      throw new DirectMediaError("mime_magic_mismatch", `附件「${fileName}」并非有效的 JPEG 图片，整批未发送。`);
    }
    const tail = buf.subarray(Math.max(3, buf.length - 32));
    if (tail.lastIndexOf(JPEG_EOI) < 0) {
      throw new DirectMediaError("mime_magic_mismatch", `JPEG 图片「${fileName}」文件不完整或已截断，整批未发送。`);
    }
    return;
  }
  if (mimeType === "image/webp") {
    if (
      buf.length < 12 ||
      buf.toString("ascii", 0, 4) !== "RIFF" ||
      buf.toString("ascii", 8, 12) !== "WEBP"
    ) {
      throw new DirectMediaError("mime_magic_mismatch", `附件「${fileName}」并非有效的 WebP 图片，整批未发送。`);
    }
    const riffSize = buf.readUInt32LE(4);
    if (riffSize > 0 && riffSize + 8 > buf.length) {
      throw new DirectMediaError("mime_magic_mismatch", `WebP 图片「${fileName}」文件不完整或已截断，整批未发送。`);
    }
    return;
  }
  if (mimeType === "application/pdf") {
    if (buf.length < 10 || buf.subarray(0, 5).compare(PDF_MAGIC) !== 0) {
      throw new DirectMediaError("mime_magic_mismatch", `附件「${fileName}」并非有效的 PDF 文档，整批未发送。`);
    }
    const tailText = buf.subarray(Math.max(5, buf.length - 1024)).toString("latin1");
    if (!tailText.includes("%%EOF")) {
      throw new DirectMediaError("mime_magic_mismatch", `PDF 文档「${fileName}」文件不完整或已截断，整批未发送。`);
    }
    return;
  }
  throw new DirectMediaError(
    "unsupported_mime_type",
    `暂不支持附件「${fileName}」的类型（${mimeType}），仅支持 PNG、JPEG、WebP、PDF 与文本文件。`,
  );
}

/**
 * Validate and normalize `POST /api/exoskeleton/desktop/direct-chat` body.
 * Preserves exact whole-text formatting (`[文件：<name>]\n<content>`) and final sentence.
 */
export function prepareDirectDraft(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new DirectMediaError("invalid_body", "请求内容格式不对，整批未发送。");
  }
  const rawMessage = typeof body.message === "string"
    ? body.message.trim()
    : (typeof body.text === "string" ? body.text.trim() : "");

  if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
    throw new DirectMediaError("invalid_attachment", "附件列表格式不对，整批未发送。");
  }
  const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];

  if (!rawMessage && rawAttachments.length === 0) {
    throw new DirectMediaError("empty_input", "请输入想说的内容");
  }
  if (rawAttachments.length > MAX_DIRECT_ATTACHMENTS) {
    throw new DirectMediaError(
      "too_many_attachments",
      `单次最多附带 ${MAX_DIRECT_ATTACHMENTS} 个附件（当前 ${rawAttachments.length} 个），整批未发送，草稿已保留。`,
    );
  }

  const textAttachments = [];
  const binaryAttachments = [];
  let totalBinaryBytes = 0;

  for (let i = 0; i < rawAttachments.length; i += 1) {
    const item = rawAttachments[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new DirectMediaError("invalid_attachment", `第 ${i + 1} 个附件格式不对，整批未发送。`);
    }
    const name = cleanName(item.name);
    if (!name) {
      throw new DirectMediaError("invalid_attachment", `第 ${i + 1} 个附件缺少文件名，整批未发送。`);
    }

    const hasContent = Object.prototype.hasOwnProperty.call(item, "content") && item.content !== undefined && item.content !== null;
    const hasDataB64 = Object.prototype.hasOwnProperty.call(item, "dataB64") && item.dataB64 !== undefined && item.dataB64 !== null;
    const rawMime = typeof item.mimeType === "string" ? item.mimeType.trim().toLowerCase() : "";

    if (hasContent && hasDataB64) {
      throw new DirectMediaError("invalid_attachment", `附件「${name}」同时包含文本与二进制字段，格式冲突，整批未发送。`);
    }

    if (!hasContent && !hasDataB64) {
      throw new DirectMediaError("invalid_attachment", `附件「${name}」尚未读取内容，整批未发送，草稿已保留。`);
    }

    if (hasContent) {
      if (rawMime && (ALLOWED_BINARY_MIMES.has(rawMime) || rawMime.startsWith("image/") || rawMime === "application/pdf")) {
        throw new DirectMediaError("invalid_attachment", `图片或 PDF 附件「${name}」必须提供真实字节内容，不能以纯文本代替，整批未发送。`);
      }
      if (typeof item.content !== "string" || !item.content.trim() || item.content.includes("\0")) {
        throw new DirectMediaError("invalid_attachment", `文本附件「${name}」没有有效可读文字，整批未发送，草稿已保留。`);
      }
      textAttachments.push({ kind: "text", name, content: item.content });
      continue;
    }

    // Binary attachment: { name, mimeType, dataB64 }
    if (!rawMime || !ALLOWED_BINARY_MIMES.has(rawMime)) {
      throw new DirectMediaError(
        "unsupported_mime_type",
        `附件「${name}」的类型（${rawMime || "未知"}）暂不支持，仅支持 PNG、JPEG、WebP、PDF 与文本文件，整批未发送。`,
      );
    }
    const { buf, cleanB64 } = decodeStrictBase64(item.dataB64, name);
    if (buf.length > MAX_SINGLE_BINARY_BYTES) {
      throw new DirectMediaError(
        "binary_attachment_too_large",
        `附件「${name}」超过单个 8 MiB 上限，整批未发送，草稿已保留。`,
      );
    }
    totalBinaryBytes += buf.length;
    if (totalBinaryBytes > MAX_TOTAL_BINARY_BYTES) {
      throw new DirectMediaError(
        "total_binary_too_large",
        `图片和 PDF 附件合计超过 12 MiB 上限，整批未发送，草稿已保留。`,
      );
    }
    verifyBinaryMagic(rawMime, buf, name);
    binaryAttachments.push({
      kind: rawMime === "application/pdf" ? "pdf" : "image",
      name,
      mimeType: rawMime,
      dataB64: cleanB64,
      bytes: buf.length,
    });
  }

  const textParts = [];
  if (rawMessage) textParts.push(rawMessage);
  for (const t of textAttachments) {
    textParts.push(`[文件：${t.name}]\n${t.content}`);
  }
  const combinedText = textParts.length > 0 ? textParts.join("\n\n") : "请查看附带的文件。";

  if (combinedText.length > MAX_DIRECT_TEXT_CHARS) {
    throw new DirectMediaError(
      "text_too_long",
      `正文和文本附件合计超过 ${MAX_DIRECT_TEXT_CHARS} 字符（当前 ${combinedText.length} 字符），整批未发送，草稿已保留。`,
    );
  }

  return {
    message: rawMessage,
    combinedText,
    textAttachments,
    binaryAttachments,
    summary: {
      total: textAttachments.length + binaryAttachments.length,
      textCount: textAttachments.length,
      binaryCount: binaryAttachments.length,
      binaryBytes: totalBinaryBytes,
    },
  };
}

export function getDirectMediaCapabilities(cfg = {}) {
  const provider = String(cfg?.provider || "").trim().toLowerCase();
  const model = String(cfg?.model || "").trim();
  if (provider === "gemini") return { provider: "gemini", text: true, image: true, pdf: true };
  if (provider === "anthropic") return { provider: "anthropic", text: true, image: true, pdf: true };
  if (provider === "openai") {
    const textOnly = OPENAI_TEXT_ONLY_MODEL_RE.test(model);
    return { provider: "openai", text: true, image: !textOnly, pdf: !textOnly };
  }
  return { provider: provider || "unknown", text: true, image: false, pdf: false };
}

export function assertProtocolSupportsDraft(cfg, draft) {
  const binaries = Array.isArray(draft?.binaryAttachments) ? draft.binaryAttachments : [];
  if (binaries.length === 0) return getDirectMediaCapabilities(cfg);

  const caps = getDirectMediaCapabilities(cfg);
  const needImage = binaries.some((b) => b.kind === "image");
  const needPdf = binaries.some((b) => b.kind === "pdf");
  const unsupportedKinds = [];
  if (needImage && !caps.image) unsupportedKinds.push("图片");
  if (needPdf && !caps.pdf) unsupportedKinds.push("PDF");

  if (unsupportedKinds.length > 0) {
    const label = cfg?.providerName || cfg?.provider || "当前直连模型";
    const modelLabel = cfg?.model ? `（${cfg.model}）` : "";
    throw new DirectMediaError(
      "unsupported_media_protocol",
      `当前所选直连模型 ${label}${modelLabel} 不支持发送${unsupportedKinds.join("和")}附件，已阻止整批发送并保留草稿，不会改投其他模型。`,
      400,
      { provider: caps.provider, model: String(cfg?.model || ""), unsupportedKinds },
    );
  }
  return caps;
}

/**
 * Build the exact HTTP `{ url, headers, body }` request for Gemini, Anthropic, or OpenAI-compatible
 * direct models. Enforces protocol capability before constructing any payload.
 */
export function buildDirectModelRequest({ cfg, systemPrompt, history = [], draft }) {
  if (!cfg || typeof cfg !== "object" || !cfg.baseUrl || !cfg.apiKey) {
    throw new DirectMediaError("not_configured", "还没有配置完整的模型接入信息。");
  }
  assertProtocolSupportsDraft(cfg, draft);

  const base = String(cfg.baseUrl).replace(/\/+$/, "");
  const provider = String(cfg.provider || "").trim().toLowerCase();
  const safeHistory = (Array.isArray(history) ? history : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content }));
  const binaries = draft.binaryAttachments || [];

  if (provider === "gemini") {
    const userParts = [{ text: draft.combinedText }];
    for (const att of binaries) {
      userParts.push({
        inlineData: {
          mimeType: att.mimeType,
          data: att.dataB64,
        },
      });
    }
    return {
      url: `${base}/models/${encodeURIComponent(cfg.model)}:generateContent`,
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": cfg.apiKey,
      },
      body: {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [
          ...safeHistory.map((m) => ({
            role: m.role === "assistant" ? "model" : "user",
            parts: [{ text: m.content }],
          })),
          { role: "user", parts: userParts },
        ],
      },
    };
  }

  if (provider === "anthropic") {
    let userContent;
    if (binaries.length === 0) {
      userContent = draft.combinedText;
    } else {
      userContent = [{ type: "text", text: draft.combinedText }];
      for (const att of binaries) {
        if (att.kind === "pdf") {
          userContent.push({
            type: "document",
            title: att.name,
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: att.dataB64,
            },
          });
        } else {
          userContent.push({
            type: "image",
            source: {
              type: "base64",
              media_type: att.mimeType,
              data: att.dataB64,
            },
          });
        }
      }
    }
    return {
      url: `${base}/messages`,
      headers: {
        "content-type": "application/json",
        "x-api-key": cfg.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: {
        model: cfg.model,
        max_tokens: 1024,
        system: systemPrompt,
        messages: [
          ...safeHistory.map((m) => ({ role: m.role, content: m.content })),
          { role: "user", content: userContent },
        ],
      },
    };
  }

  // OpenAI and OpenAI-compatible pure-text providers (binaries already gated above)
  let userContent;
  if (binaries.length === 0) {
    userContent = draft.combinedText;
  } else {
    userContent = [{ type: "text", text: draft.combinedText }];
    for (const att of binaries) {
      if (att.kind === "pdf") {
        userContent.push({
          type: "file",
          file: {
            filename: att.name,
            file_data: `data:application/pdf;base64,${att.dataB64}`,
          },
        });
      } else {
        userContent.push({
          type: "image_url",
          image_url: {
            url: `data:${att.mimeType};base64,${att.dataB64}`,
          },
        });
      }
    }
  }

  const url = /\/chat\/completions$/i.test(base)
    ? base
    : (/\/v\d+$/i.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`);

  return {
    url,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: {
      model: cfg.model,
      messages: [
        { role: "system", content: systemPrompt },
        ...safeHistory,
        { role: "user", content: userContent },
      ],
      temperature: 0.4,
    },
  };
}

export function extractDirectModelReply(provider, data) {
  const p = String(provider || "").trim().toLowerCase();
  if (p === "gemini") {
    const parts = data?.candidates?.[0]?.content?.parts;
    return Array.isArray(parts) ? parts.map((x) => x?.text || "").join("").trim() : "";
  }
  if (p === "anthropic") {
    return Array.isArray(data?.content) ? data.content.map((b) => b?.text || "").join("").trim() : "";
  }
  const msgContent = data?.choices?.[0]?.message?.content;
  let text = "";
  if (typeof msgContent === "string") {
    text = msgContent;
  } else if (Array.isArray(msgContent)) {
    text = msgContent.map((b) => (typeof b === "string" ? b : (b?.text || ""))).join("");
  } else if (typeof data?.output_text === "string") {
    text = data.output_text;
  }
  const trimmed = text.trim();
  return trimmed.length > 8000 ? trimmed.slice(0, 8000) : trimmed;
}

export async function callDirectModel({ cfg, systemPrompt, history = [], draft, fetchImpl, timeoutMs = 30_000 }) {
  const spec = buildDirectModelRequest({ cfg, systemPrompt, history, draft });
  if (typeof fetchImpl !== "function") {
    throw new DirectMediaError("fetch_unavailable", "当前环境无法发起网络请求", 500);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(spec.url, {
      method: "POST",
      signal: ctrl.signal,
      headers: spec.headers,
      body: JSON.stringify(spec.body),
    });
    if (!res?.ok) {
      throw new DirectMediaError("upstream_error", `模型接口返回状态 ${res?.status || 0}`, 400);
    }
    const data = await res.json();
    return extractDirectModelReply(cfg.provider, data);
  } finally {
    clearTimeout(timer);
  }
}

export async function readDirectJsonBody(req, maxBytes = MAX_DIRECT_BODY_BYTES) {
  const raw = req?.body;
  if (raw !== undefined) {
    const p = typeof raw === "string" ? (raw.trim() ? JSON.parse(raw) : {}) : raw;
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      throw new DirectMediaError("invalid_body", "请求内容格式不对");
    }
    return p;
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    bytes += buf.length;
    if (bytes > maxBytes) {
      throw new DirectMediaError("payload_too_large", "请求内容过大，整批未发送。", 413);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new DirectMediaError("invalid_json", "请求内容不是有效的 JSON 格式");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DirectMediaError("invalid_body", "请求内容格式不对");
  }
  return parsed;
}
