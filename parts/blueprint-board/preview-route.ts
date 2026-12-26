import type { Stats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { RouteHandler, TimelineEvent, TimelineReaderWriter } from "../../core/contracts.ts";
import type { BlueprintStore } from "./blueprint.ts";
import { collectClosedDraftIds } from "./blueprint-drafts.ts";
import { buildHttpPreviewMeta, collectPreviewItems } from "./preview-gallery.ts";

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
};

const openDraftsByView = new WeakMap<readonly TimelineEvent[], TimelineEvent[]>();
/** Project open (unclosed) scratchpad drafts directly from timeline.jsonl. */
export function collectOpenDrafts(timeline: TimelineReaderWriter): TimelineEvent[] {
  const all = timeline.readView?.() ?? timeline.readAll();
  const cached = openDraftsByView.get(all);
  if (cached) return structuredClone(cached);
  const closed = collectClosedDraftIds(all);
  const open = all.filter((ev) => ev.kind === "draft" && !closed.has(ev.id));
  if (!Object.isFrozen(all)) return open;
  openDraftsByView.set(all, open);
  return structuredClone(open);
}

function sendStatus(res: any, status: number, message: string): void {
  res.statusCode = status;
  res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store");
  res.end?.(JSON.stringify({ error: message }));
}

function isContained(rootDir: string, candidatePath: string): boolean {
  const root = resolve(rootDir);
  const full = resolve(candidatePath);
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normFull = process.platform === "win32" ? full.toLowerCase() : full;
  if (normFull === normRoot) return true;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normFull.startsWith(prefix);
}

function hasUnsafeSegment(raw: string): boolean {
  return raw.includes("\0") || raw.split(/[\\/]/).some((seg) => seg === "..");
}

function parsePreviewTail(pathname: string, versions: readonly { versionId: string }[]): {
  pathVersionId?: string;
  pathAsset?: string;
  malformed?: boolean;
  traversal?: boolean;
} {
  const idx = pathname.indexOf("/preview");
  if (idx < 0) return {};
  const tail = pathname.slice(idx + "/preview".length);
  if (!tail || tail === "/") return {};
  const segments = tail.slice(1).split("/").filter(Boolean);
  if (segments.length === 0) return {};
  const decoded: string[] = [];
  for (const seg of segments) {
    try {
      const value = decodeURIComponent(seg);
      if (hasUnsafeSegment(value) || value.includes("\\")) return { traversal: true };
      decoded.push(value);
    } catch {
      return { malformed: true };
    }
  }
  if (versions.some((v) => v.versionId === decoded[0])) {
    return {
      pathVersionId: decoded[0],
      ...(decoded.length > 1 ? { pathAsset: decoded.slice(1).join("/") } : {}),
    };
  }
  return { pathAsset: decoded.join("/") };
}

const ALLOWED_WORKBENCH_PREVIEW_PREFIXES = [
  ".workbench/preview/",
  ".workbench/previews/",
  ".workbench/sandbox/",
];

function isSensitivePath(workspaceRoot: string, targetPath: string): boolean {
  const rel = relative(workspaceRoot, targetPath).replaceAll("\\", "/");
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return true;
  const lower = rel.toLowerCase();
  if (lower === ".git" || lower.startsWith(".git/")) return true;
  if (lower === ".env" || /(^|\/)\.env($|\.)/.test(lower)) return true;
  if (lower === ".workbench" || (
    lower.startsWith(".workbench/")
    && !ALLOWED_WORKBENCH_PREVIEW_PREFIXES.some((prefix) => lower.startsWith(prefix))
  )) return true;
  return false;
}

function readHeader(headers: Record<string, unknown> | undefined, name: string): string {
  if (!headers) return "";
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw = headers[key];
    const val = Array.isArray(raw) ? raw[0] : raw;
    return typeof val === "string" ? val.trim() : "";
  }
  return "";
}

