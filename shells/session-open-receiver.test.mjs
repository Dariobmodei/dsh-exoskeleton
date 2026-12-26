import { createOpenReceiver } from "./session-open-receiver.mjs";
import { createSessionOpener } from "../daemon/session-open.mjs";
import { call } from "./codex/adapter.mjs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

test("Codex → core → receiver checks the actual host observation, not the requested values", async () => {
  const home = mkdtempSync(join(tmpdir(), "exo-native-"));
  try {
    const profile = { model: "gpt-6.3-astra", sessionMode: "persistent" };
    const query = { ...profile, targetHostId: "gptwork", requestId: "demo", workspaceDir: home };
    const message = "接班资料，末尾标记是蓝色。";
    let observed, count = 0;
    const receive = createOpenReceiver({
      hostId: "gptwork",
      describe: () => ({ accountRef: "a1", profiles: [profile] }),
      createOnce({ message, ...scope }) {
        count++;
        observed = { ...scope, created: true, sessionId: "thread1", firstUserMessage: message.slice(0, 3),
          firstReply: "已接手", nativeVisible: true, inputReady: true };
        return { sessionId: observed.sessionId };
      },
      inspect: () => observed,
    });
    const core = createSessionOpener({
      exoHome: home, getConnectedShells: () => [{ hostId: "gptwork", provides: [
        { id: "session.open", mode: "rpc", endpoint: "http://127.0.0.1/session-open" },
      ] }],
      request: async (_, method, body) => ({ status: 200, data: await receive(body) }),
    });
    const api = (path, body) => path.endsWith("open") ? core.open(body) : core.status(body);
    const status = () => call("exo_open_status", query, api);
    const partial = await call("exo_open", { ...query, message }, api);
    assert.equal(partial.ready, false);
    assert.equal(partial.firstReply, undefined);
    observed.firstUserMessage = message;
    observed.inputReady = false;
    assert.equal((await status()).ready, false);
    observed.inputReady = true;
    observed.model = "unrequested";
    assert.equal((await status()).ready, false);
    observed.model = profile.model;
    const ready = await status();
    assert.equal(ready.ready, true);
    assert.equal(ready.firstReply, observed.firstReply);
    assert.equal(count, 1);
    observed.accountRef = "a2";
    assert.equal((await status()).firstReply, undefined);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("No account changes between inspecting a session and returning its reply", async () => {
  let active = "a1";
  const cfg = { model: "test", sessionMode: "persistent" };
  const base = { ...cfg, workspaceDir: tmpdir(), accountRef: active, requestId: "r", fromHost: "codex" };
  const receive = createOpenReceiver({
    hostId: "example", describe: () => ({ accountRef: active, profiles: [cfg] }),
    createOnce: () => { throw new Error("should never create"); },
    inspect: () => {
      active = "a2";
      return { ...base, sessionId: "s", created: true, nativeVisible: true, inputReady: true,
        firstUserMessage: "user", firstReply: "private" };
    },
  });
  const r = await receive({ ...base, protocol: "exo.session.open.v1", targetHostId: "example", op: "status", accountScope: "current" });
  assert.deepEqual(r, { ok: false, reason: "account_changed" });
});
