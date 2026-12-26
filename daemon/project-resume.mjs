/**
 * Project Context Resume ("我们回到外骨骼"), On-Demand Workspaces Status Overview,
 * and Non-Destructive Question Snooze ("稍后再看", never alters priority or resolves)
 * (`daemon/project-resume.mjs`).
 * Pure Node ESM, zero external dependencies.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWriteJson, readJsonSafe as readJsonSafeRaw } from "../core/shared-fs.mjs";
import { normalizeWorkspaceKey } from "../core/shared-text-ws.mjs";
import { isReviewComparePending } from "./review-dispatch.mjs";
import { filterHumanVisibleWorkspaces, resolveHumanProjectName } from "./workspace-display.mjs";

const clean = (v, max = 300) => {
  const s = typeof v === "string" ? v.trim() : "";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const normWs = (p) => {
  const s = typeof p === "string" ? p.trim() : "";
  return s ? normalizeWorkspaceKey(resolve(s)) : "";
};

const readJsonSafe = (filePath, fallback) => {
  const parsed = readJsonSafeRaw(filePath, null);
  return parsed && typeof parsed === "object" ? parsed : fallback;
};

export function mountProjectResumeRoutes(webServer, opts = {}) {
  if (!webServer || typeof webServer.register !== "function") {
    throw new TypeError("mountProjectResumeRoutes requires WebServer.register()");
  }
  const exoHome = typeof opts.exoHome === "string" && opts.exoHome.trim() ? resolve(opts.exoHome.trim()) : process.cwd();
  const snoozePath = join(exoHome, "tape", "snoozed-questions.json");
  const checkAccess = typeof opts.checkAccess === "function" ? opts.checkAccess : () => ({ ok: true, status: 200, error: "" });
  const resolveWorkspace = typeof opts.resolveWorkspace === "function" ? opts.resolveWorkspace : null;
  const getAllStateSnapshots = typeof opts.getAllStateSnapshots === "function" ? opts.getAllStateSnapshots : () => [];
  const getUnreadHandoffs = typeof opts.getUnreadHandoffs === "function" ? opts.getUnreadHandoffs : () => [];
  const getReviewCompares = typeof opts.getReviewCompares === "function" ? opts.getReviewCompares : () => [];
  const getPolicies = typeof opts.getPolicies === "function" ? opts.getPolicies : () => null;
  const listPendingProposals = typeof opts.listPendingProposals === "function" ? opts.listPendingProposals : () => [];
  const listPreferences = typeof opts.listPreferences === "function" ? opts.listPreferences : null;
  const emitEvent = typeof opts.emitEvent === "function" ? opts.emitEvent : () => {};
  const { readJsonBody, sendJson } = opts;

  function readActivePreferencesSummary(limit = 8) {
    let rawPrefs = [];
    if (listPreferences) {
      try {
        const res = listPreferences();
        rawPrefs = Array.isArray(res?.preferences) ? res.preferences : (Array.isArray(res) ? res : []);
      } catch { rawPrefs = []; }
    } else if (exoHome) {
      const prefDir = join(exoHome, "cortex", "preferences");
      if (existsSync(prefDir)) {
        try {
          rawPrefs = readdirSync(prefDir)
            .filter((f) => f.endsWith(".json"))
            .map((f) => readJsonSafe(join(prefDir, f), null))
            .filter(Boolean)
            .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
        } catch { rawPrefs = []; }
      }
    }
    return rawPrefs
      .filter((p) => p && p.active !== false && (typeof p.title === "string" || (Array.isArray(p.rules) && p.rules.length > 0)))
      .slice(0, limit)
      .map((p) => ({
        id: clean(p.id, 64),
        title: clean(p.title || p.rules?.[0] || "", 48),
        appliesTo: Array.isArray(p.appliesTo) ? p.appliesTo.slice(0, 4).map((x) => clean(x, 32)).filter(Boolean) : ["*"],
      }));
  }

  let snoozeMap = readJsonSafe(snoozePath, { items: {} }).items || {};
  const saveSnooze = () => atomicWriteJson(snoozePath, { schemaVersion: 1, updatedAt: new Date().toISOString(), items: snoozeMap });

  const snoozeKey = (id, dir) => dir ? JSON.stringify([normWs(dir), id]) : id;
  // Legacy clients and saved reminders only had a question number. Never guess
  // which project it means if more than one has that number open.
  function questionOwners(rows) {
    const owners = new Map();
    for (const {workspaceDir, state} of rows || []) {
      for (const q of Array.isArray(state?.questions) ? state.questions : []) {
        const id = clean(q.questionId || q.id || q.eventId, 100);
        if (!id || !workspaceDir) continue;
        const dirs = owners.get(id) || new Map();
        dirs.set(normWs(workspaceDir), workspaceDir);
        owners.set(id, dirs);
      }
    }
    return owners;
  }

  function isSnoozed(questionId, workspaceDir, owners) {
    const qid = String(questionId || "");
    if (!workspaceDir) {
      const dirs = (owners || questionOwners(getAllStateSnapshots())).get(qid);
      if (dirs?.size > 1) return false;
      workspaceDir = dirs?.values().next().value || "";
    }
    let entry = snoozeMap[snoozeKey(qid, workspaceDir)];
    if (!entry && workspaceDir && Object.hasOwn(snoozeMap, qid)) {
      const dirs = (owners || questionOwners(getAllStateSnapshots())).get(qid);
      if (dirs?.size === 1 && dirs.has(normWs(workspaceDir))) entry = snoozeMap[qid];
    }
    if (!entry || entry.snoozed !== true) return false;
    if (entry.untilIso && Date.now() >= Date.parse(entry.untilIso)) return false;
    return true;
  }

  function setQuestionSnooze(body = {}) {
    const qid = clean(body.questionId || body.id, 100);
    if (!qid) return { ok: false, status: 400, error: "需要提供 questionId" };
    let workspaceDir = typeof body.workspaceDir === "string" ? body.workspaceDir.trim() : "";
    if (!workspaceDir) {
      const dirs = questionOwners(getAllStateSnapshots()).get(qid);
      if (dirs?.size > 1) return { ok: false, status: 409, reason: "ambiguous_workspace", error: "多个项目有这道问题，请指定项目" };
      workspaceDir = dirs?.values().next().value || "";
    }
    const scope = workspaceDir ? { workspaceDir } : {};
    const key = snoozeKey(qid, workspaceDir);
    const snoozed = body.snoozed !== false;
    const nowIso = new Date().toISOString();
    const untilIso = clean(body.untilIso, 60) || null;
    if (workspaceDir && Object.hasOwn(snoozeMap, qid)) delete snoozeMap[qid];
    if (snoozed) {
      snoozeMap[key] = { questionId: qid, ...scope, snoozed: true, ...(untilIso ? { untilIso } : {}), updatedAt: nowIso };
    } else {
      delete snoozeMap[key];
    }
    saveSnooze();
    emitEvent("question.snoozed", { questionId: qid, ...scope, snoozed, ...(untilIso ? { untilIso } : {}), at: nowIso });
    return {
      ok: true,
      questionId: qid,
      ...scope,
      snoozed,
      priorityChanged: false,
      resolved: false,
      message: snoozed
        ? "已标记为「稍后再看」：仅折叠当前提醒，未改变项目优先级，也未关闭该待决事项。"
        : "已恢复提醒显示。",
    };
  }

  function findLastHumanDecision(state) {
    const tail = Array.isArray(state?.timelineTail) ? state.timelineTail : [];
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      const ev = tail[i];
      if (!ev || ev.kind !== "decision") continue;
      if (ev.data?.answer || ev.data?.questionId || ev.actor === "human" || String(ev.actor || "").startsWith("human:")) {
        return {
          eventId: ev.id || "",
          topic: clean(ev.topic, 100),
          answer: clean(ev.data?.answer || ev.summary, 280),
          actor: clean(ev.actor, 60) || "human",
          at: clean(ev.recordedAt, 60),
          ...(ev.data?.artifactVersion ? { artifactVersion: clean(ev.data.artifactVersion, 60) } : {}),
        };
      }
    }
    return null;
  }

  function summarizeWorkspace(wsDir, state, owners) {
    const bp = state?.blueprint || {};
    const projectName = resolveHumanProjectName(wsDir, { exoHome, blueprint: bp, fallback: "默认工作区" });
    const cols = state?.tickets?.columns || {};
    const done = Array.isArray(cols.done) ? cols.done : [];
    const inProgress = Array.isArray(cols.inProgress) ? cols.inProgress : [];
    const inReview = Array.isArray(cols.inReview) ? cols.inReview : [];
    const backlog = Array.isArray(cols.backlog) ? cols.backlog : [];
    const previews = Array.isArray(state?.previews?.versions) ? state.previews.versions : [];
    const openDrafts = Array.isArray(bp.scratchpad) ? bp.scratchpad : [];

    const pendingQuestions = (Array.isArray(state?.questions) ? state.questions : []).map((q) => {
      const qid = clean(q.questionId || q.id || q.eventId, 100);
      return {
        questionId: qid,
        topic: clean(q.topic, 100),
        question: clean(q.question || q.summary, 320),
        options: Array.isArray(q.options) ? q.options : [],
        ...(q.artifactVersion ? { artifactVersion: clean(q.artifactVersion, 60) } : {}),
        ...(q.goal ? { goal: clean(q.goal, 200) } : {}),
        ...(q.previousDecision ? { previousDecision: clean(q.previousDecision, 200) } : {}),
        ...(q.changeSummary ? { changeSummary: clean(q.changeSummary, 240) } : {}),
        ...(q.waitingImpact ? { waitingImpact: clean(q.waitingImpact, 240) } : {}),
        workspaceDir: wsDir,
        projectName,
        snoozed: isSnoozed(qid, wsDir, owners),
      };
    });

    const verifiedDeliverables = done
      .filter((t) => t && t.lastVerification?.verdict === "pass")
      .map((t) => ({
        ticketId: t.ticketId,
        title: t.title,
        deliveryVersion: t.deliveryVersion || "v1",
        verifiedBy: t.lastVerification?.actor || "独立验收者",
        testedVersion: t.lastVerification?.testedVersion || t.deliveryVersion || "v1",
        autoContinued: Boolean(t.autoContinueOnPass),
        reviewPath: t.lastVerification?.reviewPath || "",
        workspaceDir: wsDir,
        projectName,
      }));

    const autoReworking = inProgress
      .filter((t) => t && (t.reworkCount > 0 || t.lastVerification?.verdict === "fail"))
      .map((t) => ({
        ticketId: t.ticketId,
        title: t.title,
        reworkCount: t.reworkCount || 0,
        maxReworkRounds: t.maxReworkRounds || 3,
        lastFailureSummary: clean(t.lastVerification?.reportSummary, 240),
        workspaceDir: wsDir,
        projectName,
      }));

    const awaitingArtifact = inProgress
      .filter((t) => t && t.deliveryState === "accepted_awaiting_artifact")
      .map((t) => ({
        ticketId: t.ticketId,
        title: t.title,
        missingDeliverables: Array.isArray(t.missingDeliverables) ? t.missingDeliverables : [],
        workspaceDir: wsDir,
        projectName,
      }));

    const unreadHandoffs = (getUnreadHandoffs(wsDir) || []).map((n) => ({
      noteId: n.noteId,
      title: n.title,
      fromHost: n.fromHost,
      summary: clean(n.message, 200),
      createdAt: n.createdAt,
    }));

    const allReviewConflicts = (getReviewCompares(wsDir) || []).filter((c) => isReviewComparePending(c));
    const reviewConflicts = allReviewConflicts.slice(0, 6).map((c) => ({
      compareId: clean(c.compareId, 80),
      topic: clean(c.topic, 120),
      createdAt: clean(c.createdAt, 60),
      decisionReason: clean(c.decisionReason, 60),
      independentMultiModel: Boolean(c.independentMultiModel),
      sameModelMultiPass: Boolean(c.sameModelMultiPass),
      conflictCount: Array.isArray(c.conflicts) ? c.conflicts.length : 0,
      conflictFields: Array.isArray(c.conflicts) ? c.conflicts.slice(0, 6).map((x) => clean(x?.field, 60)).filter(Boolean) : [],
      hasSideBySidePreview: Boolean(c.hasSideBySidePreview),
      needsHumanDecision: c.needsHumanDecision !== false,
      honestyNotice: clean(c.honestyNotice, 200),
    }));
    const lastHumanDecision = findLastHumanDecision(state);

    const nextSuggestedActions = [];
    const activeQs = pendingQuestions.filter((q) => !q.snoozed);
    if (activeQs.length > 0) nextSuggestedActions.push(`优先拍板「${activeQs[0].topic}」（共 ${activeQs.length} 项待决定）`);
    if (allReviewConflicts.length > 0) {
      const firstRc = allReviewConflicts[0];
      nextSuggestedActions.push(
        firstRc.decisionReason === "insufficient_effective_reviewers"
          ? `收口或归档未完成复核「${firstRc.topic}」`
          : `定案多方复核分歧「${firstRc.topic}」`,
      );
    }
    if (unreadHandoffs.length > 0) nextSuggestedActions.push(`查阅并签收来自 ${unreadHandoffs[0].fromHost} 的交接便笺`);
    if (inReview.length > 0) nextSuggestedActions.push(`由独立验收者核验待验收工单 ${inReview[0].ticketId}`);
    if (openDrafts.length > 0) nextSuggestedActions.push(`审阅蓝图草稿本中的 ${openDrafts.length} 条待定想法`);
    if (nextSuggestedActions.length === 0) nextSuggestedActions.push("当前项目没有阻塞项，可直接继续下一步或查看最新成品。");

    const totalVerifiedTicketsCount = verifiedDeliverables.length;
    const recentVerifiedTickets = verifiedDeliverables.slice(-5);

    return {
      ok: true,
      workspaceDir: wsDir,
      projectName,
      goal: clean(bp.overview || bp.title || "", 240) || `推进项目 ${projectName}`,
      nextSuggestedActions,
      inProgressCount: inProgress.length,
      inReviewCount: inReview.length,
      backlogCount: backlog.length,
      blueprintNodeCount: Array.isArray(bp.nodes) ? bp.nodes.length : 0,
      openDraftsCount: openDrafts.length,
      totalVerifiedTicketsCount,
      lastHumanDecision,
      pendingQuestions,
      reviewConflicts,
      availableDeliverables: {
        totalVerifiedTicketsCount,
        verifiedTickets: recentVerifiedTickets,
        previews: previews.slice(-5).map((p) => ({ versionId: p.versionId, label: p.label, kind: p.kind, filePath: p.filePath, approvedAt: p.approvedAt })),
      },
      autoReworking,
      awaitingArtifact,
      unreadHandoffs,
      activePreferences: readActivePreferencesSummary(8),
      maturity: "prototype",
      maturityNote: "项目现场恢复视图（单项目隔离；可被自定义扩展替代）",
      otherWorkspacesUntouched: true,
    };
  }

  const PROJECT_RESUME_MAX_BYTES = 10 * 1024;

  function enforceResumeSizeBudget(summary) {
    if (!summary || typeof summary !== "object") return summary;
    const sizeOf = (obj) => Buffer.byteLength(JSON.stringify(obj), "utf8");
    if (sizeOf(summary) < PROJECT_RESUME_MAX_BYTES) return summary;

    const compact = {
      ...summary,
      pendingQuestions: (summary.pendingQuestions || []).slice(0, 8),
      unreadHandoffs: (summary.unreadHandoffs || []).slice(0, 5),
      autoReworking: (summary.autoReworking || []).slice(0, 5),
      awaitingArtifact: (summary.awaitingArtifact || []).slice(0, 5),
      reviewConflicts: (summary.reviewConflicts || []).slice(0, 4),
      availableDeliverables: {
        ...(summary.availableDeliverables || {}),
        verifiedTickets: (summary.availableDeliverables?.verifiedTickets || []).slice(-5),
        previews: (summary.availableDeliverables?.previews || []).slice(-3),
      },
    };
    if (sizeOf(compact) < PROJECT_RESUME_MAX_BYTES) return compact;

    compact.pendingQuestions = compact.pendingQuestions.slice(0, 4).map((q) => ({
      questionId: q.questionId,
      topic: clean(q.topic, 60),
      question: clean(q.question, 120),
      options: (q.options || []).slice(0, 4),
      snoozed: q.snoozed,
    }));
    compact.availableDeliverables.verifiedTickets = compact.availableDeliverables.verifiedTickets.slice(-3).map((t) => ({
      ticketId: t.ticketId,
      title: clean(t.title, 60),
      deliveryVersion: t.deliveryVersion,
      verifiedBy: t.verifiedBy,
    }));
    compact.unreadHandoffs = compact.unreadHandoffs.slice(0, 3).map((n) => ({
      noteId: n.noteId,
      title: clean(n.title, 60),
      fromHost: n.fromHost,
      summary: clean(n.summary, 80),
    }));
    compact.autoReworking = compact.autoReworking.slice(0, 3);
    compact.awaitingArtifact = compact.awaitingArtifact.slice(0, 3);
    compact.reviewConflicts = compact.reviewConflicts.slice(0, 3);
    return compact;
  }

  async function buildProjectResume(workspaceDir) {
    if (!resolveWorkspace) return { ok: false, status: 500, error: "工作区解析器未就绪" };
    const res = await resolveWorkspace({ ...(workspaceDir ? { workspaceDir } : {}) });
    if (!res?.ok || !res.kernel) {
      return { ok: false, status: res?.status || 400, reason: res?.reason || "invalid_workspace", error: res?.error || "无法定位目标工作区" };
    }
    const state = res.kernel.getState?.() || {};
    return enforceResumeSizeBudget(summarizeWorkspace(res.workspaceDir || workspaceDir || "", state));
  }

  function buildWorkspacesOverview(snapshotRows) {
    const allSnaps = Array.isArray(snapshotRows) ? snapshotRows : getAllStateSnapshots() || [];
    const snaps = filterHumanVisibleWorkspaces(allSnaps, {
      exoHome,
      getDir: (item) => item?.workspaceDir || "",
    });
    const owners = Object.values(snoozeMap).some(item=>!item?.workspaceDir) ? questionOwners(allSnaps) : undefined;
    const projects = [];
    const needHumanByProject = [];
    const continuedOnSchedule = [];
    const autoReworking = [];
    const awaitingArtifact = [];

    for (const item of snaps) {
      if (!item?.state) continue;
      const sum = summarizeWorkspace(item.workspaceDir || "", item.state, owners);
      projects.push({
        workspaceDir: sum.workspaceDir,
        projectName: sum.projectName,
        pendingCount: sum.pendingQuestions.length,
        inProgressCount: sum.inProgressCount,
        inReviewCount: sum.inReviewCount,
        openDraftsCount: sum.openDraftsCount,
        verifiedCount: sum.totalVerifiedTicketsCount ?? sum.availableDeliverables.verifiedTickets.length,
        reworkingCount: sum.autoReworking.length,
      });
      if (sum.pendingQuestions.length > 0 || sum.reviewConflicts.length > 0) {
        needHumanByProject.push({
          workspaceDir: sum.workspaceDir,
          projectName: sum.projectName,
          questions: sum.pendingQuestions,
          reviewConflicts: sum.reviewConflicts,
          note: "单项目独立决策，不与其他项目合并授权。",
        });
      }
      continuedOnSchedule.push(...sum.availableDeliverables.verifiedTickets);
      autoReworking.push(...sum.autoReworking);
      awaitingArtifact.push(...sum.awaitingArtifact);
    }

    const pendingProposals = (listPendingProposals() || []).filter((p) => p && p.status === "pending");
    const pol = getPolicies() || null;
    const heldAlerts = Array.isArray(pol?.quietWindow?.heldAlerts) ? pol.quietWindow.heldAlerts : [];
    const activeNeedHumanCount = needHumanByProject.reduce(
      (acc, g) => acc + g.questions.filter((q) => !q.snoozed).length + g.reviewConflicts.length,
      0,
    ) + pendingProposals.length;

    const summaryParts = [];
    if (activeNeedHumanCount > 0) summaryParts.push(`待决定 ${activeNeedHumanCount} 项`);
    else summaryParts.push("暂无待拍板事项");
    if (continuedOnSchedule.length > 0) summaryParts.push(`已验收通过 ${continuedOnSchedule.length} 项`);
    if (autoReworking.length > 0) summaryParts.push(`自动返工中 ${autoReworking.length} 项`);
    if (heldAlerts.length > 0) summaryParts.push(`专注时段暂存 ${heldAlerts.length} 条提醒`);

    return {
      ok: true,
      maturity: "prototype",
      maturityNote: "按需读取各工作区客观状态快照（仅聚合各工作区当前待决、进行中与可恢复状态，保留项目独立授权边界，供 AI 或扩展面板按需组装）",
      generatedAt: new Date().toISOString(),
      summaryLine: summaryParts.join(" · "),
      needHumanCount: activeNeedHumanCount,
      projectCount: projects.length,
      projects,
      needHumanByProject,
      pendingMemoryProposals: pendingProposals,
      continuedOnSchedule,
      autoReworking,
      awaitingArtifact,
      quietWindow: pol?.quietWindow ? {
        currentlyActive: Boolean(pol.quietWindow.currentlyActive),
        label: pol.quietWindow.label || "",
        heldCount: heldAlerts.length,
        heldAlerts,
      } : null,
    };
  }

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
    reg("/api/exoskeleton/project/resume", "GET", async (req, res) => {
      const ws = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("workspaceDir") || "";
      const r = await buildProjectResume(ws);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
    reg("/api/exoskeleton/workspaces/overview", "GET", (_req, res) => {
      sendJson(res, 200, buildWorkspacesOverview());
    }),
    reg("/api/exoskeleton/questions/snooze", "POST", async (req, res) => {
      let body; try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
      const r = setQuestionSnooze(body);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
  ];

  return {
    buildProjectResume,
    buildWorkspacesOverview,
    setQuestionSnooze,
    isSnoozed,
    dispose() { while (disposers.length) { try { disposers.pop()?.(); } catch {} } },
  };
}
