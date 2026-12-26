const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createMaterialStore } from "./session-material.mjs";
import { createPeekMaterials, directSelection, mountPeekMaterialRoute } from "./peek-material-routes.mjs";
import { isAllowedE2eeInnerPath } from "./remote-tunnel.mjs";

function fixture(t) {
  const exoHome = mkdtempSync(join(tmpdir(), "exo-peek-"));
  (t.after ? t.after.bind(t) : t.onTestFinished.bind(t))(() => rmSync(exoHome, { recursive: true, force: true }));
  const workspaceDir = join(exoHome, "打印");
  const codex = { id: randomUUID(), workspaceDir, hostId: "codex", title: "承印" };
  const ag = { ...codex, id: randomUUID(), hostId: "antigravity", title: "验收" };
  const dsh = { ...codex, id: "dsh-sess-live-1", hostId: "dsh", title: "校色" };
  const control = { canSend: true, calls: [], patch: {}, codex: [codex], ag: [ag], dsh: [dsh] };
  const direct = { configured: true, provider: "openai", model: "fixture", baseUrl: "http://127.0.0.1:9/fixture",
    apiKey: "no-output" };
  const materialStore = createMaterialStore({ exoHome });
  const relay = {
    async listAllSessions() {
      return { hosts: [{ hostId: "dsh", supportsExistingDirect: true }], sessions: control.dsh };
    },
    async sendToSession(input) {
      control.calls.push(input);
      return { ok: true, targetHostId: input.targetHostId, targetSessionId: input.targetSessionId,
        deliveryId: "dsh1", deliveryStatus: "sent_live", reply: "收件", ...control.patch };
    },
  };
  const handle = createPeekMaterials({
    materialStore, getRelay: () => relay, allowed: () => control.canSend, getDirect: () => direct,
    projectReceiver: async () => ({ ready: true, sessions: control.ag }),
    codexMobile: {
      listCodexMobile: async () => ({ ok: true, sessions: control.codex }),
      async sendCodexMobile(input) {
        control.calls.push(input);
        await control.delay;
        return { ok: true, hostId: "codex", sessionId: input.sessionId, workspaceDir: input.workspaceDir,
          requestId: input.requestId, deliveryId: "codex1", queued: true, deliveryStatus: "queued_codex",
          ...control.patch };
      },
    },
  });
  const input = async label => {
    const { choices } = await handle({ action: "targets" });
    const target = choices.find(c => c.label.startsWith(label))?.id;
    assert.ok(target);
    return { action: "send", target, requestId: randomUUID(), text: "请核对本次原件",
      attachments: [{ name: "校样.txt", mimeType: "text/plain", text: "印刷编号 441" }] };
  };
  return { handle, input, direct, control, codex, ag, dsh };
}

test("list returns opaque choices for native sessions and a pinned direct target, with no credentials", async t => {
  const { handle, direct, codex, ag, dsh } = fixture(t);
  const list = await handle({ action: "targets" });
  assert.equal(list.choices.length, 4);
  const text = JSON.stringify(list);
  for (const secret of [direct.apiKey, direct.baseUrl, codex.id, ag.id, dsh.id, codex.workspaceDir]) assert.ok(!text.includes(secret));
  const pin = list.choices.find(c => c.direct).id;
  assert.equal(pin, directSelection(direct));
  for (const patch of [{ model: "other" }, { provider: "other" }, { baseUrl: "http://127.0.0.1:9/changed" }])
    assert.notEqual(pin, directSelection({ ...direct, ...patch }));
  assert.equal((await handle({ action: "send", target: pin })).ok, false);
});

test("session and project are checked again at send time without changing the target", async t => {
  const { handle, input, control, codex } = fixture(t);
  const send = await input("Codex");
  control.codex = [];
  assert.equal((await handle(send)).ok, false);
  control.codex = [{ ...codex, workspaceDir: join(codex.workspaceDir, "other") }];
  assert.equal((await handle(send)).ok, false);
  control.codex = [codex];
  control.canSend = false;
  assert.equal((await handle(send)).status, 403);
  assert.equal(control.calls.length, 0);
});

