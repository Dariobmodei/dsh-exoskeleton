/**
 * Shared zero-dependency filesystem utilities (`core/shared-fs.mjs`).
 * Provides Windows-safe atomic file/JSON writes (unique temp files + rename retry/fallback)
 * and safe JSON reading.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const WIN_RETRYABLE_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EEXIST"]);

export function ensureDir(dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim()) {
    throw new Error("ensureDir requires a non-empty directory path");
  }
  mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

function makeTempPath(filePath) {
  const salt = randomBytes(4).toString("hex");
  return `${filePath}.${process.pid}.${Date.now()}.${salt}.tmp`;
}

export function atomicWriteFile(filePath, content, encoding = "utf8") {
  ensureDir(dirname(filePath));
  const tmpPath = makeTempPath(filePath);
  try {
    if (Buffer.isBuffer(content)) {
      writeFileSync(tmpPath, content);
    } else {
      writeFileSync(tmpPath, String(content ?? ""), encoding);
    }
    let renamed = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        renameSync(tmpPath, filePath);
        renamed = true;
        break;
      } catch (err) {
        lastErr = err;
        if (!WIN_RETRYABLE_CODES.has(err?.code)) break;
      }
    }
    if (!renamed) {
      if (WIN_RETRYABLE_CODES.has(lastErr?.code)) {
        if (Buffer.isBuffer(content)) writeFileSync(filePath, content);
        else writeFileSync(filePath, String(content ?? ""), encoding);
      } else if (lastErr) {
        throw lastErr;
      }
    }
  } finally {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore temp cleanup failure */ }
  }
}

export function atomicWriteJson(filePath, data, opts = {}) {
  const spaces = typeof opts === "number"
    ? opts
    : (typeof opts?.spaces === "number" ? opts.spaces : 2);
  const trailingNewline = opts?.trailingNewline !== false;
  const serialized = `${JSON.stringify(data, null, spaces)}${trailingNewline ? "\n" : ""}`;
  atomicWriteFile(filePath, serialized, "utf8");
}

export function readJsonSafe(filePath, fallback = null) {
  if (typeof filePath !== "string" || !filePath.trim()) return fallback;
  if (!existsSync(filePath)) return fallback;
  try {
    const raw = readFileSync(filePath, "utf8");
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
