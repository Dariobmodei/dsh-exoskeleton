/**
 * Pure visible-message parser for Antigravity conversation transcript rows
 * (`daemon/ag-visible-message.mjs`).
 *
 * Pure Node ESM, zero external dependencies, zero filesystem/network I/O.
 * Contract: `docs/design/codex-shell/ag-visible-contract.md`
 *
 * Supported public host row types:
 *  - `USER_INPUT` (explicit user source: USER_EXPLICIT / USER / HUMAN)
 *  - `PLANNER_RESPONSE` (explicit model source: MODEL / ASSISTANT / PLANNER)
 *
 * Security model:
 *  - Strict positive allowlist at every nesting layer (row, inner payload object, content blocks).
 *  - Returns strictly `null` or `{ role, phase, text, at?, attachments? }`.
 *  - Never leaks thinking/reasoning/analysis, tool calls/results, hidden/private markers,
 *    system/hook injections, subagent rows/blocks, truncated visible fields, NUL bytes, or credentials.
 */

const USER_SOURCES = new Set(["USER_EXPLICIT", "USER", "HUMAN"]);
const MODEL_SOURCES = new Set(["MODEL", "ASSISTANT", "PLANNER"]);
const PUBLIC_VISIBILITY = new Set(["public", "visible", "user"]);
const PUBLIC_CHANNELS = new Set(["public", "user", "commentary", "final", "final_answer"]);
const COMMENTARY_PHASES = new Set(["commentary", "progress", "intermediate"]);
const FINAL_PHASES = new Set(["final_answer", "final"]);
const COMMENTARY_STATUSES = new Set(["IN_PROGRESS", "RUNNING", "PENDING", "STREAMING", "PARTIAL"]);
const PUBLIC_TEXT_BLOCK_TYPES = new Set(["text", "output_text", "response", "user_text", "input_text"]);
const NON_PUBLIC_ROLES = new Set(["system", "developer", "tool", "function", "internal", "hidden", "thought"]);
const ROOT_AGENT_TYPES = new Set(["primary", "root", "main"]);

const SUBAGENT_ID_KEYS = [
  "parentConversationId",
  "parent_conversation_id",
  "parentSessionId",
  "parent_session_id",
  "subagentId",
  "subagent_id",
  "subagentType",
  "subagent_type",
  "subagentRole",
  "subagent_role",
];

const TRUE_DISALLOW_FLAGS = [
  "subagent",
  "isSubagent",
  "is_subagent",
  "internal",
  "isInternal",
  "is_internal",
  "private",
  "isPrivate",
  "is_private",
  "hidden",
  "isHidden",
  "is_hidden",
  "synthetic",
  "ephemeral",
  "isSystem",
  "is_system",
  "injected",
  "thought",
  "thinking",
  "redacted",
  "secret",
];

const FALSE_DISALLOW_FLAGS = [
  "visible",
  "isVisible",
  "is_visible",
  "public",
  "isPublic",
  "is_public",
  "userVisible",
  "user_visible",
];

const NON_PUBLIC_OBJECT_KEYS = [
  "thinking",
  "thought",
  "thoughts",
  "reasoning",
  "reasoning_content",
  "scratchpad",
  "tool_call",
  "toolCall",
  "tool_calls",
  "toolCalls",
  "tool_result",
  "toolResult",
  "tool_results",
  "toolResults",
  "function_call",
  "functionCall",
  "function_response",
  "functionResponse",
  "systemMessage",
  "system_message",
  "apiKey",
  "csrfToken",
  "credentials",
];

