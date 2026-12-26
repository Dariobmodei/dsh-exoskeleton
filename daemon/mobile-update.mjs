/** Read-only companion to scripts/publish-mobile-update.mjs. No user supplied path or URL. */
import { createHash } from "node:crypto";
import { lstat, open, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export const packageName = "io.github.shellmind";
export const minVersionCode = 36;
export const maxApkBytes = 256 * 1024 * 1024;
export const releaseDir = home => join(home, "releases", "mobile");
const validHash = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const integer = Number.isSafeInteger;
const error = (status, message) => ({ ok: false, status, error: message });
const stamp = stat => [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(".");
const requireValid = condition => { if (!condition) throw Error("更新文件已变化，请重新发布。"); };

export async function hashApk(handle) {
  const hash = createHash("sha256");
  const block = Buffer.allocUnsafe(256 * 1024);
  let offset = 0;
  while (offset <= maxApkBytes) {
    const { bytesRead } = await handle.read(block, 0, block.length, offset);
    if (!bytesRead) return hash.digest("hex");
    hash.update(block.subarray(0, bytesRead));
    offset += bytesRead;
  }
  throw Error("安装包超出大小限制。");
}

export async function readRelease(home) {
  requireValid(isAbsolute(home));
  const dir = releaseDir(home);
  for (const d of [join(home, "releases"), dir]) requireValid((await lstat(d)).isDirectory());
  const manifest = join(dir, "current.json");
  const stat = await lstat(manifest);
  requireValid(stat.isFile() && stat.nlink === 1 && stat.size <= 8192);
  const data = JSON.parse(await readFile(manifest, "utf8"));
  const { versionCode, versionName, sha256, size, notes, certificateSha256 } = data;
  requireValid(data.packageName === packageName && integer(versionCode) && versionCode >= minVersionCode &&
    typeof versionName === "string" && /^[0-9][a-zA-Z0-9.+_-]{0,62}$/.test(versionName) &&
    validHash(sha256) && validHash(certificateSha256) && data.signatureVerified === true &&
    integer(size) && size > 0 && size <= maxApkBytes && typeof notes === "string" && notes.length <= 1200);
  return { packageName, versionCode, versionName, sha256, size, notes, certificateSha256,
    abis: data.abis, publishedAt: data.publishedAt };
}
export function createMobileUpdate({ exoHome, preferLite = false }) {
  function createChannel(channelHome) {
    let checked, checking;
    async function snapshot() {
      const { certificateSha256, abis, publishedAt, ...release } = await readRelease(channelHome);
      const file = join(releaseDir(channelHome), release.sha256 + ".apk");
      const stat = await lstat(file);
      requireValid(stat.isFile() && stat.nlink === 1 && stat.size === release.size);
      const key = release.sha256 + ":" + stamp(stat);
      if (checked !== key) {
        if (checking?.key !== key) {
          const job = (async () => {
            const handle = await open(file, "r");
            try {
              requireValid(stamp(await handle.stat()) === stamp(stat));
              requireValid(await hashApk(handle) === release.sha256);
              requireValid(stamp(await handle.stat()) === stamp(stat));
              checked = key;
            } finally { await handle.close(); }
          })();
          checking = { key, job };
        }
        const pending = checking;
        try { await pending.job; }
        finally { if (pending === checking) checking = undefined; }
      }
      return { release, file, stat, certificateSha256, abis, publishedAt };
    }
    return { snapshot };
  }
  const mainChannel = createChannel(exoHome);
  const liteChannel = preferLite ? createChannel(join(exoHome, "first-upgrade")) : null;
  async function resolveSnapshots() {
    let main = null, mainErr = null;
    try { main = await mainChannel.snapshot(); } catch (e) { mainErr = e; }
    let lite = null;
    if (liteChannel) {
      try {
        const candidate = await liteChannel.snapshot();
        const sameCertOrStandalone = !main || (
          candidate.certificateSha256 === main.certificateSha256
          && candidate.release.versionCode >= main.release.versionCode
          && candidate.release.size < main.release.size
        );
        if (sameCertOrStandalone) lite = candidate;
      } catch { /* lite channel optional; fall back cleanly to main channel */ }
    }
    if (lite || main) return { primary: lite || main, main, lite };
    throw mainErr || Object.assign(Error("电脑尚未发布更新。"), { code: "ENOENT" });
  }
  async function snapshot() {
    return (await resolveSnapshots()).primary;
  }
  async function run(input) {
    const checking = input?.action === "check";
    const fields = checking ? ["action"] : ["action", "sha256", "offset", "length"];
    if ((!checking && input?.action !== "chunk") || Object.keys(input).some(k => !fields.includes(k)))
      return error(400, "只支持检查版本和读取更新分块。");
    const { offset, length } = input;
    if (!checking && (!validHash(input.sha256) || !integer(offset) || offset < 0 ||
        !integer(length) || length <= 0 || length > 262144 || !integer(offset + length)))
      return error(400, "请核对下载位置和长度。");
    try {
      const { primary, main, lite } = await resolveSnapshots();
      if (checking) return { ok: true, ...primary.release };
      const chosen = [lite, main].find(c => c && c.release.sha256 === input.sha256);
      if (!chosen) return error(409, "已发布新版本，请重新检查。");
      const { release, file, stat } = chosen;
      if (offset >= release.size || offset + length > release.size) return error(416, "下载范围超过文件末尾。");
      const handle = await open(file, "r");
      try {
        requireValid(stamp(await handle.stat()) === stamp(stat));
        const bytes = Buffer.alloc(length);
        let filled = 0;
        while (filled < length) {
          const r = await handle.read(bytes, filled, length - filled, offset + filled);
          requireValid(r.bytesRead > 0);
          filled += r.bytesRead;
        }
        requireValid(stamp(await handle.stat()) === stamp(stat));
        return { ok: true, sha256: release.sha256, offset, dataB64: bytes.toString("base64") };
      } finally { await handle.close(); }
    } catch (e) {
      return e?.code === "ENOENT" ? error(404, "电脑尚未发布更新。") : error(409, "无法核实已发布版本，请重新检查。");
    }
  }
  return { run, snapshot };
}
