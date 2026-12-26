import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { COCKPIT_CLIENT_FILES } from "./cockpit-script.mjs";
import {
  DESKTOP_ADVANCED_NAV_LABEL,
  DESKTOP_DEPRECATED_DOC_PHRASES,
  DESKTOP_DEPRECATED_UI_TERMS,
  DESKTOP_PAIR_ADVANCED_LABEL,
  DESKTOP_PRIMARY_NAV_LABELS,
  DESKTOP_REQUIRED_ROUTES,
} from "./product-truth.mjs";

const REPO_ROOT = process.cwd();

function readRepo(relPath: string): string {
  const full = join(REPO_ROOT, relPath);
  expect(existsSync(full), `Expected file to exist: ${relPath}`).toBe(true);
  return readFileSync(full, "utf8");
}

describe("Desktop Product Truth & Docs/Agent Anti-Drift Gate", () => {
  it("keeps standalone UI labels synced with product-truth and free of deprecated jargon", () => {
    const uiHtml = readRepo("daemon/standalone-ui.mjs");
    const scriptMain = readRepo("daemon/cockpit-script.mjs");
    const scriptViews = readRepo("daemon/cockpit-script-views.mjs");

    for (const navLabel of DESKTOP_PRIMARY_NAV_LABELS) {
      expect(uiHtml, `Primary nav label missing in standalone-ui.mjs: ${navLabel}`).toContain(navLabel);
    }
    expect(uiHtml).toContain(DESKTOP_ADVANCED_NAV_LABEL);
    const pair = uiHtml.match(/<details\b[^>]*id="pairAdvancedRelayDetails"[^>]*>([\s\S]*?)<\/details>/)?.[1] || "";
    expect(pair.match(/<summary[^>]*>([^<]*)<\/summary>/)?.[1]).toBe(DESKTOP_PAIR_ADVANCED_LABEL);
    expect(pair).toContain("自定义远程中转（可选）");
    expect(pair).toContain('id="frpProbeBtn">手动探测公网</button>');
    expect(readRepo("README.md")).toContain(DESKTOP_PAIR_ADVANCED_LABEL);

    const clientModules: Array<[string, string]> = COCKPIT_CLIENT_FILES.map((rel: string) => [
      `daemon/${rel}`,
      readRepo(`daemon/${rel}`),
    ]);

    for (const [name, src] of [
      ["daemon/standalone-ui.mjs", uiHtml],
      ["daemon/cockpit-script.mjs", scriptMain],
      ["daemon/cockpit-script-views.mjs", scriptViews],
      ...clientModules,
    ]) {
      for (const banned of DESKTOP_DEPRECATED_UI_TERMS) {
        expect(src.includes(banned), `Deprecated UI jargon "${banned}" leaked in ${name}`).toBe(false);
      }
    }
  });

  it("ensures every registered route in product-truth exists in both backend routes and agent-manifest", () => {
    const manifestSrc = readRepo("daemon/agent-manifest.mjs");
    const backendBundle = [
      readRepo("daemon/vitals-routes.mjs"),
      readRepo("daemon/mobile-file-share.mjs"),
      readRepo("daemon/session-relay.mjs"),
      readRepo("daemon/server.mjs"),
      readRepo("daemon/server-helpers.mjs"),
      readRepo("daemon/server-adapter-spec.mjs"),
      readRepo("daemon/server-routes-ui.mjs"),
      readRepo("daemon/server-workspace-helpers.mjs"),
      readRepo("daemon/server-routes-workspaces.mjs"),
      readRepo("daemon/server-organ-dispatcher.mjs"),
    ].join("\n");

    for (const route of DESKTOP_REQUIRED_ROUTES) {
      expect(backendBundle, `Required route missing from backend: ${route}`).toContain(route);
      expect(manifestSrc, `Missing route in manifest: ${route}`).toContain(route);
    }
    expect(manifestSrc).toContain("/api/exoskeleton/undo/snapshot");
    expect(manifestSrc).toContain("/api/exoskeleton/undo/list");
    expect(manifestSrc).toContain("/api/exoskeleton/undo/revert");
    expect(manifestSrc).toContain("/api/exoskeleton/agent/manifest");
  });

  it("keeps README.md, README.en.md, AGENTS.md, and SKILL.md synced with current capabilities", () => {
    const readmeZh = readRepo("README.md");
    const readmeEn = readRepo("README.en.md");
    const agentsMd = readRepo("AGENTS.md");
    const skillMd = readRepo("shells/antigravity/skills/exoskeleton/SKILL.md");

    for (const [name, content] of [
      ["README.md", readmeZh],
      ["AGENTS.md", agentsMd],
      ["shells/antigravity/skills/exoskeleton/SKILL.md", skillMd],
    ]) {
      for (const oldPhrase of DESKTOP_DEPRECATED_DOC_PHRASES) {
        expect(content.includes(oldPhrase), `Outdated card-pushing phrase "${oldPhrase}" found in ${name}`).toBe(false);
      }
    }

    // README.md must describe quiet workspace, non-Git lightweight snapshots, and universal PC file browsing
    expect(readmeZh).toContain("离线教具");
    expect(readmeZh).toContain("屏蔽旧思路");
    expect(readmeZh).toContain("本地轻量备份");
    expect(readmeZh).toContain("电脑文件");

    // README.en.md must describe lightweight non-Git backup & quiet home
    expect(readmeEn).toContain("without Git");
    expect(readmeEn).toContain("Desktop Files");

    // AGENTS.md & SKILL.md must expose non-Git snapshot route and full exo_bus/exo_organ capabilities
    expect(agentsMd).toContain("/api/exoskeleton/undo/snapshot");
    expect(agentsMd).toContain("manifest");
    expect(agentsMd).toContain("send_session");
    expect(agentsMd).toContain("handoff_pack");

    expect(skillMd).toContain("/api/exoskeleton/undo/snapshot");
    expect(skillMd).toContain("普通文件夹");
  });

  it("checks installed Antigravity plugin SKILL.md copy matches repo source when present", () => {
    const repoSkill = readRepo("shells/antigravity/skills/exoskeleton/SKILL.md");
    const installedSkillPath = join(
      homedir(),
      ".gemini",
      "config",
      "plugins",
      "exoskeleton-shell",
      "skills",
      "exoskeleton",
      "SKILL.md",
    );
    if (existsSync(installedSkillPath)) {
      const installedSkill = readFileSync(installedSkillPath, "utf8");
      expect(installedSkill, "Installed plugin SKILL.md drifted from repo shells/antigravity/skills/exoskeleton/SKILL.md").toBe(repoSkill);
    }
  });
});
