import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMobileFileShare } from "./mobile-file-share.mjs";

const tempDirs = [];

function makeTempHome() {
  const dir = mkdtempSync(join(tmpdir(), "exo-file-share-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("Universal Desktop Mobile File Share (daemon/mobile-file-share.mjs)", () => {
  it("scans standard Desktop/Downloads/Documents and active workspace without domain hardcoding, and filters by image/pdf/doc", () => {
    const home = makeTempHome();
    const ws = join(home, "my-workspace");
    const docsNested = join(home, "Documents", "2026", "project-a", "reports");
    mkdirSync(join(home, "Desktop"), { recursive: true });
    mkdirSync(join(home, "Downloads"), { recursive: true });
    mkdirSync(docsNested, { recursive: true });
    mkdirSync(ws, { recursive: true });

    writeFileSync(join(home, "Desktop", "photo.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    writeFileSync(join(home, "Downloads", "manual.pdf"), "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n");
    writeFileSync(join(docsNested, "budget.xlsx"), "mock-xlsx-bytes");
    writeFileSync(join(docsNested, "notes.docx"), "mock-docx-bytes");
    writeFileSync(join(ws, "summary.csv"), "col1,col2\n1,2\n");
    writeFileSync(join(home, "Desktop", "secret.exe"), "MZ-not-allowed");

    const share = createMobileFileShare({
      homeDir: home,
      getWorkspaceDirs: () => [ws],
    });

    const all = share.listRecentFiles({ limit: 20 });
    expect(all.ok).toBe(true);
    const names = all.files.map((f) => f.name);
    expect(names).toContain("photo.png");
    expect(names).toContain("manual.pdf");
    expect(names).toContain("budget.xlsx");
    expect(names).toContain("notes.docx");
    expect(names).toContain("summary.csv");
    expect(names).not.toContain("secret.exe");

    const onlyImg = share.listRecentFiles({ kind: "image" });
    expect(onlyImg.files.map((f) => f.name)).toEqual(["photo.png"]);

    const onlyPdf = share.listRecentFiles({ kind: "pdf" });
    expect(onlyPdf.files.map((f) => f.name)).toEqual(["manual.pdf"]);

    const onlyDoc = share.listRecentFiles({ kind: "doc" });
    expect(onlyDoc.files.map((f) => f.name).sort()).toEqual(["budget.xlsx", "notes.docx", "summary.csv"]);
  });

  it("blocks paths outside approved user directories with 403 and neutral Chinese message", () => {
    const home = makeTempHome();
    const outside = makeTempHome();
    const outsideFile = join(outside, "leak.txt");
    writeFileSync(outsideFile, "nope");

    const share = createMobileFileShare({ homeDir: home });
    const res = share.readFileForMobile({ filePath: outsideFile });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
    expect(res.error).not.toContain("ChemSmith");
  });

  it("supports labeled extraRoots (e.g. brain artifacts) while skipping dot-prefixed internal directories", () => {
    const home = makeTempHome();
    const brain = join(home, "brain");
    const conv = join(brain, "a1b2c3d4-1111-4222-8333-444455556666");
    mkdirSync(join(conv, ".system_generated", "logs"), { recursive: true });
    writeFileSync(join(conv, "figure.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    writeFileSync(join(conv, "report.pdf"), "%PDF-1.4\n%%EOF\n");
    writeFileSync(join(conv, ".system_generated", "logs", "transcript.json"), '{"secret":true}');

    const share = createMobileFileShare({
      homeDir: home,
      extraRoots: [{ dir: brain, label: "反重力产物" }],
    });
    const list = share.listRecentFiles({ limit: 20 });
    expect(list.ok).toBe(true);
    const names = list.files.map((f) => f.name);
    expect(names).toContain("figure.png");
    expect(names).toContain("report.pdf");
    expect(names).not.toContain("transcript.json");
    const png = list.files.find((f) => f.name === "figure.png");
    expect(png?.folderLabel).toContain("反重力产物");

    const dl = share.readFileForMobile({ fileId: png!.fileId });
    expect(dl.ok).toBe(true);
    expect(dl.name).toBe("figure.png");
    expect(Buffer.from(dl.dataB64!, "base64").subarray(0, 4).equals(Buffer.from([137, 80, 78, 71]))).toBe(true);
  });
});
