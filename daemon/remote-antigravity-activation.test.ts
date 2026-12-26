import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mountSessionRelayRoutes } from "./session-relay.mjs";
import { mountMobileHostRoutes } from "./mobile-host-routes.mjs";
import { createE2eeStreamHandlers } from "./e2ee-stream-handlers.mjs";

describe("Mobile delivery preserves the exact original conversation", () => {
  it("creates only for default sends and queues the exact ID for idle or running targets", async () => {
    const exoHome = mkdtempSync(join(tmpdir(), "exo-remote-agy-wake-"));
    try {
      const createdCalls: Array<Record<string, any>> = [];
      const mockConversations: Record<string, any> = {
        "conv-idle-paper": {
          id: "conv-idle-paper",
          title: "论文实验分析",
          summary: "上次停在第三章",
          runState: "RUN_STATE_IDLE",
          projectId: "proj-chem-01",
        },
        "conv-running-build": {
          id: "conv-running-build",
          title: "正在跑的编译任务",
          summary: "正在跑测试",
          runState: "RUN_STATE_RUNNING",
          projectId: "proj-build-02",
        },
      };

      const agyApi = {
        hasCredentials: () => true,
        listSessions: async () => ({
          hostId: "antigravity",
          hostName: "Antigravity",
          source: "conversation_service",
          hasLsCredentials: true,
          sessions: Object.values(mockConversations).map((c) => ({ ...c, hostId: "antigravity" })),
        }),
        getConversation: async (cid: string) => mockConversations[cid] || null,
        createConversation: async (opts: Record<string, any>) => {
          createdCalls.push(opts);
          const id = `conv-live-${createdCalls.length}`;
          return {
            ok: true,
            conversationId: id,
            title: opts.title || "新任务",
            summary: "已主动启动并开始执行",
            runState: "RUN_STATE_RUNNING",
          };
        },
      };

      const dummyWebServer = { register: () => () => {} };
      const sessionRelay = mountSessionRelayRoutes(dummyWebServer, {
        exoHome,
        getConnectedShells: () => [{ hostId: "antigravity", hostName: "Antigravity", connected: true, provides: [] }],
        getAntigravityApi: () => agyApi,
      });

      const streamHandlers = createE2eeStreamHandlers({
        exoHome,
        sessionRelay,
        getActiveWorkspaceDir: () => exoHome,
      });

      // 1. onSessionAttach must NOT pin a sleeping Antigravity UUID as default sessionId
      const mirror = await streamHandlers.onSessionAttach({ hostId: "antigravity", sessionId: "", workspaceDir: exoHome });
      expect(mirror.sessionId).toBe("");
      expect(mirror.sessions.length).toBe(2);

      // 2. Default mobile send (empty sessionId) MUST create & activate live — never queued_for_hook_inject!
      const deltas1: any[] = [];
      const resDefault = await streamHandlers.onSessionSend({
        deviceId: "phone-4g-1",
        requestId: "req-default-1",
        hostId: "antigravity",
        sessionId: "",
        workspaceDir: exoHome,
        text: "帮我检查一下今天的构建结果",
        inputMode: "text",
        attachments: [],
        emitDelta: (d: any) => deltas1.push(d),
      });
      expect(resDefault.ok).toBe(true);
      expect(resDefault.deliveryStatus).toBe("created_live");
      expect(createdCalls.length).toBe(1);
      expect(createdCalls[0].prompt).toContain("帮我检查一下今天的构建结果");

      // An idle target must never be replaced. An old non-UUID id can still receive mail.
      const resIdleTarget = await streamHandlers.onSessionSend({
        deviceId: "phone-4g-1",
        requestId: "req-idle-target-2",
        hostId: "antigravity",
        sessionId: "conv-idle-paper",
        workspaceDir: exoHome,
        text: "接着把第三章结论改简洁一点",
        inputMode: "text",
        attachments: [],
        emitDelta: () => {},
      });
      expect(resIdleTarget.ok).toBe(true);
      expect(resIdleTarget).toMatchObject({
        deliveryStatus: "queued_for_hook_inject", sessionId: "conv-idle-paper", queued: true,
        wake: { state: "unavailable", reason: "uuid_required" }, ackStatus: "unacked",
      });
      expect(resIdleTarget.deliveryId).toBeTruthy();
      expect(createdCalls.length).toBe(1);

      const uuid = "ad90cb20-39af-4a42-af09-be5bd99a0e2c";
      const exact = { deviceId: "phone", requestId: "request-no-plugin", hostId: "antigravity", sessionId: uuid,
        workspaceDir: exoHome, text: "original only", emitDelta: () => {} };
      const first = await streamHandlers.onSessionSend(exact);
      const retry = await streamHandlers.onSessionSend(exact);
      expect(first).toMatchObject({ ok: true, queued: true, sessionId: uuid, deliveryStatus: "queued_for_hook_inject",
        wake: { state: "unavailable", reason: "receiver_not_loaded" } });
      expect(retry.deliveryId).toBe(first.deliveryId);
      expect(retry.wake).toEqual(first.wake);
      expect(createdCalls.length).toBe(1);

      // 4. Targeted RUNNING Antigravity conversation uses live Hook injection without spawning duplicate chat
      const resRunningTarget = await sessionRelay.sendToSession({
        targetHostId: "antigravity",
        sessionId: "conv-running-build",
        mode: "existing",
        message: "跑完顺便把报错贴出来",
        fromHost: "shellmind:phone-4g-1",
        autoActivateIdle: true,
      });
      expect(resRunningTarget.ok).toBe(true);
      expect(resRunningTarget.deliveryStatus).toBe("queued_for_hook_inject");
      expect(createdCalls.length).toBe(1);
    } finally {
      rmSync(exoHome, { recursive: true, force: true });
    }
  });

  const workspaceDir = join(tmpdir(), "synthetic project");
  const sessions = [{ id: "chosen", hostId: "antigravity", workspaceDir }, { id: "other", hostId: "dsh", workspaceDir }];
  const base = { hostId: "antigravity", sessionId: "chosen", workspaceDir, requestId: "mobile-test-id", text: "fixture" };
  const accepted = { ok: true, targetHostId: "antigravity", targetSessionId: "chosen", deliveryId: "SD-test",
    deliveryStatus: "queued_for_hook_inject", wake: { state: "accepted", reason: "agentapi_exit_0" } };

  function harness(answer: Record<string, any> = accepted) {
    const calls: any[] = [];
    const other: string[] = [];
    const deltas: any[] = [];
    const hosts = [{ hostId: "dsh", supportsExistingDirect: true }, { hostId: "antigravity" }];
    const send = async (data: any) => { calls.push(data); return answer; };
    const handlers = createE2eeStreamHandlers({ sessionRelay: { listAllSessions: async () => ({ hosts, sessions }), sendToSession: send },
      dispatchInternalPostJson: async (path: string) => { other.push(path); return { status: 200, data: { ok: true } }; } });
    let chat: any;
    const web = {
      register(r: any) { if (r.path.endsWith("/mobile/chat")) chat = r.handler; return () => {}; },
      async dispatch(req: any, res: any) {
        if (req.url === "/api/exoskeleton/sessions") { res.end(JSON.stringify({ ok: true, sessions })); return; }
        if (req.url !== "/api/exoskeleton/sessions/send") { other.push(req.url); res.end("{}"); return; }
        res.statusCode = Number(answer.status || 200);
        res.end(JSON.stringify(await send(req.body)));
      },
    };
    mountMobileHostRoutes(web, { disableHostProcessDiscovery: true, readJsonBody: (req: any) => req.body,
      invokeKernelTool: async (name: string) => { other.push(name); },
      sendJson: (res: any, code: number, data: any) => { res.status = code; res.data = data; } });
    return {
      calls, other, deltas, handlers,
      async run(route: string, patch: Record<string, any> = {}) {
        const body = { ...base, ...patch };
        if (route === "ws") return handlers.onSessionSend({ ...body, deviceId: "test-phone", emitDelta: (d: any) => deltas.push(d) });
        const res: any = {};
        await chat({ method: "POST", body: { ...body, targetHostId: body.hostId } }, res);
        return res.data;
      },
    };
  }

  for (const route of ["http", "ws"]) {
    it(route + " binds automatic host to the chosen session and preserves a queued receipt without claiming completion", async () => {
      const h = harness();
      const result = await h.run(route, { hostId: "auto" });
      expect(result).toMatchObject({ ok: true, hostId: "antigravity", sessionId: "chosen", deliveryId: "SD-test",
        queued: true, deliveryStatus: "queued_for_hook_inject", wake: accepted.wake });
      expect(result.reply).toContain("SD-test");
      expect(result.reply).not.toMatch(/已完成|已唤醒|已签收/);
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]).toMatchObject({ mode: "existing", targetHostId: "antigravity", sessionId: "chosen",
        workspaceDir, idempotencyKey: base.requestId, autoActivateIdle: true });
      expect(h.other).toEqual([]);
      expect(h.deltas.some(d => d.stage === "completed" || d.kind === "token")).toBe(false);
    });
    it(route + " fails before dispatch on a conflicting host, workspace or mode", async () => {
      const h = harness();
      for (const patch of [{ hostId: "dsh" }, { workspaceDir: workspaceDir + "-other" }, { mode: "new" },
        { sessionId: "", mode: "existing" }, { sessionId: "unknown", hostId: "auto" }, { sessionId: "x".repeat(121) }]) {
        expect((await h.run(route, patch)).ok).toBe(false);
      }
      expect(h.calls).toEqual([]);
      expect(h.other).toEqual([]);
    });
    it(route + " never retries as new, mislabels a replaced target, or falls back to the default timeline", async () => {
      for (const answer of [{ ok: false, reason: "session_not_found", status: 404 },
        { ok: false, reason: "no_target_host", status: 200 }, { ...accepted, targetSessionId: "replacement" },
        { ...accepted, targetHostId: "dsh" }, { ...accepted, deliveryStatus: "created_continuation_live" }, {}]) {
        const h = harness(answer);
        const r = await h.run(route);
        expect(r.ok).toBe(false);
        expect(h.calls).toHaveLength(1);
        expect(h.other).toEqual([]);
      }
    });
    it(route + " preserves queue-only intent", async () => {
      const h = harness();
      await h.run(route, { queueOnly: true });
      expect(h.calls[0]).toMatchObject({ mode: "existing", autoActivateIdle: false, queueOnly: true });
    });
  }

  it("does not attach a different conversation when the selected one is missing", async () => {
    const h = harness();
    await expect(h.handlers.onSessionAttach({ ...base, sessionId: "missing" })).rejects.toThrow();
    expect(h.calls).toEqual([]);
  });

  it("allows workspace-less Antigravity UUID sessions to attach and send directly without forcing workspace binding", async () => {
    const standaloneId = "a1b2c3d4-1111-4222-8333-444455556666";
    const standaloneSessions = [{ id: standaloneId, sessionId: standaloneId, hostId: "antigravity", title: "反重力活跃对话（#a1b2）", runState: "RUN_STATE_IDLE" }];
    const calls: any[] = [];
    const send = async (data: any) => {
      calls.push(data);
      return {
        ok: true, targetHostId: "antigravity", targetSessionId: standaloneId, deliveryId: "SD-standalone-1",
        deliveryStatus: "queued_for_hook_inject", wake: { state: "accepted", reason: "agentapi_exit_0" },
      };
    };
    const handlers = createE2eeStreamHandlers({
      sessionRelay: {
        listAllSessions: async () => ({
          hosts: [{ hostId: "antigravity", hostName: "Antigravity", online: true, callable: true, supportsExistingDirect: true, sessions: standaloneSessions }],
          sessions: standaloneSessions,
        }),
        sendToSession: send,
      },
      projectReceiver: async () => ({ ready: true, sessions: standaloneSessions }),
      getActiveWorkspaceDir: () => workspaceDir,
    });

    const mirror = await handlers.onSessionAttach({
      deviceId: "phone-standalone", paired: true, hostId: "antigravity", sessionId: standaloneId, workspaceDir: "",
    });
    expect(mirror.hostId).toBe("antigravity");
    expect(mirror.sessionId).toBe(standaloneId);
    expect(mirror.workspaceDir).toBe("");
    const agHost = mirror.hosts.find((h: any) => h.hostId === "antigravity");
    expect(agHost).toMatchObject({ callable: true, supportsExistingDirect: true });

    const sent = await handlers.onSessionSend({
      deviceId: "phone-standalone", paired: true, requestId: "req-standalone-ws-1",
      hostId: "antigravity", sessionId: standaloneId, workspaceDir: "", text: "手机远程遥控独立会话",
      emitDelta: () => {},
    });
    expect(sent.ok).toBe(true);
    expect(sent.sessionId).toBe(standaloneId);
    expect(sent.deliveryId).toBe("SD-standalone-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      targetHostId: "antigravity", sessionId: standaloneId, mode: "existing", autoActivateIdle: true,
    });
    expect(calls[0].workspaceDir).toBeUndefined();
  });

  it("preserves real titles over project_receiver ID labels and returns up to 60 mixed sessions ordered by running state and updatedAt without 4-item hard slicing", async () => {
    const agSessions = Array.from({ length: 35 }, (_, i) => ({
      id: `ag-conv-${String(i + 1).padStart(2, "0")}`,
      sessionId: `ag-conv-${String(i + 1).padStart(2, "0")}`,
      hostId: "antigravity",
      title: i === 20 ? "Exoskeleton Workbench Independent Review" : `反重力对话项目 ${i + 1}`,
      runState: i === 20 ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE",
      updatedAt: new Date(Date.UTC(2026, 11, 25, 10, i, 0)).toISOString(),
      source: "conversation_service",
    }));
    const codexSessions = Array.from({ length: 12 }, (_, i) => ({
      id: `codex-thread-${String(i + 1).padStart(2, "0")}`,
      sessionId: `codex-thread-${String(i + 1).padStart(2, "0")}`,
      hostId: "codex",
      title: `Codex 线程 ${i + 1}`,
      runState: "RUN_STATE_IDLE",
      updatedAt: new Date(Date.UTC(2026, 11, 24, 10, i, 0)).toISOString(),
      workspaceDir,
    }));
    const dshSessions = [
      {
        id: "dsh-main-1",
        sessionId: "dsh-main-1",
        hostId: "dsh",
        title: "DSH 主对话",
        runState: "RUN_STATE_IDLE",
        updatedAt: new Date(Date.UTC(2026, 11, 25, 15, 0, 0)).toISOString(),
        workspaceDir,
      },
    ];
    const receiverSessions = [
      {
        id: "ag-conv-21",
        sessionId: "ag-conv-21",
        hostId: "antigravity",
        title: "反重力 · ag-conv-…21",
        workspaceDir,
        runState: "RUN_STATE_UNKNOWN",
        updatedAt: "2026-12-24T19:00:00.000Z",
      },
    ];

    const handlers = createE2eeStreamHandlers({
      sessionRelay: {
        listAllSessions: async () => ({
          hosts: [
            { hostId: "antigravity", hostName: "Antigravity", online: true, callable: true, supportsCreateLive: true, sessions: agSessions },
            { hostId: "dsh", hostName: "DeepSeek Harness", online: true, callable: true, supportsExistingDirect: true, sessions: dshSessions },
          ],
          sessions: [...agSessions, ...dshSessions],
        }),
      },
      codexMobile: {
        listCodexMobile: async () => ({ ok: true, sessions: codexSessions }),
      },
      projectReceiver: async () => ({ ready: true, sessions: receiverSessions }),
      getActiveWorkspaceDir: () => workspaceDir,
    });

    const mirror = await handlers.onSessionAttach({
      deviceId: "phone-full-list",
      paired: true,
      hostId: "auto",
      sessionId: "",
      workspaceDir: "",
    });
    // All 35 + 12 + 1 = 48 sessions preserved (well above legacy 30 cap and 4-item slices)
    expect(mirror.sessions).toHaveLength(48);
    // Running Antigravity session ranks #1 with real title preserved and workspaceDir merged from receiver
    expect(mirror.sessions[0]).toMatchObject({
      id: "ag-conv-21",
      hostId: "antigravity",
      title: "Exoskeleton Workbench Independent Review",
      workspaceDir,
      runState: "RUN_STATE_RUNNING",
    });
    // Next most recent session (DSH at 15:00) ranks #2
    expect(mirror.sessions[1]).toMatchObject({
      id: "dsh-main-1",
      hostId: "dsh",
    });
    // Codex sessions are all present without being truncated
    expect(mirror.sessions.filter((s: any) => s.hostId === "codex")).toHaveLength(12);
    expect(mirror.sessions.filter((s: any) => s.hostId === "antigravity")).toHaveLength(35);
  });
});
