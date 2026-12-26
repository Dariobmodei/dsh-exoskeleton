/**
 * Independent multi-reviewer comparison (anti-same-model-echo) & human hand-edit overwrite guard
 * (`daemon/review-and-guard.mjs`) implementing v0.3 Sections 04, 06, 13, 15.
 * Pure Node ESM, zero external dependencies.
 */
import { createHash } from "node:crypto";
import { createGuardedWriter } from "./guarded-write.mjs";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { atomicWriteJson, readJsonSafe as readJsonSafeRaw } from "../core/shared-fs.mjs";
import { isPathWithin, normalizeWorkspaceKey } from "../core/shared-text-ws.mjs";
import {
  applyReviewCompareResolution,
  buildBlindReviewPrompt,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  dispatchBlindReview,
  evaluateReviewCompare,
  isReviewComparePending,
  parseReviewerResponse,
  VALID_REVIEW_RESOLUTION_CHOICES,
} from "./review-dispatch.mjs";

export {
  applyReviewCompareResolution,
  buildBlindReviewPrompt,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  dispatchBlindReview,
  evaluateReviewCompare,
  isReviewComparePending,
  parseReviewerResponse,
  VALID_REVIEW_RESOLUTION_CHOICES,
};

const clean = (v, max = 320) => {
  const s = typeof v === "string" ? v.trim() : "";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const normKey = (p) => normalizeWorkspaceKey(resolve(String(p || "")));
const isInsideWs = (wsRoot, targetAbs) => isPathWithin(resolve(String(wsRoot || "")), resolve(String(targetAbs || "")));

const readJsonSafe = (filePath, fallback) => {
  const parsed = readJsonSafeRaw(filePath, null);
  return parsed && typeof parsed === "object" ? parsed : fallback;
};

const VALID_METRIC_TONES = new Set(["neutral", "ok", "warn", "bad", "info"]);

function normalizeFlexibleMetrics(rawMetrics) {
  if (Array.isArray(rawMetrics)) return rawMetrics;
  if (!rawMetrics || typeof rawMetrics !== "object") return undefined;
  const out = [];
  for (const [rawKey, rawVal] of Object.entries(rawMetrics)) {
    const label = clean(rawKey, 60);
    if (!label) continue;
    if (rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)) {
      const valText = clean(rawVal.value !== undefined ? String(rawVal.value) : String(rawVal.text ?? ""), 120);
      if (!valText) continue;
      const rawTone = clean(rawVal.tone || rawVal.status, 20).toLowerCase();
      out.push({ label, value: valText, tone: VALID_METRIC_TONES.has(rawTone) ? rawTone : "neutral" });
    } else if (rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== "") {
      out.push({ label, value: clean(String(rawVal), 120), tone: "neutral" });
    }
    if (out.length >= 12) break;
  }
  return out;
}

function buildStandardPreviewUrl(workspaceDir, versionId) {
  const vid = clean(versionId, 80);
  if (!vid) return "";
  const qs = new URLSearchParams();
  const ws = clean(workspaceDir, 400);
  if (ws) qs.set("workspaceDir", ws);
  qs.set("versionId", vid);
  return `/api/workbench-v2/preview?${qs.toString()}`;
}

function normalizeRecordPreviewUrl(url, workspaceDir, versionId) {
  const vid = clean(versionId, 80);
  const s = clean(typeof url === "string" ? url : "", 500);
  if (vid && (!s || s.includes("/preview/content"))) {
    return buildStandardPreviewUrl(workspaceDir, vid);
  }
  return s;
}

function normalizeCompareInputBody(body = {}) {
  if (!body || typeof body !== "object") return body;
  const mapItem = (item) => {
    if (!item || typeof item !== "object") return item;
    const normalizedMetrics = normalizeFlexibleMetrics(item.metrics);
    const rawUrl = clean(typeof item.previewUrl === "string" ? item.previewUrl : "", 500);
    const stripBadPreviewUrl = Boolean(rawUrl && rawUrl.includes("/preview/content"));
    return {
      ...item,
      ...(normalizedMetrics !== undefined ? { metrics: normalizedMetrics } : {}),
      ...(stripBadPreviewUrl ? { previewUrl: "" } : {}),
    };
  };
  const topMetrics = normalizeFlexibleMetrics(body.metrics);
  return {
    ...body,
    ...(topMetrics !== undefined ? { metrics: topMetrics } : {}),
    ...(Array.isArray(body.reviews) ? { reviews: body.reviews.map(mapItem) } : {}),
    ...(Array.isArray(body.opinions) ? { opinions: body.opinions.map(mapItem) } : {}),
  };
}

