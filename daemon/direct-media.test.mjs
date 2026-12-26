/**
 * Isolated tests for `daemon/direct-media.mjs` and `POST /api/exoskeleton/desktop/direct-chat`.
 * Uses ONLY synthetic PNG/JPEG/WebP/PDF/text fixtures and injected fetch doubles.
 * Zero real API keys, zero live model calls, zero real devices or foreground actions.
 */
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_DIRECT_ATTACHMENTS,
  MAX_DIRECT_TEXT_CHARS,
  MAX_SINGLE_BINARY_BYTES,
  MAX_TOTAL_BINARY_BYTES,
  buildDirectModelRequest,
  prepareDirectDraft,
} from "./direct-media.mjs";
import { mountAiDiscoveryRoutes } from "./ai-discovery-routes.mjs";

const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

function makePngChunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4); // structural CRC placeholder for synthetic test payload
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSyntheticPng(targetSize = 96) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  const ihdr = makePngChunk("IHDR", ihdrData);
  const iend = makePngChunk("IEND", Buffer.alloc(0));
  const fixedLen = sig.length + ihdr.length + iend.length + 12; // 12B IDAT overhead
  const idatPayloadLen = Math.max(8, targetSize - fixedLen);
  const idatPayload = Buffer.alloc(idatPayloadLen, 0x42);
  if (idatPayloadLen >= 4) {
    idatPayload[0] = 0x78;
    idatPayload[1] = 0x9c;
    idatPayload[idatPayloadLen - 1] = 0x5a;
  }
  const idat = makePngChunk("IDAT", idatPayload);
  return Buffer.concat([sig, ihdr, idat, iend]);
}

function makeSyntheticJpeg(targetSize = 64) {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const tail = Buffer.from([0xff, 0xd9]);
  const bodyLen = Math.max(4, targetSize - head.length - tail.length);
  const body = Buffer.alloc(bodyLen, 0x33);
  return Buffer.concat([head, body, tail]);
}

function makeSyntheticWebp(targetSize = 48) {
  const total = Math.max(24, targetSize);
  const buf = Buffer.alloc(total, 0x21);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(total - 8, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(total - 20, 16);
  return buf;
}

function makeSyntheticPdf(label = "Synthetic Report", targetSize = 128) {
  const head = `%PDF-1.4\n1 0 obj << /Title (${label}) >> endobj\n`;
  const tail = "\n%%EOF\n";
  const padLen = Math.max(0, targetSize - Buffer.byteLength(head, "latin1") - Buffer.byteLength(tail, "latin1"));
  const pad = padLen > 0 ? `%${"P".repeat(Math.max(0, padLen - 1))}` : "";
  return Buffer.from(head + pad + tail, "latin1");
}

function createSimpleWebServer() {
  const routes = new Map();
  return {
    register(spec) {
      routes.set(spec.path, spec.handler);
      return () => routes.delete(spec.path);
    },
    handle(req, res) {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const handler = routes.get(u.pathname);
      if (!handler) {
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: "not_found" }));
        return;
      }
      void handler(req, res);
    },
  };
}

function postJsonHttp(origin, path, payload) {
  const raw = JSON.stringify(payload);
  return new Promise((resolveReq, rejectReq) => {
    const u = new URL(path, origin);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(raw, "utf8")),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolveReq({ status: res.statusCode, body: JSON.parse(text), rawText: text });
        });
        res.on("error", rejectReq);
      },
    );
    req.on("error", rejectReq);
    req.write(raw);
    req.end();
  });
}

