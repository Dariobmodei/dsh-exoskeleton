import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { computeKeyId } from "./e2ee-codec.mjs";
import {
  computeClientHelloAuthTag,
  computeHelloOkAuthTag,
  computeWsAccept,
  createE2eeStreamServer,
  createWsFrameParser,
  decryptStreamFrame,
  deriveStreamKeys,
  E2EE_STREAM_PATH,
  encodeWsClose,
  encodeWsFrame,
  encryptStreamFrame,
  verifyClientHelloAuthTag,
  verifyHelloOkAuthTag,
} from "./e2ee-stream.mjs";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => {});
  }
});

interface RawWsClient {
  socket: net.Socket;
  sendRaw: (buf: Buffer) => void;
  sendText: (text: string) => void;
  nextFrame: (timeoutMs?: number) => Promise<{ opcode: number; payload: Buffer }>;
  waitClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
  close: () => void;
}

async function connectRawWs(port: number, opts: { path?: string; bearerToken?: string } = {}): Promise<RawWsClient> {
  const path = opts.path ?? E2EE_STREAM_PATH;
  const wsKey = randomBytes(16).toString("base64");
  const expectedAccept = computeWsAccept(wsKey);

  return new Promise((resolveConn, rejectConn) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    cleanups.push(() => { try { socket.destroy(); } catch {} });

    let upgraded = false;
    let headerBuf = Buffer.alloc(0);
    const frameQueue: Array<{ opcode: number; payload: Buffer }> = [];
    const frameWaiters: Array<(f: { opcode: number; payload: Buffer }) => void> = [];
    let closeInfo: { code: number; reason: string } | null = null;
    const closeWaiters: Array<(c: { code: number; reason: string }) => void> = [];

    const finishClose = (code: number, reason: string) => {
      if (closeInfo) return;
      closeInfo = { code, reason };
      while (closeWaiters.length) closeWaiters.shift()?.(closeInfo);
    };

    const parser = createWsFrameParser({
      requireMask: false,
      onProtocolError: (code, reason) => finishClose(code, reason),
      onFrame: (frame) => {
        if (frame.opcode === 0x8) {
          const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005;
          const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString("utf8") : "";
          finishClose(code, reason);
        }
        const waiter = frameWaiters.shift();
        if (waiter) waiter(frame);
        else frameQueue.push(frame);
      },
    });

    socket.on("error", (err) => {
      if (!upgraded) rejectConn(err);
      else finishClose(1006, err.message);
    });
    socket.on("close", () => finishClose(1006, "socket_closed"));

    socket.on("connect", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
        ...(opts.bearerToken ? [`Authorization: Bearer ${opts.bearerToken}`] : []),
        "", "",
      ];
      socket.write(lines.join("\r\n"));
    });

    socket.on("data", (chunk: Buffer) => {
      if (upgraded) { parser(chunk); return; }
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const idx = headerBuf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const headStr = headerBuf.subarray(0, idx).toString("utf8");
      const rest = headerBuf.subarray(idx + 4);
      const [statusLine, ...hdrLines] = headStr.split("\r\n");
      if (!statusLine.includes("101")) {
        rejectConn(new Error(`WS upgrade failed: ${statusLine}`));
        socket.destroy();
        return;
      }
      const acceptLine = hdrLines.find((l) => l.toLowerCase().startsWith("sec-websocket-accept:"));
      const gotAccept = acceptLine ? acceptLine.split(":").slice(1).join(":").trim() : "";
      if (gotAccept !== expectedAccept) {
        rejectConn(new Error(`Invalid Sec-WebSocket-Accept: ${gotAccept}`));
        socket.destroy();
        return;
      }
      upgraded = true;
      if (rest.length > 0) parser(rest);
      resolveConn({
        socket,
        sendRaw: (buf) => { socket.write(buf); },
        sendText: (text) => { socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8"), { mask: true })); },
        nextFrame: (timeoutMs = 3000) => {
          if (frameQueue.length > 0) return Promise.resolve(frameQueue.shift()!);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("Timed out waiting for WS frame")), timeoutMs);
            t.unref?.();
            frameWaiters.push((f) => { clearTimeout(t); res(f); });
          });
        },
        waitClose: (timeoutMs = 3000) => {
          if (closeInfo) return Promise.resolve(closeInfo);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("Timed out waiting for WS close")), timeoutMs);
            t.unref?.();
            closeWaiters.push((c) => { clearTimeout(t); res(c); });
          });
        },
        close: () => {
          try { if (!socket.destroyed) socket.write(encodeWsClose(1000, "bye", { mask: true })); } catch {}
          try { socket.end(); } catch {}
          try { socket.destroy(); } catch {}
        },
      });
    });
  });
}

