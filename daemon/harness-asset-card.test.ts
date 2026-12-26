import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_MANIFEST_PATH, mountAgentManifestRoutes } from "./agent-manifest.mjs";
import {
  ASSET_FACT_STATES,
  ASSETS_REFRESH_ROUTE_PATH,
  ASSETS_ROUTE_PATH,
  ASSETS_VERIFY_ROUTE_PATH,
  buildCompactAssetSummary,
  COMPACT_ASSET_SUMMARY_MAX_BYTES,
  HARNESS_DIMENSIONS,
  loadOrBuildAssetCards,
  mountHarnessAssetCardRoutes,
  recordVerifiedFact,
  sanitizeAssetPayload,
} from "./harness-asset-card.mjs";
import { listenIsolatedHttp } from "./isolated-http.mjs";
import { createHttpWebServerAdapter } from "./server.mjs";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileEnsure(filePath: string, content: string) {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

/**
 * Create a completely isolated mock home/scratch/plugins/programs layout so tests
 * never touch real user directories, host processes, or real CDP sockets.
 */
function buildMockEnvironment() {
  const root = makeTemp("exo-asset-card-env-");
  const homeDir = join(root, "home");
  const exoHome = join(homeDir, ".exoskeleton");
  const localAppData = join(homeDir, "AppData", "Local");
  const appData = join(homeDir, "AppData", "Roaming");
  const programFiles = join(homeDir, "ProgramFiles");
  const programFilesX86 = join(homeDir, "ProgramFilesX86");
  const scratchDir = join(homeDir, ".gemini", "antigravity", "scratch");
  const pluginsDir = join(homeDir, ".gemini", "config", "plugins");
  const repoRoot = join(scratchDir, "dsh-workbench-v2");

  // 1. Mock Harness executables & directories
  writeFileEnsure(join(localAppData, "Programs", "antigravity", "Antigravity.exe"), "bin");
  writeFileEnsure(join(localAppData, "Programs", "antigravity", "resources", "app.asar"), "asar");
  mkdirSync(join(homeDir, ".gemini", "antigravity", "builtin", "skills", "mcp-app-development"), { recursive: true });
  mkdirSync(join(homeDir, ".gemini", "antigravity", "builtin", "skills", "conversations"), { recursive: true });

  writeFileEnsure(join(localAppData, "Programs", "DeepSeek Harness", "DeepSeek Harness.exe"), "bin");
  writeFileEnsure(join(localAppData, "Programs", "DeepSeek Harness", "resources", "app.asar"), "asar");
  mkdirSync(join(homeDir, ".dsh", "dsh-runtimes", "dsh-primary-runtime"), { recursive: true });

  writeFileEnsure(join(localAppData, "OpenAI", "Codex", "bin", "hash123", "codex.exe"), "bin");
  mkdirSync(join(homeDir, ".codex", "sessions"), { recursive: true });
  mkdirSync(join(homeDir, ".codex", "plugins"), { recursive: true });
  // Plant decoy secret dir inside .codex & .workbuddy (must never be surfaced)
  writeFileEnsure(join(homeDir, ".codex", ".sandbox-secrets", "secret.txt"), "OPENAI_API_KEY=sk-codex-decoy-9999999999");

  writeFileEnsure(join(programFiles, "WorkBuddy", "versions", "5.13.2", "WorkBuddy-app.exe"), "bin");
  writeFileEnsure(join(programFiles, "WorkBuddy", "versions", "5.13.2", "resources", "app.asar"), "asar");
  mkdirSync(join(homeDir, ".workbuddy", "cache"), { recursive: true });
  writeFileEnsure(join(homeDir, ".workbuddy", "auth", "token.json"), JSON.stringify({ accessToken: "WB_SECRET_TOKEN_XYZ" }));

  writeFileEnsure(join(localAppData, "Programs", "Microsoft VS Code", "Code.exe"), "bin");
  writeFileEnsure(join(localAppData, "Programs", "Microsoft VS Code", "bin", "code.cmd"), "@echo off");
  mkdirSync(join(homeDir, ".vscode", "extensions", "ms-python.python"), { recursive: true });

  writeFileEnsure(join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"), "bin");
  writeFileEnsure(join(programFiles, "Google", "Chrome", "Application", "chrome.exe"), "bin");

  // 2. Mock Exoskeleton home with secret-bearing frp-config.json (secrets must be stripped)
  writeFileEnsure(
    join(exoHome, "frp-config.json"),
    JSON.stringify({
      enabled: true,
      publicBaseUrl: "https://relay.example.invalid",
      authToken: "FRP_SUPER_SECRET_TOKEN_DO_NOT_LEAK",
      csrfSecret: "CSRF_SECRET_DO_NOT_LEAK",
    }),
  );
  writeFileEnsure(join(exoHome, "remote-tunnel.json"), JSON.stringify({ e2eeKey: "E2EE_RAW_KEY_DO_NOT_LEAK" }));

  // 3. Mock scratch/ source repositories (dsh-workbench-v2, chemsmith 0.9.2, ShellMind 4.3.0)
  mkdirSync(join(repoRoot, ".git"), { recursive: true });
  writeFileEnsure(
    join(repoRoot, "package.json"),
    JSON.stringify({ name: "dsh-exoskeleton", version: "0.7.0", scripts: { test: "vitest run" } }),
  );
  writeFileEnsure(
    join(repoRoot, "shells", "antigravity", "plugin.json"),
    JSON.stringify({ name: "exoskeleton-shell", displayName: "外骨骼", version: "0.7.0" }),
  );
  writeFileEnsure(join(repoRoot, "docs", "HOST-SEAMS.md"), "# Host Seams\n");
  writeFileEnsure(join(repoRoot, "docs", "assets", "00_外骨骼与DSH能力资产卡.md"), "# Asset Card\n");
  writeFileEnsure(join(repoRoot, "shells", "REMOTE_RELAY_KIT.md"), "# Remote Relay\n");

  const chemRepo = join(scratchDir, "chemsmith");
  mkdirSync(join(chemRepo, ".git"), { recursive: true });
  mkdirSync(join(chemRepo, "tests"), { recursive: true });
  writeFileEnsure(
    join(chemRepo, "pyproject.toml"),
    '[project]\nname = "chemsmith"\nversion = "0.9.2"\n',
  );
  writeFileEnsure(
    join(chemRepo, "shells", "antigravity", "plugin.json"),
    JSON.stringify({ name: "chemsmith", displayName: "ChemSmith", version: "0.9.2" }),
  );
  writeFileEnsure(
    join(chemRepo, "src", "chemsmith", "mcp_server.py"),
    '_CANVAS_APP_URI = "ui://chemsmith/canvas.html"\n',
  );

  const shellMindRepo = join(scratchDir, "ShellMind");
  mkdirSync(join(shellMindRepo, ".git"), { recursive: true });
  writeFileEnsure(
    join(shellMindRepo, "app", "build.gradle"),
    'android {\n  defaultConfig {\n    versionCode 43\n    versionName "4.3.0"\n  }\n}\n',
  );
  writeFileEnsure(
    join(shellMindRepo, "app", "src", "main", "java", "io", "github", "shellmind", "DeviceAssetCard.java"),
    "public class DeviceAssetCard {}\n",
  );

  // 4. Mock ~/.gemini/config/plugins/ (with chemsmith 0.8.0 drift + secrets in env)
  writeFileEnsure(
    join(pluginsDir, "chemsmith", "plugin.json"),
    JSON.stringify({ name: "chemsmith", displayName: "ChemSmith Pro", version: "0.8.0" }),
  );
  writeFileEnsure(
    join(pluginsDir, "chemsmith", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        chemsmith: {
          command: "C:\\venv\\Scripts\\cs.exe",
          args: ["mcp"],
          env: {
            API_KEY: "sk-chemsmith-secret-9999999999",
            BEARER_TOKEN: "Bearer eyJhbGciOiJIUzI1NiJ9.payload12345.sig12345678",
          },
        },
      },
    }),
  );
  mkdirSync(join(pluginsDir, "chemsmith", "skills", "chemsmith"), { recursive: true });

  writeFileEnsure(
    join(pluginsDir, "exoskeleton-shell", "plugin.json"),
    JSON.stringify({ name: "exoskeleton-shell", displayName: "外骨骼", version: "0.7.0" }),
  );
  writeFileEnsure(
    join(pluginsDir, "exoskeleton-shell", "mcp_config.json"),
    JSON.stringify({ mcpServers: { bridge: { command: "node", args: ["server/mcp-server.mjs"] } } }),
  );
  writeFileEnsure(
    join(pluginsDir, "exoskeleton-shell", "hooks.json"),
    JSON.stringify({ hooks: { PreInvocation: [], PostToolUse: [] } }),
  );
  mkdirSync(join(pluginsDir, "exoskeleton-shell", "ui"), { recursive: true });

  writeFileEnsure(
    join(pluginsDir, "discipline-bell", "plugin.json"),
    JSON.stringify({ name: "discipline-bell", displayName: "Discipline Bell", version: "1.0.0" }),
  );
  writeFileEnsure(
    join(pluginsDir, "discipline-bell", "hooks.json"),
    JSON.stringify({ PreInvocation: [] }),
  );

  return {
    root,
    homeDir,
    exoHome,
    localAppData,
    appData,
    programFiles,
    programFilesX86,
    scratchDir,
    pluginsDir,
    repoRoot,
  };
}

