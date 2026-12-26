import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildPlanToc, generateSectionSlug, MAX_QUICK_PREVIEW_HTML_BYTES } from "./plan-shortcuts.mjs";
import { scanAntigravityBrainSessions } from "./mobile-host-routes.mjs";
import { startExoskeletonDaemon } from "./server.mjs";

const tempDirs: string[] = [];
const liveDaemons: Array<{ close: () => Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (liveDaemons.length > 0) {
    const d = liveDaemons.pop();
    if (d) await d.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
});

describe("wb_plan shortcuts (toc/list, quick, simplified commit) & live surface integration", () => {
  it("generates stable readable slugs and keeps buildPlanToc strictly under 3 KB even for large blueprints", () => {
    expect(generateSectionSlug("Auth Flow v2")).toBe("auth-flow-v2");
    expect(generateSectionSlug("Auth Flow v2")).toBe("auth-flow-v2");
    const zhSlug = generateSectionSlug("首页极简排版方案");
    expect(zhSlug).toBe(generateSectionSlug("首页极简排版方案"));
    expect(zhSlug).toMatch(/^sec-[0-9a-f]{8}$/);
    const mixedSlug = generateSectionSlug("ChemSmith 渲染器优化");
    expect(mixedSlug).toMatch(/^chemsmith-[0-9a-f]{8}$/);

    const hugeNodes = Array.from({ length: 60 }, (_, i) => ({
      id: `section-long-${i + 1}`,
      title: `超长章节标题测试编号 ${i + 1}`,
      summary: "这是一段非常详细的方案正文描述用于验证目录接口的体积极限裁剪机制。".repeat(20),
      notes: [{ id: `N-${i}`, text: "批注", at: "2026-12-25T10:00:00Z" }],
      previewVersionId: i % 3 === 0 ? `prev-${i}` : undefined,
    }));
    const toc = buildPlanToc(
      {
        workspaceDir: "C:/demo/workspace",
        blueprint: {
          title: "超大蓝图压测",
          version: 9,
          nodes: hugeNodes,
          scratchpad: Array.from({ length: 20 }, (_, i) => ({
            id: `D-${i}`,
            topic: `section-long-${i + 1}`,
            summary: "待定想法草稿内容重复填充测试".repeat(12),
            recordedAt: "2026-12-25T10:00:00Z",
          })),
        },
        previews: {
          versions: Array.from({ length: 12 }, (_, i) => ({
            versionId: `v-${i + 1}`,
            label: `预览版本 ${i + 1}`,
            kind: "web",
          })),
        },
      },
      "C:/demo/workspace",
    );
    expect(toc.ok).toBe(true);
    expect(toc.nodeCount).toBe(60);
    expect(toc.draftCount).toBe(20);
    expect(toc.previewCount).toBe(12);
    expect(Buffer.byteLength(JSON.stringify(toc), "utf8")).toBeLessThan(3072);
  });

  it("handles wb_plan(toc/list) read-only with zero version mutation, wb_plan(quick) 1-step section + HTML preview + draft + surface assemble, and simplified commit", async () => {
    const root = makeTempDir("exo-wb-plan-shortcuts-");
    const exoHome = join(root, "exo-home");
    const wsDir = join(root, "ws-plan");
    mkdirSync(wsDir, { recursive: true });

    const daemon = await startExoskeletonDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir: exoHome,
      workspaceDir: wsDir,
      runtimeFilePath: join(exoHome, "runtime.json"),
      legacyEndpointPath: null,
    });
    liveDaemons.push(daemon);

    const callTool = async (args: Record<string, unknown>) => {
      const res = await fetch(`${daemon.apiBase}/tool`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "wb_plan", workspaceDir: wsDir, args, actor: "agent-test" }),
      });
      const body = (await res.json()) as { ok: boolean; data?: any; error?: string };
      return { status: res.status, body };
    };

    const callOrgan = async (action: string, args: Record<string, unknown>) => {
      const res = await fetch(`${daemon.origin}/api/exoskeleton/organ/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ organId: "wb_plan", action, workspaceDir: wsDir, args, actor: "agent-test" }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };

    // 1. Seed overview and verify wb_plan(action="toc") & "list" are strictly read-only
    await callTool({ action: "overview", title: "外骨骼架构收口" });
    const bpPath = join(wsDir, ".workbench", "blueprint.json");
    const diskBefore = readFileSync(bpPath, "utf8");
    const versionBefore = (JSON.parse(diskBefore) as { version: number }).version;

    const toc1 = await callOrgan("toc", {});
    expect(toc1.status).toBe(200);
    expect(toc1.body.ok).toBe(true);
    expect(toc1.body.data).toMatchObject({
      ok: true,
      workspaceDir: wsDir,
      title: "外骨骼架构收口",
      version: versionBefore,
      nodeCount: 0,
      draftCount: 0,
      previewCount: 0,
      sections: [],
      drafts: [],
      recentPreviews: [],
    });
    expect(Buffer.byteLength(JSON.stringify(toc1.body.data), "utf8")).toBeLessThan(3072);

    const listRes = await callTool({ action: "list" });
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.version).toBe(versionBefore);
    // Blueprint file on disk completely untouched (strictly read-only!)
    expect(readFileSync(bpPath, "utf8")).toBe(diskBefore);

    // 2. wb_plan(action="quick") 1-step atomic flow: auto slug + HTML preview + draftNote + autoShow
    const sampleHtml = "<!doctype html><html><body><h1>可视化沙盘测试页</h1><p>可点原型</p></body></html>";
    const quickRes = await callOrgan("quick", {
      title: "Dashboard Layout v1",
      content: "首屏聚焦核心方案与实时预览，去掉多余设置项，交互一步到位。",
      previewHtml: sampleHtml,
      previewLabel: "极简首屏原型",
      draftNote: "后续再讨论暗色主题配色细节",
    });
    expect(quickRes.status).toBe(200);
    expect(quickRes.body.ok).toBe(true);
    const qData = quickRes.body.data;
    expect(qData).toMatchObject({
      ok: true,
      action: "quick",
      workspaceDir: wsDir,
      sectionId: "dashboard-layout-v1",
      title: "Dashboard Layout v1",
      previewVersionId: "quick-dashboard-layout-v1",
      previewFilePath: ".workbench/preview/quick-dashboard-layout-v1.html",
      shownModules: ["blueprint", "preview"],
    });
    expect(qData.draftId).toBeTruthy();
    // Receipt strictly lightweight (< 1 KB)
    expect(Buffer.byteLength(JSON.stringify(qData), "utf8")).toBeLessThan(1024);

    // Verify HTML file persisted atomically and served by同源 preview endpoint
    const diskHtmlPath = join(wsDir, ".workbench", "preview", "quick-dashboard-layout-v1.html");
    expect(existsSync(diskHtmlPath)).toBe(true);
    expect(readFileSync(diskHtmlPath, "utf8")).toBe(sampleHtml);
    const previewHttpRes = await fetch(
      `${daemon.apiBase}/preview?workspaceDir=${encodeURIComponent(wsDir)}&versionId=${encodeURIComponent(qData.previewVersionId)}`,
    );
    expect(previewHttpRes.status).toBe(200);
    expect(await previewHttpRes.text()).toContain("可视化沙盘测试页");

    // Verify surface.assemble was called automatically for this workspace with blueprint + preview
    const surfRes = await fetch(`${daemon.origin}/api/exoskeleton/surface/state?workspaceDir=${encodeURIComponent(wsDir)}`);
    expect(surfRes.status).toBe(200);
    const surfBody = (await surfRes.json()) as { assembled: Array<{ id: string }> };
    expect(surfBody.assembled.map((m) => m.id)).toEqual(expect.arrayContaining(["blueprint", "preview"]));

    // 3. wb_plan(action="quick") without previewHtml and with autoShow: false
    const quickTextOnly = await callTool({
      action: "quick",
      title: "数据同步策略",
      content: "只写最终确认的正面事实，不落历史废稿。",
      autoShow: false,
    });
    expect(quickTextOnly.status).toBe(200);
    expect(quickTextOnly.body.data.shownModules).toEqual([]);
    expect(quickTextOnly.body.data.sectionId).toMatch(/^sec-[0-9a-f]{8}$/);
    expect(quickTextOnly.body.data.previewVersionId).toBeUndefined();

    // 4. Simplified wb_plan(action="commit") without explicit id
    const simpleCommit = await callTool({
      action: "commit",
      title: "API Contract",
      content: "所有只读接口统一返回精简摘要。",
    });
    expect(simpleCommit.status).toBe(200);
    expect(simpleCommit.body.data.node).toMatchObject({
      id: "api-contract",
      title: "API Contract",
      summary: "所有只读接口统一返回精简摘要。",
    });

    // 5. Re-read toc after mutations: reflects all 3 sections, 1 open draft, 1 preview, still read-only & < 3 KB
    const bpSnapshotAfter = readFileSync(bpPath, "utf8");
    const toc2 = await callOrgan("toc", {});
    expect(toc2.body.data.nodeCount).toBe(3);
    expect(toc2.body.data.draftCount).toBe(1);
    expect(toc2.body.data.previewCount).toBe(1);
    expect(toc2.body.data.sections[0]).toMatchObject({
      id: "dashboard-layout-v1",
      title: "Dashboard Layout v1",
      previewVersionId: "quick-dashboard-layout-v1",
      annotationCount: 0,
    });
    expect(toc2.body.data.drafts[0]).toMatchObject({
      topic: "dashboard-layout-v1",
      summary: "后续再讨论暗色主题配色细节",
    });
    expect(toc2.body.data.recentPreviews[0]).toMatchObject({
      versionId: "quick-dashboard-layout-v1",
      label: "极简首屏原型",
      kind: "web",
    });
    expect(Buffer.byteLength(JSON.stringify(toc2.body.data), "utf8")).toBeLessThan(3072);
    expect(readFileSync(bpPath, "utf8")).toBe(bpSnapshotAfter);

    // 6. Guardrails: previewHtml > 512 KB and traversal sectionId rejected
    const oversized = await callOrgan("quick", {
      title: "Oversized Preview",
      content: "test",
      previewHtml: "a".repeat(MAX_QUICK_PREVIEW_HTML_BYTES + 10),
    });
    expect(oversized.status).toBeGreaterThanOrEqual(400);

    const traversal = await callOrgan("quick", {
      sectionId: "../escape",
      title: "Bad Id",
      content: "test",
      previewHtml: "<h1>nope</h1>",
    });
    expect(traversal.status).toBeGreaterThanOrEqual(400);
  }, 20_000);

  it("guards empty wb_plan(overview) as read-only <3KB toc, supports 1-step inline HTML preview + flat wb_plan args + .workbench/previews & .workbench/sandbox allowlist", async () => {
    const root = makeTempDir("exo-p02-ergonomics-");
    const exoHome = join(root, "exo-home");
    const wsDir = join(root, "ws-p02");
    mkdirSync(wsDir, { recursive: true });

    const daemon = await startExoskeletonDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir: exoHome,
      workspaceDir: wsDir,
      runtimeFilePath: join(exoHome, "runtime.json"),
      legacyEndpointPath: null,
    });
    liveDaemons.push(daemon);

    const mcpCall = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${daemon.origin}/api/exoskeleton/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 100000), method: "tools/call", params: { name, arguments: args } }),
      });
      return ((await res.json()) as { result: { isError?: boolean; structuredContent: any } }).result;
    };

    // 1. Seed blueprint via flat top-level args on exo_organ(call, wb_plan, quick) without nested `args`
    const flatQuick = await mcpCall("exo_organ", {
      op: "call",
      organId: "wb_plan",
      action: "quick",
      workspaceDir: wsDir,
      title: "平铺传参直出方案",
      content: "无需套两层 args，直接平铺传入标题、正文和草稿即可落地。",
      draftNote: "后续再补充细节",
      autoShow: true,
    });
    expect(flatQuick.isError).not.toBe(true);
    expect(flatQuick.structuredContent.ok).toBe(true);
    expect(flatQuick.structuredContent.data.title).toBe("平铺传参直出方案");
    expect(flatQuick.structuredContent.data.draftId).toBeTruthy();

    // 2. Empty wb_plan(action="overview") without write fields is strictly read-only & < 3 KB
    const bpPath = join(wsDir, ".workbench", "blueprint.json");
    const beforeDisk = readFileSync(bpPath, "utf8");
    const beforeVersion = (JSON.parse(beforeDisk) as { version: number }).version;
    const emptyOverview = await mcpCall("exo_organ", {
      op: "call",
      organId: "wb_plan",
      action: "overview",
      workspaceDir: wsDir,
    });
    expect(emptyOverview.isError).not.toBe(true);
    const ovData = emptyOverview.structuredContent.data;
    expect(ovData.readOnly).toBe(true);
    expect(ovData.version).toBe(beforeVersion);
    expect(ovData.nodeCount).toBe(1);
    expect(Buffer.byteLength(JSON.stringify(ovData), "utf8")).toBeLessThan(3072);
    expect(readFileSync(bpPath, "utf8")).toBe(beforeDisk);

    // 3. 1-step exo_exec(op="preview", previewOp="register", html=...) auto-writes, switches, returns usable URL
    const inlinePreview = await mcpCall("exo_exec", {
      op: "preview",
      previewOp: "register",
      workspaceDir: wsDir,
      label: "一招直出沙盘页",
      html: "<!doctype html><html><body><h1>直出沙盘成功</h1></body></html>",
    });
    expect(inlinePreview.isError).not.toBe(true);
    const pData = inlinePreview.structuredContent.data;
    expect(pData.ok).toBe(true);
    expect(pData.versionId).toMatch(/^quick-/);
    expect(pData.filePath).toMatch(/^\.workbench\/preview\/quick-.*\.html$/);
    expect(pData.autoSwitched).toBe(true);
    expect(String(pData.previewUrl || "")).toContain(encodeURIComponent(pData.versionId));
    const fetchedInline = await fetch(`${daemon.apiBase}/preview?workspaceDir=${encodeURIComponent(wsDir)}&versionId=${encodeURIComponent(pData.versionId)}`);
    expect(fetchedInline.status).toBe(200);
    expect(await fetchedInline.text()).toContain("直出沙盘成功");

    // 4. Reject >512KB inline HTML
    const tooBigHtml = await mcpCall("exo_exec", {
      op: "preview",
      previewOp: "register",
      workspaceDir: wsDir,
      html: "x".repeat(MAX_QUICK_PREVIEW_HTML_BYTES + 64),
    });
    expect(tooBigHtml.isError).toBe(true);

    // 5. .workbench/previews/ and .workbench/sandbox/ are allowlisted while .workbench/blueprint.json and .env stay blocked
    mkdirSync(join(wsDir, ".workbench", "previews"), { recursive: true });
    mkdirSync(join(wsDir, ".workbench", "sandbox"), { recursive: true });
    writeFileSync(join(wsDir, ".workbench", "previews", "p1.html"), "<h1>previews ok</h1>", "utf8");
    writeFileSync(join(wsDir, ".workbench", "sandbox", "s1.html"), "<h1>sandbox ok</h1>", "utf8");
    writeFileSync(join(wsDir, ".env"), "SECRET=1\n", "utf8");

    const regPreviews = await mcpCall("exo_exec", {
      op: "preview",
      previewOp: "register",
      workspaceDir: wsDir,
      versionId: "v-previews-dir",
      filePath: ".workbench/previews/p1.html",
      label: "previews目录",
    });
    expect(regPreviews.isError).not.toBe(true);
    const getPreviews = await fetch(`${daemon.apiBase}/preview?workspaceDir=${encodeURIComponent(wsDir)}&versionId=v-previews-dir`);
    expect(getPreviews.status).toBe(200);
    expect(await getPreviews.text()).toContain("previews ok");

    const regSandbox = await mcpCall("exo_exec", {
      op: "preview",
      previewOp: "register",
      workspaceDir: wsDir,
      versionId: "v-sandbox-dir",
      filePath: ".workbench/sandbox/s1.html",
      label: "sandbox目录",
    });
    expect(regSandbox.isError).not.toBe(true);
    const getSandbox = await fetch(`${daemon.apiBase}/preview?workspaceDir=${encodeURIComponent(wsDir)}&versionId=v-sandbox-dir`);
    expect(getSandbox.status).toBe(200);
    expect(await getSandbox.text()).toContain("sandbox ok");

    for (const sensitive of [".workbench/blueprint.json", ".env", "../escape.html"]) {
      const blocked = await mcpCall("exo_exec", {
        op: "preview",
        previewOp: "register",
        workspaceDir: wsDir,
        filePath: sensitive,
      });
      expect(blocked.isError).toBe(true);
    }
  }, 20_000);

  it("enforces < 150ms scan budget on scanAntigravityBrainSessions", () => {
    const fakeBrain = makeTempDir("exo-brain-perf-");
    const res = scanAntigravityBrainSessions(fakeBrain);
    expect(res.scanned).toBe(true);
    expect(res.sessions).toEqual([]);
    expect(res.elapsedMs).toBeLessThan(150);
  });
});
