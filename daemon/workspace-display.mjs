/**
 * Single Source of Truth for Human-Visible Workspace Filtering, Human-Readable Project Naming,
 * and Session Title Sanitization (`daemon/workspace-display.mjs`).
 *
 * Pure Node ESM, zero external dependencies, cross-platform safe (Windows & POSIX).
 *
 * Guarantees across desktop workbench, Antigravity side pane, `/rooms`, `/team`, and ShellMind:
 *  1. Filters non-project noise directories (system Temp, test fixtures, Antigravity brain scratch,
 *     host config dirs, verification fixtures, worktrees, plugin install dirs, default placeholder
 *     when real projects exist) while preserving safe fallback for isolated all-temp unit tests.
 *  2. Resolves concise, human-readable project names via:
 *     project-aliases.json -> known special dirs -> .workbench/blueprint.json ->
 *     package.json displayName -> README.md H1 -> sanitized folder name.
 *     Never leaks 36-char UUIDs, `scratch`, `default-workspace`, or `desktop`.
 *  3. Sanitizes session titles so machine heartbeat labels, raw hook event names, raw UUIDs,
 *     and internal folder names are never shown directly to humans.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { atomicWriteJson } from "../core/shared-fs.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_EMBEDDED_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const STRUCTURAL_NOISE_REASONS = new Set([
  "empty",
  "plugin_install_dir",
  "antigravity_brain_scratch",
  "host_config_dir",
  "verification_fixture",
  "worktree_dir",
]);

const TEST_DIR_SEGMENT_RE = /^(?:exo-(?:one-question|test|tmp|smoke|blind|e2e|qa|spec|bench|relay|room|rooms|daemon|open-eco|manifest|mobile|handoff|v03|letters|first|codex|locate|r\d+)-|vitest-|jest-|tmp-exo-|room-directory-|relay-selected-|synthetic-mobile-|read-view-)/i;

const GENERIC_HEADING_NOISE_RE = /^(?:readme|overview|home|index|untitled|document|documentation|docs?|introduction|getting started|changelog|license|scratch|default-workspace|desktop|workspace|temp|tmp)$/i;

const RAW_HOOK_EVENT_RE = /^(?:PreInvocation|PostInvocation|SessionStart|SessionEnd|Stop|SubagentStart|SubagentStop|Notification|UserPromptSubmit|PreToolUse|PostToolUse|NO_TOOL_CALL)(?:\s*[·•\-—:|]\s*.*)?$/i;

const MACHINE_HEARTBEAT_TITLE_RE = /^(?:反重力推理心跳(?:\s*[·•\-—:]\s*.*)?|(?:反重力)?(?:推理)?心跳(?:活动)?(?:\s*[·•\-—:]\s*.*)?|反重力活动|反重力回合结束(?:\s*[·•\-—:|]\s*.*)?|回合结束(?:\s*[·•\-—:|]\s*(?:NO_TOOL_CALL|.*))?|NO_TOOL_CALL(?:\s*[·•\-—:|]\s*.*)?|heartbeat(?:\s*[·•\-—:#]\s*.*)?)$/i;

const NOISE_SESSION_LABEL_RE = /^(?:default-workspace|desktop|scratch|workspace|未命名对话|未命名会话|未命名|会话)$/i;

const BLUEPRINT_SUFFIX_RE = /(?:\s*(?:全景架构与双端自举蓝图|产品与施工总蓝图|产品与架构总蓝图|全景架构蓝图|架构与施工蓝图|施工总蓝图|设计总蓝图|开发总蓝图|产品总蓝图|总蓝图|设计蓝图|架构蓝图|工作台蓝图|蓝图|全景架构|产品方案|架构方案|设计文档|技术文档|说明文档|使用手册|开发指南))\s*$/u;

const HOST_DISPLAY_NAMES = Object.freeze({
  antigravity: "反重力",
  codex: "Codex",
  dsh: "DSH",
  claude: "Claude",
  "claude-code": "Claude Code",
  cursor: "Cursor",
  shellmind: "ShellMind",
});

// Lightweight mtime-indexed caches to avoid repeated disk I/O during bursty polling.
const aliasFileCache = new Map();
const metaDirCache = new Map();
let atomicSeq = 0;

function cleanText(value, max = 140) {
  const s = typeof value === "string" ? value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim() : "";
  if (!s) return "";
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…` : s;
}

/**
 * Normalize a path string into a cross-platform forward-slash form (no trailing slash).
 * Handles both Windows (`C:\Users\...`) and POSIX (`/tmp/...`) strings without forcing
 * OS-dependent `path.resolve()` onto foreign-platform test paths.
 */
