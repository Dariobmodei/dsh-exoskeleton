/**
 * Workspace pool resolution, multi-workspace payload projections, enhanced kernel
 * WebServer handlers, and cross-workspace question resolution (`daemon/server-workspace-helpers.mjs`).
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { createWebServerHandlers } from "../loader/web-handlers.js";
import {
  isPluginInstallDir,
  normalizeWorkspaceKey,
  resolveMainWorkspace,
} from "../loader/workspace-pool.js";
import { mobileWorkspaceState } from "./mobile-workspace-read.mjs";
import { executeEnhancedWbPlan } from "./plan-shortcuts.mjs";
import {
  filterHumanVisibleWorkspaces,
  pickPreferredActiveWorkspace,
  resolveHumanProjectName,
} from "./workspace-display.mjs";
import {
  BOOT_SHELL_HASH,
  LOADER_DIR,
  PKG_ROOT,
  createStandaloneHostBridge,
  isSameFsPath,
} from "./server-helpers.mjs";

export function makeWorkspaceError(message, status = 400, reason = "invalid_workspace") {
  const err = new Error(message);
  err.status = status;
  err.reason = reason;
  return err;
}

export function validateExplicitWorkspacePath(rawWs) {
  const targetWs = resolveMainWorkspace(rawWs);
  let isDir = false;
  try {
    isDir = Boolean(targetWs) && existsSync(targetWs) && statSync(targetWs).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw makeWorkspaceError(`工作区目录不存在或不是有效目录：${rawWs}`, 400, "invalid_workspace");
  }
  if (isPluginInstallDir(targetWs)) {
    throw makeWorkspaceError(`禁止将外骨骼插件安装目录作为业务工作区：${targetWs}`, 400, "plugin_install_dir_forbidden");
  }
  return targetWs;
}

export function createWorkspaceHelpers(ctx) {
  const {
    exoHome,
    initialWorkspaceDir,
    configPath,
    getPool,
    getSurface,
    getHotOrgans,
    getWorkflowLoopOrgan,
    projectAccess,
    buildBootOpts,
    resolveApiBase,
    syncRuntimeFiles,
    daemonEventListeners,
    getLastSessionId,
    setLastSessionId,
  } = ctx;

  function resolveWorkspaceEntrySync(hint = {}) {
    const pool = getPool();
    const normalizedHint = typeof hint === "string"
      ? { workspaceDir: hint }
      : (hint && typeof hint === "object" ? hint : {});
    const rawWs = typeof normalizedHint.workspaceDir === "string" ? normalizedHint.workspaceDir.trim() : "";
    const rawSid = typeof normalizedHint.sessionId === "string" ? normalizedHint.sessionId.trim() : "";

    if (rawWs) {
      const targetWs = validateExplicitWorkspacePath(rawWs);
      if (rawSid && pool?.hasSessionBinding?.(rawSid)) {
        const boundWs = pool.workspaceForSession(rawSid);
        if (boundWs && normalizeWorkspaceKey(boundWs) !== normalizeWorkspaceKey(targetWs)) {
          throw makeWorkspaceError(
            `工作区冲突：sessionId(${rawSid}) 已绑定 ${boundWs}，与显式传入的 workspaceDir(${targetWs}) 不一致，拒绝静默回退`,
            409,
            "workspace_session_conflict",
          );
        }
      }
      return pool.resolveEntry({ workspaceDir: targetWs });
    }
    if (rawSid && pool?.hasSessionBinding?.(rawSid)) {
      return pool.resolveEntry({ sessionId: rawSid });
    }
    return pool.resolveEntry({});
  }

  async function resolveWorkspaceEntry(hint = {}) {
    try {
      const entry = resolveWorkspaceEntrySync(hint);
      if (entry?.startPromise) await entry.startPromise;
      const kernel = entry?.loader?.getKernel?.() ?? null;
      return { ok: true, entry, kernel, workspaceDir: entry.workspaceDir };
    } catch (err) {
      return {
        ok: false,
        status: typeof err?.status === "number" ? err.status : 400,
        reason: typeof err?.reason === "string" && err.reason ? err.reason : "invalid_workspace",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function mobileWorkspaceRows(view) {
    const pool = getPool();
    const rows = [];
    const primary = pool?.primary?.workspaceDir || initialWorkspaceDir;
    for (const dir of pool?.listWorkspaces?.() ?? [initialWorkspaceDir]) {
      try {
        const entry = pool.resolveEntry({ workspaceDir: dir });
        const workspaceDir = entry?.workspaceDir || dir;
        const state = mobileWorkspaceState(entry?.loader?.getKernel?.(), workspaceDir, view);
        if (state) {
          rows.push({
            workspaceDir,
            state,
            primary: normalizeWorkspaceKey(workspaceDir) === normalizeWorkspaceKey(primary),
          });
        }
      } catch { /* An unavailable project does not hide other projects' questions. */ }
    }
    return rows;
  }

  function buildWorkspacesPayload(snapshotRows) {
    const pool = getPool();
    const rawPoolDirs = pool?.listWorkspaces?.() ?? [initialWorkspaceDir];
    const visibleDirs = filterHumanVisibleWorkspaces(rawPoolDirs, { exoHome });
    const rawActiveDir = pool?.getActiveWorkspaceDir?.() || initialWorkspaceDir;
    const activeDir = pickPreferredActiveWorkspace(rawPoolDirs, rawActiveDir, { exoHome }) || rawActiveDir;
    const primaryDir = pool?.primary?.workspaceDir || initialWorkspaceDir;
    const fromRows = Array.isArray(snapshotRows)
      ? new Map(snapshotRows.map((r) => [normalizeWorkspaceKey(r.workspaceDir), r.state]))
      : null;
    const items = visibleDirs.map((dir) => {
      const snap = fromRows
        ? fromRows.get(normalizeWorkspaceKey(dir))
        : pool.resolveEntry({ workspaceDir: dir })?.loader?.getKernel?.()?.getState?.() ?? null;
      const nodes = Array.isArray(snap?.blueprint?.nodes) ? snap.blueprint.nodes : [];
      const previews = Array.isArray(snap?.previews?.versions) ? snap.previews.versions : [];
      const cols = snap?.tickets?.columns && typeof snap.tickets.columns === "object" ? snap.tickets.columns : {};
      let ticketCount = 0;
      for (const list of Object.values(cols)) {
        if (Array.isArray(list)) ticketCount += list.length;
      }
      const displayName = resolveHumanProjectName(dir, { exoHome, blueprint: snap?.blueprint });
      return {
        workspaceDir: dir,
        name: displayName,
        projectName: displayName,
        isActive: isSameFsPath(dir, activeDir),
        isPrimary: isSameFsPath(dir, primaryDir),
        isGitRepo: existsSync(join(dir, ".git")),
        blueprintNodeCount: nodes.length,
        previewCount: previews.length,
        ticketCount,
      };
    });
    return {
      ok: true,
      activeWorkspaceDir: activeDir,
      primaryWorkspaceDir: primaryDir,
      workspaces: items,
    };
  }

  async function invokeKernelToolWithShortcuts(kernel, workspaceDir, name, args, callCtx = {}) {
    if (name === "wb_plan") {
      return executeEnhancedWbPlan({ kernel, workspaceDir, args, callCtx, surface: getSurface() });
    }
    return kernel.handleTool(name, args, callCtx);
  }

  function createEnhancedWebServerHandlers() {
    const baseHandlers = createWebServerHandlers({
      pool: {
        get primary() { return getPool().primary; },
        resolveEntry: (h) => resolveWorkspaceEntrySync(h),
        resolveEntryForUrl: (u) => resolveWorkspaceEntrySync({
          workspaceDir: u?.searchParams?.get?.("workspaceDir")?.trim() || undefined,
          sessionId: u?.searchParams?.get?.("sessionId")?.trim() || undefined,
        }),
        getActiveWorkspaceDir: () => getPool().getActiveWorkspaceDir(),
        setActiveWorkspaceDir: (d) => getPool().setActiveWorkspaceDir(validateExplicitWorkspacePath(d)),
        ensureWorkspace: (d) => getPool().ensureWorkspace(d),
        bindSessionWorkspace: (s, d) => getPool().bindSessionWorkspace(s, d),
        listWorkspaces: () => getPool().listWorkspaces(),
        reloadAll: (fn) => getPool().reloadAll(fn),
        setActiveClients: (c) => getPool().setActiveClients(c),
        subscribeAllEvents: (l) => getPool().subscribeAllEvents(l),
        emitAll: (event, payload) => getPool().emitAll(event, payload),
      },
      config: {},
      configPath,
      pkgRoot: PKG_ROOT,
      loaderDir: LOADER_DIR,
      bootShellHash: BOOT_SHELL_HASH,
      buildBootOpts,
      resolveApiBase,
      syncRuntimeEndpoint: syncRuntimeFiles,
      resolveSessionRuntime: () => null,
      hostBridge: createStandaloneHostBridge(),
      llmAdapterHandles: new Map(),
      getLastHostSessionId: getLastSessionId,
      setLastHostSessionId: setLastSessionId,
      hostCtx: null,
    });

    return {
      ...baseHandlers,
      invokeTool: async (body, req, url) => {
        const name = typeof body?.name === "string" && body.name.trim()
          ? body.name.trim()
          : (typeof body?.tool === "string" ? body.tool.trim() : "");
        if (name !== "wb_plan") {
          return baseHandlers.invokeTool(body, req, url);
        }
        const wsDir = typeof body.workspaceDir === "string" ? body.workspaceDir : url?.searchParams?.get("workspaceDir") || undefined;
        const sid = typeof body.sessionId === "string" ? body.sessionId : url?.searchParams?.get("sessionId") || undefined;
        const target = resolveWorkspaceEntrySync({ workspaceDir: wsDir, sessionId: sid });
        if (target?.startPromise) await target.startPromise;
        const k = target.loader.getKernel?.();
        const rawArgs = body.args && typeof body.args === "object" && !Array.isArray(body.args)
          ? body.args
          : (body.payload && typeof body.payload === "object" && !Array.isArray(body.payload) ? body.payload : {});
        const actor = typeof body.actor === "string" ? body.actor : "external";
        const boundRole = sid && typeof k?.resolveRoleForSession === "function" ? k.resolveRoleForSession(sid) : undefined;
        let role;
        let roleId;
        if (boundRole) {
          role = boundRole.category;
          roleId = boundRole.id;
        } else if (body.role !== undefined || body.roleId !== undefined) {
          role = typeof body.role === "string" ? body.role.trim() : "";
          roleId = typeof body.roleId === "string" && body.roleId.trim() ? body.roleId.trim() : undefined;
        } else {
          role = "coordinator";
        }
        return {
          ok: true,
          workspaceDir: target.workspaceDir,
          data: await executeEnhancedWbPlan({
            kernel: k,
            workspaceDir: target.workspaceDir,
            args: rawArgs,
            callCtx: { actor, role, ...(roleId ? { roleId } : {}), ...(sid ? { sessionId: sid } : {}) },
            surface: getSurface(),
          }),
        };
      },
      getState: async (req, url) => {
        const state = await baseHandlers.getState(req, url);
        const access = projectAccess();
        if (!access || !state?.previews) return state;
        return { ...state, previews: { ...state.previews, projectAccess: access } };
      },
      listParts: async (req, url) => {
        const baseList = await baseHandlers.listParts(req, url);
        const list = Array.isArray(baseList) ? baseList.slice() : [];
        const existingIds = new Set(list.map((p) => p?.id).filter(Boolean));
        for (const organ of getHotOrgans().values()) {
          if (organ?.meta?.id && !existingIds.has(organ.meta.id)) {
            list.push({ ...organ.meta });
          }
        }
        return list;
      },
      onEvent: (listener) => {
        const offPool = baseHandlers.onEvent(listener);
        daemonEventListeners.add(listener);
        return () => {
          daemonEventListeners.delete(listener);
          if (typeof offPool === "function") offPool();
        };
      },
    };
  }

  async function resolveQuestionAcrossWorkspaces({
    questionId,
    answer,
    workspaceDir,
    actor,
    override,
    currentArtifactVersion,
    seenArtifactVersion,
    confirmVersionChange,
    note,
  }) {
    const callArgs = {
      action: "resolve_question",
      questionId,
      answer,
      ...(override ? { override: true } : {}),
      ...(currentArtifactVersion ? { currentArtifactVersion } : {}),
      ...(seenArtifactVersion ? { seenArtifactVersion } : {}),
      ...(confirmVersionChange ? { confirmVersionChange: true } : {}),
      ...(note ? { note } : {}),
    };
    const callCtx = { actor: actor || "human:mobile", role: "coordinator" };
    const isNotFoundErr = (err) => {
      if (!err || typeof err !== "object") return false;
      if (err.code === "QUESTION_NOT_FOUND" || err.status === 404) return true;
      return /未找到待裁决问题|question not found/i.test(String(err.message || ""));
    };
    const tryEntry = async (entry) => {
      const kernel = entry?.loader?.getKernel?.();
      if (!kernel) return null;
      try {
        const res = await kernel.handleTool("wb_ticket", callArgs, callCtx);
        if (res && typeof res === "object") {
          const ws = String(res.workspaceDir || entry.workspaceDir || "");
          const wfOrgan = getWorkflowLoopOrgan();
          if (res.resolved && !res.idempotent && res.runId && wfOrgan) {
            try {
              await wfOrgan.invoke("submit_human_feedback", {
                runId: res.runId,
                questionId: res.questionId,
                choice: answer,
                feedback: note || answer,
                actor: actor || "human:mobile",
                override: override === true,
                confirmVersionChange: confirmVersionChange === true,
                skipKernelResolve: true,
              });
            } catch { /* non-fatal workflow mirror */ }
          }
          return { ...res, workspaceDir: ws };
        }
      } catch (err) {
        if (!isNotFoundErr(err)) throw err;
      }
      return null;
    };

    if (typeof workspaceDir === "string" && workspaceDir.trim()) {
      const resolved = await resolveWorkspaceEntry({ workspaceDir: workspaceDir.trim() });
      if (resolved?.ok && resolved.entry) {
        const r = await tryEntry(resolved.entry);
        if (r) return r;
      }
      // An explicit project is authoritative, even for historical retries.
      return {
        conflict: true,
        resolved: false,
        reason: "workspace_mismatch",
        workspaceDir: workspaceDir.trim(),
        hint: "所选项目里没有这项待决，未提交决定。请刷新并核对项目。",
      };
    }

    const pool = getPool();
    const dirs = pool?.listWorkspaces?.() ?? [initialWorkspaceDir];
    const entries = dirs.map((d) => {
      try { return pool?.resolveEntry?.({ workspaceDir: d }); } catch { return null; }
    }).filter(Boolean);

    // 1. Prefer the workspace currently holding this open question
    for (const entry of entries) {
      const qs = entry?.loader?.getKernel?.()?.getState?.()?.questions;
      if (Array.isArray(qs) && qs.some((q) => q?.questionId === questionId || q?.eventId === questionId)) {
        const r = await tryEntry(entry);
        if (r) return r;
      }
    }
    // 2. Otherwise search historical decisions across loaded workspaces for idempotency / override
    for (const entry of entries) {
      const r = await tryEntry(entry);
      if (r) return r;
    }
    return null;
  }

  return {
    resolveWorkspaceEntrySync,
    resolveWorkspaceEntry,
    mobileWorkspaceRows,
    buildWorkspacesPayload,
    invokeKernelToolWithShortcuts,
    createEnhancedWebServerHandlers,
    resolveQuestionAcrossWorkspaces,
  };
}