function finalizeComparePreviewUrls(record) {
  if (!record || typeof record !== "object") return record;
  const ws = clean(record.workspaceDir, 400);
  const patchEntry = (entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const nextUrl = normalizeRecordPreviewUrl(entry.previewUrl, ws, entry.previewVersionId);
    if (nextUrl && nextUrl !== entry.previewUrl) {
      return { ...entry, previewUrl: nextUrl };
    }
    return entry;
  };
  const sourceRaw = Array.isArray(record.reviews) && record.reviews.length > 0
    ? record.reviews
    : (Array.isArray(record.opinions) ? record.opinions : []);
  const reviews = sourceRaw.map(patchEntry);
  const conflicts = Array.isArray(record.conflicts)
    ? record.conflicts.map((c) => (c && Array.isArray(c.positions) ? { ...c, positions: c.positions.map(patchEntry) } : c))
    : record.conflicts;
  const agreements = Array.isArray(record.agreements)
    ? record.agreements.map((a) => (a && Array.isArray(a.supportedBy) ? { ...a, supportedBy: a.supportedBy.map(patchEntry) } : a))
    : record.agreements;
  const previewBindings = reviews
    .filter((op) => op && (op.previewVersionId || op.previewUrl))
    .map((op) => ({
      reviewerId: op.reviewerId,
      model: op.model,
      sourceHostId: op.sourceHostId || op.hostId,
      sourceSessionId: op.sourceSessionId || op.sessionId || "",
      previewVersionId: op.previewVersionId || "",
      previewUrl: op.previewUrl || "",
    }));
  const { opinions: _dropDuplicateOpinions, ...rest } = record;
  return {
    ...rest,
    reviews,
    conflicts,
    agreements,
    previewBindings,
    hasSideBySidePreview: previewBindings.length >= 2,
  };
}

function hashFileInfo(absPath) {
  if (!existsSync(absPath) || !statSync(absPath).isFile()) return null;
  const buf = readFileSync(absPath);
  const st = statSync(absPath);
  return {
    sha256: createHash("sha256").update(buf).digest("hex"),
    bytes: buf.byteLength,
    mtimeMs: Math.round(st.mtimeMs),
  };
}

