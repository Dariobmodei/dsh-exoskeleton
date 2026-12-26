import { describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureLocalFileSnapshot,
  listLocalSnapshots,
  restoreLocalSnapshot,
} from "./local-backup-snapshot.mjs";

describe("local-backup-snapshot (non-Git lightweight lossless undo)", () => {
  it("keeps the entire current file set if a backup is corrupt or a safety snapshot cannot be made", () => {
    const ws = mkdtempSync(join(tmpdir(), "exo-restore-guard-"));
    const snapshotBaseDir = mkdtempSync(join(tmpdir(), "exo-restore-store-"));
    const options = { snapshotBaseDir };
    try {
      const a = join(ws, "a.txt"), b = join(ws, "b.txt");
      writeFileSync(a, "original-a");
      writeFileSync(b, "original-b");
      const { snapshot } = captureLocalFileSnapshot(ws, ["a.txt", "b.txt"], options);
      writeFileSync(a, "changed-a");
      truncateSync(b, 20 * 1024 * 1024 + 1);
      expect(restoreLocalSnapshot(ws, snapshot.snapshotId, options).body.ok).toBe(false);
      expect(readFileSync(a, "utf8")).toBe("changed-a");
      expect(statSync(b).size).toBe(20 * 1024 * 1024 + 1);
      writeFileSync(b, "changed-b");
      const bucket = readdirSync(snapshotBaseDir)[0];
      writeFileSync(join(snapshotBaseDir, bucket, snapshot.snapshotId, "files", "b.txt"), "original-x");
      expect(restoreLocalSnapshot(ws, snapshot.snapshotId, options).body.code).toBe("SNAPSHOT_CORRUPT");
      expect(readFileSync(a, "utf8")).toBe("changed-a");
      expect(readFileSync(b, "utf8")).toBe("changed-b");
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(snapshotBaseDir, { recursive: true, force: true });
    }
  });

  it("restores the oldest of twenty snapshots before pruning and keeps the safety copy available", () => {
    const ws = mkdtempSync(join(tmpdir(), "exo-restore-limit-"));
    const snapshotBaseDir = mkdtempSync(join(tmpdir(), "exo-restore-limit-store-"));
    const options = { snapshotBaseDir };
    try {
      const f = join(ws, "notes.md");
      const versions = new Map<string, string>();
      for (let i = 0; i < 20; i++) {
        writeFileSync(f, "v" + i);
        const cap = captureLocalFileSnapshot(ws, ["notes.md"], options);
        expect(cap.ok).toBe(true);
        versions.set(cap.snapshot.snapshotId, "v" + i);
      }
      const original = listLocalSnapshots(ws, options).at(-1)!;
      writeFileSync(f, "current");
      const restored = restoreLocalSnapshot(ws, original.snapshotId, options);
      expect(restored.body.ok).toBe(true);
      expect(readFileSync(f, "utf8")).toBe(versions.get(original.snapshotId));
      expect(restoreLocalSnapshot(ws, restored.body.safetySnapshotId, options).body.ok).toBe(true);
      expect(readFileSync(f, "utf8")).toBe("current");
      expect(listLocalSnapshots(ws, options)).toHaveLength(20);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(snapshotBaseDir, { recursive: true, force: true });
    }
  });

  it("captures pre-edit snapshot, restores cleanly, and preserves reversible safety backup", () => {
    const ws = mkdtempSync(join(tmpdir(), "exo-plain-ws-"));
    const snapBase = mkdtempSync(join(tmpdir(), "exo-snap-store-"));
    try {
      const docPath = join(ws, "paper-notes.md");
      writeFileSync(docPath, "第一版原稿内容\n", "utf8");

      // 1. 改动前拍一张本地快照（不污染用户目录，无 .git）
      const cap = captureLocalFileSnapshot(ws, ["paper-notes.md", "new-created.txt"], {
        snapshotBaseDir: snapBase,
        label: "润色论文摘要前",
      });
      expect(cap.ok).toBe(true);
      expect(existsSync(join(ws, ".git"))).toBe(false);

      // 2. 模拟编辑原文件并新增一个文件
      writeFileSync(docPath, "第二版改坏了的内容\n", "utf8");
      writeFileSync(join(ws, "new-created.txt"), "临时新建内容\n", "utf8");

      const list1 = listLocalSnapshots(ws, { snapshotBaseDir: snapBase });
      expect(list1.length).toBe(1);
      expect(list1[0].title).toBe("润色论文摘要前");

      // 3. 无损撤回 -> 原文件恢复第一版、新增文件被安全移除，同时恢复前版本被自动备份
      const rest = restoreLocalSnapshot(ws, cap.snapshot.snapshotId, { snapshotBaseDir: snapBase });
      expect(rest.status).toBe(200);
      expect(rest.body.ok).toBe(true);
      expect(readFileSync(docPath, "utf8")).toBe("第一版原稿内容\n");
      expect(existsSync(join(ws, "new-created.txt"))).toBe(false);
      expect(rest.body.safetySnapshotId).toBeTruthy();

      // 4. 连撤回本身也能反悔：恢复安全备份即可回到第二版
      const redo = restoreLocalSnapshot(ws, rest.body.safetySnapshotId, { snapshotBaseDir: snapBase });
      expect(redo.status).toBe(200);
      expect(readFileSync(docPath, "utf8")).toBe("第二版改坏了的内容\n");
      expect(readFileSync(join(ws, "new-created.txt"), "utf8")).toBe("临时新建内容\n");
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(snapBase, { recursive: true, force: true });
    }
  });

  it("blocks path traversal outside the workspace directory", () => {
    const ws = mkdtempSync(join(tmpdir(), "exo-plain-ws-escape-"));
    const snapBase = mkdtempSync(join(tmpdir(), "exo-snap-store-escape-"));
    try {
      const cap = captureLocalFileSnapshot(ws, ["../outside-secret.txt"], {
        snapshotBaseDir: snapBase,
      });
      expect(cap.ok).toBe(false);
      expect(cap.error).toContain("超出当前目录范围");
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(snapBase, { recursive: true, force: true });
    }
  });
});
