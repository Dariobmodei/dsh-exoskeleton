import { expect, it, vi } from "vitest";
import { createE2eeStreamHandlers } from "./e2ee-stream-handlers.mjs";
import { mountMobileHostRoutes } from "./mobile-host-routes.mjs";
import { mobileCodexTurn } from "./mobile-codex-target.mjs";

const picked = { hostId: "codex", id: "selected", sessionId: "selected", workspaceDir: "/selected", title: "Original" };
const send = { hostId: "codex", sessionId: picked.id, workspaceDir: picked.workspaceDir, mode: "existing",
  requestId: "phone-1", text: "Report", deviceId: "fake-payload-id" };

function fixture(extra: Record<string, any> = {}) {
  const success = { ok: true, hostId: "codex", sessionId: picked.id, deliveryId: "receipt-1",
    requestId: send.requestId, reply: "real answer", queued: false, completed: true, deliveryStatus: "sent_live" };
  const api = {
    historyCodexMobile: vi.fn(async (_args: any): Promise<any> => ({ ok: false })),
    listCodexMobile: vi.fn(async () => ({ ok: true, sessions: [{ ...picked, hidden: "private" }] })),
    sendCodexMobile: vi.fn(async (args: any) => ({ ...success, requestId: args.requestId })),
    readCodexMobile: vi.fn(async (_args: any) => success),
  };
  const relay = { listAllSessions: vi.fn(async () => ({ hosts: [], sessions: [] })), sendToSession: vi.fn() };
  const ws = createE2eeStreamHandlers({ sessionRelay: relay, codexMobile: api, ...extra });
  const handlers = new Map<string, Function>();
  const projectRoom = vi.fn(async (_body: any, _identity: any) => ({ ok: true, items: ["room"] }));
  const host = mountMobileHostRoutes({ register: (route: any) => { handlers.set(route.path, route.handler); } }, {
    projectRoom, checkAccess: (req: any) => ({ ok: !req.headers.authorization || req.headers.authorization === "Bearer paired-test", status: 401 }),
    sendJson: (res: any, status: number, data: any) => Object.assign(res, { status, data }),
    readJsonBody: (req: any) => req.body, codexMobile: api, disableHostProcessDiscovery: true, ...extra,
  });
  const call = async (name: string, body: any = null, authorization = "Bearer paired-test") => {
    const url = "/api/exoskeleton/mobile/" + name;
    const result: any = {};
    await handlers.get(url.split("?")[0])!({ method: body ? "POST" : "GET", url, headers: { authorization }, body }, result);
    return result;
  };
  return { api, ws, call, success, relay, host, projectRoom };
}

it("rejects unpaired browser / invalid bearer and non-authenticated stream calls without touching a host", async () => {
  const { api, ws, call } = fixture();
  expect((await call("sessions?hostId=codex", null, "")).status).toBe(403);
  expect((await call("chat", send, "")).status).toBe(403);
  expect((await call("chat", send, "Bearer unpaired")).status).toBe(401);
  expect((await ws.onSessionSend(send)).ok).toBe(false);
  await expect(ws.onSessionAttach(send)).rejects.toThrow();
  for (const fn of Object.values(api)) expect(fn).not.toHaveBeenCalled();
});

it("returns real Codex sessions above other hosts, omits private fields and checks HTTP receipt ownership", async () => {
  const { api, call } = fixture();
  const list = await call("sessions?hostId=codex");
  expect(list.data.sessions[0]).toMatchObject(picked);
  expect(JSON.stringify(list)).not.toContain("private");
  expect((await call("chat", send)).data).toMatchObject({ ok: true, completed: true, reply: "real answer" });
  const owner = api.sendCodexMobile.mock.calls[0][0].deviceId;
  expect(owner).not.toBe(send.deviceId);
  expect(owner).not.toContain("paired-test");
  const query = { ...send, text: undefined, action: "receipt" };
  expect((await call("chat", query)).data).toMatchObject({ ok: true, completed: true, deliveryId: "receipt-1" });
  expect(api.readCodexMobile.mock.calls[0][0].deviceId).toBe(owner);
  expect((await call("chat", { ...query, requestId: "" })).status).toBe(400);
  expect((await call("chat", { ...query, deliveryId: "unrelated" })).status).toBe(502);
  expect(api.sendCodexMobile).toHaveBeenCalledTimes(1);
});

