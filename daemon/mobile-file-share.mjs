/**
 * Controlled Read-Only Desktop File Share for ShellMind (`daemon/mobile-file-share.mjs`).
 * Enables any user (over LAN, USB, or E2EE remote relay) to browse and download recent desktop
 * files (images, PDFs, Office/Markdown documents, spreadsheets, and workspace artifacts) from
 * standard user folders and active workspaces without exposing arbitrary system paths.
 * Pure Node ESM, zero external dependencies.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";

const MAX_FILE_BYTES = 12 * 1024 * 1024; // 12 MiB cap for E2EE base64 delivery
const MAX_SCAN_DEPTH = 4;
const MAX_ENTRIES_PER_ROOT = 120;
const MAX_DIRS_PER_ROOT = 80;

const ALLOWED_EXT_MIME = Object.freeze({
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".rtf": "application/rtf",
  ".html": "text/html",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".cdxml": "chemical/x-cdxml",
});

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const SKIP_DIR_NAMES = new Set([
  "node_modules", "build", "dist", ".git", ".gradle", ".idea", ".vscode",
  "__pycache__", "venv", ".venv", "target", "out", "coverage",
  "My Music", "My Pictures", "My Videos",
]);

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function normCompare(p) {
  const s = safeRealpath(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function isInsideRoot(filePath, rootPath) {
  const f = normCompare(filePath);
  const r = normCompare(rootPath);
  if (!f || !r) return false;
  if (f === r) return true;
  const sep = process.platform === "win32" ? "\\" : "/";
  return f.startsWith(`${r}${sep}`);
}

function makeFileId(realPath) {
  return `f_${createHash("sha256").update(normCompare(realPath), "utf8").digest("hex").slice(0, 14)}`;
}

export function createMobileFileShare(opts = {}) {
  const getWorkspaceDirs = typeof opts.getWorkspaceDirs === "function" ? opts.getWorkspaceDirs : () => [];
  const home = typeof opts.homeDir === "string" && opts.homeDir.trim() ? resolve(opts.homeDir.trim()) : homedir();
  const extraRoots = Array.isArray(opts.extraRoots) ? opts.extraRoots : [];
  const idToPath = new Map();

  function getApprovedRoots() {
    const raw = [
      ...(Array.isArray(getWorkspaceDirs()) ? getWorkspaceDirs() : []).map((d) => ({
        dir: String(d || ""),
        label: `项目 · ${basename(String(d || "")) || "工作区"}`,
        priority: 1,
      })),
      ...extraRoots.map((d, i) => {
        const dir = typeof d === "string" ? d : String(d?.dir || "");
        const label = (d && typeof d === "object" && typeof d.label === "string" && d.label.trim())
          ? d.label.trim()
          : (basename(dir) || "目录");
        return { dir, label, priority: 2 + i };
      }),
      { dir: join(home, "Desktop"), label: "桌面", priority: 3 },
      { dir: join(home, "Downloads"), label: "下载", priority: 4 },
      { dir: join(home, "Documents"), label: "文档", priority: 5 },
    ];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      if (!item.dir || !existsSync(item.dir)) continue;
      const real = safeRealpath(item.dir);
      const key = normCompare(real);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ dir: real, label: item.label, priority: item.priority });
    }
    return out;
  }

  function scanRoot(rootObj, results, seenPaths) {
    let visited = 0;
    let dirsVisited = 0;
    const rootNorm = normCompare(rootObj.dir);
    const sep = process.platform === "win32" ? "\\" : "/";
    const isInsideNorm = (candNorm) => Boolean(candNorm && rootNorm && (candNorm === rootNorm || candNorm.startsWith(`${rootNorm}${sep}`)));
    const walk = (dir, depth) => {
      if (depth > MAX_SCAN_DEPTH || visited >= MAX_ENTRIES_PER_ROOT || dirsVisited >= MAX_DIRS_PER_ROOT) return;
      dirsVisited += 1;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      const subdirs = [];
      for (const ent of entries) {
        if (visited >= MAX_ENTRIES_PER_ROOT) break;
        const name = ent.name;
        if (!name || name.startsWith(".") || SKIP_DIR_NAMES.has(name)) {
          continue;
        }
        if (ent.isSymbolicLink()) continue;
        const full = join(dir, name);
        if (ent.isDirectory()) {
          let dirMtime = 0;
          try { dirMtime = statSync(full).mtimeMs || 0; } catch {}
          subdirs.push({ full, dirMtime });
          continue;
        }
        if (!ent.isFile()) continue;
        const ext = extname(name).toLowerCase();
        const mime = ALLOWED_EXT_MIME[ext];
        if (!mime) continue;
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (!st.isFile() || st.size <= 0 || st.size > MAX_FILE_BYTES) continue;
        const real = resolve(full);
        const normKey = process.platform === "win32" ? real.replace(/[\\/]+$/, "").toLowerCase() : real.replace(/[\\/]+$/, "");
        if (!isInsideNorm(normKey)) continue;
        if (seenPaths.has(normKey)) continue;
        seenPaths.add(normKey);
        visited += 1;
        const fileId = makeFileId(real);
        idToPath.set(fileId, real);
        const isImage = IMAGE_EXTS.has(ext);
        const isPdf = ext === ".pdf";
        const isDoc = !isImage && !isPdf;
        const parentName = basename(dir);
        const displayFolder = depth > 0 && parentName && parentName !== rootObj.label
          ? `${rootObj.label} / ${parentName}`
          : rootObj.label;
        results.push({
          fileId,
          name,
          ext,
          mime,
          size: st.size,
          modifiedAt: st.mtime.toISOString(),
          modifiedMs: st.mtimeMs,
          folderLabel: displayFolder,
          priority: rootObj.priority,
          isImage,
          isPdf,
          isDoc,
          previewable: isImage || isPdf || ext === ".md" || ext === ".txt" || ext === ".csv" || ext === ".json" || ext === ".log",
        });
      }
      // Prioritize recently active subdirectories so deep user project outputs always surface first
      subdirs.sort((a, b) => b.dirMtime - a.dirMtime);
      const maxBranch = depth === 0 ? 24 : 16;
      for (const sd of subdirs.slice(0, maxBranch)) {
        if (visited >= MAX_ENTRIES_PER_ROOT || dirsVisited >= MAX_DIRS_PER_ROOT) break;
        walk(sd.full, depth + 1);
      }
    };
    walk(rootObj.dir, 0);
  }

  function listRecentFiles({ query = "", limit = 24, kind = "" } = {}) {
    const roots = getApprovedRoots();
    const results = [];
    const seenPaths = new Set();
    for (const r of roots) scanRoot(r, results, seenPaths);

    const q = String(query || "").trim().toLowerCase();
    const k = String(kind || "").trim().toLowerCase();
    let filtered = results;
    if (q) {
      filtered = filtered.filter(
        (f) => f.name.toLowerCase().includes(q) || f.folderLabel.toLowerCase().includes(q) || f.ext.includes(q),
      );
    }
    if (k === "pdf") filtered = filtered.filter((f) => f.isPdf);
    else if (k === "image") filtered = filtered.filter((f) => f.isImage);
    else if (k === "doc" || k === "document") filtered = filtered.filter((f) => f.isDoc);
    else if (k === "chemsmith") filtered = filtered.filter((f) => f.folderLabel.toLowerCase().includes("chemsmith") || f.name.toLowerCase().includes("chem") || f.name.toLowerCase().includes("scheme"));

    filtered.sort((a, b) => {
      const timeDiff = b.modifiedMs - a.modifiedMs;
      if (Math.abs(timeDiff) > 60_000) return timeDiff;
      return a.priority - b.priority;
    });

    const max = Math.min(50, Math.max(1, Number(limit) || 24));
    return {
      ok: true,
      count: Math.min(max, filtered.length),
      totalMatched: filtered.length,
      files: filtered.slice(0, max).map(({ modifiedMs: _m, priority: _p, ...rest }) => rest),
    };
  }

  function readFileForMobile({ fileId = "", filePath = "" } = {}) {
    const roots = getApprovedRoots();
    const cleanId = String(fileId || "").trim();
    const rawPath = String(filePath || "").trim();

    let resolvedPath = "";
    if (cleanId) {
      if (!idToPath.has(cleanId)) {
        // Refresh index once in case server restarted
        listRecentFiles({ limit: 50 });
      }
      resolvedPath = idToPath.get(cleanId) || "";
      if (!resolvedPath) {
        return { ok: false, status: 404, reason: "file_not_found", error: "未找到该文件，请先刷新电脑文件列表" };
      }
    } else if (rawPath) {
      resolvedPath = safeRealpath(rawPath);
    } else {
      return { ok: false, status: 400, reason: "missing_file_id", error: "请提供 fileId 或文件路径" };
    }

    const allowedRoot = roots.find((r) => isInsideRoot(resolvedPath, r.dir));
    if (!allowedRoot) {
      return { ok: false, status: 403, reason: "path_not_allowed", error: "该文件路径不在允许共享的目录范围内" };
    }
    if (!existsSync(resolvedPath)) {
      return { ok: false, status: 404, reason: "file_not_found", error: "目标文件不存在或已移动" };
    }
    const ext = extname(resolvedPath).toLowerCase();
    const mime = ALLOWED_EXT_MIME[ext];
    if (!mime) {
      return { ok: false, status: 403, reason: "unsupported_file_type", error: `暂不支持经手机直传该文件类型：${ext || "(无后缀)"}` };
    }
    let st;
    try {
      st = statSync(resolvedPath);
    } catch {
      return { ok: false, status: 404, reason: "stat_failed", error: "无法读取文件信息" };
    }
    if (!st.isFile()) {
      return { ok: false, status: 400, reason: "not_a_file", error: "目标不是普通文件" };
    }
    if (st.size > MAX_FILE_BYTES) {
      return {
        ok: false,
        status: 413,
        reason: "file_too_large",
        error: `文件体积 ${(st.size / (1024 * 1024)).toFixed(1)} MB 超出单次加密传输上限 12 MB`,
      };
    }

    const buf = readFileSync(resolvedPath);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const fid = makeFileId(resolvedPath);
    idToPath.set(fid, resolvedPath);

    return {
      ok: true,
      fileId: fid,
      name: basename(resolvedPath),
      ext,
      mime,
      size: buf.length,
      sha256,
      folderLabel: allowedRoot.label,
      modifiedAt: st.mtime.toISOString(),
      isImage: IMAGE_EXTS.has(ext),
      isPdf: ext === ".pdf",
      dataB64: buf.toString("base64"),
    };
  }

  return { listRecentFiles, readFileForMobile, getApprovedRoots };
}

export function mountMobileFileShareRoutes(webServer, opts = {}) {
  if (!webServer || typeof webServer.register !== "function") {
    throw new TypeError("mountMobileFileShareRoutes requires WebServer.register()");
  }
  const { checkAccess = () => ({ ok: true, status: 200 }), readJsonBody, sendJson } = opts;
  const service = createMobileFileShare(opts);

  const reg = (path, methods, handler) => webServer.register({
    kind: "exact",
    path,
    methods,
    auth: "anonymous",
    handler: async (req, res) => {
      const gate = checkAccess(req);
      if (!gate.ok) { sendJson(res, gate.status || 403, { ok: false, error: gate.error }); return; }
      return handler(req, res);
    },
  });

  const disposers = [
    reg("/api/exoskeleton/mobile/files/recent", ["GET", "POST"], async (req, res) => {
      const sp = new URL(req.url || "/", "http://127.0.0.1").searchParams;
      let body = {};
      if ((req.method || "GET").toUpperCase() === "POST" && readJsonBody) {
        body = await readJsonBody(req).catch(() => ({}));
      }
      const filters = {
        query: body?.query ?? sp.get("q") ?? "",
        kind: body?.kind ?? sp.get("kind") ?? "",
        limit: body?.limit ?? sp.get("limit") ?? 24,
      };
      const out = service.listRecentFiles(filters);
      if (req.method === "POST" && opts.firstUpgrade && opts.pairedEnvelope?.(req)) {
        await opts.firstUpgrade.include(out, filters);
      }
      sendJson(res, 200, out);
    }),
    reg("/api/exoskeleton/mobile/files/download", ["GET", "POST"], async (req, res) => {
      const sp = new URL(req.url || "/", "http://127.0.0.1").searchParams;
      let body = {};
      if ((req.method || "GET").toUpperCase() === "POST" && readJsonBody) {
        body = await readJsonBody(req).catch(() => ({}));
      }
      if (typeof body?.fileId === "string" && body.fileId.startsWith("sm-upgrade-")) {
        if (req.method !== "POST" || !opts.firstUpgrade || !opts.pairedEnvelope?.(req)) {
          sendJson(res, 403, { ok: false, error: "首次更新仅对已配对的加密手机开放。" }); return;
        }
        const result = await opts.firstUpgrade.download(body);
        sendJson(res, result.ok ? 200 : result.status, result); return;
      }
      const out = service.readFileForMobile({
        fileId: body.fileId ?? body.id ?? sp.get("fileId") ?? sp.get("id") ?? "",
        filePath: body.filePath ?? body.path ?? "",
      });
      sendJson(res, out.ok ? 200 : (out.status || 400), out);
    }),
  ];

  return {
    ...service,
    dispose() { while (disposers.length) { try { disposers.pop()?.(); } catch {} } },
  };
}
