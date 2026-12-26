/**
 * Passive-Facts Stall Watchdog & Strict Existing-Session Guard (`daemon/stall-watchdog.mjs`).
 *
 * Structural safety guarantees:
 *   - Pure Node ESM, zero external dependencies, atomic persistence to `tape/watchdog-state.json`.
 *   - Defaults to passive first-hand facts observation (`mode: "passive_facts"`): never sends
 *     unsolicited nudges and never creates new sessions.
 *   - Physically forbids `mode: "new"` / `mode: "auto"` or session creation in every code path.
 *     Even when explicit user-authorized auto-nudge is enabled, it requires a bound existing
 *     `targetSessionId` and a host capable of targeting existing sessions; otherwise it degrades
 *     to a read-only `idle_advisory` / `needs_human_attention` fact without spending tokens.
 *   - Passively observes real workspace activity (`.workbench/timeline.jsonl`, workspace files,
 *     git markers, or injectable external activity probes) so real progress keeps items `active`.
 *   - Zero background timer cost when no running items exist; active timer always calls `.unref()`
 *     and is cleaned up cleanly by `dispose()`.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { atomicWriteJson } from "../core/shared-fs.mjs";
import { readJsonBody as readJsonBodyShared, sendJson as sendJsonDefault } from "../core/shared-http.mjs";
import { createUnrefInterval } from "../core/shared-runtime.mjs";

export const DEFAULT_WATCHDOG_MODE = "passive_facts";
export const DEFAULT_AUTO_NUDGE_ENABLED = false;
export const DEFAULT_STALL_THRESHOLD_MS = 180_000;
export const DEFAULT_COOLDOWN_MS = 120_000;
export const DEFAULT_MAX_AUTO_NUDGES = 2;
export const DEFAULT_SCAN_INTERVAL_MS = 15_000;

const MIN_THRESHOLD_MS = 1_000;
const MIN_COOLDOWN_MS = 1_000;
const MAX_AUTO_NUDGES_CAP = 10;
const MAX_STORED_ITEMS = 240;

const PASSIVE_MAX_FUTURE_SKEW_MS = 5_000;
const PASSIVE_MAX_STAT_ENTRIES = 200;
const PASSIVE_MAX_DEPTH = 3;
const PASSIVE_IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "coverage",
  "out",
  "target",
  "__pycache__",
  ".venv",
  "venv",
]);

const RESERVED_SESSION_IDS = /^(new|auto|none|null|undefined|create)$/i;

const clean = (v, max = 300) => {
  const s = typeof v === "string" ? v.trim() : "";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

const normWs = (p) => {
  const s = typeof p === "string" ? p.trim() : "";
  if (!s) return "";
  const r = resolve(s).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? r.toLowerCase() : r;
};

const clampInt = (raw, fallback, min, max) => {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

const resolveNowMs = (raw, fallbackFn) => {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === "string" && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return Math.floor(num);
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return fallbackFn();
};

function normalizeExistingSessionId(raw) {
  const s = clean(raw, 120);
  if (!s || RESERVED_SESSION_IDS.test(s)) return "";
  return s;
}

function normalizeRequestedMode(raw) {
  const s = clean(raw, 40).toLowerCase();
  return ["existing", "new", "auto"].includes(s) ? s : "";
}

function formatRelativeAgo(idleSeconds) {
  const sec = Math.max(0, Math.floor(Number(idleSeconds) || 0));
  if (sec <= 5) return "刚刚";
  if (sec < 60) return `${sec} 秒前`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours} 小时 ${remMins} 分钟前` : `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

const readJsonBodyDefault = (req) => readJsonBodyShared(req, 512 * 1024);

function normalizeUpstreamIds(raw, selfWatchId) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    const id = clean(entry, 120);
    if (!id || id === selfWatchId || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 32) break;
  }
  return out;
}

/**
 * Low-cost bounded workspace activity probe (pure Node fs, zero external deps).
 * Inspects `.workbench/timeline.jsonl`, workbench control-plane files, git index/HEAD,
 * and shallow recent file modifications under `workspaceDir`.
 */
export function probeWorkspaceActivity(workspaceDir, nowMs = Date.now()) {
  const cleanDir = clean(workspaceDir, 400);
  if (!cleanDir) return null;
  const root = resolve(cleanDir);
  if (!existsSync(root)) return null;

  const safeNow = Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now();
  const maxAllowedMs = safeNow + PASSIVE_MAX_FUTURE_SKEW_MS;
  let best = null;
  let statBudget = PASSIVE_MAX_STAT_ENTRIES;

  const considerFile = (fullPath, source, detail) => {
    if (statBudget <= 0) return;
    statBudget -= 1;
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) return;
      const mtimeMs = Math.floor(st.mtimeMs);
      if (!Number.isFinite(mtimeMs) || mtimeMs <= 0 || mtimeMs > maxAllowedMs) return;
      if (!best || mtimeMs > best.atMs) {
        best = { atMs: mtimeMs, source, detail };
      }
    } catch { /* ignore unreadable or racing paths */ }
  };

  // 1. High-signal workbench spine & git metadata
  const wbDir = join(root, ".workbench");
  if (existsSync(wbDir)) {
    considerFile(join(wbDir, "timeline.jsonl"), "workspace:timeline", ".workbench/timeline.jsonl");
    considerFile(join(wbDir, "blueprint.json"), "workspace:workbench", ".workbench/blueprint.json");
    considerFile(join(wbDir, "sessions.json"), "workspace:workbench", ".workbench/sessions.json");
    try {
      const wbEntries = readdirSync(wbDir, { withFileTypes: true });
      for (const ent of wbEntries) {
        if (statBudget <= 0) break;
        if (!ent.isFile() || ent.name.endsWith(".tmp")) continue;
        if (ent.name === "timeline.jsonl" || ent.name === "blueprint.json" || ent.name === "sessions.json") continue;
        considerFile(join(wbDir, ent.name), "workspace:workbench", `.workbench/${ent.name}`);
      }
    } catch { /* ignore */ }
    const ticketsDir = join(wbDir, "tickets");
    if (existsSync(ticketsDir)) {
      for (const col of ["todo", "doing", "review", "done"]) {
        const colDir = join(ticketsDir, col);
        if (!existsSync(colDir) || statBudget <= 0) continue;
        try {
          const entries = readdirSync(colDir, { withFileTypes: true });
          for (const ent of entries) {
            if (statBudget <= 0) break;
            if (!ent.isFile() || ent.name.endsWith(".tmp")) continue;
            considerFile(join(colDir, ent.name), "workspace:workbench", `.workbench/tickets/${col}/${ent.name}`);
          }
        } catch { /* ignore */ }
      }
    }
  }

  const gitDir = join(root, ".git");
  if (existsSync(gitDir)) {
    considerFile(join(gitDir, "index"), "workspace:git", ".git/index");
    considerFile(join(gitDir, "HEAD"), "workspace:git", ".git/HEAD");
    considerFile(join(gitDir, "logs", "HEAD"), "workspace:git", ".git/logs/HEAD");
  }

  // 2. Bounded shallow scan of workspace files (prioritizing recently modified directories)
  const scanDir = (dirPath, relPrefix, depth) => {
    if (depth > PASSIVE_MAX_DEPTH || statBudget <= 0) return;
    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    const subDirs = [];
    for (const ent of entries) {
      if (statBudget <= 0) break;
      const name = ent.name;
      if (!name || name.endsWith(".tmp") || name === "watchdog-state.json") continue;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (PASSIVE_IGNORED_DIRS.has(name) || name.startsWith(".")) continue;
        if (depth < PASSIVE_MAX_DEPTH) {
          const full = join(dirPath, name);
          let dirMtimeMs = 0;
          try {
            const st = lstatSync(full);
            if (!st.isSymbolicLink() && st.mtimeMs <= maxAllowedMs) dirMtimeMs = Math.floor(st.mtimeMs);
          } catch { /* ignore */ }
          subDirs.push({
            full,
            rel: relPrefix ? `${relPrefix}/${name}` : name,
            dirMtimeMs,
          });
        }
        continue;
      }
      if (ent.isFile()) {
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        considerFile(join(dirPath, name), "workspace:file", rel);
      }
    }
    subDirs.sort((a, b) => b.dirMtimeMs - a.dirMtimeMs);
    for (const sub of subDirs) {
      if (statBudget <= 0) break;
      scanDir(sub.full, sub.rel, depth + 1);
    }
  };
  scanDir(root, "", 0);

  return best;
}

function normalizeObservation(raw, nowMs, defaultSource = "probe") {
  if (raw === null || raw === undefined) return null;
  const safeNow = Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now();
  const maxAllowedMs = safeNow + PASSIVE_MAX_FUTURE_SKEW_MS;

  let atMs = 0;
  let source = defaultSource;
  let detail = "";
  if (typeof raw === "number" && Number.isFinite(raw)) {
    atMs = Math.floor(raw);
  } else if (typeof raw === "object") {
    const rawAt = raw.atMs ?? raw.lastActivityAtMs ?? raw.mtimeMs ?? raw.at ?? raw.lastActivityAt;
    if (typeof rawAt === "number" && Number.isFinite(rawAt)) {
      atMs = Math.floor(rawAt);
    } else if (typeof rawAt === "string" && rawAt.trim()) {
      const n = Number(rawAt);
      const parsed = Number.isFinite(n) && n > 0 ? Math.floor(n) : Date.parse(rawAt);
      if (Number.isFinite(parsed)) atMs = Math.floor(parsed);
    }
    source = clean(raw.source || raw.activitySource, 80) || defaultSource;
    detail = clean(raw.detail || raw.summary || raw.path, 160);
  }
  if (!Number.isFinite(atMs) || atMs <= 0 || atMs > maxAllowedMs) return null;
  return { atMs, source, detail };
}