export function mountReviewAndGuardRoutes(webServer, opts = {}) {
  if (!webServer || typeof webServer.register !== "function") {
    throw new TypeError("mountReviewAndGuardRoutes requires WebServer.register()");
  }
  const exoHome = typeof opts.exoHome === "string" && opts.exoHome.trim() ? resolve(opts.exoHome.trim()) : process.cwd();
  const comparePath = join(exoHome, "tape", "review-compares.json");
  const guardPath = join(exoHome, "tape", "artifact-guards.json");
  const checkAccess = typeof opts.checkAccess === "function" ? opts.checkAccess : () => ({ ok: true, status: 200, error: "" });
  const emitEvent = typeof opts.emitEvent === "function" ? opts.emitEvent : () => {};
  const onReviewResolved = typeof opts.onReviewResolved === "function" ? opts.onReviewResolved : null;
  const dispatchToHost = typeof opts.dispatchToHost === "function" ? opts.dispatchToHost : undefined;
  const invokeOrgan = typeof opts.invokeOrgan === "function" ? opts.invokeOrgan : undefined;
  const listAllSessions = typeof opts.listAllSessions === "function" ? opts.listAllSessions : undefined;
  const getConnectedShells = typeof opts.getConnectedShells === "function" ? opts.getConnectedShells : undefined;
  const getHotOrganIds = typeof opts.getHotOrganIds === "function" ? opts.getHotOrganIds : undefined;
  const listExtensions = typeof opts.listExtensions === "function" ? opts.listExtensions : undefined;
  const getWorkspacePreviews = typeof opts.getWorkspacePreviews === "function" ? opts.getWorkspacePreviews : null;
  const { readJsonBody, sendJson } = opts;

  const loadComparesFromDisk = () => {
    const raw = readJsonSafe(comparePath, {});
    return Array.isArray(raw.items) ? raw.items : [];
  };
  let compares = loadComparesFromDisk();
  let guards = readJsonSafe(guardPath, { artifacts: {} }).artifacts || {};

  const saveCompares = () => {
    if (compares.length > 80) compares = compares.slice(-80);
    atomicWriteJson(comparePath, { schemaVersion: 1, updatedAt: new Date().toISOString(), items: compares });
  };
  const saveGuards = () => {
    atomicWriteJson(guardPath, { schemaVersion: 1, updatedAt: new Date().toISOString(), artifacts: guards });
  };

  function enrichWithWorkspacePreviews(body = {}) {
    if (!body || typeof body !== "object") return body;
    if (Array.isArray(body.availablePreviews) && body.availablePreviews.length > 0) return body;
    const ws = clean(body.workspaceDir, 400);
    if (!ws || !getWorkspacePreviews) return body;
    try {
      const previews = getWorkspacePreviews(ws);
      if (Array.isArray(previews) && previews.length > 0) {
        return { ...body, availablePreviews: previews };
      }
    } catch { /* non-fatal preview lookup */ }
    return body;
  }

  function recordReviewCompare(body = {}) {
    const prepared = normalizeCompareInputBody(enrichWithWorkspacePreviews(body));
    const evaluated = evaluateReviewCompare(prepared);
    if (!evaluated.ok) return evaluated;
    const record = finalizeComparePreviewUrls(evaluated.compare);
    compares.push(record);
    saveCompares();
    emitEvent("review.compared", record);
    return { ok: true, compare: record };
  }

  async function runBlindReviewDispatch(body = {}) {
    const result = await dispatchBlindReview(normalizeCompareInputBody(enrichWithWorkspacePreviews(body)), {
      dispatchToHost,
      invokeOrgan,
      listAllSessions,
      getConnectedShells,
      getHotOrganIds,
      listExtensions,
      recordReviewCompare,
    });
    if (result.ok && result.dryRun !== true) {
      emitEvent("review.dispatched", {
        reviewId: result.reviewId,
        compareId: result.compareId,
        topic: result.compare?.topic || "",
        workspaceDir: result.compare?.workspaceDir || "",
        needsHumanDecision: result.needsHumanDecision,
        independentMultiModel: result.independentMultiModel,
        sameModelMultiPass: result.sameModelMultiPass,
        completedCount: result.dispatch?.completedCount || 0,
        incompleteCount: result.dispatch?.incompleteCount || 0,
        at: new Date().toISOString(),
      });
    }
    return result;
  }

  function listCompares(workspaceDir = "") {
    const wsKey = workspaceDir ? normKey(workspaceDir) : "";
    const items = compares
      .filter((c) => !wsKey || !c.workspaceDir || normKey(c.workspaceDir) === wsKey)
      .slice(-20)
      .reverse()
      .map((c) => finalizeComparePreviewUrls(c));
    return { ok: true, count: items.length, items };
  }

  function resolveReviewCompare(input = {}) {
    const compareId = clean(input.compareId || input.id, 120);
    if (!compareId) return { ok: false, status: 400, error: "请提供复核记录编号 compareId" };

    let idx = compares.findIndex((c) => c && c.compareId === compareId);
    if (idx < 0) {
      const diskItems = loadComparesFromDisk();
      const diskIdx = diskItems.findIndex((c) => c && c.compareId === compareId);
      if (diskIdx >= 0) {
        compares = diskItems;
        idx = diskIdx;
      }
    }
    if (idx < 0) {
      return { ok: false, status: 404, reason: "compare_not_found", error: `未找到指定的复核记录：${compareId}` };
    }

    const existing = compares[idx];
    const reqWs = clean(input.workspaceDir, 400);
    if (reqWs && existing.workspaceDir && normKey(existing.workspaceDir) !== normKey(reqWs)) {
      return {
        ok: false,
        status: 409,
        reason: "workspace_mismatch",
        error: "该复核记录属于其他工作区，请切回对应项目后再定案",
      };
    }

    const applied = applyReviewCompareResolution(existing, {
      choice: input.choice,
      note: input.note,
      actor: input.actor,
      resolvedAt: input.resolvedAt,
    });
    if (!applied.ok) return applied;

    const alreadyResolved = !isReviewComparePending(existing);
    compares[idx] = applied.compare;
    saveCompares();

    const effectiveWs = existing.workspaceDir || reqWs || "";
    const pendingCount = listCompares(effectiveWs).items.filter((c) => isReviewComparePending(c)).length;

    emitEvent("review.resolved", {
      compareId,
      topic: applied.compare.topic || "",
      workspaceDir: effectiveWs,
      choice: applied.resolution.choice,
      note: applied.resolution.note,
      resolvedAt: applied.resolution.resolvedAt,
      pendingCount,
    });
    if (onReviewResolved) {
      try {
        onReviewResolved(applied.compare, applied.resolution, reqWs);
      } catch { /* non-fatal timeline callback */ }
    }

    return {
      ok: true,
      compareId,
      alreadyResolved,
      pendingCount,
      resolution: applied.resolution,
      compare: applied.compare,
    };
  }

  function trackArtifact(body = {}) {
    const ws = clean(body.workspaceDir, 400);
    const filePathRaw = clean(body.filePath, 400);
    if (!ws || !filePathRaw) return { ok: false, status: 400, error: "需要提供 workspaceDir 与 filePath" };
    const abs = resolve(ws, filePathRaw);
    if (!isInsideWs(ws, abs)) return { ok: false, status: 403, error: "目标文件越出工作区边界" };
    const info = hashFileInfo(abs);
    if (!info) return { ok: false, status: 404, error: `文件不存在：${filePathRaw}` };

    const key = normKey(abs);
    const rel = relative(resolve(ws), abs).replace(/\\/g, "/");
    const prev = guards[key];
    const changed = Boolean(prev && prev.currentSha256 !== info.sha256);
    const nextVersionNum = prev ? (changed ? prev.versionNum + 1 : prev.versionNum) : 1;
    const versionId = `v${nextVersionNum}`;
    const actor = clean(body.actor, 60) || "agent";
    const nowIso = new Date().toISOString();

    const entry = {
      key,
      workspaceDir: resolve(ws),
      relPath: rel,
      label: clean(body.label, 120) || prev?.label || rel,
      versionNum: nextVersionNum,
      currentVersionId: versionId,
      currentSha256: info.sha256,
      bytes: info.bytes,
      mtimeMs: info.mtimeMs,
      lastAuthor: actor,
      updatedAt: nowIso,
      history: [
        ...(Array.isArray(prev?.history) ? prev.history : []),
        ...(!prev || changed ? [{ versionId, sha256: info.sha256, bytes: info.bytes, author: actor, at: nowIso }] : []),
      ].slice(-20),
    };
    guards[key] = entry;
    saveGuards();
    return { ok: true, tracked: true, changed, artifact: entry };
  }

  function checkArtifactGuard(body = {}) {
    const ws = clean(body.workspaceDir, 400);
    const filePathRaw = clean(body.filePath, 400);
    if (!ws || !filePathRaw) return { ok: false, status: 400, error: "需要提供 workspaceDir 与 filePath" };
    const abs = resolve(ws, filePathRaw);
    if (!isInsideWs(ws, abs)) return { ok: false, status: 403, error: "目标文件越出工作区边界" };
    const info = hashFileInfo(abs);
    if (!info) return { ok: false, status: 404, error: `文件不存在：${filePathRaw}` };

    const key = normKey(abs);
    const rel = relative(resolve(ws), abs).replace(/\\/g, "/");
    const prev = guards[key];
    const expectedVersion = clean(body.expectedVersion, 40);
    const expectedSha = clean(body.expectedSha256, 80);

    let humanModified = false;
    let latestVersionId = prev?.currentVersionId || "v1";
    if (prev && prev.currentSha256 !== info.sha256) {
      humanModified = true;
      const nowIso = new Date().toISOString();
      prev.versionNum += 1;
      latestVersionId = `v${prev.versionNum}`;
      prev.currentVersionId = latestVersionId;
      prev.currentSha256 = info.sha256;
      prev.bytes = info.bytes;
      prev.mtimeMs = info.mtimeMs;
      prev.lastAuthor = "human_hand_edit";
      prev.updatedAt = nowIso;
      prev.history = [...(prev.history || []), { versionId: latestVersionId, sha256: info.sha256, bytes: info.bytes, author: "human_hand_edit", at: nowIso }].slice(-20);
      guards[key] = prev;
      saveGuards();
      emitEvent("artifact.human_modified", { workspaceDir: resolve(ws), relPath: rel, versionId: latestVersionId, sha256: info.sha256, at: nowIso });
    }

    const staleByVersion = Boolean(expectedVersion && expectedVersion !== latestVersionId);
    const staleBySha = Boolean(expectedSha && expectedSha !== info.sha256);
    const noBaseline = !prev && !expectedSha;
    const overwriteBlocked = noBaseline || humanModified || staleByVersion || staleBySha;

    return {
      ok: true,
      relPath: rel,
      tracked: !!prev,
      humanModified,
      overwriteBlocked,
      currentVersionId: latestVersionId,
      currentSha256: info.sha256,
      ...(expectedVersion ? { expectedVersion } : {}),
      lastAuthor: prev?.lastAuthor || "unknown",
      message: noBaseline
        ? `文件「${rel}」尚未登记，没有可核对的基线。先回读并用 artifact_track 登记，或提供已核对的 expectedSha256。`
        : overwriteBlocked
          ? `文件「${rel}」内容已变化或版本不符。请停止覆盖，回读当前文件并核对 ${latestVersionId}。本检查不会锁定文件。`
          : `文件「${rel}」在检查时与核对依据一致。保存普通文本时请用 artifact_write 再次核对。`,
    };
  }

  const writeArtifact = createGuardedWriter({
    home:exoHome, allowed:opts.allowArtifactWrite, track:trackArtifact, check:checkArtifactGuard,
    baseline:file => guards[normKey(file)], emit:emitEvent,
  });

  const reg = (path, methods, fn) => {
    const allowed = new Set((Array.isArray(methods) ? methods : [methods]).map((m) => String(m).toUpperCase()));
    return webServer.register({
      kind: "exact",
      path,
      auth: "anonymous",
      handler: async (req, res) => {
        const gate = checkAccess(req);
        if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.error }); return; }
        const method = (req.method || "GET").toUpperCase();
        if (!allowed.has(method)) {
          res.setHeader?.("allow", [...allowed].join(", "));
          sendJson(res, 405, { ok: false, error: `仅支持 ${[...allowed].join(" / ")}` });
          return;
        }
        await fn(req, res, method);
      },
    });
  };

  const disposers = [
    reg("/api/exoskeleton/review/compare", ["GET", "POST"], async (req, res, method) => {
      if (method === "GET") {
        const ws = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("workspaceDir") || "";
        sendJson(res, 200, listCompares(ws));
        return;
      }
      let body; try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
      const r = recordReviewCompare(body);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
    reg("/api/exoskeleton/review/dispatch", "POST", async (req, res) => {
      let body; try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
      const r = await runBlindReviewDispatch(body);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
    webServer.register({
      kind: "prefix",
      path: "/api/exoskeleton/review-compares/",
      auth: "anonymous",
      handler: async (req, res) => {
        const gate = checkAccess(req);
        if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.error }); return; }
        let pathname = "/";
        try { pathname = new URL(req.url || "/", "http://127.0.0.1").pathname; } catch { pathname = "/"; }
        const prefix = "/api/exoskeleton/review-compares/";
        const rest = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : "";
        const match = /^([^/]+)\/resolve\/?$/.exec(rest);
        if (!match) {
          sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
          return;
        }
        const method = (req.method || "GET").toUpperCase();
        if (method !== "POST") {
          res.setHeader?.("allow", "POST");
          sendJson(res, 405, { ok: false, error: "仅支持 POST" });
          return;
        }
        let compareId = "";
        try {
          compareId = decodeURIComponent(match[1]).trim();
        } catch {
          sendJson(res, 400, { ok: false, error: "复核记录编号格式不合法" });
          return;
        }
        let body;
        try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
        const r = resolveReviewCompare({ ...(body && typeof body === "object" ? body : {}), compareId });
        sendJson(res, r.ok ? 200 : (r.status || 400), r);
      },
    }),
    reg("/api/exoskeleton/artifact/track", "POST", async (req, res) => {
      let body; try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
      const r = trackArtifact(body);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
    reg("/api/exoskeleton/artifact/check", "POST", async (req, res) => {
      let body; try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
      const r = checkArtifactGuard(body);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
    reg("/api/exoskeleton/artifact/write", "POST", async (req, res) => {
      const h = req.headers || {};
      if (!/^application\/json(?:\s*;|$)/i.test(h["content-type"] || "") ||
          (h["sec-fetch-site"] && h["sec-fetch-site"] !== "same-origin")) {
        sendJson(res,403,{ok:false,written:false,error:"请用本机外骨骼工具保存。"});return;
      }
      let body;
      try { body = await readJsonBody(req); } catch { sendJson(res,400,{ok:false,written:false,error:"保存参数未读完整。"});return; }
      const r = writeArtifact(body,"local-agent");
      sendJson(res,r.ok ? 200 : (r.status || 400),r);
    }),
  ];

  return {
    recordReviewCompare,
    resolveReviewCompare,
    listCompares,
    dispatchBlindReview: runBlindReviewDispatch,
    trackArtifact,
    checkArtifactGuard,
    writeArtifact,
    dispose() { while (disposers.length) { try { disposers.pop()?.(); } catch {} } },
  };
}
