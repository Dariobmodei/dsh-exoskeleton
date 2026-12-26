#!/usr/bin/env node
/**
 * Zero-dependency Reference Open View Slot Panel (`examples/custom-view-panel/server.mjs`).
 *
 * Starts a local loopback server on 127.0.0.1 (default port 4179) that:
 * - Reads `?workspace=...` or `?workspaceDir=...` passed by Exoskeleton (`passWorkspaceParam: true`)
 * - Scans workspace files and classifies them into docs / code / media / config / other
 * - Serves instant offline previews for plain text, Markdown, JSON, images, SVG, and raw blobs
 * - Enforces strict workspace boundary & loopback-only access
 *
 * Pure Node ESM, zero external dependencies.
 * Usage:
 *   node examples/custom-view-panel/server.mjs
 *   node examples/custom-view-panel/server.mjs --port 4179 --workspace /path/to/project
 */
import http from "node:http";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = join(HERE, "index.html");

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4179;
const MAX_SCAN_FILES = 1500;
const MAX_SCAN_DEPTH = 6;
const MAX_TEXT_PREVIEW_BYTES = 256 * 1024;
const MAX_RAW_FILE_BYTES = 25 * 1024 * 1024;

const IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".cache",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  ".worktrees",
  ".idea",
  ".vscode",
]);

const DOC_EXTS = new Set([
  ".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc", ".tex", ".org", ".rtf", ".pdf", ".doc", ".docx",
]);

const CODE_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".go", ".rs", ".java", ".kt", ".swift",
  ".c", ".cc", ".cpp", ".h", ".hpp", ".cs", ".rb", ".php", ".sh", ".bash", ".zsh", ".ps1",
  ".bat", ".cmd", ".css", ".scss", ".less", ".html", ".htm", ".vue", ".svelte", ".sql", ".r", ".lua",
]);

const IMAGE_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif",
]);

const MODEL_3D_EXTS = new Set([
  ".glb", ".gltf", ".obj", ".stl", ".ply", ".fbx", ".3mf", ".dae",
]);

const MEDIA_EXTRA_EXTS = new Set([
  ...IMAGE_EXTS,
  ...MODEL_3D_EXTS,
  ".mmd", ".mermaid", ".drawio", ".dot", ".cdx", ".cdxml", ".mol", ".sdf", ".pdb", ".xyz", ".cif",
]);

const CONFIG_EXTS = new Set([
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env", ".xml",
  ".csv", ".tsv", ".properties", ".editorconfig", ".gitignore", ".npmrc",
]);

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".pdf": "application/pdf",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".obj": "text/plain; charset=utf-8",
  ".stl": "model/stl",
};

export const CATEGORY_META = Object.freeze([
  { id: "docs", label: "文档" },
  { id: "code", label: "代码" },
  { id: "media", label: "图表" },
  { id: "config", label: "配置" },
  { id: "other", label: "其他" },
]);

