/**
 * Shared zero-dependency text & cross-platform workspace path utilities (`core/shared-text-ws.mjs`).
 * Enforces Windows case-insensitive drive/path canonicalization so `C:\Foo` and `c:/foo/`
 * always match safely without breaking POSIX case-sensitivity.
 */
import { posix, win32 } from "node:path";

const WIN_DRIVE_ROOT_RE = /^[a-z]:\\$/i;

export function cleanStr(value, maxLen = 0) {
  const text = typeof value === "string" ? value.trim() : "";
  if (maxLen > 0 && text.length > maxLen) return text.slice(0, maxLen);
  return text;
}

export function clipText(value, maxLen = 200) {
  const text = cleanStr(value);
  if (maxLen <= 0 || text.length <= maxLen) return text;
  return maxLen > 1 ? `${text.slice(0, maxLen - 1)}…` : text.slice(0, maxLen);
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function looksLikeWindowsPath(raw) {
  return /^[a-z]:[\\/]/i.test(raw) || raw.startsWith("\\\\");
}

export function normalizeWorkspaceKey(rawPath, platform = process.platform) {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return "";
  if (trimmed === "@all") return "@all";

  const isWin = platform === "win32" || looksLikeWindowsPath(trimmed);
  if (isWin) {
    const slashed = trimmed.replace(/\//g, "\\");
    let norm = win32.normalize(slashed);
    while (norm.length > 1 && norm.endsWith("\\") && !WIN_DRIVE_ROOT_RE.test(norm) && norm !== "\\\\") {
      norm = norm.slice(0, -1);
    }
    return norm.toLowerCase();
  }

  let norm = posix.normalize(trimmed);
  while (norm.length > 1 && norm.endsWith("/")) {
    norm = norm.slice(0, -1);
  }
  return norm;
}

export function sameWorkspace(a, b, platform = process.platform) {
  const ka = normalizeWorkspaceKey(a, platform);
  const kb = normalizeWorkspaceKey(b, platform);
  return Boolean(ka && kb && ka === kb);
}

export function isPathWithin(parentDir, targetPath, platform = process.platform) {
  const parentKey = normalizeWorkspaceKey(parentDir, platform);
  const targetKey = normalizeWorkspaceKey(targetPath, platform);
  if (!parentKey || !targetKey || parentKey === "@all" || targetKey === "@all") return false;

  const isWin = platform === "win32" || looksLikeWindowsPath(parentKey) || looksLikeWindowsPath(targetKey);
  const pathMod = isWin ? win32 : posix;
  if (!pathMod.isAbsolute(parentKey) || !pathMod.isAbsolute(targetKey)) return false;

  const rel = pathMod.relative(parentKey, targetKey);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${pathMod.sep}`) || pathMod.isAbsolute(rel)) return false;
  return true;
}
