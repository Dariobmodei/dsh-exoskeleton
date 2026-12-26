const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFirstUpgrade } from "./first-upgrade.mjs";
import { mountMobileFileShareRoutes } from "./mobile-file-share.mjs";
import { minVersionCode, packageName, releaseDir } from "./mobile-update.mjs";

function fixture(t) {
  const exoHome = mkdtempSync(join(tmpdir(), "exo-upgrade-"));
  (t.after ? t.after.bind(t) : t.onTestFinished.bind(t))(() => rmSync(exoHome, { recursive: true, force: true }));
  const dir = releaseDir(join(exoHome, "first-upgrade"));
  const desk = join(exoHome, "Desktop");
  mkdirSync(dir, { recursive: true });
  mkdirSync(desk);
  const apk = Buffer.from("isolated synthetic installation file");
  const sha256 = createHash("sha256").update(apk).digest("hex");
  const fileId = "sm-upgrade-" + sha256;
  const file = join(dir, sha256 + ".apk"), ordinary = join(desk, "ordinary.apk");
  writeFileSync(file, apk);
  writeFileSync(ordinary, apk);
  writeFileSync(join(desk, "fixture.txt"), "regular document");
  const publish = (abis = ["arm64-v8a"]) => writeFileSync(join(dir, "current.json"), JSON.stringify({
    packageName, versionCode: minVersionCode, versionName: "4.2.1", sha256, size: apk.length, notes: "pending",
    certificateSha256: "a".repeat(64), signatureVerified: true, abis, publishedAt: new Date().toISOString(),
  }));
  publish();
  const handlers = new Map();
  const routes = mountMobileFileShareRoutes({ register: route => handlers.set(route.path, route.handler) }, {
    firstUpgrade: createFirstUpgrade({ exoHome }), homeDir: exoHome, pairedEnvelope: req => req.encrypted,
    readJsonBody: async req => req.body, sendJson: (res, status, data) => Object.assign(res, { status, data }),
  });
  (t.after ? t.after.bind(t) : t.onTestFinished.bind(t))(() => routes.dispose());
  async function request(name, body, encrypted = true, method = "POST", query = "") {
    const res = {}, path = "/api/exoskeleton/mobile/files/" + name;
    await handlers.get(path)({ url: path + query, body, encrypted, method }, res);
    return res;
  }
  const list = async (...args) => (await request("recent", ...args)).data.files;
  const get = (...args) => request("download", ...args);
  return { list, get, fileId, file, ordinary, apk, publish };
}

test("pinned upgrade appears first in all and document views, retaining the Android package type", async t => {
  const { list, fileId } = fixture(t);
  for (const kind of ["", "all", "doc", "document"]) {
    const files = await list({ kind, limit: 1 });
    assert.equal(files.length, 1);
    assert.equal(files[0].fileId, fileId);
    assert.equal(files[0].mime, "application/vnd.android.package-archive");
    assert.equal(files[0].isDoc, true);
    assert.ok(files[0].name.endsWith("-ARM64.apk"));
  }
  const regular = await list({ kind: "document" });
  assert.equal(regular[1].name, "fixture.txt");
  assert.equal((await list({ query: "fixture" })).length, 1);
  assert.equal((await list({ query: "ShellMind" }))[0].fileId, fileId);
});

test("filters honor body and query without adding APK to images, PDF or scientific views", async t => {
  const { list } = fixture(t);
  for (const kind of ["image", "pdf", "chemsmith", "unknown"]) {
    for (const result of [await list({ kind }), await list({}, true, "POST", "?kind=" + kind)])
      assert.ok(!result.some(f => f.ext === ".apk"));
  }
});

test("ordinary, unauthenticated and GET requests cannot list or download the paired-only package", async t => {
  const { list, get, fileId, ordinary, apk } = fixture(t);
  for (const [encrypted, method] of [[false, "POST"], [true, "GET"]]) {
    assert.ok(!(await list({}, encrypted, method)).some(f => f.ext === ".apk"));
    assert.ok(!(await get({ fileId }, encrypted, method, "?fileId=" + fileId)).data.dataB64);
  }
  for (const body of [{ filePath: ordinary }, { fileId, filePath: ordinary }, { fileId: fileId + "extra" }])
    assert.equal((await get(body)).data.ok, false);
  const result = await get({ fileId });
  assert.equal(result.status, 200);
  assert.ok(Buffer.from(result.data.dataB64, "base64").equals(apk));
});

test("reject an unknown, missing or multi-ABI release and recheck bytes before download", async t => {
  const { list, get, publish, fileId, file, apk } = fixture(t);
  for (const abis of [[], ["other"], ["x86_64","arm64-v8a"]]) {
    publish(abis);
    assert.ok(!(await list({})).some(f => f.ext === ".apk"));
    assert.equal((await get({ fileId })).status, 409);
  }
  publish(["x86_64"]);
  assert.equal((await list({}))[0].name, "ShellMind-4.2.1-x86_64.apk");
  writeFileSync(file, Buffer.alloc(apk.length, 9));
  assert.equal((await get({ fileId })).status, 409);
});
