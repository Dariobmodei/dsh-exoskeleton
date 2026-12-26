/**
 * Lightweight pre-edit local file backup snapshots for non-Git directories (`daemon/local-backup-snapshot.mjs`).
 *
 * Designed for everyday users working in plain folders (Documents, Desktop, papers, notes, design folders)
 * without requiring Git or polluting the user's directory with hidden `.git` metadata.
 * Pure Node ESM, zero external dependencies.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_SNAPSHOTS_PER_WORKSPACE = 20;
const MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024; // 20 MB per file safety cap
const AUTO_SCAN_MAX_FILES = 30;
const AUTO_SCAN_MAX_TOTAL_BYTES = 5 * 1024 * 1024; // 5 MB total cap for zero-arg workspace scan
const AUTO_SCAN_MAX_DEPTH = 2;
const AUTO_SCAN_SKIP_DIRS = new Set([
  "node_modules", "dist", "build", "out", "target", "coverage", "__pycache__", ".venv", "venv",
]);
const AUTO_SCAN_BINARY_EXTS = new Set([
  ".exe", ".dll", ".so", ".dylib", ".bin", ".wasm", ".zip", ".7z", ".rar", ".tar", ".gz", ".tgz",
  ".mp4", ".mov", ".avi", ".mkv", ".webm", ".mp3", ".wav", ".flac", ".ogg",
  ".iso", ".dmg", ".apk", ".aab", ".jar", ".war", ".class", ".pyc", ".o", ".obj", ".pdb",
  ".sqlite", ".sqlite3", ".db", ".db-wal", ".db-shm", ".zst", ".zstd",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".psd", ".pdf",
]);
const SNAPSHOT_ID_RE = /^[0-9a-zA-Z_-]{6,64}$/;

export function getSnapshotsRootDir(customBaseDir = "") {
  if (typeof customBaseDir === "string" && customBaseDir.trim()) {
    return resolve(customBaseDir.trim());
  }
  const envDir = String(process.env.EXOSKELETON_SNAPSHOT_DIR || "").trim();
  if (envDir) return resolve(envDir);
  const home = String(process.env.EXOSKELETON_HOME || "").trim();
  return join(home ? resolve(home) : join(homedir(), ".exoskeleton"), "local-snapshots");
}

function workspaceBucketKey(workspaceDir) {
  const norm = resolve(String(workspaceDir || "")).replace(/\\/g, "/").toLowerCase();
  const hash = createHash("sha256").update(norm).digest("hex").slice(0, 16);
  const tail = basename(norm).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 20) || "ws";
  return `${tail}-${hash}`;
}

function isInsideWorkspace(workspaceDir, targetPath) {
  const ws = resolve(workspaceDir);
  const abs = resolve(targetPath);
  const rel = relative(ws, abs);
  const outside = (p) => p === ".." || p.startsWith(`..${sep}`) || isAbsolute(p);
  if (!rel || outside(rel)) return false;
  let parent = abs;
  while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent);
  return !outside(relative(realpathSync(ws), realpathSync(parent)));
}

function makeSnapshotId() {
  const ts = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 8);
  return `snap_${ts}_${rand}`;
}

function pruneOldSnapshots(bucketDir, keepId) {
  if (!existsSync(bucketDir)) return;
  let entries = [];
  try {
    entries = readdirSync(bucketDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const dirPath = join(bucketDir, d.name);
        let atMs = 0;
        try {
          const manifest = JSON.parse(readFileSync(join(dirPath, "manifest.json"), "utf8"));
          atMs = Date.parse(manifest.at || "") || statSync(dirPath).mtimeMs;
        } catch {
          try { atMs = statSync(dirPath).mtimeMs; } catch { atMs = 0; }
        }
        return { dirPath, atMs };
      })
      .sort((a, b) => Number(basename(b.dirPath) === keepId) - Number(basename(a.dirPath) === keepId) || b.atMs - a.atMs);
  } catch {
    return;
  }
  for (let i = MAX_SNAPSHOTS_PER_WORKSPACE; i < entries.length; i += 1) {
    try {
      rmSync(entries[i].dirPath, { recursive: true, force: true });
    } catch { /* best-effort cleanup */ }
  }
}

/**
 * Auto-select top-level and recently modified regular files in a workspace for zero-arg backup.
 * Skips hidden files/dirs, symlinks, large binaries, and enforces <= 30 files and <= 5 MB total.
 */