export function normalizeDisplayPath(rawDir) {
  if (typeof rawDir !== "string") return "";
  const trimmed = rawDir.trim();
  if (!trimmed) return "";
  if (trimmed === "@all") return "@all";
  let slash = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
  // Keep drive root "C:/" or POSIX root "/" intact; strip trailing slashes otherwise.
  if (slash.length > 1 && !/^[A-Za-z]:\/$/.test(slash)) {
    slash = slash.replace(/\/+$/, "");
  }
  return slash;
}

/** Canonical lookup key for workspace path equality & alias indexing. */
export function workspacePathKey(rawDir) {
  const norm = normalizeDisplayPath(rawDir);
  if (!norm) return "";
  if (norm === "@all") return "@all";
  // If path looks like Windows drive path or current OS is win32, normalize case-insensitively.
  if (process.platform === "win32" || /^[A-Za-z]:\//.test(norm)) {
    return norm.toLowerCase();
  }
  return norm;
}

function getDefaultExoHome(opts = {}) {
  if (typeof opts?.exoHome === "string" && opts.exoHome.trim()) {
    return resolve(opts.exoHome.trim());
  }
  const envHome = typeof process.env.EXOSKELETON_HOME === "string" ? process.env.EXOSKELETON_HOME.trim() : "";
  if (envHome) return resolve(envHome);
  return resolve(join(homedir(), ".exoskeleton"));
}

function getSegments(normSlash) {
  return normSlash.split("/").filter(Boolean);
}

function isUnderDir(normLower, baseNormLower) {
  if (!normLower || !baseNormLower) return false;
  return normLower === baseNormLower || normLower.startsWith(`${baseNormLower}/`);
}

function isSystemTempLocation(normLower, opts = {}) {
  const candidates = [];
  try {
    const sysTmp = normalizeDisplayPath(tmpdir()).toLowerCase();
    if (sysTmp) candidates.push(sysTmp);
  } catch { /* ignore */ }
  if (Array.isArray(opts.tempDirs)) {
    for (const td of opts.tempDirs) {
      const n = normalizeDisplayPath(td).toLowerCase();
      if (n) candidates.push(n);
    }
  }
  for (const base of candidates) {
    if (isUnderDir(normLower, base)) return true;
  }
  if (/(?:^|\/)appdata\/local\/temp(?:\/|$)/i.test(normLower)) return true;
  if (/^\/(?:private\/)?(?:tmp|var\/tmp)(?:\/|$)/i.test(normLower)) return true;
  if (/^[a-z]:\/(?:windows\/)?temp(?:\/|$)/i.test(normLower)) return true;
  return false;
}

function hasTestTempSegment(segments) {
  for (const seg of segments) {
    if (TEST_DIR_SEGMENT_RE.test(seg)) return true;
  }
  return false;
}

/**
 * Classify a workspace directory into human-visible project vs. specific noise category.
 * Always pure on string paths (no required filesystem access).
 *
 * @param {string} dir
 * @param {{ exoHome?: string, tempDirs?: string[], includeDefaultPlaceholder?: boolean }} [opts]
 * @returns {{
 *   dir: string,
 *   isNoise: boolean,
 *   isDefaultPlaceholder: boolean,
 *   isTempLike: boolean,
 *   reason: string,
 *   label: string,
 * }}
 */
