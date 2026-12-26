import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAgentManifest } from "./agent-manifest.mjs";
import { buildHandoffPack } from "./handoff-pack.mjs";
import { mountProjectResumeRoutes } from "./project-resume.mjs";
import { createProjectRoom } from "./project-room.mjs";
import { createHttpWebServerAdapter } from "./server.mjs";
import {
  classifyWorkspaceDir,
  clearWorkspaceDisplayCache,
  extractConciseTitle,
  filterHumanVisibleWorkspaces,
  isNoiseWorkspaceDir,
  pickPreferredActiveWorkspace,
  readProjectAliases,
  resolveHumanProjectName,
  sanitizeHumanSessionTitle,
  saveProjectAlias,
} from "./workspace-display.mjs";

const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearWorkspaceDisplayCache();
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore transient Windows locks */
    }
  }
});

describe("workspace-display single source of truth (daemon/workspace-display.mjs)", () => {
  it("classifies noise workspace directories accurately across Windows and POSIX paths", () => {
    const uid = "a1b2c3d4-1111-4222-8333-444455556666";

    expect(classifyWorkspaceDir(`C:\\Users\\alice\\.gemini\\antigravity\\brain\\${uid}\\scratch`)).toMatchObject({
      isNoise: true,
      reason: "antigravity_brain_scratch",
    });
    expect(classifyWorkspaceDir(`/home/alice/.gemini/antigravity/brain/${uid}`)).toMatchObject({
      isNoise: true,
      reason: "antigravity_brain_scratch",
    });

    expect(classifyWorkspaceDir("C:\\Users\\alice\\AppData\\Local\\Temp\\random-dir")).toMatchObject({
      isNoise: true,
      reason: "system_temp",
    });
    expect(classifyWorkspaceDir("/tmp/demo-run")).toMatchObject({
      isNoise: true,
      reason: "system_temp",
    });
    expect(classifyWorkspaceDir("/var/tmp/scratch-box")).toMatchObject({
      isNoise: true,
      reason: "system_temp",
    });
    expect(classifyWorkspaceDir(join(tmpdir(), "exo-one-question-9981"))).toMatchObject({
      isNoise: true,
      reason: "test_temp_dir",
    });
    expect(classifyWorkspaceDir("D:\\work\\exo-test-sandbox")).toMatchObject({
      isNoise: true,
      reason: "test_temp_dir",
    });
    expect(classifyWorkspaceDir("/tmp/vitest-run-42")).toMatchObject({
      isNoise: true,
      reason: "test_temp_dir",
    });

    expect(classifyWorkspaceDir("C:\\Users\\alice\\.dsh\\profiles\\desktop")).toMatchObject({
      isNoise: true,
      reason: "host_config_dir",
    });
    expect(classifyWorkspaceDir("/home/alice/.codex")).toMatchObject({
      isNoise: true,
      reason: "host_config_dir",
    });
    expect(classifyWorkspaceDir("/home/alice/.claude/projects")).toMatchObject({
      isNoise: true,
      reason: "host_config_dir",
    });
    expect(classifyWorkspaceDir("C:\\Users\\alice\\.gemini\\config\\plugins")).toMatchObject({
      isNoise: true,
      reason: "host_config_dir",
    });

    expect(classifyWorkspaceDir("D:\\repo\\cli-proof\\blind-01")).toMatchObject({
      isNoise: true,
      reason: "verification_fixture",
    });
    expect(classifyWorkspaceDir("D:\\repo\\.worktrees\\T-0042")).toMatchObject({
      isNoise: true,
      reason: "worktree_dir",
    });
    expect(classifyWorkspaceDir("C:\\Users\\alice\\.gemini\\config\\plugins\\exoskeleton-shell")).toMatchObject({
      isNoise: true,
      reason: "plugin_install_dir",
    });
    expect(classifyWorkspaceDir("D:\\repo\\dsh-workbench-v2\\shells\\antigravity")).toMatchObject({
      isNoise: true,
      reason: "plugin_install_dir",
    });

    // default-workspace is specifically tagged as default_placeholder
    expect(classifyWorkspaceDir("C:\\Users\\alice\\.exoskeleton\\default-workspace")).toMatchObject({
      isNoise: true,
      isDefaultPlaceholder: true,
      reason: "default_placeholder",
    });

    // Real business workspaces are cleanly admitted
    expect(isNoiseWorkspaceDir("C:\\Users\\alice\\.gemini\\antigravity\\scratch\\dsh-workbench-v2")).toBe(false);
    expect(isNoiseWorkspaceDir("D:\\projects\\my-app")).toBe(false);
    expect(isNoiseWorkspaceDir("/home/alice/code/ShellMind")).toBe(false);
  });

  it("filters noise dirs when real projects exist, retains default-workspace only when empty, and safely falls back in isolated all-temp unit tests", () => {
    const uid = "ef9065ee-f71c-4ca8-b0d1-6060fd0dcf06";
    const realA = "D:\\workspace\\dsh-workbench-v2";
    const realB = "D:\\workspace\\ShellMind";
    const defWs = "C:\\Users\\alice\\.exoskeleton\\default-workspace";
    const brainScratch = `C:\\Users\\alice\\.gemini\\antigravity\\brain\\${uid}\\scratch`;
    const dshDesktop = "C:\\Users\\alice\\.dsh\\profiles\\desktop";
    const blindDir = "D:\\workspace\\cli-proof\\blind-01";
    const tempTest = join(tmpdir(), "exo-one-question-abc");

    // 1. Real projects present -> drops default-workspace and every noise dir
    const mixed = [defWs, brainScratch, dshDesktop, blindDir, tempTest, realA, realB];
    expect(filterHumanVisibleWorkspaces(mixed)).toEqual([realA, realB]);

    // 2. No real project yet -> retains default-workspace and drops all other noise
    expect(filterHumanVisibleWorkspaces([brainScratch, dshDesktop, tempTest, defWs])).toEqual([defWs]);

    // 3. Isolated all-temp unit test scenario -> preserves temp workspaces while STILL stripping structural noise
    const tmpWsA = join(tmpdir(), "exo-open-eco-111", "Project-Exo");
    const tmpWsB = join(tmpdir(), "exo-open-eco-111", "Project-Chem");
    expect(filterHumanVisibleWorkspaces([tmpWsA, tmpWsB, brainScratch, dshDesktop, blindDir])).toEqual([tmpWsA, tmpWsB]);

    // 4. Strict opt-out (`fallbackToInputWhenAllFiltered: false`) filters all-temp list to empty
    expect(filterHumanVisibleWorkspaces([tmpWsA, tmpWsB], { fallbackToInputWhenAllFiltered: false })).toEqual([]);

    // 5. Structural-only noise never leaks even with default fallback
    expect(filterHumanVisibleWorkspaces([brainScratch, dshDesktop, blindDir])).toEqual([]);

    // 6. Preferred active workspace promotes real project over default/noise
    expect(pickPreferredActiveWorkspace([defWs, dshDesktop, realA], defWs)).toBe(realA);
    expect(pickPreferredActiveWorkspace([defWs, dshDesktop, realA, realB], realB)).toBe(realB);
  });

  it("resolves human-readable project names generically from aliases, blueprint.json, package.json displayName, README.md H1, and sanitized fallbacks", () => {
    const root = makeTemp("exo-display-names-");
    const exoHome = join(root, "exo-home");
    mkdirSync(exoHome, { recursive: true });

    // A. Blueprint title with parenthetical subtitle ("外骨骼（Exoskeleton + Exocortex）全景架构与双端自举蓝图" -> "外骨骼")
    const wsExo = join(root, "dsh-workbench-v2");
    mkdirSync(join(wsExo, ".workbench"), { recursive: true });
    writeFileSync(
      join(wsExo, ".workbench", "blueprint.json"),
      JSON.stringify({ title: "外骨骼（Exoskeleton + Exocortex）全景架构与双端自举蓝图" }),
      "utf8",
    );
    expect(resolveHumanProjectName(wsExo, { exoHome })).toBe("外骨骼");

    // B. Blueprint title with leading brand + blueprint suffix ("ChemSmith 产品与施工总蓝图" -> "ChemSmith")
    const wsBrand = join(root, "chemsmith");
    mkdirSync(join(wsBrand, ".workbench"), { recursive: true });
    writeFileSync(
      join(wsBrand, ".workbench", "blueprint.json"),
      JSON.stringify({ title: "ChemSmith 产品与施工总蓝图（v2）" }),
      "utf8",
    );
    expect(resolveHumanProjectName(wsBrand, { exoHome })).toBe("ChemSmith");

    // C. Blueprint explicit `projectName` overrides long title
    const wsExplicitBp = join(root, "custom-proj");
    mkdirSync(join(wsExplicitBp, ".workbench"), { recursive: true });
    writeFileSync(
      join(wsExplicitBp, ".workbench", "blueprint.json"),
      JSON.stringify({ projectName: "声学调校工作台", title: "非常非常长的内部架构说明文档标题" }),
      "utf8",
    );
    expect(resolveHumanProjectName(wsExplicitBp, { exoHome })).toBe("声学调校工作台");

    // D. package.json displayName
    const wsPkg = join(root, "pkg-demo");
    mkdirSync(wsPkg, { recursive: true });
    writeFileSync(join(wsPkg, "package.json"), JSON.stringify({ name: "pkg-demo", displayName: "极简日程助手" }), "utf8");
    expect(resolveHumanProjectName(wsPkg, { exoHome })).toBe("极简日程助手");

    // E. README.md first H1 (concise product title, without dumping long subtitle)
    const wsReadme = join(root, "ShellMind");
    mkdirSync(wsReadme, { recursive: true });
    writeFileSync(join(wsReadme, "README.md"), "# ShellMind 随身助理：跨端协作安卓客户端与离线工具箱\n\n介绍正文...\n", "utf8");
    expect(resolveHumanProjectName(wsReadme, { exoHome })).toBe("ShellMind 随身助理");

    // F. User custom alias in project-aliases.json overrides everything and supports removal
    const saved = saveProjectAlias(exoHome, wsExo, "外骨骼主工程");
    expect(saved.ok).toBe(true);
    expect(resolveHumanProjectName(wsExo, { exoHome })).toBe("外骨骼主工程");
    expect(Object.values(readProjectAliases(exoHome))).toContain("外骨骼主工程");

    const cleared = saveProjectAlias(exoHome, wsExo, "");
    expect(cleared.ok).toBe(true);
    expect(cleared.removed).toBe(true);
    expect(resolveHumanProjectName(wsExo, { exoHome })).toBe("外骨骼");

    // G. Special fallback dirs never expose default-workspace, desktop, scratch, or 36-char UUID
    const uid = "a1b2c3d4-1111-4222-8333-444455556666";
    expect(resolveHumanProjectName("C:\\Users\\alice\\.exoskeleton\\default-workspace", { exoHome })).toBe("默认工作区");
    expect(resolveHumanProjectName("C:\\Users\\alice\\.dsh\\profiles\\desktop", { exoHome })).toBe("DSH 主窗口");
    expect(resolveHumanProjectName(`C:\\Users\\alice\\.gemini\\antigravity\\brain\\${uid}\\scratch`, { exoHome })).toBe("临时草稿");
    expect(resolveHumanProjectName(`D:\\tmp\\${uid}`, { exoHome })).toBe("临时草稿");
    expect(resolveHumanProjectName("D:\\projects\\alpha-tool", { exoHome, readDisk: false })).toBe("alpha-tool");

    // H. extractConciseTitle bounds length cleanly
    const longTitle = extractConciseTitle("这是一个特别特别长而且没有标点符号的项目蓝图名称用来验证长度截断功能是否正常");
    expect(longTitle.length).toBeLessThanOrEqual(18);
  });

  it("sanitizes machine heartbeat labels, hook event names, raw UUIDs, and internal dir names in session titles", () => {
    const uid = "a1b2c3d4-1111-4222-8333-444455556666";
    const realWs = "D:\\projects\\demo-app";
    const exoHome = makeTemp("exo-title-sanitize-");
    saveProjectAlias(exoHome, realWs, "外骨骼工作台");

    // Heartbeat & raw hook event names on Antigravity
    expect(
      sanitizeHumanSessionTitle("反重力推理心跳 · 第 12 轮", {
        hostId: "antigravity",
        workspaceDir: realWs,
        sessionId: uid,
        exoHome,
      }),
    ).toBe("反重力 · 外骨骼工作台");

    expect(
      sanitizeHumanSessionTitle("heartbeat", {
        hostId: "antigravity",
        workspaceDir: `C:\\Users\\alice\\.gemini\\antigravity\\brain\\${uid}\\scratch`,
        sessionId: uid,
        exoHome,
      }),
    ).toBe("反重力活跃对话（#a1b2）");

    expect(
      sanitizeHumanSessionTitle("PreInvocation", {
        hostId: "antigravity",
        sessionId: uid,
        exoHome,
      }),
    ).toBe("反重力活跃对话（#a1b2）");

    expect(
      sanitizeHumanSessionTitle("NO_TOOL_CALL", {
        hostId: "antigravity",
        sessionId: uid,
        exoHome,
      }),
    ).toBe("反重力活跃对话（#a1b2）");

    expect(
      sanitizeHumanSessionTitle("反重力回合结束 · NO_TOOL_CALL", {
        hostId: "antigravity",
        workspaceDir: realWs,
        sessionId: uid,
        exoHome,
      }),
    ).toBe("反重力 · 外骨骼工作台");

    expect(
      sanitizeHumanSessionTitle("讨论重构方案 · NO_TOOL_CALL", {
        hostId: "antigravity",
        sessionId: uid,
        exoHome,
      }),
    ).toBe("讨论重构方案");

    // DSH desktop profile
    expect(
      sanitizeHumanSessionTitle("desktop", {
        hostId: "dsh",
        workspaceDir: "C:\\Users\\alice\\.dsh\\profiles\\desktop",
        sessionId: "dsh-main",
        exoHome,
      }),
    ).toBe("DSH 主对话");

    // Raw 36-char UUID & internal directory names
    expect(
      sanitizeHumanSessionTitle(uid, {
        hostId: "codex",
        workspaceDir: realWs,
        sessionId: uid,
        exoHome,
      }),
    ).toBe("Codex · 外骨骼工作台");

    expect(
      sanitizeHumanSessionTitle("default-workspace", {
        hostId: "codex",
        sessionId: uid,
        exoHome,
      }),
    ).toBe("Codex 对话（#a1b2）");

    expect(
      sanitizeHumanSessionTitle("scratch", {
        hostId: "antigravity",
        sessionId: uid,
        exoHome,
      }),
    ).toBe("反重力活跃对话（#a1b2）");

    // Genuine human titles stay intact (only accidental embedded UUIDs are shortened)
    expect(
      sanitizeHumanSessionTitle("修复双端登录闪烁问题", {
        hostId: "codex",
        workspaceDir: realWs,
        sessionId: uid,
        exoHome,
      }),
    ).toBe("修复双端登录闪烁问题");

    expect(
      sanitizeHumanSessionTitle(`排查会话 ${uid} 异常`, {
        hostId: "antigravity",
        sessionId: uid,
        exoHome,
      }),
    ).toBe("排查会话 #a1b2 异常");
  });

  it("propagates unified naming and noise filtering across project-resume, agent-manifest, handoff-pack, and project-room", async () => {
    const root = makeTemp("exo-unified-prop-");
    const exoHome = join(root, "exo-home");
    const realWs = "D:\\workspace\\dsh-workbench-v2";
    const defWs = join(exoHome, "default-workspace");
    const brainWs = `C:\\Users\\alice\\.gemini\\antigravity\\brain\\a1b2c3d4-1111-4222-8333-444455556666\\scratch`;
    mkdirSync(exoHome, { recursive: true });
    mkdirSync(defWs, { recursive: true });
    saveProjectAlias(exoHome, realWs, "外骨骼");

    // 1. project-resume buildWorkspacesOverview filters noise & resolves human project name
    const webServer = createHttpWebServerAdapter();
    const resume = mountProjectResumeRoutes(webServer, {
      exoHome,
      getAllStateSnapshots: () => [
        { workspaceDir: realWs, state: { blueprint: { nodes: [] }, tickets: { columns: {} }, questions: [] } },
        { workspaceDir: defWs, state: { blueprint: { nodes: [] }, tickets: { columns: {} }, questions: [] } },
        { workspaceDir: brainWs, state: { blueprint: { nodes: [] }, tickets: { columns: {} }, questions: [] } },
      ],
      readJsonBody: async () => ({}),
      sendJson: () => {},
    });
    const ov = resume.buildWorkspacesOverview();
    expect(ov.projectCount).toBe(1);
    expect(ov.projects[0]).toMatchObject({ workspaceDir: realWs, projectName: "外骨骼" });
    resume.dispose();

    // 2. agent-manifest filters noise & reflects human project name
    const manifest = await buildAgentManifest({
      exoHome,
      getActiveWorkspaceDir: () => realWs,
      getWorkspacesPayload: () => ({
        ok: true,
        activeWorkspaceDir: realWs,
        workspaces: [
          { workspaceDir: realWs, name: "dsh-workbench-v2", isActive: true },
          { workspaceDir: defWs, name: "default-workspace", isActive: false },
          { workspaceDir: brainWs, name: "scratch", isActive: false },
        ],
      }),
    });
    expect(manifest.liveSnapshot.workspaces.workspaceCount).toBe(1);
    expect(manifest.liveSnapshot.workspaces.items[0].projectName).toBe("外骨骼");

    // 3. handoff-pack resolves human projectName for default-workspace when no explicit name is provided
    const pack = buildHandoffPack({ workspaceDir: defWs, exoHome });
    expect(pack.projectName).toBe("默认工作区");
    expect(pack.copyText).toContain("# 改动交接包 · 默认工作区");

    // 4. project-room filters noise workspaces and resolves readable titles
    const room = createProjectRoom({
      exoHome,
      workspaces: () => ({
        workspaces: [
          { workspaceDir: realWs, name: "dsh-workbench-v2", isActive: true },
          { workspaceDir: defWs, name: "default-workspace", isActive: false },
          { workspaceDir: brainWs, name: "scratch", isActive: false },
        ],
      }),
      resolveProject: async () => ({ ok: false }),
      getRelay: () => ({ listAllSessions: async () => ({ sessions: [] }), roomLetters: () => [] }),
      getCodex: () => null,
      allowed: () => true,
      scriptPath: join(exoHome, "exo-room.mjs"),
    });
    const roomProjects = await room.run({ action: "projects" });
    expect(roomProjects.ok).toBe(true);
    expect(roomProjects.projects.map((p: any) => p.title)).toEqual(["全部活跃会话", "外骨骼"]);
  });
});
