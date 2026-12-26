// Only surface raster images explicitly named by a received mobile note.
// The client receives an index, never an arbitrary local file read primitive.
import { closeSync, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function key(path) {
  const full = resolve(path);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function parseImages(note, exoHome) {
  if (note?.targetSessionId) return [];
  const block = String(note?.message || "").split("[手机附件]\n")[1];
  if (!block) return [];
  const folder = join(exoHome, "tape", "mobile-attachments");
  const entries = [];
  for (const line of block.split(/\r?\n/).slice(0, 4)) {
    const match = /^- (.+?) \(image\/(png|jpeg|jpg|webp), (\d+) bytes\): (.+)$/i.exec(line);
    if (!match || key(dirname(match[4])) !== key(folder)) continue;
    const name = basename(match[1].replaceAll("\\", "/"));
    const file = basename(match[4]);
    if (!/^[^<>:"/\\|?*]+-[1-4]\.(png|jpe?g|webp)$/i.test(file)) continue;
    entries.push({ index: entries.length, name, file, bytes: Number(match[3]) });
  }
  return entries;
}

export function listedImages(note, exoHome) {
  return parseImages(note, exoHome).map(({ name, index }) => ({ name, index }));
}

function rasterMime(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return "";
}

export function readHandoffImage(notes, exoHome, body) {
  const missing = { ok: false, status: 404, error: "未找到这份便笺里的图片，请核对项目或原件。" };
  if (typeof body?.workspaceDir !== "string" || !body.workspaceDir.trim() || !Number.isInteger(body.index)) return missing;
  const note = notes.find((n) => n.noteId === body.noteId && n.targetWorkspaceDir && key(n.targetWorkspaceDir) === key(body.workspaceDir));
  if (!note) return missing;
  const item = parseImages(note, exoHome)[body.index];
  if (!item || !(item.bytes > 0 && item.bytes <= 512 * 1024)) return missing;
  let fd;
  try {
    const folder = join(realpathSync(exoHome), "tape", "mobile-attachments");
    if (key(realpathSync(folder)) !== key(folder)) return missing;
    const target = join(folder, item.file);
    if (key(realpathSync(target)) !== key(target) || key(dirname(target)) !== key(folder)) return missing;
    fd = openSync(target, "r");
    const info = fstatSync(fd);
    if (!info.isFile() || info.size !== item.bytes) return missing;
    const data = readFileSync(fd);
    const mime = rasterMime(data);
    if (!mime || data.length !== item.bytes) return missing;
    return { ok: true, name: item.name, mime, data: data.toString("base64") };
  } catch {
    return missing;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
