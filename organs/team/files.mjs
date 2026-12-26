import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { extname, join, relative, resolve } from "node:path";
import { check, digest, same, text } from "./common.mjs";

const snapRoot = ".workbench/preview/project-team/";
const previewKinds = { ".html": "web", ".htm": "web", ".md": "markdown", ".markdown": "markdown", ".txt": "markdown" };
const reserved = /^(?:\.git|\.svn|\.hg|\.workbench|\.exoskeleton|\.ssh|\.aws|\.codex|\.env(?:\..*)?|\.npmrc|\.netrc|\.credentials|credentials\.json|id_rsa|id_ed25519|.*\.(?:key|pem|pfx))$/i;

function relativeName(raw) {
  const name = text(raw, "文件路径", 512).replaceAll("\\", "/");
  const parts = name.split("/");
  check(name === raw.replaceAll("\\", "/") && parts.every(p => p && p === p.trim() &&
    !/[\x00-\x1f<>:"|?*]|[. ]$/.test(p) && !reserved.test(p) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(p)), "文件必须是项目内的普通相对路径");
  return name;
}

async function hashFile(ws, path) {
  const full = resolve(ws, path);
  const info = await lstat(full).catch(() => null);
  check(info?.isFile() && info.size > 0 && info.nlink === 1 && same(await realpath(full), full) &&
    !relative(ws, full).startsWith(".."), "文件缺失、为空或经由链接 " + path);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(full)) hash.update(chunk);
  const after = await lstat(full);
  check(after.ino === info.ino && after.size === info.size && after.mtimeMs === info.mtimeMs, "读取期间文件发生变化 " + path);
  return hash.digest("hex");
}

export async function manifest(ws, files) {
  check(Array.isArray(files) && files.length > 0 && files.length <= 128, "需要 1 至 128 个实际交付文件");
  const entries = [];
  const seen = new Set();
  for (const item of files) {
    const path = relativeName(item);
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    check(!seen.has(key), "交付清单有重复路径 " + path);
    seen.add(key);
    entries.push([path, await hashFile(ws, path)]);
  }
  return { files: entries.map(([path]) => path), sha256: digest(JSON.stringify(entries)) };
}

export const stamp = (version, sha256) => "<!-- exo-files-v1 " + version + " " + sha256 + " -->";
export async function inspectDelivery(ws, meta, guide) {
  if (!meta.deliveryVersion) return { integrity: "not-submitted" };
  const expected = /(?:^|\n)<!-- exo-files-v1 ([A-Za-z0-9._-]+) ([0-9a-f]{64}) -->\s*$/.exec(guide || "");
  const basisRef = /(?:^|\n)<!-- exo-basis ([0-9a-f]{24}) -->\r?\n/.exec(guide || "")?.[1];
  try {
    const current = await manifest(ws, meta.deliverables);
    const matches = expected && expected[1] === meta.deliveryVersion && current.sha256 === expected[2];
    const attached = /(?:^|\n)<!-- exo-preview ([a-zA-Z0-9._-]{1,100}) ([a-f0-9]{64}) -->\r?\n/.exec(guide || "");
    return { integrity: !expected ? "unbound" : matches ? "matched" : "changed", sha256: current.sha256,
      ...(attached ? { previewRef: { versionId: attached[1], sha256: attached[2] } } : {}),
      basisRef, ...(expected ? { submittedSha256: expected[2] } : {}) };
  } catch (e) {
    return { integrity: "unavailable", reason: e.message };
  }
}

// A self-contained page or document stays readable when its source changes later.
// Only the core's reserved preview area is used. Do not traverse junctions or replace existing files.
export async function snapshot(ws, input, kind, attachment) {
  const supplied = attachment !== undefined;
  const name = relativeName(supplied ? attachment.name : input);
  const inferred = previewKinds[extname(name).toLowerCase()];
  check(inferred && (!kind || kind === inferred), "仅支持匹配的单文件 HTML、Markdown 和文本预览");
  if (supplied) check(!name.includes("/") && typeof attachment.utf8 === "string" &&
    attachment.utf8.trim() && !attachment.utf8.includes("\0") && Buffer.byteLength(attachment.utf8) <= 512 * 1024,
    "附件限 512 KiB 以内的 UTF-8 单文件，仅传文件名和内容。较大的页面请用项目内相对路径。");
  const sha256 = supplied ? digest(attachment.utf8) : await hashFile(ws, name);
  const sourceFile = supplied ? "attached/" + name : name;
  const filePath = snapRoot + sha256 + "/" + sourceFile;
  let dir = ws;
  for (const part of filePath.replace(/\\/g, "/").split("/").slice(0, -1)) {
    dir = join(dir, part);
    await mkdir(dir).catch(e => { if (e.code !== "EEXIST") throw e; });
    check((await lstat(dir)).isDirectory() && same(await realpath(dir), dir), "快照目录不能使用链接");
  }
  const target = join(ws, filePath);
  try {
    if (supplied) await writeFile(target, attachment.utf8, { flag: "wx", mode: 0o600 });
    else await copyFile(join(ws, name), target, constants.COPYFILE_EXCL);
  } catch (e) { if (e.code !== "EEXIST") throw e; }
  check(await hashFile(ws, filePath) === sha256, "快照内容不一致，拒绝登记");
  return { filePath, sha256, kind: inferred, sourceFile };
}

export async function inspectPreview(ws, version) {
  const { filePath } = version;
  try {
    if (filePath.startsWith(snapRoot)) {
      const [sha256, ...rest] = filePath.slice(snapRoot.length).split("/");
      check(/^[a-f0-9]{64}$/.test(sha256), "无效的快照路径");
      const sourceFile = relativeName(rest.join("/"));
      const actual = await hashFile(ws, snapRoot + sha256 + "/" + sourceFile);
      const current = await hashFile(ws, sourceFile).catch(() => null);
      return { ...version, sourceFile, sha256, integrity: actual === sha256 ? "matched" : "changed",
        sourceState: current === null ? "missing" : current === sha256 ? "same" : "changed" };
    }
    return { ...version, integrity: "unbound", sha256: await hashFile(ws, relativeName(filePath)) };
  } catch (e) {
    return { versionId: version.versionId, label: version.label, integrity: "unavailable", reason: e.message };
  }
}

// Commit a compact, independent reference to the same project timeline. A change
// to the mutable usage guide cannot replace the digest of an earlier delivery.
const receiptType = "exo.project-delivery.v1";
export function recordDelivery(api, t, info) {
  const m = t.meta;
  const data = { protocol: receiptType, ticketId: t.ticketId, createdAt: m.createdAt,
    deliveryVersion: m.deliveryVersion, deliveredAt: m.deliveredAt, deliveredBy: m.deliveredBy,
    ...(info.previewRef ? { previewRef: info.previewRef } : {}),
    basisRef: info.basisRef, sha256: info.sha256, guideSha256: digest(t.usageGuideMd) };
  api.timeline.append({ actor: api.actor, kind: "ticket", topic: t.ticketId,
    summary: "保存 " + t.ticketId + " " + m.deliveryVersion + " 的交付文件和方向校验记录", data });
  check(verifyRecord(api,t,info).integrity === "matched","交付原件已写，校验记录未确认，请先回读");
}

export function verifyRecord(api, t, info) {
  const records = api.timeline.readAll().filter(e => e.data?.protocol === receiptType && e.topic === t.ticketId &&
    e.data.createdAt === t.meta.createdAt).map(e => ({ id: e.id, ...e.data }));
  const m = t.meta;
  const current = records.find(e => e.deliveryVersion === m.deliveryVersion && e.deliveredAt === m.deliveredAt);
  if (info.integrity === "matched") {
    if (!current) info.integrity = "unbound";
    else if (current.sha256 !== info.sha256 || current.basisRef !== info.basisRef ||
      current.guideSha256 !== digest(t.usageGuideMd) || current.deliveredBy !== m.deliveredBy)
      info.integrity = "changed";
  }
  return { ...info, deliveryHistory: records };
}