export function scanWorkspaceFilesForSnapshot(workspaceDir, opts = {}) {
  const wsDir = resolve(String(workspaceDir || "").trim());
  if (!wsDir || !existsSync(wsDir)) return { files: [], totalBytes: 0, skippedCount: 0 };
  const maxFiles = Math.max(1, Math.min(100, Number(opts.maxFiles) || AUTO_SCAN_MAX_FILES));
  const maxTotalBytes = Math.max(64 * 1024, Number(opts.maxTotalBytes) || AUTO_SCAN_MAX_TOTAL_BYTES);
  const maxDepth = Math.max(0, Math.min(4, Number(opts.maxDepth ?? AUTO_SCAN_MAX_DEPTH)));

  const collected = [];
  let skippedCount = 0;

  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent || !ent.name || ent.name.startsWith(".")) continue;
      if (ent.isSymbolicLink()) { skippedCount += 1; continue; }
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth >= maxDepth) continue;
        if (AUTO_SCAN_SKIP_DIRS.has(ent.name.toLowerCase())) continue;
        walk(abs, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = extname(ent.name).toLowerCase();
      if (AUTO_SCAN_BINARY_EXTS.has(ext)) { skippedCount += 1; continue; }
      let st;
      try { st = lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (st.size > maxTotalBytes) { skippedCount += 1; continue; }
      const rel = relative(wsDir, abs).split(sep).join("/");
      collected.push({ rel, size: st.size, mtimeMs: st.mtimeMs || 0, depth });
    }
  };

  walk(wsDir, 0);
  // Prioritize most recently modified files (with top-level tie-break)
  collected.sort((a, b) => b.mtimeMs - a.mtimeMs || a.depth - b.depth || a.rel.localeCompare(b.rel));

  const picked = [];
  let totalBytes = 0;
  for (const item of collected) {
    if (picked.length >= maxFiles) { skippedCount += 1; continue; }
    if (totalBytes + item.size > maxTotalBytes) { skippedCount += 1; continue; }
    picked.push(item.rel);
    totalBytes += item.size;
  }
  return { files: picked, totalBytes, skippedCount };
}

/**
 * Capture a lightweight metadata/git-stash backup record without altering working-tree files.
 */