it("keeps WS mirror, delayed result and old client check on the selected original thread", async () => {
  const { api, ws, success, relay } = fixture();
  const stream = { ...send, paired: true, deviceId: "paired-phone", emitDelta: vi.fn() };
  const mirror = await ws.onSessionAttach({ paired: true, deviceId: "paired-phone", hostId: "auto" });
  expect(mirror.sessions[0]).toMatchObject(picked);
  expect(mirror.sessionId).toBe("");
  await expect(ws.onSessionAttach({ ...stream, workspaceDir: "/other" })).rejects.toThrow();
  api.sendCodexMobile.mockResolvedValueOnce({ ...success, completed: false, queued: true, reply: "", deliveryStatus: "queued_codex" });
  expect(await ws.onSessionSend(stream)).toMatchObject({ completed: false, queued: true, deliveryId: "receipt-1" });
  const last = await ws.onSessionSend({ ...stream, text: "查上条回复", requestId: "query" });
  expect(last).toMatchObject({ completed: true, queued: false, reply: "real answer" });
  expect(api.readCodexMobile.mock.calls[0][0]).toMatchObject({ deviceId: "paired-phone", sessionId: picked.id, requestId: "" });
  const sync = await ws.onSessionAttach(stream);
  expect(sync.messages[0]).toMatchObject({ text: "real answer", deliveryId: "receipt-1" });
  expect(api.sendCodexMobile).toHaveBeenCalledTimes(1);
  expect(relay.sendToSession).not.toHaveBeenCalled();
});

it("allows only paired project room requests, replaces any client device claim with a verified identity", async () => {
  const { projectRoom, call } = fixture();
  const body = { workspaceDir: picked.workspaceDir, deviceId: "client-claim" };
  expect((await call("room", body, "")).status).toBe(403);
  expect((await call("room", body, "Bearer not-paired")).status).toBe(401);
  expect((await call("room", null)).status).toBe(405);
  expect((await call("room", [])).status).toBe(400);
  expect(projectRoom).not.toHaveBeenCalled();
  expect((await call("room", body)).data).toMatchObject({ ok: true, items: ["room"] });
  const [input, owner] = projectRoom.mock.calls[0];
  expect(input).toEqual({ workspaceDir: picked.workspaceDir });
  expect(owner.deviceId).toMatch(/^http:/);
  expect(JSON.stringify(owner)).not.toContain("paired-test");
});

it("merges list refreshes, shows visible history only and preserves partial vs unconfirmed replies", async () => {
  const { api, call, ws, success } = fixture();
  await Promise.all([call("sessions?hostId=codex"), call("status"), call("hosts"),
    ws.onSessionAttach({ paired: true, deviceId: "test", hostId: "auto" })]);
  expect(api.listCodexMobile).toHaveBeenCalledTimes(1);
  api.historyCodexMobile.mockResolvedValue({ ok: true, sessionId: picked.id, messages: [
    { id: "a", role: "user", phase: "user", text: "question" },
    { id: "b", role: "assistant", phase: "commentary", text: "working" },
    { id: "private", role: "tool", phase: "internal", text: "private" },
    { id: "c", role: "assistant", phase: "final_answer", text: "answer" },
  ], nextCursor: "earlier" });
  const history = (await call("chat", { ...send, text: undefined, action: "history" })).data;
  expect(history.messages.map((item: any) => item.text)).toEqual(["question", "working", "answer"]);
  expect(history.nextCursor).toBe("earlier");
  const sync = await ws.onSessionAttach({ ...send, paired: true });
  expect(sync.messages).toEqual(history.messages);
  expect(api.sendCodexMobile).not.toHaveBeenCalled();
  api.sendCodexMobile.mockResolvedValueOnce({ ...success, completed: false, partial: true,
    reply: "progress", deliveryStatus: "in_progress", queued: true } as any);
  expect((await call("chat", send)).data).toMatchObject({ completed: false, partial: true, reply: "progress", state: "in_progress" });
  api.sendCodexMobile.mockResolvedValueOnce({ ...success, completed: false, queued: false, deliveryStatus: "unconfirmed", reply: "uncertain" });
  expect((await call("chat", send)).data).toMatchObject({ completed: false, queued: false, reply: "uncertain", state: "unconfirmed" });
});