function normPathKey(p) {
  const s = resolve(String(p || "")).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function isInsideDir(rootDir, targetAbs) {
  const a = normPathKey(rootDir);
  const b = normPathKey(targetAbs);
  return b === a || b.startsWith(`${a}/`);
}

function isLoopbackAddress(rawAddr) {
  const clean = String(rawAddr || "").trim().replace(/^::ffff:/i, "").toLowerCase();
  return !clean || clean === "127.0.0.1" || clean === "::1";
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.end(JSON.stringify(data));
}

export function classifyFile(relPath) {
  const name = basename(String(relPath || ""));
  const lowerName = name.toLowerCase();
  const ext = extname(lowerName);

  let category = "other";
  if (DOC_EXTS.has(ext) || lowerName === "readme" || lowerName === "license" || lowerName === "changelog") {
    category = "docs";
  } else if (MEDIA_EXTRA_EXTS.has(ext)) {
    category = "media";
  } else if (CONFIG_EXTS.has(ext) || lowerName.startsWith(".env") || lowerName === "dockerfile" || lowerName === "makefile") {
    category = "config";
  } else if (CODE_EXTS.has(ext)) {
    category = "code";
  }

  let previewKind = "text";
  if (ext === ".md" || ext === ".markdown" || ext === ".mdx") {
    previewKind = "markdown";
  } else if (ext === ".json") {
    previewKind = "json";
  } else if (ext === ".svg") {
    previewKind = "svg";
  } else if (IMAGE_EXTS.has(ext)) {
    previewKind = "image";
  } else if (MODEL_3D_EXTS.has(ext)) {
    previewKind = "3d";
  } else if (ext === ".pdf" || ext === ".doc" || ext === ".docx" || ext === ".cdx") {
    previewKind = "binary";
  }

  return { category, previewKind, ext };
}

export function resolveSafeWorkspace(rawWorkspace, fallbackWorkspace) {
  const raw = typeof rawWorkspace === "string" && rawWorkspace.trim() ? rawWorkspace.trim() : fallbackWorkspace;
  if (!raw) return { ok: false, status: 400, error: "未指定工作区目录 workspace" };
  const abs = resolve(raw);
  if (!existsSync(abs)) {
    return { ok: false, status: 404, error: `工作区目录不存在：${abs}` };
  }
  let st;
  try {
    st = statSync(abs);
  } catch {
    return { ok: false, status: 400, error: `无法访问工作区目录：${abs}` };
  }
  if (!st.isDirectory()) {
    return { ok: false, status: 400, error: `指定路径不是目录：${abs}` };
  }
  let realRoot = abs;
  try { realRoot = realpathSync(abs); } catch { /* keep resolved abs */ }
  return { ok: true, workspaceDir: realRoot };
}

function resolveWorkspaceFile(workspaceDir, rawRelPath) {
  const rel = typeof rawRelPath === "string" ? rawRelPath.trim() : "";
  if (!rel || rel.includes("\0")) {
    return { ok: false, status: 400, error: "缺少有效的文件路径参数 path" };
  }
  const candidate = resolve(workspaceDir, rel);
  if (!isInsideDir(workspaceDir, candidate)) {
    return { ok: false, status: 403, error: "拒绝访问工作区边界之外的文件" };
  }
  if (!existsSync(candidate)) {
    return { ok: false, status: 404, error: `文件不存在：${rel}` };
  }
  let realFile = candidate;
  try {
    realFile = realpathSync(candidate);
  } catch {
    return { ok: false, status: 404, error: `无法读取文件：${rel}` };
  }
  if (!isInsideDir(workspaceDir, realFile)) {
    return { ok: false, status: 403, error: "符号链接越出工作区边界，已拦截" };
  }
  const st = statSync(realFile);
  if (!st.isFile()) {
    return { ok: false, status: 400, error: "目标不是可预览的普通文件" };
  }
  const cleanRel = relative(workspaceDir, realFile).replace(/\\/g, "/");
  return { ok: true, absPath: realFile, relPath: cleanRel, stat: st };
}

export function scanWorkspaceFiles(workspaceDir, opts = {}) {
  const maxFiles = Number(opts.maxFiles) > 0 ? Math.floor(Number(opts.maxFiles)) : MAX_SCAN_FILES;
  const maxDepth = Number(opts.maxDepth) > 0 ? Math.floor(Number(opts.maxDepth)) : MAX_SCAN_DEPTH;
  const started = Date.now();
  const files = [];
  const counts = { docs: 0, code: 0, media: 0, config: 0, other: 0 };
  let truncated = false;

  function walk(curDir, depth) {
    if (files.length >= maxFiles) {
      truncated = true;
      return;
    }
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      const name = entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(name) || (name.startsWith(".") && name !== ".github" && name !== ".workbench")) continue;
        walk(join(curDir, name), depth + 1);
      } else if (entry.isFile()) {
        const abs = join(curDir, name);
        let st;
        try { st = statSync(abs); } catch { continue; }
        const relPath = relative(workspaceDir, abs).replace(/\\/g, "/");
        const { category, previewKind, ext } = classifyFile(relPath);
        counts[category] = (counts[category] || 0) + 1;
        files.push({
          relPath,
          name,
          dir: dirname(relPath) === "." ? "" : dirname(relPath),
          ext,
          category,
          previewKind,
          bytes: st.size,
          mtimeMs: Math.round(st.mtimeMs),
        });
      }
    }
  }

  walk(workspaceDir, 0);
  files.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.relPath.localeCompare(b.relPath));

  return {
    ok: true,
    workspaceDir,
    workspaceName: basename(workspaceDir) || workspaceDir,
    totalFiles: files.length,
    truncated,
    scannedMs: Math.max(0, Date.now() - started),
    categories: CATEGORY_META.map((c) => ({ ...c, count: counts[c.id] || 0 })),
    files,
  };
}