async function startHarness(extraOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "exo-direct-media-"));
  const exoHome = join(dir, "exo");
  const webServer = createSimpleWebServer();
  const capturedCalls = [];
  const mockFetch = async (url, init) => {
    const parsedBody = init?.body ? JSON.parse(init.body) : null;
    capturedCalls.push({ url, headers: init?.headers || {}, body: parsedBody });
    if (url.includes(":generateContent")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: "Gemini 已收到全部混合附件。" }] } }] }),
      };
    }
    if (url.endsWith("/messages")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ content: [{ type: "text", text: "Anthropic 已收到全部混合附件。" }] }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: "OpenAI 兼容接口已收到全部内容。" } }] }),
    };
  };

  const api = mountAiDiscoveryRoutes(webServer, {
    exoHome,
    homeDir: join(dir, "home"),
    fetchFn: mockFetch,
    ...extraOpts,
  });

  const server = http.createServer((req, res) => webServer.handle(req, res));
  const origin = await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen(`http://127.0.0.1:${server.address().port}`));
  });

  const saveBrain = async (cfg) => {
    const r = await postJsonHttp(origin, "/api/exoskeleton/desktop/direct-brain", cfg);
    assert.equal(r.status, 200, `failed to save brain config: ${r.rawText}`);
    return r.body;
  };

  const cleanup = async () => {
    api.dispose();
    await new Promise((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, exoHome, origin, capturedCalls, saveBrain, cleanup };
}

test("Gemini, Anthropic, and OpenAI receive official image/PDF shapes + 6-item and 8-item mixed batches with exact bytes and final sentence", async () => {
  const h = await startHarness();
  try {
    const pngBuf = makeSyntheticPng(256);
    const jpegBuf = makeSyntheticJpeg(220);
    const webpBuf = makeSyntheticWebp(180);
    const pdfBuf = makeSyntheticPdf("Q4 Synthesis Plan", 300);
    const finalSentence = "最后一句必须逐字保留：请核对上面全部六个附件再总结。";
    const sixAttachments = [
      { name: "notes.md", content: "# 实验笔记\n第一段全文内容" },
      { name: "data.csv", content: "col1,col2\n1,2\n3,4" },
      { name: "chart.png", mimeType: "image/png", dataB64: pngBuf.toString("base64") },
      { name: "photo.jpg", mimeType: "image/jpeg", dataB64: jpegBuf.toString("base64") },
      { name: "diagram.webp", mimeType: "image/webp", dataB64: webpBuf.toString("base64") },
      { name: "paper.pdf", mimeType: "application/pdf", dataB64: pdfBuf.toString("base64") },
    ];
    const history = [
      { role: "user", content: "上一轮问题" },
      { role: "assistant", content: "上一轮回答" },
    ];

    // 1. Gemini
    await h.saveBrain({ apiKey: "AIzaSyFakeSyntheticGeminiKey0001", provider: "gemini", model: "gemini-2.5-flash" });
    const gRes = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", {
      message: finalSentence,
      history,
      attachments: sixAttachments,
    });
    assert.equal(gRes.status, 200);
    assert.equal(gRes.body.ok, true);
    assert.deepEqual(gRes.body.attachmentsAccepted, {
      total: 6,
      textCount: 2,
      binaryCount: 4,
      binaryBytes: pngBuf.length + jpegBuf.length + webpBuf.length + pdfBuf.length,
    });
    const gCall = h.capturedCalls.at(-1);
    assert.ok(gCall.url.includes("/models/gemini-2.5-flash:generateContent"));
    assert.equal(gCall.headers["x-goog-api-key"], "AIzaSyFakeSyntheticGeminiKey0001");
    assert.equal(gCall.body.contents.length, 3);
    const gParts = gCall.body.contents[2].parts;
    assert.equal(gParts.length, 5);
    assert.ok(gParts[0].text.includes(finalSentence));
    assert.ok(gParts[0].text.includes("[文件：notes.md]\n# 实验笔记\n第一段全文内容"));
    assert.ok(gParts[0].text.includes("[文件：data.csv]\ncol1,col2\n1,2\n3,4"));
    assert.equal(gParts[1].inlineData.mimeType, "image/png");
    assert.equal(sha256Hex(Buffer.from(gParts[1].inlineData.data, "base64")), sha256Hex(pngBuf));
    assert.equal(gParts[2].inlineData.mimeType, "image/jpeg");
    assert.equal(sha256Hex(Buffer.from(gParts[2].inlineData.data, "base64")), sha256Hex(jpegBuf));
    assert.equal(gParts[3].inlineData.mimeType, "image/webp");
    assert.equal(sha256Hex(Buffer.from(gParts[3].inlineData.data, "base64")), sha256Hex(webpBuf));
    assert.equal(gParts[4].inlineData.mimeType, "application/pdf");
    assert.equal(sha256Hex(Buffer.from(gParts[4].inlineData.data, "base64")), sha256Hex(pdfBuf));

    // 2. Anthropic
    await h.saveBrain({ apiKey: "sk-ant-fake-synthetic-key-0002", provider: "anthropic", model: "claude-3-5-sonnet-latest" });
    const aRes = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", {
      message: finalSentence,
      history,
      attachments: sixAttachments,
    });
    assert.equal(aRes.status, 200);
    const aCall = h.capturedCalls.at(-1);
    assert.ok(aCall.url.endsWith("/messages"));
    assert.equal(aCall.headers["x-api-key"], "sk-ant-fake-synthetic-key-0002");
    assert.equal(aCall.headers["anthropic-version"], "2023-06-01");
    const aBlocks = aCall.body.messages.at(-1).content;
    assert.equal(Array.isArray(aBlocks), true);
    assert.equal(aBlocks.length, 5);
    assert.equal(aBlocks[0].type, "text");
    assert.ok(aBlocks[0].text.includes(finalSentence));
    assert.deepEqual(aBlocks[1], {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: pngBuf.toString("base64") },
    });
    assert.deepEqual(aBlocks[2], {
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: jpegBuf.toString("base64") },
    });
    assert.deepEqual(aBlocks[3], {
      type: "image",
      source: { type: "base64", media_type: "image/webp", data: webpBuf.toString("base64") },
    });
    assert.deepEqual(aBlocks[4], {
      type: "document",
      title: "paper.pdf",
      source: { type: "base64", media_type: "application/pdf", data: pdfBuf.toString("base64") },
    });

    // 3. OpenAI (with 8 mixed attachments: 4 text + 4 binary)
    await h.saveBrain({ apiKey: "sk-openai-fake-synthetic-0003", provider: "openai", model: "gpt-4o-mini" });
    const eightAttachments = [
      ...sixAttachments,
      { name: "extra1.txt", content: "补充文本七" },
      { name: "extra2.txt", content: "补充文本八" },
    ];
    assert.equal(eightAttachments.length, MAX_DIRECT_ATTACHMENTS);
    const oRes = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", {
      message: finalSentence,
      attachments: eightAttachments,
    });
    assert.equal(oRes.status, 200);
    assert.equal(oRes.body.attachmentsAccepted.total, 8);
    assert.equal(oRes.body.attachmentsAccepted.textCount, 4);
    assert.equal(oRes.body.attachmentsAccepted.binaryCount, 4);
    const oCall = h.capturedCalls.at(-1);
    assert.ok(oCall.url.endsWith("/chat/completions"));
    assert.equal(oCall.headers.authorization, "Bearer sk-openai-fake-synthetic-0003");
    const oBlocks = oCall.body.messages.at(-1).content;
    assert.equal(Array.isArray(oBlocks), true);
    assert.equal(oBlocks.length, 5);
    assert.equal(oBlocks[0].type, "text");
    assert.ok(oBlocks[0].text.includes(finalSentence));
    assert.ok(oBlocks[0].text.includes("[文件：extra2.txt]\n补充文本八"));
    assert.deepEqual(oBlocks[1], {
      type: "image_url",
      image_url: { url: `data:image/png;base64,${pngBuf.toString("base64")}` },
    });
    assert.deepEqual(oBlocks[2], {
      type: "image_url",
      image_url: { url: `data:image/jpeg;base64,${jpegBuf.toString("base64")}` },
    });
    assert.deepEqual(oBlocks[3], {
      type: "image_url",
      image_url: { url: `data:image/webp;base64,${webpBuf.toString("base64")}` },
    });
    assert.deepEqual(oBlocks[4], {
      type: "file",
      file: { filename: "paper.pdf", file_data: `data:application/pdf;base64,${pdfBuf.toString("base64")}` },
    });
  } finally {
    await h.cleanup();
  }
});

