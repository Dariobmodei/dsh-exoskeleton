import { execFileSync } from "node:child_process";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_DESIGN_CONTRACT,
  AGENT_MANIFEST_PATH,
  buildAgentManifest,
  mountAgentManifestRoutes,
} from "./agent-manifest.mjs";
import { BUILTIN_MATURITY_MANIFEST, mountExtensionSlotRoutes } from "./extension-slots.mjs";
import { MCP_HTTP_TOOLS } from "./mcp-http-routes.mjs";
import { mountPolicyRoutes } from "./policy-rules.mjs";
import { createHttpWebServerAdapter } from "./server.mjs";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Exo Test",
      GIT_AUTHOR_EMAIL: "test@exoskeleton.local",
      GIT_COMMITTER_NAME: "Exo Test",
      GIT_COMMITTER_EMAIL: "test@exoskeleton.local",
    },
  }).trim();
}

async function startTestServer(webServer: ReturnType<typeof createHttpWebServerAdapter>) {
  const server = http.createServer((req, res) => {
    void webServer.dispatch(req, res);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const addr = server.address() as { port: number };
  webServer.setAddress("127.0.0.1", addr.port);
  cleanups.push(
    () =>
      new Promise<void>((resolveClose) => {
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  );
  return { origin: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* ignore cleanup errors */
    }
  }
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore temp removal errors */
    }
  }
});

