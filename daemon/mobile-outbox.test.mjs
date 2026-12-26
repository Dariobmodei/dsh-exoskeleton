const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createReportOutbox, supportsReport } from "./mobile-outbox.mjs";
import { createReportEvents } from "./mobile-report-events.mjs";
import { createMobileReporter } from "./mobile-report.mjs";

const sample = { action: "queue", deviceId: "test-a", reportId: "r-a", title: "虚拟验收", text: "待送正文" };
const query = { action: "status", deviceId: sample.deviceId, reportId: sample.reportId };
const cancel = { ...query, action: "cancel" };
function setup(t) {
  const exoHome = mkdtempSync(join(tmpdir(), "exo-outbox-"));
  (t.after ? t.after.bind(t) : t.onTestFinished.bind(t))(() => rmSync(exoHome, { recursive: true, force: true }));
  const pending = join(exoHome, "tape", "outgoing-reports");
  const receipts = join(exoHome, "tape", "mobile-reports");
  let now = Date.parse("2026-01-01T00:00:00Z");
  const calls = [], devices = new Set();
  const stream = {
    isPairedDevice: id => devices.has(id),
    getStatus: () => ({ devices: [...devices].map(deviceId => ({ deviceId, connected: true })) }),
    async sendRelayCommand(deviceId, { commandId, commandType, payload }) {
      calls.push({ deviceId, commandId, commandType, payload });
      await stream.delay;
      return { ok: true, acked: true, completed: true, commandId, deviceId, result: {
        reportId: payload.reportId, received: true, stored: true, displayed: false, notified: true,
      } };
    },
  };
  const options = { exoHome, getE2eeStream: () => stream, nowFn: () => now };
  const restart = () => createReportOutbox(options);
  const body = () => readdirSync(pending).map(f => readFileSync(join(pending, f), "utf8")).join("\n");
  return { ...restart(), restart, options, devices, calls, stream, pending, receipts, body, advance: ms => { now += ms; } };
}

test("versions and explicit addressing are mandatory", async t => {
  for (const version of [undefined, "", "4.2.0", "3.99.101", "4.2.1-test", "4.2", "unknown"])
    assert.equal(supportsReport(version), false);
  for (const version of ["4.2.1", "4.2.2", "4.10.0", "5.0.0"]) assert.equal(supportsReport(version), true);
  const { report, calls } = setup(t);
  for (const bad of [{ deviceId: "auto" }, { title: "" }, { reportId: "../id" }, { text: " " },
    { commandType: "decision_push" }, { action: "unknown" }])
    assert.equal((await report({ ...sample, ...bad })).status, 400);
  assert.equal((await report(query)).status, 404);
  assert.equal(calls.length, 0);
});

test("offline queue is delivered only on same paired and supported device, even after restart", async t => {
  const { report, restart, calls, devices, body } = setup(t);
  const wait = await report(sample);
  assert.equal(wait.status, 202);
  assert.equal(wait.body.queued, true);
  assert.equal(wait.body.received, false);
  assert.equal(wait.body.readConfirmed, false);
  assert.equal((await report(sample)).body.replay, true);
  const service = restart();
  devices.add("test-b");
  await service.connected("test-b", "4.2.2");
  devices.add(sample.deviceId);
  await service.connected(sample.deviceId, "4.2.0");
  assert.equal((await service.report(query)).body.reason, "needs_update");
  for (const action of ["queue", "status", "cancel"])
    assert.equal((await service.report({ ...sample, action, deviceId: "test-b" })).status, 409);
  assert.equal((await service.report({ ...sample, text: "改写" })).status, 409);
  assert.equal(calls.length, 0);
  await service.connected(sample.deviceId, "4.2.1");
  const result = await restart().report(query);
  assert.equal(result.body.received, true);
  assert.equal(result.body.stored, true);
  assert.equal(result.body.readConfirmed, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].deviceId, sample.deviceId);
  assert.equal(calls[0].commandType, "progress_report");
  assert.equal(calls[0].payload.text, sample.text);
  assert.ok(!body().includes(sample.text));
  assert.equal((await restart().report(sample)).body.replay, true);
  assert.equal(calls.length, 1);
});

test("unverified device announcement cannot enable a later unknown-version connection", async t => {
  const { report, connected, devices, calls } = setup(t);
  await connected(sample.deviceId, "4.2.2");
  devices.add(sample.deviceId);
  await connected(sample.deviceId);
  assert.equal((await report(sample)).body.queued, true);
  assert.equal(calls.length, 0);
});

test("concurrent connection events and same-id queue calls send exactly once, no recall in flight", async t => {
  const { report, connected, calls, devices, stream, restart } = setup(t);
  await report(sample);
  devices.add(sample.deviceId);
  let release;
  stream.delay = new Promise(resolve => { release = resolve; });
  const first = connected(sample.deviceId, "4.2.2");
  const requests = Array.from({length: 6}, () => report(sample));
  const reconnect = restart().connected(sample.deviceId, "4.2.2");
  assert.equal((await report(cancel)).status, 409);
  release();
  await Promise.all([first, reconnect, ...requests]);
  assert.equal(calls.length, 1);
  assert.equal((await report(query)).body.received, true);
});

