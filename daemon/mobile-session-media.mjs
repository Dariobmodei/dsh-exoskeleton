/**
 * Controlled paired-mobile session media registry (`daemon/mobile-session-media.mjs`).
 *
 * Maps session attachment paths discovered by trusted server-side history parsers into opaque,
 * per-process HMAC tokens (`sm_<32-hex>`). The phone never receives or submits raw host file
 * paths. On read, every token is re-verified with `lstat` + `realpath` against strict allowlisted
 * user-attachment directories (rejecting symlinks, junctions, hard links, traversal, and internal
 * metadata files) and bounded to <= 4 MiB.
 *
 * Pure Node ESM, zero external dependencies.
 */
import { createHmac, randomBytes } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPathWithin, sameWorkspace } from "../core/shared-text-ws.mjs";

export const SESSION_MEDIA_MAX_BYTES = 4 * 1024 * 1024;
const MAX_REGISTRY_ENTRIES = 4096;
const TOKEN_RE = /^sm_[0-9a-f]{32}$/;
const SAFE_SESSION_ID_RE = /^[a-z0-9][a-z0-9._-]{0,119}$/i;
const SAFE_HASH_DIR_RE = /^[0-9a-f]{64}$/i;
const ANTIGRAVITY_PRODUCTS = new Set(["antigravity", "antigravity-cli", "antigravity-ide"]);
const ALLOWED_KINDS = new Set(["image", "pdf", "audio", "file"]);

const EXT_MIME = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".avif": "image/avif",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".flac": "audio/flac",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".xml": "application/xml",
  ".yml": "text/yaml",
  ".yaml": "text/yaml",
});

const MOBILE_ATTACHMENT_INTERNAL_RE = /^(?:owner|sent\.json|[0-7]\.(?:part|slot))$/i;

function isSafeLocalAbsolutePath(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 4096) return false;
  if (/[\0\r\n]/.test(raw)) return false;
  if (raw.startsWith("\\\\") || raw.startsWith("//")) return false;
  if (!isAbsolute(raw)) return false;
  const segments = raw.split(/[\\/]/);
  if (segments.includes("..")) return false;
  if (process.platform === "win32" && !/^[a-z]:[\\/][^:]*$/i.test(raw)) return false;
  return true;
}

