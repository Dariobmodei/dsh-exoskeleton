/**
 * Heterogeneous concurrent cross-host blind-review dispatch engine (`daemon/review-dispatch.mjs`).
 *
 * Guarantees:
 * - True concurrency (`Promise.allSettled`) with per-target independent timeout & AbortSignal.
 * - Physical anti-echo blind isolation: every reviewer receives the exact same blind prompt
 *   (audited via SHA-256) and never sees another reviewer's identity or intermediate output.
 * - Honest anti-echo comparison: exposes same-model multi-pass degradation, surfaces field-level
 *   agreements & conflicts side-by-side without majority-vote auto-decisions, and records real
 *   timeout/offline/error reasons in `incompleteReviewers`.
 * - Human restraint: `needsHumanDecision: false` when independent reviewers agree without conflict;
 *   `needsHumanDecision: true` only when genuine conflicts exist or effective reviewers are
 *   insufficient (< 2 completed) to form an independent comparison.
 *
 * Pure Node ESM, zero external dependencies.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, relative, resolve } from "node:path";

export const DEFAULT_DISPATCH_TIMEOUT_MS = 25_000;
export const VALID_REVIEW_RESOLUTION_CHOICES = Object.freeze([
  "adopt_a",
  "adopt_b",
  "accept_partial",
  "merge_compromise",
  "request_more_evidence",
  "dismiss",
  "retry",
]);
const VALID_METRIC_TONES = new Set(["neutral", "ok", "warn", "bad", "info"]);
const MAX_DIFF_PREVIEW_CHARS = 4_000;
const MIN_DISPATCH_TIMEOUT_MS = 50;
const MAX_DISPATCH_TIMEOUT_MS = 120_000;
const MAX_TARGETS = 12;
const MAX_SINGLE_ARTIFACT_CHARS = 6_000;
const MAX_TOTAL_ARTIFACT_CHARS = 18_000;

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".avif",
  ".pdf", ".zip", ".gz", ".tar", ".7z", ".rar",
  ".mp3", ".mp4", ".wav", ".mov", ".webm", ".avi",
  ".exe", ".dll", ".so", ".dylib", ".wasm", ".bin",
  ".glb", ".gltf", ".stl", ".fbx", ".blend", ".cdx",
]);

const VERDICT_MAP = new Map([
  ["approve", "approve"],
  ["approved", "approve"],
  ["pass", "approve"],
  ["ok", "approve"],
  ["lgtm", "approve"],
  ["通过", "approve"],
  ["一致", "approve"],
  ["同意", "approve"],
  ["revise", "revise"],
  ["changes_requested", "revise"],
  ["request_changes", "revise"],
  ["needs_revision", "revise"],
  ["修改", "revise"],
  ["需修改", "revise"],
  ["建议修改", "revise"],
  ["reject", "reject"],
  ["rejected", "reject"],
  ["fail", "reject"],
  ["block", "reject"],
  ["不通过", "reject"],
  ["拒绝", "reject"],
  ["驳回", "reject"],
  ["concern", "concern"],
  ["warning", "concern"],
  ["risk", "concern"],
  ["存疑", "concern"],
  ["有风险", "concern"],
  ["uncertain", "uncertain"],
  ["insufficient", "uncertain"],
  ["need_more_info", "uncertain"],
  ["待核实", "uncertain"],
  ["材料不足", "uncertain"],
]);

const clean = (v, max = 320) => {
  const s = typeof v === "string" ? v.trim() : "";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

const normKey = (p) => {
  const s = resolve(String(p || "")).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? s.toLowerCase() : s;
};

const isInsideWs = (wsRoot, targetAbs) => {
  const a = normKey(wsRoot);
  const b = normKey(targetAbs);
  return b === a || b.startsWith(`${a}/`);
};

function normalizeVerdict(raw) {
  const s = clean(String(raw ?? ""), 60);
  if (!s) return "";
  const hit = VERDICT_MAP.get(s.toLowerCase());
  return hit || s;
}

function normalizeClaims(rawClaims) {
  if (!Array.isArray(rawClaims)) return [];
  const out = [];
  for (const c of rawClaims) {
    if (!c || typeof c !== "object") continue;
    const field = clean(c.field || c.key || c.name || c.aspect, 80);
    if (!field) continue;
    const rawVal = c.value ?? c.stance ?? c.position ?? c.conclusion ?? "";
    const value = clean(typeof rawVal === "string" ? rawVal : JSON.stringify(rawVal), 260);
    const citation = clean(c.citation || c.source || c.evidence || c.ref, 200);
    out.push({ field, value, citation });
  }
  return out.slice(0, 32);
}

function normalizeStringList(raw, maxItems = 16, maxLen = 160) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const s = clean(typeof item === "string" ? item : String(item ?? ""), maxLen);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizePreviewUrl(rawUrl) {
  const s = clean(typeof rawUrl === "string" ? rawUrl : "", 500);
  if (!s) return "";
  if (s.startsWith("/") && !s.startsWith("//")) return s;
  let u;
  try { u = new URL(s); } catch { return ""; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  if (u.username || u.password) return "";
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return "";
  return u.toString();
}

function normalizeDiffPreview(rawDiff) {
  if (typeof rawDiff !== "string") return "";
  const normalized = rawDiff.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  return normalized.length > MAX_DIFF_PREVIEW_CHARS
    ? `${normalized.slice(0, MAX_DIFF_PREVIEW_CHARS - 1)}…`
    : normalized;
}

function normalizeMetrics(rawMetrics) {
  if (!Array.isArray(rawMetrics)) return [];
  const out = [];
  for (const item of rawMetrics) {
    if (!item || typeof item !== "object") continue;
    const label = clean(item.label || item.name || item.key, 60);
    const rawVal = item.value ?? item.text ?? "";
    const value = clean(typeof rawVal === "string" ? rawVal : String(rawVal), 120);
    if (!label || !value) continue;
    const rawTone = clean(item.tone || item.status, 20).toLowerCase();
    const tone = VALID_METRIC_TONES.has(rawTone) ? rawTone : "neutral";
    out.push({ label, value, tone });
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeAvailablePreviews(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const p of rawList.slice(0, 32)) {
    if (!p || typeof p !== "object") continue;
    const versionId = clean(p.previewVersionId || p.versionId || p.id, 80);
    const previewUrl = normalizePreviewUrl(p.previewUrl || p.url || p.viewUrl);
    if (!versionId && !previewUrl) continue;
    out.push({
      versionId,
      previewUrl,
      reviewerId: clean(p.reviewerId || p.actor, 80),
      hostId: clean(p.hostId || p.sourceHostId, 80),
      model: clean(p.model, 100),
      label: clean(p.label || p.title, 120),
      slotIndex: typeof p.slotIndex === "number" && Number.isInteger(p.slotIndex) ? p.slotIndex : undefined,
    });
  }
  return out;
}

function resolvePreviewBinding(entry, idx, previewBindings, availablePreviews, totalReviews = 0) {
  let previewVersionId = clean(entry.previewVersionId, 80);
  let previewUrl = normalizePreviewUrl(entry.previewUrl);
  const slotLetter = idx < 26 ? String.fromCharCode(65 + idx) : "";
  const slotLower = slotLetter.toLowerCase();
  const entryLabel = clean(entry.label || entry.reviewer || "", 80);
  const entryLabelsLower = new Set(
    [entry.reviewerId, entryLabel, entry.sourceHostId, entry.hostId, entry.model, slotLetter, slotLower]
      .filter(Boolean)
      .map((v) => String(v).trim().toLowerCase()),
  );

  // 1. Explicit caller-supplied previewBindings (object map or array)
  if ((!previewVersionId || !previewUrl) && previewBindings) {
    let matched = null;
    if (Array.isArray(previewBindings)) {
      matched = previewBindings.find((b) => {
        if (!b || typeof b !== "object") return false;
        const bRev = clean(b.reviewerId || b.reviewer || "", 80).toLowerCase();
        if (bRev && (bRev === entry.reviewerId.toLowerCase() || (entryLabel && bRev === entryLabel.toLowerCase()))) return true;
        const bLabel = clean(b.label || b.slot || b.key || "", 80).toLowerCase();
        if (bLabel && entryLabelsLower.has(bLabel)) return true;
        if (typeof b.index === "number" && b.index === idx) return true;
        if (b.hostId && entry.sourceHostId && clean(b.hostId, 80).toLowerCase() === entry.sourceHostId.toLowerCase()) return true;
        if (b.model && entry.model && clean(b.model, 100).toLowerCase() === entry.model.toLowerCase()) return true;
        return false;
      }) || (previewBindings[idx] && typeof previewBindings[idx] === "object" ? previewBindings[idx] : null);
    } else if (typeof previewBindings === "object") {
      const candidateKeys = [
        entry.reviewerId,
        entry.reviewer,
        entryLabel,
        entry.sourceHostId,
        entry.hostId,
        entry.model,
        String(idx),
        slotLetter,
        slotLower,
      ].filter(Boolean);
      let byKey;
      for (const k of candidateKeys) {
        if (Object.prototype.hasOwnProperty.call(previewBindings, k)) {
          byKey = previewBindings[k];
          break;
        }
      }
      if (byKey === undefined) {
        for (const [k, v] of Object.entries(previewBindings)) {
          if (entryLabelsLower.has(k.trim().toLowerCase())) {
            byKey = v;
            break;
          }
        }
      }
      if (byKey === undefined) {
        const vals = Object.values(previewBindings);
        if (totalReviews > 0 && vals.length === totalReviews && idx < vals.length) {
          byKey = vals[idx];
        }
      }
      if (typeof byKey === "string") {
        matched = { previewVersionId: byKey };
      } else if (byKey && typeof byKey === "object") {
        matched = byKey;
      }
    }
    if (matched) {
      if (!previewVersionId) previewVersionId = clean(matched.previewVersionId || matched.versionId || matched.id, 80);
      if (!previewUrl) previewUrl = normalizePreviewUrl(matched.previewUrl || matched.url);
    }
  }

  // 2. Match against workspace availablePreviews (by versionId, reviewerId, hostId, model, or explicit slotIndex)
  if (availablePreviews.length > 0) {
    if (previewVersionId && !previewUrl) {
      const byId = availablePreviews.find((p) => p.versionId === previewVersionId);
      if (byId?.previewUrl) previewUrl = byId.previewUrl;
    }
    if (!previewVersionId && !previewUrl) {
      const byMeta = availablePreviews.find((p) =>
        (p.reviewerId && p.reviewerId === entry.reviewerId)
        || (p.slotIndex !== undefined && p.slotIndex === idx)
        || (p.hostId && entry.sourceHostId && p.hostId.toLowerCase() === entry.sourceHostId.toLowerCase())
        || (p.model && entry.model && p.model.toLowerCase() === entry.model.toLowerCase()),
      );
      if (byMeta) {
        previewVersionId = byMeta.versionId;
        previewUrl = byMeta.previewUrl;
      }
    }
  }

  return { previewVersionId, previewUrl };
}

/**
 * Safely collect workspace-bounded artifact snippets for blind review prompts.
 */