export function classifyWorkspaceDir(dir, opts = {}) {
  const raw = typeof dir === "string" ? dir.trim() : "";
  if (!raw) {
    return {
      dir: "",
      isNoise: true,
      isDefaultPlaceholder: false,
      isTempLike: false,
      reason: "empty",
      label: "空路径",
    };
  }
  if (raw === "@all") {
    return {
      dir: "@all",
      isNoise: false,
      isDefaultPlaceholder: false,
      isTempLike: false,
      reason: "ok",
      label: "全部活跃会话",
    };
  }

  const norm = normalizeDisplayPath(raw);
  const lower = norm.toLowerCase();
  const segments = getSegments(norm);
  const lastSeg = segments[segments.length - 1] || "";

  // 1. Default placeholder (`~/.exoskeleton/default-workspace` or `<exoHome>/default-workspace`)
  const explicitDefault = typeof opts.exoHome === "string" && opts.exoHome.trim()
    ? normalizeDisplayPath(join(resolve(opts.exoHome.trim()), "default-workspace")).toLowerCase()
    : "";
  if (
    /(?:^|\/)\.exoskeleton\/default-workspace$/i.test(lower)
    || (explicitDefault && lower === explicitDefault)
  ) {
    return {
      dir: raw,
      isNoise: opts.includeDefaultPlaceholder !== true,
      isDefaultPlaceholder: true,
      isTempLike: false,
      reason: "default_placeholder",
      label: "默认占位工作区",
    };
  }

  // 2. Exoskeleton plugin install directories
  if (
    /(?:^|\/)plugins\/exoskeleton-shell(?:\/|$)/i.test(lower)
    || /(?:^|\/)shells\/antigravity(?:\/|$)/i.test(lower)
  ) {
    return {
      dir: raw,
      isNoise: true,
      isDefaultPlaceholder: false,
      isTempLike: false,
      reason: "plugin_install_dir",
      label: "外骨骼插件安装目录",
    };
  }

  // 3. Antigravity brain scratch directories (`/.gemini/antigravity/brain/<uuid>(/scratch)`)
  if (/(?:^|\/)\.gemini\/antigravity\/brain(?:\/|$)/i.test(lower)) {
    return {
      dir: raw,
      isNoise: true,
      isDefaultPlaceholder: false,
      isTempLike: false,
      reason: "antigravity_brain_scratch",
      label: "反重力脑内草稿目录",
    };
  }

  // 4. Host internal configuration directories
  if (
    /(?:^|\/)\.dsh\/profiles(?:\/|$)/i.test(lower)
    || /(?:^|\/)\.dsh$/i.test(lower)
    || /(?:^|\/)\.codex(?:\/|$)/i.test(lower)
    || /(?:^|\/)\.claude(?:\/|$)/i.test(lower)
    || /(?:^|\/)\.gemini\/config(?:\/|$)/i.test(lower)
    || /(?:^|\/)\.gemini$/i.test(lower)
    || /(?:^|\/)\.exoskeleton$/i.test(lower)
    || /(?:^|\/)\.exoskeleton\/(?:tape|cortex|cache|extensions|workbench-v2|worktrees)(?:\/|$)/i.test(lower)
  ) {
    return {
      dir: raw,
      isNoise: true,
      isDefaultPlaceholder: false,
      isTempLike: false,
      reason: "host_config_dir",
      label: "宿主内部配置目录",
    };
  }

  // 5. Automated verification fixtures & git worktree slots
  if (/(?:^|\/)cli-proof(?:\/blind-[^/]+)?(?:\/|$)/i.test(lower)) {
    return {
      dir: raw,
      isNoise: true,
      isDefaultPlaceholder: false,
      isTempLike: false,
      reason: "verification_fixture",
      label: "自动化验证夹具目录",
    };
  }
  if (/(?:^|\/)\.worktrees(?:\/|$)/i.test(lower)) {
    return {
      dir: raw,
      isNoise: true,
      isDefaultPlaceholder: false,
      isTempLike: false,
      reason: "worktree_dir",
      label: "并发隔离 Worktree 目录",
    };
  }

  // 6. Temporary unit-test naming patterns & system Temp directories
  const inSysTemp = isSystemTempLocation(lower, opts);
  const hasTestSeg = hasTestTempSegment(segments);
  if (hasTestSeg) {
    return {
      dir: raw,
      isNoise: true,
      isDefaultPlaceholder: false,
      isTempLike: true,
      reason: "test_temp_dir",
      label: "临时测试目录",
    };
  }
  if (inSysTemp) {
    return {
      dir: raw,
      isNoise: true,
      isDefaultPlaceholder: false,
      isTempLike: true,
      reason: "system_temp",
      label: "系统临时目录",
    };
  }

  // 7. Standalone bare UUID folder directly named `<uuid>` or `<uuid>/scratch`
  if (UUID_RE.test(lastSeg) || (lastSeg.toLowerCase() === "scratch" && segments.length >= 2 && UUID_RE.test(segments[segments.length - 2]))) {
    return {
      dir: raw,
      isNoise: true,
      isDefaultPlaceholder: false,
      isTempLike: false,
      reason: "antigravity_brain_scratch",
      label: "UUID 草稿目录",
    };
  }

  return {
    dir: raw,
    isNoise: false,
    isDefaultPlaceholder: false,
    isTempLike: false,
    reason: "ok",
    label: "正常项目目录",
  };
}