interface EncryptedStreamSession {
  ws: RawWsClient;
  deviceId: string;
  sessionId: string;
  resumedCount: number;
  latestSeq: number;
  c2sKey: Buffer;
  s2cKey: Buffer;
  sendEncrypted: (payloadObj: Record<string, unknown>, overrideSeq?: number) => number;
  nextEncrypted: (timeoutMs?: number) => Promise<{ seq: number; payload: Record<string, unknown> }>;
  close: () => void;
}

async function openEncryptedStream(
  port: number,
  params: { keyBuf: Buffer; keyId: string; bearerToken: string; deviceId: string; resumeFromSeq?: number; sessionId?: string },
): Promise<EncryptedStreamSession> {
  const ws = await connectRawWs(port, { bearerToken: params.bearerToken });
  const clientNonce = randomBytes(16);
  const clientNonceB64 = clientNonce.toString("base64");
  ws.sendText(JSON.stringify({
    type: "hello", v: 1, deviceId: params.deviceId, keyId: params.keyId, clientNonceB64,
    ...(params.resumeFromSeq !== undefined ? { resumeFromSeq: params.resumeFromSeq } : {}),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  }));
  const frame = await ws.nextFrame();
  expect(frame.opcode).toBe(0x1);
  const helloOk = JSON.parse(frame.payload.toString("utf8")) as {
    type: string; v: number; serverNonceB64: string; sessionId: string;
    resumedCount: number; latestSeq: number; authTagB64: string;
  };
  expect(helloOk.type).toBe("hello_ok");
  expect(helloOk.v).toBe(1);

  const { c2sKey, s2cKey } = deriveStreamKeys({
    keyBuf: params.keyBuf, clientNonce, serverNonce: helloOk.serverNonceB64,
  });
  expect(verifyHelloOkAuthTag({
    s2cKey, clientNonceB64, serverNonceB64: helloOk.serverNonceB64,
    deviceId: params.deviceId, authTagB64: helloOk.authTagB64,
  })).toBe(true);

  let clientSeq = 0;
  let lastServerSeq = params.resumeFromSeq && helloOk.latestSeq >= params.resumeFromSeq && (!params.sessionId || params.sessionId === helloOk.sessionId)
    ? params.resumeFromSeq
    : 0;

  return {
    ws,
    deviceId: params.deviceId,
    sessionId: helloOk.sessionId,
    resumedCount: helloOk.resumedCount,
    latestSeq: helloOk.latestSeq,
    c2sKey,
    s2cKey,
    sendEncrypted(payloadObj, overrideSeq) {
      const seq = overrideSeq !== undefined ? overrideSeq : ++clientSeq;
      const env = encryptStreamFrame({ keyBuf: c2sKey, direction: "c2s", seq, deviceId: params.deviceId, payloadObj });
      ws.sendText(JSON.stringify(env));
      return seq;
    },
    async nextEncrypted(timeoutMs = 3000) {
      const f = await ws.nextFrame(timeoutMs);
      expect(f.opcode).toBe(0x1);
      const env = JSON.parse(f.payload.toString("utf8")) as Record<string, unknown>;
      const dec = decryptStreamFrame({ keyBuf: s2cKey, direction: "s2c", deviceId: params.deviceId, envelope: env }) as {
        seq: number; payload: Record<string, unknown>;
      };
      if (dec.payload.type !== "resync_required") {
        expect(dec.seq).toBeGreaterThan(lastServerSeq);
        lastServerSeq = dec.seq;
      }
      return dec;
    },
    close: () => ws.close(),
  };
}