/**
 * Determine whether an item is strictly eligible for existing-session auto-nudge,
 * physically blocking any session creation or unauthorized outbound prompt.
 */
export function resolveAutoNudgeEligibility(item) {
  const autoNudgeRequested = item?.autoNudge === true;
  const userAuthorized = item?.userAuthorized === true;
  const validSessionId = normalizeExistingSessionId(item?.targetSessionId);
  const requestedMode = normalizeRequestedMode(item?.requestedMode);

  if (requestedMode === "new") {
    return {
      mode: DEFAULT_WATCHDOG_MODE,
      eligible: false,
      blocked: true,
      code: "create_session_forbidden",
      reason: "看门狗物理禁止触发 mode=new 或新建会话，已自动降级为只读状态提示",
    };
  }

  if (!autoNudgeRequested || !userAuthorized) {
    return {
      mode: DEFAULT_WATCHDOG_MODE,
      eligible: false,
      blocked: false,
      code: autoNudgeRequested ? "missing_user_authorization" : "passive_mode_default",
      reason: autoNudgeRequested
        ? "未获得明确用户授权（userAuthorized），保持被动事实观测模式，不主动外发"
        : "默认被动事实观测模式，不主动外发消息或新建会话",
    };
  }

  if (!validSessionId) {
    return {
      mode: DEFAULT_WATCHDOG_MODE,
      eligible: false,
      blocked: true,
      code: requestedMode === "auto" ? "create_session_forbidden" : "missing_target_session_id",
      reason: "未绑定已存在的 targetSessionId，看门狗物理禁止新建会话，已转为只读状态提示",
    };
  }

  if (item?.hostSupportsExisting === false) {
    return {
      mode: DEFAULT_WATCHDOG_MODE,
      eligible: false,
      blocked: true,
      code: "host_unsupported_existing_session",
      reason: clean(item?.nudgeBlockedReason, 300) || "目标宿主不支持定向投递到已有会话，绝不回落新建会话，已转为只读状态提示",
    };
  }

  return {
    mode: "explicit_existing_nudge",
    eligible: true,
    blocked: false,
    code: "",
    reason: "",
    targetSessionId: validSessionId,
  };
}

/**
 * Pure deterministic liveness evaluator shared by `getStatus`, `scanAll`, and unit tests.
 */
export function evaluateWatchItem(item, allItemsMap, nowMs) {
  const safeNow = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
  const thresholdMs = clampInt(item?.stallThresholdMs, DEFAULT_STALL_THRESHOLD_MS, MIN_THRESHOLD_MS, 24 * 3600 * 1000);
  const cooldownMs = clampInt(item?.cooldownMs, DEFAULT_COOLDOWN_MS, MIN_COOLDOWN_MS, 24 * 3600 * 1000);
  const maxAutoNudges = clampInt(item?.maxAutoNudges, DEFAULT_MAX_AUTO_NUDGES, 0, MAX_AUTO_NUDGES_CAP);
  const autoNudgeCount = Math.max(0, Math.floor(Number(item?.autoNudgeCount || 0)));
  const upstreamIds = Array.isArray(item?.upstreamIds) ? item.upstreamIds : [];
  const eligibility = resolveAutoNudgeEligibility(item);

  const pendingUpstreamIds = [];
  const completedUpstreamIds = [];
  let maxUpstreamDoneMs = 0;

  for (const uid of upstreamIds) {
    const up = allItemsMap?.get?.(uid);
    if (up && up.status === "done") {
      completedUpstreamIds.push(uid);
      const doneMs = Number(up.completedAtMs || up.lastObservedActivityAtMs || up.lastHeartbeatAtMs || up.createdAtMs || 0);
      if (Number.isFinite(doneMs) && doneMs > maxUpstreamDoneMs) maxUpstreamDoneMs = doneMs;
    } else {
      pendingUpstreamIds.push(uid);
    }
  }

  const createdAtMs = Number.isFinite(Number(item?.createdAtMs)) ? Number(item.createdAtMs) : safeNow;
  const lastHbMs = Number.isFinite(Number(item?.lastHeartbeatAtMs)) ? Number(item.lastHeartbeatAtMs) : createdAtMs;
  const lastObsMs = Number.isFinite(Number(item?.lastObservedActivityAtMs)) && item.lastObservedActivityAtMs !== null
    ? Number(item.lastObservedActivityAtMs)
    : 0;
  const useObserved = lastObsMs > lastHbMs || (lastObsMs > 0 && lastObsMs === lastHbMs && Boolean(item?.lastObservedActivitySource));
  const lastActivityAtMs = Math.max(lastHbMs, lastObsMs);
  const activitySource = useObserved
    ? (clean(item?.lastObservedActivitySource, 80) || "workspace")
    : (clean(item?.lastHeartbeatSource, 80) || "track");
  const activityDetail = useObserved
    ? clean(item?.lastObservedActivityDetail, 160)
    : clean(item?.lastHeartbeatSummary, 160);

  const recordedReadyMs = Number.isFinite(Number(item?.upstreamReadyAtMs)) ? Number(item.upstreamReadyAtMs) : 0;
  const effectiveUpReadyMs = upstreamIds.length > 0 && pendingUpstreamIds.length === 0
    ? Math.max(maxUpstreamDoneMs, recordedReadyMs)
    : 0;
  const effectiveBaselineMs = Math.max(lastActivityAtMs, effectiveUpReadyMs);
  const idleMs = Math.max(0, safeNow - effectiveBaselineMs);
  const idleSeconds = Math.floor(idleMs / 1000);

  const lastNudgeAtMs = Number.isFinite(Number(item?.lastNudgeAtMs)) && item.lastNudgeAtMs !== null
    ? Number(item.lastNudgeAtMs)
    : null;
  const cooldownRemainingMs = lastNudgeAtMs !== null
    ? Math.max(0, cooldownMs - Math.max(0, safeNow - lastNudgeAtMs))
    : 0;
  const inCooldown = cooldownRemainingMs > 0;

  const baseFacts = {
    mode: eligibility.mode,
    autoNudgeEnabled: eligibility.eligible,
    nudgeBlocked: eligibility.blocked,
    nudgeBlockedCode: eligibility.blocked ? eligibility.code : "",
    nudgeBlockedReason: eligibility.blocked ? eligibility.reason : "",
    pendingUpstreamIds,
    completedUpstreamIds,
    effectiveUpReadyMs: effectiveUpReadyMs || null,
    effectiveBaselineMs,
    lastActivityAtMs,
    lastActivityAt: new Date(lastActivityAtMs).toISOString(),
    activitySource,
    activityDetail,
    idleMs,
    idleSeconds,
    lastActivityAgoText: formatRelativeAgo(idleSeconds),
    stallThresholdMs: thresholdMs,
    stallThresholdSeconds: Math.round(thresholdMs / 1000),
    cooldownMs,
    cooldownRemainingMs,
    cooldownRemainingSeconds: Math.ceil(cooldownRemainingMs / 1000),
    inCooldown,
    canAutoNudgeNow: false,
    shouldEscalateHumanNow: false,
    shouldEmitAdvisoryNow: false,
    advisoryReason: "",
    nudgePending: false,
  };

  if (item?.status === "done") {
    return {
      ...baseFacts,
      state: "done",
      idleMs: 0,
      idleSeconds: 0,
      lastActivityAgoText: formatRelativeAgo(0),
      cooldownRemainingMs: 0,
      cooldownRemainingSeconds: 0,
      inCooldown: false,
    };
  }

  if (item?.status === "cancelled") {
    return {
      ...baseFacts,
      state: "cancelled",
      cooldownRemainingMs: 0,
      cooldownRemainingSeconds: 0,
      inCooldown: false,
    };
  }

  if (pendingUpstreamIds.length > 0) {
    const waitIdleMs = Math.max(0, safeNow - lastActivityAtMs);
    const waitIdleSeconds = Math.floor(waitIdleMs / 1000);
    return {
      ...baseFacts,
      state: "waiting_upstream",
      effectiveUpReadyMs: null,
      effectiveBaselineMs: lastActivityAtMs,
      idleMs: waitIdleMs,
      idleSeconds: waitIdleSeconds,
      lastActivityAgoText: formatRelativeAgo(waitIdleSeconds),
      cooldownRemainingMs: 0,
      cooldownRemainingSeconds: 0,
      inCooldown: false,
    };
  }

  if (item?.rescueEscalatedAtMs !== null && item?.rescueEscalatedAtMs !== undefined) {
    return {
      ...baseFacts,
      state: "needs_human_rescue",
    };
  }

  if (idleMs < thresholdMs) {
    return {
      ...baseFacts,
      state: "active",
    };
  }

  // Idle >= threshold: branch strictly by eligibility
  if (eligibility.blocked) {
    const advisoryReason = `${eligibility.reason}（已静置 ${idleSeconds} 秒，最后活动于 ${formatRelativeAgo(idleSeconds)}）`;
    return {
      ...baseFacts,
      state: "needs_human_attention",
      shouldEmitAdvisoryNow: item?.advisoryNotifiedAtMs === null || item?.advisoryNotifiedAtMs === undefined,
      advisoryReason,
    };
  }

  if (!eligibility.eligible) {
    const advisoryReason = `已静置 ${idleSeconds} 秒（最后活动于 ${formatRelativeAgo(idleSeconds)}），当前处于被动观测模式，仅展示只读状态提示`;
    return {
      ...baseFacts,
      state: "idle_advisory",
      shouldEmitAdvisoryNow: item?.advisoryNotifiedAtMs === null || item?.advisoryNotifiedAtMs === undefined,
      advisoryReason,
    };
  }

  const canAutoNudgeNow = !inCooldown && autoNudgeCount < maxAutoNudges;
  const shouldEscalateHumanNow = !inCooldown && autoNudgeCount >= maxAutoNudges;
  const derivedState = maxAutoNudges === 0 ? "needs_human_rescue" : "stalled_auto_nudged";

  return {
    ...baseFacts,
    state: derivedState,
    canAutoNudgeNow,
    shouldEscalateHumanNow,
    nudgePending: canAutoNudgeNow && autoNudgeCount === 0,
  };
}