/**
 * Boolean shorthand for checking whether a directory should be hidden from human project lists.
 */
export function isNoiseWorkspaceDir(dir, opts = {}) {
  return classifyWorkspaceDir(dir, opts).isNoise;
}

/**
 * Filter a list of workspace paths (or objects carrying `workspaceDir`) for human-facing lists.
 *
 * Rules:
 *  1. If any real business project exists, return ONLY real projects (drops `default-workspace`
 *     and all Temp / test / brain / host config / fixture noise).
 *  2. If no real project exists but `default-workspace` exists, keep `default-workspace` (and drop
 *     all other noise) so first-time users still see「默认工作区」.
 *  3. If every entry was filtered out:
 *     - By default (`fallbackToInputWhenAllFiltered !== false`), preserve non-structural temp-only
 *       entries (such as isolated unit tests created via `mkdtempSync(join(tmpdir(), ...))`),
 *       while STILL stripping structural noise (brain scratch, `.dsh/profiles/*`, `cli-proof/blind-*`,
 *       plugin install dirs, `.worktrees`).
 *     - Pass `fallbackToInputWhenAllFiltered: false` to enforce strict filtering with no temp fallback.
 *
 * @template T
 * @param {T[]} items
 * @param {{
 *   getDir?: (item: T) => string,
 *   exoHome?: string,
 *   tempDirs?: string[],
 *   fallbackToInputWhenAllFiltered?: boolean | "always",
 * }} [opts]
 * @returns {T[]}
 */
export function filterHumanVisibleWorkspaces(items, opts = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const getDir = typeof opts.getDir === "function"
    ? opts.getDir
    : (item) => (typeof item === "string" ? item : (item && typeof item === "object" ? String(item.workspaceDir || "") : ""));

  const realItems = [];
  const defaultItems = [];
  const tempFallbackItems = [];

  for (const item of items) {
    const dir = getDir(item);
    const cls = classifyWorkspaceDir(dir, opts);
    if (!cls.isNoise) {
      realItems.push(item);
    } else if (cls.isDefaultPlaceholder) {
      defaultItems.push(item);
    } else if (cls.isTempLike && !STRUCTURAL_NOISE_REASONS.has(cls.reason)) {
      tempFallbackItems.push(item);
    }
  }

  if (realItems.length > 0) return realItems;
  if (defaultItems.length > 0) return defaultItems;

  const fallbackMode = opts.fallbackToInputWhenAllFiltered;
  if (fallbackMode === false) return [];
  if (tempFallbackItems.length > 0) return tempFallbackItems;
  if (fallbackMode === "always") return items.slice();
  return [];
}

/**
 * Pick the best human-facing active workspace when the currently active directory
 * may be a noise dir or default placeholder while real projects are mounted.
 */
export function pickPreferredActiveWorkspace(dirs, currentActiveDir = "", opts = {}) {
  const list = Array.isArray(dirs) ? dirs.filter((d) => typeof d === "string" && d.trim()) : [];
  if (list.length === 0) return currentActiveDir || "";
  const visible = filterHumanVisibleWorkspaces(list, opts);
  const candidates = visible.length > 0 ? visible : list;
  const currentKey = workspacePathKey(currentActiveDir);
  if (currentKey) {
    const hit = candidates.find((d) => workspacePathKey(d) === currentKey);
    if (hit) return hit;
  }
  // Prefer a project that already has a living blueprint or git repo.
  for (const dir of candidates) {
    try {
      if (existsSync(join(dir, ".workbench", "blueprint.json"))) return dir;
    } catch { /* ignore */ }
  }
  for (const dir of candidates) {
    try {
      if (existsSync(join(dir, ".git"))) return dir;
    } catch { /* ignore */ }
  }
  return candidates[0];
}

/** Check whether a raw label itself is an ugly machine/internal identifier. */
export function isNoiseProjectLabel(rawLabel) {
  const s = cleanText(rawLabel, 120);
  if (!s) return true;
  if (UUID_RE.test(s)) return true;
  if (GENERIC_HEADING_NOISE_RE.test(s)) return true;
  if (MACHINE_HEARTBEAT_TITLE_RE.test(s)) return true;
  return false;
}

