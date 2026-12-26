/** The sender may choose a published build by digest. Only the release service supplies its metadata. */
import { createMobileUpdate, minVersionCode, maxApkBytes, packageName } from "./mobile-update.mjs";

const keys = ["packageName", "versionCode", "versionName", "size", "sha256"];
export const isApkDigest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export function releaseCard(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) return null;
  const { packageName: pkg, versionCode, versionName, size, sha256 } = value;
  if (pkg !== packageName || !Number.isSafeInteger(versionCode) || versionCode < minVersionCode || versionCode > 2100000000 ||
      typeof versionName !== "string" || !/^[0-9][A-Za-z0-9.+_-]{0,62}$/.test(versionName) ||
      !Number.isSafeInteger(size) || size <= 0 || size > maxApkBytes || !isApkDigest(sha256)) return null;
  // Stable order is part of the queued report's content hash.
  return { packageName, versionCode, versionName, size, sha256 };
}

export function createOfferReader(exoHome) {
  const channel = createMobileUpdate({ exoHome });
  return async function currentOffer() {
    try {
      const { ok, packageName, versionCode, versionName, size, sha256 } = await channel.run({ action: "check" });
      return ok === true ? releaseCard({ packageName, versionCode, versionName, size, sha256 }) : null;
    } catch { return null; }
  };
}

// Older clients keep the human-readable instructions even when they ignore the card.
export function withUpgradeNote(text, update) {
  if (typeof text !== "string" || !text.trim() || text.includes("\0")) return null;
  const line = "ShellMind " + update.versionName + "（版本号 " + update.versionCode + "，" +
    (update.size / 1048576).toFixed(1) + " MiB，摘要前 12 位 " + update.sha256.slice(0, 12) +
    "）。点下方更新卡下载。旧版可点“检查更新”，请先核对版本。若已换版，请查看最新汇报。安装需在手机确认。";
  const content = text + "\n\n" + line;
  return content.length <= 6000 ? content : null;
}