test("text-only providers keep text attachments working, but block entire batch without fetch or rerouting on image/PDF", async () => {
  const memoryProposals = [];
  const fakeCortex = {
    propose(p) {
      memoryProposals.push(p);
      return { ok: true, path: "cortex/domains/personal-habits.md" };
    },
  };
  const h = await startHarness({
    cortex: fakeCortex,
    // Even if another host shell is connected, direct-chat must never reroute private attachments
    getConnectedShells: () => [{ hostId: "antigravity", connected: true, callable: true }],
  });
  try {
    const pngAtt = { name: "plot.png", mimeType: "image/png", dataB64: makeSyntheticPng(96).toString("base64") };
    const pdfAtt = { name: "doc.pdf", mimeType: "application/pdf", dataB64: makeSyntheticPdf("Spec", 120).toString("base64") };
    const textAtt = { name: "readme.md", content: "纯文本完整内容" };

    const textOnlyConfigs = [
      { apiKey: "sk-0123456789abcdef0123456789abcdef", provider: "deepseek", model: "deepseek-chat" },
      { apiKey: "sk-moonshot-fake-01", provider: "moonshot", model: "moonshot-v1-8k" },
      { apiKey: "abcdef0123456789abcdef01.FakeZhipu", provider: "zhipu", model: "glm-4-flash" },
      { apiKey: "sk-qwen-fake-01", provider: "qwen", model: "qwen-plus" },
      { apiKey: "sk-openai-legacy-35", provider: "openai", model: "gpt-3.5-turbo" },
    ];

    for (const cfg of textOnlyConfigs) {
      await h.saveBrain(cfg);
      const beforeCount = h.capturedCalls.length;

      // Text-only + text attachment succeeds with plain string content (backward-compatible)
      const okRes = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", {
        message: "只看文字附件",
        attachments: [textAtt],
      });
      assert.equal(okRes.status, 200, `${cfg.provider} should accept text-only attachments`);
      assert.equal(h.capturedCalls.length, beforeCount + 1);
      const sentMsg = h.capturedCalls.at(-1).body.messages.at(-1);
      assert.equal(typeof sentMsg.content, "string");
      assert.ok(sentMsg.content.includes("[文件：readme.md]\n纯文本完整内容"));

      // Image or PDF mixed with text must block the ENTIRE batch before fetch & before memory save
      for (const blockedAtt of [pngAtt, pdfAtt]) {
        const callsBeforeBlock = h.capturedCalls.length;
        const memBeforeBlock = memoryProposals.length;
        const blkRes = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", {
          message: "记住我的习惯：并分析这个附件",
          attachments: [textAtt, blockedAtt],
        });
        assert.equal(blkRes.status, 400, `${cfg.provider} must reject ${blockedAtt.mimeType}`);
        assert.equal(blkRes.body.ok, false);
        assert.equal(blkRes.body.reason, "unsupported_media_protocol");
        assert.match(blkRes.body.error, /阻止整批|不会改投/);
        assert.equal(h.capturedCalls.length, callsBeforeBlock, `${cfg.provider} must NOT call fetch when blocked`);
        assert.equal(memoryProposals.length, memBeforeBlock, "must NOT save memory when blocked");
      }
    }
  } finally {
    await h.cleanup();
  }
});