function loadArtifactExcerpts(workspaceDir, artifactPaths) {
  const includedArtifacts = [];
  const skippedArtifacts = [];
  if (!Array.isArray(artifactPaths) || artifactPaths.length === 0) {
    return { includedArtifacts, skippedArtifacts };
  }
  const hasWs = typeof workspaceDir === "string" && workspaceDir.trim().length > 0;
  const wsRoot = hasWs ? resolve(workspaceDir.trim()) : "";
  let remainingChars = MAX_TOTAL_ARTIFACT_CHARS;

  for (const rawPath of artifactPaths.slice(0, 12)) {
    const p = clean(String(rawPath ?? ""), 400);
    if (!p) continue;
    if (!hasWs) {
      skippedArtifacts.push({ path: p, reason: "未提供 workspaceDir，仅附路径清单" });
      continue;
    }
    const abs = resolve(wsRoot, p);
    if (!isInsideWs(wsRoot, abs)) {
      skippedArtifacts.push({ path: p, reason: "路径越出工作区边界，已跳过" });
      continue;
    }
    if (!existsSync(abs)) {
      skippedArtifacts.push({ path: p, reason: "文件不存在" });
      continue;
    }
    let st;
    try {
      st = statSync(abs);
    } catch {
      skippedArtifacts.push({ path: p, reason: "无法读取文件状态" });
      continue;
    }
    if (!st.isFile()) {
      skippedArtifacts.push({ path: p, reason: "目标不是普通文件" });
      continue;
    }
    const relPath = relative(wsRoot, abs).replace(/\\/g, "/");
    const ext = extname(abs).toLowerCase();
    if (BINARY_EXTS.has(ext)) {
      includedArtifacts.push({
        path: relPath,
        bytes: st.size,
        binary: true,
        excerpt: `[二进制或媒体文件：${relPath}，大小 ${st.size} 字节]`,
      });
      continue;
    }
    if (remainingChars <= 0) {
      skippedArtifacts.push({ path: relPath, reason: "超出单次盲审材料总长度预算" });
      continue;
    }
    try {
      const buf = readFileSync(abs);
      if (buf.includes(0)) {
        includedArtifacts.push({
          path: relPath,
          bytes: st.size,
          binary: true,
          excerpt: `[二进制文件：${relPath}，大小 ${st.size} 字节]`,
        });
        continue;
      }
      const text = buf.toString("utf8");
      const cap = Math.min(MAX_SINGLE_ARTIFACT_CHARS, remainingChars);
      const truncated = text.length > cap;
      const excerpt = truncated ? `${text.slice(0, cap)}\n…(已截断，原文共 ${text.length} 字符)` : text;
      remainingChars -= excerpt.length;
      includedArtifacts.push({
        path: relPath,
        bytes: st.size,
        binary: false,
        truncated,
        excerpt,
      });
    } catch {
      skippedArtifacts.push({ path: relPath, reason: "读取文件内容失败" });
    }
  }
  return { includedArtifacts, skippedArtifacts };
}

/**
 * Construct a single identical blind-review prompt shared across every reviewer target.
 * Never embeds any other reviewer's model, host, or opinion.
 */
export function buildBlindReviewPrompt({ topic, prompt = "", content = "", workspaceDir = "", artifactPaths = [], fields = [] } = {}) {
  const cleanTopic = clean(topic, 160);
  const cleanPrompt = typeof prompt === "string" ? prompt.trim().slice(0, 12_000) : "";
  const cleanContent = typeof content === "string" ? content.trim().slice(0, 16_000) : "";
  const suggestedFields = normalizeStringList(fields, 16, 80);
  const { includedArtifacts, skippedArtifacts } = loadArtifactExcerpts(workspaceDir, artifactPaths);

  const lines = [
    "【独立盲审任务 · 严禁臆测】",
    `复核主题：${cleanTopic}`,
    "说明：你正在参与完全独立的盲态复核。请仅依据下方材料给出独立判断与证据出处，不要假设或迎合任何其他审阅者的结论；如材料缺失请如实列出。",
  ];

  if (cleanPrompt) {
    lines.push("", "【复核问题与要求】", cleanPrompt);
  }
  if (cleanContent) {
    lines.push("", "【待复核正文材料】", cleanContent);
  }
  if (includedArtifacts.length > 0) {
    lines.push("", "【待复核工作区文件】");
    for (const art of includedArtifacts) {
      lines.push(`--- 文件: ${art.path} (${art.bytes} bytes) ---`, art.excerpt);
    }
  }
  if (skippedArtifacts.length > 0) {
    lines.push("", "【未内联的参考路径】");
    for (const sk of skippedArtifacts) {
      lines.push(`- ${sk.path}（${sk.reason}）`);
    }
  }
  if (suggestedFields.length > 0) {
    lines.push("", `【请重点对齐以下核对字段】${suggestedFields.join("、")}`);
  }

  lines.push(
    "",
    "【请严格返回如下 JSON 结构（可放在 ```json 代码块中）】",
    JSON.stringify(
      {
        verdict: "approve | revise | reject | concern | uncertain",
        summary: "1-3 句简明独立结论",
        claims: [
          { field: "关键核对项", value: "你的独立判断值", citation: "证据出处（文件名:行号或条款）" },
        ],
        missingMaterials: ["若材料不足请列出，无则留空数组"],
      },
      null,
      2,
    ),
  );

  const promptText = lines.join("\n");
  const promptSha256 = createHash("sha256").update(promptText, "utf8").digest("hex");
  return {
    promptText,
    promptSha256,
    includedArtifacts: includedArtifacts.map((a) => ({ path: a.path, bytes: a.bytes, binary: a.binary, truncated: Boolean(a.truncated) })),
    skippedArtifacts,
  };
}