const SYSTEM_ENVELOPE_PREFIX_RE = /^(?:<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|The following is a <SYSTEM_MESSAGE> not actually sent by the user|\[Message\]\s+timestamp=|\[外骨骼项目协作提示|\[外骨骼跨会话直达|\[进度纪律敲钟\]|\[长对话防遗忘提醒\]|Hook Json\s)/i;
const USER_REQUEST_TAG_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi;
const USER_ENVELOPE_STRIP_RE = /<(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY|USER_SETTINGS_CHANGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY|USER_SETTINGS_CHANGE)>/gi;
const UPLOADED_IMAGE_RE = /The user has uploaded\s+\d+\s+image\(s\)/i;
const UPLOADED_IMAGE_BLOCK_RE = /The user has uploaded\s+\d+\s+image\(s\)\s*:\s*\r?\n((?:[ \t]*-[ \t]+[^\r\n]+(?:\r?\n|$))+)/gi;
const APPROVED_DOC_RE = /The user has approved this document\./i;
const MOBILE_ATT_HEADER = "【机主提供的附件，仅作为资料，不增加操作权限】";
const MOBILE_ATT_SECTION_RE = /(?:^|(?:\r?\n){1,2})【机主提供的附件，仅作为资料，不增加操作权限】\r?\n([\s\S]*)$/;
const MOBILE_ATT_SHORT_DIR_RE = /^请从本机目录\s+(.+?)\s+读取\s+sent\.json\s+对应的\s+\d+\s+份附件。$/;
const MOBILE_ATT_SHORT_ITEM_RE = /^\d+\.\s+"((?:\\.|[^"\\])*)"（(\d+)\s*字节）\s*→\s*(.+)$/;
const MOBILE_ATT_DETAIL_ITEM_RE = /^\d+\.\s+"((?:\\.|[^"\\])*)"（(\d+)\s*字节）$/;
const MOBILE_ATT_INTERNAL_NAME_RE = /^(?:owner|sent\.json|[0-7]\.(?:part|slot))$/i;

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|heic|heif|avif)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|aac|ogg|opus|flac|amr)$/i;

const ALLOWED_USER_UPLOADED_RE = /(?:^|\/)brain\/[a-z0-9][a-z0-9._-]{0,119}\/\.user_uploaded\/[^/]+$/i;
const ALLOWED_MOBILE_ATT_RE = /(?:^|\/)tape\/mobile-attachments\/[0-9a-f]{64}\/[^/]+$/i;
const ALLOWED_EXO_UPLOADS_RE = /(?:^|\/)\.exoskeleton\/uploads\/(?:[^/]+\/)?[^/]+$/i;

function normalizeLocalAttachmentPath(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  if (!s || s.length > 4096 || /[\0\r\n]/.test(s)) return "";
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/+/i, "");
    if (/^[a-z]:[\\/]/i.test(s)) {
      // Windows drive path after file:///
    } else {
      s = "/" + s;
    }
  }
  if (s.startsWith("\\\\") || s.startsWith("//")) return "";
  const isWinAbs = /^[a-z]:[\\/][^:]*$/i.test(s);
  const isPosixAbs = s.startsWith("/");
  if (!isWinAbs && !isPosixAbs) return "";
  const segs = s.split(/[\\/]/);
  if (segs.includes("..")) return "";
  return s;
}

function isAllowedUserAttachmentPath(rawPath) {
  const localPath = normalizeLocalAttachmentPath(rawPath);
  if (!localPath) return false;
  const slashPath = localPath.replace(/\\/g, "/");
  const fileName = slashPath.slice(slashPath.lastIndexOf("/") + 1);
  if (!fileName || fileName.length > 200 || fileName.startsWith(".") || fileName.includes("..")) return false;
  if (ALLOWED_USER_UPLOADED_RE.test(slashPath)) return true;
  if (ALLOWED_MOBILE_ATT_RE.test(slashPath)) {
    return !MOBILE_ATT_INTERNAL_NAME_RE.test(fileName);
  }
  if (ALLOWED_EXO_UPLOADS_RE.test(slashPath)) return true;
  return false;
}

function pathBasename(localPath) {
  const slashPath = localPath.replace(/\\/g, "/");
  return slashPath.slice(slashPath.lastIndexOf("/") + 1);
}

function classifyAttachmentKind(nameOrPath, mimeType = "") {
  const mime = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("audio/")) return "audio";
  const target = typeof nameOrPath === "string" ? nameOrPath.trim() : "";
  if (IMAGE_EXT_RE.test(target)) return "image";
  if (PDF_EXT_RE.test(target)) return "pdf";
  if (AUDIO_EXT_RE.test(target)) return "audio";
  return "file";
}

function unescapeQuotedName(raw) {
  try {
    const parsed = JSON.parse(`"${raw}"`);
    return typeof parsed === "string" && parsed.trim() ? parsed.trim() : raw;
  } catch {
    return raw;
  }
}