test("enforces exact count (8), single binary (8 MiB), total binary (12 MiB), and visible text (100k chars) limits", async () => {
  const h = await startHarness();
  try {
    await h.saveBrain({ apiKey: "AIzaSyFakeSyntheticLimitsKey0009", provider: "gemini", model: "gemini-2.5-flash" });

    // 1. 9 attachments -> rejected (too_many_attachments), 0 fetch calls
    const nineText = Array.from({ length: 9 }, (_, i) => ({ name: `f${i + 1}.txt`, content: `段落${i + 1}` }));
    const r9 = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", {
      message: "九个文件",
      attachments: nineText,
    });
    assert.equal(r9.status, 400);
    assert.equal(r9.body.reason, "too_many_attachments");
    assert.equal(h.capturedCalls.length, 0);

    // 2. Single binary == exact 8 MiB -> passes
    const exact8M = makeSyntheticPng(MAX_SINGLE_BINARY_BYTES);
    assert.equal(exact8M.length, MAX_SINGLE_BINARY_BYTES);
    const r8mOk = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", {
      message: "恰好 8 MiB",
      attachments: [{ name: "exact8m.png", mimeType: "image/png", dataB64: exact8M.toString("base64") }],
    });
    assert.equal(r8mOk.status, 200);
    assert.equal(r8mOk.body.attachmentsAccepted.binaryBytes, MAX_SINGLE_BINARY_BYTES);
    assert.equal(h.capturedCalls.length, 1);

    // 3. Single binary == 8 MiB + 1 B -> rejected (binary_attachment_too_large)
    const over8M = makeSyntheticPng(MAX_SINGLE_BINARY_BYTES + 1);
    assert.equal(over8M.length, MAX_SINGLE_BINARY_BYTES + 1);
    const r8mFail = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", {
      message: "超过 8 MiB",
      attachments: [{ name: "over8m.png", mimeType: "image/png", dataB64: over8M.toString("base64") }],
    });
    assert.equal(r8mFail.status, 400);
    assert.equal(r8mFail.body.reason, "binary_attachment_too_large");
    assert.equal(h.capturedCalls.length, 1);

    // 4. Total binary == 6 MiB + 6 MiB == exact 12 MiB -> passes over HTTP default 20 MiB direct body reader
    const sixM1 = makeSyntheticPng(6 * 1024 * 1024);
    const sixM2 = makeSyntheticPdf("Half Twelve", 6 * 1024 * 1024);
    assert.equal(sixM1.length + sixM2.length, MAX_TOTAL_BINARY_BYTES);
    const r12mOk = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", {
      message: "合计恰好 12 MiB",
      attachments: [
        { name: "a.png", mimeType: "image/png", dataB64: sixM1.toString("base64") },
        { name: "b.pdf", mimeType: "application/pdf", dataB64: sixM2.toString("base64") },
      ],
    });
    assert.equal(r12mOk.status, 200);
    assert.equal(r12mOk.body.attachmentsAccepted.binaryBytes, MAX_TOTAL_BINARY_BYTES);
    assert.equal(h.capturedCalls.length, 2);

    // 5. Total binary == 7 MiB + 6 MiB == 13 MiB > 12 MiB -> rejected (total_binary_too_large)
    const sevenM = makeSyntheticPng(7 * 1024 * 1024);
    const r13mFail = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", {
      message: "合计超过 12 MiB",
      attachments: [
        { name: "a.png", mimeType: "image/png", dataB64: sevenM.toString("base64") },
        { name: "b.pdf", mimeType: "application/pdf", dataB64: sixM2.toString("base64") },
      ],
    });
    assert.equal(r13mFail.status, 400);
    assert.equal(r13mFail.body.reason, "total_binary_too_large");
    assert.equal(h.capturedCalls.length, 2);

    // 6. Text length == exact 100,000 chars passes; 100,001 chars fails
    const exact100k = "文".repeat(MAX_DIRECT_TEXT_CHARS);
    const rTextOk = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", { message: exact100k });
    assert.equal(rTextOk.status, 200);
    assert.equal(h.capturedCalls.length, 3);

    const rTextFail = await postJsonHttp(h.origin, "/api/exoskeleton/desktop/direct-chat", {
      message: "尾句",
      attachments: [{ name: "long.txt", content: "字".repeat(MAX_DIRECT_TEXT_CHARS) }],
    });
    assert.equal(rTextFail.status, 400);
    assert.equal(rTextFail.body.reason, "text_too_long");
    assert.equal(h.capturedCalls.length, 3);
  } finally {
    await h.cleanup();
  }
});