function buildDefaultNudgePrompt(item, ev, attemptNumber) {
  const upText = ev.completedUpstreamIds.length > 0
    ? `前置任务（${ev.completedUpstreamIds.join("、")}）已完成，`
    : "";
  return `【外骨骼看门狗静默活性提醒】任务「${item.label}」（${item.watchId}）${upText}已静置 ${ev.idleSeconds} 秒未上报新动作（第 ${attemptNumber}/${item.maxAutoNudges} 次自动检查）。若仍在执行请继续推进并回报最新进展；若遇到瞬时中断请恢复执行。`;
}

function formatWatchItemView(item, ev) {
  return {
    watchId: item.watchId,
    label: item.label,
    mode: ev.mode,
    autoNudgeEnabled: ev.autoNudgeEnabled,
    userAuthorized: Boolean(item.userAuthorized),
    neverCreateSession: true,
    ...(item.workspaceDir ? { workspaceDir: item.workspaceDir } : {}),
    ...(item.targetHostId ? { targetHostId: item.targetHostId } : {}),
    ...(item.targetSessionId ? { targetSessionId: item.targetSessionId } : {}),
    status: item.status,
    state: ev.state,
    upstreamIds: [...item.upstreamIds],
    pendingUpstreamIds: ev.pendingUpstreamIds,
    completedUpstreamIds: ev.completedUpstreamIds,
    upstreamReadyAt: item.upstreamReadyAt || (ev.effectiveUpReadyMs ? new Date(ev.effectiveUpReadyMs).toISOString() : null),
    stallThresholdMs: ev.stallThresholdMs,
    stallThresholdSeconds: ev.stallThresholdSeconds,
    cooldownMs: ev.cooldownMs,
    cooldownRemainingSeconds: ev.cooldownRemainingSeconds,
    inCooldown: ev.inCooldown,
    lastActivityAt: ev.lastActivityAt,
    lastObservedActivityAt: item.lastObservedActivityAt || null,
    activitySource: ev.activitySource,
    ...(ev.activityDetail ? { activityDetail: ev.activityDetail } : {}),
    idleMs: ev.idleMs,
    idleSeconds: ev.idleSeconds,
    secondsSinceLastAction: ev.idleSeconds,
    lastActivityAgoText: ev.lastActivityAgoText,
    autoNudgeCount: item.autoNudgeCount,
    maxAutoNudges: item.maxAutoNudges,
    lastNudgeAt: item.lastNudgeAt || null,
    ...(item.lastNudgeDeliveryId ? { lastNudgeDeliveryId: item.lastNudgeDeliveryId } : {}),
    ...(item.lastNudgeDeliveryStatus ? { lastNudgeDeliveryStatus: item.lastNudgeDeliveryStatus } : {}),
    ...(item.lastNudgeError ? { lastNudgeError: item.lastNudgeError } : {}),
    ...(ev.nudgeBlocked ? {
      nudgeBlocked: true,
      nudgeBlockedCode: ev.nudgeBlockedCode,
      nudgeBlockedReason: ev.nudgeBlockedReason,
    } : {}),
    ...(ev.advisoryReason || item.advisoryReason ? { advisoryReason: ev.advisoryReason || item.advisoryReason } : {}),
    ...(item.advisoryNotifiedAt ? { advisoryNotifiedAt: item.advisoryNotifiedAt } : {}),
    ...(item.rescueEscalatedAt ? { rescueEscalatedAt: item.rescueEscalatedAt } : {}),
    ...(item.rescueReason ? { rescueReason: item.rescueReason } : {}),
    lastHeartbeatAt: item.lastHeartbeatAt,
    ...(item.lastHeartbeatSummary ? { lastHeartbeatSummary: item.lastHeartbeatSummary } : {}),
    lastHeartbeatSource: item.lastHeartbeatSource || "track",
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(item.completedAt ? { completedAt: item.completedAt } : {}),
    ...(ev.nudgePending ? { nudgePending: true } : {}),
  };
}