function getAliasesFilePath(exoHome) {
  return join(getDefaultExoHome({ exoHome }), "project-aliases.json");
}

/**
 * Read user-defined project aliases from `<exoHome>/project-aliases.json`.
 * Returns a plain object keyed by canonical `workspacePathKey(dir)`.
 */
export function readProjectAliases(exoHome) {
  const filePath = getAliasesFilePath(exoHome);
  try {
    if (!existsSync(filePath)) {
      aliasFileCache.delete(filePath);
      return {};
    }
    const st = statSync(filePath);
    const cached = aliasFileCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.map;
    }
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const rawMap = parsed && typeof parsed === "object"
      ? (parsed.aliases && typeof parsed.aliases === "object" && !Array.isArray(parsed.aliases) ? parsed.aliases : parsed)
      : {};
    const normalized = {};
    for (const [k, v] of Object.entries(rawMap)) {
      if (k === "schemaVersion" || k === "updatedAt" || k === "aliases") continue;
      if (typeof v !== "string") continue;
      const cleanAlias = cleanText(v, 32);
      const key = workspacePathKey(k);
      if (key && cleanAlias) normalized[key] = cleanAlias;
    }
    aliasFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, map: normalized });
    return normalized;
  } catch {
    return {};
  }
}

/**
 * Persist (or remove, when `alias` is empty) a user-defined human alias for a workspace directory.
 * Immediately takes effect across all surfaces sharing `<exoHome>/project-aliases.json`.
 */
export function saveProjectAlias(exoHome, workspaceDir, alias) {
  const rawWs = typeof workspaceDir === "string" ? workspaceDir.trim() : "";
  if (!rawWs) {
    return { ok: false, status: 400, error: "需要提供有效的 workspaceDir" };
  }
  const key = workspacePathKey(rawWs);
  if (!key) {
    return { ok: false, status: 400, error: "工作区路径无效" };
  }
  const filePath = getAliasesFilePath(exoHome);
  const current = { ...readProjectAliases(exoHome) };
  const cleanAlias = cleanText(alias, 32);
  let removed = false;
  if (!cleanAlias) {
    delete current[key];
    removed = true;
  } else {
    current[key] = cleanAlias;
  }
  atomicWriteJson(filePath, {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    aliases: current,
  });
  aliasFileCache.delete(filePath);
  return {
    ok: true,
    workspaceDir: rawWs,
    key,
    alias: cleanAlias,
    removed,
    path: filePath,
  };
}

/**
 * Strip markdown decorators, parenthetical subtitles, and boilerplate blueprint suffixes
 * to extract a crisp 2~18 character product/project short title.
 */
