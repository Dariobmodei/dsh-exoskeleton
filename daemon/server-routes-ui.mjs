/**
 * Core UI, health, vendor asset, team progress & project-room routes
 * extracted from `daemon/server.mjs` (`daemon/server-routes-ui.mjs`).
 */
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { computeLiveUiBuildId, mountLiveShellRoutes } from "./live-shell-route.mjs";
import { renderCornerDecisionHtml, renderPeekHtml } from "./peek-ui.mjs";
import { renderProjectRoom } from "./project-room-page.mjs";
import { renderStandaloneHtml } from "./standalone-ui.mjs";
import { renderTeamPage } from "./team-page.mjs";
import {
  API_PREFIX,
  VENDOR_MIME,
  checkLocalDaemonAccess,
  headerValue,
  isSameFsPath,
  readJsonBody,
  resolveVendorFile,
  sendHtml,
  sendJson,
} from "./server-helpers.mjs";

const FAVICON_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1F6F5B"/><path d="M9 11h14v3H12.5v3.5h9v3h-9V24H23v3H9V11z" fill="#F7F7F5"/></svg>',
  "utf8",
);

const STRICT_PAGE_CSP =
  "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/**
 * Mount daemon-native health, standalone console UI, live thin-shell, `/team`,
 * `/peek`, `/corner-decision`, and `/vendor/*` routes.
 */