describe("Agent Omniscience Manifest (daemon/agent-manifest.mjs)", () => {
  it("exposes full designContract, every real MCP primitive op with intent mappings, and loopback HTTP routes", async () => {
    const manifest = await buildAgentManifest({
      origin: "http://127.0.0.1:12005",
      version: "0.7.0",
    });

    expect(manifest.ok).toBe(true);
    expect(manifest.readOnly).toBe(true);
    expect(manifest.designContract).toEqual(AGENT_DESIGN_CONTRACT);
    expect(manifest.designContract.coreLaw).toContain("对人类注意力保持克制");
    expect(manifest.designContract.coreLaw).toContain("对 Agent 必须保持全知");
    expect(manifest.designContract.noModelWheelchair.principle).toContain("给小模型脚手架，给大模型工具");
    expect(manifest.designContract.truthfulnessRedLines.some((r: string) => r.includes("自签验收 pass"))).toBe(true);
    expect(manifest.designContract.truthfulnessRedLines.some((r: string) => r.includes("假绿灯"))).toBe(true);

    // Every real op exposed in MCP_HTTP_TOOLS must exist in manifest.primitives.tools
    expect(manifest.primitives.count).toBe(4);
    for (const tool of MCP_HTTP_TOOLS) {
      const entry = (manifest.primitives.tools as Record<string, { ops: Array<{ op: string; summary: string; userIntents: string[]; keyArgs?: string[] }> }>)[tool.name];
      expect(entry, `Missing primitive ${tool.name}`).toBeTruthy();
      const documentedOps = new Set(entry.ops.map((o) => o.op));
      const schemaEnum = (tool.inputSchema?.properties as { op?: { enum?: string[] } })?.op?.enum ?? [];
      for (const op of schemaEnum) {
        expect(documentedOps.has(op), `Missing op ${tool.name}.${op} in manifest`).toBe(true);
      }
      for (const item of entry.ops) {
        expect(schemaEnum).toContain(item.op);
        for (const key of item.keyArgs ?? []) {
          expect(Object.hasOwn(tool.inputSchema.properties, key), `${tool.name}.${item.op} undeclared ${key}`).toBe(true);
        }
        expect(item.summary.length).toBeGreaterThan(4);
        expect(Array.isArray(item.userIntents) && item.userIntents.length > 0).toBe(true);
      }
    }

    const bus = MCP_HTTP_TOOLS.find(t => t.name === "exo_bus");
    expect(bus?.inputSchema.properties).toHaveProperty("wake.enum", ["existing", "queue"]);
    expect(MCP_HTTP_TOOLS.find(t => t.name === "exo_organ")?.description).toContain("project-team");
    // Also covers newly added omniscience & blind-review ops
    const busOps = manifest.primitives.tools.exo_bus.ops.map((o) => o.op);
    const organOps = manifest.primitives.tools.exo_organ.ops.map((o) => o.op);
    expect(busOps).toContain("manifest");
    expect(organOps).toContain("review_dispatch");

    // Key natural-language intent mappings required by specification
    const intents = manifest.primitives.intentIndex;
    expect(intents.some((i) => i.exampleUtterance.includes("照上次的来") && i.op === "recall_recipe")).toBe(true);
    expect(intents.some((i) => i.exampleUtterance.includes("两个不同模型盲审") && i.op === "review_dispatch")).toBe(true);
    expect(intents.some((i) => i.exampleUtterance.includes("汇总几个项目") && i.op === "overview")).toBe(true);
    expect(intents.some((i) => i.exampleUtterance.includes("别额外花钱") && i.op === "set_policy")).toBe(true);
    expect(intents.some((i) => i.exampleUtterance.includes("回到上次那个项目") && i.op === "project_resume")).toBe(true);
    expect(intents.some((i) => i.exampleUtterance.includes("3D 预览面板") && i.op === "register_extension")).toBe(true);

    // Static catalog stays vendor/model-neutral and free of hardcoded schedule clock times
    const staticText = JSON.stringify({
      designContract: manifest.designContract,
      primitives: manifest.primitives,
      routes: manifest.routes,
    });
    expect(staticText).not.toContain("DS Flash");
    expect(staticText).not.toContain("今晚十点");

    // Loopback HTTP route map resolves full URLs when origin is known
    expect(manifest.routes.baseUrl).toBe("http://127.0.0.1:12005");
    expect(manifest.routes.loopbackOnly).toBe(true);
    expect(
      manifest.routes.groups.discovery.some(
        (r: { path: string; url: string }) =>
          r.path === AGENT_MANIFEST_PATH && r.url === `http://127.0.0.1:12005${AGENT_MANIFEST_PATH}`,
      ),
    ).toBe(true);
    expect(
      manifest.routes.groups.reviewAndGuard.some(
        (r: { path: string }) => r.path === "/api/exoskeleton/review/dispatch",
      ),
    ).toBe(true);
    const extRoutes = manifest.routes.groups.extensionsAndOrgans.map((r: { method: string; path: string }) => `${r.method} ${r.path}`);
    expect(extRoutes).toEqual(
      expect.arrayContaining([
        "GET /api/exoskeleton/extensions/view",
        "POST /api/exoskeleton/extensions/replace-view",
        "DELETE /api/exoskeleton/extensions/:id",
      ]),
    );
  });

  it("aggregates real builtin maturity, all 4 extension slots, and replaces relationships dynamically", async () => {
    const exoHome = makeTemp("exo-manifest-ext-");
    const webServer = createHttpWebServerAdapter();
    const extSlots = mountExtensionSlotRoutes(webServer, {
      exoHome,
      getOrigin: () => "http://127.0.0.1:12005",
      sendJson: () => {},
      readJsonBody: async () => ({}),
    });
    cleanups.push(() => extSlots.dispose());

    // Register extensions across all 4 slots including preview replacement & disk persistence
    expect(
      extSlots.registerExtension({
        id: "friend-3d-preview",
        name: "朋友的 3D 实时预览面板",
        slot: "view",
        replaces: "preview",
        url: "http://127.0.0.1:4179/",
        description: "支持 3D 模型与工程目录分类预览",
        persist: true,
      }).ok,
    ).toBe(true);
    expect(
      extSlots.registerExtension({
        id: "chem-checker-organ",
        name: "有机化学核验器官",
        slot: "organ",
        endpoint: "http://127.0.0.1:4180/rpc",
        capabilities: ["chem.verify"],
      }).ok,
    ).toBe(true);
    expect(
      extSlots.registerExtension({
        id: "local-indexer-tool",
        name: "本地代码索引工具",
        slot: "tool",
        endpoint: "http://127.0.0.1:4181/rpc",
      }).ok,
    ).toBe(true);
    expect(
      extSlots.registerExtension({
        id: "gpu-meter-widget",
        name: "显存监控小组件",
        slot: "panel_widget",
        url: "http://127.0.0.1:4182/widget",
      }).ok,
    ).toBe(true);

    const manifest = await buildAgentManifest({
      exoHome,
      getExtensionsSummary: () => extSlots.listExtensions(),
      getHotOrganIds: () => ["war-room", "adaptive-swarm", "workflow-loop"],
      getCapabilities: () => ({ coreCapabilities: ["preview.multiType", "exocortex.threeTrack"] }),
    });

    const cap = manifest.capabilities;
    expect(cap.status).toBe("ok");
    expect(cap.builtinCount).toBe(BUILTIN_MATURITY_MANIFEST.length);
    expect(cap.extensionCount).toBe(4);
    expect(cap.bySlot.view.map((e: { id: string }) => e.id)).toEqual(["friend-3d-preview"]);
    expect(cap.bySlot.organ.map((e: { id: string }) => e.id)).toEqual(["chem-checker-organ"]);
    expect(cap.bySlot.tool.map((e: { id: string }) => e.id)).toEqual(["local-indexer-tool"]);
    expect(cap.bySlot.panel_widget.map((e: { id: string }) => e.id)).toEqual(["gpu-meter-widget"]);

    const expectedVerified = BUILTIN_MATURITY_MANIFEST.filter((b) => b.maturity === "verified_production").length;
    const expectedProto = BUILTIN_MATURITY_MANIFEST.filter((b) => b.maturity === "prototype").length;
    expect(cap.maturityCounts).toEqual({
      verified_production: expectedVerified,
      prototype: expectedProto,
      external_plugin: 4,
    });

    // Builtin preview prototype reflects active replacement by friend-3d-preview
    const previewBuiltin = cap.builtin.find((b: { id: string }) => b.id === "preview.builtin_viewer");
    expect(previewBuiltin?.maturity).toBe("prototype");
    expect(previewBuiltin?.replacedBy).toEqual(["friend-3d-preview"]);
    expect(cap.replacements).toEqual([
      {
        target: "preview",
        replacedBy: ["friend-3d-preview"],
        builtinIds: ["preview.builtin_viewer"],
      },
    ]);

    // Unregistering immediately clears replacement
    extSlots.unregisterExtension({ id: "friend-3d-preview" });
    const afterUnreg = await buildAgentManifest({
      getExtensionsSummary: () => extSlots.listExtensions(),
    });
    expect(afterUnreg.capabilities.replacements).toEqual([]);
    expect(
      afterUnreg.capabilities.builtin.find((b: { id: string }) => b.id === "preview.builtin_viewer")?.replacedBy,
    ).toEqual([]);

    // Fallback disk read when getExtensionsSummary is omitted
    writeFileSync(
      join(exoHome, "extensions", "disk-only-view.json"),
      JSON.stringify({
        id: "disk-only-view",
        name: "落盘视图",
        slot: "view",
        replaces: "preview",
        url: "http://127.0.0.1:4199/",
      }),
      "utf8",
    );
    const diskOnly = await buildAgentManifest({ exoHome });
    expect(diskOnly.capabilities.extensionCount).toBe(1);
    expect(diskOnly.capabilities.extensions[0].id).toBe("disk-only-view");
  });

  it("aggregates real liveSnapshot across hosts/models, workspaces, mobile (secret-free), policies, and real Git undo with zero side effects", async () => {
    const root = makeTemp("exo-manifest-live-");
    const exoHome = join(root, "home");
    const wsA = join(root, "Project-Alpha");
    const wsB = join(root, "Project-Beta");
    mkdirSync(exoHome, { recursive: true });
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    // Set up real Git repo in wsA with 1 initial commit + 1 dirty uncommitted file
    runGitSync(wsA, ["init"]);
    writeFileSync(join(wsA, "README.md"), "# Project Alpha\n", "utf8");
    runGitSync(wsA, ["add", "README.md"]);
    runGitSync(wsA, ["commit", "-m", "init alpha"]);
    writeFileSync(join(wsA, "draft.txt"), "uncommitted draft\n", "utf8");

    // Set up real policy ledger with active rule, quiet window, and noExtraCost=true
    const policyServer = createHttpWebServerAdapter();
    const policyLedger = mountPolicyRoutes(policyServer, {
      exoHome,
      sendJson: () => {},
      readJsonBody: async () => ({}),
    });
    cleanups.push(() => policyLedger.dispose());
    policyLedger.updatePolicy({
      action: "add_rule",
      rule: {
        project: "Project-Alpha",
        mode: "wait_human_after_done",
        text: "Project-Alpha 本轮完成后停下等我确认",
        preferredModel: "deepseek-flash",
      },
      quietWindow: {
        enabled: true,
        untilIso: new Date(Date.now() + 3_600_000).toISOString(),
        label: "两小时深度专注",
      },
      resourceBounds: {
        noExtraCost: true,
        budgetNote: "仅使用已订阅额度",
        confirmBeforeExternalShare: true,
      },
    });
    policyLedger.routeNotification({
      project: "Project-Alpha",
      kind: "decision",
      title: "配色方案确认",
      summary: "等待专注时段结束后汇总",
    });

    const manifest = await buildAgentManifest({
      exoHome,
      origin: "http://127.0.0.1:12005",
      getPort: () => 12005,
      startedAtMs: Date.now() - 12_000,
      getActiveWorkspaceDir: () => wsA,
      getConnectedShells: () => [
        {
          hostId: "antigravity",
          hostName: "Antigravity",
          connected: true,
          callable: true,
          capabilities: ["ui.embedPane", "mcp.tools"],
          provides: [{ id: "session.sendMessage" }],
        },
        {
          hostId: "dsh",
          hostName: "DeepSeek Harness",
          connected: true,
          callable: true,
          capabilities: ["ui.sidePane", "host.spawnSession"],
          provides: [{ id: "session.list" }, { id: "session.sendMessage" }, { id: "desktop.cua" }],
        },
      ],
      getAntigravityApi: () => ({ hasCredentials: () => true }),
      listAllSessions: async () => ({
        ok: true,
        hosts: [
          {
            hostId: "antigravity",
            hostName: "Antigravity",
            online: true,
            supportsCreateLive: true,
            supportsExistingDirect: false,
            supportsExistingHookInject: true,
            source: "conversation_service",
            models: [
              { id: "flash", label: "Flash (均衡快速)" },
              { id: "pro", label: "Pro (深度推理)" },
            ],
            sessions: [{ id: "agy-1", title: "主会话" }],
          },
          {
            hostId: "dsh",
            hostName: "DeepSeek Harness",
            online: true,
            supportsCreateLive: true,
            supportsExistingDirect: true,
            supportsExistingHookInject: false,
            source: "host_rpc",
            models: [
              { id: "deepseek-flash", provider: "deepseek", label: "DS Flash (DeepSeek)" },
              { id: "deepseek-reasoner", provider: "deepseek", label: "DeepSeek R1" },
            ],
            sessions: [{ id: "dsh-1", title: "后端任务" }, { id: "dsh-2", title: "评审会话" }],
          },
        ],
      }),
      getWorkspacesOverview: () => ({
        ok: true,
        projects: [
          { workspaceDir: wsA, projectName: "Project-Alpha", pendingCount: 2, inReviewCount: 1, inProgressCount: 2, openDraftsCount: 3 },
          { workspaceDir: wsB, projectName: "Project-Beta", pendingCount: 1, inReviewCount: 2, inProgressCount: 0, openDraftsCount: 1 },
        ],
        needHumanByProject: [
          {
            workspaceDir: wsA,
            projectName: "Project-Alpha",
            questions: [
              { questionId: "Q1", snoozed: false },
              { questionId: "Q2", snoozed: true },
            ],
            reviewConflicts: [{ compareId: "RC-1", topic: "架构选型分歧" }],
          },
          {
            workspaceDir: wsB,
            projectName: "Project-Beta",
            questions: [{ questionId: "Q3", snoozed: false }],
            reviewConflicts: [],
          },
        ],
        pendingMemoryProposals: [{ id: "MP-1", status: "pending" }],
      }),
      getUnreadHandoffs: (wsDir: string) => (wsDir === wsA ? [{ noteId: "H-1" }] : []),
      getRemoteStatus: () => ({
        ok: true,
        hostId: "pc-lab",
        lanUrls: ["http://192.168.1.8:12005"],
        usbUrl: "http://127.0.0.1:12005",
        remoteUrls: ["https://demo.trycloudflare.com"],
        discoveryPort: 8956,
        cloudflare: { running: true },
        e2ee: { enabled: true, keyId: "kid-public-01", e2eeKey: "SUPER_SECRET_E2EE_KEY_DO_NOT_LEAK" },
        token: "SUPER_SECRET_BEARER_TOKEN_DO_NOT_LEAK",
      }),
      getStateSnapshot: () => ({
        mobileCompanion: {
          companionLinkState: { status: "connected" },
          knownDevices: [{ id: "phone-1", online: true }],
        },
      }),
      getPolicies: () => policyLedger.getPolicies(),
      getSafetyStatus: () => ({
        halted: false,
        budgetTripped: false,
        executionAllowed: true,
        blockReason: "",
      }),
    });

    const live = manifest.liveSnapshot;
    expect(live.snapshotHealth.overall).toBe("ok");
    expect(live.snapshotHealth.degradedSources).toEqual([]);

    // 1. Hosts & borrowable models
    expect(live.hostsAndModels.onlineHostCount).toBe(2);
    expect(live.hostsAndModels.callableHostCount).toBe(2);
    expect(live.hostsAndModels.totalSessionCount).toBe(3);
    expect(live.hostsAndModels.borrowableModelCount).toBe(4);
    expect(live.hostsAndModels.borrowableModels.some((m: { hostId: string; id: string }) => m.hostId === "dsh" && m.id === "deepseek-flash")).toBe(true);

    // 2. Workspaces & counts
    expect(live.workspaces.activeWorkspaceDir).toBe(wsA);
    expect(live.workspaces.workspaceCount).toBe(2);
    expect(live.workspaces.totals).toEqual({
      pendingDecisionCount: 2, // Q1 (wsA active) + Q3 (wsB active); Q2 is snoozed
      snoozedDecisionCount: 1,
      inReviewTicketCount: 3, // 1 + 2
      reviewConflictCount: 1, // RC-1
      pendingReviewCount: 4, // 3 inReview + 1 reviewConflict
      pendingMemoryProposalCount: 1,
      unreadHandoffCount: 1,
      inProgressTicketCount: 2,
      openDraftsCount: 4,
    });

    // 3. Mobile companion (online + paired + ZERO secret leakage)
    expect(live.mobileCompanion.status).toBe("ok");
    expect(live.mobileCompanion.online).toBe(true);
    expect(live.mobileCompanion.paired).toBe(true);
    expect(live.mobileCompanion.pairingReady).toBe(true);
    expect(live.mobileCompanion.onlineDeviceCount).toBe(1);
    expect(live.mobileCompanion.e2eeEnabled).toBe(true);
    expect(live.mobileCompanion.keyId).toBe("kid-public-01");
    expect(live.mobileCompanion.cloudflareRunning).toBe(true);
    const serialized = JSON.stringify(manifest);
    expect(serialized).not.toContain("SUPER_SECRET_E2EE_KEY_DO_NOT_LEAK");
    expect(serialized).not.toContain("SUPER_SECRET_BEARER_TOKEN_DO_NOT_LEAK");

    // 4. Policies (read-only: held alerts are NOT consumed)
    expect(live.policies.status).toBe("ok");
    expect(live.policies.activeRuleCount).toBe(1);
    expect(live.policies.quietWindow.currentlyActive).toBe(true);
    expect(live.policies.quietWindow.label).toBe("两小时深度专注");
    expect(live.policies.quietWindow.heldCount).toBe(1);
    expect(live.policies.resourceBounds.noExtraCost).toBe(true);
    expect(policyLedger.getPolicies().quietWindow.heldCount).toBe(1);

    // 5. Real Git undo snapshot (dirty worktree with HEAD -> worktree_dirty, zero side effects)
    expect(live.gitUndo.status).toBe("ok");
    expect(live.gitUndo.isGitRepo).toBe(true);
    expect(live.gitUndo.available).toBe(true);
    expect(live.gitUndo.canUndo).toBe(true);
    expect(live.gitUndo.undoKind).toBe("worktree_dirty");
    expect(live.gitUndo.dirtyCount).toBe(1);
    expect(runGitSync(wsA, ["status", "--porcelain"])).toContain("draft.txt");
    expect(runGitSync(wsA, ["stash", "list"])).toBe("");

    // After committing draft.txt, Git undo switches to commit_revert (2nd commit is revertable)
    runGitSync(wsA, ["add", "draft.txt"]);
    runGitSync(wsA, ["commit", "-m", "add draft"]);
    const afterCommit = await buildAgentManifest({ workspaceDir: wsA });
    expect(afterCommit.liveSnapshot.gitUndo.isGitRepo).toBe(true);
    expect(afterCommit.liveSnapshot.gitUndo.clean).toBe(true);
    expect(afterCommit.liveSnapshot.gitUndo.canUndo).toBe(true);
    expect(afterCommit.liveSnapshot.gitUndo.undoKind).toBe("commit_revert");
    expect(afterCommit.liveSnapshot.gitUndo.revertableCommitCount).toBe(1);
    expect(afterCommit.liveSnapshot.gitUndo.latestCommit?.title).toBe("add draft");

    // Non-Git workspace wsB accurately reports isGitRepo=false, canUndo=false
    const nonGit = await buildAgentManifest({ workspaceDir: wsB });
    expect(nonGit.liveSnapshot.gitUndo.status).toBe("ok");
    expect(nonGit.liveSnapshot.gitUndo.isGitRepo).toBe(false);
    expect(nonGit.liveSnapshot.gitUndo.canUndo).toBe(false);
    expect(nonGit.liveSnapshot.gitUndo.undoKind).toBe("none");
  });

  it("handles empty state cleanly and isolates single-source errors/timeouts without crashing the manifest", async () => {
    // 1. Completely empty deps -> clean empty/unavailable defaults, ok=true
    const empty = await buildAgentManifest({});
    expect(empty.ok).toBe(true);
    expect(empty.liveSnapshot.snapshotHealth.overall).toBe("ok");
    expect(empty.liveSnapshot.hostsAndModels.onlineHostCount).toBe(0);
    expect(empty.liveSnapshot.workspaces.workspaceCount).toBe(0);
    expect(empty.liveSnapshot.mobileCompanion.status).toBe("unavailable");
    expect(empty.liveSnapshot.policies.status).toBe("unavailable");
    expect(empty.liveSnapshot.gitUndo.status).toBe("unavailable");
    expect(empty.liveSnapshot.gitUndo.canUndo).toBe(false);

    // 2. Failing & timing-out live sources degrade individually while healthy sections remain intact
    const degraded = await buildAgentManifest({
      sourceTimeoutMs: 120,
      getActiveWorkspaceDir: () => "C:/fake-healthy-ws",
      getWorkspacesOverview: () => ({
        ok: true,
        projects: [{ workspaceDir: "C:/fake-healthy-ws", projectName: "Healthy", pendingCount: 1, inReviewCount: 0, inProgressCount: 1, openDraftsCount: 0 }],
        needHumanByProject: [{ workspaceDir: "C:/fake-healthy-ws", questions: [{ questionId: "Q-OK", snoozed: false }], reviewConflicts: [] }],
        pendingMemoryProposals: [],
      }),
      listAllSessions: () => new Promise(() => { /* never settles -> triggers timeout */ }),
      getPolicies: () => { throw new Error("policy disk locked"); },
      getRemoteStatus: async () => { throw new Error("tunnel socket unavailable"); },
      getGitUndoStatus: async () => { throw new Error("git binary crashed"); },
    });

    expect(degraded.ok).toBe(true);
    expect(degraded.liveSnapshot.snapshotHealth.overall).toBe("degraded");
    expect(degraded.liveSnapshot.snapshotHealth.degradedSources).toEqual(
      expect.arrayContaining(["hostsAndModels", "mobileCompanion", "policies", "gitUndo"]),
    );
    expect(degraded.liveSnapshot.hostsAndModels.status).toBe("degraded");
    expect(degraded.liveSnapshot.hostsAndModels.degradedReason).toContain("超时");
    expect(degraded.liveSnapshot.policies.status).toBe("degraded");
    expect(degraded.liveSnapshot.policies.degradedReason).toContain("policy disk locked");
    expect(degraded.liveSnapshot.mobileCompanion.status).toBe("degraded");
    expect(degraded.liveSnapshot.gitUndo.status).toBe("degraded");
    expect(degraded.liveSnapshot.gitUndo.canUndo).toBe(false);

    // Healthy workspaces & builtin capabilities still succeed
    expect(degraded.liveSnapshot.workspaces.status).toBe("ok");
    expect(degraded.liveSnapshot.workspaces.totals.pendingDecisionCount).toBe(1);
    expect(degraded.capabilities.status).toBe("ok");
    expect(degraded.capabilities.builtinCount).toBeGreaterThan(0);
  });

  it("mounts GET /api/exoskeleton/agent/manifest with access gate, method check, workspaceDir query, and clean dispose", async () => {
    const wsActive = makeTemp("exo-manifest-ws-a-");
    const wsOther = makeTemp("exo-manifest-ws-b-");
    runGitSync(wsOther, ["init"]);
    writeFileSync(join(wsOther, "a.txt"), "hello", "utf8");
    runGitSync(wsOther, ["add", "a.txt"]);
    runGitSync(wsOther, ["commit", "-m", "first"]);
    writeFileSync(join(wsOther, "b.txt"), "dirty", "utf8");

    let denyNext = false;
    const webServer = createHttpWebServerAdapter();
    const mounted = mountAgentManifestRoutes(webServer, {
      getOrigin: () => webServer.getOrigin(),
      getPort: () => webServer.port,
      getActiveWorkspaceDir: () => wsActive,
      checkAccess: () => (denyNext ? { ok: false, status: 403, error: "仅允许本机访问" } : { ok: true, status: 200, error: "" }),
      resolveWorkspace: ({ workspaceDir }: { workspaceDir?: string }) => {
        if (workspaceDir === "INVALID_WS") {
          return { ok: false, status: 400, reason: "invalid_workspace", error: "无效工作区路径" };
        }
        return { ok: true, workspaceDir };
      },
    });
    cleanups.push(() => mounted.dispose());
    const { origin } = await startTestServer(webServer);

    // 1. Standard GET returns 200 JSON with full manifest & no-store cache header
    const res = await fetch(`${origin}${AGENT_MANIFEST_PATH}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.routes.baseUrl).toBe(origin);
    expect(data.liveSnapshot.workspaces.activeWorkspaceDir).toBe(wsActive);
    expect(data.liveSnapshot.gitUndo.isGitRepo).toBe(false);

    // 2. Query ?workspaceDir= inspects requested workspace's Git undo without mutating activeWorkspaceDir
    const resOther = await fetch(`${origin}${AGENT_MANIFEST_PATH}?workspaceDir=${encodeURIComponent(wsOther)}`);
    expect(resOther.status).toBe(200);
    const dataOther = await resOther.json();
    expect(dataOther.liveSnapshot.workspaces.activeWorkspaceDir).toBe(wsActive);
    expect(dataOther.liveSnapshot.workspaces.targetWorkspaceDir).toBe(wsOther);
    expect(dataOther.liveSnapshot.gitUndo.isGitRepo).toBe(true);
    expect(dataOther.liveSnapshot.gitUndo.canUndo).toBe(true);
    expect(dataOther.liveSnapshot.gitUndo.undoKind).toBe("worktree_dirty");

    // 3. Invalid workspaceDir rejected cleanly with 400
    const resBadWs = await fetch(`${origin}${AGENT_MANIFEST_PATH}?workspaceDir=INVALID_WS`);
    expect(resBadWs.status).toBe(400);
    const badWsBody = await resBadWs.json();
    expect(badWsBody.ok).toBe(false);
    expect(badWsBody.reason).toBe("invalid_workspace");

    // 4. Non-GET method returns 405 with Allow: GET
    const resPost = await fetch(`${origin}${AGENT_MANIFEST_PATH}`, { method: "POST" });
    expect(resPost.status).toBe(405);
    expect(resPost.headers.get("allow")).toBe("GET");

    // 5. Access gate rejection returns 403
    denyNext = true;
    const resDenied = await fetch(`${origin}${AGENT_MANIFEST_PATH}`);
    expect(resDenied.status).toBe(403);
    denyNext = false;

    // 6. Programmatic buildManifest helper works directly & ?compact=1 stays strictly under 22KB
    const direct = await mounted.buildManifest({ workspaceDir: wsOther });
    expect(direct.ok).toBe(true);
    expect(direct.liveSnapshot.gitUndo.canUndo).toBe(true);

    const compactRes = await fetch(`${origin}${AGENT_MANIFEST_PATH}?compact=1`);
    expect(compactRes.status).toBe(200);
    const compactRaw = await compactRes.text();
    expect(Buffer.byteLength(compactRaw, "utf8")).toBeLessThan(6 * 1024);
    const compactData = JSON.parse(compactRaw);
    expect(compactData.ok).toBe(true);
    expect(compactData.compact).toBe(true);
    expect(compactData.compactRoutingMap.length).toBeLessThanOrEqual(250);
    expect(compactData.compactRoutingMap).not.toContain("watchdog");
    expect(Array.isArray(compactData.capabilityCatalog?.items) && compactData.capabilityCatalog.items.length >= 15).toBe(true);
    expect(compactData.capabilityCatalog.items[0]).toEqual(
      expect.objectContaining({
        id: expect.any(String),
        title: expect.any(String),
        category: expect.any(String),
        available: expect.any(Boolean),
      }),
    );
    expect(compactData.liveSnapshot).toEqual(
      expect.objectContaining({
        onlineHosts: expect.any(Array),
        installedExtensions: expect.any(Array),
        detectedEcosystems: expect.any(Array),
      }),
    );
    expect(compactData.liveSnapshot.watchdog).toBeUndefined();
    expect(compactData.primitives).toBeUndefined();

    // Compact manifest deduplicates onlineHosts[].models cleanly by provider + id
    const dedupCompact = await buildAgentManifest({
      compact: true,
      listAllSessions: async () => ({
        ok: true,
        hosts: [
          {
            hostId: "dsh",
            hostName: "DSH",
            online: true,
            callable: true,
            models: [
              { id: "deepseek-chat", provider: "deepseek", label: "DeepSeek Chat" },
              { id: "deepseek-chat", provider: "deepseek", label: "DeepSeek Chat duplicate" },
              { id: "deepseek-chat", provider: "siliconflow", label: "SiliconFlow DeepSeek Chat" },
              { id: "o3", label: "o3" },
            ],
            sessions: [],
          },
        ],
      }),
    });
    expect(dedupCompact.liveSnapshot.onlineHosts[0].models).toEqual([
      { id: "deepseek-chat", provider: "deepseek" },
      { id: "deepseek-chat", provider: "siliconflow" },
      { id: "o3" },
    ]);

    // Explicit ?compact=1&full=1 overrides back to full manifest
    const fullOverrideRes = await fetch(`${origin}${AGENT_MANIFEST_PATH}?compact=1&full=1`);
    expect(fullOverrideRes.status).toBe(200);
    const fullOverride = await fullOverrideRes.json();
    expect(fullOverride.compact).toBeUndefined();
    expect(fullOverride.primitives?.count).toBe(4);

    // 7. Dispose unregisters route cleanly -> 404
    mounted.dispose();
    const resGone = await fetch(`${origin}${AGENT_MANIFEST_PATH}`);
    expect(resGone.status).toBe(404);
  });
});
