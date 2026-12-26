const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMobileReporter } from "./mobile-report.mjs";
import { isAllowedE2eeInnerPath } from "./remote-tunnel.mjs";
import { mountMobileRelayRoutes } from "./mobile-relay.mjs";

const sample = { deviceId: "phone-test", reportId: "report-demo", title: "项目进度", text: "私有的汇报原文" };
function fixture(t) {
  const exoHome = mkdtempSync(join(tmpdir(), "exo-progress-"));
  (t.after ? t.after.bind(t) : t.onTestFinished.bind(t))(() => rmSync(exoHome, { recursive: true, force: true }));
  const calls = [];
  const stream = {
    isPairedDevice: id => id === sample.deviceId,
    getStatus: () => ({ devices: [{ deviceId: sample.deviceId, connected: true }] }),
    async sendRelayCommand(deviceId, command, opts) {
      calls.push({ deviceId, command, opts });
      return { ok: true, deviceId, commandId: command.commandId, completed: true, acked: true,
        result: { reportId: command.payload.reportId, received: true, displayed: false, notified: true, stored: true } };
    },
  };
  const options = { exoHome, getE2eeStream: () => stream };
  return { options, stream, calls, report: createMobileReporter(options) };
}

test("same request concurrent or after restart is not resent and receipt stores no report text", async t => {
  const { options, calls, report } = fixture(t);
  const [first, second] = await Promise.all([report(sample), report(sample)]);
  assert.equal(calls.length, 1);
  assert.equal(first.status, 200);
  assert.equal(first.body.status, "received");
  assert.equal(first.body.readConfirmed, false);
  assert.equal(first.body.notified, true);
  assert.equal(first.body.displayed, false);
  assert.equal(second.body.replay, true);
  assert.equal(first.body.commandId, second.body.commandId);
  assert.equal(calls[0].command.commandType, "progress_report");
  assert.equal(calls[0].opts.waitForResult, true);
  assert.equal(calls[0].command.payload.text, sample.text);
  const rebooted = createMobileReporter(options);
  assert.equal((await rebooted(sample)).body.replay, true);
  assert.equal((await rebooted({ ...sample, text: "changed" })).status, 409);
  assert.equal((await rebooted({ ...sample, deviceId: "other" })).status, 409);
  assert.equal((await rebooted({ action: "status", deviceId: sample.deviceId, reportId: sample.reportId })).body.stored, true);
  const dir = join(options.exoHome, "tape", "mobile-reports");
  const text = readFileSync(join(dir, readdirSync(dir)[0]), "utf8");
  for (const raw of Object.values(sample)) assert.equal(text.includes(raw), false);
  assert.equal(calls.length, 1);
});

test("no auto-target, unsupported fields, generic commands, offline sends or remote trigger", async t => {
  const { options, calls, report } = fixture(t);
  for (const extra of [{ deviceId: "auto" }, { reportId: "" }, { commandType: "decision_push" },
    { deviceId: "*" }, { text: "x".repeat(6001) }]) {
    assert.equal((await report({ ...sample, ...extra })).status, 400);
  }
  assert.equal((await report({ ...sample, deviceId: "offline" })).status, 409);
  const path = "/api/exoskeleton/mobile/report";
  assert.equal(isAllowedE2eeInnerPath(path), null);
  let handler;
  const api = mountMobileRelayRoutes({ register(r) { if (r.path === path) handler = r.handler; return () => {}; } },
    { ...options, checkLocalAccess: req => ({ ok: req.local, status: 403 }),
      readJsonBody: req => req.body, sendJson: (res, code, data) => Object.assign(res, { code, data }) });
  for (const [req, code] of [[{ local: false }, 403], [{ headers: { "x-exo-via": "remote-e2ee" } }, 403], [{ method: "GET" }, 405]]) {
    const res = {};
    await handler({ method: "POST", local: true, body: sample, ...req }, res);
    assert.equal(res.code, code);
  }
  api.dispose();
  assert.equal(calls.length, 0);
});

test("acknowledged transport alone, wrong recipient, mismatched report and interrupted result never become a confirmed notification", async t => {
  const { options, stream, report } = fixture(t);
  let count = 0;
  for (const mode of ["ack", "offline", "wrongDevice", "wrongReport", "wrongCommand", "interrupted"]) {
    stream.sendRelayCommand = async (deviceId, command) => {
      count++;
      if (mode === "offline") throw Error("offline");
      return { ok: true, deviceId: mode === "wrongDevice" ? "other" : deviceId,
        commandId: mode === "wrongCommand" ? "other" : command.commandId, acked: true,
        completed: !["ack", "interrupted"].includes(mode),
        result: { reportId: mode === "wrongReport" ? "other" : mode, received: true, notified: true, stored: true } };
    };
    const item = { ...sample, reportId: mode };
    const r = await report(item);
    assert.equal(r.status, 202);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.received, false);
    assert.equal(r.body.notified, false);
    assert.equal((await createMobileReporter(options)(item)).body.replay, true);
  }
  assert.equal(count, 6);
});