test("cancel and expiration keep a tombstone but clear stored text", async t => {
  const { report, advance, restart, calls, devices, body } = setup(t);
  await report(sample);
  assert.equal((await report(cancel)).body.status, "cancelled");
  assert.equal((await report(cancel)).body.replay, true);
  assert.equal((await report(sample)).body.queued, false);
  assert.equal(body().includes(sample.text), false);
  const next = { ...sample, reportId: "r-b" };
  await report(next);
  advance(48 * 3600 * 1000);
  const resumed = restart();
  assert.equal((await resumed.report({ ...query, reportId: next.reportId })).body.status, "expired");
  assert.equal(body().includes(sample.text), false);
  devices.add(sample.deviceId);
  await resumed.connected(sample.deviceId, "4.2.2");
  assert.equal(calls.length, 0);
});

test("missing receipt after dispatch fails closed on retries, queries and restart", async t => {
  const { report, connected, devices, restart, receipts, calls } = setup(t);
  devices.add(sample.deviceId);
  await connected(sample.deviceId, "4.2.2");
  assert.equal((await report(sample)).body.received, true);
  unlinkSync(join(receipts, readdirSync(receipts)[0]));
  for (const input of [query, sample, { ...sample, action: "send" }]) {
    const result = await restart().report(input);
    assert.equal(result.status, 409);
    assert.equal(result.body.received, false);
    assert.match(result.body.error, /回执/);
  }
  assert.equal(calls.length, 1);
});

test("a broken queue row does not block another report or cause a retry", async t => {
  const { report, connected, devices, calls, pending } = setup(t);
  await report(sample);
  writeFileSync(join(pending, readdirSync(pending)[0]), "{");
  assert.equal((await report(sample)).status, 503);
  await report({ ...sample, reportId: "separate" });
  devices.add(sample.deviceId);
  await connected(sample.deviceId, "4.2.1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.reportId, "separate");
});

test("an authenticated poll can precede the stream by one minute but cannot replace a live capability", async t => {
  const { connected, report, calls, devices, advance } = setup(t);
  await report(sample);
  await connected(sample.deviceId, "4.2.1", "poll");
  advance(60_000);
  devices.add(sample.deviceId);
  await connected(sample.deviceId, undefined, "connected");
  assert.equal(calls.length, 0);
  await connected(sample.deviceId, "4.2.0", "stream");
  await connected(sample.deviceId, "4.2.1", "poll");
  assert.equal(calls.length, 0);
  devices.clear();
  await connected(sample.deviceId, undefined, "disconnected");
  await connected(sample.deviceId, "4.2.1", "poll");
  advance(59_999);
  assert.equal(calls.length, 0);
  devices.add(sample.deviceId);
  await connected(sample.deviceId, undefined, "connected");
  assert.equal(calls.length, 1);
  await connected(sample.deviceId, undefined, "disconnected");
  await connected(sample.deviceId, undefined, "connected");
  assert.equal((await report({ ...sample, reportId: "next" })).body.queued, true);
  assert.equal(calls.length, 1);
});

test("opening a stored report is bound to its original phone, recorded once and never inferred as read", async t => {
  const { options, devices, calls, advance } = setup(t);
  const service = createReportEvents(options);
  devices.add(sample.deviceId);
  devices.add("other-device");
  service.wake(sample.deviceId, "4.2.2", "stream");
  assert.equal(await service.opened(sample.deviceId, sample.reportId), false);
  const result = await service.report(sample);
  assert.equal(result.body.opened, false);
  assert.equal(await service.opened("other-device", sample.reportId), false);
  devices.delete(sample.deviceId);
  assert.equal(await service.opened(sample.deviceId, sample.reportId), false);
  devices.add(sample.deviceId);
  assert.equal(await service.opened(sample.deviceId, sample.reportId), true);
  const receipt = (await service.report(query)).body;
  assert.ok(receipt.opened && receipt.openedAt && receipt.stored && !receipt.readConfirmed);
  advance(5000);
  const next = createReportEvents(options);
  assert.equal(await next.opened(sample.deviceId, sample.reportId), true);
  assert.equal((await next.report(query)).body.openedAt, receipt.openedAt);
  assert.equal(calls.length, 1);
});

test("immediate reports also require paired confirmation when a stream exposes this check", async t => {
  const { options, stream, calls } = setup(t);
  stream.getStatus = () => ({ devices: [{ deviceId: sample.deviceId, connected: true }] });
  const immediate = createMobileReporter(options);
  assert.equal((await immediate({ ...sample, action: "send" })).status, 409);
  assert.equal(calls.length, 0);
});