export function mountCoreUiRoutes(webServer, ctx) {
  const {
    version,
    uiBuildId,
    startedAtMs,
    getHost,
    getPort,
    getOrigin,
    getApiBase,
    getUiUrl,
    getHotOrgans,
    getActiveWorkspaceDir,
    listWorkspaces,
    resolveWorkspaceEntrySync,
  } = ctx;

  const disposers = [];

  disposers.push(
    webServer.register({
      kind: "exact",
      path: "/health",
      auth: "anonymous",
      handler: (req, res) => {
        if ((req.method || "GET").toUpperCase() !== "GET") {
          res.setHeader("allow", "GET");
          sendJson(res, 405, { ok: false, error: `Method ${req.method} not allowed` });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version,
          uiBuildId,
          uptimeSec: Math.max(0, Math.round((Date.now() - startedAtMs) / 100) / 10),
          projectTeam: getHotOrgans().has("project-team") ? 1 : 0,
          host: getHost(),
          port: getPort(),
          origin: getOrigin(),
          apiBase: getApiBase(),
          uiUrl: getUiUrl(),
          standalone: true,
        });
      },
    }),
  );

  const renderUiHandler = (req, res) => {
    if ((req.method || "GET").toUpperCase() !== "GET") {
      res.setHeader("allow", "GET");
      sendJson(res, 405, { ok: false, error: `Method ${req.method} not allowed` });
      return;
    }
    let uiWorkspaceDir = getActiveWorkspaceDir();
    try {
      const qWs = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("workspaceDir")?.trim() || "";
      if (qWs) uiWorkspaceDir = resolveWorkspaceEntrySync({ workspaceDir: qWs }).workspaceDir;
    } catch { /* keep active workspace on invalid UI query */ }
    const html = renderStandaloneHtml({
      version,
      buildId: uiBuildId,
      apiPrefix: API_PREFIX,
      workspaceDir: uiWorkspaceDir,
      port: getPort(),
    });
    sendHtml(res, 200, html);
  };

  disposers.push(
    webServer.register({
      kind: "exact",
      path: "/favicon.ico",
      auth: "anonymous",
      handler: (req, res) => {
        const method = (req.method || "GET").toUpperCase();
        if (method !== "GET" && method !== "HEAD") {
          res.setHeader("allow", "GET, HEAD");
          sendJson(res, 405, { ok: false, error: `Method ${method} not allowed` });
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "image/svg+xml; charset=utf-8");
        res.setHeader("cache-control", "public, max-age=86400");
        res.setHeader("content-length", String(FAVICON_SVG.byteLength));
        res.end(method === "HEAD" ? undefined : FAVICON_SVG);
      },
    }),
  );

  disposers.push(webServer.register({ kind: "exact", path: "/", auth: "anonymous", handler: renderUiHandler }));
  disposers.push(webServer.register({ kind: "exact", path: "/index.html", auth: "anonymous", handler: renderUiHandler }));

  const liveShell = mountLiveShellRoutes(webServer, {
    version,
    apiPrefix: API_PREFIX,
    checkAccess: checkLocalDaemonAccess,
    getBuildId: () => computeLiveUiBuildId(),
    getPort,
    getOrigin,
    getActiveWorkspaceDir,
    resolveWorkspaceDir: (ws) => resolveWorkspaceEntrySync({ workspaceDir: ws }).workspaceDir,
    sendJson,
  });
  disposers.push(() => liveShell.dispose());

  disposers.push(
    webServer.register({
      kind: "exact",
      path: "/team",
      auth: "anonymous",
      handler: (req, res) => {
        const gate = checkLocalDaemonAccess(req);
        if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.error }); return; }
        if ((req.method || "GET").toUpperCase() !== "GET") {
          res.setHeader("allow", "GET");
          sendJson(res, 405, { ok: false, error: "进度页只允许读取。" });
          return;
        }
        const params = new URL(req.url || "/", "http://127.0.0.1").searchParams;
        const allWs = params.getAll("workspaceDir");
        const workspaces = listWorkspaces();
        let resolvedWs = "";
        if (allWs.length === 0) {
          const activeWs = getActiveWorkspaceDir();
          if (activeWs && workspaces.some((w) => isSameFsPath(w, activeWs))) {
            resolvedWs = activeWs;
          } else if (workspaces.length > 0) {
            resolvedWs = workspaces[0];
          }
        } else if (allWs.length === 1 && allWs[0] && workspaces.some((w) => isSameFsPath(w, allWs[0]))) {
          resolvedWs = allWs[0];
        }
        if (!resolvedWs) {
          sendJson(res, 404, { ok: false, error: "请从已挂载项目进入协作进度页。" });
          return;
        }
        const ids = params.getAll("ticketId");
        if (ids.length > 1 || (ids.length && !/^[\w][\w.-]{0,119}$/.test(ids[0]))) {
          sendJson(res, 400, { ok: false, error: "请只选择一张有效的工单。" });
          return;
        }
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Content-Security-Policy", STRICT_PAGE_CSP);
        sendHtml(res, 200, renderTeamPage(allWs.length === 0 ? { defaultWorkspaceDir: resolvedWs } : undefined));
      },
    }),
  );

  disposers.push(
    webServer.register({
      kind: "exact",
      path: "/peek",
      auth: "anonymous",
      handler: (req, res) => {
        const gate = checkLocalDaemonAccess(req);
        if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.error }); return; }
        if ((req.method || "GET").toUpperCase() !== "GET") {
          res.setHeader("allow", "GET");
          sendJson(res, 405, { ok: false, error: `Method ${req.method} not allowed` });
          return;
        }
        sendHtml(res, 200, renderPeekHtml({ version, apiPrefix: API_PREFIX }));
      },
    }),
  );

  disposers.push(
    webServer.register({
      kind: "exact",
      path: "/corner-decision",
      auth: "anonymous",
      handler: (req, res) => {
        const gate = checkLocalDaemonAccess(req);
        if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.error }); return; }
        if ((req.method || "GET").toUpperCase() !== "GET") {
          res.setHeader("allow", "GET");
          sendJson(res, 405, { ok: false, error: `Method ${req.method} not allowed` });
          return;
        }
        sendHtml(res, 200, renderCornerDecisionHtml({ version, apiPrefix: API_PREFIX }));
      },
    }),
  );

  disposers.push(
    webServer.register({
      kind: "prefix",
      path: "/vendor/",
      auth: "anonymous",
      handler: (req, res) => {
        const method = (req.method || "GET").toUpperCase();
        if (method !== "GET" && method !== "HEAD") {
          res.setHeader("allow", "GET, HEAD");
          sendJson(res, 405, { ok: false, error: `Method ${method} not allowed` });
          return;
        }
        const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
        const fileName = decodeURIComponent(pathname.slice("/vendor/".length));
        const fullPath = resolveVendorFile(fileName);
        if (!fullPath) {
          sendJson(res, 404, { ok: false, error: `Vendor asset not found: ${fileName}` });
          return;
        }
        const buf = readFileSync(fullPath);
        const mime = VENDOR_MIME[extname(fullPath).toLowerCase()] || "application/octet-stream";
        res.statusCode = 200;
        res.setHeader("content-type", mime);
        res.setHeader("cache-control", "public, max-age=86400");
        res.setHeader("content-length", String(buf.byteLength));
        res.end(method === "HEAD" ? undefined : buf);
      },
    }),
  );

  return {
    liveShell,
    dispose() {
      for (const fn of disposers.splice(0)) {
        try { fn(); } catch { /* ignore */ }
      }
    },
  };
}