function tryParseJsonFromText(text) {
  const s = typeof text === "string" ? text.trim() : "";
  if (!s) return null;

  // 1. Direct JSON object
  if (s.startsWith("{") && s.endsWith("}")) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* fall through */ }
  }

  // 2. Fenced ```json ... ``` or ``` ... ``` block
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(s)) !== null) {
    const inner = String(m[1] || "").trim();
    if (!inner.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(inner);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* try next block */ }
  }

  // 3. Balanced brace scan for embedded JSON object containing review keys
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === "\"") inStr = false;
      continue;
    }
    if (ch === "\"") { inStr = true; continue; }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const candidate = s.slice(start, i + 1);
        if (/"(?:claims|summary|verdict|stance|missingMaterials)"/.test(candidate)) {
          try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
          } catch { /* keep scanning */ }
        }
        start = -1;
      }
    }
  }
  return null;
}

function classifyFailureStatus(reason, errorText) {
  const combined = `${String(reason || "")} ${String(errorText || "")}`.toLowerCase();
  if (/timeout|timed out|abort|超时/.test(combined)) return "timeout";
  if (/offline|unavailable|no_target_host|not_found|not_configured|unreachable|queued|离线|不可达|未接入|未找到|排队/.test(combined)) {
    return "unavailable";
  }
  return "failed";
}

function extractPlainTextVerdict(text) {
  const m = /(?:^|\n)\s*(?:verdict|结论|立场|判断)\s*[:：]\s*([^\n]{1,40})/i.exec(text);
  return m ? normalizeVerdict(m[1]) : "";
}

/**
 * Normalize a raw host/organ dispatch return value into a review entry compatible with
 * `evaluateReviewCompare`.
 */
export function parseReviewerResponse(raw, target = {}) {
  const isOrgan = Boolean(target.organId);
  const baseReviewerId = clean(target.reviewerId, 80) || (isOrgan ? `organ:${target.organId}` : "reviewer");
  const fallbackHostId = isOrgan
    ? (clean(target.hostId, 80) || `organ:${target.organId}`)
    : (clean(target.hostId, 80) || "unknown");
  const fallbackModel = clean(target.model, 100) || (isOrgan ? `organ:${target.organId}` : "unknown");

  if (raw === null || raw === undefined) {
    return {
      reviewerId: baseReviewerId,
      hostId: fallbackHostId,
      model: fallbackModel,
      ...(isOrgan ? { organId: target.organId } : {}),
      status: "failed",
      reason: "empty_response",
      error: "评审目标未返回任何响应",
      summary: "",
      claims: [],
      missingMaterials: [],
    };
  }

  // Raw string reply shortcut
  if (typeof raw === "string") {
    const parsed = tryParseJsonFromText(raw);
    const verdict = normalizeVerdict(parsed?.verdict ?? parsed?.stance ?? extractPlainTextVerdict(raw));
    const claims = normalizeClaims(parsed?.claims);
    if (verdict && !claims.some((c) => c.field.toLowerCase() === "verdict")) {
      claims.push({ field: "verdict", value: verdict, citation: "reviewer_verdict" });
    }
    return {
      reviewerId: baseReviewerId,
      hostId: fallbackHostId,
      model: fallbackModel,
      ...(isOrgan ? { organId: target.organId } : {}),
      status: "completed",
      ...(verdict ? { verdict } : {}),
      summary: clean(parsed?.summary || parsed?.report || raw, 600),
      claims,
      missingMaterials: normalizeStringList(parsed?.missingMaterials),
    };
  }

  const obj = typeof raw === "object" ? raw : {};
  const nestedData = obj.data && typeof obj.data === "object" && !Array.isArray(obj.data) ? obj.data : null;
  const resolvedHostId = clean(obj.sourceHostId || obj.targetHostId || obj.hostId || nestedData?.sourceHostId || nestedData?.hostId, 80) || fallbackHostId;
  const resolvedModel = clean(obj.model || nestedData?.model || obj.review?.model, 100) || fallbackModel;
  const resolvedSessionId = clean(obj.sourceSessionId || obj.targetSessionId || obj.sessionId || nestedData?.sourceSessionId || nestedData?.sessionId || target.sourceSessionId, 120);

  // Explicit failure from host or organ
  if (obj.ok === false || nestedData?.ok === false) {
    const reason = clean(obj.reason || nestedData?.reason || "dispatch_failed", 80) || "dispatch_failed";
    const error = clean(obj.error || nestedData?.error || obj.message || nestedData?.message || "目标未能完成复核", 320);
    const status = classifyFailureStatus(reason, error);
    return {
      reviewerId: baseReviewerId,
      hostId: resolvedHostId,
      model: resolvedModel,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(isOrgan ? { organId: target.organId } : {}),
      status,
      reason,
      error,
      summary: "",
      claims: [],
      missingMaterials: [],
    };
  }

  // Explicit incomplete status reported by target
  const explicitStatus = String(obj.status || nestedData?.status || "").toLowerCase();
  if (["timeout", "unavailable", "failed"].includes(explicitStatus)) {
    const reason = clean(obj.reason || nestedData?.reason || explicitStatus, 80) || explicitStatus;
    const error = clean(obj.error || nestedData?.error || obj.message || "评审未完成", 320);
    return {
      reviewerId: baseReviewerId,
      hostId: resolvedHostId,
      model: resolvedModel,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(isOrgan ? { organId: target.organId } : {}),
      status: explicitStatus,
      reason,
      error,
      summary: "",
      claims: [],
      missingMaterials: [],
    };
  }

  // Extract structured payload (direct, nested data, or JSON inside text reply)
  const structuredCandidate =
    (Array.isArray(obj.claims) || obj.verdict || obj.stance || obj.summary || obj.report) ? obj
      : (obj.review && typeof obj.review === "object" ? obj.review
        : (nestedData && (Array.isArray(nestedData.claims) || nestedData.verdict || nestedData.stance || nestedData.summary || nestedData.report)
          ? nestedData
          : null));

  const replyText = [
    obj.reply,
    obj.text,
    obj.output,
    obj.content,
    nestedData?.reply,
    nestedData?.text,
    nestedData?.output,
    nestedData?.content,
  ].find((x) => typeof x === "string" && x.trim()) || "";

  // Session relay queued without live reply -> honestly mark unavailable/incomplete
  const deliveryStatus = String(obj.deliveryStatus || "").toLowerCase();
  if (!structuredCandidate && !replyText && (deliveryStatus === "queued_for_hook_inject" || deliveryStatus === "queued_in_inbox" || deliveryStatus === "created_live" || deliveryStatus === "sent_live")) {
    const isQueued = deliveryStatus.startsWith("queued");
    return {
      reviewerId: baseReviewerId,
      hostId: resolvedHostId,
      model: resolvedModel,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(isOrgan ? { organId: target.organId } : {}),
      status: "unavailable",
      reason: isQueued ? "queued_without_reply" : "no_reply_returned",
      error: clean(
        obj.message || (isQueued
          ? "目标宿主仅排队投递，未实时返回独立复核内容"
          : "目标宿主已收到消息但未返回复核正文"),
        320,
      ),
      summary: "",
      claims: [],
      missingMaterials: [],
    };
  }

  const parsedFromText = replyText ? tryParseJsonFromText(replyText) : null;
  const merged = {
    ...(parsedFromText && typeof parsedFromText === "object" ? parsedFromText : {}),
    ...(structuredCandidate && typeof structuredCandidate === "object" ? structuredCandidate : {}),
  };

  let claims = normalizeClaims(
    Array.isArray(structuredCandidate?.claims) ? structuredCandidate.claims : parsedFromText?.claims,
  );
  const verdict = normalizeVerdict(
    merged.verdict ?? merged.stance ?? extractPlainTextVerdict(replyText),
  );
  if (verdict && !claims.some((c) => c.field.toLowerCase() === "verdict")) {
    claims = [...claims, { field: "verdict", value: verdict, citation: "reviewer_verdict" }];
  }

  const summary = clean(
    structuredCandidate?.summary
      || structuredCandidate?.report
      || parsedFromText?.summary
      || parsedFromText?.report
      || replyText
      || "",
    600,
  );
  const missingMaterials = normalizeStringList(
    Array.isArray(structuredCandidate?.missingMaterials)
      ? structuredCandidate.missingMaterials
      : parsedFromText?.missingMaterials,
  );

  if (!summary && claims.length === 0) {
    return {
      reviewerId: baseReviewerId,
      hostId: resolvedHostId,
      model: resolvedModel,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(isOrgan ? { organId: target.organId } : {}),
      status: "failed",
      reason: "empty_review_output",
      error: "目标未返回可解析的复核结论或证据字段",
      summary: "",
      claims: [],
      missingMaterials: [],
    };
  }

  const previewVersionId = clean(
    merged.previewVersionId
      || obj.previewVersionId
      || nestedData?.previewVersionId
      || target.previewVersionId,
    80,
  );
  const previewUrl = normalizePreviewUrl(
    merged.previewUrl
      || obj.previewUrl
      || nestedData?.previewUrl
      || target.previewUrl,
  );
  const affectedFiles = normalizeStringList(
    merged.affectedFiles || obj.affectedFiles || nestedData?.affectedFiles || target.affectedFiles,
    24,
    260,
  );
  const diffPreview = normalizeDiffPreview(
    merged.diffPreview || obj.diffPreview || nestedData?.diffPreview || target.diffPreview || "",
  );
  const metrics = normalizeMetrics(
    merged.metrics || obj.metrics || nestedData?.metrics || target.metrics,
  );

  return {
    reviewerId: baseReviewerId,
    hostId: resolvedHostId,
    sourceHostId: clean(merged.sourceHostId || target.sourceHostId, 80) || resolvedHostId,
    model: resolvedModel,
    ...(resolvedSessionId ? { sessionId: resolvedSessionId, sourceSessionId: resolvedSessionId } : {}),
    ...(isOrgan ? { organId: target.organId } : {}),
    ...(previewVersionId ? { previewVersionId } : {}),
    ...(previewUrl ? { previewUrl } : {}),
    ...(affectedFiles.length > 0 ? { affectedFiles } : {}),
    ...(diffPreview ? { diffPreview } : {}),
    ...(metrics.length > 0 ? { metrics } : {}),
    status: "completed",
    ...(verdict ? { verdict } : {}),
    summary,
    claims,
    missingMaterials,
  };
}