function parseByteRange(rawHeader: string, totalSize: number): { start: number; end: number } | null {
  if (totalSize <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rawHeader.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(totalSize - 1, Number(rawEnd)) : totalSize - 1;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) return null;
  return { start, end };
}

async function sendPreviewBytes(
  httpReq: { headers?: Record<string, unknown> },
  res: ServerResponse,
  resolved: string,
  expected: Stats,
  isHead: boolean,
): Promise<void> {
  const totalSize = expected.size;
  const raw = readHeader(httpReq.headers, "range");
  const range = raw ? parseByteRange(raw, totalSize) : null;
  res.setHeader?.("content-type", MIME_BY_EXT[extname(resolved).toLowerCase()] ?? "application/octet-stream");
  res.setHeader?.("cache-control", "no-store");
  res.setHeader?.("x-content-type-options", "nosniff");
  res.setHeader?.("accept-ranges", "bytes");
  if (raw && !range) {
    res.statusCode = 416;
    res.setHeader?.("content-range", `bytes */${totalSize}`);
    res.end();
    return;
  }
  const { start, end } = range ?? { start: 0, end: totalSize - 1 };
  const headers = () => {
    res.statusCode = range ? 206 : 200;
    if (range) res.setHeader?.("content-range", `bytes ${start}-${end}/${totalSize}`);
    res.setHeader?.("content-length", String(end - start + 1));
  };
  if (isHead || totalSize === 0) {
    headers();
    res.end();
    return;
  }
  const file = await open(resolved, "r").catch(() => null);
  if (!file) return sendStatus(res, 404, "预览文件已不可读");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino || info.size !== totalSize) {
      return sendStatus(res, 409, "预览文件已变化，请重新打开");
    }
    if (res.destroyed) return;
    headers();
    const stream = file.createReadStream({ start, end, highWaterMark: 64 * 1024 });
    if (typeof res.write === "function" && typeof res.on === "function") {
      // Native responses apply backpressure. A disconnect also destroys the file stream.
      await pipeline(stream, res);
    } else if (typeof res.write === "function") {
      // The in-process mobile relay accepts chunks without Node stream events.
      for await (const chunk of stream) res.write(chunk);
      res.end();
    } else {
      // A few embedded callers accept only end(body).
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      res.end(Buffer.concat(chunks));
    }
  } catch (error) {
    if (!res.destroyed && !res.writableEnded) throw error;
  } finally {
    await file.close();
  }
}

/**
 * Safe read-only preview endpoint (`GET /api/workbench-v2/preview?versionId=...`).
 * Serves registered preview entries and relative static assets inside the preview
 * directory while strictly blocking directory traversal outside workspaceDir/preview.
 */