function getWorkspaceFromSearchParams(sp) {
  return sp.get("workspaceDir") || sp.get("workspace") || sp.get("dir") || "";
}

export async function startCustomViewServer(options = {}) {
  const host = typeof options.host === "string" && options.host.trim() ? options.host.trim() : DEFAULT_HOST;
  const requestedPort = Number.isInteger(options.port) && options.port >= 0 ? options.port : DEFAULT_PORT;
  const defaultWorkspace = resolve(
    (typeof options.defaultWorkspace === "string" && options.defaultWorkspace.trim())
      || process.env.WORKSPACE_DIR
      || process.cwd(),
  );

  const server = http.createServer((req, res) => {
    const rawAddr = String(req.socket?.remoteAddress || "").trim();
    if (!isLoopbackAddress(rawAddr)) {
      sendJson(res, 403, { ok: false, error: "仅允许本机回环地址访问自定义预览面板" });
      return;
    }

    const method = (req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      res.setHeader("allow", "GET, HEAD");
      sendJson(res, 405, { ok: false, error: "仅支持只读 GET / HEAD 请求" });
      return;
    }

    const url = new URL(req.url || "/", `http://${DEFAULT_HOST}`);
    const pathname = url.pathname;

    if (pathname === "/health") {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : requestedPort;
      sendJson(res, 200, {
        ok: true,
        id: "custom-view-panel",
        name: "实时文件分类预览面板",
        version: "1.0.0",
        host,
        port,
        defaultWorkspace,
      });
      return;
    }

    if (pathname === "/" || pathname === "/index.html") {
      try {
        const html = readFileSync(INDEX_HTML_PATH, "utf8");
        res.statusCode = 200;
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.setHeader("cache-control", "no-store");
        res.end(method === "HEAD" ? undefined : html);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (pathname === "/api/files") {
      const wsRes = resolveSafeWorkspace(getWorkspaceFromSearchParams(url.searchParams), defaultWorkspace);
      if (!wsRes.ok) {
        sendJson(res, wsRes.status, wsRes);
        return;
      }
      const scanned = scanWorkspaceFiles(wsRes.workspaceDir);
      sendJson(res, 200, scanned);
      return;
    }

    if (pathname === "/api/preview") {
      const wsRes = resolveSafeWorkspace(getWorkspaceFromSearchParams(url.searchParams), defaultWorkspace);
      if (!wsRes.ok) {
        sendJson(res, wsRes.status, wsRes);
        return;
      }
      const fileRes = resolveWorkspaceFile(wsRes.workspaceDir, url.searchParams.get("path") || "");
      if (!fileRes.ok) {
        sendJson(res, fileRes.status, fileRes);
        return;
      }
      const { category, previewKind, ext } = classifyFile(fileRes.relPath);
      const rawUrl = `/api/raw?workspace=${encodeURIComponent(wsRes.workspaceDir)}&path=${encodeURIComponent(fileRes.relPath)}`;
      const baseMeta = {
        ok: true,
        workspaceDir: wsRes.workspaceDir,
        relPath: fileRes.relPath,
        name: basename(fileRes.relPath),
        ext,
        category,
        previewKind,
        bytes: fileRes.stat.size,
        mtimeMs: Math.round(fileRes.stat.mtimeMs),
        rawUrl,
      };

      if (previewKind === "image" || previewKind === "3d" || previewKind === "binary") {
        sendJson(res, 200, baseMeta);
        return;
      }

      try {
        const buf = readFileSync(fileRes.absPath);
        const sample = buf.subarray(0, Math.min(buf.byteLength, 4096));
        if (sample.includes(0)) {
          sendJson(res, 200, { ...baseMeta, previewKind: "binary" });
          return;
        }
        const truncated = buf.byteLength > MAX_TEXT_PREVIEW_BYTES;
        const slice = truncated ? buf.subarray(0, MAX_TEXT_PREVIEW_BYTES) : buf;
        const content = slice.toString("utf8");
        const lineCount = content ? content.split(/\r?\n/).length : 0;
        let jsonValid = false;
        let jsonKeyCount = null;
        if (previewKind === "json" && !truncated) {
          try {
            const parsed = JSON.parse(content);
            jsonValid = true;
            jsonKeyCount = Array.isArray(parsed)
              ? parsed.length
              : (parsed && typeof parsed === "object" ? Object.keys(parsed).length : 0);
          } catch {
            jsonValid = false;
          }
        }
        sendJson(res, 200, {
          ...baseMeta,
          content,
          truncated,
          lineCount,
          ...(previewKind === "json" ? { jsonValid, jsonKeyCount } : {}),
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (pathname === "/api/raw") {
      const wsRes = resolveSafeWorkspace(getWorkspaceFromSearchParams(url.searchParams), defaultWorkspace);
      if (!wsRes.ok) {
        sendJson(res, wsRes.status, wsRes);
        return;
      }
      const fileRes = resolveWorkspaceFile(wsRes.workspaceDir, url.searchParams.get("path") || "");
      if (!fileRes.ok) {
        sendJson(res, fileRes.status, fileRes);
        return;
      }
      if (fileRes.stat.size > MAX_RAW_FILE_BYTES) {
        sendJson(res, 413, { ok: false, error: "文件体积超过 25MB 单次预览上限" });
        return;
      }
      const ext = extname(fileRes.relPath).toLowerCase();
      const mime = MIME_BY_EXT[ext] || "application/octet-stream";
      const buf = readFileSync(fileRes.absPath);
      res.statusCode = 200;
      res.setHeader("content-type", mime);
      res.setHeader("content-length", String(buf.byteLength));
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-content-type-options", "nosniff");
      res.end(method === "HEAD" ? undefined : buf);
      return;
    }

    sendJson(res, 404, { ok: false, error: `未找到路径：${pathname}` });
  });

  await new Promise((resolveListen, rejectListen) => {
    const onErr = (err) => {
      server.off("listening", onReady);
      rejectListen(err);
    };
    const onReady = () => {
      server.off("error", onErr);
      resolveListen();
    };
    server.once("error", onErr);
    server.once("listening", onReady);
    server.listen(requestedPort, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const origin = `http://${host}:${actualPort}`;

  return {
    host,
    port: actualPort,
    origin,
    defaultWorkspace,
    server,
    close() {
      return new Promise((done) => {
        try {
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
          server.close(() => done());
        } catch {
          done();
        }
      });
    },
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok || !tok.startsWith("--")) continue;
    const eq = tok.indexOf("=");
    const key = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
    const val = eq >= 0 ? tok.slice(eq + 1) : argv[++i];
    if (val === undefined) continue;
    if (key === "port") {
      const n = Number(val);
      if (Number.isInteger(n) && n >= 0) out.port = n;
    } else if (key === "workspace" || key === "workspace-dir") {
      out.defaultWorkspace = val;
    }
  }
  return out;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  const a = resolve(process.argv[1]);
  const b = resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isDirectRun()) {
  const cli = parseArgs(process.argv.slice(2));
  const envPort = process.env.PORT !== undefined ? Number(process.env.PORT) : undefined;
  startCustomViewServer({
    host: DEFAULT_HOST,
    port: cli.port ?? (Number.isInteger(envPort) && envPort >= 0 ? envPort : DEFAULT_PORT),
    defaultWorkspace: cli.defaultWorkspace || process.env.WORKSPACE_DIR || process.cwd(),
  })
    .then((inst) => {
      console.log(`[custom-view-panel] listening on ${inst.origin}/`);
      console.log(`[custom-view-panel] default workspace: ${inst.defaultWorkspace}`);
      console.log(`[custom-view-panel] open directly: ${inst.origin}/?workspace=${encodeURIComponent(inst.defaultWorkspace)}`);
      const stop = () => { void inst.close().finally(() => process.exit(0)); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    })
    .catch((err) => {
      console.error("[custom-view-panel] failed to start:", err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