/**
 * Pure anti-echo multi-reviewer comparison evaluator shared by both
 * `recordReviewCompare` (HTTP/MCP compare endpoint) and `dispatchBlindReview`.
 */
export function evaluateReviewCompare(body = {}) {
  const topic = clean(body.topic || body.title, 160);
  const workspaceDir = clean(body.workspaceDir, 400);
  const rawReviews = Array.isArray(body.reviews)
    ? body.reviews
    : (Array.isArray(body.opinions) ? body.opinions : []);
  if (!topic) return { ok: false, status: 400, error: "请提供复核主题 topic" };
  if (rawReviews.length === 0) return { ok: false, status: 400, error: "请提供至少一条复核意见 reviews" };

  const availablePreviews = normalizeAvailablePreviews(body.availablePreviews);
  const previewBindingsInput = body.previewBindings && typeof body.previewBindings === "object"
    ? body.previewBindings
    : null;

  const rawSlice = rawReviews.slice(0, MAX_TARGETS);
  const reviews = rawSlice.map((r, i) => {
    const status = ["completed", "timeout", "unavailable", "failed"].includes(String(r?.status || "").toLowerCase())
      ? String(r.status).toLowerCase()
      : "completed";
    const claims = normalizeClaims(r?.claims);
    const verdict = normalizeVerdict(r?.verdict ?? r?.stance);
    const organId = clean(r?.organId, 80);
    const reason = clean(r?.reason, 80);
    const error = clean(r?.error, 320);
    const durationMs = typeof r?.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs >= 0
      ? Math.round(r.durationMs)
      : undefined;
    const rawReviewer = clean(r?.reviewer, 80);
    const reviewerId = clean(r?.reviewerId || r?.reviewer || r?.actor || r?.name || r?.label, 80) || `reviewer-${i + 1}`;
    const hostId = clean(r?.hostId || r?.sourceHostId || r?.host, 80) || (organId ? `organ:${organId}` : "unknown");
    const sourceHostId = clean(r?.sourceHostId || r?.hostId || r?.host, 80) || hostId;
    const sessionId = clean(r?.sessionId || r?.sourceSessionId, 120);
    const sourceSessionId = clean(r?.sourceSessionId || r?.sessionId, 120);
    const model = clean(r?.model, 100) || (organId ? `organ:${organId}` : "unknown");
    const { previewVersionId, previewUrl } = resolvePreviewBinding(
      {
        reviewerId,
        reviewer: rawReviewer,
        label: clean(r?.label || r?.slot || "", 80),
        hostId,
        sourceHostId,
        model,
        previewVersionId: r?.previewVersionId,
        previewUrl: r?.previewUrl,
      },
      i,
      previewBindingsInput,
      availablePreviews,
      rawSlice.length,
    );
    const affectedFiles = normalizeStringList(r?.affectedFiles, 24, 260);
    const diffPreview = normalizeDiffPreview(r?.diffPreview || "");
    const metrics = normalizeMetrics(r?.metrics);

    return {
      reviewerId,
      ...(rawReviewer ? { reviewer: rawReviewer } : {}),
      hostId,
      sourceHostId,
      model,
      sessionId,
      sourceSessionId,
      ...(organId ? { organId } : {}),
      ...(previewVersionId ? { previewVersionId } : {}),
      ...(previewUrl ? { previewUrl } : {}),
      ...(affectedFiles.length > 0 ? { affectedFiles } : {}),
      ...(diffPreview ? { diffPreview } : {}),
      ...(metrics.length > 0 ? { metrics } : {}),
      status,
      ...(verdict ? { verdict } : {}),
      ...(reason ? { reason } : {}),
      ...(error ? { error } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      summary: clean(r?.summary || r?.report, 600),
      claims,
      missingMaterials: normalizeStringList(r?.missingMaterials),
    };
  });

  const completed = reviews.filter((r) => r.status === "completed");
  const incomplete = reviews.filter((r) => r.status !== "completed");
  const distinctModels = [...new Set(completed.map((r) => `${r.model.toLowerCase()}`).filter((m) => m && m !== "unknown"))];
  const independentMultiModel = distinctModels.length >= 2;
  const sameModelMultiPass = completed.length >= 2 && distinctModels.length === 1;
  const antiEchoDegraded = sameModelMultiPass;

  // Group structured claims by field to surface agreements vs genuine conflicts without majority-vote auto-decision
  const byField = new Map();
  for (const rev of completed) {
    for (const c of rev.claims) {
      if (!byField.has(c.field)) byField.set(c.field, []);
      byField.get(c.field).push({
        reviewerId: rev.reviewerId,
        model: rev.model,
        hostId: rev.hostId,
        sourceHostId: rev.sourceHostId,
        ...(rev.sourceSessionId ? { sourceSessionId: rev.sourceSessionId } : {}),
        ...(rev.previewVersionId ? { previewVersionId: rev.previewVersionId } : {}),
        ...(rev.previewUrl ? { previewUrl: rev.previewUrl } : {}),
        value: c.value,
        citation: c.citation,
      });
    }
  }
  const agreements = [];
  const conflicts = [];
  for (const [field, entries] of byField.entries()) {
    const uniqueVals = [...new Set(entries.map((e) => e.value))];
    if (uniqueVals.length <= 1 && entries.length >= 2) {
      agreements.push({ field, value: uniqueVals[0] || "", supportedBy: entries });
    } else if (uniqueVals.length > 1) {
      conflicts.push({ field, positions: entries });
    }
  }

  // Always compare top-level verdicts as a first-class axis so opposing approve/reject verdicts
  // never slip past as "no conflicts" when reviewers omit granular claims[].
  const verdictNorm = (v) => {
    const s = String(v || "").trim().toLowerCase();
    if (!s || s === "unknown" || s === "neutral" || s === "abstain") return "";
    if (s === "approved" || s === "pass" || s === "passed" || s === "lgtm") return "approve";
    if (s === "rejected" || s === "fail" || s === "failed" || s === "block" || s === "blocked") return "reject";
    return s;
  };
  if (!byField.has("verdict")) {
    const verdictEntries = completed
      .map((rev) => ({
        reviewerId: rev.reviewerId,
        model: rev.model,
        hostId: rev.hostId,
        sourceHostId: rev.sourceHostId,
        ...(rev.sourceSessionId ? { sourceSessionId: rev.sourceSessionId } : {}),
        ...(rev.previewVersionId ? { previewVersionId: rev.previewVersionId } : {}),
        ...(rev.previewUrl ? { previewUrl: rev.previewUrl } : {}),
        value: verdictNorm(rev.verdict),
        rawVerdict: rev.verdict,
        citation: rev.summary || "",
      }))
      .filter((e) => Boolean(e.value));
    if (verdictEntries.length >= 2) {
      const uniqueVerdicts = [...new Set(verdictEntries.map((e) => e.value))];
      if (uniqueVerdicts.length > 1) {
        conflicts.unshift({
          field: "verdict",
          positions: verdictEntries.map(({ rawVerdict, value, ...rest }) => ({
            ...rest,
            value: rawVerdict || value,
          })),
        });
      } else {
        agreements.unshift({
          field: "verdict",
          value: verdictEntries[0].rawVerdict || uniqueVerdicts[0],
          supportedBy: verdictEntries.map(({ rawVerdict, value, ...rest }) => ({
            ...rest,
            value: rawVerdict || value,
          })),
        });
      }
    }
  }

  // Multi-reviewer dispatch or multi-entry compare with < 2 completed reviewers cannot form independent consensus
  const expectedMultiReviewer = body.fromDispatch === true || reviews.length >= 2;
  const insufficientReviewers = expectedMultiReviewer && completed.length < 2;
  const requireIndependentModels = body.requireIndependentModels === true;

  let decisionReason = "";
  if (conflicts.length > 0) {
    decisionReason = "conflicts_detected";
  } else if (insufficientReviewers) {
    decisionReason = "insufficient_effective_reviewers";
  } else if (requireIndependentModels && !independentMultiModel) {
    decisionReason = "independent_models_required";
  }
  const needsHumanDecision = Boolean(decisionReason);

  let honestyNotice;
  if (incomplete.length > 0) {
    if (insufficientReviewers) {
      honestyNotice = `有 ${incomplete.length} 位复核者未响应或未完成，当前仅剩 ${completed.length} 方有效返回，不足以形成多方独立复核；以下仅呈递已返回证据，不补造多方一致，需人工定案或重试。`;
    } else if (independentMultiModel) {
      honestyNotice = `有 ${incomplete.length} 位复核者未响应或未完成，其余 ${distinctModels.length} 个不同模型（${distinctModels.join(" / ")}）已完成独立核查；以下仅呈递已返回证据，不补造缺席方意见。`;
    } else if (sameModelMultiPass) {
      honestyNotice = `有 ${incomplete.length} 位复核者未响应或未完成，且已返回的 ${completed.length} 次审阅来自同一模型（${distinctModels[0]}），属于同模型复查，不能冒充不同模型的独立复核。`;
    } else {
      honestyNotice = `有 ${incomplete.length} 位复核者未响应或未完成，以下仅呈递已返回证据，不补造多方一致。`;
    }
  } else if (sameModelMultiPass) {
    honestyNotice = `本次 ${completed.length} 次审阅来自同一模型（${distinctModels[0]}），属于同模型复查，不能冒充不同模型的独立复核。`;
  } else if (independentMultiModel) {
    honestyNotice = conflicts.length > 0
      ? `已由 ${distinctModels.length} 个不同模型独立核查（${distinctModels.join(" / ")}）；发现 ${conflicts.length} 处分歧并列呈递，不以多数投票代人定案。`
      : `已由 ${distinctModels.length} 个不同模型独立核查（${distinctModels.join(" / ")}）且结论一致，无分歧，静默返回不打扰人类。`;
  } else {
    honestyNotice = "当前仅完成 1 方核查，尚未形成多方独立复核。";
  }

  const recordAffectedFiles = normalizeStringList(
    [
      ...(Array.isArray(body.affectedFiles) ? body.affectedFiles : []),
      ...reviews.flatMap((r) => (Array.isArray(r.affectedFiles) ? r.affectedFiles : [])),
      ...(Array.isArray(body.dispatchMeta?.includedArtifacts)
        ? body.dispatchMeta.includedArtifacts.map((a) => a?.path).filter(Boolean)
        : []),
    ],
    32,
    260,
  );
  const recordDiffPreview = normalizeDiffPreview(
    body.diffPreview || reviews.find((r) => r.diffPreview)?.diffPreview || "",
  );
  const recordMetrics = normalizeMetrics(body.metrics);
  const previewBindings = reviews
    .filter((r) => r.previewVersionId || r.previewUrl)
    .map((r) => ({
      reviewerId: r.reviewerId,
      model: r.model,
      sourceHostId: r.sourceHostId || r.hostId,
      sourceSessionId: r.sourceSessionId || r.sessionId || "",
      previewVersionId: r.previewVersionId || "",
      previewUrl: r.previewUrl || "",
    }));
  const hasSideBySidePreview = previewBindings.length >= 2;

  const record = {
    compareId: `RC-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    topic,
    ...(workspaceDir ? { workspaceDir } : {}),
    createdAt: new Date().toISOString(),
    independentMultiModel,
    sameModelMultiPass,
    antiEchoDegraded,
    distinctModels,
    completedCount: completed.length,
    insufficientReviewers,
    incompleteReviewers: incomplete.map((r) => ({
      reviewerId: r.reviewerId,
      model: r.model,
      hostId: r.hostId,
      ...(r.organId ? { organId: r.organId } : {}),
      status: r.status,
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.error ? { error: r.error } : {}),
    })),
    agreements,
    conflicts,
    missingMaterials: [...new Set(completed.flatMap((r) => r.missingMaterials))],
    needsHumanDecision,
    ...(decisionReason ? { decisionReason } : {}),
    autoDecidedByVote: false,
    honestyNotice,
    affectedFiles: recordAffectedFiles,
    ...(recordDiffPreview ? { diffPreview: recordDiffPreview } : {}),
    ...(recordMetrics.length > 0 ? { metrics: recordMetrics } : {}),
    previewBindings,
    hasSideBySidePreview,
    ...(body.dispatchMeta && typeof body.dispatchMeta === "object" ? { dispatchMeta: body.dispatchMeta } : {}),
    reviews,
  };

  return { ok: true, compare: record };
}

function runWithTimeout(taskFn, timeoutMs) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timer = null;
  let timedOut = false;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { controller?.abort(new Error(`timeout_${timeoutMs}ms`)); } catch { /* ignore */ }
      const err = new Error(`单路盲审超时（超过 ${timeoutMs}ms 未返回）`);
      err.code = "BLIND_REVIEW_TIMEOUT";
      reject(err);
    }, timeoutMs);
    timer.unref?.();
  });

  const workPromise = Promise.resolve().then(() => taskFn(controller?.signal));
  // Prevent unhandled rejection if work rejects after timeout wins
  workPromise.catch(() => {});

  return Promise.race([workPromise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  }).catch((err) => {
    if (timedOut && err?.code !== "BLIND_REVIEW_TIMEOUT") {
      const te = new Error(`单路盲审超时（超过 ${timeoutMs}ms 未返回）`);
      te.code = "BLIND_REVIEW_TIMEOUT";
      throw te;
    }
    throw err;
  });
}

function normalizeTarget(raw, idx) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: `第 ${idx + 1} 个评审目标格式不合法` };
  }
  const organId = clean(raw.organId, 80);
  const hostId = clean(raw.hostId || raw.targetHostId, 80);
  const model = clean(raw.model, 100);
  const provider = clean(raw.provider, 80);
  const action = clean(raw.action, 80) || "review";
  const modeRaw = clean(raw.mode, 24).toLowerCase();
  const mode = ["new", "existing", "auto"].includes(modeRaw) ? modeRaw : "new";
  const reviewerId = clean(raw.reviewerId || raw.id, 80)
    || (organId ? `organ-${organId}-${idx + 1}` : `${hostId || "host"}-${model || "model"}-${idx + 1}`);

  if (!organId && !hostId && !model) {
    return { ok: false, error: `第 ${idx + 1} 个评审目标需提供 hostId/model 或 organId` };
  }

  return {
    ok: true,
    target: {
      kind: organId ? "organ" : "host",
      reviewerId,
      ...(organId ? { organId, action } : {}),
      ...(hostId ? { hostId } : {}),
      ...(clean(raw.sourceHostId, 80) ? { sourceHostId: clean(raw.sourceHostId, 80) } : {}),
      ...(clean(raw.sourceSessionId || raw.sessionId, 120) ? { sourceSessionId: clean(raw.sourceSessionId || raw.sessionId, 120) } : {}),
      ...(clean(raw.previewVersionId, 80) ? { previewVersionId: clean(raw.previewVersionId, 80) } : {}),
      ...(normalizePreviewUrl(raw.previewUrl) ? { previewUrl: normalizePreviewUrl(raw.previewUrl) } : {}),
      ...(Array.isArray(raw.affectedFiles) ? { affectedFiles: normalizeStringList(raw.affectedFiles, 24, 260) } : {}),
      ...(normalizeDiffPreview(raw.diffPreview) ? { diffPreview: normalizeDiffPreview(raw.diffPreview) } : {}),
      ...(Array.isArray(raw.metrics) ? { metrics: normalizeMetrics(raw.metrics) } : {}),
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
      ...(mode ? { mode } : {}),
      ...(raw.args && typeof raw.args === "object" && !Array.isArray(raw.args) ? { args: raw.args } : {}),
      ...(clean(raw.title, 140) ? { title: clean(raw.title, 140) } : {}),
    },
  };
}

/**
 * Pure core function: dispatch an isolated concurrent blind review across heterogeneous hosts
 * and/or external organ extensions, then feed results into the anti-echo comparison engine.
 *
 * @param {{
 *   topic?: string;
 *   title?: string;
 *   prompt?: string;
 *   content?: string;
 *   artifactPaths?: string[];
 *   fields?: string[];
 *   targets?: Array<Record<string, any>>;
 *   timeoutMs?: number;
 *   workspaceDir?: string;
 *   fromHost?: string;
 *   actor?: string;
 *   requireIndependentModels?: boolean;
 * }} input
 * @param {{
 *   dispatchToHost?: (payload: Record<string, any>, ctx: { signal?: AbortSignal; timeoutMs: number; target: Record<string, any>; reviewId: string }) => Promise<any>;
 *   invokeOrgan?: (payload: Record<string, any>, ctx: { signal?: AbortSignal; timeoutMs: number; target: Record<string, any>; reviewId: string }) => Promise<any>;
 *   recordReviewCompare?: (compareBody: Record<string, any>) => { ok: boolean; status?: number; error?: string; compare?: Record<string, any> };
 *   now?: () => number;
 * }} [deps]
 */
export async function dispatchBlindReview(input = {}, deps = {}) {
  const topic = clean(input.topic || input.title, 160);
  if (!topic) {
    return { ok: false, status: 400, error: "请提供盲审复核主题 topic" };
  }

  const promptRaw = typeof input.prompt === "string" ? input.prompt.trim() : "";
  const contentRaw = typeof input.content === "string" ? input.content.trim() : "";
  const artifactPaths = Array.isArray(input.artifactPaths)
    ? input.artifactPaths.map((x) => clean(String(x ?? ""), 400)).filter(Boolean)
    : [];
  if (!promptRaw && !contentRaw && artifactPaths.length === 0) {
    return { ok: false, status: 400, error: "请提供待复核的 prompt、content 或 artifactPaths 至少一项" };
  }

  if (!Array.isArray(input.targets) || input.targets.length < 2) {
    return { ok: false, status: 400, error: "多方独立盲审 targets 至少需要提供 2 个评审目标" };
  }

  const normalizedTargets = [];
  for (let i = 0; i < Math.min(input.targets.length, MAX_TARGETS); i += 1) {
    const nt = normalizeTarget(input.targets[i], i);
    if (!nt.ok) return { ok: false, status: 400, error: nt.error };
    normalizedTargets.push(nt.target);
  }

  // Strictly read-only preflight when dryRun === true: zero outbound host/organ dispatch, zero session creation, zero persistence.
  if (input.dryRun === true) {
    const warnings = [];
    const hostMap = new Map();
    if (typeof deps.listAllSessions === "function") {
      try {
        const listed = await Promise.resolve(deps.listAllSessions({}));
        for (const h of Array.isArray(listed?.hosts) ? listed.hosts : []) {
          const hid = clean(h?.hostId, 80).toLowerCase();
          if (hid) hostMap.set(hid, h);
        }
      } catch (err) {
        warnings.push(`在线宿主列表探测降级：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (typeof deps.getConnectedShells === "function") {
      try {
        const shells = await Promise.resolve(deps.getConnectedShells());
        for (const s of Array.isArray(shells) ? shells : []) {
          if (!s || s.connected === false) continue;
          const hid = clean(s.hostId, 80).toLowerCase();
          if (hid && !hostMap.has(hid)) {
            hostMap.set(hid, {
              hostId: s.hostId,
              hostName: s.hostName || s.hostId,
              online: true,
              callable: Boolean(s.callable),
              models: [],
            });
          }
        }
      } catch { /* ignore */ }
    }
    const hotOrgans = new Set(
      (typeof deps.getHotOrganIds === "function" ? (await Promise.resolve(deps.getHotOrganIds()).catch(() => [])) : [])
        .map((x) => clean(String(x || ""), 80).toLowerCase())
        .filter(Boolean),
    );
    const extList = typeof deps.listExtensions === "function"
      ? (await Promise.resolve(deps.listExtensions()).catch(() => null))?.extensions || []
      : [];
    const extById = new Map(
      (Array.isArray(extList) ? extList : [])
        .filter((e) => e && e.enabled !== false && e.id)
        .map((e) => [clean(e.id, 80).toLowerCase(), e]),
    );

    const plannedTargets = normalizedTargets.map((t) => {
      if (t.kind === "organ") {
        const oid = clean(t.organId, 80).toLowerCase();
        const isHot = hotOrgans.has(oid);
        const ext = extById.get(oid);
        const available = Boolean(isHot || (ext && ext.endpoint));
        if (!available) {
          warnings.push(`评审目标「${t.reviewerId}」指向的器官 ${t.organId} 当前未挂载或缺少可调用端点`);
        }
        return {
          reviewerId: t.reviewerId,
          kind: "organ",
          organId: t.organId,
          action: t.action || "review",
          ...(t.model ? { model: t.model } : {}),
          online: available,
          callable: available,
          status: available ? "ready" : "unavailable",
        };
      }

      const hid = clean(t.hostId, 80).toLowerCase();
      const hostInfo = hid ? hostMap.get(hid) : null;
      const online = Boolean(hostInfo && hostInfo.online !== false);
      const callable = Boolean(
        hostInfo && (hostInfo.callable || hostInfo.supportsCreateLive || hostInfo.supportsExistingDirect),
      );
      const hostModels = Array.isArray(hostInfo?.models) ? hostInfo.models : [];
      let modelMatched = !t.model;
      let matchedProviders = [];
      let ambiguousModel = false;

      if (t.model && hostModels.length > 0) {
        const wantedModel = t.model.toLowerCase();
        const wantedProvider = clean(t.provider, 80).toLowerCase();
        const hits = hostModels.filter((m) => {
          const mid = clean(typeof m === "string" ? m : m?.id, 100).toLowerCase();
          const mProv = clean(typeof m === "string" ? "" : m?.provider, 80).toLowerCase();
          if (mid !== wantedModel) return false;
          if (wantedProvider && mProv && mProv !== wantedProvider) return false;
          return true;
        });
        modelMatched = hits.length > 0;
        matchedProviders = [...new Set(hits.map((m) => clean(typeof m === "string" ? "" : m?.provider, 80)).filter(Boolean))];
        if (!wantedProvider && matchedProviders.length > 1) {
          ambiguousModel = true;
          warnings.push(`目标「${t.reviewerId}」(${t.hostId}) 的模型 ${t.model} 在多个提供方重复存在（${matchedProviders.join(" / ")}），请显式指定 provider 以避免 ambiguous_model`);
        }
      }

      if (!t.hostId) {
        warnings.push(`目标「${t.reviewerId}」未指定 hostId，正式派发时将按默认宿主自动路由`);
      } else if (!online) {
        warnings.push(`目标宿主「${t.hostId}」（${t.reviewerId}）当前不在线`);
      } else if (!callable) {
        warnings.push(`目标宿主「${t.hostId}」（${t.reviewerId}）当前不可直接调用`);
      } else if (t.model && hostModels.length > 0 && !modelMatched) {
        warnings.push(`目标宿主「${t.hostId}」在线模型清单中未匹配到模型「${t.model}」${t.provider ? ` (provider=${t.provider})` : ""}`);
      }

      const status = !online
        ? "offline"
        : (!callable ? "not_callable" : (ambiguousModel ? "ambiguous_model" : (modelMatched ? "ready" : "model_not_found")));

      return {
        reviewerId: t.reviewerId,
        kind: "host",
        hostId: t.hostId || null,
        ...(t.model ? { model: t.model } : {}),
        ...(t.provider ? { provider: t.provider } : {}),
        mode: t.mode || "new",
        online,
        callable,
        modelMatched,
        ...(matchedProviders.length > 0 ? { matchedProviders } : {}),
        ...(ambiguousModel ? { ambiguousModel: true } : {}),
        status,
      };
    });

    const explicitModels = normalizedTargets
      .map((t) => clean(t.model || (t.organId ? `organ:${t.organId}` : ""), 100).toLowerCase())
      .filter((m) => Boolean(m) && m !== "unknown");
    const distinctModels = [...new Set(explicitModels)];
    const sameModelMultiPass = explicitModels.length >= 2 && distinctModels.length === 1;
    const independentMultiModel = distinctModels.length >= 2;

    if (sameModelMultiPass) {
      warnings.push(`检测到同模型复查（sameModelMultiPass）：多个评审目标均指向同一模型「${distinctModels[0]}」，不能冒充异构多模型独立盲审`);
    } else if (input.requireIndependentModels === true && !independentMultiModel) {
      warnings.push("已开启 requireIndependentModels=true，但当前目标未明确声明至少 2 个不同模型");
    }

    return {
      ok: true,
      dryRun: true,
      dispatched: false,
      topic,
      sameModelMultiPass,
      independentMultiModel,
      distinctModels,
      plannedTargets,
      warnings,
    };
  }

  const rawTimeout = Number(input.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(MAX_DISPATCH_TIMEOUT_MS, Math.max(MIN_DISPATCH_TIMEOUT_MS, Math.floor(rawTimeout)))
    : DEFAULT_DISPATCH_TIMEOUT_MS;
  const workspaceDir = clean(input.workspaceDir, 400);
  const fromHost = clean(input.fromHost || input.actor || "blind-review", 80) || "blind-review";
  const suggestedFields = normalizeStringList(input.fields, 16, 80);

  const nowFn = typeof deps.now === "function" ? deps.now : () => Date.now();
  const dispatchToHost = typeof deps.dispatchToHost === "function" ? deps.dispatchToHost : null;
  const invokeOrgan = typeof deps.invokeOrgan === "function" ? deps.invokeOrgan : null;
  const compareRecorder = typeof deps.recordReviewCompare === "function" ? deps.recordReviewCompare : evaluateReviewCompare;

  const reviewId = `BR-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const startedAllMs = nowFn();

  // Build ONE identical blind prompt for every reviewer (physical anti-echo isolation)
  const { promptText, promptSha256, includedArtifacts, skippedArtifacts } = buildBlindReviewPrompt({
    topic,
    prompt: promptRaw,
    content: contentRaw,
    workspaceDir,
    artifactPaths,
    fields: suggestedFields,
  });

  // Dispatch all targets truly concurrently via Promise.allSettled with per-target independent timeouts
  const settled = await Promise.allSettled(
    normalizedTargets.map(async (target) => {
      const t0 = nowFn();
      const ctx = { timeoutMs, target, reviewId };

      if (target.kind === "organ") {
        if (!invokeOrgan) {
          return {
            reviewerId: target.reviewerId,
            hostId: target.hostId || `organ:${target.organId}`,
            model: target.model || `organ:${target.organId}`,
            organId: target.organId,
            status: "unavailable",
            reason: "invoke_organ_not_configured",
            error: `外部器官通道未接入，无法调用 ${target.organId}`,
            durationMs: Math.max(0, nowFn() - t0),
            summary: "",
            claims: [],
            missingMaterials: [],
          };
        }
        const organPayload = {
          organId: target.organId,
          action: target.action || "review",
          ...(workspaceDir ? { workspaceDir } : {}),
          timeoutMs,
          actor: fromHost,
          args: {
            ...(target.args || {}),
            topic,
            prompt: promptText,
            ...(promptRaw ? { rawPrompt: promptRaw } : {}),
            ...(contentRaw ? { content: contentRaw } : {}),
            ...(artifactPaths.length ? { artifactPaths } : {}),
            ...(suggestedFields.length ? { fields: suggestedFields } : {}),
            reviewerId: target.reviewerId,
            blindReview: true,
            reviewId,
          },
        };
        try {
          const rawRes = await runWithTimeout((signal) => invokeOrgan(organPayload, { ...ctx, signal }), timeoutMs);
          const parsed = parseReviewerResponse(rawRes, target);
          return { ...parsed, durationMs: Math.max(0, nowFn() - t0) };
        } catch (err) {
          const isTimeout = err?.code === "BLIND_REVIEW_TIMEOUT";
          const msg = err instanceof Error ? err.message : String(err);
          return {
            reviewerId: target.reviewerId,
            hostId: target.hostId || `organ:${target.organId}`,
            model: target.model || `organ:${target.organId}`,
            organId: target.organId,
            status: isTimeout ? "timeout" : classifyFailureStatus("organ_error", msg),
            reason: isTimeout ? "timeout" : "organ_error",
            error: clean(msg, 320),
            durationMs: Math.max(0, nowFn() - t0),
            summary: "",
            claims: [],
            missingMaterials: [],
          };
        }
      }

      // Host target via session-relay / dispatchToHost
      if (!dispatchToHost) {
        return {
          reviewerId: target.reviewerId,
          hostId: target.hostId || "unknown",
          model: target.model || "unknown",
          status: "unavailable",
          reason: "dispatch_to_host_not_configured",
          error: `跨宿主转发通道未接入，无法派发至 ${target.hostId || target.model || target.reviewerId}`,
          durationMs: Math.max(0, nowFn() - t0),
          summary: "",
          claims: [],
          missingMaterials: [],
        };
      }
      const hostPayload = {
        ...(target.hostId ? { hostId: target.hostId, targetHostId: target.hostId } : {}),
        ...(target.model ? { model: target.model } : {}),
        ...(target.provider ? { provider: target.provider } : {}),
        mode: target.mode || "new",
        title: target.title || `独立盲审 · ${topic} · ${target.reviewerId}`,
        message: promptText,
        prompt: promptText,
        ...(workspaceDir ? { workspaceDir } : {}),
        waitForReply: true,
        timeoutMs,
        fromHost,
        reviewerId: target.reviewerId,
        blindReview: true,
        reviewId,
      };
      try {
        const rawRes = await runWithTimeout((signal) => dispatchToHost(hostPayload, { ...ctx, signal }), timeoutMs);
        const parsed = parseReviewerResponse(rawRes, target);
        return { ...parsed, durationMs: Math.max(0, nowFn() - t0) };
      } catch (err) {
        const isTimeout = err?.code === "BLIND_REVIEW_TIMEOUT";
        const msg = err instanceof Error ? err.message : String(err);
        return {
          reviewerId: target.reviewerId,
          hostId: target.hostId || "unknown",
          model: target.model || "unknown",
          status: isTimeout ? "timeout" : classifyFailureStatus("host_dispatch_error", msg),
          reason: isTimeout ? "timeout" : "host_dispatch_error",
          error: clean(msg, 320),
          durationMs: Math.max(0, nowFn() - t0),
          summary: "",
          claims: [],
          missingMaterials: [],
        };
      }
    }),
  );

  const reviews = settled.map((item, idx) => {
    if (item.status === "fulfilled") return item.value;
    const t = normalizedTargets[idx];
    const msg = item.reason instanceof Error ? item.reason.message : String(item.reason);
    return {
      reviewerId: t.reviewerId,
      hostId: t.hostId || (t.organId ? `organ:${t.organId}` : "unknown"),
      model: t.model || (t.organId ? `organ:${t.organId}` : "unknown"),
      ...(t.organId ? { organId: t.organId } : {}),
      status: "failed",
      reason: "unexpected_rejection",
      error: clean(msg, 320),
      summary: "",
      claims: [],
      missingMaterials: [],
    };
  });

  const totalDurationMs = Math.max(0, nowFn() - startedAllMs);
  const completedCount = reviews.filter((r) => r.status === "completed").length;
  const incompleteCount = reviews.length - completedCount;

  const dispatchMeta = {
    reviewId,
    dispatchedCount: reviews.length,
    completedCount,
    incompleteCount,
    timeoutMs,
    durationMs: totalDurationMs,
    promptSha256,
    blindIsolated: true,
    parallel: true,
    includedArtifacts,
    skippedArtifacts,
  };

  const compared = compareRecorder({
    topic,
    workspaceDir,
    reviews,
    fromDispatch: true,
    requireIndependentModels: input.requireIndependentModels === true,
    ...(Array.isArray(input.affectedFiles) ? { affectedFiles: input.affectedFiles } : {}),
    ...(typeof input.diffPreview === "string" && input.diffPreview.trim() ? { diffPreview: input.diffPreview } : {}),
    ...(Array.isArray(input.metrics) ? { metrics: input.metrics } : {}),
    ...(input.previewBindings && typeof input.previewBindings === "object" ? { previewBindings: input.previewBindings } : {}),
    ...(Array.isArray(input.availablePreviews) ? { availablePreviews: input.availablePreviews } : {}),
    dispatchMeta,
  });

  if (!compared?.ok || !compared.compare) {
    return {
      ok: false,
      status: compared?.status || 500,
      error: compared?.error || "盲审结果比对失败",
      reviewId,
      dispatch: dispatchMeta,
    };
  }

  const compare = compared.compare;
  return {
    ok: true,
    reviewId,
    compareId: compare.compareId,
    compare,
    dispatch: dispatchMeta,
    needsHumanDecision: compare.needsHumanDecision,
    silentForHuman: !compare.needsHumanDecision,
    independentMultiModel: compare.independentMultiModel,
    sameModelMultiPass: compare.sameModelMultiPass,
    antiEchoDegraded: Boolean(compare.antiEchoDegraded),
    insufficientReviewers: Boolean(compare.insufficientReviewers),
    incompleteReviewers: compare.incompleteReviewers,
    agreements: compare.agreements,
    conflicts: compare.conflicts,
    honestyNotice: compare.honestyNotice,
  };
}

/**
 * Determine whether a review-compare record still requires human decision/archiving.
 * Resolved records (`needsHumanDecision === false` or populated `resolution.choice`)
 * are never counted as pending again.
 */
export function isReviewComparePending(compare) {
  if (!compare || typeof compare !== "object") return false;
  if (compare.resolution && typeof compare.resolution === "object" && clean(compare.resolution.choice, 40)) {
    return false;
  }
  if (compare.needsHumanDecision === false) return false;
  if (compare.needsHumanDecision === true) return true;
  if (Array.isArray(compare.conflicts) && compare.conflicts.length > 0) return true;
  return false;
}

/**
 * Pure persistence payload builder for human resolution / archiving of a review-compare record.
 * Supports: `adopt_a` | `adopt_b` | `accept_partial` | `merge_compromise` | `request_more_evidence` | `dismiss` | `retry`.
 */
export function applyReviewCompareResolution(compare, input = {}) {
  if (!compare || typeof compare !== "object") {
    return { ok: false, status: 404, error: "复核记录不存在" };
  }
  const choice = clean(input.choice, 40).toLowerCase();
  if (!VALID_REVIEW_RESOLUTION_CHOICES.includes(choice)) {
    return {
      ok: false,
      status: 400,
      error: `不支持的定案选项 choice（可选：${VALID_REVIEW_RESOLUTION_CHOICES.join(" | ")}）`,
    };
  }
  const note = clean(input.note, 500);
  const actor = clean(input.actor, 80);
  const resolvedAt = clean(input.resolvedAt, 60) || new Date().toISOString();
  const resolution = {
    choice,
    note,
    resolvedAt,
    ...(actor ? { actor } : {}),
  };
  const updated = {
    ...compare,
    needsHumanDecision: false,
    resolution,
  };
  return { ok: true, compare: updated, resolution };
}
