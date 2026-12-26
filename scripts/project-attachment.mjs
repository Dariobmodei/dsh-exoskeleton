// Local client only. The core has no API that reads arbitrary external paths.
// A caller can explicitly attach one self-contained UTF-8 work product.
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";

const valid = (ok, message) => { if (!ok) throw Error(message); };
export async function fromSelection(action, args) {
  const p = action === "submit" ? args.preview : action === "preview" ? args : undefined;
  if (!p || !Object.hasOwn(p, "sourcePath")) return;
  const source = p.sourcePath;
  valid(!p.attachment && !p.filePath && (!p.op || p.op === "register"), "请只选择一个待附文件，不要指定切换或批准");
  valid(typeof source === "string" && source.trim() === source && isAbsolute(source) && !/^[\\/]{2}/.test(source) &&
    (process.platform !== "win32" || /^[a-z]:[\\/][^:]+$/i.test(source)) &&
    !source.split(/[\\/]/).some(s => /^(?:\.\.|\.git|\.ssh|\.codex|\.exoskeleton|\.workbench|\.aws)$/i.test(s)) &&
    /\.(?:html?|md|markdown|txt)$/i.test(source), "请明确选择本机一个可分享的普通 HTML、Markdown 或文本文件");
  const path = resolve(source);
  const info = await lstat(path);
  valid(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= 512 * 1024 &&
    !relative(await realpath(path), path), "附件须为独立普通文件，限 512 KiB。较大文件请用项目内 filePath。");
  const raw = await readFile(path);
  const after = await lstat(path);
  valid(raw.byteLength === info.size && after.ino === info.ino && after.mtimeMs === info.mtimeMs &&
    after.isFile() && after.nlink === 1 && !relative(await realpath(path), path), "文件在读取时变化，未发送");
  p.attachment = { name: basename(path), utf8: new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(raw) };
  delete p.sourcePath;
}
