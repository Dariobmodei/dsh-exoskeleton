const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMobileUpdate, maxApkBytes, minVersionCode, packageName, releaseDir } from "./mobile-update.mjs";
import { mountMobileHostRoutes } from "./mobile-host-routes.mjs";
import { isAllowedE2eeInnerPath } from "./remote-tunnel.mjs";

const path = "/api/exoskeleton/mobile/update";
const check = { action: "check" };
const hash = buf => createHash("sha256").update(buf).digest("hex");
function fixture(t) {
  const exoHome = mkdtempSync(join(tmpdir(), "exo-update-"));
  (t.after ? t.after.bind(t) : t.onTestFinished.bind(t))(() => rmSync(exoHome, { recursive: true, force: true }));
  const dir = releaseDir(exoHome);
  const apk = Buffer.concat([Buffer.alloc(262144, 7), Buffer.from("tail")]);
  const sha256 = hash(apk);
  const chunk = { action: "chunk", sha256, offset: 0, length: 262144 };
  const manifest = { packageName, versionCode: minVersionCode, versionName: "4.2.1", sha256, size: apk.length,
    certificateSha256: "b".repeat(64), signatureVerified: true, notes: "测试更新" };
  const file = join(dir, sha256 + ".apk");
  const write = (patch = {}) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, apk);
    writeFileSync(join(dir, "current.json"), JSON.stringify({ ...manifest, ...patch }));
  };
  return { ...createMobileUpdate({ exoHome }), exoHome, apk, file, chunk, write };
}
function route(mobileUpdate) {
  let handler;
  mountMobileHostRoutes({ register: r => { if (r.path === path) handler = r.handler; } }, {
    mobileUpdate, disableHostProcessDiscovery: true,
    checkAccess: req => ({ ok: !req.headers.authorization || req.headers.authorization === "Bearer synthetic", status: 401 }),
    sendJson: (res, status, data) => Object.assign(res, { status, data }),
    readJsonBody: req => req.body,
  });
  return async (body, authorization = "Bearer synthetic") => {
    const result = {};
    await handler({ method: "POST", url: path, headers: { authorization }, body }, result);
    return result;
  };
}

test("only the exact read endpoint is available to a paired client", async () => {
  assert.equal(isAllowedE2eeInnerPath(path), path);
  assert.equal(isAllowedE2eeInnerPath(path + "/publish"), null);
  let calls = 0;
  const post = route(async () => { calls++; return { ok: false, status: 404, error: "local path" }; });
  assert.equal((await post(check, "")).status, 403);
  assert.equal((await post(check, "Bearer other")).status, 401);
  for (const body of [null, {}, { action: "publish" }, { ...check, path: "unrelated.apk" },
      { action: "chunk", sha256: "a".repeat(64), length: 262145, offset: 0 }])
    assert.equal((await post(body)).status, 400);
  assert.equal(calls, 0);
  const missing = await post(check);
  assert.equal(missing.status, 404);
  assert.doesNotMatch(JSON.stringify(missing), /local path/);
});

test("the published hash pins the complete bytes including a retried final chunk", async t => {
  const { run, write, apk, chunk } = fixture(t);
  const post = route(run);
  assert.equal((await post(check)).status, 404);
  write();
  const { data } = await post(check);
  assert.equal(data.sha256, hash(apk));
  assert.equal(data.size, apk.length);
  assert.equal(data.packageName, packageName);
  assert.ok(!("certificateSha256" in data) && !("file" in data));
  const tail = { ...chunk, offset: chunk.length, length: 4 };
  const [a, b, c] = await Promise.all([post(chunk), post(tail), post(tail)]);
  assert.deepEqual(c, b);
  const parts = [a, b].map(r => { assert.equal(r.status, 200); return Buffer.from(r.data.dataB64, "base64"); });
  assert.ok(Buffer.concat(parts).equals(apk));
  assert.equal((await post({ ...tail, length: 5 })).status, 416);
  assert.equal((await post({ ...tail, sha256: "0".repeat(64) })).status, 409);
});

