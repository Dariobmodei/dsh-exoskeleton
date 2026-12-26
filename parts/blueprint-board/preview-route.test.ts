import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { once } from "node:events";
import { createServer } from "node:http";
import type { BlueprintStore } from "./blueprint.ts";
import { createPreviewRouteHandler } from "./preview-route.ts";

const calls = vi.hoisted(() => ({ sync: 0, bodyStreams: 0, bytesRead: 0 }));
vi.mock("node:fs", async (importActual) => {
  const fs = await importActual<typeof import("node:fs")>();
  const count = (file: unknown) => { if (String(file).includes("exo-preview-test-")) calls.sync++; };
  return { ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => { count(args[0]); return fs.readFileSync(...args); },
    openSync: (...args: Parameters<typeof fs.openSync>) => { count(args[0]); return fs.openSync(...args); },
  };
});
vi.mock("node:fs/promises", async (importActual) => {
  const fs = await importActual<typeof import("node:fs/promises")>();
  return { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args);
    const stream = handle.createReadStream.bind(handle);
    handle.createReadStream = options => {
      calls.bodyStreams++;
      const source = stream(options);
      source.once("close", () => { calls.bytesRead += source.bytesRead; });
      return source;
    };
    return handle;
  } };
});

class Response extends Writable {
  statusCode = 0;
  headers: Record<string, string> = {};
  chunks: Buffer[] = [];
  setHeader(key: string, value: string) { this.headers[key.toLowerCase()] = value; }
  _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.chunks.push(chunk);
    setImmediate(done);
  }
  get body() { return Buffer.concat(this.chunks); }
}