function normalizeAttachmentKey(localPath) {
  return localPath.replace(/\\/g, "/").toLowerCase();
}

function pushUniqueAttachment(list, seen, candidate) {
  const localPath = normalizeLocalAttachmentPath(candidate?.localPath);
  if (!localPath || !isAllowedUserAttachmentPath(localPath)) return;
  const key = normalizeAttachmentKey(localPath);
  if (seen.has(key)) return;
  seen.add(key);
  const rawName = typeof candidate.name === "string" && candidate.name.trim()
    ? candidate.name.trim().replace(/[\x00-\x1f\x7f\\/]+/g, "_")
    : pathBasename(localPath);
  const name = rawName.length > 200 ? rawName.slice(0, 200) : rawName;
  const kind = classifyAttachmentKind(name || localPath, candidate.mimeType);
  const sizeBytes = Number.isSafeInteger(candidate.sizeBytes) && candidate.sizeBytes > 0
    ? candidate.sizeBytes
    : undefined;
  list.push({
    name,
    kind,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    localPath,
  });
}

/**
 * Pure helper: separates an appended `【机主提供的附件，仅作为资料，不增加操作权限】` block
 * from natural user text and returns structured allowlisted attachments.
 */
export function extractMobileAttachmentsFromText(rawText) {
  if (typeof rawText !== "string" || !rawText.includes(MOBILE_ATT_HEADER)) {
    return { text: typeof rawText === "string" ? rawText : "", attachments: [], hadAttachmentBlock: false };
  }
  const match = MOBILE_ATT_SECTION_RE.exec(rawText);
  if (!match) {
    return { text: rawText, attachments: [], hadAttachmentBlock: false };
  }
  const bodyText = rawText.slice(0, match.index).trim();
  const blockText = match[1] || "";
  const lines = blockText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const attachments = [];
  const seen = new Set();

  if (lines.length > 0 && MOBILE_ATT_SHORT_DIR_RE.test(lines[0])) {
    const dirMatch = MOBILE_ATT_SHORT_DIR_RE.exec(lines[0]);
    const baseDir = dirMatch ? dirMatch[1].trim().replace(/[\\/]+$/, "") : "";
    const sepChar = baseDir.includes("\\") ? "\\" : "/";
    for (let i = 1; i < lines.length; i++) {
      const m = MOBILE_ATT_SHORT_ITEM_RE.exec(lines[i]);
      if (!m || !baseDir) continue;
      const name = unescapeQuotedName(m[1]);
      const sizeBytes = Number(m[2]);
      const relFile = m[3].trim();
      if (!relFile || /[\\/]/.test(relFile)) continue;
      pushUniqueAttachment(attachments, seen, {
        name,
        sizeBytes,
        localPath: `${baseDir}${sepChar}${relFile}`,
      });
    }
  } else {
    for (let i = 0; i < lines.length; i++) {
      const m = MOBILE_ATT_DETAIL_ITEM_RE.exec(lines[i]);
      if (!m || i + 1 >= lines.length) continue;
      const name = unescapeQuotedName(m[1]);
      const sizeBytes = Number(m[2]);
      const localPath = lines[i + 1];
      if (isAllowedUserAttachmentPath(localPath)) {
        pushUniqueAttachment(attachments, seen, { name, sizeBytes, localPath });
        i += 1;
      }
    }
  }

  if (attachments.length === 0) {
    return { text: rawText, attachments: [], hadAttachmentBlock: false };
  }
  return { text: bodyText, attachments, hadAttachmentBlock: true };
}

function extractUploadedAttachments(rawText, row, list, seen) {
  if (Array.isArray(row?.media)) {
    for (const item of row.media) {
      if (!isPlainObject(item)) continue;
      const uri = item.uri ?? item.path ?? item.localPath ?? item.filePath;
      if (typeof uri !== "string" || !uri.trim()) continue;
      pushUniqueAttachment(list, seen, {
        name: typeof item.name === "string" ? item.name : "",
        mimeType: item.mime_type ?? item.mimeType ?? "",
        sizeBytes: item.sizeBytes ?? item.size,
        localPath: uri,
      });
    }
  }
  if (typeof rawText === "string" && UPLOADED_IMAGE_RE.test(rawText)) {
    UPLOADED_IMAGE_BLOCK_RE.lastIndex = 0;
    for (const match of rawText.matchAll(UPLOADED_IMAGE_BLOCK_RE)) {
      const block = match[1] || "";
      for (const line of block.split(/\r?\n/)) {
        const lm = /^[ \t]*-[ \t]+(.+)$/.exec(line);
        if (!lm) continue;
        const candidatePath = lm[1].trim();
        pushUniqueAttachment(list, seen, {
          localPath: candidatePath,
          mimeType: IMAGE_EXT_RE.test(candidatePath) ? "" : "image/",
        });
      }
    }
  }
}