/**
 * Mount `/rooms` page and `/api/exoskeleton/project-room` JSON endpoint.
 */
export function mountProjectRoomRoutes(webServer, { group }) {
  const disposers = [];

  disposers.push(
    webServer.register({
      kind: "exact",
      path: "/rooms",
      auth: "anonymous",
      handler(req, res) {
        const gate = checkLocalDaemonAccess(req);
        if (!gate.ok) return sendJson(res, gate.status, { ok: false, error: gate.error });
        if ((req.method || "GET").toUpperCase() !== "GET") {
          res.setHeader("Allow", "GET");
          return sendJson(res, 405, { ok: false, error: "群聊页只允许读取。" });
        }
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Content-Security-Policy", STRICT_PAGE_CSP);
        return sendHtml(res, 200, renderProjectRoom());
      },
    }),
  );

  disposers.push(
    webServer.register({
      kind: "exact",
      path: "/api/exoskeleton/project-room",
      auth: "anonymous",
      async handler(req, res) {
        res.setHeader("Cache-Control", "no-store");
        const gate = checkLocalDaemonAccess(req);
        if (!gate.ok) return sendJson(res, gate.status, { ok: false, error: gate.error });
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST");
          return sendJson(res, 405, { ok: false, error: "请通过群聊入口访问。" });
        }
        if (!/^application\/json(?:\s*;|$)/i.test(headerValue(req, "content-type") || "")) {
          return sendJson(res, 415, { ok: false, error: "群聊只接受 JSON 请求。" });
        }
        const reqOrigin = headerValue(req, "origin");
        const site = headerValue(req, "sec-fetch-site");
        if ((reqOrigin && new URL(reqOrigin).host !== headerValue(req, "host")) || (site && !["same-origin", "none"].includes(site))) {
          return sendJson(res, 403, { ok: false, error: "请从本机群聊页访问。" });
        }
        let input;
        try {
          input = await readJsonBody(req);
        } catch {
          return sendJson(res, 400, { ok: false, error: "无法读取群聊请求。" });
        }
        if ((reqOrigin || site) && (input?.actor !== undefined || input?.sessionId !== undefined)) {
          return sendJson(res, 403, { ok: false, error: "会话身份仅限原宿主命令行使用。" });
        }
        try {
          const result = await group.run(input);
          return sendJson(res, result.ok ? 200 : (result.status || 400), result);
        } catch {
          return sendJson(res, 503, { ok: false, error: "无法确认群聊结果，请先回读原群记录。" });
        }
      },
    }),
  );

  return {
    dispose() {
      for (const fn of disposers.splice(0)) {
        try { fn(); } catch { /* ignore */ }
      }
    },
  };
}