export function extractConciseTitle(rawTitle) {
  if (typeof rawTitle !== "string") return "";
  let s = rawTitle
    .replace(/^#+\s*/, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";

  // 1. Keep primary name before full-width colon/dash/pipe or spaced ASCII subtitle separators.
  const sepMatch = /^(.+?)(?:\s*[：—–|]\s*|\s*[:·]\s+|\s+-\s+)/u.exec(s);
  if (sepMatch && sepMatch[1].trim().length >= 2) {
    s = sepMatch[1].trim();
  }

  // 2. Keep primary product name before first full-width or ASCII parenthetical, e.g.
  //    "外骨骼（Exoskeleton + Exocortex）全景架构与双端自举蓝图" -> "外骨骼"
  const parenMatch = /^([^（(]+?)\s*[（(]/u.exec(s);
  if (parenMatch && parenMatch[1].trim().length >= 2) {
    s = parenMatch[1].trim();
  }

  // 3. Strip trailing generic blueprint/architecture document suffixes.
  const strippedSuffix = s.replace(BLUEPRINT_SUFFIX_RE, "").trim();
  if (strippedSuffix.length >= 2) {
    s = strippedSuffix;
  }

  // 4. For "<LatinProductName> <long/descriptive subtitle>" (e.g. "ChemSmith 产品与施工总蓝图"),
  //    extract the clean product name when the tail is generic doc phrasing or total length > 14.
  const leadTokenMatch = /^([A-Za-z][A-Za-z0-9._-]{1,23})\s+(.+)$/u.exec(s);
  if (leadTokenMatch) {
    const [, lead, tail] = leadTokenMatch;
    if (
      /(?:产品|蓝图|架构|方案|指南|手册|说明|文档|总览|规范|施工|系统|平台|工作台|引擎|项目|blueprint|architecture|spec|guide|docs?|roadmap)/i.test(tail)
      || s.length > 14
    ) {
      s = lead;
    }
  }

  // Remove any trailing connectors left after stripping.
  s = s.replace(/[\s\-—–:：·|/]+$/u, "").trim();
  if (!s || s.length < 2) return "";
  if (isNoiseProjectLabel(s)) return "";

  // Bound length cleanly to <= 18 chars (or <= 22 for pure ASCII brand names).
  const isPureAscii = /^[\x20-\x7E]+$/.test(s);
  const maxLen = isPureAscii ? 22 : 18;
  if (s.length > maxLen) {
    const cut = s.slice(0, maxLen - 1);
    const spaceIdx = isPureAscii ? cut.lastIndexOf(" ") : -1;
    s = `${(spaceIdx >= 4 ? cut.slice(0, spaceIdx) : cut).trimEnd()}…`;
  }
  return s;
}

function fileStamp(filePath) {
  try {
    if (!existsSync(filePath)) return "-";
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "-";
  }
}

function readWorkspaceMetaFromDisk(dir) {
  const key = workspacePathKey(dir);
  const meta = {
    blueprintProjectName: "",
    blueprintTitle: "",
    pkgDisplayName: "",
    readmeH1: "",
  };

  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      metaDirCache.delete(key);
      return meta;
    }

    const bpPath = join(dir, ".workbench", "blueprint.json");
    const pkgPath = join(dir, "package.json");
    const readmeCandidates = ["README.md", "readme.md", "Readme.md"];
    let readmePath = "";
    for (const candidate of readmeCandidates) {
      const p = join(dir, candidate);
      if (existsSync(p)) {
        readmePath = p;
        break;
      }
    }

    const stamp = `${fileStamp(bpPath)}|${fileStamp(pkgPath)}|${readmePath ? fileStamp(readmePath) : "-"}`;
    const cached = metaDirCache.get(key);
    if (cached && cached.stamp === stamp) {
      return cached.meta;
    }

    // 1. .workbench/blueprint.json
    if (existsSync(bpPath)) {
      try {
        const bp = JSON.parse(readFileSync(bpPath, "utf8"));
        if (bp && typeof bp === "object") {
          if (typeof bp.projectName === "string") meta.blueprintProjectName = bp.projectName.trim();
          if (typeof bp.title === "string") meta.blueprintTitle = bp.title.trim();
        }
      } catch { /* ignore malformed blueprint */ }
    }

    // 2. package.json displayName
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (pkg && typeof pkg === "object" && typeof pkg.displayName === "string") {
          meta.pkgDisplayName = pkg.displayName.trim();
        }
      } catch { /* ignore malformed package.json */ }
    }

    // 3. README.md first H1 heading
    if (readmePath) {
      try {
        const head = readFileSync(readmePath, "utf8").slice(0, 4096);
        for (const rawLine of head.split(/\r?\n/).slice(0, 40)) {
          const line = rawLine.trim();
          if (/^#\s+\S/.test(line)) {
            meta.readmeH1 = line.replace(/^#\s+/, "").trim();
            break;
          }
        }
      } catch { /* ignore unreadable readme */ }
    }

    metaDirCache.set(key, { stamp, meta });
  } catch { /* ignore fs errors */ }

  return meta;
}

function resolveAliasFromOpts(dir, opts = {}) {
  const key = workspacePathKey(dir);
  if (!key) return "";
  if (opts.aliases && typeof opts.aliases === "object") {
    for (const [k, v] of Object.entries(opts.aliases)) {
      if (typeof v !== "string") continue;
      if (workspacePathKey(k) === key) {
        const cleanAlias = cleanText(v, 32);
        if (cleanAlias) return cleanAlias;
      }
    }
  }
  if (opts.readAliases === false) return "";
  const diskAliases = readProjectAliases(opts.exoHome);
  return diskAliases[key] || "";
}