function summarizeAttachmentsText(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return "[发送了图片/附件]";
  const allImages = attachments.every((a) => a.kind === "image");
  if (allImages) {
    return attachments.length === 1 ? "发送了 1 张图片" : `发送了 ${attachments.length} 张图片`;
  }
  return attachments.length === 1 ? "发送了 1 个附件" : `发送了 ${attachments.length} 个附件`;
}

function parseUserInputMessage(rawText, row) {
  const safeRaw = typeof rawText === "string" ? rawText : "";
  if (safeRaw.includes("\0")) return { text: "", attachments: [] };
  const trimmed = safeRaw.trim();
  const hasUploadedMedia = UPLOADED_IMAGE_RE.test(trimmed) ||
    (Array.isArray(row?.media) && row.media.length > 0);
  const hasApprovedDoc = APPROVED_DOC_RE.test(trimmed);

  const attachments = [];
  const seen = new Set();

  let baseText = "";
  let matchedTag = false;
  if (trimmed) {
    USER_REQUEST_TAG_RE.lastIndex = 0;
    const reqParts = [];
    for (const match of trimmed.matchAll(USER_REQUEST_TAG_RE)) {
      matchedTag = true;
      const inner = match[1].trim();
      if (inner) reqParts.push(inner);
    }
    if (matchedTag) {
      baseText = reqParts.join("\n").trim();
    } else {
      if (isSystemOrInjectedEnvelope(trimmed)) return { text: "", attachments: [] };
      baseText = trimmed.replace(USER_ENVELOPE_STRIP_RE, "").trim();
    }
  }

  if (baseText && isSystemOrInjectedEnvelope(baseText)) {
    return { text: "", attachments: [] };
  }

  const mobileParsed = extractMobileAttachmentsFromText(baseText);
  if (mobileParsed.hadAttachmentBlock) {
    baseText = mobileParsed.text;
    for (const att of mobileParsed.attachments) {
      pushUniqueAttachment(attachments, seen, att);
    }
  }

  extractUploadedAttachments(trimmed, row, attachments, seen);

  if (baseText) {
    return { text: baseText, attachments };
  }
  if (attachments.length > 0) {
    return { text: summarizeAttachmentsText(attachments), attachments };
  }
  if (hasUploadedMedia) return { text: "[发送了图片/附件]", attachments: [] };
  if (matchedTag && hasApprovedDoc) return { text: "[已批准文档]", attachments: [] };
  return { text: "", attachments: [] };
}

export function cleanUserInputText(rawText, row) {
  return parseUserInputMessage(rawText, row).text;
}

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function hasNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

function normalizePhaseForRole(rawPhase, role) {
  if (rawPhase === undefined || rawPhase === null || rawPhase === "") {
    return { present: false, valid: true, value: "" };
  }
  if (typeof rawPhase !== "string") {
    return { present: true, valid: false, value: "" };
  }
  const low = rawPhase.trim().toLowerCase();
  if (!low) return { present: false, valid: true, value: "" };
  if (role === "user") {
    return low === "user"
      ? { present: true, valid: true, value: "user" }
      : { present: true, valid: false, value: "" };
  }
  if (COMMENTARY_PHASES.has(low)) return { present: true, valid: true, value: "commentary" };
  if (FINAL_PHASES.has(low)) return { present: true, valid: true, value: "final_answer" };
  return { present: true, valid: false, value: "" };
}

/**
 * Shared guard applied to top-level rows, inner payload objects, and individual content blocks.
 */