function normKey(p) {
  const s = resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function safeDisplayName(rawName, localPath) {
  const candidate = typeof rawName === "string" && rawName.trim() ? rawName.trim() : basename(localPath);
  const cleaned = candidate.replace(/[\x00-\x1f\x7f\\/]+/g, "_").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "attachment";
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
}

function inferKind(name, rawKind) {
  if (typeof rawKind === "string" && ALLOWED_KINDS.has(rawKind)) return rawKind;
  const ext = extname(name || "").toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".heic", ".heif", ".avif"].includes(ext)) {
    return "image";
  }
  if (ext === ".pdf") return "pdf";
  if ([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac", ".amr"].includes(ext)) return "audio";
  return "file";
}

function detectMimeType(buf, name, localPath) {
  if (Buffer.isBuffer(buf) && buf.length >= 12) {
    if (
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
    ) {
      return "image/png";
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return "image/jpeg";
    }
    const head12 = buf.subarray(0, 12).toString("latin1");
    if (head12.startsWith("RIFF") && head12.endsWith("WEBP")) {
      return "image/webp";
    }
    if (head12.startsWith("GIF87a") || head12.startsWith("GIF89a")) {
      return "image/gif";
    }
    if (/^%PDF-\d\.\d/.test(head12)) {
      return "application/pdf";
    }
  }
  const ext = (extname(name || "") || extname(localPath || "")).toLowerCase();
  return EXT_MIME[ext] || "application/octet-stream";
}

async function resolveRealDir(dir) {
  if (!isSafeLocalAbsolutePath(dir)) return "";
  try {
    const st = await lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return "";
    return await realpath(dir);
  } catch {
    return "";
  }
}

async function verifyNoSymlinkSegments(baseRealDir, targetResolvedPath) {
  const rel = relative(baseRealDir, targetResolvedPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;
  let cursor = baseRealDir;
  for (let i = 0; i < parts.length; i++) {
    cursor = join(cursor, parts[i]);
    let st;
    try {
      st = await lstat(cursor);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return false;
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return false;
    } else {
      if (!st.isFile() || st.nlink !== 1) return false;
    }
  }
  return true;
}

function isAllowedRelativeLayout(kind, relParts, expectedSessionId) {
  if (!Array.isArray(relParts) || relParts.length === 0) return false;
  const fileName = relParts[relParts.length - 1];
  if (!fileName || fileName.startsWith(".") || fileName.includes("..")) return false;

  if (kind === "gemini") {
    // <geminiRoot>/<product>/brain/<sessionId>/.user_uploaded/<file>
    if (relParts.length !== 5) return false;
    const [product, brain, sid, uploaded] = relParts;
    if (!ANTIGRAVITY_PRODUCTS.has(product.toLowerCase())) return false;
    if (brain.toLowerCase() !== "brain") return false;
    if (!SAFE_SESSION_ID_RE.test(sid) || sid.includes("..")) return false;
    if (expectedSessionId && SAFE_SESSION_ID_RE.test(expectedSessionId) && sid.toLowerCase() !== expectedSessionId.toLowerCase()) {
      return false;
    }
    if (uploaded.toLowerCase() !== ".user_uploaded") return false;
    return true;
  }

  if (kind === "mobile-attachments") {
    // <exoHome>/tape/mobile-attachments/<64-hex>/<file>
    if (relParts.length !== 2) return false;
    const [hashDir, name] = relParts;
    if (!SAFE_HASH_DIR_RE.test(hashDir)) return false;
    if (MOBILE_ATTACHMENT_INTERNAL_RE.test(name)) return false;
    return true;
  }

  if (kind === "exo-uploads") {
    // <exoHome>/uploads/<file> or <exoHome>/uploads/<subdir>/<file>
    if (relParts.length < 1 || relParts.length > 2) return false;
    for (const seg of relParts) {
      if (!seg || seg.startsWith(".") || seg.includes("..")) return false;
    }
    return true;
  }

  return false;
}

export function createSessionMediaRegistry({ exoHome = "", geminiRoot = "", maxEntries = MAX_REGISTRY_ENTRIES } = {}) {
  const secret = randomBytes(32);
  const entries = new Map();
  const limitEntries = Number.isInteger(maxEntries) && maxEntries > 0 ? Math.min(maxEntries, 16384) : MAX_REGISTRY_ENTRIES;

  function makeToken(sessionId, localPath) {
    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    const digest = createHmac("sha256", secret)
      .update(JSON.stringify([sid, normKey(localPath)]))
      .digest("hex")
      .slice(0, 32);
    return `sm_${digest}`;
  }

  function register({ sessionId = "", localPath, name, kind, sizeBytes } = {}) {
    if (!isSafeLocalAbsolutePath(localPath)) return null;
    const displayName = safeDisplayName(name, localPath);
    const resolvedKind = inferKind(displayName, kind);
    const cleanSize = Number.isSafeInteger(sizeBytes) && sizeBytes > 0 ? sizeBytes : undefined;
    const mediaToken = makeToken(sessionId, localPath);
    const record = {
      mediaToken,
      sessionId: typeof sessionId === "string" ? sessionId.trim() : "",
      localPath: resolve(localPath),
      name: displayName,
      kind: resolvedKind,
      ...(cleanSize !== undefined ? { sizeBytes: cleanSize } : {}),
    };
    entries.delete(mediaToken);
    entries.set(mediaToken, record);
    if (entries.size > limitEntries) {
      const oldest = entries.keys().next().value;
      if (oldest) entries.delete(oldest);
    }
    return {
      name: record.name,
      kind: record.kind,
      ...(record.sizeBytes !== undefined ? { sizeBytes: record.sizeBytes } : {}),
      mediaToken: record.mediaToken,
    };
  }

  async function resolveAllowedRoots() {
    const roots = [];
    if (geminiRoot) {
      const realGemini = await resolveRealDir(geminiRoot);
      if (realGemini) roots.push({ kind: "gemini", dir: realGemini, rawDir: resolve(geminiRoot) });
    }
    if (exoHome) {
      const realExo = await resolveRealDir(exoHome);
      if (realExo) {
        const rawMobDir = resolve(join(exoHome, "tape", "mobile-attachments"));
        const mobDir = await resolveRealDir(join(realExo, "tape", "mobile-attachments"));
        if (mobDir && isPathWithin(realExo, mobDir)) {
          roots.push({ kind: "mobile-attachments", dir: mobDir, rawDir: rawMobDir });
        }
        const rawUpDir = resolve(join(exoHome, "uploads"));
        const upDir = await resolveRealDir(join(realExo, "uploads"));
        if (upDir && isPathWithin(realExo, upDir)) {
          roots.push({ kind: "exo-uploads", dir: upDir, rawDir: rawUpDir });
        }
      }
    }
    return roots;
  }

  async function read({ mediaToken, maxBytes } = {}) {
    if (typeof mediaToken !== "string" || !TOKEN_RE.test(mediaToken)) {
      return { ok: false, status: 400, reason: "invalid_media_token", error: "附件标识无效。" };
    }
    let effectiveMax = SESSION_MEDIA_MAX_BYTES;
    if (maxBytes !== undefined) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > SESSION_MEDIA_MAX_BYTES) {
        return { ok: false, status: 400, reason: "invalid_max_bytes", error: "读取上限必须在 1 字节至 4 MiB 之间。" };
      }
      effectiveMax = maxBytes;
    }

    const entry = entries.get(mediaToken);
    if (!entry) {
      return { ok: false, status: 404, reason: "media_not_found", error: "未找到对应的会话附件，请刷新历史记录后重试。" };
    }
    if (!isSafeLocalAbsolutePath(entry.localPath)) {
      return { ok: false, status: 403, reason: "path_not_allowed", error: "该附件路径不在允许读取范围内。" };
    }

    const allowedRoots = await resolveAllowedRoots();
    const preMatched = allowedRoots.some((root) => {
      const base = isPathWithin(root.dir, entry.localPath)
        ? root.dir
        : (isPathWithin(root.rawDir, entry.localPath) ? root.rawDir : "");
      if (!base) return false;
      const rel = relative(base, entry.localPath);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
      const relParts = rel.split(/[\\/]+/).filter(Boolean);
      return isAllowedRelativeLayout(root.kind, relParts, entry.sessionId);
    });
    if (!preMatched) {
      return { ok: false, status: 403, reason: "path_not_allowed", error: "该附件不在允许读取的安全目录白名单内。" };
    }

    let initialStat;
    try {
      initialStat = await lstat(entry.localPath);
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
        return { ok: false, status: 404, reason: "media_not_found", error: "该会话附件原文件已不存在。" };
      }
      return { ok: false, status: 403, reason: "path_not_allowed", error: "无法核验该附件原文件。" };
    }
    if (initialStat.isSymbolicLink() || !initialStat.isFile() || initialStat.nlink !== 1) {
      return { ok: false, status: 403, reason: "path_not_allowed", error: "拒绝读取符号链接或非常规文件。" };
    }

    let realFile;
    try {
      realFile = await realpath(entry.localPath);
    } catch {
      return { ok: false, status: 403, reason: "path_not_allowed", error: "无法核验该附件真实位置。" };
    }

    let matchedRoot = null;
    for (const root of allowedRoots) {
      if (!isPathWithin(root.dir, realFile)) continue;
      const rel = relative(root.dir, realFile);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
      const relParts = rel.split(/[\\/]+/).filter(Boolean);
      if (!isAllowedRelativeLayout(root.kind, relParts, entry.sessionId)) continue;
      const chainClean = await verifyNoSymlinkSegments(root.dir, realFile);
      if (!chainClean) continue;
      // Also verify that the original registered path itself has no symlink indirection outside the root
      const origBase = isPathWithin(root.dir, entry.localPath)
        ? root.dir
        : (isPathWithin(root.rawDir, entry.localPath) ? root.rawDir : "");
      if (!origBase) continue;
      const origRel = relative(origBase, entry.localPath);
      const normRel = (s) => (process.platform === "win32" ? s.replace(/\\/g, "/").toLowerCase() : s.replace(/\\/g, "/"));
      if (normRel(origRel) !== normRel(rel)) continue;
      const origClean = sameWorkspace(realFile, entry.localPath)
        ? true
        : await verifyNoSymlinkSegments(origBase, entry.localPath);
      if (!origClean) continue;
      matchedRoot = root;
      break;
    }

    if (!matchedRoot) {
      return { ok: false, status: 403, reason: "path_not_allowed", error: "该附件不在允许读取的安全目录白名单内。" };
    }

    let fd;
    try {
      fd = await open(realFile, "r");
      const fstat = await fd.stat();
      if (
        !fstat.isFile()
        || fstat.nlink !== 1
        || fstat.ino !== initialStat.ino
        || fstat.dev !== initialStat.dev
      ) {
        return { ok: false, status: 403, reason: "path_not_allowed", error: "文件状态发生变化，拒绝读取。" };
      }
      if (fstat.size <= 0) {
        return { ok: false, status: 404, reason: "media_empty", error: "附件文件内容为空。" };
      }
      if (fstat.size > effectiveMax) {
        return {
          ok: false,
          status: 413,
          reason: "media_too_large",
          sizeBytes: fstat.size,
          maxBytes: effectiveMax,
          error: `附件体积超过单次读取上限（${Math.round(effectiveMax / (1024 * 1024))} MiB）。`,
        };
      }
      const buf = Buffer.allocUnsafe(fstat.size);
      let offset = 0;
      while (offset < fstat.size) {
        const { bytesRead } = await fd.read(buf, offset, fstat.size - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== fstat.size) {
        return { ok: false, status: 409, reason: "media_changed", error: "读取过程中文件长度变化，请重试。" };
      }
      const mimeType = detectMimeType(buf, entry.name, realFile);
      const kind = mimeType.startsWith("image/") ? "image"
        : mimeType === "application/pdf" ? "pdf"
        : mimeType.startsWith("audio/") ? "audio"
        : entry.kind;
      return {
        ok: true,
        name: entry.name,
        kind,
        mimeType,
        sizeBytes: buf.length,
        dataB64: buf.toString("base64"),
      };
    } catch {
      return { ok: false, status: 500, reason: "media_read_failed", error: "暂时无法读取该会话附件。" };
    } finally {
      if (fd) await fd.close().catch(() => {});
    }
  }

  return Object.freeze({
    register,
    read,
    size: () => entries.size,
  });
}
