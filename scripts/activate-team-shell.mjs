#!/usr/bin/env node
// Upgrade the three reviewed runtime files of an existing Antigravity shell.
// Never edit host permissions, registration, active chats or plugin settings.
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, realpath, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { openClient } from "../shells/codex/client.mjs";
import { manifest } from "../organs/team/files.mjs";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const prefix = "shells/antigravity/";
const target = join(homedir(), ".gemini", "config", "plugins", "exoskeleton-shell");
const files = ["server/mcp-server.mjs", "hooks/exo-hook.mjs", "skills/exoskeleton/SKILL.md"];
const sha = data => createHash("sha256").update(data).digest("hex");
function check(ok, message) { if (!ok) throw Error(message); }
async function ordinary(p, directory = false) {
  const st = await lstat(p);
  check((directory ? st.isDirectory() : st.isFile() && st.nlink === 1) &&
    !relative(await realpath(p), p), "只能使用普通文件和真实目录");
}
async function hash(p) {
  await ordinary(p);
  return sha(await readFile(p));
}
async function fingerprint(root) {
  await ordinary(root, true);
  const hashes = {};
  for (const name of files) hashes[name] = await hash(join(root, name));
  return { hashes, digest: sha(JSON.stringify(hashes)) };
}
async function approved(id) {
  const c = await openClient();
  try {
    const r = await c.invoke("exo_organ", { op: "call", organId: "project-team",
      action: "resume", workspaceDir: repo, args: { ticketId: id } });
    const t = r.ticket;
    check(t?.ticketId === id && t.meta?.deliveredBy === "antigravity" && t.meta?.executionMode === "participants",
      "请使用本项目反重力参与者交付的工单");
    check(t.currentPass === true && t.integrity === "matched" && t.directionCurrent === true &&
      t.meta.lastVerification?.testedVersion === t.meta.deliveryVersion && t.meta.lastVerification?.actor !== "antigravity",
      "尚无本轮独立通过的同版成品，旧版结论不可复用");
    check(files.every(name => t.meta.deliverables.includes(prefix + name)) &&
      t.sha256 === (await manifest(repo, t.meta.deliverables)).sha256, "三项文件须在同一验收清单内且内容匹配");
    return { ticket: id, version: t.meta.deliveryVersion, delivery: t.sha256, verification: t.meta.lastVerification.id };
  } finally { await c.close(); }
}
async function replace(from, to, before, after) {
  const tmp = to + "." + randomUUID() + ".new";
  await copyFile(from, tmp, constants.COPYFILE_EXCL);
  try {
    check(await hash(tmp) === after && await hash(to) === before, "写入前发现文件变化，停止替换");
    await rename(tmp, to);
  } finally { await unlink(tmp).catch(() => {}); }
}
async function main([id, mode, expected, reviewed, backup, ...rest]) {
  check(/^T-\d{4,}$/.test(id) && (mode === undefined || (mode === "--apply" && backup && !rest.length)),
    "用法见 docs/design/codex-shell/update.md。默认只读，需指定工单号。");
  const src = join(repo, prefix);
  await ordinary(target, true);
  check(await hash(join(target, "plugin.json")) === await hash(join(src, "plugin.json")) &&
    JSON.parse(await readFile(join(src, "plugin.json"), "utf8")).name === "exoskeleton-shell", "已安装的插件清单与本地开发树不同");
  const built = await fingerprint(src), prior = await fingerprint(target);
  const receipt = await approved(id);
  check((await fingerprint(src)).digest === built.digest, "验收后源文件已变化");
  const plan = { ...receipt, installed: prior.digest, source: built.digest };
  if (built.digest === prior.digest) return { ...plan, state: "current" };
  if (!mode) return { ...plan, state: "ready" };
  check(expected === prior.digest && reviewed === receipt.delivery, "安装基线或交付版已变化，需重读原件");
  const p = resolve(backup), rel = relative(target, p);
  check(isAbsolute(backup) && !/^[\\/]{2}/.test(backup) && (isAbsolute(rel) || rel.startsWith(".." + sep)),
    "备份必须在插件目录外的本机绝对路径");
  await ordinary(dirname(p), true);
  await mkdir(p, { mode: 0o700 });
  for (const f of files) {
    const b = join(p, f);
    await mkdir(dirname(b), { recursive: true, mode: 0o700 });
    await copyFile(join(target, f), b, constants.COPYFILE_EXCL);
  }
  check((await fingerprint(p)).digest === expected && (await approved(id)).delivery === reviewed, "备份或验收已变化");
  const done = [];
  try {
    for (const f of files) {
      if (prior.hashes[f] === built.hashes[f]) continue;
      await replace(join(src, f), join(target, f), prior.hashes[f], built.hashes[f]);
      done.push(f);
    }
    check((await fingerprint(target)).digest === built.digest, "安装文件未全部匹配");
  } catch (error) {
    const pending = [];
    for (const f of done.reverse()) {
      try { await replace(join(p, f), join(target, f), built.hashes[f], prior.hashes[f]); }
      catch { pending.push(f); }
    }
    throw Error(error.message + (pending.length ? "。请核对备份和文件 " + pending.join(", ") : "。已撤回本次替换"));
  }
  return { ...plan, installed: built.digest, state: "updated", changed: done };
}
try { console.log(JSON.stringify(await main(process.argv.slice(2)))); }
catch (error) { console.error(error.message); process.exitCode = 1; }
