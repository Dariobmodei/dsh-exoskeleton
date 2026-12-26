import assert from "node:assert/strict";
import http from "node:http";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import { connectMobileUsb, usbOptions } from "./mobile-usb.mjs";

function fixture() {
  const st = { serial: "synthetic", map: "", removed: 0 };
  const adb = async args => {
    if (args.join(" ") === "-d get-serialno") return st.serial;
    assert.deepEqual(args.slice(0, 2), ["-s", "synthetic"]);
    const cmd = args.slice(2).join(" ");
    if (cmd === "shell pm path io.github.shellmind") return "package:/data/mock/base.apk";
    if (cmd === "reverse --list") return st.map;
    if (cmd.startsWith("reverse --no-rebind ")) {
      assert.equal(st.map, "");
      st.map = "usb " + args.slice(-2).join(" ");
      return "";
    }
    if (cmd.startsWith("reverse --remove ")) {
      assert.equal(st.map.split(" ")[1], args.at(-1));
      st.map = "";
      st.removed++;
      return "";
    }
    assert.fail("Unexpected ADB operation");
  };
  return { st, adb };
}

test("USB accepts only authenticated allowed mobile routes and removes just its own mapping", async () => {
  const { st, adb } = fixture();
  const routes = [];
  const fake = http.createServer((req, res) => {
    routes.push(req.url);
    assert.equal(req.headers["x-forwarded-for"], undefined);
    res.writeHead(req.headers.authorization === "Bearer synthetic" ? 200 : 401);
    res.end("{}");
  });
  await new Promise(resolve => fake.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + fake.address().port;
  const link = await connectMobileUsb({ origin, adb, readOnly: true });
  try {
    const proxy = "http://127.0.0.1:" + st.map.split(":").at(-1);
    const status = proxy + "/api/exoskeleton/mobile/status";
    const headers = { authorization: "Bearer synthetic", "x-forwarded-for": "fixture" };
    assert.equal((await fetch(status)).status, 401);
    assert.equal((await fetch(proxy + "/api/workbench-v2/state", { headers })).status, 403);
    assert.equal((await fetch(proxy + "/api/exoskeleton/mobile/chat", { method: "POST", headers })).status, 403);
    assert.equal((await fetch(status, { headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await fetch(status, { headers })).status, 200);
    assert.deepEqual(routes, ["/api/exoskeleton/mobile/status", "/api/exoskeleton/mobile/status"]);
    assert.deepEqual(link.stats, { verified: 1, rejected: 1, streams: 0 });
  } finally {
    await link.close();
    await link.close();
    fake.close();
  }
  assert.equal(st.removed, 1);
  assert.equal(st.map, "");
});

test("USB stops for an ambiguous or changed device and preserves existing and replaced maps", async () => {
  const { st, adb } = fixture();
  const origin = "http://127.0.0.1:49999";
  st.serial = "emulator-5554";
  await assert.rejects(connectMobileUsb({ origin, adb }));
  st.serial = "synthetic";
  st.map = "usb tcp:49999 tcp:49001";
  await assert.rejects(connectMobileUsb({ origin, adb }));
  st.map = "";
  await assert.rejects(connectMobileUsb({ origin: "https://example.invalid", adb }));
  const link = await connectMobileUsb({ origin, adb });
  st.map = "usb tcp:49999 tcp:49001";
  assert.equal(await link.connected(), false);
  await link.close();
  assert.equal(st.removed, 0);
  st.map = "";
  const next = await connectMobileUsb({ origin, adb });
  st.serial = "another";
  assert.equal(await next.connected(), false);
  await next.close();
  assert.equal(st.removed, 0);
});
test("saved phone port can differ from the desktop, without changing existing ports", async () => {
  const { st, adb } = fixture();
  const origin = "http://127.0.0.1:49999";
  for (const invalid of [0, -1, 80, 1.5, 65536, NaN]) {
    await assert.rejects(connectMobileUsb({ origin, adb, devicePort: invalid }));
  }
  const link = await connectMobileUsb({ origin, adb, devicePort: 8955 });
  try {
    assert.match(st.map, /^usb tcp:8955 tcp:[0-9]+$/);
    assert.equal(link.devicePort, 8955);
    assert.notEqual(st.map.split(" ").at(-1), "tcp:49999");
    assert.equal(await link.connected(), true);
  } finally {
    await link.close();
  }
  assert.equal(st.removed, 1);
});

test("project CLI defaults to read-only, rejects partial scope, and leaves normal USB unchanged", () => {
  const valid = { project: process.cwd(), ticket: "T-0001" };
  assert.equal(usbOptions({}).readOnly, false);
  assert.equal(usbOptions(valid).readOnly, true);
  assert.equal(usbOptions({ ...valid, "send-once": true }).sendOnce, true);
  for (const flags of [{ project: "" }, { ticket: "T-0001" }, { "send-once": true },
    { ...valid, project: "relative" }, { ...valid, "send-once": "false" },
    { ...valid, "send-once": true, "read-only": true }, { ...valid, ticket: "../other" }]) {
    assert.throws(() => usbOptions(flags));
  }
});

async function projectFixture(sendOnce) {
  const { st, adb } = fixture();
  const routes = [], calls = [];
  const fake = http.createServer((req, res) => {
    routes.push(req.url);
    res.writeHead(req.headers.authorization === "Bearer paired" ? 200 : 401);
    res.end(JSON.stringify({ ok: true, hostId: "fixture-pc", questions: ["not-for-phone"] }));
  });
  await new Promise(resolve => fake.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + fake.address().port;
  const project = async (action, body) => {
    calls.push([action, body]);
    const info = { projectName: "fixture", ticketId: "T-0001", deliveryVersion: "v1", hostName: "fixture",
      sessionHint: "…0001", canSend: true, transcript: "not-for-phone" };
    const data = { ...body, deliveryId: "SD-1", wakeState: "accepted", readConfirmed: action === "receipt",
      completed: action === "receipt", result: action === "receipt" ? "shared" : "not-for-phone" };
    if (action === "send") await new Promise(resolve => setTimeout(resolve, 60));
    return { status: 200, data: { ok: true, credentials: "not-for-phone", ...(action === "info" ? info : data) } };
  };
  const link = await connectMobileUsb({ origin, adb, project, sendOnce });
  const url = "http://127.0.0.1:" + st.map.split(":").at(-1) + "/api/exoskeleton/mobile/";
  const headers = { authorization: "Bearer paired", "x-shellmind-computer": "fixture-pc" };
  const get = async (path = "project", h = {}) => fetch(url + path, { headers: { ...headers, ...h } });
  const post = (path, body, linkId, h = {}) => fetch(url + path, { method: "POST", body: JSON.stringify(body),
    headers: { ...headers, "content-type": "application/json", "x-shellmind-link": linkId, ...h } });
  return { get, post, calls, routes, st, cleanup: async () => { await link.close(); fake.close(); } };
}

test("project mode authenticates each request, strips private fields, and allows no other mobile routes", async () => {
  const f = await projectFixture(false);
  try {
    for (const path of ["status", "hosts", "sessions", "project?ticketId=T-0002", "project/receipt"]) {
      assert.equal((await f.get(path)).status, 403);
    }
    assert.equal((await f.get("project", { authorization: "Bearer expired" })).status, 401);
    assert.equal((await f.get("project", { "x-shellmind-computer": "other" })).status, 401);
    const info = await (await f.get()).json();
    assert.equal(info.hostId, "fixture-pc");
    assert.equal(info.canSend, false);
    assert.doesNotMatch(JSON.stringify(info), /not-for-phone/);
    const body = { requestId: "344e8021-15c0-4fd4-8718-0123456789ab", text: "synthetic" };
    assert.equal((await f.post("project/send", body, info.linkId)).status, 403);
    assert.equal((await f.post("chat", body, info.linkId)).status, 403);
    assert.equal(f.calls.length, 1);
    assert.equal(f.routes.length, 4);
    assert.ok(f.routes.every(route => route === "/api/exoskeleton/mobile/status"));
  } finally { await f.cleanup(); }
});

test("project send binds a single exact request, survives retries, and checks receipt and connection identity", async () => {
  const f = await projectFixture(true);
  try {
    const { linkId, canSend } = await (await f.get()).json();
    assert.equal(canSend, true);
    const body = { requestId: "344e8021-15c0-4fd4-8718-0123456789ab", text: "synthetic" };
    const send = payload => f.post("project/send", payload, linkId);
    assert.equal((await f.post("project/send", body, "previous-link")).status, 409);
    for (const b of [{ ...body, target: "other" }, { ...body, text: " " }, { ...body, text: "z".repeat(1601) },
      { ...body, requestId: "invalid" }]) assert.equal((await send(b)).status, 400);
    const replies = await Promise.all([send(body), send(body)]);
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
    const sent = await replies.find(r => r.ok).json();
    assert.equal(sent.deliveryId, "SD-1");
    assert.doesNotMatch(JSON.stringify(sent), /not-for-phone|synthetic/);
    assert.equal((await send({ ...body, text: "replacement" })).status, 409);
    assert.equal((await send(body)).status, 200);
    assert.deepEqual(f.calls.filter(([a]) => a === "send").map(([,b]) => b), [body, body]);
    const follow = deliveryId => f.post("project/receipt", { requestId: body.requestId, deliveryId }, linkId);
    assert.equal((await follow("SD-other")).status, 409);
    const result = await (await follow(sent.deliveryId)).json();
    assert.equal(result.completed, true);
    assert.equal(result.result, "shared");
    assert.doesNotMatch(JSON.stringify(result), /not-for-phone/);
    f.st.serial = "another";
    assert.equal((await follow(sent.deliveryId)).status, 409);
  } finally { await f.cleanup(); }
});
