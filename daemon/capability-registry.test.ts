import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { buildAgentManifest } from "./agent-manifest.mjs";
import {
  BUILTIN_CAPABILITY_REGISTRY,
  CAPABILITY_CATEGORIES,
  buildCapabilityCatalog,
  buildCompactAgentRoutingMap,
  mountCapabilityRegistryRoutes,
} from "./capability-registry.mjs";
import { createHttpWebServerAdapter } from "./server.mjs";

const cleanups: Array<() => Promise<void> | void> = [];

async function startTestServer(webServer: ReturnType<typeof createHttpWebServerAdapter>) {
  const server = http.createServer((req, res) => {
    void webServer.dispatch(req, res);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as { port: number };
  webServer.setAddress("127.0.0.1", addr.port);
  cleanups.push(
    () =>
      new Promise<void>((resolveClose) => {
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  );
  return { origin: `http://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()!(); } catch { /* ignore */ }
  }
});

describe("Unified Human & Agent Capability Registry (daemon/capability-registry.mjs)", () => {
  it("defines all required groups and complete structured fields on every builtin capability", () => {
    expect(CAPABILITY_CATEGORIES.map((c) => c.id)).toEqual([
      "collab_decision",
      "files_preview",
      "mobile_remote",
      "memory_workflow",
      "extensions_eco",
    ]);

    const validSlots = new Set(["widget", "stage_tab", "tool"]);
    const validCategories = new Set(CAPABILITY_CATEGORIES.map((c) => c.id));
    expect(BUILTIN_CAPABILITY_REGISTRY.length).toBeGreaterThanOrEqual(15);

    const seenIds = new Set<string>();
    const forbiddenJargonRe = /review_dispatch|wb_plan|wb_ticket|watchdog_track|handoff_pack|undo\/snapshot|undo\/revert|set_policy|check_policy|register_extension|shells\/|\/api\/|exo_|workflow-loop|check-slop|artifact_check|artifact_track|recall_recipe|send_session|mobile_pair|mobile_status|list_files|frp_status|mobile_relay|usb_ignite|project_resume|spaces\/recipe/i;
    for (const cap of BUILTIN_CAPABILITY_REGISTRY) {
      expect(seenIds.has(cap.id), `Duplicate capability id: ${cap.id}`).toBe(false);
      seenIds.add(cap.id);
      expect(validCategories.has(cap.category)).toBe(true);
      expect(cap.categoryLabel.length).toBeGreaterThan(2);
      expect(cap.title.length).toBeGreaterThan(2);
      expect(cap.summary.length).toBeGreaterThan(8);
      expect(cap.example.length).toBeGreaterThan(6);
      expect(Array.isArray(cap.slotTypes) && cap.slotTypes.length > 0).toBe(true);
      for (const slot of cap.slotTypes) {
        expect(validSlots.has(slot), `Invalid slotType ${slot} on ${cap.id}`).toBe(true);
      }
      expect(cap.humanWhenToUse.length, `Missing humanWhenToUse on ${cap.id}`).toBeGreaterThan(8);
      expect(
        forbiddenJargonRe.test(cap.humanWhenToUse),
        `Internal jargon leaked into humanWhenToUse on ${cap.id}: ${cap.humanWhenToUse}`,
      ).toBe(false);
      expect(cap.whenToUse.length).toBeGreaterThan(8);
      expect(cap.kitDoc).toMatch(/^shells\/[A-Z0-9_]+\.md$/);
      expect(cap.toolRef.length).toBeGreaterThan(4);
      expect(cap.actionHint && typeof cap.actionHint === "object").toBe(true);
    }

    // Covers required key kit docs
    const kitDocs = new Set(BUILTIN_CAPABILITY_REGISTRY.map((c) => c.kitDoc));
    expect(kitDocs.has("shells/EXTENSION_KIT.md")).toBe(true);
    expect(kitDocs.has("shells/ACADEMIC_WRITING_KIT.md")).toBe(true);
    expect(kitDocs.has("shells/WORKFLOW_KIT.md")).toBe(true);
  });

  it("keeps buildCompactAgentRoutingMap strictly <= 250 chars with or without dynamic extensions", () => {
    const base = buildCompactAgentRoutingMap();
    expect(base.length).toBeGreaterThan(80);
    expect(base.length).toBeLessThanOrEqual(250);
    expect(base).toContain("review_dispatch");
    expect(base).toContain("recall_recipe");
    expect(base).toContain("EXTENSION_KIT");
    expect(base).not.toContain("watchdog");
    expect(base).toContain("mobile");
    expect(BUILTIN_CAPABILITY_REGISTRY.some((c) => c.id === "stall_watchdog")).toBe(false);

    const withManyExts = buildCompactAgentRoutingMap({
      extensions: [
        { id: "chemsmith-canvas" },
        { id: "geek-project-manager" },
        { id: "co2-sensor-dashboard" },
        { id: "very-long-fourth-extension-name" },
      ],
    });
    expect(withManyExts.length).toBeLessThanOrEqual(250);
    expect(withManyExts).toContain("\n已装→");
    expect(withManyExts).toContain("+2");
  });

  it("dynamically merges installed extensions, detected compatible ecosystems, and Web-AI bridge sessions", () => {
    const catalog = buildCapabilityCatalog({
      getExtensions: () => ({
        extensions: [
          {
            id: "geek-pm",
            name: "极客项目管理看板",
            slot: "view",
            slotTypes: ["stage_tab", "side_widget", "ai_tool"],
            hostKind: "local_web",
            url: "http://127.0.0.1:4100/",
            replacesDefaultView: "progress",
            boundWorkspaces: ["C:/work/my-repo"],
            whenToUse: "查看极客项目管理任务排期与冲刺燃尽图时打开",
            kitDoc: "shells/EXTENSION_KIT.md",
          },
        ],
        detectedEcosystems: [
          {
            id: "chemsmith",
            name: "ChemSmith 原生化学画板",
            hostKind: "mcp_app",
            nativeParity: true,
            description: "完整原样承载 ChemSmith 化学画板，外骨骼负责群聊、改前快照与一键推手机 PDF",
          },
        ],
      }),
      getWebAiStatus: () => ({
        browserDetected: true,
        cdpConnected: true,
        providers: [{ id: "chatgpt" }, { id: "deepseek" }],
        sessions: [
          { sessionId: "web-ds-1", providerId: "deepseek", label: "DeepSeek 网页版", status: "ready" },
        ],
      }),
    });

    expect(catalog.ok).toBe(true);
    expect(catalog.compactRoutingMap.length).toBeLessThanOrEqual(250);

    const extItem = catalog.items.find((it: any) => it.id === "ext:geek-pm");
    expect(extItem).toBeTruthy();
    expect(extItem.category).toBe("extensions_eco");
    expect(extItem.slotTypes).toEqual(expect.arrayContaining(["stage_tab", "widget", "tool"]));
    expect(extItem.whenToUse).toContain("排期");
    expect(extItem.kitDoc).toBe("shells/EXTENSION_KIT.md");
    expect(extItem.replacesDefaultView).toBe("progress");

    const ecoItem = catalog.items.find((it: any) => it.id === "eco:chemsmith");
    expect(ecoItem).toBeTruthy();
    expect(ecoItem.installed).toBe(false);
    expect(ecoItem.hostKind).toBe("mcp_app");

    const webAiItem = catalog.items.find((it: any) => it.id === "web_ai:deepseek");
    expect(webAiItem).toBeTruthy();
    expect(webAiItem.source).toBe("web_ai");
    expect(webAiItem.available).toBe(true);

    const bridgeBuiltin = catalog.items.find((it: any) => it.id === "browser_web_ai_bridge");
    expect(bridgeBuiltin.statusText).toContain("已连接 1 个网页 AI 会话");

    // Workspace filter excludes boundWorkspaces extensions for other repos
    const otherWsCatalog = buildCapabilityCatalog({
      workspaceDir: "C:/work/other-repo",
      getExtensions: () => [
        {
          id: "geek-pm",
          name: "极客项目管理看板",
          slot: "view",
          url: "http://127.0.0.1:4100/",
          boundWorkspaces: ["C:/work/my-repo"],
        },
      ],
    });
    expect(otherWsCatalog.items.some((it: any) => it.id === "ext:geek-pm")).toBe(false);
  });

  it("mounts GET /api/exoskeleton/capabilities/catalog and stays synced as Single Source of Truth with buildAgentManifest", async () => {
    let denyAccess = false;
    const extProvider = () => ({
      extensions: [
        {
          id: "chemsmith-live",
          name: "ChemSmith 化学画板",
          slot: "view",
          slotTypes: ["stage_tab", "ai_tool"],
          hostKind: "mcp_app",
          url: "http://127.0.0.1:4150/",
          whenToUse: "绘制有机合成反应式、糖化学球图或筛选表时原样调用",
          kitDoc: "shells/EXTENSION_KIT.md",
        },
      ],
    });
    const webAiProvider = async () => ({
      ok: true,
      browsers: {
        platform: "win32",
        count: 2,
        preferred: { id: "edge", name: "Microsoft Edge", path: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" },
        available: [
          { id: "edge", name: "Microsoft Edge", path: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" },
          { id: "chrome", name: "Google Chrome", path: "C:/Program Files/Google/Chrome/Application/chrome.exe" },
        ],
      },
      cdp: { connected: false, port: 19222 },
      providers: [{ id: "chatgpt", connected: false }, { id: "qwen", connected: false }],
      sessions: [],
    });

    const webServer = createHttpWebServerAdapter();
    const mounted = mountCapabilityRegistryRoutes(webServer, {
      checkAccess: () => (denyAccess ? { ok: false, status: 403, error: "仅允许本机访问" } : { ok: true, status: 200, error: "" }),
      getExtensions: extProvider,
      getWebAiStatus: webAiProvider,
    });
    cleanups.push(() => mounted.dispose());
    const { origin } = await startTestServer(webServer);

    const res = await fetch(`${origin}/api/exoskeleton/capabilities/catalog`);
    expect(res.status).toBe(200);
    const catalog = await res.json();
    expect(catalog.ok).toBe(true);
    expect(catalog.categories).toHaveLength(5);
    expect(catalog.compactRoutingMap.length).toBeLessThanOrEqual(250);
    expect(catalog.items.some((i: any) => i.id === "ext:chemsmith-live")).toBe(true);
    expect(catalog.webAiSummary?.browserDetected).toBe(true);
    expect(catalog.webAiSummary?.detectedBrowsers).toEqual(["Microsoft Edge", "Google Chrome"]);
    expect(catalog.webAiSummary?.supportedProviders).toEqual(
      expect.arrayContaining(["ChatGPT", "Claude", "Gemini", "DeepSeek", "Kimi", "豆包", "通义千问"]),
    );
    const bridgeItem = catalog.items.find((i: any) => i.id === "browser_web_ai_bridge");
    expect(bridgeItem.statusText).toContain("Microsoft Edge");
    expect(bridgeItem.statusText).not.toContain("未检测到本机浏览器");
    expect(bridgeItem.humanWhenToUse).toBeTruthy();

    // Query filters work cleanly
    const filteredRes = await fetch(`${origin}/api/exoskeleton/capabilities/catalog?category=files_preview&slotType=stage_tab`);
    expect(filteredRes.status).toBe(200);
    const filtered = await filteredRes.json();
    expect(filtered.items.length).toBeGreaterThan(0);
    expect(filtered.items.every((i: any) => i.category === "files_preview" && i.slotTypes.includes("stage_tab"))).toBe(true);

    // Same source of truth powers buildAgentManifest
    const manifest = await buildAgentManifest({
      getExtensionsSummary: extProvider,
      getWebAiStatus: webAiProvider,
    });
    expect(manifest.compactRoutingMap).toBe(catalog.compactRoutingMap);
    expect(manifest.compactRoutingMap.length).toBeLessThanOrEqual(250);
    expect(manifest.capabilityCatalog.count).toBe(catalog.count);
    expect(manifest.capabilityCatalog.items.map((i: any) => i.id)).toEqual(catalog.items.map((i: any) => i.id));
    expect(manifest.capabilities.extensions[0].whenToUse).toContain("有机合成反应式");
    expect(manifest.capabilities.extensions[0].kitDoc).toBe("shells/EXTENSION_KIT.md");

    // 405 & 403 guards
    expect((await fetch(`${origin}/api/exoskeleton/capabilities/catalog`, { method: "POST" })).status).toBe(405);
    denyAccess = true;
    expect((await fetch(`${origin}/api/exoskeleton/capabilities/catalog`)).status).toBe(403);
  });
});
