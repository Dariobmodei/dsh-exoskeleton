/**
 * Isolated loopback tests for `daemon/legacy-update.mjs`.
 * Zero external dependencies, synthetic APK only, touches zero real devices or networks.
 */
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LEGACY_UPDATE_ISSUE_PATH,
  LEGACY_UPDATE_REVOKE_PATH,
  LEGACY_UPDATE_ROUTE_PREFIX,
  LEGACY_UPDATE_STATUS_PATH,
  computeFileSha256Stream,
  createLegacyUpdateService,
  mountLegacyUpdateRoutes,
  parseByteRange,
} from "./legacy-update.mjs";
import { computeKeyId, decryptE2eeEnvelope, encryptE2eeEnvelope } from "./e2ee-codec.mjs";

function makeSyntheticApkBuffer(sizeBytes, seedByte = 0x50) {
  // Deterministic zip/APK-like header ("PK\x03\x04") + pseudo-random payload
  const buf = Buffer.allocUnsafe(sizeBytes);
  let state = (seedByte * 2654435761) >>> 0;
  for (let i = 0; i < sizeBytes; i += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const rem = Math.min(4, sizeBytes - i);
    for (let j = 0; j < rem; j++) {
      buf[i + j] = (state >>> (j * 8)) & 0xff;
    }
  }
  if (sizeBytes >= 4) {
    buf[0] = 0x50; // P
    buf[1] = 0x4b; // K
    buf[2] = 0x03;
    buf[3] = 0x04;
  }
  return buf;
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function httpRequest(baseUrl, path, opts = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const url = new URL(path, baseUrl);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: opts.method || "GET",
        headers: opts.headers || {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          resolveReq({ status: res.statusCode, headers: res.headers, body });
        });
        res.on("error", rejectReq);
      },
    );
    req.on("error", rejectReq);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

function createFakeWebServer() {
  const routes = new Map();
  return {
    register(spec) {
      routes.set(spec.path, spec.handler);
      return () => routes.delete(spec.path);
    },
    async dispatch(method, path, headers = {}, bodyBuf = Buffer.alloc(0)) {
      const handler = routes.get(path);
      if (!handler) {
        return { status: 404, headers: {}, body: Buffer.from(JSON.stringify({ ok: false, error: "not_found" })) };
      }
      const listeners = {};
      const fakeReq = {
        method,
        url: path,
        headers,
        socket: { remoteAddress: "127.0.0.1" },
        on(ev, fn) {
          listeners[ev] = listeners[ev] || [];
          listeners[ev].push(fn);
          return this;
        },
        destroy() {},
      };
      return await new Promise((resolveResp) => {
        const respHeaders = {};
        let resolved = false;
        const fakeRes = {
          statusCode: 200,
          headersSent: false,
          writableEnded: false,
          setHeader(k, v) {
            respHeaders[String(k).toLowerCase()] = String(v);
          },
          end(chunk) {
            if (resolved) return;
            resolved = true;
            this.headersSent = true;
            this.writableEnded = true;
            const buf = chunk === undefined ? Buffer.alloc(0) : Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
            resolveResp({ status: this.statusCode, headers: respHeaders, body: buf });
          },
        };
        Promise.resolve(handler(fakeReq, fakeRes)).catch((err) => {
          if (!resolved) {
            resolved = true;
            resolveResp({ status: 500, headers: respHeaders, body: Buffer.from(String(err?.message || err)) });
          }
        });
        queueMicrotask(() => {
          if (bodyBuf.length > 0) {
            for (const fn of listeners.data || []) fn(bodyBuf);
          }
          for (const fn of listeners.end || []) fn();
        });
      });
    },
  };
}

function listenServer(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolveListen(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolveClose) => {
    if (!server) { resolveClose(); return; }
    server.close(() => resolveClose());
  });
}

