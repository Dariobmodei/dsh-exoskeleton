import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  headerValue,
  isLoopbackAddress,
  isLoopbackHost,
  isLoopbackHostHeader,
  normalizeLoopbackUrl,
  readJsonBody,
  sendHtml,
  sendJson,
} from "./shared-http.mjs";
import { atomicWriteFile, atomicWriteJson, ensureDir, readJsonSafe } from "./shared-fs.mjs";
import { cleanStr, clipText, escapeHtml, isPathWithin, normalizeWorkspaceKey, sameWorkspace } from "./shared-text-ws.mjs";
import { createUnrefInterval, isPidAlive, sleep } from "./shared-runtime.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "exo-shared-utils-"));
  const finish = () => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  };
  try {
    const res = fn(dir);
    if (res && typeof res.then === "function") return res.finally(finish);
    finish();
    return res;
  } catch (err) {
    finish();
    throw err;
  }
}

test("shared-http: sendJson, sendHtml, headerValue, and loopback guards", () => {
  const headers = {};
  let endedBody = "";
  const mockRes = {
    statusCode: 0,
    writableEnded: false,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(payload) { this.writableEnded = true; endedBody = payload; },
  };
  sendJson(mockRes, 201, { ok: true, msg: "你好" }, { "x-custom": "1" });
  assert.equal(mockRes.statusCode, 201);
  assert.equal(headers["content-type"], "application/json; charset=utf-8");
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(headers["x-custom"], "1");
  assert.deepEqual(JSON.parse(endedBody), { ok: true, msg: "你好" });
  // Idempotent when already ended
  sendJson(mockRes, 500, { ok: false });
  assert.equal(mockRes.statusCode, 201);

  let whStatus = 0;
  let whHeaders = {};
  let whBody = "";
  const writeHeadRes = {
    writableEnded: false,
    writeHead(s, h) { whStatus = s; whHeaders = h; },
    end(p) { this.writableEnded = true; whBody = p; },
  };
  sendHtml(writeHeadRes, 200, "<h1>ok</h1>");
  assert.equal(whStatus, 200);
  assert.equal(whHeaders["content-type"], "text/html; charset=utf-8");
  assert.equal(whBody, "<h1>ok</h1>");

  const req = { headers: { "X-Request-Id": "  abc-1  ", "X-Multi": ["first", "second"] } };
  assert.equal(headerValue(req, "x-request-id"), "abc-1");
  assert.equal(headerValue(req, "x-multi"), "first");
  assert.equal(headerValue(req, "missing"), "");

  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("192.168.1.5"), false);

  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("localhost:4310"), true);
  assert.equal(isLoopbackHost("127.0.0.1:8080"), true);
  assert.equal(isLoopbackHost("[::1]:9000"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("localhost.evil.com"), false);
  assert.equal(isLoopbackHost("127.0.0.1:99999"), false);
  assert.equal(isLoopbackHost("example.com:80"), false);
  assert.equal(isLoopbackHost(""), false);
  assert.equal(isLoopbackHostHeader(""), true);
  assert.equal(isLoopbackHostHeader("127.0.0.1:4310"), true);
  assert.equal(isLoopbackHostHeader("evil.test:4310"), false);

  assert.equal(normalizeLoopbackUrl("http://127.0.0.1:4310/api/"), "http://127.0.0.1:4310/api");
  assert.equal(normalizeLoopbackUrl("http://localhost:4310/"), "http://localhost:4310/");
  assert.equal(normalizeLoopbackUrl("https://127.0.0.1:4310/"), "");
  assert.equal(normalizeLoopbackUrl("http://user:pass@127.0.0.1:4310/"), "");
  assert.equal(normalizeLoopbackUrl("http://10.0.0.1:4310/"), "");
});

test("shared-http: readJsonBody handles multi-byte UTF-8 chunks, EventEmitter, and 413 payload limit", async () => {
  // Split a 3-byte Chinese UTF-8 character across chunk boundaries
  const fullBuf = Buffer.from(JSON.stringify({ project: "外骨骼中枢" }), "utf8");
  const splitAt = fullBuf.indexOf(Buffer.from("外", "utf8")) + 1;
  const streamReq = Readable.from([fullBuf.subarray(0, splitAt), fullBuf.subarray(splitAt)]);
  assert.deepEqual(await readJsonBody(streamReq), { project: "外骨骼中枢" });

  // Empty stream returns {}
  assert.deepEqual(await readJsonBody(Readable.from([])), {});

  // Pre-parsed body passthrough & string body size check
  assert.deepEqual(await readJsonBody({ body: { a: 1 } }), { a: 1 });
  await assert.rejects(
    () => readJsonBody({ body: JSON.stringify({ data: "x".repeat(200) }) }, 64),
    (err) => err.statusCode === 413 && err.code === "PAYLOAD_TOO_LARGE",
  );

  // Oversized streaming payload rejected with 413 (no silent truncation)
  const hugeStream = Readable.from([Buffer.alloc(60, 0x61), Buffer.alloc(60, 0x62)]);
  await assert.rejects(
    () => readJsonBody(hugeStream, { maxBytes: 100 }),
    (err) => err.statusCode === 413 && err.code === "PAYLOAD_TOO_LARGE",
  );

  // EventEmitter-only mock request
  const emitter = new EventEmitter();
  const pending = readJsonBody(emitter, 1024);
  emitter.emit("data", Buffer.from('{"ok":true}'));
  emitter.emit("end");
  assert.deepEqual(await pending, { ok: true });

  // Invalid JSON / array rejected with 400
  await assert.rejects(
    () => readJsonBody(Readable.from([Buffer.from("{bad json")])),
    (err) => err.statusCode === 400,
  );
  await assert.rejects(
    () => readJsonBody(Readable.from([Buffer.from("[1,2,3]")])),
    (err) => err.statusCode === 400,
  );
});