test("native host receives the selected original file and acknowledged transport is not a read receipt", async t => {
  const { input, handle, control } = fixture(t);
  for (const name of ["Codex", "反重力", "DSH"]) {
    const request = await input(name);
    const result = await handle(request);
    assert.equal(result.ok, true);
    assert.equal(result.acceptedAttachmentCount, 1);
    assert.equal(result.readConfirmed, false);
    const sent = control.calls.at(-1);
    const message = sent.text || sent.message;
    assert.equal(readFileSync(message.split("\n").at(-1), "utf8"), "印刷编号 441");
    if (name === "反重力") assert.equal(sent.wake, "existing");
    if (name !== "Codex") assert.equal(sent.mode, "existing");
    const changed = await handle({ ...request, attachments: [{ ...request.attachments[0], text: "变更" }] });
    assert.equal(changed.ok, false);
  }
  assert.equal(control.calls.length, 3);
});

test("the same desktop request cannot cross to another session, project or host", async t => {
  const { handle, input, control, dsh } = fixture(t);
  const initial = await input("DSH");
  assert.equal((await handle(initial)).ok, true);
  const targetOnly = async label => (await input(label)).target;
  const assertRefused = async target => {
    const response = await handle({ ...initial, target });
    assert.equal(response.ok, false);
    assert.equal(response.acceptedAttachmentCount, undefined);
    assert.equal(control.calls.length, 1);
  };
  await assertRefused(await targetOnly("Codex"));
  control.dsh = [{ ...dsh, id: "dsh-sess-live-2" }];
  await assertRefused(await targetOnly("DSH"));
  control.dsh = [{ ...dsh, workspaceDir: join(dsh.workspaceDir, "other") }];
  await assertRefused(await targetOnly("DSH"));
});

test("Codex receipt must match the pinned session, host, request and project", async t => {
  const { handle, input, control, codex } = fixture(t);
  for (const patch of [{ sessionId: "" }, { sessionId: "wrong" }, { hostId: "dsh" }, { requestId: "other" },
      { workspaceDir: join(codex.workspaceDir, "other") }, { deliveryId: "" }, { deliveryStatus: "unconfirmed" }]) {
    control.patch = patch;
    const result = await handle(await input("Codex"));
    assert.equal(result.ok, false, Object.keys(patch)[0]);
    assert.equal(result.attachmentsAccepted, undefined);
  }
});

test("no relay success without a confirmed delivery ID and no duplicate while pending", async t => {
  const { handle, input, control } = fixture(t);
  control.patch = { deliveryId: "" };
  assert.equal((await handle(await input("DSH"))).ok, false);
  control.patch = {};
  let resume;
  control.delay = new Promise(resolve => { resume = resolve; });
  const request = await input("Codex");
  const a = handle(request), b = handle(request);
  setImmediate(resume);
  const results = await Promise.all([a, b]);
  assert.deepEqual(results.map(r => r.ok).sort(), [false, true]);
  assert.equal(control.calls.length, 2);
});

test("the local desktop endpoint requires JSON POST from the same origin", async () => {
  let route, calls = 0;
  mountPeekMaterialRoute({ register: r => { route = r; } }, {
    checkLocal: req => ({ ok: !!req.local, status: 403 }),
    read: async () => ({ action: "targets" }), sendJson: (r, status) => { r.status = status; },
    handle: async () => { calls++; return { ok: true, choices: [] }; },
  });
  assert.equal(isAllowedE2eeInnerPath(route.path), null);
  async function request(headers = {}, extra = {}) {
    const output = { setHeader() {} };
    await route.handler({ method: "POST", local: true, ...extra, headers: { host: "127.0.0.1:1234",
      origin: "http://127.0.0.1:1234", "content-type": "application/json", ...headers } }, output);
    return output.status;
  }
  assert.equal(await request({}, { local: false }), 403);
  assert.equal(await request({}, { method: "GET" }), 405);
  for (const origin of ["null", "https://other.invalid", "https://127.0.0.1:1234"])
    assert.equal(await request({ origin }), 403);
  assert.equal(await request({ "content-type": "text/plain" }), 403);
  assert.equal(calls, 0);
  assert.equal(await request(), 200);
  assert.equal(calls, 1);
});