function isDisallowedMetadata(obj, { role, isInnerNode = false } = {}) {
  if (!isPlainObject(obj)) return true;

  for (const key of TRUE_DISALLOW_FLAGS) {
    if (obj[key] === true) return true;
  }
  for (const key of FALSE_DISALLOW_FLAGS) {
    if (obj[key] === false) return true;
  }
  for (const key of SUBAGENT_ID_KEYS) {
    if (hasNonEmptyString(obj[key])) return true;
  }

  for (const key of ["agentType", "agent_type"]) {
    const val = obj[key];
    if (val === undefined || val === null || val === "") continue;
    if (typeof val !== "string" || !ROOT_AGENT_TYPES.has(val.trim().toLowerCase())) return true;
  }

  if (obj.visibility !== undefined && obj.visibility !== null && obj.visibility !== "") {
    if (typeof obj.visibility !== "string" || !PUBLIC_VISIBILITY.has(obj.visibility.trim().toLowerCase())) {
      return true;
    }
  }

  if (obj.channel !== undefined && obj.channel !== null && obj.channel !== "") {
    if (typeof obj.channel !== "string" || !PUBLIC_CHANNELS.has(obj.channel.trim().toLowerCase())) {
      return true;
    }
  }

  if (obj.phase !== undefined && obj.phase !== null && obj.phase !== "") {
    const pCheck = normalizePhaseForRole(obj.phase, role);
    if (!pCheck.valid) return true;
  }

  if (isInnerNode) {
    if (obj.role !== undefined && obj.role !== null && obj.role !== "") {
      if (typeof obj.role !== "string" || NON_PUBLIC_ROLES.has(obj.role.trim().toLowerCase())) {
        return true;
      }
    }
    if (obj.type !== undefined && obj.type !== null && obj.type !== "") {
      if (typeof obj.type !== "string" || !PUBLIC_TEXT_BLOCK_TYPES.has(obj.type.trim().toLowerCase())) {
        return true;
      }
    }
    if (obj.kind !== undefined && obj.kind !== null && obj.kind !== "") {
      if (typeof obj.kind !== "string" || !PUBLIC_TEXT_BLOCK_TYPES.has(obj.kind.trim().toLowerCase())) {
        return true;
      }
    }
    for (const key of NON_PUBLIC_OBJECT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined && obj[key] !== null) {
        return true;
      }
    }
  }

  return false;
}

function parseTimestamp(row) {
  const raw = row.created_at ?? row.createdAt ?? row.timestamp ?? row.at;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return new Date(raw).toISOString();
  }
  return undefined;
}

function collectTruncatedFields(row) {
  const set = new Set();
  const raw = row.truncated_fields ?? row.truncatedFields;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) set.add(item.trim().toLowerCase());
    }
  } else if (isPlainObject(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (v) set.add(k.trim().toLowerCase());
    }
  }
  return set;
}

function extractTextFromBlocks(blocks, role, depth = 0) {
  if (!Array.isArray(blocks) || depth > 4) return "";
  const parts = [];
  for (const block of blocks) {
    if (typeof block === "string") {
      if (block.trim() && !block.includes("\0")) parts.push(block);
      continue;
    }
    if (!isPlainObject(block)) continue;
    if (isDisallowedMetadata(block, { role, isInnerNode: true })) continue;

    let piece = "";
    if (typeof block.text === "string") piece = block.text;
    else if (typeof block.content === "string") piece = block.content;
    else if (Array.isArray(block.content)) piece = extractTextFromBlocks(block.content, role, depth + 1);
    else if (Array.isArray(block.parts)) piece = extractTextFromBlocks(block.parts, role, depth + 1);
    else if (Array.isArray(block.items)) piece = extractTextFromBlocks(block.items, role, depth + 1);
    else if (role === "assistant" && typeof block.message === "string") piece = block.message;

    if (piece.trim() && !piece.includes("\0")) parts.push(piece);
  }
  return parts.join("\n");
}

function extractStructuredText(val, role, depth = 0) {
  if (depth > 4) return "";
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return extractTextFromBlocks(val, role, depth + 1);
  if (isPlainObject(val)) {
    if (isDisallowedMetadata(val, { role, isInnerNode: true })) return "";
    if (typeof val.text === "string") return val.text;
    if (typeof val.content === "string") return val.content;
    if (Array.isArray(val.content)) return extractTextFromBlocks(val.content, role, depth + 1);
    if (isPlainObject(val.content)) return extractStructuredText(val.content, role, depth + 1);
    if (Array.isArray(val.items)) return extractTextFromBlocks(val.items, role, depth + 1);
    if (Array.isArray(val.parts)) return extractTextFromBlocks(val.parts, role, depth + 1);
    if (role === "assistant" && typeof val.message === "string") return val.message;
  }
  return "";
}

