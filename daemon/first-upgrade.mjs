/** Serve just the pinned, signed, ABI-specific package to the old paired file viewer. */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { lstat, open } from "node:fs/promises";
import { createMobileUpdate } from "./mobile-update.mjs";

export function createFirstUpgrade({ exoHome }) {
  const home = join(exoHome, "first-upgrade");
  const channel = createMobileUpdate({ exoHome: home });
  const limit = 12 * 1024 * 1024;
  let serving = false;
  async function item() {
    if (!(await lstat(home)).isDirectory()) throw Error("未登记首版");
    const { release, file, abis, publishedAt } = await channel.snapshot();
    if (!Array.isArray(abis) || abis.length !== 1 || !["arm64-v8a", "x86_64"].includes(abis[0]) ||
        release.size > limit || !Number.isFinite(Date.parse(publishedAt))) throw Error("首次更新不可用");
    const abi = abis[0] === "arm64-v8a" ? "ARM64" : "x86_64";
    return { file, release, abis, entry: {
      fileId: "sm-upgrade-" + release.sha256,
      name: "ShellMind-" + release.versionName + "-" + abi + ".apk",
      ext: ".apk", mime: "application/vnd.android.package-archive",
      folderLabel: "ShellMind 同签更新 · " + abi + " · 点此下载安装",
      size: release.size, sha256: release.sha256, modifiedAt: publishedAt,
      isImage: false, isPdf: false, isDoc: true, previewable: false,
    } };
  }
  async function include(out, args) {
    if (!out?.ok || !Array.isArray(out.files) ||
        !["", "all", "doc", "document"].includes(String(args?.kind || "").trim().toLowerCase())) return;
    try {
      const { entry } = await item();
      const q = String(args?.query || "").trim().toLowerCase();
      if (q && !(entry.name + " " + entry.folderLabel).toLowerCase().includes(q)) return;
      out.files = [entry, ...out.files].slice(0, Math.min(50, Math.max(1, Number(args?.limit) || 24)));
      out.count = out.files.length;
      out.totalMatched++;
    } catch { /* no first upgrade; normal document listing remains available */ }
  }
  async function download(args) {
    if (serving) return { ok: false, status: 429, error: "已有安装包正在读取，请稍后重试。" };
    if (!args || Object.keys(args).some(k => k !== "fileId"))
      return { ok: false, status: 400, error: "只能选择已登记的首次安装包。" };
    serving = true;
    try {
      const { entry, file } = await item();
      if (args.fileId !== entry.fileId) throw Error("已变更");
      const handle = await open(file, "r");
      try {
        const bytes = Buffer.alloc(entry.size);
        let pos = 0;
        while (pos < entry.size) {
          const { bytesRead } = await handle.read(bytes, pos, entry.size - pos, pos);
          if (!bytesRead) throw Error("下载不完整");
          pos += bytesRead;
        }
        if ((await handle.stat()).size !== entry.size || createHash("sha256").update(bytes).digest("hex") !== entry.sha256)
          throw Error("下载不一致");
        return { ok: true, ...entry, dataB64: bytes.toString("base64") };
      } finally { await handle.close(); }
    } catch { return { ok: false, status: 409, error: "首次更新已变化，请刷新电脑文件。" }; }
    finally { serving = false; }
  }
  async function status() {
    try {
      const {entry,abis,release}=await item();
      return { available: true, name: entry.name, versionName: release.versionName,
        versionCode: release.versionCode, size: release.size, packageName: release.packageName, sha256: release.sha256, abi: abis[0] };
    } catch { return { available: false }; }
  }
  return { include, download, status };
}