export function createPreviewRouteHandler(
  workspaceDir: string,
  blueprint: BlueprintStore,
): RouteHandler {
  return async ({ req, res, url }) => {
    const httpReq = req as { method?: string; headers?: Record<string, unknown> };
    const httpRes = res as ServerResponse;
    const method = (httpReq?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      httpRes.setHeader?.("allow", "GET, HEAD");
      sendStatus(httpRes, 405, `不允许使用 ${method} 方法访问预览路由`);
      return;
    }

    const state = blueprint.loadPreview();
    const tail = parsePreviewTail(url.pathname, state.versions);
    if (tail.traversal) {
      sendStatus(httpRes, 403, "禁止越权访问预览目录之外的路径");
      return;
    }
    if (tail.malformed) {
      sendStatus(httpRes, 400, "非法的预览资源路径编码");
      return;
    }

    const requestedId = url.searchParams.get("versionId")?.trim() || tail.pathVersionId || "";
    const targetId = requestedId || state.approvedVersionId || state.currentVersionId || state.versions.at(-1)?.versionId || "";
    const version = targetId ? state.versions.find((v) => v.versionId === targetId) : undefined;
    if (!version) {
      sendStatus(httpRes, 404, targetId ? `未找到预览版本：${targetId}` : "当前尚未注册任何预览版本");
      return;
    }

    const rawPath = version.filePath.trim();
    if (!rawPath || /^https?:\/\//i.test(rawPath)) {
      sendStatus(httpRes, 400, "外部 URL 预览不通过本地 /preview 路由提供");
      return;
    }
    const entryResolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceDir, rawPath);
    if (!isContained(workspaceDir, entryResolved)) {
      sendStatus(httpRes, 403, "预览文件路径越出工作区边界");
      return;
    }

    const entry = await stat(entryResolved).catch(() => null);
    if (!entry) {
      sendStatus(httpRes, 404, `磁盘上未找到预览入口：${rawPath}`);
      return;
    }

    if (url.searchParams.get("meta") === "1") {
      try {
        const metaPayload = await buildHttpPreviewMeta(workspaceDir, version, method === "HEAD");
        httpRes.statusCode = 200;
        httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
        httpRes.setHeader?.("cache-control", "no-store");
        httpRes.end?.(method === "HEAD" ? undefined : JSON.stringify(metaPayload));
      } catch (err) {
        sendStatus(httpRes, 403, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const itemParam = url.searchParams.get("item")?.trim() || "";
    const queryAsset = url.searchParams.get("asset")?.trim() || url.searchParams.get("file")?.trim() || "";
    const relAsset = queryAsset || tail.pathAsset || "";
    let resolved = entryResolved;
    let resolvedFromItem = false;
    if (itemParam !== "") {
      const idx = Number(itemParam);
      const items = (Array.isArray(version.items) && version.items.length > 0 ? version.items : collectPreviewItems(workspaceDir, rawPath)) ?? [];
      if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) {
        sendStatus(httpRes, 404, `未找到第 ${itemParam} 项预览图片`);
        return;
      }
      resolved = resolve(workspaceDir, items[idx].path);
      resolvedFromItem = true;
    } else if (relAsset) {
      if (isAbsolute(relAsset) || hasUnsafeSegment(relAsset)) {
        sendStatus(httpRes, 403, "静态资源路径越出预览目录边界");
        return;
      }
      const entryDir = entry.isDirectory() ? entryResolved : dirname(entryResolved);
      resolved = resolve(entryDir, relAsset);
      if (!isContained(entryDir, resolved) || !isContained(workspaceDir, resolved)) {
        sendStatus(httpRes, 403, "静态资源路径越出预览目录边界");
        return;
      }
    } else if (entry.isDirectory()) {
      const items = (Array.isArray(version.items) && version.items.length > 0 ? version.items : collectPreviewItems(workspaceDir, rawPath)) ?? [];
      if (items.length > 0) { resolved = resolve(workspaceDir, items[0].path); resolvedFromItem = true; }
      else resolved = resolve(entryResolved, "index.html");
    }

    const target = resolved === entryResolved ? entry : await stat(resolved).catch(() => null);
    if (!target?.isFile()) {
      sendStatus(httpRes, 404, `磁盘上未找到预览文件：${relAsset || rawPath}`);
      return;
    }

    const realWs = await realpath(workspaceDir);
    const realEntry = await realpath(entryResolved);
    const realTarget = resolved === entryResolved ? realEntry : await realpath(resolved);
    const realEntryDir = entry.isDirectory() ? realEntry : dirname(realEntry);
    if (!isContained(realWs, realEntry) || !isContained(realWs, realTarget) || (!resolvedFromItem && relAsset && !isContained(realEntryDir, realTarget))) {
      sendStatus(httpRes, 403, "预览资源通过链接越出工作区或预览目录边界");
      return;
    }
    if (isSensitivePath(realWs, realTarget)) {
      sendStatus(httpRes, 403, "禁止通过预览路由读取工作区敏感文件");
      return;
    }

    await sendPreviewBytes(httpReq, httpRes, realTarget, target, method === "HEAD");
  };
}