describe("e2ee-stream deterministic cross-platform HKDF + HMAC + AES-256-GCM vector (Node <-> Java 17)", () => {
  it("produces deterministic HKDF directional keys, hello_ok authTag, and frame encryption vector", () => {
    const keyBuf = Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex");
    const clientNonce = Buffer.from("101112131415161718191a1b1c1d1e1f", "hex");
    const serverNonce = Buffer.from("202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f", "hex");
    const deviceId = "phone-vec-1";

    const { c2sKey, s2cKey } = deriveStreamKeys({ keyBuf, clientNonce, serverNonce });
    expect(c2sKey.toString("hex")).toBe("5e15409ac67d6a1925b6b1cbc9dd76cb3593d342638bd63705f1d3d7832e7bdc");
    expect(s2cKey.toString("hex")).toBe("010c4af7100f5d7d6f46937b886b379aa3712d939c1dc1b494248d28e3b9f5f5");
    expect(c2sKey.equals(s2cKey)).toBe(false);

    const clientNonceB64 = clientNonce.toString("base64");
    const serverNonceB64 = serverNonce.toString("base64");
    const authTagB64 = computeHelloOkAuthTag({ s2cKey, clientNonceB64, serverNonceB64, deviceId });
    expect(authTagB64).toBe("KO0nHmGbtu4OBH1AZ1bXTYgubKejtwtOTsnWGfQ/foI=");
    expect(verifyHelloOkAuthTag({ s2cKey, clientNonceB64, serverNonceB64, deviceId, authTagB64 })).toBe(true);
    expect(verifyHelloOkAuthTag({ s2cKey, clientNonceB64, serverNonceB64, deviceId, authTagB64: "AAAA" })).toBe(false);

    const iv = Buffer.from("a0a1a2a3a4a5a6a7a8a9aaab", "hex");
    const payloadObj = { type: "session.delta", kind: "token", text: "你好" };
    const env = encryptStreamFrame({ keyBuf: s2cKey, direction: "s2c", seq: 1, deviceId, payloadObj, ivBuf: iv });
    expect(env).toEqual({
      s: 1,
      iv: "oKGio6Slpqeoqaqr",
      ct: "tM9Gpf1VEhK5NF+H2W8jpeaqJJLkA/1qS6nI3JYBkIq8hEgCAO6vNKHEGTWLvapM3BdnacAZWw==",
      tag: "7FhDoox9rz0JMq4SdQ9gfA==",
    });

    const dec = decryptStreamFrame({ keyBuf: s2cKey, direction: "s2c", deviceId, envelope: env });
    expect(dec).toEqual({ seq: 1, payload: payloadObj });

    // AAD mismatch (wrong direction or tampered seq or wrong deviceId) must fail GCM authentication
    expect(() => decryptStreamFrame({ keyBuf: s2cKey, direction: "c2s", deviceId, envelope: env })).toThrow();
    expect(() => decryptStreamFrame({ keyBuf: s2cKey, direction: "s2c", deviceId: "other-phone", envelope: env })).toThrow();
    expect(() => decryptStreamFrame({ keyBuf: s2cKey, direction: "s2c", deviceId, envelope: { ...env, s: 2 } })).toThrow();
  });
});

