/**
 * User-inspectable, editable, revocable scheduling, quiet-window, and cost/resource policy ledger
 * (`daemon/policy-rules.mjs`) implementing v0.3 Sections 03, 05, 08, 09.
 * Pure Node ESM, zero external dependencies.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWriteJson } from "../core/shared-fs.mjs";

const clean = (v, max = 260) => {
  const s = typeof v === "string" ? v.trim() : "";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

function defaultState() {
  return {
    schemaVersion: 1,
    scheduleRules: [],
    quietWindow: {
      enabled: false,
      untilIso: null,
      label: "",
      allowImmediateKinds: ["outage", "critical_error"],
      heldAlerts: [],
    },
    resourceBounds: {
      noExtraCost: false,
      budgetNote: "",
      confirmBeforeExternalShare: true,
      allowedExternalProviders: [],
    },
    updatedAt: new Date().toISOString(),
  };
}

function loadStateSafe(filePath) {
  if (!existsSync(filePath)) return defaultState();
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    const base = defaultState();
    return {
      ...base,
      ...(raw && typeof raw === "object" ? raw : {}),
      scheduleRules: Array.isArray(raw?.scheduleRules) ? raw.scheduleRules : [],
      quietWindow: { ...base.quietWindow, ...(raw?.quietWindow || {}), heldAlerts: Array.isArray(raw?.quietWindow?.heldAlerts) ? raw.quietWindow.heldAlerts : [] },
      resourceBounds: { ...base.resourceBounds, ...(raw?.resourceBounds || {}) },
    };
  } catch {
    return defaultState();
  }
}

export function mountPolicyRoutes(webServer, opts = {}) {
  if (!webServer || typeof webServer.register !== "function") {
    throw new TypeError("mountPolicyRoutes requires WebServer.register()");
  }
  const exoHome = typeof opts.exoHome === "string" && opts.exoHome.trim() ? resolve(opts.exoHome.trim()) : process.cwd();
  const filePath = join(exoHome, "cortex", "policy-rules.json");
  const checkAccess = typeof opts.checkAccess === "function" ? opts.checkAccess : () => ({ ok: true, status: 200, error: "" });
  const nowFn = typeof opts.nowFn === "function" ? opts.nowFn : () => Date.now();
  const emitEvent = typeof opts.emitEvent === "function" ? opts.emitEvent : () => {};
  const { readJsonBody, sendJson } = opts;

  let state = loadStateSafe(filePath);
  const save = () => {
    state.updatedAt = new Date(nowFn()).toISOString();
    atomicWriteJson(filePath, state);
  };

  function getPolicies() {
    const nowMs = nowFn();
    const untilMs = state.quietWindow.untilIso ? Date.parse(state.quietWindow.untilIso) : NaN;
    const quietActive = Boolean(state.quietWindow.enabled && (!Number.isFinite(untilMs) || nowMs < untilMs));
    return {
      ok: true,
      scheduleRules: state.scheduleRules.filter((r) => r && r.active !== false),
      allScheduleRules: state.scheduleRules,
      quietWindow: {
        ...state.quietWindow,
        currentlyActive: quietActive,
        heldCount: state.quietWindow.heldAlerts.length,
      },
      resourceBounds: { ...state.resourceBounds },
      updatedAt: state.updatedAt,
    };
  }

  function updatePolicy(body = {}) {
    const action = clean(body.action, 40).toLowerCase() || "update";
    const nowIso = new Date(nowFn()).toISOString();

    if (action === "revoke_rule" || action === "delete_rule") {
      const id = clean(body.ruleId || body.id, 80);
      if (!id) return { ok: false, status: 400, error: "请提供要撤回的规则 ruleId" };
      const target = state.scheduleRules.find((r) => r.id === id);
      if (!target) return { ok: false, status: 404, error: `未找到调度规则：${id}` };
      target.active = false;
      target.revokedAt = nowIso;
      save();
      emitEvent("policy.updated", { kind: "revoke_rule", ruleId: id, at: nowIso });
      return { ok: true, revokedRuleId: id, ...getPolicies() };
    }

    if (action === "add_rule" || body.rule) {
      const src = body.rule && typeof body.rule === "object" ? body.rule : body;
      const project = clean(src.project || "*", 120) || "*";
      const ruleAction = clean(src.ruleAction || src.mode || "wait_human_after_done", 60);
      const id = clean(src.id, 64) || `pol-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      const rec = {
        id,
        project,
        mode: ruleAction,
        text: clean(src.text || src.summary, 240) || `${project}: ${ruleAction}`,
        ...(clean(src.preferredModel, 100) ? { preferredModel: clean(src.preferredModel, 100) } : {}),
        ...(Array.isArray(src.fallbackModels) ? { fallbackModels: src.fallbackModels.map((x) => clean(x, 100)).filter(Boolean) } : {}),
        allowAutoFallback: src.allowAutoFallback === true,
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const idx = state.scheduleRules.findIndex((r) => r.id === id);
      if (idx >= 0) state.scheduleRules[idx] = rec;
      else state.scheduleRules.push(rec);
    }

    if (body.quietWindow && typeof body.quietWindow === "object") {
      const q = body.quietWindow;
      if (typeof q.enabled === "boolean") state.quietWindow.enabled = q.enabled;
      if (q.untilIso !== undefined) state.quietWindow.untilIso = q.untilIso ? clean(q.untilIso, 60) : null;
      if (typeof q.label === "string") state.quietWindow.label = clean(q.label, 140);
      if (Array.isArray(q.allowImmediateKinds)) {
        state.quietWindow.allowImmediateKinds = q.allowImmediateKinds.map((x) => clean(x, 40)).filter(Boolean).slice(0, 12);
      }
    }

    if (body.resourceBounds && typeof body.resourceBounds === "object") {
      const rb = body.resourceBounds;
      if (typeof rb.noExtraCost === "boolean") state.resourceBounds.noExtraCost = rb.noExtraCost;
      if (typeof rb.budgetNote === "string") state.resourceBounds.budgetNote = clean(rb.budgetNote, 200);
      if (typeof rb.confirmBeforeExternalShare === "boolean") state.resourceBounds.confirmBeforeExternalShare = rb.confirmBeforeExternalShare;
      if (Array.isArray(rb.allowedExternalProviders)) {
        state.resourceBounds.allowedExternalProviders = rb.allowedExternalProviders.map((x) => clean(x, 80)).filter(Boolean).slice(0, 24);
      }
    }

    save();
    emitEvent("policy.updated", { action, at: nowIso });
    return getPolicies();
  }

  function evaluateAction(body = {}) {
    const project = clean(body.project, 120);
    const extraCost = body.extraCost === true || (typeof body.estimatedCost === "number" && body.estimatedCost > 0);
    const priceUnknown = body.priceUnknown === true;
    const isExternalShare = body.isExternalShare === true;
    const provider = clean(body.provider, 80);
    const requestedModel = clean(body.model, 100);
    const modelUnavailable = body.modelUnavailable === true;
    const fallbackModel = clean(body.fallbackModel, 100);

    if (state.resourceBounds.noExtraCost && extraCost) {
      return {
        ok: true,
        allowed: false,
        reason: "extra_cost_blocked",
        continueFreeSteps: true,
        message: `用户当前开启了「不额外花钱」边界，已阻断产生额外费用的操作${provider ? `（${provider}）` : ""}；其余无需额外付费的步骤可照常完成。`,
      };
    }
    if (state.resourceBounds.noExtraCost && priceUnknown) {
      return {
        ok: true,
        allowed: false,
        reason: "cost_unknown_requires_human",
        continueFreeSteps: true,
        message: `服务${provider ? `（${provider}）` : ""}当前费用未知，按「不额外花钱」原则暂未提交，请先向用户确认。`,
      };
    }
    if (isExternalShare && state.resourceBounds.confirmBeforeExternalShare) {
      const allowedList = state.resourceBounds.allowedExternalProviders || [];
      if (!provider || !allowedList.some((p) => p.toLowerCase() === provider.toLowerCase())) {
        return {
          ok: true,
          allowed: false,
          reason: "external_share_requires_human",
          message: `该操作将把本地资料发送至外部服务「${provider || "未知服务"}」，超出当前已允许范围，需先经本人确认。`,
        };
      }
    }

    const matchedRules = state.scheduleRules.filter((r) => {
      if (!r || r.active === false) return false;
      const p = String(r.project || "*").toLowerCase();
      return p === "*" || (project && (p === project.toLowerCase() || project.toLowerCase().includes(p)));
    });

    if (body.bypassPause !== true) {
      const pauseRule = matchedRules.find((r) => {
        const m = String(r.mode || "").toLowerCase();
        return m === "pause" || m === "pause_project" || m === "paused";
      });
      if (pauseRule) {
        return {
          ok: true,
          allowed: false,
          reason: "project_paused_by_policy",
          ruleId: pauseRule.id,
          message: `命中暂停规则「${pauseRule.text}」，当前操作已按用户设置暂停；请在设置抽屉撤回该规则或由本人确认后再继续。`,
        };
      }
    }

    if (modelUnavailable) {
      const modelRule = matchedRules.find((r) => r.preferredModel && (!requestedModel || r.preferredModel.toLowerCase() === requestedModel.toLowerCase()));
      if (modelRule) {
        if (!modelRule.allowAutoFallback) {
          return {
            ok: true,
            allowed: false,
            reason: "model_unavailable_wait",
            ruleId: modelRule.id,
            message: `规则「${modelRule.text}」指定了模型 ${modelRule.preferredModel} 且未授权自动替换；当前不可用，已排队等待本人决定。`,
          };
        }
        const allowedFallbacks = Array.isArray(modelRule.fallbackModels) ? modelRule.fallbackModels : [];
        if (fallbackModel && allowedFallbacks.length > 0 && !allowedFallbacks.some((m) => m.toLowerCase() === fallbackModel.toLowerCase())) {
          return {
            ok: true,
            allowed: false,
            reason: "fallback_not_authorized",
            ruleId: modelRule.id,
            allowedFallbacks,
            message: `备选模型 ${fallbackModel} 不在用户允许的替补列表（${allowedFallbacks.join(", ")}）内，暂不擅自切换。`,
          };
        }
      }
    }

    const waitRule = matchedRules.find((r) => r.mode === "wait_human_after_done");
    return {
      ok: true,
      allowed: true,
      waitHumanAfterDone: Boolean(waitRule),
      matchedRuleIds: matchedRules.map((r) => r.id),
      message: waitRule
        ? `当前操作允许执行，但命中规则「${waitRule.text}」：本轮完成后需停下等待本人确认，不自动追加后续步骤。`
        : "符合当前调度与资源边界，允许执行。",
    };
  }

  function routeNotification(body = {}) {
    const project = clean(body.project, 120) || "默认项目";
    const kind = clean(body.kind, 40) || "decision";
    const title = clean(body.title, 160) || "待处理提醒";
    const summary = clean(body.summary, 400);
    const questionId = clean(body.questionId, 100);
    const nowMs = typeof body.nowMs === "number" ? body.nowMs : nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const untilMs = state.quietWindow.untilIso ? Date.parse(state.quietWindow.untilIso) : NaN;
    const quietActive = Boolean(state.quietWindow.enabled && (!Number.isFinite(untilMs) || nowMs < untilMs));
    const immediateWhitelist = new Set((state.quietWindow.allowImmediateKinds || []).map((x) => x.toLowerCase()));

    const alert = {
      alertId: `AL-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      project,
      kind,
      title,
      summary,
      ...(questionId ? { questionId } : {}),
      createdAt: nowIso,
    };

    if (quietActive && !immediateWhitelist.has(kind.toLowerCase())) {
      state.quietWindow.heldAlerts.push(alert);
      if (state.quietWindow.heldAlerts.length > 100) state.quietWindow.heldAlerts = state.quietWindow.heldAlerts.slice(-100);
      save();
      emitEvent("policy.alert_held", alert);
      return {
        ok: true,
        deliverNow: false,
        heldForDigest: true,
        pausedBackgroundWork: false,
        untilIso: state.quietWindow.untilIso,
        alert,
        message: `当前处于专注时段（${state.quietWindow.label || "免打扰"}），已收进集中汇总队列；后台工作继续运行，不漏任何项目明细。`,
      };
    }

    emitEvent("policy.alert_delivered", alert);
    return {
      ok: true,
      deliverNow: true,
      heldForDigest: false,
      reason: quietActive ? "immediate_exception_kind" : "outside_quiet_window",
      alert,
    };
  }

  function flushDigest({ consume = false } = {}) {
    const items = state.quietWindow.heldAlerts.slice();
    const byProject = {};
    for (const item of items) {
      const key = item.project || "默认项目";
      if (!byProject[key]) byProject[key] = [];
      byProject[key].push(item);
    }
    if (consume && items.length > 0) {
      state.quietWindow.heldAlerts = [];
      save();
    }
    return {
      ok: true,
      totalCount: items.length,
      projectCount: Object.keys(byProject).length,
      byProject,
      items,
      note: "各项目待决项按原项目独立保留，不可跨项目合并为一次授权。",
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
    reg("/api/exoskeleton/policies", ["GET", "POST"], async (req, res, method) => {
      if (method === "GET") { sendJson(res, 200, getPolicies()); return; }
      let body; try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
      const r = updatePolicy(body);
      sendJson(res, r.ok ? 200 : (r.status || 400), r);
    }),
    reg("/api/exoskeleton/policies/evaluate", "POST", async (req, res) => {
      let body; try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
      sendJson(res, 200, evaluateAction(body));
    }),
    reg("/api/exoskeleton/policies/notify", "POST", async (req, res) => {
      let body; try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
      sendJson(res, 200, routeNotification(body));
    }),
    reg("/api/exoskeleton/policies/digest", "POST", async (req, res) => {
      let body; try { body = await readJsonBody(req); } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
      sendJson(res, 200, flushDigest({ consume: body.consume === true }));
    }),
  ];

  return {
    getPolicies,
    updatePolicy,
    evaluateAction,
    checkAction: evaluateAction,
    routeNotification,
    flushDigest,
    dispose() { while (disposers.length) { try { disposers.pop()?.(); } catch {} } },
  };
}