test("rejects unsupported MIME, spoofed magic bytes, truncated media, invalid base64, and placeholder attachments", () => {
  const realPng = makeSyntheticPng(128);
  const realJpeg = makeSyntheticJpeg(96);
  const realWebp = makeSyntheticWebp(64);
  const realPdf = makeSyntheticPdf("Valid", 128);

  // Unsupported MIME
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "anim.gif", mimeType: "image/gif", dataB64: Buffer.from("GIF89a123456").toString("base64") }] }),
    (err) => err.reason === "unsupported_mime_type",
  );
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "icon.svg", mimeType: "image/svg+xml", dataB64: Buffer.from("<svg></svg>").toString("base64") }] }),
    (err) => err.reason === "unsupported_mime_type",
  );

  // Spoofed magic bytes (plain text or JPEG claiming image/png; PNG claiming application/pdf)
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "fake.png", mimeType: "image/png", dataB64: Buffer.from("not actually a png file at all").toString("base64") }] }),
    (err) => err.reason === "mime_magic_mismatch",
  );
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "wrong.png", mimeType: "image/png", dataB64: realJpeg.toString("base64") }] }),
    (err) => err.reason === "mime_magic_mismatch",
  );
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "wrong.pdf", mimeType: "application/pdf", dataB64: realPng.toString("base64") }] }),
    (err) => err.reason === "mime_magic_mismatch",
  );

  // Truncated PNG / JPEG / WebP / PDF
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "cut.png", mimeType: "image/png", dataB64: realPng.subarray(0, realPng.length - 12).toString("base64") }] }),
    (err) => err.reason === "mime_magic_mismatch",
  );
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "cut.jpg", mimeType: "image/jpeg", dataB64: realJpeg.subarray(0, realJpeg.length - 4).toString("base64") }] }),
    (err) => err.reason === "mime_magic_mismatch",
  );
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "cut.webp", mimeType: "image/webp", dataB64: realWebp.subarray(0, realWebp.length - 6).toString("base64") }] }),
    (err) => err.reason === "mime_magic_mismatch",
  );
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "cut.pdf", mimeType: "application/pdf", dataB64: realPdf.subarray(0, realPdf.length - 10).toString("base64") }] }),
    (err) => err.reason === "mime_magic_mismatch",
  );

  // Corrupted / truncated base64
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "bad.png", mimeType: "image/png", dataB64: realPng.toString("base64").slice(0, -1) }] }),
    (err) => err.reason === "invalid_base64",
  );
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "bad2.png", mimeType: "image/png", dataB64: "!!!!not-base64!!" }] }),
    (err) => err.reason === "invalid_base64",
  );

  // Placeholder / conflicting / fake-text-for-image attachments
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "photo.png", size: 4096 }] }),
    (err) => err.reason === "invalid_attachment",
  );
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "both.png", mimeType: "image/png", content: "text", dataB64: realPng.toString("base64") }] }),
    (err) => err.reason === "invalid_attachment",
  );
  assert.throws(
    () => prepareDirectDraft({ message: "测", attachments: [{ name: "fake.png", mimeType: "image/png", content: "仅文件名和大小" }] }),
    (err) => err.reason === "invalid_attachment",
  );

  // Pure buildDirectModelRequest also enforces protocol gate directly
  const draftWithPdf = prepareDirectDraft({
    message: "看 PDF",
    attachments: [{ name: "ok.pdf", mimeType: "application/pdf", dataB64: realPdf.toString("base64") }],
  });
  assert.throws(
    () => buildDirectModelRequest({
      cfg: { provider: "deepseek", providerName: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", apiKey: "sk-fake" },
      systemPrompt: "sys",
      draft: draftWithPdf,
    }),
    (err) => err.reason === "unsupported_media_protocol",
  );
});