/**
 * Resolve a concise, human-readable project name for any workspace directory.
 * Never returns a raw 36-char UUID, `scratch`, `default-workspace`, or `desktop`.
 *
 * @param {string} dir
 * @param {{
 *   exoHome?: string,
 *   aliases?: Record<string, string>,
 *   blueprint?: { projectName?: string, title?: string } | null,
 *   readDisk?: boolean,
 *   readAliases?: boolean,
 *   fallback?: string,
 * }} [opts]
 * @returns {string}
 */
export function resolveHumanProjectName(dir, opts = {}) {
  const raw = typeof dir === "string" ? dir.trim() : "";
  if (!raw) return opts.fallback || "默认工作区";
  if (raw === "@all") return "全部活跃会话";

  // 1. User-defined alias takes absolute priority
  const alias = resolveAliasFromOpts(raw, opts);
  if (alias) return alias;

  // 2. Known internal / special directories get deterministic human-friendly names
  const norm = normalizeDisplayPath(raw);
  const lower = norm.toLowerCase();
  const cls = classifyWorkspaceDir(raw, opts);
  if (cls.reason === "default_placeholder") return "默认工作区";
  if (cls.reason === "antigravity_brain_scratch") return "临时草稿";
  if (/(?:^|\/)\.dsh\/profiles\/desktop(?:\/|$)/i.test(lower)) return "DSH 主窗口";
  if (cls.reason === "host_config_dir") {
    const profileMatch = /(?:^|\/)\.dsh\/profiles\/([^/]+)$/i.exec(norm);
    if (profileMatch && profileMatch[1]) {
      return `DSH 配置（${cleanText(profileMatch[1], 16)}）`;
    }
    if (/(?:^|\/)\.codex(?:\/|$)/i.test(lower)) return "Codex 配置目录";
    if (/(?:^|\/)\.claude(?:\/|$)/i.test(lower)) return "Claude 配置目录";
    if (/(?:^|\/)\.gemini(?:\/|$)/i.test(lower)) return "反重力配置目录";
    return "宿主配置目录";
  }
  if (cls.reason === "plugin_install_dir") return "外骨骼插件目录";

  // 3. In-memory blueprint hint (if provided) + disk metadata (blueprint.json, package.json, README.md)
  const inlineBp = opts.blueprint && typeof opts.blueprint === "object" ? opts.blueprint : null;
  if (inlineBp) {
    const bpName = cleanText(inlineBp.projectName, 24);
    if (bpName && !isNoiseProjectLabel(bpName)) return bpName;
    const bpTitle = extractConciseTitle(inlineBp.title || "");
    if (bpTitle) return bpTitle;
  }

  if (opts.readDisk !== false) {
    const meta = readWorkspaceMetaFromDisk(raw);
    if (meta.blueprintProjectName && !isNoiseProjectLabel(meta.blueprintProjectName)) {
      return cleanText(meta.blueprintProjectName, 24);
    }
    if (meta.blueprintTitle) {
      const concise = extractConciseTitle(meta.blueprintTitle);
      if (concise) return concise;
    }
    if (meta.pkgDisplayName && !isNoiseProjectLabel(meta.pkgDisplayName)) {
      const concise = extractConciseTitle(meta.pkgDisplayName) || cleanText(meta.pkgDisplayName, 24);
      if (concise) return concise;
    }
    if (meta.readmeH1) {
      const concise = extractConciseTitle(meta.readmeH1);
      if (concise) return concise;
    }
  }

  // 4. Sanitized folder basename fallback (never expose UUID, scratch, default-workspace, desktop)
  const segments = getSegments(norm);
  const base = segments[segments.length - 1] || basename(raw) || "";
  const baseLower = base.toLowerCase();
  if (!base || baseLower === "default-workspace") return "默认工作区";
  if (baseLower === "desktop") {
    const parent = segments.length >= 2 ? segments[segments.length - 2] : "";
    if (parent.toLowerCase() === "profiles") return "DSH 主窗口";
    return "桌面";
  }
  if (baseLower === "scratch") {
    const parent = segments.length >= 2 ? segments[segments.length - 2] : "";
    if (!parent || UUID_RE.test(parent) || parent.toLowerCase() === "brain") return "临时草稿";
    return cleanText(parent, 24);
  }
  if (UUID_RE.test(base)) return "临时草稿";

  return cleanText(base, 24) || opts.fallback || "默认工作区";
}

