const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createReportEvents } from "./mobile-report-events.mjs";
import { createReportDesk, registerReportDesk } from "./mobile-report-desk.mjs";
import { isAllowedE2eeInnerPath } from "./remote-tunnel.mjs";

const lookup = { action: "devices" };
const id = "mock-private-device-address";
const agent = { hostId: "codex", sessionId: "session-one", workspaceDir: "/test/a" };
const other = { ...agent, sessionId: "session-two" };
const sample = { action: "queue", reportId: "r-shared", title: "桌面与项目测试", text: "该正文应只在待送文件与目标手机存在" };
function setup(t) {
  const exoHome = mkdtempSync(join(tmpdir(), "exo-desk-"));
  (t.after ? t.after.bind(t) : t.onTestFinished.bind(t))(() => rmSync(exoHome, { recursive: true, force: true }));
  const current = new Map(), sent = [];
  const stream = {
    getStatus() { return { devices: [...current.values()] }; },
    isPairedDevice(deviceId) { return current.get(deviceId)?.paired === true; },
    async sendRelayCommand(deviceId, { commandId, payload }) {
      sent.push({ deviceId, payload });
      return { ok: true, completed: true, commandId, deviceId, result: {
        reportId: payload.reportId, received: true, stored: true, displayed: false, notified: true,
      } };
    },
  };
  const options = { exoHome, getE2eeStream: () => stream };
  const reports = createReportEvents(options);
  const build = () => createReportDesk({ ...options, reports, getUpgrade: async () => ({
    available: true, versionName: "4.2.2", abi: "arm64-v8a",
  }) });
  const desk = build();
  function connect(deviceId, version = "", paired = true) {
    current.set(deviceId, { deviceId, paired, appVersion: version, connected: true,
      lastVerifiedAt: new Date().toISOString(), entry: "restricted" });
    reports.wake(deviceId, undefined, "connected");
    if (version) reports.wake(deviceId, version, "stream");
    desk.remember(deviceId, version);
  }
  function disconnect(deviceId) {
    current.delete(deviceId);
    reports.wake(deviceId, undefined, "disconnected");
  }
  return { ...desk, reports, sent, build, connect, disconnect, exoHome };
}

test("report desk requires local JSON POST and is never a mobile action", async () => {
  let route, calls = 0;
  registerReportDesk({ register: r => { route = r; } }, {
    checkLocalAccess: req => ({ ok: req.local === true }), sendJson: (res, status) => { res.status = status; },
    readJsonBody: async () => lookup, run: async () => { calls++; return { ok: true }; },
  });
  const origin = "http://127.0.0.1:1234";
  assert.equal(isAllowedE2eeInnerPath(route.path), null);
  const request = async (extra = {}, headers = {}) => {
    const res = { setHeader() {} };
    await route.handler({ method: "POST", local: true, ...extra,
      headers: { host: "127.0.0.1:1234", origin, "content-type": "application/json", ...headers } }, res);
    return res.status;
  };
  assert.equal(await request({ local: false }), 403);
  assert.equal(await request({ method: "GET" }), 405);
  assert.equal(await request({}, { origin: "https://other.invalid" }), 403);
  assert.equal(await request({}, { origin: "https://127.0.0.1:1234" }), 403);
  assert.equal(await request({}, { "sec-fetch-site": "cross-site" }), 403);
  assert.equal(await request({}, { "content-type": "text/plain" }), 415);
  assert.equal(calls, 0);
  assert.equal(await request(), 200);
  assert.equal(calls, 1);
});

test("only authenticated devices are selectable, and stale version claims do not survive a reconnect", async t => {
  const { run, build, connect, disconnect } = setup(t);
  assert.equal((await run({ action: ["devices"] })).status, 400);
  connect("unverified", "4.2.2", false);
  assert.equal((await run(lookup)).devices.length, 0);
  connect(id, "4.2.2");
  const result = await run(lookup), selected = result.devices[0];
  assert.equal(selected.verified, true);
  assert.equal(selected.canReport, true);
  assert.equal(selected.appVersion, "4.2.2");
  assert.equal(selected.entry, "restricted");
  assert.ok(!JSON.stringify(result).includes(id));
  assert.equal(result.firstUpgrade.versionName, "4.2.2");
  disconnect(id);
  const old = (await build().run(lookup)).devices[0];
  assert.equal(old.connected, false);
  assert.equal(old.verified, true);
  assert.equal(old.canReport, false);
  assert.equal(old.appVersion, "4.2.2");
  connect(id);
  const fresh = (await run(lookup)).devices[0];
  assert.equal(fresh.deviceId, selected.deviceId);
  assert.equal(fresh.connected, true);
  assert.equal(fresh.appVersion, "");
  assert.equal(fresh.canReport, false);
});

test("desktop sees pending project reports but cannot cancel them or confuse identical identifiers", async t => {
  const { run, connect, disconnect, sent, exoHome, build } = setup(t);
  connect(id, "4.2.0");
  const deviceId = (await run(lookup)).devices[0].deviceId;
  disconnect(id);
  const input = { ...sample, deviceId }, cancel = { action: "cancel", deviceId, reportId: sample.reportId };
  const project = await run(input, agent);
  assert.ok(project.queued && project.canCancel && project.own);
  assert.equal((await run(input, agent)).replay, true);
  assert.equal((await run({ ...input, text: "改写" }, agent)).status, 409);
  assert.equal((await run(cancel)).status, 404);
  for (const who of [other, { ...agent, workspaceDir: "/test/b" }, { ...agent, hostId: "antigravity" }]) {
    assert.equal((await run(lookup, who)).reports.length, 0);
    assert.equal((await run(cancel, who)).status, 404);
  }
  assert.equal((await run({ ...input, deviceId: id })).ok, false);
  assert.equal((await run({ ...input, source: "project" })).ok, false);
  assert.equal((await run(input)).canCancel, true);
  const records = (await build().run(lookup)).reports;
  assert.deepEqual(records.map(x => [x.source, x.canCancel]), [["desktop", true], ["project", false]]);
  for (const raw of [sample.text, sample.title, id, agent.workspaceDir, agent.sessionId])
    assert.ok(!JSON.stringify(records).includes(raw));
  const index = readFileSync(join(exoHome, "tape", "report-index.json"), "utf8");
  assert.ok(!index.includes(sample.text) && !index.includes(sample.title));
  assert.equal((await run(cancel, agent)).status, "cancelled");
  assert.equal((await run({ ...cancel, action: "status" })).status, "queued");
  assert.equal((await run(cancel)).status, "cancelled");
  assert.equal(sent.length, 0);
});

test("authentic receipt, explicit opening and retry are distinct for desk and project", async t => {
  const { run, connect, sent, reports } = setup(t);
  connect(id, "4.2.2");
  const deviceId = (await run(lookup)).devices[0].deviceId;
  const input = { ...sample, deviceId };
  const sentByAgent = await run(input, agent);
  assert.ok(sentByAgent.stored && sentByAgent.notified);
  assert.ok(!sentByAgent.opened && !sentByAgent.readConfirmed && !sentByAgent.canCancel);
  assert.equal(sent[0].payload.sessionId, agent.sessionId);
  assert.equal(await reports.opened(id, sent[0].payload.reportId), true);
  const row = (await run(lookup)).reports[0];
  assert.ok(row.opened && !row.readConfirmed && !row.own);
  assert.ok((await run(input, agent)).replay);
  assert.equal(sent.length, 1);
});