async function startTestHttpServer(webServer: ReturnType<typeof createHttpWebServerAdapter>) {
  const server = http.createServer((req, res) => {
    void webServer.dispatch(req, res);
  });
  await listenIsolatedHttp(server, "127.0.0.1");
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
    try { await cleanups.pop()!(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("Local Harness & Project Source Asset Cards (daemon/harness-asset-card.mjs)", () => {
  it("probes isolated environment across all 7 harnesses x 5 dimensions, detects chemsmith 0.8.0->0.9.2 drift & real URI, and persists atomically", async () => {
    const env = buildMockEnvironment();
    const card = await loadOrBuildAssetCards({
      ...env,
      forceRefresh: true,
      probeProcesses: () => new Map([
        ["antigravity", 3],
        ["deepseek harness", 2],
        ["codex", 1],
        ["workbuddy-app", 1],
        ["msedge", 4],
      ]),
      probeCdp: () => [
        { port: 9222, reachable: true, browser: "Chrome/134.0", protocolVersion: "1.3" },
        { port: 19222, reachable: false, browser: "", protocolVersion: "" },
      ],
      probeCommand: (name: string) => (name === "adb" ? "E:\\Android\\Sdk\\platform-tools\\adb.exe" : ""),
      getConnectedShells: () => [
        { hostId: "antigravity", hostName: "Antigravity", connected: true },
        { hostId: "dsh", hostName: "DeepSeek Harness", connected: true },
      ],
      getAntigravityApi: () => ({ hasCredentials: () => true }),
      listAllSessions: async () => ({
        hosts: [
          {
            hostId: "antigravity",
            online: true,
            supportsCreateLive: true,
            models: [{ id: "flash" }, { id: "pro" }],
            sessions: [{ id: "s1" }],
          },
          {
            hostId: "dsh",
            online: true,
            supportsCreateLive: true,
            supportsExistingDirect: true,
            models: [{ id: "deepseek-reasoner" }],
            sessions: [{ id: "d1" }, { id: "d2" }],
          },
        ],
      }),
      getRemoteStatus: () => ({
        e2ee: { enabled: true, e2eeKey: "RUNTIME_E2EE_SECRET_NEVER_EXPOSE" },
        lanUrls: ["http://192.168.1.9:18956"],
        token: "RUNTIME_BEARER_SECRET_NEVER_EXPOSE",
      }),
    });

    expect(card.ok).toBe(true);
    expect(card.epistemicStates).toEqual([...ASSET_FACT_STATES]);
    expect(card.dimensionsOrder).toEqual([...HARNESS_DIMENSIONS]);

    // Persisted to <exoHome>/asset-cards/current.json
    const persistedPath = join(env.exoHome, "asset-cards", "current.json");
    expect(card.storePath).toBe(persistedPath);
    expect(existsSync(persistedPath)).toBe(true);

    // All 7 expected harnesses exist and strictly contain all 5 required dimensions with valid 4-state values
    const harnessIds = card.harnesses.map((h: any) => h.id);
    expect(harnessIds).toEqual([
      "antigravity",
      "dsh",
      "codex",
      "workbuddy",
      "vscode",
      "browser-cdp",
      "shellmind-mobile",
    ]);

    for (const h of card.harnesses) {
      expect(ASSET_FACT_STATES).toContain(h.overallStatus);
      for (const dim of HARNESS_DIMENSIONS) {
        expect(h.dimensions[dim], `Missing dimension ${dim} on ${h.id}`).toBeTruthy();
        expect(ASSET_FACT_STATES).toContain(h.dimensions[dim].status);
        expect(typeof h.dimensions[dim].summary).toBe("string");
      }
    }

    // Epistemic honesty: WorkBuddy UI/session stays unknown instead of guessing
    const wb = card.harnesses.find((h: any) => h.id === "workbuddy");
    expect(wb.dimensions.installAndLiveness.status).toBe("detected");
    expect(wb.dimensions.installAndLiveness.facts.version).toBe("5.13.2");
    expect(wb.dimensions.uiAndHotReloadBoundary.status).toBe("unknown");
    expect(wb.dimensions.sessionAndModelPrimitives.status).toBe("unknown");

    // CDP 9222 probe reflected cleanly
    const cdp = card.harnesses.find((h: any) => h.id === "browser-cdp");
    expect(cdp.dimensions.installAndLiveness.status).toBe("verified");
    expect(cdp.dimensions.installAndLiveness.facts.cdp9222Reachable).toBe(true);

    // Layer 2: projects & plugins truth + version drift detection
    const pp = card.projectsAndPlugins;
    expect(pp.projectCount).toBe(3);
    expect(pp.pluginCount).toBe(3);
    expect(pp.driftCount).toBe(1);

    const chemPlug = pp.installedPlugins.find((p: any) => p.id === "chemsmith");
    expect(chemPlug.version).toBe("0.8.0");
    expect(chemPlug.sourceTruth.matched).toBe(true);
    expect(chemPlug.sourceTruth.sourceVersion).toBe("0.9.2");
    expect(chemPlug.versionDrift.hasDrift).toBe(true);
    expect(chemPlug.capabilities.hasMcp).toBe(true);
    expect(chemPlug.capabilities.mcpServers).toEqual(["chemsmith"]);
    expect(chemPlug.capabilities.mcpResourceUris).toContain("ui://chemsmith/canvas.html");

    const exoPlug = pp.installedPlugins.find((p: any) => p.id === "exoskeleton-shell");
    expect(exoPlug.versionDrift.hasDrift).toBe(false);
    expect(exoPlug.versionDrift.status).toBe("verified");
    expect(exoPlug.capabilities.hasHooks).toBe(true);
    expect(exoPlug.capabilities.hookEvents).toEqual(expect.arrayContaining(["PreInvocation", "PostToolUse"]));

    expect(pp.driftedPlugins).toEqual([
      expect.objectContaining({
        pluginId: "chemsmith",
        installedVersion: "0.8.0",
        sourceVersion: "0.9.2",
      }),
    ]);

    // Subsequent load without forceRefresh serves from cache
    const cached = await loadOrBuildAssetCards({ ...env, forceRefresh: false });
    expect(cached.fromCache).toBe(true);
    expect(cached.harnesses.length).toBe(7);

    // Zero plaintext secret assertions across both in-memory result and persisted file
    const rawJson = readFileSync(persistedPath, "utf8");
    const combined = `${JSON.stringify(card)}\n${rawJson}`;
    for (const secret of [
      "sk-chemsmith-secret-9999999999",
      "sk-codex-decoy-9999999999",
      "eyJhbGciOiJIUzI1NiJ9",
      "WB_SECRET_TOKEN_XYZ",
      "FRP_SUPER_SECRET_TOKEN_DO_NOT_LEAK",
      "CSRF_SECRET_DO_NOT_LEAK",
      "E2EE_RAW_KEY_DO_NOT_LEAK",
      "RUNTIME_E2EE_SECRET_NEVER_EXPOSE",
      "RUNTIME_BEARER_SECRET_NEVER_EXPOSE",
    ]) {
      expect(combined, `Secret leaked into asset card output: ${secret}`).not.toContain(secret);
    }
  });

  it("enforces strict secret sanitization and <2.5KB (<3KB) compact summary cap even under heavy stress", () => {
    const dirty = sanitizeAssetPayload({
      normalKey: "safe text with Bearer eyJhbGciOiJIUzI1NiJ9.aaaaaa111111.bbbbbb222222 and sk-proj-abc1234567890",
      apiKey: "SHOULD_BE_DROPPED",
      csrf_token: "SHOULD_BE_DROPPED",
      nested: {
        secretKey: "DROPPED",
        cookie: "session=abcd",
        note: "csrf=topsecretvalue123456",
      },
    });
    const text = JSON.stringify(dirty);
    expect(text).not.toContain("SHOULD_BE_DROPPED");
    expect(text).not.toContain("sk-proj-abc1234567890");
    expect(text).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(text).not.toContain("topsecretvalue123456");
    expect(text).not.toContain("session=abcd");

    // Stress-test compact summary with 40 projects, 40 plugins, 20 drifts, and 60 verified facts
    const hugeCard = {
      updatedAt: new Date().toISOString(),
      harnesses: [
        "antigravity", "dsh", "codex", "workbuddy", "vscode", "browser-cdp", "shellmind-mobile",
      ].map((id) => ({
        id,
        overallStatus: "verified",
        dimensions: { installAndLiveness: { facts: { running: true, installed: true } } },
        verifiedFacts: { f1: {}, f2: {} },
      })),
      projectsAndPlugins: {
        projects: Array.from({ length: 40 }, (_, i) => ({
          id: `very-long-project-name-repository-number-${i}`,
          stack: "node",
          version: `1.2.${i}`,
        })),
        installedPlugins: Array.from({ length: 40 }, (_, i) => ({
          id: `plugin-ecosystem-package-${i}`,
        })),
        driftedPlugins: Array.from({ length: 20 }, (_, i) => ({
          pluginId: `drifted-plugin-item-${i}`,
          installedVersion: "0.8.0",
          sourceVersion: "0.9.2",
        })),
      },
      verifiedFacts: Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [
          `target-${i}`,
          {
            [`long.verified.capability.fact.key.${i}`]: {
              status: "verified",
              verifiedAt: new Date().toISOString(),
            },
          },
        ]),
      ),
    };

    const compact = buildCompactAssetSummary(hugeCard);
    const bytes = Buffer.byteLength(JSON.stringify(compact), "utf8");
    expect(bytes).toBeLessThanOrEqual(COMPACT_ASSET_SUMMARY_MAX_BYTES);
    expect(bytes).toBeLessThan(2560);
    expect(bytes).toBeLessThan(3 * 1024);
    expect(compact.harnesses).toHaveLength(7);
  });

  it("persists recordVerifiedFact writebacks across reload and preserves them across forceRefresh", async () => {
    const env = buildMockEnvironment();
    const baseOpts = {
      ...env,
      probeProcesses: () => new Map([["workbuddy-app", 1]]),
      probeCdp: () => [],
      probeCommand: () => "",
    };

    await loadOrBuildAssetCards({ ...baseOpts, forceRefresh: true });

    // Record empirical fact with embedded secret string -> secret redacted, fact persisted
    const res = await recordVerifiedFact(
      "workbuddy",
      "ui.mcpEmbed",
      "unsupported",
      "实测不支持外部 iframe 嵌入，携带误粘测试 token=sk-test-redact-1234567890",
      { ...baseOpts, dimension: "uiAndHotReloadBoundary", actor: "qa-tester" },
    );
    expect(res.ok).toBe(true);
    expect(res.entry.status).toBe("unsupported");
    expect(String(res.entry.evidence)).not.toContain("sk-test-redact-1234567890");
    expect(String(res.entry.evidence)).toContain("[REDACTED]");

    // Record a verified fact on antigravity
    const res2 = await recordVerifiedFact(
      "antigravity",
      "model.multimodalVision",
      "verified",
      "实测支持图片输入与 MCP App 侧栏画板联动",
      { ...baseOpts, dimension: "sessionAndModelPrimitives" },
    );
    expect(res2.ok).toBe(true);

    // Reload from disk verifies persistence
    const reloaded = await loadOrBuildAssetCards({ ...baseOpts, forceRefresh: false });
    expect(reloaded.verifiedFacts.workbuddy["ui.mcpEmbed"].status).toBe("unsupported");
    expect(reloaded.verifiedFacts.antigravity["model.multimodalVision"].status).toBe("verified");
    const wbCard = reloaded.harnesses.find((h: any) => h.id === "workbuddy");
    expect(wbCard.dimensions.uiAndHotReloadBoundary.status).toBe("unsupported");

    // Force refresh re-probes host while preserving existing verifiedFacts
    const refreshed = await loadOrBuildAssetCards({ ...baseOpts, forceRefresh: true });
    expect(refreshed.fromCache).toBe(false);
    expect(refreshed.verifiedFacts.workbuddy["ui.mcpEmbed"].status).toBe("unsupported");
    expect(refreshed.verifiedFacts.antigravity["model.multimodalVision"].status).toBe("verified");
    expect(refreshed.harnesses.find((h: any) => h.id === "antigravity").dimensions.sessionAndModelPrimitives.status).toBe("verified");

    // Validation rejections
    const badState = await recordVerifiedFact("workbuddy", "bad.state", "guessed", "nope", baseOpts);
    expect(badState.ok).toBe(false);
    expect(badState.status).toBe(400);
    const emptyEv = await recordVerifiedFact("workbuddy", "bad.ev", "verified", "   ", baseOpts);
    expect(emptyEv.ok).toBe(false);
    expect(emptyEv.status).toBe(400);
  });

  it("serves end-to-end HTTP routes and integrates compact assetCardsSummary into manifest & manifest?compact=1", async () => {
    const env = buildMockEnvironment();
    let denyAccess = false;
    const webServer = createHttpWebServerAdapter();

    const assets = mountHarnessAssetCardRoutes(webServer, {
      ...env,
      probeProcesses: () => new Map([["antigravity", 1], ["codex", 1]]),
      probeCdp: () => [{ port: 9222, reachable: false }, { port: 19222, reachable: false }],
      probeCommand: () => "",
      checkAccess: () => (denyAccess ? { ok: false, status: 403, error: "仅允许本机访问" } : { ok: true, status: 200, error: "" }),
    });
    const manifest = mountAgentManifestRoutes(webServer, {
      exoHome: env.exoHome,
      getOrigin: () => webServer.getOrigin(),
      getPort: () => webServer.port,
      getAssetCardsSummary: () => assets.getCompactSummary(),
      checkAccess: () => (denyAccess ? { ok: false, status: 403, error: "仅允许本机访问" } : { ok: true, status: 200, error: "" }),
    });
    cleanups.push(() => {
      manifest.dispose();
      assets.dispose();
    });

    const { origin } = await startTestHttpServer(webServer);

    // 1. GET /api/exoskeleton/assets (full)
    const fullRes = await fetch(`${origin}${ASSETS_ROUTE_PATH}`);
    expect(fullRes.status).toBe(200);
    const fullData = (await fullRes.json()) as any;
    expect(fullData.ok).toBe(true);
    expect(fullData.harnesses).toHaveLength(7);
    expect(fullData.projectsAndPlugins.driftCount).toBe(1);

    // 2. GET /api/exoskeleton/assets?compact=1 (< 2.5KB)
    const compactRes = await fetch(`${origin}${ASSETS_ROUTE_PATH}?compact=1`);
    expect(compactRes.status).toBe(200);
    const compactBody = (await compactRes.json()) as any;
    expect(compactBody.ok).toBe(true);
    expect(compactBody.compact).toBe(true);
    const summaryBytes = Buffer.byteLength(JSON.stringify(compactBody.assetCardsSummary), "utf8");
    expect(summaryBytes).toBeLessThan(2560);
    expect(summaryBytes).toBeLessThan(3 * 1024);
    expect(compactBody.assetCardsSummary.plugins.drifts).toContain("chemsmith:0.8.0->0.9.2");

    // 3. POST /api/exoskeleton/assets/verify
    const verifyRes = await fetch(`${origin}${ASSETS_VERIFY_ROUTE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        targetId: "dsh",
        factKey: "ui.sidebarRightEmbed",
        status: "verified",
        dimension: "uiAndHotReloadBoundary",
        evidence: "实测 Cordis sidebarRight 注入渲染正常",
      }),
    });
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as any;
    expect(verifyBody.ok).toBe(true);
    expect(verifyBody.entry.targetId).toBe("dsh");
    expect(verifyBody.assetCardsSummary.verifiedFacts.verified).toBe(1);

    // 4. POST /api/exoskeleton/assets/refresh preserves verified fact
    const refreshRes = await fetch(`${origin}${ASSETS_REFRESH_ROUTE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = (await refreshRes.json()) as any;
    expect(refreshBody.ok).toBe(true);
    expect(refreshBody.refreshed).toBe(true);
    expect(refreshBody.verifiedFacts.dsh["ui.sidebarRightEmbed"].status).toBe("verified");

    // 5. Full manifest registers all 3 routes & includes compact assetCardsSummary
    const manifestFullRes = await fetch(`${origin}${AGENT_MANIFEST_PATH}`);
    expect(manifestFullRes.status).toBe(200);
    const manifestFull = (await manifestFullRes.json()) as any;
    const discRoutes = manifestFull.routes.groups.discovery.map((r: any) => `${r.method} ${r.path}`);
    expect(discRoutes).toEqual(
      expect.arrayContaining([
        `GET ${ASSETS_ROUTE_PATH}`,
        `POST ${ASSETS_REFRESH_ROUTE_PATH}`,
        `POST ${ASSETS_VERIFY_ROUTE_PATH}`,
      ]),
    );
    expect(manifestFull.assetCardsSummary).toBeTruthy();
    expect(manifestFull.assetCardsSummary.plugins.drifts).toContain("chemsmith:0.8.0->0.9.2");

    // 6. Compact manifest (?compact=1) includes assetCardsSummary and stays < 22KB
    const manifestCompactRes = await fetch(`${origin}${AGENT_MANIFEST_PATH}?compact=1`);
    expect(manifestCompactRes.status).toBe(200);
    const manifestCompactText = await manifestCompactRes.text();
    expect(Buffer.byteLength(manifestCompactText, "utf8")).toBeLessThan(22 * 1024);
    const manifestCompact = JSON.parse(manifestCompactText);
    expect(manifestCompact.assetCardsSummary).toBeTruthy();
    expect(manifestCompact.assetCardsSummary.verifiedFacts.verified).toBe(1);
    expect(manifestCompact.assetCardsSummary.plugins.drifts).toContain("chemsmith:0.8.0->0.9.2");

    // 7. Method check (405) & access gate (403)
    const badMethod = await fetch(`${origin}${ASSETS_ROUTE_PATH}`, { method: "POST" });
    expect(badMethod.status).toBe(405);
    expect(badMethod.headers.get("allow")).toBe("GET");

    const badVerifyMethod = await fetch(`${origin}${ASSETS_VERIFY_ROUTE_PATH}`, { method: "GET" });
    expect(badVerifyMethod.status).toBe(405);

    const invalidVerify = await fetch(`${origin}${ASSETS_VERIFY_ROUTE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetId: "dsh", factKey: "k", status: "invalid", evidence: "x" }),
    });
    expect(invalidVerify.status).toBe(400);

    denyAccess = true;
    expect((await fetch(`${origin}${ASSETS_ROUTE_PATH}`)).status).toBe(403);
    expect((await fetch(`${origin}${ASSETS_REFRESH_ROUTE_PATH}`, { method: "POST" })).status).toBe(403);
    expect((await fetch(`${origin}${ASSETS_VERIFY_ROUTE_PATH}`, { method: "POST" })).status).toBe(403);
    denyAccess = false;
  });
});