describe("e2ee-stream real TCP RFC 6455 full-duplex stream, replay guard, resume ringbuffer & 5-way mux", () => {
  async function startStreamHarness(extraOpts: Record<string, unknown> = {}) {
    const keyBuf = Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex");
    const keyId = computeKeyId(keyBuf);
    const bearerToken = "stream-bearer-token-9876543210";
    const events: Array<{ name: string; payload: unknown }> = [];

    const stream = createE2eeStreamServer({
      getKeyMeta: () => ({ keyBuf, keyId }),
      verifyBearerToken: (t: string) => t === bearerToken,
      pingIntervalMs: 0,
      emitEvent: (name: string, payload: unknown) => { events.push({ name, payload }); },
      ...extraOpts,
    });
    const server = http.createServer((_req, res) => { res.statusCode = 404; res.end("not found"); });
    stream.attachUpgradeHandler(server);

    const port = await new Promise<number>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        resolveListen(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    cleanups.push(async () => {
      stream.dispose();
      await new Promise<void>((done) => { try { server.close(() => done()); server.closeAllConnections?.(); } catch { done(); } });
    });

    return { port, keyBuf, keyId, bearerToken, stream, events };
  }

  it("keeps empty mobile targets empty, rejects truncation and returns queued receipts intact", async () => {
    const calls: any[] = [];
    const h = await startStreamHarness({
      onSessionSend: async (input: any) => {
        calls.push(input);
        return { ok: true, deliveryStatus: "queued_for_hook_inject", queued: true, deliveryId: "SD-wire",
          wake: { state: "accepted", reason: "agentapi_exit_0" }, ackStatus: "unacked" };
      },
    });
    const phone = await openEncryptedStream(h.port, {
      keyBuf: h.keyBuf, keyId: h.keyId, bearerToken: h.bearerToken, deviceId: "synthetic-phone",
    });
    try {
      phone.sendEncrypted({ type: "session.attach", hostId: "antigravity", sessionId: "pinned", workspaceDir: "/original" });
      await phone.nextEncrypted();
      phone.sendEncrypted({ type: "session.send", requestId: "r-first", text: "fixture" });
      const ack = await phone.nextEncrypted();
      expect(ack.payload).toMatchObject({ type: "session.send_ack", deliveryId: "SD-wire", queued: true,
        deliveryStatus: "queued_for_hook_inject", ackStatus: "unacked", wake: { state: "accepted" } });
      expect(calls[0]).toMatchObject({ hostId: "antigravity", sessionId: "pinned", workspaceDir: "/original" });
      phone.sendEncrypted({ type: "session.send", requestId: "r-empty", sessionId: "", text: "fixture" });
      await phone.nextEncrypted();
      expect(calls[1]).toMatchObject({ sessionId: "", workspaceDir: "" });
      phone.sendEncrypted({ type: "session.send", requestId: "r-other", hostId: "dsh", text: "fixture" });
      await phone.nextEncrypted();
      expect(calls[2]).toMatchObject({ hostId: "dsh", sessionId: "", workspaceDir: "" });
      phone.sendEncrypted({ type: "session.send", requestId: "r-long", sessionId: "s".repeat(121), text: "fixture" });
      expect((await phone.nextEncrypted()).payload).toMatchObject({ ok: false, reason: "invalid_target" });
      expect(calls).toHaveLength(3);
    } finally { phone.close(); }
  });

  it("handles 5-way multiplexed realtime stream: session attach/delta/send, decision sync/resolve, relay.command+ack+result, control.action, and Ping/Pong", async () => {
    const controlCalls: unknown[] = [];
    const h = await startStreamHarness({
      onSessionAttach: async ({ sessionId }: { sessionId: string }) => ({
        hostId: "dsh",
        sessionId: sessionId || "sess-main-1",
        workspaceDir: "C:/repo/demo",
        title: "主开发会话",
        runState: "RUN_STATE_RUNNING",
        messages: [{ role: "assistant", text: "上次我们改好了配置。" }],
      }),
      onSessionSend: async ({ text, emitDelta }: { text: string; emitDelta: (d: Record<string, unknown>) => void }) => {
        emitDelta({ kind: "tool_step", step: { name: "read_file", status: "running" } });
        emitDelta({ kind: "token", text: `收到「${text}」：` });
        emitDelta({ kind: "token", text: "正在实时流式输出。" });
        emitDelta({ kind: "diff", diff: { filesChanged: 2, summary: "+12 -3" } });
        return { ok: true, reply: "处理完成" };
      },
      onDecisionResolve: async ({ questionId, choice }: { questionId: string; choice: string }) => ({
        ok: true, matched: true, questionId, choice,
      }),
      onControlAction: async (req: unknown) => {
        controlCalls.push(req);
        return { ok: true, switched: true };
      },
    });

    // Reject invalid bearer token at HTTP upgrade layer
    await expect(connectRawWs(h.port, { bearerToken: "wrong-token" })).rejects.toThrow("401");

    const phone = await openEncryptedStream(h.port, {
      keyBuf: h.keyBuf, keyId: h.keyId, bearerToken: h.bearerToken, deviceId: "redmagic-10",
    });

    // 0. RFC 6455 Ping -> Pong
    phone.ws.sendRaw(encodeWsFrame(0x9, Buffer.from("hb-1", "utf8"), { mask: true }));
    const pong = await phone.ws.nextFrame();
    expect(pong.opcode).toBe(0xa);
    expect(pong.payload.toString("utf8")).toBe("hb-1");

    // 1. session.attach -> session.mirror
    phone.sendEncrypted({ type: "session.attach", hostId: "dsh", sessionId: "sess-main-1" });
    const mirror = await phone.nextEncrypted();
    expect(mirror.payload.type).toBe("session.mirror");
    expect(mirror.payload.title).toBe("主开发会话");
    expect((mirror.payload.messages as unknown[]).length).toBe(1);

    // 2. session.send -> streaming session.delta (tool_step, tokens, diff) + session.send_ack
    phone.sendEncrypted({ type: "session.send", requestId: "req-1", text: "跑一下测试", inputMode: "voice" });
    const d1 = await phone.nextEncrypted();
    const d2 = await phone.nextEncrypted();
    const d3 = await phone.nextEncrypted();
    const d4 = await phone.nextEncrypted();
    const sendAck = await phone.nextEncrypted();
    expect(d1.payload.type).toBe("session.delta");
    expect(d1.payload.kind).toBe("tool_step");
    expect(d2.payload.text).toBe("收到「跑一下测试」：");
    expect(d3.payload.text).toBe("正在实时流式输出。");
    expect(d4.payload.kind).toBe("diff");
    expect(sendAck.payload.type).toBe("session.send_ack");
    expect(sendAck.payload.ok).toBe(true);

    // 3. decision.sync push -> decision.resolve -> resolve_ack + broadcast sync
    h.stream.pushDecisionSync("redmagic-10", { action: "upsert", items: [{ questionId: "q-42", title: "是否合入？" }] });
    const decPush = await phone.nextEncrypted();
    expect(decPush.payload.type).toBe("decision.sync");
    expect(decPush.payload.action).toBe("upsert");

    phone.sendEncrypted({ type: "decision.resolve", requestId: "dec-1", questionId: "q-42", choice: "同意" });
    const decAck = await phone.nextEncrypted();
    const decResolvedSync = await phone.nextEncrypted();
    expect(decAck.payload.type).toBe("decision.resolve_ack");
    expect(decAck.payload.ok).toBe(true);
    expect(decResolvedSync.payload.type).toBe("decision.sync");
    expect(decResolvedSync.payload.action).toBe("resolved");

    // 4. relay.command -> instant relay.ack -> relay.result (full-duplex PC -> Phone control, <50ms)
    const t0 = Date.now();
    const relayPromise = h.stream.sendRelayCommand("auto", {
      commandType: "ocr", payload: { app: "memo" }, waitForResult: true, timeoutMs: 5000,
    });
    const cmdFrame = await phone.nextEncrypted();
    expect(Date.now() - t0).toBeLessThan(50);
    expect(cmdFrame.payload.type).toBe("relay.command");
    const cmdId = String(cmdFrame.payload.commandId);
    // Phone immediately sends relay.ack then relay.result (matching ShellMind #84 wire format with deviceId)
    phone.sendEncrypted({ type: "relay.ack", deviceId: "redmagic-10", commandId: cmdId, receivedAt: new Date().toISOString() });
    phone.sendEncrypted({ type: "relay.result", deviceId: "redmagic-10", commandId: cmdId, ok: true, result: { text: "实时识别成功" } });

    const receipt = (await relayPromise) as { ok: boolean; acked: boolean; completed: boolean; result: { text: string } };
    expect(receipt.ok).toBe(true);
    expect(receipt.acked).toBe(true);
    expect(receipt.completed).toBe(true);
    expect(receipt.result.text).toBe("实时识别成功");
    expect(h.events.some((e) => e.name === "e2ee.stream.relay.ack")).toBe(true);
    expect(h.events.some((e) => e.name === "e2ee.stream.relay.result")).toBe(true);

    // 4b. Payment safety redline propagation over stream
    const guardPromise = h.stream.sendRelayCommand("redmagic-10", {
      commandType: "background_task", payload: { action: "pay" }, waitForResult: true, timeoutMs: 5000,
    });
    const guardCmd = await phone.nextEncrypted();
    const guardCmdId = String(guardCmd.payload.commandId);
    phone.sendEncrypted({ type: "relay.ack", commandId: guardCmdId });
    phone.sendEncrypted({ type: "relay.result", commandId: guardCmdId, ok: false, blockedBySafetyGuard: true, error: "支付页拦截" });
    const guardRes = (await guardPromise) as { ok: boolean; status: string; blockedBySafetyGuard: boolean };
    expect(guardRes.ok).toBe(false);
    expect(guardRes.status).toBe("blocked");
    expect(guardRes.blockedBySafetyGuard).toBe(true);

    // 5. control.action -> control.ack
    phone.sendEncrypted({ type: "control.action", requestId: "ctl-1", action: "switch_workspace", payload: { dir: "C:/repo/b" } });
    const ctlAck = await phone.nextEncrypted();
    expect(ctlAck.payload.type).toBe("control.ack");
    expect(ctlAck.payload.ok).toBe(true);
    expect(controlCalls).toHaveLength(1);
  }, 15_000);

  it("resumes missed frames without drop via 256-frame RingBuffer on Wi-Fi -> 5G reconnect and emits resync_required on overflow", async () => {
    const h = await startStreamHarness({ ringSize: 8 });
    const phone1 = await openEncryptedStream(h.port, {
      keyBuf: h.keyBuf, keyId: h.keyId, bearerToken: h.bearerToken, deviceId: "phone-roam",
    });

    // Deliver seq 1 and 2 while online
    h.stream.pushSessionDelta("phone-roam", { kind: "token", text: "字1" });
    h.stream.pushSessionDelta("phone-roam", { kind: "token", text: "字2" });
    const f1 = await phone1.nextEncrypted();
    const f2 = await phone1.nextEncrypted();
    expect(f1.seq).toBe(1);
    expect(f2.seq).toBe(2);

    // Simulate Wi-Fi drop
    phone1.close();
    await new Promise((r) => setTimeout(r, 25));

    // Server emits seq 3, 4, 5 while phone is switching to 5G
    h.stream.pushSessionDelta("phone-roam", { kind: "token", text: "字3" });
    h.stream.pushSessionDelta("phone-roam", { kind: "token", text: "字4" });
    h.stream.pushSessionDelta("phone-roam", { kind: "token", text: "字5" });

    // Reconnect carrying resumeFromSeq: 2 -> must seamlessly replay 3, 4, 5 under NEW session keys!
    const phone2 = await openEncryptedStream(h.port, {
      keyBuf: h.keyBuf, keyId: h.keyId, bearerToken: h.bearerToken,
      deviceId: "phone-roam", resumeFromSeq: 2, sessionId: phone1.sessionId,
    });
    expect(phone2.resumedCount).toBe(3);
    expect(phone2.latestSeq).toBe(5);
    const f3 = await phone2.nextEncrypted();
    const f4 = await phone2.nextEncrypted();
    const f5 = await phone2.nextEncrypted();
    expect([f3.seq, f4.seq, f5.seq]).toEqual([3, 4, 5]);
    expect([f3.payload.text, f4.payload.text, f5.payload.text]).toEqual(["字3", "字4", "字5"]);

    // Next live frame continues seamlessly at seq 6
    h.stream.pushSessionDelta("phone-roam", { kind: "token", text: "字6" });
    const f6 = await phone2.nextEncrypted();
    expect(f6.seq).toBe(6);
    expect(f6.payload.text).toBe("字6");

    // Overflow ringSize (8): disconnect and push 12 frames -> reconnect with resumeFromSeq: 6 triggers resync_required
    phone2.close();
    await new Promise((r) => setTimeout(r, 25));
    for (let i = 7; i <= 18; i += 1) h.stream.pushSessionDelta("phone-roam", { kind: "token", text: `字${i}` });

    const phone3 = await openEncryptedStream(h.port, {
      keyBuf: h.keyBuf, keyId: h.keyId, bearerToken: h.bearerToken,
      deviceId: "phone-roam", resumeFromSeq: 6, sessionId: phone1.sessionId,
    });
    expect(phone3.resumedCount).toBe(0);
    const resync = await phone3.nextEncrypted();
    expect(resync.payload.type).toBe("resync_required");
    expect(resync.payload.reason).toBe("window_overflow");
    expect(resync.payload.earliestSeq).toBe(11);
    expect(resync.payload.latestSeq).toBe(18);
  }, 15_000);

  it("enforces strict replay/out-of-order seq rejection, unmasked/oversized frame protection, fragmentation, and zero-leak dispose()", async () => {
    const h = await startStreamHarness({ maxFrameBytes: 4096 });

    // 1. Replay / out-of-order client seq -> closed with 1008
    const phone = await openEncryptedStream(h.port, {
      keyBuf: h.keyBuf, keyId: h.keyId, bearerToken: h.bearerToken, deviceId: "phone-sec",
    });
    phone.sendEncrypted({ type: "ping", ts: 1 }, 1);
    const pong1 = await phone.nextEncrypted();
    expect(pong1.payload.type).toBe("pong");
    // Re-send seq=1 (replay) -> must close with 1008
    phone.sendEncrypted({ type: "ping", ts: 2 }, 1);
    const closedReplay = await phone.ws.waitClose();
    expect(closedReplay.code).toBe(1008);
    expect(closedReplay.reason).toContain("replay");

    // 2. Unmasked client frame -> closed with 1002
    const rawUnmasked = await connectRawWs(h.port, { bearerToken: h.bearerToken });
    rawUnmasked.sendRaw(encodeWsFrame(0x1, Buffer.from("{}", "utf8"), { mask: false }));
    const closedMask = await rawUnmasked.waitClose();
    expect(closedMask.code).toBe(1002);

    // 3. Oversized frame (> maxFrameBytes 4096) -> closed with 1009 without allocating unbounded memory
    const rawBig = await connectRawWs(h.port, { bearerToken: h.bearerToken });
    rawBig.sendRaw(encodeWsFrame(0x1, Buffer.alloc(5000, 0x41), { mask: true }));
    const closedBig = await rawBig.waitClose();
    expect(closedBig.code).toBe(1009);

    // 4. Fragmented RFC 6455 message reassembly + clean dispose() settling pending relay waiters
    const phoneFrag = await openEncryptedStream(h.port, {
      keyBuf: h.keyBuf, keyId: h.keyId, bearerToken: h.bearerToken, deviceId: "phone-frag",
    });
    const envBuf = Buffer.from(JSON.stringify(encryptStreamFrame({
      keyBuf: phoneFrag.c2sKey, direction: "c2s", seq: 1, deviceId: "phone-frag", payloadObj: { type: "ping", ts: 77 },
    })), "utf8");
    const mid = Math.floor(envBuf.length / 2);
    phoneFrag.ws.sendRaw(encodeWsFrame(0x1, envBuf.subarray(0, mid), { mask: true, fin: false }));
    phoneFrag.ws.sendRaw(encodeWsFrame(0x0, envBuf.subarray(mid), { mask: true, fin: true }));
    const fragPong = await phoneFrag.nextEncrypted();
    expect(fragPong.payload.type).toBe("pong");
    expect(fragPong.payload.ts).toBe(77);

    // Start a pending relay command waiter, then dispose() -> must settle cleanly without hanging
    const pendingRelay = h.stream.sendRelayCommand("phone-frag", { commandType: "status", waitForResult: true, timeoutMs: 20_000 });
    await phoneFrag.nextEncrypted(); // receive relay.command
    h.stream.dispose();
    const [relaySettled, wsClosed] = await Promise.all([pendingRelay, phoneFrag.ws.waitClose()]);
    expect((relaySettled as { ok: boolean }).ok).toBe(false);
    expect(wsClosed.code).toBe(1001);
    expect(h.stream.getStatus().connectedCount).toBe(0);
    expect(h.stream.getStatus().pendingRelayCount).toBe(0);
  }, 15_000);

  it("prevents pendingRelays leak in ack-only mode, enforces helloTimeoutMs & maxActiveConns, and prevents spoofed keyId-only takeover", async () => {
    // 1. Ack-only & fire-and-forget cleanup (zero pendingRelays leak on ack or ackTimeout)
    const h = await startStreamHarness({ helloTimeoutMs: 120, maxActiveConns: 2 });
    const phone = await openEncryptedStream(h.port, {
      keyBuf: h.keyBuf, keyId: h.keyId, bearerToken: h.bearerToken, deviceId: "phone-leak-test",
    });

    const fireForget = await h.stream.sendRelayCommand("phone-leak-test", { commandType: "ping" }, { waitForAck: false, waitForResult: false });
    expect(fireForget.ok).toBe(true);
    await phone.nextEncrypted();
    expect(h.stream.getStatus().pendingRelayCount).toBe(0);

    const ackOnlyOk = h.stream.sendRelayCommand("phone-leak-test", { commandType: "ping" }, { waitForAck: true, waitForResult: false, ackTimeoutMs: 1000 });
    const ackCmd = await phone.nextEncrypted();
    phone.sendEncrypted({ type: "relay.ack", deviceId: "phone-leak-test", commandId: ackCmd.payload.commandId });
    expect((await ackOnlyOk).acked).toBe(true);
    expect(h.stream.getStatus().pendingRelayCount).toBe(0);

    const ackOnlyTimeout = await h.stream.sendRelayCommand("phone-leak-test", { commandType: "ping" }, { waitForAck: true, waitForResult: false, ackTimeoutMs: 100 });
    await phone.nextEncrypted();
    expect(ackOnlyTimeout.ok).toBe(false);
    expect(ackOnlyTimeout.timedOut).toBe(true);
    expect(h.stream.getStatus().pendingRelayCount).toBe(0);

    // 2. maxActiveConns cap (2 active -> 3rd gets HTTP 503) & helloTimeoutMs (idle pre-hello -> 1008)
    const idlePreHello = await connectRawWs(h.port, { bearerToken: h.bearerToken });
    await expect(connectRawWs(h.port, { bearerToken: h.bearerToken })).rejects.toThrow("503");
    const idleClosed = await idlePreHello.waitClose();
    expect(idleClosed.code).toBe(1008);
    expect(idleClosed.reason).toBe("hello_timeout");

    // 3. Anti-spoof takeover without bearer: attacker knowing only keyId CANNOT kick live phone until proving e2eeKey
    const hNoBearer = await startStreamHarness({ verifyBearerToken: null, helloTimeoutMs: 150 });
    const realPhone = await openEncryptedStream(hNoBearer.port, {
      keyBuf: hNoBearer.keyBuf, keyId: hNoBearer.keyId, bearerToken: "", deviceId: "phone-live",
    });
    const fakeWs = await connectRawWs(hNoBearer.port);
    fakeWs.sendText(JSON.stringify({
      type: "hello", v: 1, deviceId: "phone-live", keyId: hNoBearer.keyId, clientNonceB64: randomBytes(16).toString("base64"),
    }));
    const fakeHelloOk = await fakeWs.nextFrame();
    expect(JSON.parse(fakeHelloOk.payload.toString("utf8")).type).toBe("hello_ok");

    // Real phone MUST remain connected & functional even after attacker sent hello with matching keyId
    realPhone.sendEncrypted({ type: "ping", ts: 999 });
    const realPong = await realPhone.nextEncrypted();
    expect(realPong.payload.type).toBe("pong");
    expect(realPong.payload.ts).toBe(999);

    // Attacker fails to prove key possession -> closed with takeover_proof_timeout
    const fakeClosed = await fakeWs.waitClose();
    expect(fakeClosed.code).toBe(1008);

    // Explicit clientAuthTagB64 helper verifies and rejects bad tag immediately
    const cnB64 = randomBytes(16).toString("base64");
    const goodTag = computeClientHelloAuthTag({ keyBuf: hNoBearer.keyBuf, clientNonceB64: cnB64, deviceId: "phone-live" });
    expect(verifyClientHelloAuthTag({ keyBuf: hNoBearer.keyBuf, clientNonceB64: cnB64, deviceId: "phone-live", clientAuthTagB64: goodTag })).toBe(true);
    const badTagWs = await connectRawWs(hNoBearer.port);
    badTagWs.sendText(JSON.stringify({
      type: "hello", v: 1, deviceId: "phone-live", keyId: hNoBearer.keyId, clientNonceB64: cnB64, clientAuthTagB64: "AAAA",
    }));
    const badTagClosed = await badTagWs.waitClose();
    expect(badTagClosed.code).toBe(1008);
    expect(badTagClosed.reason).toBe("invalid_client_auth_tag");
  }, 15_000);
});
