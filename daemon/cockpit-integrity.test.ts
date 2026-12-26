import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startExoskeletonDaemon } from "./server.mjs";
import { composeDirectDraft } from "./peek-attachments.mjs";
import { listedImages, readHandoffImage } from "./handoff-images.mjs";

const roots: string[] = [];
function fixture() {
  const path = mkdtempSync(join(tmpdir(), "exo-workbench-check-"));
  roots.push(path);
  return path;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("workbench project and receipt integrity", () => {
  it("opens the read-only progress page for an explicitly mounted non-primary project", async () => {
    const root = fixture();
    const A = join(root, "active");
    const B = join(root, "演示 & 校样");
    const C = join(root, "not-mounted");
    for (const dir of [A, B, C]) mkdirSync(dir);
    const daemon = await startExoskeletonDaemon({
      isolated: true, disableHostProcessDiscovery: true, host: "127.0.0.1", port: 0,
      homeDir: join(root, "home"), workspaceDir: A, legacyEndpointPath: null,
      aiDiscoveryOpts: { homeDir: root }, discoveryPort: null,
    });
    try {
      const prefix = daemon.origin + "/team?workspaceDir=";
      expect((await fetch(daemon.apiBase + "/state?workspaceDir=" + encodeURIComponent(B))).ok).toBe(true);
      const page = prefix + encodeURIComponent(B);
      const r = await fetch(page + "&ticketId=T-0015");
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toContain("no-store");
      expect(await r.text()).toContain("协作进度");
      expect((await fetch(page, { method: "POST" })).status).toBe(405);
      expect((await fetch(page + "&ticketId=T-0015&ticketId=T-0002")).status).toBe(400);
      expect((await fetch(page + "&workspaceDir=" + encodeURIComponent(A))).status).toBe(404);
      expect((await fetch(prefix + encodeURIComponent(C))).status).toBe(404);
      const fallback = await fetch(daemon.origin + "/team");
      expect(fallback.status).toBe(200);
      expect(await fallback.text()).toContain("协作进度");
    } finally {
      await daemon.close();
    }
  }, 30000);

  it("refuses an explicit project mismatch, leaves the other projects alone and keeps a retry idempotent", async () => {
    const root = fixture();
    const [A, B, C] = ["A", "B", "C"].map((name) => {
      const dir = join(root, name);
      mkdirSync(dir);
      return dir;
    });
    const daemon = await startExoskeletonDaemon({
      isolated: true, disableHostProcessDiscovery: true, host: "127.0.0.1", port: 0,
      homeDir: join(root, "home"), workspaceDir: A, legacyEndpointPath: null,
      aiDiscoveryOpts: { homeDir: root }, discoveryPort: null,
    });
    try {
      const post = (path: string, body: object) => fetch(path, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const state = async (dir: string) => (await fetch(daemon.apiBase + "/state?workspaceDir=" + encodeURIComponent(dir))).json();
      for (const dir of [A, B, C]) {
        const response = await post(daemon.apiBase + "/tool", {
          role: "coordinator", actor: "coordinator", name: "wb_ticket", workspaceDir: dir,
          args: { action: "defer", topic: "choose", question: "选 " + basename(dir) + " 方案？", options: ["一", "二", "三", "四"] },
        });
        expect(response.status).toBe(200);
      }
      const Q = (await state(B)).questions[0].questionId;
      const approve = (ws: string) => post(daemon.origin + "/api/exoskeleton/mobile/approve", {
        workspaceDir: ws, questionId: Q, choice: "四", actor: "human:cockpit",
      });
      const approvals = (snap: any) => snap.timelineTail.filter((row: any) => row.topic === "mobile-approval");
      const reject = await approve(C);
      expect(reject.status).toBe(409);
      expect(await reject.json()).toMatchObject({ resolved: false, recorded: false, reason: "workspace_mismatch" });
      for (const dir of [A, B, C]) {
        const snap = await state(dir);
        expect(snap.questions).toHaveLength(1);
        expect(approvals(snap)).toHaveLength(0);
      }
      expect(await (await approve(B)).json()).toMatchObject({ resolved: true, workspaceDir: B, recorded: true });
      expect(await (await approve(B)).json()).toMatchObject({ resolved: true, workspaceDir: B, recorded: false });
      expect((await approve(C)).status).toBe(409);
      for (const dir of [A, B, C]) {
        const snap = await state(dir);
        expect(snap.questions).toHaveLength(dir === B ? 0 : 1);
        expect(approvals(snap)).toHaveLength(dir === B ? 1 : 0);
        if (dir === B) expect(approvals(snap)[0].summary).toContain(Q);
      }
    } finally {
      await daemon.close();
    }
  }, 30000);

  it("preserves a long final sentence and every accepted direct-chat attachment", () => {
    const files = Array.from({ length: 7 }, (_, i) => ({ name: i + ".txt", content: "文".repeat(1600) + "末句" + i }));
    const whole = composeDirectDraft({ message: "看末句", attachments: files });
    for (const file of files) expect(whole).toContain(file.content);
    expect(whole.endsWith("末句6")).toBe(true);
    expect(() => composeDirectDraft({ message: "稿".repeat(100001) })).toThrow(/未发送/);
    expect(() => composeDirectDraft({ message: "读图", attachments: [{ name: "photo.png" }] })).toThrow(/未读取/);
  });

  it("only reads the referenced local mobile raster image in the selected project", () => {
    const root = fixture();
    const ws = join(root, "A");
    const folder = join(root, "tape", "mobile-attachments");
    mkdirSync(folder, { recursive: true });
    const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const file = join(folder, "test-1.png");
    writeFileSync(file, bytes);
    const note = { noteId: "n1", targetWorkspaceDir: ws, message: "校样\n[手机附件]\n- 稿.png (image/png, " + bytes.length + " bytes): " + file };
    const request = { workspaceDir: ws, noteId: "n1", index: 0 };
    expect(listedImages(note, root)).toEqual([{ name: "稿.png", index: 0 }]);
    const directed = { ...note, targetSessionId: "named-recipient" };
    expect(listedImages(directed, root)).toEqual([]);
    expect(readHandoffImage([directed], root, request).ok).toBe(false);
    expect(readHandoffImage([note], root, request)).toMatchObject({ ok: true, mime: "image/png", data: bytes.toString("base64") });
    for (const change of [{ workspaceDir: join(root, "B") }, { noteId: "n2" }, { index: 1 }]) {
      expect(readHandoffImage([note], root, { ...request, ...change }).ok).toBe(false);
    }
    writeFileSync(file, Buffer.alloc(bytes.length));
    expect(readHandoffImage([note], root, request).ok).toBe(false);
  });
});