test("parseByteRange handles full, partial, suffix, and invalid ranges accurately", () => {
  assert.deepEqual(parseByteRange(undefined, 1000), { kind: "full", start: 0, end: 999 });
  assert.deepEqual(parseByteRange("bytes=0-0", 1000), { kind: "partial", start: 0, end: 0 });
  assert.deepEqual(parseByteRange("bytes=100-199", 1000), { kind: "partial", start: 100, end: 199 });
  assert.deepEqual(parseByteRange("bytes=900-", 1000), { kind: "partial", start: 900, end: 999 });
  assert.deepEqual(parseByteRange("bytes=900-99999", 1000), { kind: "partial", start: 900, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-100", 1000), { kind: "partial", start: 900, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-5000", 1000), { kind: "partial", start: 0, end: 999 });
  assert.deepEqual(parseByteRange("bytes=1000-", 1000), { kind: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=500-400", 1000), { kind: "unsatisfiable" });
  assert.deepEqual(parseByteRange("bytes=-0", 1000), { kind: "invalid" });
  assert.deepEqual(parseByteRange("bytes=0-10, 20-30", 1000), { kind: "invalid" });
  assert.deepEqual(parseByteRange("items=0-10", 1000), { kind: "invalid" });
});

test("setVerifiedRelease enforces signature, packageName, versionCode, regular file, and SHA-256", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exo-legacy-upd-reg-"));
  try {
    const apkPath = join(dir, "shellmind-4.2.1-synthetic.apk");
    const apkBuf = makeSyntheticApkBuffer(512 * 1024, 0x41);
    writeFileSync(apkPath, apkBuf);
    const sha256 = sha256Hex(apkBuf);
    assert.equal(await computeFileSha256Stream(apkPath), sha256);

    const svc = createLegacyUpdateService();

    // Unverified signature rejected
    await assert.rejects(
      svc.setVerifiedRelease({
        apkPath,
        packageName: "io.github.shellmind",
        versionName: "4.2.1",
        versionCode: 36,
        sha256,
        signatureVerified: false,
      }),
      /signatureVerified/,
    );

    // Wrong packageName rejected
    await assert.rejects(
      svc.setVerifiedRelease({
        apkPath,
        packageName: "com.evil.spoof",
        versionName: "4.2.1",
        versionCode: 36,
        sha256,
        signatureVerified: true,
      }),
      /包名不匹配/,
    );

    // Legacy or equal versionCode (<=35) rejected
    await assert.rejects(
      svc.setVerifiedRelease({
        apkPath,
        packageName: "io.github.shellmind",
        versionName: "4.2.0",
        versionCode: 35,
        sha256,
        signatureVerified: true,
      }),
      /versionCode/,
    );

    // Mismatched SHA-256 rejected
    await assert.rejects(
      svc.setVerifiedRelease({
        apkPath,
        packageName: "io.github.shellmind",
        versionName: "4.2.1",
        versionCode: 36,
        sha256: "0".repeat(64),
        signatureVerified: true,
      }),
      /SHA-256/,
    );

    // Directory path rejected
    await assert.rejects(
      svc.setVerifiedRelease({
        apkPath: dir,
        packageName: "io.github.shellmind",
        versionName: "4.2.1",
        versionCode: 36,
        sha256,
        signatureVerified: true,
      }),
      /普通文件/,
    );

    // Symlink rejected (best effort on Windows without developer mode / admin)
    const linkPath = join(dir, "link.apk");
    let createdLink = false;
    try {
      symlinkSync(apkPath, linkPath, "file");
      createdLink = true;
    } catch {
      createdLink = false;
    }
    if (createdLink) {
      await assert.rejects(
        svc.setVerifiedRelease({
          apkPath: linkPath,
          packageName: "io.github.shellmind",
          versionName: "4.2.1",
          versionCode: 36,
          sha256,
          signatureVerified: true,
        }),
        /符号链接/,
      );
    }

    // Valid release accepted and sanitized status never leaks apkPath
    const status = await svc.setVerifiedRelease({
      apkPath,
      packageName: "io.github.shellmind",
      versionName: "4.2.1",
      versionCode: 36,
      sha256,
      signatureVerified: true,
      notes: "Synthetic 4.2.1 upgrade build",
    });
    assert.equal(status.ok, true);
    assert.equal(status.ready, true);
    assert.equal(status.release.versionCode, 36);
    assert.equal(status.release.sha256, sha256);
    assert.equal(status.release.downloadName, "ShellMind-4.2.1-vc36.apk");
    assert.equal("apkPath" in status.release, false);
    assert.equal(JSON.stringify(status).includes(apkPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paired E2EE ticket issuance + simulated FRP 426 ingress + streaming Range/HEAD/full download", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exo-legacy-upd-e2e-"));
  let frpServer = null;
  try {
    // 6.5 MiB synthetic APK (> 100 x 64 KiB stream chunks)
    const apkSize = 6 * 1024 * 1024 + 512 * 1024 + 137;
    const apkBuf = makeSyntheticApkBuffer(apkSize, 0x77);
    const apkSha = sha256Hex(apkBuf);
    const apkPath = join(dir, "ShellMind-4.2.1.apk");
    writeFileSync(apkPath, apkBuf);

    const pairedBearer = "paired-secret-token-for-test-only";
    const keyBuf = randomBytes(32);
    const keyId = computeKeyId(keyBuf);
    let frpBaseUrl = "";

    const webServer = createFakeWebServer();
    const mounted = mountLegacyUpdateRoutes(webServer, {
      getPublicBaseUrl: () => frpBaseUrl,
      checkIssueAccess: (req) => {
        if (req.headers?.authorization === `Bearer ${pairedBearer}`) return { ok: true };
        return { ok: false, status: 403, error: "需要已配对设备鉴权" };
      },
      checkLocalAdmin: (req) => {
        if (req.headers?.["x-local-admin"] === "yes") return { ok: true };
        return { ok: false, status: 403, error: "仅允许本机管理操作" };
      },
    });

    await mounted.setVerifiedRelease({
      apkPath,
      packageName: "io.github.shellmind",
      versionName: "4.2.1",
      versionCode: 36,
      sha256: apkSha,
      signatureVerified: true,
    });

    const E2EE_ALLOWED_EXACT = new Set([LEGACY_UPDATE_ISSUE_PATH, LEGACY_UPDATE_STATUS_PATH]);

    // Simulated FRP ingress: delegates ONLY legacy-update prefix, accepts E2EE envelope, locks everything else to 426
    frpServer = http.createServer((req, res) => {
      if (mounted.handlePublicRequest(req, res)) return;

      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "POST" && u.pathname === "/api/exoskeleton/v1/e2ee") {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", async () => {
          try {
            const env = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const inner = decryptE2eeEnvelope({ keyBuf, keyId, envelope: env, isResponse: false });
            if (!E2EE_ALLOWED_EXACT.has(inner.path)) {
              res.statusCode = 403;
              res.end(JSON.stringify({ ok: false, error: "e2ee_path_not_allowed" }));
              return;
            }
            const innerResp = await webServer.dispatch(
              inner.method || "GET",
              inner.path,
              inner.headers || {},
              inner.body ? Buffer.from(JSON.stringify(inner.body), "utf8") : Buffer.alloc(0),
            );
            const respEnv = encryptE2eeEnvelope({
              keyBuf,
              keyId,
              ts: Date.now(),
              nonce: env.nonce,
              isResponse: true,
              plaintextObj: {
                status: innerResp.status,
                body: JSON.parse(innerResp.body.toString("utf8")),
              },
            });
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(respEnv));
          } catch (err) {
            res.statusCode = 400;
            res.end(JSON.stringify({ ok: false, error: err.message }));
          }
        });
        return;
      }

      res.statusCode = 426;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: false, error: "e2ee_required" }));
    });
    frpBaseUrl = await listenServer(frpServer);

    // 1. Plaintext non-update paths stay locked behind 426 on FRP ingress
    for (const lockedPath of [
      "/",
      "/api/workbench-v2/state",
      "/api/exoskeleton/mobile/files/download",
      LEGACY_UPDATE_ISSUE_PATH,
      LEGACY_UPDATE_REVOKE_PATH,
      "/api/exoskeleton/v1/legacy-update/../../etc/passwd",
    ]) {
      const r = await httpRequest(frpBaseUrl, lockedPath);
      assert.equal(r.status, 426, `expected 426 for ${lockedPath}, got ${r.status}`);
    }

    // 2. Unauthenticated internal route call rejected (403)
    const unauthIssue = await webServer.dispatch("POST", LEGACY_UPDATE_ISSUE_PATH, {}, Buffer.from("{}"));
    assert.equal(unauthIssue.status, 403);

    // 3. Paired phone calls issue via exo-e2ee-v1 through FRP ingress
    const nonce = randomBytes(12).toString("hex");
    const reqEnv = encryptE2eeEnvelope({
      keyBuf,
      keyId,
      ts: Date.now(),
      nonce,
      isResponse: false,
      plaintextObj: {
        method: "POST",
        path: LEGACY_UPDATE_ISSUE_PATH,
        headers: { authorization: `Bearer ${pairedBearer}` },
        body: { ttlMs: 10 * 60 * 1000 },
      },
    });
    const e2eeResp = await httpRequest(frpBaseUrl, "/api/exoskeleton/v1/e2ee", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reqEnv),
    });
    assert.equal(e2eeResp.status, 200);
    const decrypted = decryptE2eeEnvelope({
      keyBuf,
      keyId,
      envelope: JSON.parse(e2eeResp.body.toString("utf8")),
      isResponse: true,
    });
    assert.equal(decrypted.status, 200);
    const issued = decrypted.body;
    assert.equal(issued.ok, true);
    assert.ok(issued.downloadUrl.startsWith(`${frpBaseUrl}${LEGACY_UPDATE_ROUTE_PREFIX}`));
    assert.equal(issued.guideFile.mime, "text/html");
    assert.ok(issued.guideFile.size > 400 && issued.guideFile.size < 8192);
    assert.ok(issued.guideFile.utf8.includes(issued.downloadUrl));
    assert.ok(issued.guideFile.utf8.includes(apkSha));
    assert.equal(/<script/i.test(issued.guideFile.utf8), false);
    assert.ok(issued.chatReplyMarkdown.includes("```text\n" + issued.downloadUrl + "\n```"));
    assert.ok(issued.chatReplyMarkdown.includes(apkSha));

    // Plaintext token must NEVER appear in getReleaseStatus()
    const rawToken = issued.downloadPath.slice(LEGACY_UPDATE_ROUTE_PREFIX.length);
    const stJson = JSON.stringify(mounted.getReleaseStatus());
    assert.equal(stJson.includes(rawToken), false);

    // 4. POST to public download URL -> 405
    const postRes = await httpRequest(frpBaseUrl, issued.downloadPath, { method: "POST" });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.allow, "GET, HEAD");

    // 5. HEAD probe returns headers, empty body, and consumes 0 request quota
    const headRes = await httpRequest(frpBaseUrl, issued.downloadPath, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.body.length, 0);
    assert.equal(headRes.headers["content-type"], "application/vnd.android.package-archive");
    assert.equal(headRes.headers["content-disposition"], 'attachment; filename="ShellMind-4.2.1-vc36.apk"');
    assert.equal(headRes.headers["accept-ranges"], "bytes");
    assert.equal(Number(headRes.headers["content-length"]), apkSize);
    assert.equal(headRes.headers["cache-control"], "no-store, private, max-age=0");
    assert.equal(headRes.headers["referrer-policy"], "no-referrer");
    assert.equal(headRes.headers["x-content-type-options"], "nosniff");
    assert.equal(headRes.headers["x-shellmind-sha256"], apkSha);
    assert.equal(headRes.headers["x-shellmind-version-code"], "36");
    assert.equal(mounted.getReleaseStatus().tickets[0].requestsUsed, 0);

    // 6. Multi-part HTTP Range resume reassembles byte-for-byte identical synthetic APK
    const ranges = [
      ["bytes=0-0", 0, 0],
      ["bytes=1-131071", 1, 131071],
      ["bytes=131072-2097151", 131072, 2097151],
      ["bytes=2097152-", 2097152, apkSize - 1],
    ];
    const parts = [];
    for (const [hdr, s, e] of ranges) {
      const r = await httpRequest(frpBaseUrl, issued.downloadPath, { headers: { range: hdr } });
      assert.equal(r.status, 206, `expected 206 for ${hdr}`);
      assert.equal(r.headers["content-range"], `bytes ${s}-${e}/${apkSize}`);
      assert.equal(r.body.length, e - s + 1);
      parts.push(r.body);
    }
    const reassembled = Buffer.concat(parts);
    assert.equal(reassembled.length, apkSize);
    assert.equal(sha256Hex(reassembled), apkSha);

    // 7. Suffix Range + unsatisfiable Range (416)
    const suffixRes = await httpRequest(frpBaseUrl, issued.downloadPath, { headers: { range: "bytes=-4096" } });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.body.length, 4096);
    assert.equal(Buffer.compare(suffixRes.body, apkBuf.subarray(apkSize - 4096)), 0);

    const badRange = await httpRequest(frpBaseUrl, issued.downloadPath, { headers: { range: `bytes=${apkSize + 10}-` } });
    assert.equal(badRange.status, 416);
    assert.equal(badRange.headers["content-range"], `bytes */${apkSize}`);

    // 8. Full GET streaming download matches SHA-256
    const fullRes = await httpRequest(frpBaseUrl, issued.downloadPath);
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.body.length, apkSize);
    assert.equal(sha256Hex(fullRes.body), apkSha);

    // 9. Status route (paired OK, unauth 403) & Revoke route (local admin only)
    const unauthStatus = await webServer.dispatch("GET", LEGACY_UPDATE_STATUS_PATH, {});
    assert.equal(unauthStatus.status, 403);
    const authStatus = await webServer.dispatch("GET", LEGACY_UPDATE_STATUS_PATH, {
      authorization: `Bearer ${pairedBearer}`,
    });
    assert.equal(authStatus.status, 200);
    const parsedStatus = JSON.parse(authStatus.body.toString("utf8"));
    assert.equal(parsedStatus.ok, true);
    assert.equal(parsedStatus.activeTicketCount, 1);

    const nonAdminRevoke = await webServer.dispatch(
      "POST",
      LEGACY_UPDATE_REVOKE_PATH,
      { authorization: `Bearer ${pairedBearer}` },
      Buffer.from(JSON.stringify({ ticketId: issued.ticketId })),
    );
    assert.equal(nonAdminRevoke.status, 403);

    const adminRevoke = await webServer.dispatch(
      "POST",
      LEGACY_UPDATE_REVOKE_PATH,
      { "x-local-admin": "yes" },
      Buffer.from(JSON.stringify({ ticketId: issued.ticketId })),
    );
    assert.equal(adminRevoke.status, 200);
    const afterAdminRevoke = await httpRequest(frpBaseUrl, issued.downloadPath);
    assert.equal(afterAdminRevoke.status, 403);

    mounted.dispose();
  } finally {
    await closeServer(frpServer);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("security enforcement: TTL expiry, revocation, quota exhaustion, disk tampering, release rotation, rate limit, client abort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exo-legacy-upd-sec-"));
  let server = null;
  try {
    let fakeNow = Date.parse("2026-12-24T12:00:00Z");
    const apk1Buf = makeSyntheticApkBuffer(384 * 1024, 0x22);
    const apk1Sha = sha256Hex(apk1Buf);
    const apk1Path = join(dir, "app-4.2.1.apk");
    writeFileSync(apk1Path, apk1Buf);

    let baseUrl = "";
    const svc = createLegacyUpdateService({
      nowFn: () => fakeNow,
      getPublicBaseUrl: () => baseUrl,
    });
    await svc.setVerifiedRelease({
      apkPath: apk1Path,
      packageName: "io.github.shellmind",
      versionName: "4.2.1",
      versionCode: 36,
      sha256: apk1Sha,
      signatureVerified: true,
    });

    server = http.createServer((req, res) => {
      if (svc.handlePublicRequest(req, res)) return;
      res.statusCode = 426;
      res.end();
    });
    baseUrl = await listenServer(server);

    // 1. TTL expiry -> 410 Gone
    const tExpiry = svc.issueTicket({ deviceId: "phone-1", ttlMs: 60_000 });
    assert.equal(tExpiry.ok, true);
    fakeNow += 61_000;
    const expiredRes = await httpRequest(baseUrl, tExpiry.downloadPath);
    assert.equal(expiredRes.status, 410);

    // 2. Explicit revocation -> 403
    const tRevoke = svc.issueTicket({ deviceId: "phone-1", ttlMs: 300_000 });
    assert.equal(tRevoke.ok, true);
    assert.equal(svc.revokeTicket(tRevoke.ticketId).revoked, true);
    const revokedRes = await httpRequest(baseUrl, tRevoke.downloadPath);
    assert.equal(revokedRes.status, 403);

    // 3. Request quota exhaustion -> 410
    const tQuota = svc.issueTicket({ deviceId: "phone-1", maxRequests: 2 });
    assert.equal(tQuota.ok, true);
    assert.equal((await httpRequest(baseUrl, tQuota.downloadPath, { headers: { range: "bytes=0-1023" } })).status, 206);
    assert.equal((await httpRequest(baseUrl, tQuota.downloadPath, { headers: { range: "bytes=1024-2047" } })).status, 206);
    assert.equal((await httpRequest(baseUrl, tQuota.downloadPath, { headers: { range: "bytes=2048-3071" } })).status, 410);

    // 4. Bytes budget exhaustion -> 410
    const tBytes = svc.issueTicket({ deviceId: "phone-1", maxRequests: 10, maxDownloadMultiplier: 1 });
    assert.equal(tBytes.ok, true);
    assert.equal((await httpRequest(baseUrl, tBytes.downloadPath)).status, 200);
    assert.equal((await httpRequest(baseUrl, tBytes.downloadPath, { headers: { range: "bytes=0-0" } })).status, 410);

    // 5. Mid-stream client abort does not crash service or break subsequent downloads
    const tAbort = svc.issueTicket({ deviceId: "phone-1" });
    await new Promise((resolveAbort) => {
      const u = new URL(tAbort.downloadPath, baseUrl);
      const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "GET" }, (res) => {
        res.once("data", () => {
          req.destroy();
          setTimeout(resolveAbort, 40);
        });
      });
      req.on("error", () => {});
      req.end();
    });
    const afterAbort = await httpRequest(baseUrl, tAbort.downloadPath, { headers: { range: "bytes=0-1023" } });
    assert.equal(afterAbort.status, 206);
    assert.equal(Buffer.compare(afterAbort.body, apk1Buf.subarray(0, 1024)), 0);

    // 6. On-disk APK tampering (same size, flipped bytes + updated timestamp) -> 409 Conflict
    const tTamper = svc.issueTicket({ deviceId: "phone-1" });
    const tamperedBuf = Buffer.from(apk1Buf);
    tamperedBuf[128] ^= 0xff;
    tamperedBuf[256] ^= 0xaa;
    writeFileSync(apk1Path, tamperedBuf);
    const futureSec = Math.floor(Date.now() / 1000) + 5;
    utimesSync(apk1Path, futureSec, futureSec);
    const tamperRes = await httpRequest(baseUrl, tTamper.downloadPath);
    assert.equal(tamperRes.status, 409);
    assert.equal(tamperRes.headers["content-type"].startsWith("application/json"), true);

    // 7. Registering a newer release invalidates all prior release tickets
    const apk2Buf = makeSyntheticApkBuffer(256 * 1024, 0x99);
    const apk2Sha = sha256Hex(apk2Buf);
    const apk2Path = join(dir, "app-4.2.2.apk");
    writeFileSync(apk2Path, apk2Buf);
    await svc.setVerifiedRelease({
      apkPath: apk2Path,
      packageName: "io.github.shellmind",
      versionName: "4.2.2",
      versionCode: 37,
      sha256: apk2Sha,
      signatureVerified: true,
    });
    const oldTicketAfterRotate = await httpRequest(baseUrl, tTamper.downloadPath);
    assert.equal(oldTicketAfterRotate.status, 403);

    // 8. Advance into a clean 60s window and verify invalid token rate limit -> 429 even with spoofed X-Forwarded-For
    fakeNow += 61_000;
    for (let i = 0; i < 20; i++) {
      const r = await httpRequest(baseUrl, `${LEGACY_UPDATE_ROUTE_PREFIX}${"A".repeat(40)}${String(i).padStart(2, "0")}`, {
        headers: { "x-forwarded-for": `203.0.113.${i + 1}` },
      });
      assert.equal(r.status, 403);
    }
    const throttled = await httpRequest(baseUrl, `${LEGACY_UPDATE_ROUTE_PREFIX}${"B".repeat(42)}`, {
      headers: { "x-forwarded-for": "198.51.100.99" },
    });
    assert.equal(throttled.status, 429);

    // 9. After the 60s window passes, a newly issued valid ticket downloads cleanly
    fakeNow += 61_000;
    const tFresh = svc.issueTicket({ deviceId: "phone-1" });
    assert.equal(tFresh.ok, true);
    const freshRes = await httpRequest(baseUrl, tFresh.downloadPath);
    assert.equal(freshRes.status, 200);
    assert.equal(sha256Hex(freshRes.body), apk2Sha);
  } finally {
    await closeServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("50 MiB synthetic APK streams end-to-end without buffering the whole file in memory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exo-legacy-upd-50m-"));
  let server = null;
  try {
    const chunkBuf = makeSyntheticApkBuffer(1024 * 1024, 0x33); // 1 MiB reusable block
    const apkPath = join(dir, "ShellMind-4.2.1-50m.apk");
    const totalBlocks = 50;
    const totalSize = chunkBuf.length * totalBlocks;

    // Write 50 MiB file incrementally without allocating a 50 MiB buffer
    const hash = createHash("sha256");
    const { createWriteStream } = await import("node:fs");
    await new Promise((resolveWrite, rejectWrite) => {
      const ws = createWriteStream(apkPath);
      ws.on("error", rejectWrite);
      ws.on("finish", resolveWrite);
      let i = 0;
      const writeNext = () => {
        while (i < totalBlocks) {
          const blk = i === 0 ? chunkBuf : chunkBuf;
          hash.update(blk);
          i += 1;
          if (!ws.write(blk)) {
            ws.once("drain", writeNext);
            return;
          }
        }
        ws.end();
      };
      writeNext();
    });
    const expectedSha = hash.digest("hex");

    let baseUrl = "";
    const svc = createLegacyUpdateService({ getPublicBaseUrl: () => baseUrl });
    await svc.setVerifiedRelease({
      apkPath,
      packageName: "io.github.shellmind",
      versionName: "4.2.1",
      versionCode: 36,
      sha256: expectedSha,
      signatureVerified: true,
    });

    server = http.createServer((req, res) => {
      if (svc.handlePublicRequest(req, res)) return;
      res.statusCode = 426;
      res.end();
    });
    baseUrl = await listenServer(server);

    const issued = svc.issueTicket({ deviceId: "phone-50m" });
    assert.equal(issued.ok, true);

    // Stream download on client side too, verifying exact byte count and SHA-256
    const heapBefore = process.memoryUsage().heapUsed;
    const result = await new Promise((resolveDl, rejectDl) => {
      const u = new URL(issued.downloadPath, baseUrl);
      const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "GET" }, (res) => {
        const dlHash = createHash("sha256");
        let received = 0;
        let maxChunk = 0;
        res.on("data", (c) => {
          received += c.length;
          if (c.length > maxChunk) maxChunk = c.length;
          dlHash.update(c);
        });
        res.on("end", () => {
          resolveDl({
            status: res.statusCode,
            contentLength: Number(res.headers["content-length"]),
            received,
            maxChunk,
            sha256: dlHash.digest("hex"),
          });
        });
        res.on("error", rejectDl);
      });
      req.on("error", rejectDl);
      req.end();
    });
    const heapAfter = process.memoryUsage().heapUsed;

    assert.equal(result.status, 200);
    assert.equal(result.contentLength, totalSize);
    assert.equal(result.received, totalSize);
    assert.equal(result.sha256, expectedSha);
    // Heap growth stays far below the 50 MiB file size (proving streaming, not full buffering)
    assert.ok(heapAfter - heapBefore < 25 * 1024 * 1024, `unexpected heap growth: ${heapAfter - heapBefore}`);
  } finally {
    await closeServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});