test("shared-fs: ensureDir, atomicWriteFile/Json concurrent writes, and readJsonSafe", async () => {
  await withTempDir(async (dir) => {
    const nested = ensureDir(join(dir, "a", "b"));
    const jsonPath = join(nested, "state.json");
    const txtPath = join(nested, "note.txt");

    atomicWriteFile(txtPath, "第一行\n");
    assert.equal(readFileSync(txtPath, "utf8"), "第一行\n");

    // 20 concurrent atomic writes to the exact same file must all succeed cleanly with zero leftover .tmp files
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => {
        atomicWriteJson(jsonPath, { seq: i, label: `v-${i}` });
      })),
    );
    const finalParsed = readJsonSafe(jsonPath, null);
    assert.ok(finalParsed && typeof finalParsed.seq === "number");
    const leftovers = readdirSync(nested).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);

    // readJsonSafe fallback on missing / corrupt / empty files
    assert.deepEqual(readJsonSafe(join(nested, "missing.json"), { fb: 1 }), { fb: 1 });
    const badPath = join(nested, "bad.json");
    writeFileSync(badPath, "{corrupt", "utf8");
    assert.equal(readJsonSafe(badPath, null), null);
  });
});

test("shared-text-ws: Windows case-insensitive drive/path canonicalization & traversal guards", () => {
  assert.equal(cleanStr("  hello  "), "hello");
  assert.equal(cleanStr("abcdef", 4), "abcd");
  assert.equal(cleanStr(null), "");
  assert.equal(clipText("123456", 4), "123…");
  assert.equal(escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");

  // Windows case-insensitive drive letter, slashes, dot segments, and trailing slash
  assert.equal(normalizeWorkspaceKey("C:\\Foo\\Bar\\", "win32"), "c:\\foo\\bar");
  assert.equal(normalizeWorkspaceKey("c:/foo/sub/../Bar/", "win32"), "c:\\foo\\bar");
  assert.equal(normalizeWorkspaceKey("C:\\", "win32"), "c:\\");
  assert.equal(sameWorkspace("C:\\Foo", "c:\\foo", "win32"), true);
  assert.equal(sameWorkspace("C:\\Foo\\Bar/", "c:/FOO/bar", "win32"), true);
  assert.equal(sameWorkspace("C:\\Foo", "D:\\Foo", "win32"), false);
  assert.equal(sameWorkspace("@all", "@all", "win32"), true);
  assert.equal(sameWorkspace("@all", "C:\\Foo", "win32"), false);

  // POSIX remains case-sensitive
  assert.equal(sameWorkspace("/home/User/App/", "/home/User/App", "linux"), true);
  assert.equal(sameWorkspace("/home/User/App", "/home/user/app", "linux"), false);

  // isPathWithin prevents prefix spoofing, parent escape, cross-drive, and NUL injection
  assert.equal(isPathWithin("C:\\Proj", "c:/proj/src/index.mjs", "win32"), true);
  assert.equal(isPathWithin("C:\\Proj", "c:\\proj", "win32"), true);
  assert.equal(isPathWithin("C:\\Proj", "C:\\Proj\\..cache\\x.txt", "win32"), true);
  assert.equal(isPathWithin("C:\\Proj", "C:\\Proj2\\src", "win32"), false);
  assert.equal(isPathWithin("C:\\Proj", "C:\\Proj\\..\\Other", "win32"), false);
  assert.equal(isPathWithin("C:\\Proj", "D:\\Proj\\src", "win32"), false);
  assert.equal(isPathWithin("C:\\Proj", "C:\\Proj\\a\0b", "win32"), false);
  assert.equal(isPathWithin("/srv/app", "/srv/app/sub", "linux"), true);
  assert.equal(isPathWithin("/srv/app", "/srv/app2/sub", "linux"), false);
});

test("shared-runtime: isPidAlive, createUnrefInterval, and sleep", async () => {
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(0), false);
  assert.equal(isPidAlive(-5), false);
  assert.equal(isPidAlive(NaN), false);
  assert.equal(isPidAlive(999_999_999), false);

  let ticks = 0;
  const timer = createUnrefInterval(() => { ticks += 1; }, 15);
  try {
    assert.equal(typeof timer.hasRef === "function" ? timer.hasRef() : false, false);
    await sleep(55, { unref: true });
    assert.ok(ticks >= 1, `expected unref interval to tick at least once, got ${ticks}`);
  } finally {
    clearInterval(timer);
  }
});