test("unknown release fields, invalid ranges and non-read operations never choose a local file", async t => {
  const { run, write, chunk } = fixture(t);
  write();
  for (const input of [null, {}, { action: "publish" }, { ...check, dir: "custom" },
      { ...chunk, filename: "custom" }, { ...chunk, length: 0 }, { ...chunk, offset: -1 },
      { ...chunk, offset: Number.MAX_SAFE_INTEGER }, { ...chunk, length: 262145 },
      { ...chunk, sha256: "x" }, { ...chunk, length: 0.5 }]) {
    const result = await run(input);
    assert.equal(result.status, 400);
    assert.equal(result.dataB64, undefined);
  }
});

test("reject invalid manifests, modified content, and files with multiple links", async t => {
  const { run, exoHome, file, write, apk, chunk } = fixture(t);
  for (const invalid of [{ signatureVerified: false }, { packageName: "wrong" }, { certificateSha256: null },
      { size: maxApkBytes + 1 }, { versionCode: minVersionCode - 1 }, { versionName: "../unused" }]) {
    write(invalid);
    assert.equal((await run(check)).status, 409);
  }
  write();
  assert.equal((await run(check)).ok, true);
  writeFileSync(file, Buffer.alloc(apk.length, 8));
  assert.equal((await run(chunk)).status, 409);
  write();
  linkSync(file, join(exoHome, "alias.apk"));
  assert.equal((await run(check)).status, 409);
});

test("the mobile adapter rejects short or malformed successful chunk responses", async () => {
  const body = { action: "chunk", sha256: "a".repeat(64), offset: 0, length: 3 };
  for (const dataB64 of ["!!!!", "AA==", "AAA="]) {
    const post = route(async () => ({ ok: true, sha256: body.sha256, offset: 0, dataB64 }));
    assert.equal((await post(body)).status, 502);
  }
});

test("preferLite serves the verified same-cert ARM64 lite package first while keeping universal chunk compatibility", async t => {
  const { exoHome, write, apk, chunk } = fixture(t);
  write();
  const liteDir = releaseDir(join(exoHome, "first-upgrade"));
  mkdirSync(liteDir, { recursive: true });
  const liteApk = Buffer.from("arm64-lite-apk-bytes");
  const liteSha = hash(liteApk);
  writeFileSync(join(liteDir, liteSha + ".apk"), liteApk);
  const writeLite = (patch = {}) => writeFileSync(join(liteDir, "current.json"), JSON.stringify({
    packageName, versionCode: minVersionCode, versionName: "4.2.1", sha256: liteSha, size: liteApk.length,
    certificateSha256: "b".repeat(64), signatureVerified: true, abis: ["arm64-v8a"], notes: "ARM64 轻包", ...patch,
  }));
  writeLite();

  const update = createMobileUpdate({ exoHome, preferLite: true });
  const checked = await update.run(check);
  assert.equal(checked.ok, true);
  assert.equal(checked.sha256, liteSha);
  assert.equal(checked.size, liteApk.length);

  // Chunk works for lite sha256 AND seamlessly falls back to universal sha256
  const liteChunk = await update.run({ action: "chunk", sha256: liteSha, offset: 0, length: liteApk.length });
  assert.equal(liteChunk.ok, true);
  assert.ok(Buffer.from(liteChunk.dataB64, "base64").equals(liteApk));

  const univChunk = await update.run(chunk);
  assert.equal(univChunk.ok, true);
  assert.ok(Buffer.from(univChunk.dataB64, "base64").equals(apk.subarray(0, 262144)));

  // Mismatched signing cert on lite channel safely falls back to universal
  writeLite({ certificateSha256: "c".repeat(64) });
  const fallback = await update.run(check);
  assert.equal(fallback.ok, true);
  assert.equal(fallback.sha256, hash(apk));
});