export function recordWorkspaceBackupSnapshot(workspaceDir, opts = {}) {
  const wsDir = resolve(String(workspaceDir || "").trim());
  if (!wsDir || !existsSync(wsDir)) {
    return { ok: false, error: "目标目录不存在，无法创建本地备份。" };
  }
  const rootDir = getSnapshotsRootDir(opts.snapshotBaseDir);
  const bucketDir = join(rootDir, workspaceBucketKey(wsDir));
  const snapshotId = makeSnapshotId();
  const snapDir = join(bucketDir, snapshotId);
  mkdirSync(snapDir, { recursive: true });

  const recordedFiles = Array.isArray(opts.files) ? opts.files : [];
  const label = typeof opts.label === "string" && opts.label.trim()
    ? opts.label.trim().slice(0, 120)
    : "整区轻量备份快照";
  const manifest = {
    snapshotId,
    workspaceDir: wsDir,
    backupMode: typeof opts.backupMode === "string" && opts.backupMode.trim() ? opts.backupMode.trim() : "local_snapshot",
    label,
    at: new Date().toISOString(),
    filesChanged: recordedFiles.length,
    files: recordedFiles,
    ...(typeof opts.stashCommit === "string" && opts.stashCommit.trim() ? { stashCommit: opts.stashCommit.trim() } : {}),
    ...(typeof opts.headShort === "string" && opts.headShort.trim() ? { headShort: opts.headShort.trim() } : {}),
    ...(typeof opts.dirtyCount === "number" ? { dirtyCount: opts.dirtyCount } : {}),
  };
  writeFileSync(join(snapDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  pruneOldSnapshots(bucketDir, snapshotId);
  return { ok: true, snapshot: manifest };
}

/**
 * Capture a lossless local copy snapshot for one or more files inside `workspaceDir`.
 * Files that do not yet exist are recorded with `existedBefore: false` so restoring can cleanly remove them
 * (after safely backing up the newly created version first).
 */
export function captureLocalFileSnapshot(workspaceDir, filePaths, opts = {}) {
  try { return captureFiles(workspaceDir, filePaths, opts); }
  catch (err) { return { ok: false, error: `备份未完成：${err.message}` }; }
}

function captureFiles(workspaceDir, filePaths, opts) {
  const wsDir = resolve(String(workspaceDir || "").trim());
  if (!wsDir || !existsSync(wsDir)) {
    return { ok: false, error: "目标目录不存在，无法创建本地备份。" };
  }
  const rawList = Array.isArray(filePaths) ? filePaths : [filePaths];
  const uniqueRel = new Set();
  const candidates = [];

  for (const raw of rawList) {
    const clean = String(raw || "").trim();
    if (!clean) continue;
    const abs = isAbsolute(clean) ? resolve(clean) : resolve(wsDir, clean);
    if (!isInsideWorkspace(wsDir, abs)) {
      return { ok: false, error: `文件路径超出当前目录范围：${clean}` };
    }
    const rel = relative(wsDir, abs).split(sep).join("/");
    const key = process.platform === "win32" ? rel.toLowerCase() : rel;
    if (uniqueRel.has(key)) continue;
    uniqueRel.add(key);
    if (existsSync(abs) && !statSync(abs).isFile()) {
      return { ok: false, error: `「${rel}」不是可备份的常规文件，请逐项选择文件。` };
    }
    candidates.push({ abs, rel });
  }

  if (candidates.length === 0) {
    return { ok: false, error: "请至少提供一个要备份的文件路径。" };
  }

  const rootDir = getSnapshotsRootDir(opts.snapshotBaseDir);
  const bucketDir = join(rootDir, workspaceBucketKey(wsDir));
  const snapshotId = makeSnapshotId();
  const snapDir = join(bucketDir, snapshotId);
  const filesRoot = join(snapDir, "files");
  mkdirSync(filesRoot, { recursive: true });

  const recordedFiles = [];
  for (const item of candidates) {
    if (existsSync(item.abs)) {
      const st = statSync(item.abs);
      if (st.size > MAX_SINGLE_FILE_BYTES) {
        rmSync(snapDir, { recursive: true, force: true });
        return {
          ok: false,
          error: `文件「${basename(item.abs)}」超过 20 MB 单文件轻量快照上限，未自动复制。`,
        };
      }
      const backupDst = join(filesRoot, item.rel);
      mkdirSync(dirname(backupDst), { recursive: true });
      copyFileSync(item.abs, backupDst);
      recordedFiles.push({
        relPath: item.rel,
        existedBefore: true,
        size: st.size,
        sha256: createHash("sha256").update(readFileSync(backupDst)).digest("hex"),
      });
    } else {
      recordedFiles.push({
        relPath: item.rel,
        existedBefore: false,
        size: 0,
      });
    }
  }

  if (recordedFiles.length === 0) {
    rmSync(snapDir, { recursive: true, force: true });
    return { ok: false, error: "未找到可备份的常规文件。" };
  }

  const label = typeof opts.label === "string" && opts.label.trim()
    ? opts.label.trim().slice(0, 120)
    : `修改前备份（${recordedFiles.map((f) => basename(f.relPath)).slice(0, 2).join("、")}${recordedFiles.length > 2 ? " 等" : ""}）`;
  const manifest = {
    snapshotId,
    workspaceDir: wsDir,
    label,
    at: new Date().toISOString(),
    filesChanged: recordedFiles.length,
    files: recordedFiles,
  };
  writeFileSync(join(snapDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  if (!opts.deferPrune) pruneOldSnapshots(bucketDir, snapshotId);

  return {
    ok: true,
    snapshot: manifest,
  };
}

export function listLocalSnapshots(workspaceDir, opts = {}) {
  const wsDir = resolve(String(workspaceDir || "").trim());
  if (!wsDir) return [];
  const rootDir = getSnapshotsRootDir(opts.snapshotBaseDir);
  const bucketDir = join(rootDir, workspaceBucketKey(wsDir));
  if (!existsSync(bucketDir)) return [];

  const out = [];
  let dirs = [];
  try {
    dirs = readdirSync(bucketDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }
  for (const d of dirs) {
    const manifestPath = join(bucketDir, d.name, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const m = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (!m || typeof m.snapshotId !== "string") continue;
      out.push({
        snapshotId: m.snapshotId,
        hash: m.snapshotId,
        shortHash: m.snapshotId.slice(-6),
        title: String(m.label || "本地备份快照"),
        at: String(m.at || ""),
        filesChanged: Array.isArray(m.files) ? m.files.length : Number(m.filesChanged || 0),
        files: Array.isArray(m.files) ? m.files : [],
        canRevert: true,
        backupMode: "local_snapshot",
      });
    } catch { /* skip corrupt snapshot */ }
  }
  out.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  return out;
}

/**
 * Restore files from `snapshotId` inside `workspaceDir`.
 * Before overwriting or removing current files, automatically captures a safety pre-restore snapshot
 * so even the undo itself can be reversed without data loss.
 */
export function restoreLocalSnapshot(workspaceDir, snapshotId, opts = {}) {
  const wsDir = resolve(String(workspaceDir || "").trim());
  const cleanId = String(snapshotId || "").trim();
  if (!cleanId || !SNAPSHOT_ID_RE.test(cleanId)) {
    return { status: 400, body: { ok: false, code: "INVALID_SNAPSHOT_ID", error: "请提供有效的本地备份编号。" } };
  }
  const rootDir = getSnapshotsRootDir(opts.snapshotBaseDir);
  const snapDir = join(rootDir, workspaceBucketKey(wsDir), cleanId);
  const manifestPath = join(snapDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    return { status: 404, body: { ok: false, code: "SNAPSHOT_NOT_FOUND", error: "找不到对应的本地备份快照。" } };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return { status: 500, body: { ok: false, code: "SNAPSHOT_CORRUPT", error: "本地备份记录读取失败。" } };
  }

  const files = Array.isArray(manifest.files) ? manifest.files : [];
  if (files.length === 0) {
    return { status: 400, body: { ok: false, code: "EMPTY_SNAPSHOT", error: "这份备份里没有文件记录。" } };
  }

  // Validate the full restore set before touching a single file.
  try {
    if (manifest.snapshotId !== cleanId || relative(wsDir, resolve(manifest.workspaceDir)) !== "") {
      throw new Error("记录与当前项目不一致");
    }
    for (const f of files) {
      const dst = resolve(wsDir, f.relPath);
      if (!isInsideWorkspace(wsDir, dst) || typeof f.existedBefore !== "boolean") {
        throw new Error("目标文件与工作区不一致");
      }
      if (!f.existedBefore) continue;
      const src = join(snapDir, "files", f.relPath);
      if (!isInsideWorkspace(snapDir, src) || !statSync(src).isFile() || statSync(src).size !== f.size ||
        (f.sha256 && createHash("sha256").update(readFileSync(src)).digest("hex") !== f.sha256)) {
        throw new Error(`「${f.relPath}」备份不完整`);
      }
    }
  } catch (err) {
    return { status: 409, body: { ok: false, code: "SNAPSHOT_CORRUPT", error: `备份不能还原，当前文件未改动：${err.message}` } };
  }
  // Defer retention pruning so even the oldest snapshot survives until the last copy.
  const safetyRes = captureLocalFileSnapshot(
    wsDir,
    files.map((f) => f.relPath),
    {
      snapshotBaseDir: opts.snapshotBaseDir,
      deferPrune: true,
      label: `恢复「${manifest.label || cleanId}」前的当前版本`,
    },
  );

  if (!safetyRes.ok) {
    return { status: 409, body: { ok: false, code: "SAFETY_BACKUP_FAILED", error: `无法留存当前版本，未执行撤回：${safetyRes.error}` } };
  }
  const safetySnapshotId = safetyRes.snapshot.snapshotId;
  const restoredFiles = [];
  try {
    for (const { relPath: rel, existedBefore } of files) {
      const dstAbs = resolve(wsDir, rel);
      if (existedBefore) {
        mkdirSync(dirname(dstAbs), { recursive: true });
        copyFileSync(join(snapDir, "files", rel), dstAbs);
        restoredFiles.push(rel);
      } else if (existsSync(dstAbs)) {
        rmSync(dstAbs, { force: true });
        restoredFiles.push(rel);
      }
    }
  } catch (err) {
    return { status: 500, body: { ok: false, code: "RESTORE_INCOMPLETE", restoredFiles, safetySnapshotId,
      error: `撤回未完成，请检查文件占用及写入权限。可用备份 ${safetySnapshotId} 恢复撤回前版本：${err.message}` } };
  }
  pruneOldSnapshots(dirname(snapDir), safetySnapshotId);

  return {
    status: 200,
    body: {
      ok: true,
      undoKind: "local_snapshot",
      restoredSnapshotId: cleanId,
      safetySnapshotId,
      restoredFiles,
      message: `已将 ${restoredFiles.length} 个文件恢复到「${manifest.label || cleanId}」，恢复前的版本也已自动留底。`,
    },
  };
}
