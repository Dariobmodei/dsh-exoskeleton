import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeClientHelloAuthTag,
  computeWsAccept,
  createWsFrameParser,
  decryptStreamFrame,
  deriveStreamKeys,
  E2EE_STREAM_PATH,
  encodeWsClose,
  encodeWsFrame,
  encryptStreamFrame,
  verifyHelloOkAuthTag,
} from "./e2ee-stream.mjs";
import { startExoskeletonDaemon } from "./server.mjs";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }
  }
});

async function pickFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => res(port));
    });
  });
}

async function rawWsUpgradeAttempt(
  port: number,
  path: string,
  bearerToken?: string,
): Promise<{ statusLine: string; statusCode: number; body: string }> {
  const wsKey = randomBytes(16).toString("base64");
  return new Promise((res, rej) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    cleanups.push(() => { try { socket.destroy(); } catch {} });
    let raw = "";
    socket.setEncoding("utf8");
    socket.on("error", rej);
    socket.on("data", (c) => { raw += c; });
    socket.on("end", () => {
      const [head, body = ""] = raw.split("\r\n\r\n");
      const statusLine = (head || "").split("\r\n")[0] || "";
      const m = /HTTP\/1\.\d\s+(\d{3})/.exec(statusLine);
      res({ statusLine, statusCode: m ? Number(m[1]) : 0, body });
    });
    socket.on("connect", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
        ...(bearerToken ? [`Authorization: Bearer ${bearerToken}`] : []),
        "", "",
      ];
      socket.write(lines.join("\r\n"));
    });
  });
}

