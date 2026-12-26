import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpWebServerAdapter } from "./server.mjs";
import {
  buildUnifiedNavLinks,
  computeLiveUiBuildId,
  LIVE_SHELL_BRIDGE_ANCHOR,
  LIVE_SHELL_NAV_ROUTE_PATH,
  LIVE_SHELL_ROUTE_PATH,
  mountLiveShellRoutes,
  renderUnifiedNavHtml,
  resolveUnifiedEntryUrl,
  UNIFIED_NAV_LINKS,
} from "./live-shell-route.mjs";

const liveServers: http.Server[] = [];

async function startTestServer(webServer: ReturnType<typeof createHttpWebServerAdapter>) {
  const server = http.createServer((req, res) => {
    void webServer.dispatch(req, res);
  });
  liveServers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  webServer.setAddress("127.0.0.1", port);
  return { server, port, origin: `http://127.0.0.1:${port}` };
}

afterEach(async () => {
  while (liveServers.length > 0) {
    const s = liveServers.pop();
    if (!s) continue;
    await new Promise<void>((resolveClose) => {
      try {
        s.closeAllConnections?.();
        s.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
  }
});

describe("daemon/live-shell-route.mjs", () => {
  it("renders live standalone HTML without embedded bridgeScriptCode, exposing bridge anchor & required headers", async () => {
    const webServer = createHttpWebServerAdapter();
    const activeWs = "C:\\Users\\demo\\project-alpha";
    const resolvedWs = "C:\\Users\\demo\\project-beta";
    let origin = "";

    const liveShell = mountLiveShellRoutes(webServer, {
      version: "0.7.5",
      apiPrefix: "/api/workbench-v2",
      getPort: () => 18956,
      getOrigin: () => origin,
      getActiveWorkspaceDir: () => activeWs,
      resolveWorkspaceDir: (ws: string) => {
        if (ws.includes("invalid")) throw new Error("not mounted");
        return ws === "beta" ? resolvedWs : ws;
      },
    });
    const started = await startTestServer(webServer);
    origin = started.origin;

    try {
      const res = await fetch(`${origin}${LIVE_SHELL_ROUTE_PATH}?host=antigravity&workspaceDir=beta&theme=dark`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-exoskeleton-ui-host")).toBe("antigravity");
      expect(res.headers.get("x-exoskeleton-bridge-anchor")).toBe(LIVE_SHELL_BRIDGE_ANCHOR);

      const expectedBuildId = computeLiveUiBuildId();
      expect(res.headers.get("x-exoskeleton-ui-build")).toBe(expectedBuildId);
      expect(expectedBuildId).toMatch(/^[a-f0-9]{8}$/);

      const html = await res.text();
      expect(html).toContain("<!doctype html>");
      expect(html).toContain(`data-embedded-host="antigravity"`);
      expect(html).toContain(`data-theme="dark"`);
      expect(html).toContain(LIVE_SHELL_BRIDGE_ANCHOR);
      expect(html).toContain(`data-ui-build-id="${expectedBuildId}"`);
      expect(html).toContain("project-beta");
      // Must NOT pre-embed host bridge code and must keep Antigravity sandbox constraints intact
      expect(html).not.toContain("exo_app_rpc");
      expect(html).not.toContain("localStorage");
      expect(html).not.toContain("http://127.0.0.1");

      // Invalid workspaceDir safely falls back to active workspace instead of 500
      const fbRes = await fetch(`${origin}${LIVE_SHELL_ROUTE_PATH}?host=antigravity&workspaceDir=invalid`);
      expect(fbRes.status).toBe(200);
      const fbHtml = await fbRes.text();
      expect(fbHtml).toContain("project-alpha");

      // HEAD returns headers without body
      const headRes = await fetch(`${origin}${LIVE_SHELL_ROUTE_PATH}?host=antigravity`, { method: "HEAD" });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("x-exoskeleton-ui-build")).toBe(expectedBuildId);
      expect(await headRes.text()).toBe("");
    } finally {
      liveShell.dispose();
    }
  });

  it("enforces read-only methods, host validation, access gate, and live re-rendering across builds", async () => {
    const webServer = createHttpWebServerAdapter();
    let allow = true;
    let currentBuild = "aaaa1111";
    let banner = "LIVE_V1";

    const liveShell = mountLiveShellRoutes(webServer, {
      checkAccess: () => (allow ? { ok: true, status: 200, error: "" } : { ok: false, status: 403, error: "仅本机可访问" }),
      getBuildId: () => currentBuild,
      renderHtml: (meta: { buildId: string; embeddedHost?: string; bridgeScriptHtml?: string }) =>
        `<!doctype html><html><head>${meta.bridgeScriptHtml || ""}</head><body><main data-build="${meta.buildId}" data-host="${meta.embeddedHost || ""}">${banner}</main></body></html>`,
    });
    const { origin } = await startTestServer(webServer);

    try {
      // Method restriction
      const postRes = await fetch(`${origin}${LIVE_SHELL_ROUTE_PATH}`, { method: "POST" });
      expect(postRes.status).toBe(405);
      expect(postRes.headers.get("allow")).toContain("GET");

      // Host validation blocks injection chars
      const badHostRes = await fetch(`${origin}${LIVE_SHELL_ROUTE_PATH}?host=${encodeURIComponent("<script>alert(1)</script>")}`);
      expect(badHostRes.status).toBe(400);

      // Live updates reflect immediately on next GET without restarting route
      const v1 = await fetch(`${origin}${LIVE_SHELL_ROUTE_PATH}?host=antigravity`);
      expect(v1.headers.get("x-exoskeleton-ui-build")).toBe("aaaa1111");
      expect(await v1.text()).toContain("LIVE_V1");

      currentBuild = "bbbb2222";
      banner = "LIVE_V2_UPDATED";
      const v2 = await fetch(`${origin}${LIVE_SHELL_ROUTE_PATH}?host=antigravity`);
      expect(v2.headers.get("x-exoskeleton-ui-build")).toBe("bbbb2222");
      expect(await v2.text()).toContain("LIVE_V2_UPDATED");

      // Access gate blocks unauthorized requests
      allow = false;
      const denied = await fetch(`${origin}${LIVE_SHELL_ROUTE_PATH}?host=antigravity`);
      expect(denied.status).toBe(403);
    } finally {
      liveShell.dispose();
    }
  });

  it("exports UNIFIED_NAV_LINKS, resolves direct URLs, renders semantic topbar nav HTML, and serves /ui/nav", async () => {
    expect(UNIFIED_NAV_LINKS.map((x) => x.id)).toEqual(["home", "rooms", "team", "preview", "mobile"]);
    const ws = "C:\\repo\\demo project";
    const encWs = encodeURIComponent(ws);

    expect(resolveUnifiedEntryUrl("home", { origin: "http://127.0.0.1:18956" })).toBe("http://127.0.0.1:18956/");
    expect(resolveUnifiedEntryUrl("rooms", { origin: "http://127.0.0.1:18956", workspaceDir: ws })).toBe(
      `http://127.0.0.1:18956/rooms?workspaceDir=${encWs}`,
    );
    expect(resolveUnifiedEntryUrl("team", { origin: "http://127.0.0.1:18956", workspaceDir: ws })).toBe(
      `http://127.0.0.1:18956/team?workspaceDir=${encWs}`,
    );
    expect(resolveUnifiedEntryUrl("preview", { origin: "http://127.0.0.1:18956", workspaceDir: ws })).toBe(
      `http://127.0.0.1:18956/index.html?viewTab=preview&workspaceDir=${encWs}#preview`,
    );
    expect(resolveUnifiedEntryUrl("mobile", { origin: "http://127.0.0.1:18956" })).toBe(
      "http://127.0.0.1:18956/index.html?viewTab=connect#mobile",
    );

    const links = buildUnifiedNavLinks({ origin: "http://127.0.0.1:18956", workspaceDir: ws });
    expect(links.find((l) => l.id === "rooms")?.label).toBe("项目群聊");
    expect(links.find((l) => l.id === "team")?.disabled).toBe(false);
    expect(buildUnifiedNavLinks({ origin: "http://127.0.0.1:18956" }).find((l) => l.id === "team")?.disabled).toBe(true);

    const navHtml = renderUnifiedNavHtml({ workspaceDir: ws, activeId: "home" });
    expect(navHtml).toContain("项目群聊");
    expect(navHtml).toContain("协作进度");
    expect(navHtml).toContain("手机与更新");
    expect(navHtml).toContain(`/rooms?workspaceDir=${encWs}`);
    expect(navHtml).toContain(`/team?workspaceDir=${encWs}`);
    expect(navHtml).toContain(`data-open-modal="pairModal"`);

    const webServer = createHttpWebServerAdapter();
    let origin = "";
    const liveShell = mountLiveShellRoutes(webServer, {
      getOrigin: () => origin,
      getActiveWorkspaceDir: () => ws,
    });
    const started = await startTestServer(webServer);
    origin = started.origin;
    try {
      const navRes = await fetch(`${origin}${LIVE_SHELL_NAV_ROUTE_PATH}?host=antigravity`);
      expect(navRes.status).toBe(200);
      const navBody = (await navRes.json()) as { ok: boolean; embedded: boolean; links: Array<{ id: string; href: string }> };
      expect(navBody.ok).toBe(true);
      expect(navBody.embedded).toBe(true);
      expect(navBody.links.find((l) => l.id === "rooms")?.href).toBe(`${origin}/rooms?workspaceDir=${encWs}`);
    } finally {
      liveShell.dispose();
    }
  });
});