describe("preview HTTP reading", () => {
  let root: string;
  const data = Buffer.alloc(256 * 1024 + 9, 97);
  data.write("last", data.length - 4);
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "exo-preview-test-"));
    await writeFile(join(root, "video.mp4"), data);
    Object.assign(calls, { sync: 0, bodyStreams: 0, bytesRead: 0 });
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  async function request(filePath = "video.mp4", method = "GET", range = "", res = new Response()) {
    const blueprint = { loadPreview: () => ({ versions: [{ versionId: "v", label: "demo", filePath }] }) } as unknown as BlueprintStore;
    const url = new URL("http://local/preview/v" + (filePath.endsWith(".mp4") ? "" : "?meta=1"));
    await createPreviewRouteHandler(root, blueprint)({ req: { method, headers: { range } }, res, url });
    return res;
  }
  it("streams the whole response in bounded writes, including a large range", async () => {
    const full = await request();
    expect(full.statusCode).toBe(200);
    expect(full.headers["content-length"]).toBe(String(data.length));
    expect(full.chunks.length).toBeGreaterThan(1);
    expect(full.body.equals(data)).toBe(true);
    const range = await request("video.mp4", "GET", "bytes=7-190000");
    expect(range.statusCode).toBe(206);
    expect(range.headers["content-range"]).toBe("bytes 7-190000/" + data.length);
    expect(range.chunks.length).toBeGreaterThan(1);
    expect(range.body.equals(data.subarray(7, 190001))).toBe(true);
    expect((await request("video.mp4", "GET", "bytes=-4")).body.toString()).toBe("last");
    expect(calls.sync).toBe(0);
  });
  it("never reads a body for HEAD, ranged HEAD, metadata HEAD, or unsatisfiable ranges", async () => {
    await writeFile(join(root, "notes.md"), data);
    for (const [method, range, status] of [["HEAD", "", 200], ["HEAD", "bytes=5-13", 206],
      ["HEAD", "bytes=999999-", 416], ["GET", "bytes=4-1", 416], ["GET", "bytes=1-2,4-6", 416]] as const) {
      const res = await request("video.mp4", method, range);
      expect(res.statusCode).toBe(status);
      if (status === 206) expect(res.headers["content-length"]).toBe("9");
      if (status === 416) expect(res.headers["content-range"]).toBe("bytes */" + data.length);
      expect(res.body.length).toBe(0);
    }
    expect((await request("notes.md", "HEAD")).body.length).toBe(0);
    expect(calls).toEqual({ sync: 0, bodyStreams: 0, bytesRead: 0 });
  });
  it("honors backpressure and stops on an early close", async () => {
    const res = new Response({ highWaterMark: 1 });
    res._write = (chunk, _encoding, done) => {
      res.chunks.push(chunk);
      setImmediate(() => { res.destroy(); done(); });
    };
    await request("video.mp4", "GET", "", res);
    expect(res.destroyed).toBe(true);
    expect(res.chunks.length).toBe(1);
    expect(res.body.length).toBeLessThan(data.length);
    expect(calls.bytesRead).toBeLessThan(data.length);
  });
  it("serves byte-exact HTTP, HEAD, empty files and valid or unsatisfiable ranges", async () => {
    await writeFile(join(root, "empty.mp4"), "");
    const loadPreview = () => ({ versions: ["video", "empty"].map(versionId => ({ versionId, filePath: versionId + ".mp4" })) });
    const handler = createPreviewRouteHandler(root, { loadPreview } as unknown as BlueprintStore);
    const server = createServer((req, res) => {
      const url = new URL(req.url || "/", "http://local");
      Promise.resolve(handler({ req, res, url })).catch(() => res.destroy());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("missing port");
      const base = "http://127.0.0.1:" + addr.port + "/preview/";
      async function read(path: string, method: string, range?: string) {
        const response = await fetch(base + path, { method, headers: range ? { range } : {}, signal: AbortSignal.timeout(3000) });
        return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
      }
      const full = await read("video", "GET");
      expect(full.status).toBe(200);
      expect(full.headers.get("content-type")).toBe("video/mp4");
      expect(full.body.equals(data)).toBe(true);
      const range = "bytes=" + (data.length - 4) + "-";
      const head = await read("video", "HEAD", range);
      expect(head.status).toBe(206);
      expect(head.headers.get("content-length")).toBe("4");
      expect(head.body.length).toBe(0);
      const tail = await read("video", "GET", range);
      expect(tail.headers.get("content-range")).toBe(head.headers.get("content-range"));
      expect(tail.body.toString()).toBe("last");
      expect((await read("empty", "GET")).body.length).toBe(0);
      const invalid = await read("empty", "GET", "bytes=0-");
      expect(invalid.status).toBe(416);
      expect(invalid.headers.get("content-range")).toBe("bytes */0");
      expect(calls.sync).toBe(0);
    } finally {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });
  it("bounds metadata and marks incomplete JSON or malformed tables", async () => {
    await writeFile(join(root, "oversize.json"), JSON.stringify([{ long: data.toString() }]));
    await writeFile(join(root, "bad.json"), "[broken");
    await writeFile(join(root, "bad.csv"), 'name,comment\n1,"never closed');
    await writeFile(join(root, "ok.json"), '[{"value":42}]');
    await writeFile(join(root, "wide.md"), "中".repeat(30000));
    await writeFile(join(root, "exact.md"), data.subarray(0, 65536));
    const meta = async (name: string) => JSON.parse((await request(name)).body.toString());
    const large = await meta("oversize.json");
    expect(large).toMatchObject({ kind: "markdown", truncated: true, reason: "byte_limit" });
    expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(65536);
    for (const name of ["bad.json", "bad.csv"]) {
      expect(await meta(name)).toMatchObject({ kind: "markdown", truncated: true, reason: "invalid_format" });
    }
    expect(await meta("ok.json")).toMatchObject({ kind: "table", rows: [["42"]], truncated: false });
    expect(await meta("wide.md")).toMatchObject({ truncated: true, text: "中".repeat(21845) });
    expect((await meta("exact.md")).truncated).toBe(false);
    expect(calls.sync).toBe(0);
  });
});