function shortSessionTag(sessionId) {
  const s = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!s) return "";
  const compact = s.replace(/[^a-zA-Z0-9]/g, "");
  if (compact.length >= 4) return compact.slice(0, 4).toLowerCase();
  return s.slice(0, 6);
}

/**
 * Sanitize a raw session title for human display.
 * Eliminates machine heartbeat labels (`反重力推理心跳 · 第 N 轮`, `heartbeat`),
 * raw hook event names (`PreInvocation`, `SessionStart`), raw 36-char UUIDs,
 * and internal directory placeholders (`desktop`, `default-workspace`, `scratch`).
 *
 * @param {string} rawTitle
 * @param {{
 *   hostId?: string,
 *   workspaceDir?: string,
 *   sessionId?: string,
 *   exoHome?: string,
 *   aliases?: Record<string, string>,
 * }} [ctx]
 * @returns {string}
 */
export function sanitizeHumanSessionTitle(rawTitle, ctx = {}) {
  const hostId = String(ctx.hostId || "").trim().toLowerCase();
  const hostLabel = HOST_DISPLAY_NAMES[hostId] || (ctx.hostId ? cleanText(ctx.hostId, 24) : "AI");
  const wsDir = typeof ctx.workspaceDir === "string" ? ctx.workspaceDir.trim() : "";
  const sessionId = typeof ctx.sessionId === "string" ? ctx.sessionId.trim() : "";
  const raw = cleanText(rawTitle, 160);

  const normWsLower = normalizeDisplayPath(wsDir).toLowerCase();
  const isDshDesktop = hostId === "dsh" && (
    /(?:^|\/)\.dsh\/profiles\/desktop(?:\/|$)/i.test(normWsLower)
    || raw.toLowerCase() === "desktop"
  );

  const isMachineOrPlaceholder = !raw
    || UUID_RE.test(raw)
    || MACHINE_HEARTBEAT_TITLE_RE.test(raw)
    || RAW_HOOK_EVENT_RE.test(raw)
    || NOISE_SESSION_LABEL_RE.test(raw)
    || (sessionId && raw === sessionId && UUID_RE.test(sessionId));

  if (!isMachineOrPlaceholder) {
    // Keep genuine human titles intact, while scrubbing any accidental embedded 36-char UUID
    // or raw `default-workspace` / `.dsh/profiles/desktop` path leaks.
    let cleaned = raw.replace(UUID_EMBEDDED_RE, (m) => `#${m.slice(0, 4).toLowerCase()}`);
    cleaned = cleaned.replace(/(?:^|\b)default-workspace(?:\b|$)/gi, "默认工作区");
    cleaned = cleaned.replace(/\.dsh[\\/]profiles[\\/]desktop/gi, "DSH 主窗口");
    cleaned = cleaned.replace(/(?:\s*[·•\-—:|]\s*)?(?:NO_TOOL_CALL|反重力回合结束)(?:\s*[·•\-—:|]\s*)?/gi, " ");
    cleaned = cleaned.replace(/\(\s*\)|（\s*）/g, " ");
    cleaned = cleanText(cleaned, 140);
    if (!cleaned) {
      // Fall through to clean human fallback title below
    } else {
      if (isDshDesktop && /^desktop$/i.test(cleaned)) return "DSH 主对话";
      return cleaned;
    }
  }

  // Generate a clean human-friendly fallback title
  if (isDshDesktop) return "DSH 主对话";

  if (wsDir) {
    const cls = classifyWorkspaceDir(wsDir, ctx);
    if (!cls.isNoise) {
      const proj = resolveHumanProjectName(wsDir, ctx);
      if (proj && proj !== "临时草稿") {
        return `${hostLabel} · ${proj}`;
      }
    }
  }

  const tag = shortSessionTag(sessionId);
  if (hostId === "antigravity") {
    return tag ? `反重力活跃对话（#${tag}）` : "反重力活跃对话";
  }
  if (hostId === "codex") {
    return tag ? `Codex 对话（#${tag}）` : "Codex 对话";
  }
  if (hostId === "dsh") {
    return tag ? `DSH 对话（#${tag}）` : "DSH 主对话";
  }
  return tag ? `${hostLabel} 活跃对话（#${tag}）` : `${hostLabel} 对话`;
}

/** Clear internal mtime caches (useful for tests or after external edits). */
export function clearWorkspaceDisplayCache() {
  aliasFileCache.clear();
  metaDirCache.clear();
}