interface EncryptedWsClient {
  socket: net.Socket;
  deviceId: string;
  sessionId: string;
  sendEncrypted: (payloadObj: Record<string, unknown>) => number;
  nextEncrypted: (timeoutMs?: number) => Promise<{ seq: number; payload: Record<string, unknown> }>;
  waitForPayload: (
    predicate: (p: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<{ seq: number; payload: Record<string, unknown> }>;
  waitClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
  close: () => void;
}

async function connectEncryptedStream(
  port: number,
  params: { keyBuf: Buffer; keyId: string; bearerToken: string; deviceId: string; overrideClientAuthTag?: string },
): Promise<EncryptedWsClient> {
  const wsKey = randomBytes(16).toString("base64");
  const expectedAccept = computeWsAccept(wsKey);

  const rawClient = await new Promise<{
    socket: net.Socket;
    sendText: (t: string) => void;
    nextFrame: (timeoutMs?: number) => Promise<{ opcode: number; payload: Buffer }>;
    waitClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
    close: () => void;
  }>((resolveConn, rejectConn) => {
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
        const w = frameWaiters.shift();
        if (w) w(frame); else frameQueue.push(frame);
      },
    });
    socket.on("error", (err) => { if (!upgraded) rejectConn(err); else finishClose(1006, err.message); });
    socket.on("close", () => finishClose(1006, "socket_closed"));
    socket.on("connect", () => {
      socket.write([
        `GET ${E2EE_STREAM_PATH} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
        `Authorization: Bearer ${params.bearerToken}`,
        "", "",
      ].join("\r\n"));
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
        rejectConn(new Error(`Bad Sec-WebSocket-Accept: ${gotAccept}`));
        socket.destroy();
        return;
      }
      upgraded = true;
      if (rest.length > 0) parser(rest);
      resolveConn({
        socket,
        sendText: (t) => { socket.write(encodeWsFrame(0x1, Buffer.from(t, "utf8"), { mask: true })); },
        nextFrame: (timeoutMs = 5000) => {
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

  const clientNonce = randomBytes(16);
  const clientNonceB64 = clientNonce.toString("base64");
  const clientAuthTagB64 = params.overrideClientAuthTag
    ?? computeClientHelloAuthTag({ keyBuf: params.keyBuf, clientNonceB64, deviceId: params.deviceId });

  rawClient.sendText(JSON.stringify({
    type: "hello",
    v: 1,
    deviceId: params.deviceId,
    keyId: params.keyId,
    clientNonceB64,
    clientAuthTagB64,
  }));

  if (params.overrideClientAuthTag) {
    const closed = await rawClient.waitClose(3000);
    throw new Error(`handshake_rejected:${closed.code}:${closed.reason}`);
  }

  const helloFrame = await rawClient.nextFrame();
  expect(helloFrame.opcode).toBe(0x1);
  const helloOk = JSON.parse(helloFrame.payload.toString("utf8")) as {
    type: string; v: number; serverNonceB64: string; sessionId: string; authTagB64: string;
  };
  expect(helloOk.type).toBe("hello_ok");
  expect(helloOk.v).toBe(1);

  const { c2sKey, s2cKey } = deriveStreamKeys({
    keyBuf: params.keyBuf,
    clientNonce,
    serverNonce: helloOk.serverNonceB64,
  });
  expect(verifyHelloOkAuthTag({
    s2cKey,
    clientNonceB64,
    serverNonceB64: helloOk.serverNonceB64,
    deviceId: params.deviceId,
    authTagB64: helloOk.authTagB64,
  })).toBe(true);

  let clientSeq = 0;
  let lastServerSeq = 0;
  const bufferedDecrypted: Array<{ seq: number; payload: Record<string, unknown> }> = [];

  const nextEncrypted = async (timeoutMs = 5000): Promise<{ seq: number; payload: Record<string, unknown> }> => {
    if (bufferedDecrypted.length > 0) return bufferedDecrypted.shift()!;
    while (true) {
      const f = await rawClient.nextFrame(timeoutMs);
      if (f.opcode === 0x9) {
        rawClient.socket.write(encodeWsFrame(0xa, f.payload, { mask: true }));
        continue;
      }
      if (f.opcode === 0xa) continue;
      expect(f.opcode).toBe(0x1);
      const env = JSON.parse(f.payload.toString("utf8")) as Record<string, unknown>;
      const dec = decryptStreamFrame({
        keyBuf: s2cKey,
        direction: "s2c",
        deviceId: params.deviceId,
        envelope: env,
      }) as { seq: number; payload: Record<string, unknown> };
      expect(dec.seq).toBeGreaterThan(lastServerSeq);
      lastServerSeq = dec.seq;
      return dec;
    }
  };

  return {
    socket: rawClient.socket,
    deviceId: params.deviceId,
    sessionId: helloOk.sessionId,
    sendEncrypted(payloadObj) {
      const seq = ++clientSeq;
      const env = encryptStreamFrame({ keyBuf: c2sKey, direction: "c2s", seq, deviceId: params.deviceId, payloadObj });
      rawClient.sendText(JSON.stringify(env));
      return seq;
    },
    nextEncrypted,
    async waitForPayload(predicate, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      const skipped: Array<{ seq: number; payload: Record<string, unknown> }> = [];
      try {
        while (Date.now() < deadline) {
          const item = await nextEncrypted(Math.max(200, deadline - Date.now()));
          if (predicate(item.payload)) return item;
          skipped.push(item);
        }
        throw new Error(`Timed out waiting for matching stream frame (saw: ${skipped.map((x) => x.payload.type).join(",")})`);
      } finally {
        if (skipped.length > 0) bufferedDecrypted.unshift(...skipped);
      }
    },
    waitClose: rawClient.waitClose,
    close: rawClient.close,
  };
}

describe("Stage-2 production E2EE full-duplex stream integration (real server.mjs + real frpIngressServer)", () => {
  it("verifies frpIngressServer upgrade + 426 guard, session.attach/send/delta, A1 decision.resolve, control.action, and WS-first mobile relay with HTTP fallback", async () => {
    const root = makeTempDir("exo-stream-e2e-");
    const exoHome = join(root, "exo-home");
    const ws1 = join(root, "ws-alpha");
    const ws2 = join(root, "ws-beta");
    mkdirSync(ws1, { recursive: true });
    mkdirSync(ws2, { recursive: true });

    // 1. Mock local DSH host RPC server (session.list + session.sendMessage)
    const sentToDsh: Array<Record<string, unknown>> = [];
    const mockDsh = http.createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        res.setHeader("content-type", "application/json; charset=utf-8");
        if (req.method === "GET" && req.url === "/api/workbench-v2/host/sessions") {
          res.end(JSON.stringify({
            ok: true,
            sessions: [
              { id: "dsh-sess-live-1", title: "阶段二全双工联调", workspaceDir: ws1, runState: "RUN_STATE_IDLE", model: "deepseek-flash" },
            ],
            models: [{ provider: "deepseek", id: "deepseek-flash", label: "DS Flash" }],
          }));
          return;
        }
        if (req.method === "POST" && req.url === "/api/workbench-v2/host/sessions/send") {
          const body = raw.trim() ? JSON.parse(raw) as Record<string, unknown> : {};
          sentToDsh.push(body);
          res.end(JSON.stringify({
            ok: true,
            sessionId: String(body.sessionId || "dsh-sess-live-1"),
            model: String(body.model || "deepseek-flash"),
            hostId:"dsh",deliveryId:body.deliveryId,workspaceDir:ws1,created:false,
            selection:{scope:"existing",verified:true,model:"deepseek-flash",provider:"deepseek"},
            reply: `DSH 实测回执：已收到「${String(body.message || "").slice(0, 40)}」`,
          }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false }));
      });
    });
    await new Promise<void>((r) => mockDsh.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => { mockDsh.closeAllConnections?.(); mockDsh.close(() => r()); }));
    const dshPort = (mockDsh.address() as net.AddressInfo).port;

    // 2. Cold-boot real production server.mjs (isolated homeDir & runtimeFilePath)
    const daemon = await startExoskeletonDaemon({
      host: "127.0.0.1",
      port: 0,
      isolated: true, discoveryPort: null, allowLiveHostDiscovery: false, disableHostProcessDiscovery: true,
      findCloudflaredFn: () => null, frpOptions: { findFrpcFn: () => "" },
      homeDir: exoHome,
      workspaceDir: ws1,
      runtimeFilePath: join(exoHome, "runtime.json"),
      legacyEndpointPath: null,
    });
    cleanups.push(() => daemon.close());

    // Register Mock DSH shell with session.list & session.sendMessage RPC endpoints
    const regRes = await fetch(`${daemon.apiBase}/shell/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hostId: "dsh",
        hostName: "DeepSeek Harness",
        callbackUrl: `http://127.0.0.1:${dshPort}/api/workbench-v2`,
        provides: [
          { id: "session.list", mode: "rpc", endpoint: `http://127.0.0.1:${dshPort}/api/workbench-v2/host/sessions` },
          { id: "session.sendMessage", mode: "rpc", endpoint: `http://127.0.0.1:${dshPort}/api/workbench-v2/host/sessions/send` },
          { id: "session.sendSelected", mode: "rpc", endpoint: `http://127.0.0.1:${dshPort}/api/workbench-v2/host/sessions/send` },
        ],
      }),
    });
    expect(regRes.status).toBe(200);

    // Seed a real blueprint draft and a real deferred question in ws1
    await fetch(`${daemon.apiBase}/tool`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "wb_plan",
        args: { action: "draft", topic: "mobile-stream", summary: "手机端新增流式回复微条" },
        actor: "coordinator",
        role: "coordinator",
      }),
    });
    const deferBody = (await (await fetch(`${daemon.apiBase}/tool`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "wb_ticket",
        args: { action: "defer", topic: "stage2-release", question: "是否开启手机全双工实时流？", options: ["同意开启", "暂缓"] },
        actor: "coordinator",
        role: "coordinator",
      }),
    })).json()) as { data?: { questionId?: string }; questionId?: string };
    const realQid = String(deferBody.data?.questionId || deferBody.questionId || "");
    expect(realQid).toMatch(/^Q-/);

    // Enable real frpIngressServer on a free loopback port
    const ingressPort = await pickFreePort();
    const frpCfgRes = await fetch(`${daemon.origin}/api/exoskeleton/remote/frp/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, serverAddr: "127.0.0.1", remotePort: 18957, localIngressPort: ingressPort }),
    });
    expect(frpCfgRes.status).toBe(200);
    const frpCfgBody = (await frpCfgRes.json()) as { ingress?: { listening?: boolean; port?: number } };
    expect(frpCfgBody.ingress?.listening).toBe(true);
    expect(frpCfgBody.ingress?.port).toBe(ingressPort);

    // Read real pair credentials from daemon
    const pairBody = (await (await fetch(`${daemon.origin}/api/workbench-v2/mobile/pair-uri`)).json()) as {
      token: string; e2eeKey: string; keyId: string;
    };
    const keyBuf = Buffer.from(pairBody.e2eeKey, "base64");

    // 3. Verify frpIngressServer security gates (HTTP 426 + WS invalid path 426 + WS bad Bearer 401 + bad clientAuthTag 1008)
    for (const blockedHttp of ["/", "/api/workbench-v2/state", "/api/exoskeleton/remote/frp/config", "/api/exoskeleton/mobile/relay/dispatch"]) {
      const r = await fetch(`http://127.0.0.1:${ingressPort}${blockedHttp}`);
      expect(r.status).toBe(426);
    }
    const wsBadPath = await rawWsUpgradeAttempt(ingressPort, "/api/workbench-v2/events", pairBody.token);
    expect(wsBadPath.statusCode).toBe(426);
    const wsBadRoot = await rawWsUpgradeAttempt(ingressPort, "/", pairBody.token);
    expect(wsBadRoot.statusCode).toBe(426);
    const wsNoBearer = await rawWsUpgradeAttempt(ingressPort, E2EE_STREAM_PATH);
    expect(wsNoBearer.statusCode).toBe(401);

    await expect(
      connectEncryptedStream(ingressPort, {
        keyBuf,
        keyId: pairBody.keyId,
        bearerToken: pairBody.token,
        deviceId: "bad-phone",
        overrideClientAuthTag: Buffer.alloc(32, 9).toString("base64"),
      }),
    ).rejects.toThrow(/handshake_rejected:1008:invalid_client_auth_tag/);

    // 4. Connect real phone via frpIngressServer with HKDF + clientAuthTagB64
    const phone = await connectEncryptedStream(ingressPort, {
      keyBuf,
      keyId: pairBody.keyId,
      bearerToken: pairBody.token,
      deviceId: "redmagic-stage2",
    });

    const streamStatus = (await (await fetch(`${daemon.origin}/api/exoskeleton/e2ee/stream/status`)).json()) as {
      ok: boolean; connectedCount: number; devices: Array<{ deviceId: string; connected: boolean }>;
    };
    expect(streamStatus.ok).toBe(true);
    expect(streamStatus.connectedCount).toBe(1);
    expect(streamStatus.devices[0]).toMatchObject({ deviceId: "redmagic-stage2", connected: true });

    const app = {packageName:"io.github.shellmind",versionName:"4.2.7",versionCode:42,sha256:"a".repeat(64),size:12000000};
    const reportPackage = async (override:Record<string,unknown>={}) => {
      phone.sendEncrypted({type:"mobile.installed_package",package:app,...override});
      return (await phone.waitForPayload(p=>p.type==="mobile.installed_package_ack")).payload;
    };
    expect((await reportPackage()).ok).toBe(false);
    phone.sendEncrypted({type:"mobile.capabilities",appVersion:app.versionName,progressReport:true,packageReceipt:true});
    const accepted=await phone.waitForPayload(p=>p.type==="mobile.capabilities_ack");
    expect(accepted.payload).toMatchObject({ok:true,packageReceipt:true});
    expect((await reportPackage({deviceId:"other"})).ok).toBe(false);
    expect((await reportPackage({package:{...app,versionName:"9.9.9"}})).ok).toBe(false);
    expect((await reportPackage()).ok).toBe(true);
    expect((await reportPackage()).ok).toBe(true);
    expect((await reportPackage({package:{...app,sha256:"b".repeat(64)}})).ok).toBe(false);
    const reportsResponse=await fetch(daemon.origin+"/api/exoskeleton/mobile/report-desk",{
      method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"devices"})});
    expect(reportsResponse.ok).toBe(true);
    const reportsBody=await reportsResponse.json() as {devices:{installation?:unknown}[]};
    expect(reportsBody.devices[0]?.installation).toMatchObject({
      current:true,state:"reported",digestPrefix:"a".repeat(12),versionCode:42});
    expect(JSON.stringify(reportsBody)).not.toContain("redmagic-stage2");

    const manifest = (await (await fetch(`${daemon.origin}/api/exoskeleton/agent/manifest`)).json()) as {
      liveSnapshot?: { mobileCompanion?: { e2eeStream?: { connectedCount?: number } } };
      routes?: Record<string, unknown>;
    };
    expect(manifest.liveSnapshot?.mobileCompanion?.e2eeStream?.connectedCount).toBe(1);
    expect(JSON.stringify(manifest.routes)).toContain("/api/exoskeleton/e2ee/stream/status");
    expect(JSON.stringify(manifest.routes)).toContain(E2EE_STREAM_PATH);

    // 5. session.attach -> real session.mirror with DSH session, blueprintDraftCount=1, real question
    phone.sendEncrypted({ type: "session.attach", hostId: "auto", sessionId: "", tailLimit: 20 });
    const mirror = await phone.waitForPayload((p) => p.type === "session.mirror");
    expect(mirror.payload.hostId).toBe("dsh");
    expect(mirror.payload.receiptSupported).toBe(true);
    expect(mirror.payload.sessionId).toBe("dsh-sess-live-1");
    expect(mirror.payload.blueprintDraftCount).toBe(1);
    expect(Array.isArray(mirror.payload.questions)).toBe(true);
    expect((mirror.payload.questions as Array<{ questionId: string }>).some((q) => q.questionId === realQid)).toBe(true);
    expect(typeof mirror.payload.workspaceSummary).toBe("string");

    // 6. session.send with base64 attachment -> real session.delta (dispatched -> reply -> completed) + session.send_ack
    const fakeB64 = Buffer.from("fake-png-bytes-stage2", "utf8").toString("base64");
    const imgB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const picture = { type:"image", name:"screen.png", mimeType:"image/png", dataB64:imgB64 };
    for (const [id,extra] of [
      ["fake", { attachments:[picture,{...picture,dataB64:fakeB64}] }],
      ["large-count", { attachments:Array(9).fill(picture) }],
      ["bad-project", { workspaceDir:ws2 }],
      ["bad-host", { hostId:"antigravity" }],
      ["other", { sessionId:"another-dsh-session" }],
      ["implicit", { hostId:undefined,sessionId:undefined }],
      ["bad-mode", { mode:"new" }],
    ] as const) {
      const requestId = "req-invalid-" + id;
      phone.sendEncrypted({type:"session.send",requestId,hostId:"dsh",sessionId:"dsh-sess-live-1",
        workspaceDir:ws1,mode:"existing",attachments:[picture],text:"验证伪图、类型和目标",...extra});
      const rejected = await phone.waitForPayload(p=>p.type==="session.send_ack" && p.requestId===requestId);
      expect(rejected.payload.ok,id).toBe(false);
      expect(rejected.payload.attachmentsAccepted).toBeUndefined();
      expect(sentToDsh).toHaveLength(0);
    }
    phone.sendEncrypted({
      type: "session.send",
      requestId: "req-stream-1",
      hostId: "dsh",
      sessionId: "dsh-sess-live-1",
      text: "帮我检查一下今天的构建进度",
      model: "deepseek-flash",
      attachments: [picture],
    });
    const dDispatched = await phone.waitForPayload((p) => p.type === "session.delta" && p.requestId === "req-stream-1" && p.stage === "dispatched");
    expect(dDispatched.payload.kind).toBe("stage");
    const dReply = await phone.waitForPayload((p) => p.type === "session.delta" && p.requestId === "req-stream-1" && p.stage === "reply");
    expect(String(dReply.payload.text || "")).toContain("DSH 实测回执");
    expect(dReply.payload.delta).toBe(dReply.payload.text);
    const dDone = await phone.waitForPayload((p) => p.type === "session.delta" && p.requestId === "req-stream-1" && p.stage === "completed");
    expect(dDone.payload.done).toBe(true);
    const sendAck = await phone.waitForPayload((p) => p.type === "session.send_ack" && p.requestId === "req-stream-1");
    expect(sendAck.payload).toMatchObject({ok:true,attachmentsAccepted:true,acceptedAttachmentCount:1,
      hostId:"dsh",sessionId:"dsh-sess-live-1",readConfirmed:false});
    expect(sentToDsh.length).toBe(1);
    expect(String(sentToDsh[0].message || "")).toContain("screen.png");
    const attachDir = join(exoHome, "tape", "mobile-attachments");
    expect(existsSync(attachDir)).toBe(true);
    expect(readdirSync(attachDir).length).toBeGreaterThanOrEqual(1);
    const originalPath = String(sentToDsh[0].message).split("\n").at(-1)!;
    expect(originalPath.startsWith(attachDir)).toBe(true);
    expect(readFileSync(originalPath).toString("base64")).toBe(imgB64);
    phone.sendEncrypted({type:"session.send",requestId:"req-stream-1",hostId:"dsh",sessionId:"dsh-sess-live-1",
      text:"帮我检查一下今天的构建进度",model:"deepseek-flash",attachments:[picture]});
    const replay=await phone.waitForPayload(p=>p.type==="session.send_ack"&&p.requestId==="req-stream-1");
    expect(replay.payload).toMatchObject({ok:true,deliveryId:sendAck.payload.deliveryId,attachmentsAccepted:true});
    expect(sentToDsh).toHaveLength(1);

    // A private turn can be recovered solely by the original request number.
    // Even a malformed query with text may never enter the send path.
    const lookup={type:"session.send",action:"receipt",hostId:"dsh",sessionId:"dsh-sess-live-1",
      requestId:"req-stream-1",workspaceDir:ws1};
    const checked={ok:true,receiptSupported:true,state:"replied",completed:true,
      conversationId:lookup.sessionId,hostId:lookup.hostId,workspaceDir:ws1,deliveryId:sendAck.payload.deliveryId};
    expect(sendAck.payload).toMatchObject(checked);
    for (const change of [{},{deliveryId:sendAck.payload.deliveryId}]) {
      phone.sendEncrypted({...lookup,...change});
      const status=await phone.waitForPayload(p=>p.type==="session.send_ack" && p.requestId===lookup.requestId);
      expect(status.payload).toMatchObject({...checked,reply:sendAck.payload.reply});
    }
    for (const change of [{workspaceDir:ws2},{workspaceDir:""},{sessionId:"unrelated"},{deliveryId:"wrong"},
      {attachments:[picture]},{text:"not a query"},{action:"unknown",text:"must not send"}]) {
      phone.sendEncrypted({...lookup,...change});
      const refused=await phone.waitForPayload(p=>p.type==="session.send_ack" && p.requestId===lookup.requestId);
      expect(refused.payload.ok).toBe(false);
      expect(refused.payload.reply).toBeUndefined();
    }
    expect(sentToDsh).toHaveLength(1);

    // 7. decision.resolve -> strictly enforces A1 (404 not_found -> no decision.sync; 200 applied -> decision.sync; 409 conflict)
    phone.sendEncrypted({ type: "decision.resolve", requestId: "dec-miss", questionId: "Q-not-exist-ws", choice: "同意" });
    const decMiss = await phone.waitForPayload((p) => p.type === "decision.resolve_ack" && p.requestId === "dec-miss");
    expect(decMiss.payload).toMatchObject({ ok: false, status: "not_found", resolved: false, matched: false, httpStatus: 404 });

    phone.sendEncrypted({ type: "decision.resolve", requestId: "dec-ok", questionId: realQid, choice: "同意开启" });
    const decOk = await phone.waitForPayload((p) => p.type === "decision.resolve_ack" && p.requestId === "dec-ok");
    expect(decOk.payload).toMatchObject({ ok: true, status: "applied", resolved: true, matched: true, httpStatus: 200 });
    const decSync = await phone.waitForPayload((p) => p.type === "decision.sync" && p.action === "resolved" && p.questionId === realQid);
    expect(decSync.payload.choice).toBe("同意开启");

    phone.sendEncrypted({ type: "decision.resolve", requestId: "dec-conflict", questionId: realQid, choice: "暂缓" });
    const decConflict = await phone.waitForPayload((p) => p.type === "decision.resolve_ack" && p.requestId === "dec-conflict");
    expect(decConflict.payload).toMatchObject({ ok: false, status: "conflict", resolved: false, httpStatus: 409 });

    // 8. control.action -> real blueprint_adopt, switch_workspace, emergency_stop & emergency_resume
    phone.sendEncrypted({ type: "control.action", requestId: "ctl-draft", action: "blueprint_adopt", payload: {} });
    const ackDraft = await phone.waitForPayload((p) => p.type === "control.ack" && p.requestId === "ctl-draft");
    expect(ackDraft.payload.ok).toBe(true);
    const readBlueprint = async () => {
      const state = await (await fetch(daemon.apiBase + "/state?workspaceDir=" + encodeURIComponent(ws1))).json() as {
        blueprint: { nodes: Array<{ summary?: string }>; scratchpad: unknown[] };
      };
      return state.blueprint;
    };
    const adopted = await readBlueprint();
    expect(adopted.scratchpad).toHaveLength(0);
    expect(adopted.nodes.some(n => n.summary?.includes("手机端新增流式回复微条"))).toBe(true);
    const newDraft = await fetch(daemon.apiBase + "/tool", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "wb_plan", actor: "coordinator",
        args: { action: "draft", topic: "discard-me", summary: "不采纳本条" } }),
    });
    expect(newDraft.status).toBe(200);
    expect((await readBlueprint()).scratchpad).toHaveLength(1);
    phone.sendEncrypted({ type: "control.action", requestId: "ctl-discard", action: "blueprint_discard",
      payload: { workspaceDir: ws1 } });
    const discard = await phone.waitForPayload(p => p.type === "control.ack" && p.requestId === "ctl-discard");
    expect(discard.payload.ok).toBe(true);
    const discarded = await readBlueprint();
    expect(discarded.scratchpad).toHaveLength(0);
    expect(discarded.nodes).toEqual(adopted.nodes);

    // Verify mobile "undo last" against an actual ordinary project snapshot. No git is involved.
    const localFile = join(ws1, "mobile-undo.txt");
    const unrelated = join(ws2, "mobile-undo.txt");
    writeFileSync(localFile, "before", "utf8");
    writeFileSync(unrelated, "untouched", "utf8");
    const saved = await fetch(daemon.origin + "/api/exoskeleton/undo/snapshot", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceDir: ws1, files: ["mobile-undo.txt"], label: "mobile-undo" }),
    });
    expect(saved.status).toBe(200);
    writeFileSync(localFile, "after", "utf8");
    phone.sendEncrypted({ type: "control.action", requestId: "ctl-undo-missing", action: "undo_snapshot", payload: {} });
    const missing = await phone.waitForPayload(p => p.type === "control.ack" && p.requestId === "ctl-undo-missing");
    expect(missing.payload.ok).toBe(false);
    expect(readFileSync(localFile, "utf8")).toBe("after");
    phone.sendEncrypted({ type: "control.action", requestId: "ctl-undo", action: "undo_snapshot",
      payload: { workspaceDir: ws1 } });
    const undo = await phone.waitForPayload(p => p.type === "control.ack" && p.requestId === "ctl-undo");
    expect(undo.payload.ok, String(undo.payload.error || "")).toBe(true);
    expect(readFileSync(localFile, "utf8")).toBe("before");
    expect(readFileSync(unrelated, "utf8")).toBe("untouched");

    phone.sendEncrypted({ type: "control.action", requestId: "ctl-ws", action: "switch_workspace", payload: { workspaceDir: ws2 } });
    const ackWs = await phone.waitForPayload((p) => p.type === "control.ack" && p.requestId === "ctl-ws");
    expect(ackWs.payload.ok).toBe(true);
    const wsAfter = (await (await fetch(`${daemon.apiBase}/workspaces`)).json()) as { activeWorkspaceDir: string };
    expect(wsAfter.activeWorkspaceDir.toLowerCase()).toBe(ws2.toLowerCase());

    phone.sendEncrypted({ type: "control.action", requestId: "ctl-stop", action: "emergency_stop", payload: { reason: "手机测试急停" } });
    const ackStop = await phone.waitForPayload((p) => p.type === "control.ack" && p.requestId === "ctl-stop");
    expect(ackStop.payload.ok).toBe(true);
    const safetyHalted = (await (await fetch(`${daemon.origin}/api/exoskeleton/safety/status`)).json()) as { halted: boolean };
    expect(safetyHalted.halted).toBe(true);

    phone.sendEncrypted({ type: "control.action", requestId: "ctl-resume", action: "emergency_resume", payload: {} });
    const ackResume = await phone.waitForPayload((p) => p.type === "control.ack" && p.requestId === "ctl-resume");
    expect(ackResume.payload.ok).toBe(true);
    const safetyResumed = (await (await fetch(`${daemon.origin}/api/exoskeleton/safety/status`)).json()) as { halted: boolean };
    expect(safetyResumed.halted).toBe(false);

    // 9. PC -> Mobile dispatchCommandToMobile prefers full-duplex WS (relay.command -> relay.ack -> relay.result)
    const dispatchPromise = fetch(`${daemon.origin}/api/exoskeleton/mobile/relay/dispatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "auto", commandType: "ocr", payload: { area: "pickup_code" }, waitForResult: true, timeoutMs: 6000 }),
    });
    const relayCmd = await phone.waitForPayload((p) => p.type === "relay.command" && p.commandType === "ocr");
    const cmdId = String(relayCmd.payload.commandId || "");
    expect(cmdId).toMatch(/^cmd_/);
    phone.sendEncrypted({ type: "relay.ack", deviceId: "redmagic-stage2", commandId: cmdId });
    phone.sendEncrypted({ type: "relay.result", deviceId: "redmagic-stage2", commandId: cmdId, ok: true, result: { code: "88-99-01" } });

    const dispatchRes = await dispatchPromise;
    expect(dispatchRes.status).toBe(200);
    const dispatchBody = (await dispatchRes.json()) as { ok: boolean; transport: string; status: string; commandId: string; result?: { code?: string } };
    expect(dispatchBody).toMatchObject({ ok: true, transport: "e2ee_stream", status: "completed", commandId: cmdId, result: { code: "88-99-01" } });
    expect(daemon.mobileRelay.getCommand(cmdId)?.status).toBe("completed");

    // 10. Graceful fallback to HTTP long-poll queue when WS disconnects
    phone.close();
    await phone.waitClose(3000);
    await new Promise((r) => setTimeout(r, 80));

    const fallbackDispatch = (await (await fetch(`${daemon.origin}/api/exoskeleton/mobile/relay/dispatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "redmagic-stage2", commandType: "ping", payload: { seq: 2 }, waitForResult: false }),
    })).json()) as { ok: boolean; status: string; commandId: string };
    expect(fallbackDispatch.ok).toBe(true);
    expect(fallbackDispatch.status).toBe("queued");

    const httpPull = (await (await fetch(`${daemon.origin}/api/exoskeleton/mobile/relay/pull?deviceId=redmagic-stage2&waitMs=200`, {
      headers: { authorization: `Bearer ${pairBody.token}` },
    })).json()) as { ok: boolean; commands: Array<{ commandId: string; commandType: string }> };
    expect(httpPull.ok).toBe(true);
    expect(httpPull.commands.some((c) => c.commandId === fallbackDispatch.commandId && c.commandType === "ping")).toBe(true);
  }, 30_000);
});