it("lists the existing Antigravity receiver with no LS or automatic create, preserving original session and project", async () => {
  const ag = { ...picked, hostId: "antigravity" };
  const projectReceiver = vi.fn(async () => ({ ready: true, state: "ready", reason: "agentapi_present", sessions: [ag, ag] }));
  const sessionHistory = vi.fn(async (x: any) => ({ ok: true, ...x, messages: [], scope: "relay", notice: "仅有外骨骼往来" }));
  const { ws, call, relay } = fixture({ projectReceiver, sessionHistory });
  expect((await call("sessions?hostId=antigravity", null, "")).data.sessions).toHaveLength(0);
  expect(projectReceiver).not.toHaveBeenCalled();
  expect((await call("sessions?hostId=antigravity")).data.sessions).toHaveLength(1);
  const list = (await call("hosts")).data.hosts;
  const detail = { supportsCreateLive: false, supportsExistingDirect: true, callable: true, status: "在线 · 指定会话" };
  expect(list.find((x: any) => x.hostId === ag.hostId)).toMatchObject(detail);
  const args = { ...ag, deviceId: "phone", paired: true, requestId: "ag-1", mode: "existing", text: "test" };
  const mirror = await ws.onSessionAttach(args);
  expect(mirror.hosts.find((x: any) => x.hostId === ag.hostId)).toMatchObject(detail);
  expect(mirror.messages[0]).toMatchObject({ role: "system", text: "仅有外骨骼往来" });
  expect((await call("chat", { ...ag, action: "history" })).data).toMatchObject({ scope: "relay" });
  expect((await call("chat", { hostId: ag.hostId, text: "no target" })).status).toBe(409);
  expect((await ws.onSessionSend({ ...args, sessionId: "", mode: "new" })).reason).toBe("existing_session_required");
  expect((await ws.onSessionSend({ ...args, workspaceDir: "/wrong" })).reason).toBe("session_workspace_mismatch");
  expect(relay.sendToSession).not.toHaveBeenCalled();
  relay.sendToSession.mockResolvedValueOnce({ ok: true, targetSessionId: ag.id, targetHostId: ag.hostId,
    deliveryStatus: "queued_codex", deliveryId: "receipt-ag", wake: { state: "accepted" } });
  const result = await ws.onSessionSend({ ...args, workspaceDir: "", emitDelta: vi.fn() });
  expect(result).toMatchObject({ ok: true, sessionId: ag.id, hostId: ag.hostId, wake: { state: "accepted" }, queued: true });
  expect(relay.sendToSession.mock.calls[0][0]).toMatchObject({ sessionId: ag.id, targetHostId: ag.hostId,
    workspaceDir: ag.workspaceDir, mode: "existing", autoActivateIdle: true });
});

it("fails closed on mismatched host, receipt, or session and never sends new or queue-only requests", async () => {
  const { api, ws, success, call, relay } = fixture();
  expect((await call("chat", { ...send, targetHostId: "dsh" })).status).toBe(400);
  expect((await call("chat", { ...send, mode: "new" })).status).toBe(400);
  expect((await call("chat", { ...send, queueOnly: true })).status).toBe(400);
  expect((await call("chat", { ...send, sessionId: "" })).status).toBe(400);
  expect(api.sendCodexMobile).not.toHaveBeenCalled();
  api.sendCodexMobile.mockResolvedValueOnce({ ...success, sessionId: "other" });
  const wrong = await ws.onSessionSend({ ...send, paired: true });
  expect(wrong.reason).toBe("target_receipt_mismatch");
  expect(wrong.reply).toBeUndefined();
  api.sendCodexMobile.mockResolvedValueOnce({ ...success, hostId: "dsh" });
  expect((await mobileCodexTurn(api, send)).ok).toBe(false);
  expect(relay.sendToSession).not.toHaveBeenCalled();
});