function readDiskState(storePath) {
  if (!existsSync(storePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(storePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function mountStallWatchdogRoutes(webServer, opts = {}) {
  if (!webServer || typeof webServer.register !== "function") {
    throw new TypeError("mountStallWatchdogRoutes requires WebServer.register()");
  }

  const exoHome = typeof opts.exoHome === "string" && opts.exoHome.trim() ? resolve(opts.exoHome.trim()) : process.cwd();
  const storePath = join(exoHome, "tape", "watchdog-state.json");
  const checkAccess = typeof opts.checkAccess === "function" ? opts.checkAccess : () => ({ ok: true, status: 200, error: "" });
  const dispatchNudge = typeof opts.dispatchNudge === "function" ? opts.dispatchNudge : null;
  const supportsExistingSession = typeof opts.supportsExistingSession === "function" ? opts.supportsExistingSession : null;
  const externalProbeActivity = typeof opts.probeActivity === "function" ? opts.probeActivity : null;
  const workspaceActivityProbe = typeof opts.workspaceProbe === "function"
    ? opts.workspaceProbe
    : probeWorkspaceActivity;
  const defaultAutoNudgeEnabled = opts.autoNudgeEnabled === true || opts.allowAutoNudge === true
    ? true
    : DEFAULT_AUTO_NUDGE_ENABLED;
  const defaultUserAuthorized = opts.userAuthorized === true;
  const emitEvent = typeof opts.emitEvent === "function" ? opts.emitEvent : () => {};
  const nowFn = typeof opts.nowFn === "function" ? opts.nowFn : () => Date.now();
  const scanIntervalMs = typeof opts.scanIntervalMs === "number" && Number.isFinite(opts.scanIntervalMs)
    ? Math.max(0, Math.floor(opts.scanIntervalMs))
    : DEFAULT_SCAN_INTERVAL_MS;
  const readJsonBody = typeof opts.readJsonBody === "function" ? opts.readJsonBody : readJsonBodyDefault;
  const sendJson = typeof opts.sendJson === "function" ? opts.sendJson : sendJsonDefault;

  const itemsMap = new Map();
  const stats = {
    totalAutoNudges: 0,
    autoRecoveredCount: 0,
    totalHumanRescues: 0,
    totalBlockedCreateAttempts: 0,
    totalPassiveRefreshes: 0,
    lastScanAt: null,
  };

  let scanTimer = null;
  let scanning = false;
  let disposed = false;

  // Restore persisted state safely: sanitize any legacy session-creation modes and default to passive
  const persisted = readDiskState(storePath);
  if (persisted) {
    if (persisted.stats && typeof persisted.stats === "object") {
      stats.totalAutoNudges = Math.max(0, Math.floor(Number(persisted.stats.totalAutoNudges || 0)));
      stats.autoRecoveredCount = Math.max(0, Math.floor(Number(persisted.stats.autoRecoveredCount || 0)));
      stats.totalHumanRescues = Math.max(0, Math.floor(Number(persisted.stats.totalHumanRescues || 0)));
      stats.totalBlockedCreateAttempts = Math.max(0, Math.floor(Number(persisted.stats.totalBlockedCreateAttempts || 0)));
      stats.totalPassiveRefreshes = Math.max(0, Math.floor(Number(persisted.stats.totalPassiveRefreshes || 0)));
      stats.lastScanAt = typeof persisted.stats.lastScanAt === "string" ? persisted.stats.lastScanAt : null;
    }
    for (const raw of Array.isArray(persisted.items) ? persisted.items : []) {
      if (!raw || typeof raw !== "object") continue;
      const watchId = clean(raw.watchId, 120);
      if (!watchId) continue;
      const createdAtMs = Number.isFinite(Number(raw.createdAtMs)) ? Number(raw.createdAtMs) : Date.parse(raw.createdAt || "") || nowFn();
      const lastHeartbeatAtMs = Number.isFinite(Number(raw.lastHeartbeatAtMs)) ? Number(raw.lastHeartbeatAtMs) : (Date.parse(raw.lastHeartbeatAt || "") || createdAtMs);
      const lastObservedActivityAtMs = Number.isFinite(Number(raw.lastObservedActivityAtMs)) && raw.lastObservedActivityAtMs !== null
        ? Number(raw.lastObservedActivityAtMs)
        : (typeof raw.lastObservedActivityAt === "string" && Number.isFinite(Date.parse(raw.lastObservedActivityAt))
          ? Date.parse(raw.lastObservedActivityAt)
          : null);
      const safeSessionId = normalizeExistingSessionId(raw.targetSessionId);
      const safeAutoNudge = raw.autoNudge === true && raw.userAuthorized === true && Boolean(safeSessionId);
      const safeUserAuthorized = raw.userAuthorized === true;
      itemsMap.set(watchId, {
        watchId,
        label: clean(raw.label, 160) || watchId,
        workspaceDir: clean(raw.workspaceDir, 400),
        targetHostId: clean(raw.targetHostId, 80),
        targetSessionId: safeSessionId,
        targetMode: safeSessionId ? "existing" : "",
        requestedMode: safeSessionId ? "existing" : "",
        autoNudge: safeAutoNudge,
        userAuthorized: safeUserAuthorized,
        hostSupportsExisting: raw.hostSupportsExisting === false ? false : null,
        upstreamIds: normalizeUpstreamIds(raw.upstreamIds, watchId),
        stallThresholdMs: clampInt(raw.stallThresholdMs, DEFAULT_STALL_THRESHOLD_MS, MIN_THRESHOLD_MS, 24 * 3600 * 1000),
        cooldownMs: clampInt(raw.cooldownMs, DEFAULT_COOLDOWN_MS, MIN_COOLDOWN_MS, 24 * 3600 * 1000),
        maxAutoNudges: clampInt(raw.maxAutoNudges, DEFAULT_MAX_AUTO_NUDGES, 0, MAX_AUTO_NUDGES_CAP),
        nudgePrompt: clean(raw.nudgePrompt, 1200),
        status: ["running", "done", "cancelled"].includes(raw.status) ? raw.status : "running",
        createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date(createdAtMs).toISOString(),
        createdAtMs,
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(lastHeartbeatAtMs).toISOString(),
        completedAt: typeof raw.completedAt === "string" ? raw.completedAt : null,
        completedAtMs: Number.isFinite(Number(raw.completedAtMs)) && raw.completedAtMs !== null ? Number(raw.completedAtMs) : null,
        lastHeartbeatAt: typeof raw.lastHeartbeatAt === "string" ? raw.lastHeartbeatAt : new Date(lastHeartbeatAtMs).toISOString(),
        lastHeartbeatAtMs,
        lastHeartbeatSummary: clean(raw.lastHeartbeatSummary, 300),
        lastHeartbeatSource: clean(raw.lastHeartbeatSource, 80) || "restored",
        lastObservedActivityAt: lastObservedActivityAtMs !== null ? new Date(lastObservedActivityAtMs).toISOString() : null,
        lastObservedActivityAtMs,
        lastObservedActivitySource: clean(raw.lastObservedActivitySource, 80),
        lastObservedActivityDetail: clean(raw.lastObservedActivityDetail, 160),
        upstreamReadyAt: typeof raw.upstreamReadyAt === "string" ? raw.upstreamReadyAt : null,
        upstreamReadyAtMs: Number.isFinite(Number(raw.upstreamReadyAtMs)) && raw.upstreamReadyAtMs !== null ? Number(raw.upstreamReadyAtMs) : null,
        autoNudgeCount: Math.max(0, Math.floor(Number(raw.autoNudgeCount || 0))),
        lastNudgeAt: typeof raw.lastNudgeAt === "string" ? raw.lastNudgeAt : null,
        lastNudgeAtMs: Number.isFinite(Number(raw.lastNudgeAtMs)) && raw.lastNudgeAtMs !== null ? Number(raw.lastNudgeAtMs) : null,
        lastNudgeDeliveryId: clean(raw.lastNudgeDeliveryId, 120),
        lastNudgeDeliveryStatus: clean(raw.lastNudgeDeliveryStatus, 60),
        lastNudgeError: clean(raw.lastNudgeError, 300),
        nudgeBlockedCode: clean(raw.nudgeBlockedCode, 80),
        nudgeBlockedReason: clean(raw.nudgeBlockedReason, 300),
        advisoryNotifiedAt: typeof raw.advisoryNotifiedAt === "string" ? raw.advisoryNotifiedAt : null,
        advisoryNotifiedAtMs: Number.isFinite(Number(raw.advisoryNotifiedAtMs)) && raw.advisoryNotifiedAtMs !== null ? Number(raw.advisoryNotifiedAtMs) : null,
        advisoryReason: clean(raw.advisoryReason, 400),
        rescueEscalatedAt: typeof raw.rescueEscalatedAt === "string" ? raw.rescueEscalatedAt : null,
        rescueEscalatedAtMs: Number.isFinite(Number(raw.rescueEscalatedAtMs)) && raw.rescueEscalatedAtMs !== null ? Number(raw.rescueEscalatedAtMs) : null,
        rescueReason: clean(raw.rescueReason, 400),
        state: clean(raw.state, 40) || "active",
      });
    }
  }

  function hasRunningItems() {
    for (const item of itemsMap.values()) {
      if (item.status === "running") return true;
    }
    return false;
  }

  function syncScanTimer() {
    if (disposed || scanIntervalMs <= 0 || !hasRunningItems()) {
      if (scanTimer) {
        clearInterval(scanTimer);
        scanTimer = null;
      }
      return;
    }
    if (!scanTimer) {
      scanTimer = createUnrefInterval(() => {
        if (disposed || scanning || !hasRunningItems()) {
          if (!hasRunningItems()) syncScanTimer();
          return;
        }
        void scanAll().catch(() => { /* keep background sweep resilient */ });
      }, scanIntervalMs);
    }
  }

  function pruneOldItems() {
    if (itemsMap.size <= MAX_STORED_ITEMS) return;
    const finished = [...itemsMap.values()]
      .filter((i) => i.status !== "running")
      .sort((a, b) => (a.completedAtMs || a.lastHeartbeatAtMs || 0) - (b.completedAtMs || b.lastHeartbeatAtMs || 0));
    while (itemsMap.size > MAX_STORED_ITEMS && finished.length > 0) {
      const oldest = finished.shift();
      if (oldest) itemsMap.delete(oldest.watchId);
    }
  }

  function saveState() {
    pruneOldItems();
    atomicWriteJson(storePath, {
      schemaVersion: 2,
      mode: defaultAutoNudgeEnabled ? "explicit_existing_nudge" : DEFAULT_WATCHDOG_MODE,
      neverCreateSession: true,
      updatedAt: new Date(nowFn()).toISOString(),
      stats: { ...stats },
      items: [...itemsMap.values()],
    });
  }

  function applyObservedActivity(item, observation, nowMs, { emitEvents = false, countStats = false } = {}) {
    if (!observation || item.status !== "running") return false;
    const prevLatestMs = Math.max(
      Number(item.lastHeartbeatAtMs || 0),
      Number(item.lastObservedActivityAtMs || 0),
    );
    if (observation.atMs <= prevLatestMs) return false;

    const obsIso = new Date(observation.atMs).toISOString();
    const hadAutoNudge = item.autoNudgeCount > 0;
    const hadEscalation = item.rescueEscalatedAtMs !== null;
    const recoveredFromStall = hadAutoNudge || hadEscalation;

    item.lastObservedActivityAtMs = observation.atMs;
    item.lastObservedActivityAt = obsIso;
    item.lastObservedActivitySource = observation.source;
    item.lastObservedActivityDetail = observation.detail || "";
    item.advisoryNotifiedAt = null;
    item.advisoryNotifiedAtMs = null;
    item.advisoryReason = "";
    item.autoNudgeCount = 0;
    item.lastNudgeAt = null;
    item.lastNudgeAtMs = null;
    item.lastNudgeDeliveryId = "";
    item.lastNudgeDeliveryStatus = "";
    item.lastNudgeError = "";
    item.rescueEscalatedAt = null;
    item.rescueEscalatedAtMs = null;
    item.rescueReason = "";
    item.updatedAt = new Date(nowMs).toISOString();

    if (countStats) {
      stats.totalPassiveRefreshes += 1;
      if (hadAutoNudge && !hadEscalation) {
        stats.autoRecoveredCount += 1;
      }
    }

    if (emitEvents) {
      emitEvent("watchdog.activity_observed", {
        watchId: item.watchId,
        label: item.label,
        workspaceDir: item.workspaceDir || undefined,
        lastObservedActivityAt: obsIso,
        activitySource: observation.source,
        ...(observation.detail ? { activityDetail: observation.detail } : {}),
        at: item.updatedAt,
      });
      if (recoveredFromStall) {
        emitEvent("watchdog.auto_recovered", {
          watchId: item.watchId,
          label: item.label,
          workspaceDir: item.workspaceDir || undefined,
          summary: observation.detail || `观测到真实活动（${observation.source}）`,
          source: observation.source,
          hadEscalation,
          at: item.updatedAt,
        });
      }
    }
    return true;
  }

  function observeItemActivitySync(item, nowMs, { emitEvents = false, countStats = false } = {}) {
    if (!item || item.status !== "running") return false;
    let best = null;
    const consider = (cand) => {
      if (!cand) return;
      if (!best || cand.atMs > best.atMs) best = cand;
    };

    if (item.workspaceDir) {
      try {
        consider(normalizeObservation(workspaceActivityProbe(item.workspaceDir, nowMs), nowMs, "workspace"));
      } catch { /* isolate fs probe */ }
    }

    if (externalProbeActivity) {
      try {
        const res = externalProbeActivity(item, { nowMs, syncOnly: true });
        if (res && typeof res.then === "function") {
          void res.catch(() => { /* async probe handled in scanAll */ });
        } else {
          consider(normalizeObservation(res, nowMs, "probe"));
        }
      } catch { /* isolate external probe */ }
    }

    return applyObservedActivity(item, best, nowMs, { emitEvents, countStats });
  }

  async function observeItemActivityAsync(item, nowMs, { emitEvents = true, countStats = true } = {}) {
    if (!item || item.status !== "running") return false;
    let best = null;
    const consider = (cand) => {
      if (!cand) return;
      if (!best || cand.atMs > best.atMs) best = cand;
    };

    if (item.workspaceDir) {
      try {
        consider(normalizeObservation(workspaceActivityProbe(item.workspaceDir, nowMs), nowMs, "workspace"));
      } catch { /* isolate fs probe */ }
    }

    if (externalProbeActivity) {
      try {
        const res = await externalProbeActivity(item, { nowMs, syncOnly: false });
        consider(normalizeObservation(res, nowMs, "probe"));
      } catch { /* isolate external probe */ }
    }

    return applyObservedActivity(item, best, nowMs, { emitEvents, countStats });
  }

  /**
   * Single guarded outbound path for nudging an existing session.
   * Physically forbids creating new sessions or sending without explicit authorization + targetSessionId.
   */
  async function dispatchExistingSessionNudge(item, ev, prompt, nextAttempt, nowMs) {
    const eligibility = resolveAutoNudgeEligibility(item);
    if (!eligibility.eligible) {
      return {
        ok: false,
        blocked: true,
        code: eligibility.code || "passive_mode_default",
        error: eligibility.reason || "看门狗拒绝自动外发或新建会话",
      };
    }

    const safeSessionId = normalizeExistingSessionId(item.targetSessionId);
    if (!safeSessionId) {
      return {
        ok: false,
        blocked: true,
        code: "missing_target_session_id",
        error: "未绑定已存在的 targetSessionId，物理禁止新建会话",
      };
    }

    if (supportsExistingSession) {
      try {
        const supportRes = await supportsExistingSession({
          watchId: item.watchId,
          targetHostId: item.targetHostId,
          targetSessionId: safeSessionId,
          workspaceDir: item.workspaceDir,
        });
        const supported = typeof supportRes === "boolean"
          ? supportRes
          : (supportRes && typeof supportRes === "object" ? supportRes.supported !== false : true);
        if (!supported) {
          const reason = typeof supportRes === "object" && supportRes?.reason
            ? clean(supportRes.reason, 300)
            : "目标宿主不支持定向投递到已有会话，绝不回落新建会话";
          return {
            ok: false,
            blocked: true,
            code: "host_unsupported_existing_session",
            error: reason,
          };
        }
      } catch (err) {
        return {
          ok: false,
          blocked: true,
          code: "host_unsupported_existing_session",
          error: clean(err instanceof Error ? err.message : String(err), 300) || "无法确认目标宿主支持既存会话投递，已物理阻断",
        };
      }
    }

    if (!dispatchNudge) {
      return {
        ok: false,
        blocked: false,
        code: "dispatch_unavailable",
        error: "未挂载自动叫醒通道（dispatchNudge 不可用）",
      };
    }

    // Hard-lock mode="existing" and non-empty targetSessionId; never pass mode="new" or "auto".
    const safePayload = {
      ...(item.targetHostId ? { targetHostId: item.targetHostId } : {}),
      targetSessionId: safeSessionId,
      mode: "existing",
      allowCreateSession: false,
      ...(item.workspaceDir ? { workspaceDir: item.workspaceDir } : {}),
      message: prompt,
      fromHost: "stall-watchdog",
      idempotencyKey: `wd:${item.watchId}:nudge:${nextAttempt}:${Math.floor(nowMs / 1000)}`,
    };

    try {
      const nudgeResult = await dispatchNudge(safePayload);
      if (nudgeResult?.created === true || nudgeResult?.deliveryStatus === "created_live") {
        return {
          ok: false,
          blocked: true,
          code: "create_session_forbidden",
          error: "下游意外尝试创建新会话，已被看门狗标记违规并停止自动叫醒",
        };
      }
      if (!nudgeResult || nudgeResult.ok === false) {
        const resReason = clean(nudgeResult?.reason, 80);
        if (["existing_unsupported", "unsupported_existing", "target_mismatch"].includes(resReason)) {
          return {
            ok: false,
            blocked: true,
            code: "host_unsupported_existing_session",
            error: clean(nudgeResult?.error || nudgeResult?.message, 300) || "目标宿主不支持定向既存会话，已转为只读提示",
          };
        }
        return {
          ok: false,
          blocked: false,
          code: resReason || "nudge_failed",
          error: clean(nudgeResult?.error || nudgeResult?.message || nudgeResult?.reason, 300) || "目标宿主离线或叫醒失败",
        };
      }
      return {
        ok: true,
        blocked: false,
        deliveryId: clean(nudgeResult.deliveryId, 120),
        deliveryStatus: clean(nudgeResult.deliveryStatus, 60) || "sent",
      };
    } catch (err) {
      return {
        ok: false,
        blocked: false,
        code: "nudge_exception",
        error: clean(err instanceof Error ? err.message : String(err), 300) || "自动叫醒调用异常",
      };
    }
  }

  function propagateUpstreamCompletion(completedWatchId, nowMs) {
    const nowIso = new Date(nowMs).toISOString();
    const unblocked = [];
    for (const item of itemsMap.values()) {
      if (item.status !== "running") continue;
      if (!item.upstreamIds.includes(completedWatchId)) continue;
      const ev = evaluateWatchItem(item, itemsMap, nowMs);
      if (ev.pendingUpstreamIds.length === 0 && item.upstreamReadyAtMs === null) {
        item.upstreamReadyAtMs = nowMs;
        item.upstreamReadyAt = nowIso;
        item.state = "active";
        item.updatedAt = nowIso;
        unblocked.push(item.watchId);
        emitEvent("watchdog.upstream_ready", {
          watchId: item.watchId,
          label: item.label,
          workspaceDir: item.workspaceDir || undefined,
          completedUpstreamIds: ev.completedUpstreamIds,
          upstreamReadyAt: nowIso,
        });
      }
    }
    return unblocked;
  }

  function trackItem(body = {}) {
    if (!body || typeof body !== "object") {
      return { ok: false, status: 400, error: "请求体必须是对象" };
    }
    const nowMs = resolveNowMs(body.nowMs, nowFn);
    const nowIso = new Date(nowMs).toISOString();
    const watchId = clean(body.watchId || body.id, 120) || `WD-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const prev = itemsMap.get(watchId);
    const label = clean(body.label || body.title || prev?.label, 160) || watchId;
    const workspaceDir = body.workspaceDir !== undefined ? clean(body.workspaceDir, 400) : (prev?.workspaceDir || "");
    const targetHostId = body.targetHostId !== undefined
      ? clean(body.targetHostId, 80)
      : (body.hostId !== undefined ? clean(body.hostId, 80) : (prev?.targetHostId || ""));

    const hasSessionInput = body.targetSessionId !== undefined || body.sessionId !== undefined;
    const targetSessionId = hasSessionInput
      ? normalizeExistingSessionId(body.targetSessionId ?? body.sessionId)
      : (prev?.targetSessionId || "");

    const rawModeProvided = body.targetMode !== undefined || body.mode !== undefined;
    const requestedMode = rawModeProvided
      ? normalizeRequestedMode(body.targetMode ?? body.mode)
      : (hasSessionInput && targetSessionId ? "existing" : (prev?.requestedMode || ""));
    // Structural hard rail: targetMode is strictly "existing" when bound to an existing session, otherwise "".
    const targetMode = targetSessionId ? "existing" : "";

    const rawAutoNudge = body.autoNudge ?? body.allowAutoNudge ?? body.autoNudgeEnabled;
    const autoNudge = rawAutoNudge !== undefined
      ? rawAutoNudge === true
      : (prev ? prev.autoNudge : defaultAutoNudgeEnabled);

    const rawUserAuthorized = body.userAuthorized ?? body.authorizedByUser ?? body.nudgeAuthorized;
    const userAuthorized = rawUserAuthorized !== undefined
      ? rawUserAuthorized === true
      : (prev ? prev.userAuthorized : defaultUserAuthorized);

    const hostSupportsExisting = body.hostSupportsExisting !== undefined
      ? (body.hostSupportsExisting === false ? false : true)
      : (prev ? prev.hostSupportsExisting : null);

    const upstreamIds = body.upstreamIds !== undefined
      ? normalizeUpstreamIds(body.upstreamIds, watchId)
      : (prev?.upstreamIds || []);
    const stallThresholdMs = body.stallThresholdMs !== undefined
      ? clampInt(body.stallThresholdMs, DEFAULT_STALL_THRESHOLD_MS, MIN_THRESHOLD_MS, 24 * 3600 * 1000)
      : (prev?.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS);
    const cooldownMs = body.cooldownMs !== undefined
      ? clampInt(body.cooldownMs, DEFAULT_COOLDOWN_MS, MIN_COOLDOWN_MS, 24 * 3600 * 1000)
      : (prev?.cooldownMs ?? DEFAULT_COOLDOWN_MS);
    const maxAutoNudges = body.maxAutoNudges !== undefined
      ? clampInt(body.maxAutoNudges, DEFAULT_MAX_AUTO_NUDGES, 0, MAX_AUTO_NUDGES_CAP)
      : (prev?.maxAutoNudges ?? DEFAULT_MAX_AUTO_NUDGES);
    const nudgePrompt = body.nudgePrompt !== undefined ? clean(body.nudgePrompt, 1200) : (prev?.nudgePrompt || "");
    const requestedStatus = ["running", "done", "cancelled"].includes(String(body.status || "").toLowerCase())
      ? String(body.status).toLowerCase()
      : "running";
    const reopening = Boolean(prev && prev.status !== "running" && requestedStatus === "running");

    const item = {
      watchId,
      label,
      workspaceDir,
      targetHostId,
      targetSessionId,
      targetMode,
      requestedMode,
      autoNudge,
      userAuthorized,
      hostSupportsExisting,
      upstreamIds,
      stallThresholdMs,
      cooldownMs,
      maxAutoNudges,
      nudgePrompt,
      status: requestedStatus,
      createdAt: prev && !reopening ? prev.createdAt : nowIso,
      createdAtMs: prev && !reopening ? prev.createdAtMs : nowMs,
      updatedAt: nowIso,
      completedAt: requestedStatus === "done" ? nowIso : (reopening ? null : (prev?.completedAt || null)),
      completedAtMs: requestedStatus === "done" ? nowMs : (reopening ? null : (prev?.completedAtMs ?? null)),
      lastHeartbeatAt: prev && !reopening && body.resetHeartbeat !== true ? prev.lastHeartbeatAt : nowIso,
      lastHeartbeatAtMs: prev && !reopening && body.resetHeartbeat !== true ? prev.lastHeartbeatAtMs : nowMs,
      lastHeartbeatSummary: clean(body.summary || body.lastHeartbeatSummary, 300) || (reopening ? "" : (prev?.lastHeartbeatSummary || "")),
      lastHeartbeatSource: clean(body.source, 80) || (prev && !reopening ? prev.lastHeartbeatSource : "track"),
      lastObservedActivityAt: reopening ? null : (prev?.lastObservedActivityAt || null),
      lastObservedActivityAtMs: reopening ? null : (prev?.lastObservedActivityAtMs ?? null),
      lastObservedActivitySource: reopening ? "" : (prev?.lastObservedActivitySource || ""),
      lastObservedActivityDetail: reopening ? "" : (prev?.lastObservedActivityDetail || ""),
      upstreamReadyAt: reopening ? null : (prev?.upstreamReadyAt || null),
      upstreamReadyAtMs: reopening ? null : (prev?.upstreamReadyAtMs ?? null),
      autoNudgeCount: reopening ? 0 : (prev?.autoNudgeCount ?? 0),
      lastNudgeAt: reopening ? null : (prev?.lastNudgeAt || null),
      lastNudgeAtMs: reopening ? null : (prev?.lastNudgeAtMs ?? null),
      lastNudgeDeliveryId: reopening ? "" : (prev?.lastNudgeDeliveryId || ""),
      lastNudgeDeliveryStatus: reopening ? "" : (prev?.lastNudgeDeliveryStatus || ""),
      lastNudgeError: reopening ? "" : (prev?.lastNudgeError || ""),
      nudgeBlockedCode: "",
      nudgeBlockedReason: "",
      advisoryNotifiedAt: reopening ? null : (prev?.advisoryNotifiedAt || null),
      advisoryNotifiedAtMs: reopening ? null : (prev?.advisoryNotifiedAtMs ?? null),
      advisoryReason: reopening ? "" : (prev?.advisoryReason || ""),
      rescueEscalatedAt: reopening ? null : (prev?.rescueEscalatedAt || null),
      rescueEscalatedAtMs: reopening ? null : (prev?.rescueEscalatedAtMs ?? null),
      rescueReason: reopening ? "" : (prev?.rescueReason || ""),
      state: "active",
    };

    const eligibility = resolveAutoNudgeEligibility(item);
    if (eligibility.blocked) {
      item.nudgeBlockedCode = eligibility.code;
      item.nudgeBlockedReason = eligibility.reason;
      if (requestedMode === "new" || (autoNudge && userAuthorized && !targetSessionId)) {
        stats.totalBlockedCreateAttempts += 1;
      }
    } else {
      item.advisoryNotifiedAt = null;
      item.advisoryNotifiedAtMs = null;
      item.advisoryReason = "";
    }

    itemsMap.set(watchId, item);
    if (requestedStatus === "done") {
      propagateUpstreamCompletion(watchId, nowMs);
    }
    const ev = evaluateWatchItem(item, itemsMap, nowMs);
    if (item.status === "running" && item.upstreamIds.length > 0 && ev.pendingUpstreamIds.length === 0 && item.upstreamReadyAtMs === null) {
      item.upstreamReadyAtMs = ev.effectiveUpReadyMs || nowMs;
      item.upstreamReadyAt = new Date(item.upstreamReadyAtMs).toISOString();
    }
    item.state = ev.state;

    saveState();
    syncScanTimer();
    emitEvent("watchdog.tracked", {
      watchId: item.watchId,
      label: item.label,
      mode: ev.mode,
      state: item.state,
      workspaceDir: item.workspaceDir || undefined,
      ...(ev.nudgeBlocked ? { nudgeBlockedCode: ev.nudgeBlockedCode } : {}),
      at: nowIso,
    });

    return {
      ok: true,
      updated: Boolean(prev),
      ...(ev.nudgeBlocked ? { createSessionBlocked: true, nudgeBlockedCode: ev.nudgeBlockedCode, nudgeBlockedReason: ev.nudgeBlockedReason } : {}),
      item: formatWatchItemView(item, evaluateWatchItem(item, itemsMap, nowMs)),
    };
  }

  function markCompleted(body = {}) {
    const watchId = clean(body.watchId || body.id, 120);
    if (!watchId) return { ok: false, status: 400, error: "需要提供 watchId" };
    const item = itemsMap.get(watchId);
    if (!item) return { ok: false, status: 404, error: `未找到追踪项：${watchId}` };
    const nowMs = resolveNowMs(body.nowMs, nowFn);
    const nowIso = new Date(nowMs).toISOString();

    item.status = "done";
    item.state = "done";
    item.completedAt = nowIso;
    item.completedAtMs = nowMs;
    item.lastHeartbeatAt = nowIso;
    item.lastHeartbeatAtMs = nowMs;
    if (typeof body.summary === "string" && body.summary.trim()) {
      item.lastHeartbeatSummary = clean(body.summary, 300);
    }
    if (typeof body.source === "string" && body.source.trim()) {
      item.lastHeartbeatSource = clean(body.source, 80);
    }
    item.advisoryNotifiedAt = null;
    item.advisoryNotifiedAtMs = null;
    item.advisoryReason = "";
    item.rescueEscalatedAt = null;
    item.rescueEscalatedAtMs = null;
    item.rescueReason = "";
    item.updatedAt = nowIso;

    const unblockedDownstreams = propagateUpstreamCompletion(watchId, nowMs);
    saveState();
    syncScanTimer();
    emitEvent("watchdog.completed", {
      watchId: item.watchId,
      label: item.label,
      workspaceDir: item.workspaceDir || undefined,
      unblockedDownstreams,
      at: nowIso,
    });

    return {
      ok: true,
      item: formatWatchItemView(item, evaluateWatchItem(item, itemsMap, nowMs)),
      unblockedDownstreams,
    };
  }

  function recordHeartbeat(body = {}) {
    const watchId = clean(body.watchId || body.id, 120);
    if (!watchId) return { ok: false, status: 400, error: "需要提供 watchId" };
    const item = itemsMap.get(watchId);
    if (!item) return { ok: false, status: 404, error: `未找到追踪项：${watchId}` };

    if (body.done === true || String(body.status || "").toLowerCase() === "done") {
      return markCompleted({ ...body, watchId });
    }

    const nowMs = resolveNowMs(body.nowMs, nowFn);
    const nowIso = new Date(nowMs).toISOString();
    const hadAutoNudge = item.autoNudgeCount > 0;
    const hadEscalation = item.rescueEscalatedAtMs !== null;
    const recoveredFromStall = hadAutoNudge || hadEscalation;

    if (item.status !== "running") {
      item.status = "running";
      item.completedAt = null;
      item.completedAtMs = null;
    }

    item.lastHeartbeatAt = nowIso;
    item.lastHeartbeatAtMs = nowMs;
    if (typeof body.summary === "string" && body.summary.trim()) {
      item.lastHeartbeatSummary = clean(body.summary, 300);
    }
    item.lastHeartbeatSource = clean(body.source, 80) || "heartbeat";
    item.autoNudgeCount = 0;
    item.lastNudgeAt = null;
    item.lastNudgeAtMs = null;
    item.lastNudgeDeliveryId = "";
    item.lastNudgeDeliveryStatus = "";
    item.lastNudgeError = "";
    item.advisoryNotifiedAt = null;
    item.advisoryNotifiedAtMs = null;
    item.advisoryReason = "";
    item.rescueEscalatedAt = null;
    item.rescueEscalatedAtMs = null;
    item.rescueReason = "";
    item.updatedAt = nowIso;

    if (hadAutoNudge && !hadEscalation) {
      stats.autoRecoveredCount += 1;
    }

    const ev = evaluateWatchItem(item, itemsMap, nowMs);
    item.state = ev.state;
    saveState();
    syncScanTimer();

    if (recoveredFromStall) {
      emitEvent("watchdog.auto_recovered", {
        watchId: item.watchId,
        label: item.label,
        workspaceDir: item.workspaceDir || undefined,
        summary: item.lastHeartbeatSummary,
        source: item.lastHeartbeatSource,
        hadEscalation,
        at: nowIso,
      });
    }

    return {
      ok: true,
      recoveredFromStall,
      item: formatWatchItemView(item, ev),
    };
  }

  function recordHeartbeatIfTracked(watchId, info = {}) {
    const cleanId = clean(watchId, 120);
    if (!cleanId) return null;
    const item = itemsMap.get(cleanId);
    if (!item || item.status !== "running") return null;
    return recordHeartbeat({ watchId: cleanId, ...info });
  }

  function recordHeartbeatBySession(sessionId, info = {}) {
    const cleanSid = normalizeExistingSessionId(sessionId);
    if (!cleanSid) return [];
    const results = [];
    for (const item of itemsMap.values()) {
      if (item.status === "running" && item.targetSessionId === cleanSid) {
        results.push(recordHeartbeat({ watchId: item.watchId, ...info }));
      }
    }
    return results;
  }

  function markCompletedIfTracked(watchId, info = {}) {
    const cleanId = clean(watchId, 120);
    if (!cleanId) return null;
    const item = itemsMap.get(cleanId);
    if (!item || item.status !== "running") return null;
    return markCompleted({ watchId: cleanId, ...info });
  }

  function untrackItem(body = {}) {
    const watchId = clean(body.watchId || body.id, 120);
    if (!watchId) return { ok: false, status: 400, error: "需要提供 watchId" };
    const item = itemsMap.get(watchId);
    if (!item) return { ok: false, status: 404, error: `未找到追踪项：${watchId}` };
    const nowMs = resolveNowMs(body.nowMs, nowFn);
    const nowIso = new Date(nowMs).toISOString();
    const purge = body.purge === true;

    if (purge) {
      itemsMap.delete(watchId);
    } else {
      item.status = "cancelled";
      item.state = "cancelled";
      item.advisoryNotifiedAt = null;
      item.advisoryNotifiedAtMs = null;
      item.advisoryReason = "";
      item.rescueEscalatedAt = null;
      item.rescueEscalatedAtMs = null;
      item.rescueReason = "";
      item.updatedAt = nowIso;
    }

    saveState();
    syncScanTimer();
    emitEvent("watchdog.untracked", { watchId, purged: purge, at: nowIso });
    return {
      ok: true,
      watchId,
      purged: purge,
      status: purge ? "purged" : "cancelled",
    };
  }

  function getStatus(optsStatus = {}) {
    const nowMs = resolveNowMs(optsStatus.nowMs, nowFn);
    const filterWs = normWs(optsStatus.workspaceDir);
    const includeCompleted = optsStatus.includeCompleted !== false;

    const views = [];
    const needsHumanItems = [];
    const advisoryItems = [];
    const counts = {
      total: 0,
      running: 0,
      waitingUpstream: 0,
      active: 0,
      idleAdvisory: 0,
      needsHumanAttention: 0,
      stalledAutoNudged: 0,
      needsHumanRescue: 0,
      done: 0,
      cancelled: 0,
    };

    for (const item of itemsMap.values()) {
      if (filterWs && item.workspaceDir && normWs(item.workspaceDir) !== filterWs) continue;
      if (filterWs && !item.workspaceDir) continue;
      if (item.status === "running") {
        observeItemActivitySync(item, nowMs, { emitEvents: false, countStats: false });
      }
      const ev = evaluateWatchItem(item, itemsMap, nowMs);
      counts.total += 1;
      if (item.status === "running") counts.running += 1;
      if (ev.state === "waiting_upstream") counts.waitingUpstream += 1;
      else if (ev.state === "active") counts.active += 1;
      else if (ev.state === "idle_advisory") counts.idleAdvisory += 1;
      else if (ev.state === "needs_human_attention") counts.needsHumanAttention += 1;
      else if (ev.state === "stalled_auto_nudged") counts.stalledAutoNudged += 1;
      else if (ev.state === "needs_human_rescue") counts.needsHumanRescue += 1;
      else if (ev.state === "done") counts.done += 1;
      else if (ev.state === "cancelled") counts.cancelled += 1;

      const view = formatWatchItemView(item, ev);
      if (ev.state === "needs_human_rescue") {
        needsHumanItems.push(view);
      } else if (ev.state === "idle_advisory" || ev.state === "needs_human_attention") {
        advisoryItems.push(view);
      }
      if (includeCompleted || item.status === "running") {
        views.push(view);
      }
    }

    const STATE_ORDER = {
      needs_human_rescue: 0,
      needs_human_attention: 1,
      stalled_auto_nudged: 2,
      idle_advisory: 3,
      active: 4,
      waiting_upstream: 5,
      done: 6,
      cancelled: 7,
    };
    views.sort((a, b) => {
      const ra = STATE_ORDER[a.state] ?? 9;
      const rb = STATE_ORDER[b.state] ?? 9;
      if (ra !== rb) return ra - rb;
      return (b.idleSeconds || 0) - (a.idleSeconds || 0);
    });

    return {
      ok: true,
      mode: defaultAutoNudgeEnabled ? "explicit_existing_nudge" : DEFAULT_WATCHDOG_MODE,
      autoNudgeEnabled: defaultAutoNudgeEnabled,
      neverCreateSession: true,
      nowMs,
      checkedAt: new Date(nowMs).toISOString(),
      activeMonitorRunning: Boolean(scanTimer),
      counts,
      stats: { ...stats },
      idleAdvisoryCount: counts.idleAdvisory,
      needsHumanAttentionCount: counts.needsHumanAttention,
      advisoryItems,
      needsHumanCount: needsHumanItems.length,
      humanAttentionRequired: needsHumanItems.length > 0,
      needsHumanItems,
      items: views,
    };
  }

  async function scanAll(scanOpts = {}) {
    if (scanning) {
      return { ok: true, skipped: true, reason: "scan_in_progress", status: getStatus(scanOpts) };
    }
    scanning = true;
    const nowMs = resolveNowMs(scanOpts.nowMs, nowFn);
    const nowIso = new Date(nowMs).toISOString();
    const dryRun = scanOpts.dryRun === true;
    const filterWs = normWs(scanOpts.workspaceDir);
    const actions = [];
    let dirty = false;

    try {
      for (const item of itemsMap.values()) {
        if (item.status !== "running") continue;
        if (filterWs && (!item.workspaceDir || normWs(item.workspaceDir) !== filterWs)) continue;

        // Passively observe real workspace/external activity before evaluating stall thresholds
        const observedNewActivity = await observeItemActivityAsync(item, nowMs, {
          emitEvents: !dryRun,
          countStats: !dryRun,
        });
        if (observedNewActivity) dirty = true;

        let ev = evaluateWatchItem(item, itemsMap, nowMs);

        // Lock in upstreamReadyAt when all upstreams are done
        if (item.upstreamIds.length > 0 && ev.pendingUpstreamIds.length === 0 && item.upstreamReadyAtMs === null) {
          item.upstreamReadyAtMs = ev.effectiveUpReadyMs || nowMs;
          item.upstreamReadyAt = new Date(item.upstreamReadyAtMs).toISOString();
          dirty = true;
          ev = evaluateWatchItem(item, itemsMap, nowMs);
        }

        // Read-only advisory branch: passive mode OR physically blocked create-session request
        if (ev.state === "idle_advisory" || ev.state === "needs_human_attention") {
          const isBlocked = ev.state === "needs_human_attention";
          if (ev.shouldEmitAdvisoryNow) {
            if (dryRun) {
              actions.push({
                watchId: item.watchId,
                label: item.label,
                action: isBlocked ? "would_block_and_advise" : "would_idle_advisory",
                state: ev.state,
                ...(ev.nudgeBlockedCode ? { blockedCode: ev.nudgeBlockedCode } : {}),
                reason: ev.advisoryReason,
                idleSeconds: ev.idleSeconds,
              });
              continue;
            }
            item.advisoryNotifiedAt = nowIso;
            item.advisoryNotifiedAtMs = nowMs;
            item.advisoryReason = ev.advisoryReason;
            item.state = ev.state;
            item.updatedAt = nowIso;
            dirty = true;
            if (isBlocked) {
              item.nudgeBlockedCode = ev.nudgeBlockedCode;
              item.nudgeBlockedReason = ev.nudgeBlockedReason;
            }
            actions.push({
              watchId: item.watchId,
              label: item.label,
              action: isBlocked ? "blocked_create_session_advisory" : "idle_advisory",
              state: ev.state,
              ...(ev.nudgeBlockedCode ? { blockedCode: ev.nudgeBlockedCode } : {}),
              reason: ev.advisoryReason,
              idleSeconds: ev.idleSeconds,
            });
            emitEvent(isBlocked ? "watchdog.needs_human_attention" : "watchdog.idle_advisory", {
              watchId: item.watchId,
              label: item.label,
              mode: ev.mode,
              state: ev.state,
              workspaceDir: item.workspaceDir || undefined,
              targetHostId: item.targetHostId || undefined,
              targetSessionId: item.targetSessionId || undefined,
              lastActivityAt: ev.lastActivityAt,
              activitySource: ev.activitySource,
              idleSeconds: ev.idleSeconds,
              ...(ev.nudgeBlockedCode ? { blockedCode: ev.nudgeBlockedCode } : {}),
              reason: ev.advisoryReason,
              at: nowIso,
            });
          } else if (item.state !== ev.state) {
            item.state = ev.state;
            item.advisoryReason = ev.advisoryReason;
            dirty = true;
          }
          continue;
        }

        if (ev.canAutoNudgeNow) {
          const nextAttempt = item.autoNudgeCount + 1;
          const prompt = item.nudgePrompt || buildDefaultNudgePrompt(item, ev, nextAttempt);

          if (dryRun) {
            actions.push({
              watchId: item.watchId,
              label: item.label,
              action: "would_auto_nudge",
              attempt: nextAttempt,
              maxAutoNudges: item.maxAutoNudges,
              idleSeconds: ev.idleSeconds,
              targetSessionId: item.targetSessionId,
              mode: "existing",
            });
            continue;
          }

          const sendRes = await dispatchExistingSessionNudge(item, ev, prompt, nextAttempt, nowMs);

          // Physically blocked (e.g., host does not support existing-session targeting):
          // NEVER fall back to session creation; convert cleanly to read-only needs_human_attention.
          if (sendRes.blocked) {
            if (sendRes.code === "host_unsupported_existing_session") {
              item.hostSupportsExisting = false;
            }
            item.nudgeBlockedCode = sendRes.code;
            item.nudgeBlockedReason = sendRes.error;
            item.advisoryNotifiedAt = nowIso;
            item.advisoryNotifiedAtMs = nowMs;
            item.advisoryReason = `${sendRes.error}（已静置 ${ev.idleSeconds} 秒，未发送或新建任何会话）`;
            item.state = "needs_human_attention";
            item.updatedAt = nowIso;
            stats.totalBlockedCreateAttempts += 1;
            dirty = true;
            actions.push({
              watchId: item.watchId,
              label: item.label,
              action: "blocked_create_session_advisory",
              state: "needs_human_attention",
              blockedCode: sendRes.code,
              reason: item.advisoryReason,
              idleSeconds: ev.idleSeconds,
            });
            emitEvent("watchdog.needs_human_attention", {
              watchId: item.watchId,
              label: item.label,
              mode: DEFAULT_WATCHDOG_MODE,
              state: "needs_human_attention",
              workspaceDir: item.workspaceDir || undefined,
              targetHostId: item.targetHostId || undefined,
              targetSessionId: item.targetSessionId || undefined,
              lastActivityAt: ev.lastActivityAt,
              activitySource: ev.activitySource,
              idleSeconds: ev.idleSeconds,
              blockedCode: sendRes.code,
              reason: item.advisoryReason,
              at: nowIso,
            });
            continue;
          }

          item.autoNudgeCount = nextAttempt;
          item.lastNudgeAt = nowIso;
          item.lastNudgeAtMs = nowMs;
          item.updatedAt = nowIso;
          dirty = true;

          if (sendRes.ok) {
            item.lastNudgeDeliveryId = sendRes.deliveryId || "";
            item.lastNudgeDeliveryStatus = sendRes.deliveryStatus || "sent";
            item.lastNudgeError = "";
            item.state = "stalled_auto_nudged";
            stats.totalAutoNudges += 1;
            actions.push({
              watchId: item.watchId,
              label: item.label,
              action: "auto_nudged",
              attempt: nextAttempt,
              maxAutoNudges: item.maxAutoNudges,
              idleSeconds: ev.idleSeconds,
              deliveryStatus: item.lastNudgeDeliveryStatus,
              ...(item.lastNudgeDeliveryId ? { deliveryId: item.lastNudgeDeliveryId } : {}),
            });
            emitEvent("watchdog.auto_nudged", {
              watchId: item.watchId,
              label: item.label,
              workspaceDir: item.workspaceDir || undefined,
              targetHostId: item.targetHostId || undefined,
              targetSessionId: item.targetSessionId || undefined,
              attempt: nextAttempt,
              maxAutoNudges: item.maxAutoNudges,
              idleSeconds: ev.idleSeconds,
              completedUpstreamIds: ev.completedUpstreamIds,
              deliveryStatus: item.lastNudgeDeliveryStatus,
              at: nowIso,
            });
          } else {
            const nudgeErr = sendRes.error || "目标宿主离线或叫醒失败";
            item.lastNudgeError = nudgeErr;
            item.rescueEscalatedAt = nowIso;
            item.rescueEscalatedAtMs = nowMs;
            item.rescueReason = `静默自动叫醒失败（${nudgeErr}），已静置 ${ev.idleSeconds} 秒，无法自动自愈`;
            item.state = "needs_human_rescue";
            stats.totalHumanRescues += 1;
            actions.push({
              watchId: item.watchId,
              label: item.label,
              action: "escalated_human_rescue",
              reason: item.rescueReason,
              error: nudgeErr,
              attempt: nextAttempt,
              idleSeconds: ev.idleSeconds,
            });
            emitEvent("watchdog.needs_human_rescue", {
              watchId: item.watchId,
              label: item.label,
              workspaceDir: item.workspaceDir || undefined,
              targetHostId: item.targetHostId || undefined,
              targetSessionId: item.targetSessionId || undefined,
              idleSeconds: ev.idleSeconds,
              completedUpstreamIds: ev.completedUpstreamIds,
              autoNudgeCount: item.autoNudgeCount,
              maxAutoNudges: item.maxAutoNudges,
              lastNudgeError: nudgeErr,
              rescueReason: item.rescueReason,
              at: nowIso,
            });
          }
          continue;
        }

        if (ev.shouldEscalateHumanNow) {
          const reason = item.maxAutoNudges === 0
            ? `已静置 ${ev.idleSeconds} 秒（未开启自动叫醒），需人工接手`
            : `已静默自动叫醒 ${item.autoNudgeCount}/${item.maxAutoNudges} 次且持续静置 ${ev.idleSeconds} 秒仍无新真实心跳，需人工接手`;

          if (dryRun) {
            actions.push({
              watchId: item.watchId,
              label: item.label,
              action: "would_escalate_human_rescue",
              reason,
              idleSeconds: ev.idleSeconds,
              autoNudgeCount: item.autoNudgeCount,
            });
            continue;
          }

          item.rescueEscalatedAt = nowIso;
          item.rescueEscalatedAtMs = nowMs;
          item.rescueReason = reason;
          item.state = "needs_human_rescue";
          item.updatedAt = nowIso;
          stats.totalHumanRescues += 1;
          dirty = true;
          actions.push({
            watchId: item.watchId,
            label: item.label,
            action: "escalated_human_rescue",
            reason,
            idleSeconds: ev.idleSeconds,
            autoNudgeCount: item.autoNudgeCount,
            maxAutoNudges: item.maxAutoNudges,
          });
          emitEvent("watchdog.needs_human_rescue", {
            watchId: item.watchId,
            label: item.label,
            workspaceDir: item.workspaceDir || undefined,
            targetHostId: item.targetHostId || undefined,
            targetSessionId: item.targetSessionId || undefined,
            idleSeconds: ev.idleSeconds,
            completedUpstreamIds: ev.completedUpstreamIds,
            autoNudgeCount: item.autoNudgeCount,
            maxAutoNudges: item.maxAutoNudges,
            ...(item.lastNudgeError ? { lastNudgeError: item.lastNudgeError } : {}),
            rescueReason: reason,
            at: nowIso,
          });
          continue;
        }

        if (item.state !== ev.state) {
          item.state = ev.state;
          dirty = true;
        }
      }

      if (!dryRun) {
        stats.lastScanAt = nowIso;
        if (dirty || existsSync(storePath)) {
          saveState();
        }
      }
      syncScanTimer();
      return {
        ok: true,
        mode: defaultAutoNudgeEnabled ? "explicit_existing_nudge" : DEFAULT_WATCHDOG_MODE,
        neverCreateSession: true,
        scannedAt: nowIso,
        nowMs,
        dryRun,
        actionCount: actions.length,
        actions,
        status: getStatus({ workspaceDir: scanOpts.workspaceDir, nowMs }),
      };
    } finally {
      scanning = false;
    }
  }

  // Only start timer on boot if restored state has active running items
  syncScanTimer();

  const reg = (path, method, fn) => webServer.register({
    kind: "exact",
    path,
    auth: "anonymous",
    handler: async (req, res) => {
      const gate = checkAccess(req);
      if (!gate.ok) { sendJson(res, gate.status || 403, { ok: false, error: gate.error }); return; }
      if ((req.method || "GET").toUpperCase() !== method) {
        res.setHeader?.("allow", method);
        sendJson(res, 405, { ok: false, error: `仅支持 ${method}` });
        return;
      }
      await fn(req, res);
    },
  });

  const disposers = [
    reg("/api/exoskeleton/watchdog/status", "GET", (req, res) => {
      const sp = new URL(req.url || "/", "http://127.0.0.1").searchParams;
      const ws = sp.get("workspaceDir") || "";
      const includeCompleted = sp.get("includeCompleted") !== "false";
      const rawNow = sp.get("nowMs");
      sendJson(res, 200, getStatus({
        workspaceDir: ws,
        includeCompleted,
        ...(rawNow ? { nowMs: rawNow } : {}),
      }));
    }),
    reg("/api/exoskeleton/watchdog/track", "POST", async (req, res) => {
      let body;
      try { body = await readJsonBody(req); } catch (err) { sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) }); return; }
      const r = trackItem(body);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
    reg("/api/exoskeleton/watchdog/heartbeat", "POST", async (req, res) => {
      let body;
      try { body = await readJsonBody(req); } catch (err) { sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) }); return; }
      const r = recordHeartbeat(body);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
    reg("/api/exoskeleton/watchdog/scan", "POST", async (req, res) => {
      let body;
      try { body = await readJsonBody(req); } catch (err) { sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) }); return; }
      const r = await scanAll(body);
      sendJson(res, 200, r);
    }),
    reg("/api/exoskeleton/watchdog/untrack", "POST", async (req, res) => {
      let body;
      try { body = await readJsonBody(req); } catch (err) { sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) }); return; }
      const r = untrackItem(body);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
  ];

  return {
    trackItem,
    recordHeartbeat,
    recordHeartbeatIfTracked,
    recordHeartbeatBySession,
    markCompleted,
    markCompletedIfTracked,
    untrackItem,
    scanAll,
    getStatus,
    hasActiveTimer: () => Boolean(scanTimer),
    dispose() {
      disposed = true;
      if (scanTimer) {
        clearInterval(scanTimer);
        scanTimer = null;
      }
      while (disposers.length) {
        try { disposers.pop()?.(); } catch { /* ignore */ }
      }
    },
  };
}
