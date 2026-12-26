// Add only the request receiver to an existing, matching local plugin.
// Does not enable a plugin, change host permissions, create a chat or send a request.
import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, dirname, relative } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "shells", "antigravity");
const target = join(homedir(), ".gemini", "config", "plugins", "exoskeleton-shell");
const same = (a, b) => readFileSync(a).equals(readFileSync(b));
const checkDir = path => {
  if (!lstatSync(path).isDirectory() || relative(realpathSync(path), path)) throw Error("不是插件自身的普通目录");
};
checkDir(target);
const manifest = JSON.parse(readFileSync(join(target, "plugin.json"), "utf8").replace(/^\uFEFF/, ""));
if (manifest.name !== "exoskeleton-shell" || !same(join(root, "plugin.json"), join(target, "plugin.json")))
  throw Error("请先核对已安装插件版本。");
const parts = ["sidecars", "project-inbox"];
const src = join(root, ...parts);
const dst = join(target, ...parts);
const files = ["receiver.mjs", "sidecar.json"];
const previous = new Map(files.map((file, i) => [file, process.argv[2 + i]]));
const known = p => createHash("sha256").update(readFileSync(p)).digest("hex") === previous.get(p.slice(dst.length + 1))?.toLowerCase();
for (const file of files) {
  const path = join(dst, file);
  if (existsSync(path) && (!lstatSync(path).isFile() || (!same(join(src, file), path) && !known(path))))
    throw Error("检测到不同的收件组件，已保留原文件。");
}
let dir = target;
for (const part of parts) {
  dir = join(dir, part);
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
  checkDir(dir);
}
for (const file of files) {
  const path = join(dst, file);
  if (!existsSync(path)) copyFileSync(join(src, file), path, constants.COPYFILE_EXCL);
  else if (!same(join(src, file), path)) {
    const staged = path + "." + randomUUID() + ".new";
    copyFileSync(join(src, file), staged, constants.COPYFILE_EXCL);
    if (!known(path)) throw Error("文件被更新，保留当前内容。");
    renameSync(staged, path);
  }
  if (!same(join(src, file), path)) throw Error("收件组件写入后不一致。");
}
console.log(JSON.stringify({ files, installed: true, enabledByInstaller: false, deliveryAttempted: false }));