test("direct-chat uses opts.readDirectBody when injected and falls back to opts.readJsonBody otherwise", async () => {
  const readJsonCalls = [];
  const readDirectCalls = [];

  const readJsonSpy = async (req) => {
    readJsonCalls.push(req.url);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
  const readDirectSpy = async (req) => {
    readDirectCalls.push(req.url);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };

  // Case A: both injected -> direct-chat uses readDirectBody, direct-brain uses readJsonBody
  const h1 = await startHarness({ readJsonBody: readJsonSpy, readDirectBody: readDirectSpy });
  try {
    await h1.saveBrain({ apiKey: "AIzaSyFakeReadDirectBodyKey01", provider: "gemini", model: "gemini-2.5-flash" });
    assert.equal(readJsonCalls.length, 1);
    assert.equal(readDirectCalls.length, 0);

    const res = await postJsonHttp(h1.origin, "/api/exoskeleton/desktop/direct-chat", { message: "测大请求体读取器" });
    assert.equal(res.status, 200);
    assert.equal(readJsonCalls.length, 1);
    assert.equal(readDirectCalls.length, 1);
  } finally {
    await h1.cleanup();
  }

  // Case B: only readJsonBody injected -> direct-chat falls back to readJsonBody
  const fallbackCalls = [];
  const h2 = await startHarness({
    readJsonBody: async (req) => {
      fallbackCalls.push(req.url);
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    },
  });
  try {
    await h2.saveBrain({ apiKey: "AIzaSyFakeFallbackBodyKey02", provider: "gemini", model: "gemini-2.5-flash" });
    const res = await postJsonHttp(h2.origin, "/api/exoskeleton/desktop/direct-chat", { message: "测回落读取器" });
    assert.equal(res.status, 200);
    assert.deepEqual(fallbackCalls, [
      "/api/exoskeleton/desktop/direct-brain",
      "/api/exoskeleton/desktop/direct-chat",
    ]);
  } finally {
    await h2.cleanup();
  }

  // Case C: readDirectBody rejecting oversized request with status 413 propagates 413 without calling fetch
  const h3 = await startHarness({
    readDirectBody: async () => {
      const err = new Error("请求体超过 20 MiB 上限");
      err.status = 413;
      err.reason = "payload_too_large";
      throw err;
    },
  });
  try {
    await h3.saveBrain({ apiKey: "AIzaSyFake413Key03", provider: "gemini", model: "gemini-2.5-flash" });
    const res = await postJsonHttp(h3.origin, "/api/exoskeleton/desktop/direct-chat", { message: "超大" });
    assert.equal(res.status, 413);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.reason, "payload_too_large");
    assert.equal(h3.capturedCalls.length, 0);
  } finally {
    await h3.cleanup();
  }
});