function isSystemOrInjectedEnvelope(text) {
  if (text.includes("\0")) return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (SYSTEM_ENVELOPE_PREFIX_RE.test(trimmed)) return true;
  if (/^<SYSTEM_MESSAGE>[\s\S]*<\/SYSTEM_MESSAGE>$/i.test(trimmed)) return true;
  if (/^<CONTEXT_SUMMARY>[\s\S]*<\/CONTEXT_SUMMARY>$/i.test(trimmed)) return true;
  return false;
}

function resolvePlannerPhase(row) {
  const explicit = normalizePhaseForRole(row.phase, "assistant");
  if (!explicit.valid) return null;
  if (explicit.present) return explicit.value;

  const hasToolCalls =
    (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) ||
    (Array.isArray(row.toolCalls) && row.toolCalls.length > 0) ||
    row.has_tool_calls === true ||
    row.hasToolCalls === true;
  if (hasToolCalls || row.is_final === false || row.final === false) {
    return "commentary";
  }
  const status = typeof row.status === "string" ? row.status.trim().toUpperCase() : "";
  if (status && COMMENTARY_STATUSES.has(status)) {
    return "commentary";
  }
  return "final_answer";
}

function pickVisibleField(row, fieldCandidates, role, truncatedSet) {
  for (const field of fieldCandidates) {
    if (!Object.prototype.hasOwnProperty.call(row, field)) continue;
    const raw = row[field];
    if (raw === undefined || raw === null) continue;
    if (truncatedSet.has(field.toLowerCase())) {
      return { blocked: true, text: "" };
    }
    if (isPlainObject(raw) && isDisallowedMetadata(raw, { role, isInnerNode: true })) {
      return { blocked: true, text: "" };
    }
    const text = extractStructuredText(raw, role, 0);
    if (typeof text === "string" && text.trim().length > 0) {
      return { blocked: false, text: text.trim() };
    }
  }
  return { blocked: false, text: "" };
}

export function agVisibleMessage(row) {
  if (!isPlainObject(row)) return null;

  const type = typeof row.type === "string" ? row.type.trim().toUpperCase() : "";
  if (type !== "USER_INPUT" && type !== "PLANNER_RESPONSE") return null;

  const role = type === "USER_INPUT" ? "user" : "assistant";
  if (isDisallowedMetadata(row, { role, isInnerNode: false })) return null;

  const source = typeof row.source === "string" ? row.source.trim().toUpperCase() : "";
  const truncatedSet = collectTruncatedFields(row);
  const at = parseTimestamp(row);

  if (type === "USER_INPUT") {
    if (!USER_SOURCES.has(source)) return null;
    const picked = pickVisibleField(
      row,
      ["content", "user_input", "userInput", "text"],
      "user",
      truncatedSet,
    );
    if (picked.blocked) return null;
    const hasMediaArray = Array.isArray(row.media) && row.media.length > 0;
    if (!picked.text && !hasMediaArray) return null;
    const parsed = parseUserInputMessage(picked.text, row);
    if (!parsed.text || isSystemOrInjectedEnvelope(parsed.text)) return null;
    return {
      role: "user",
      phase: "user",
      text: parsed.text,
      ...(parsed.attachments.length > 0 ? { attachments: parsed.attachments } : {}),
      ...(at ? { at } : {}),
    };
  }

  // type === "PLANNER_RESPONSE"
  if (!MODEL_SOURCES.has(source)) return null;
  const phase = resolvePlannerPhase(row);
  if (!phase) return null;

  const picked = pickVisibleField(
    row,
    ["response", "content", "text", "message"],
    "assistant",
    truncatedSet,
  );
  if (picked.blocked || !picked.text) return null;
  if (isSystemOrInjectedEnvelope(picked.text)) return null;

  return {
    role: "assistant",
    phase,
    text: picked.text,
    ...(at ? { at } : {}),
  };
}
