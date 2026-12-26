// https://learn.chatgpt.com/docs/reference/commands#deep-links
// The desktop app accepts path and prompt. It does not send the draft.
import { realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const NEXT = "打开草稿后，请核对当前账号、工作区和模型，选中 Persistent（∞），检查内容后发送。";
const LIMIT = 2000; // Conservative shortcut budget, in encoded ASCII characters.
const invalid = value => typeof value !== "string" || !value.trim()
  || !value.isWellFormed() || /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value);

function localDirectory(input) {
  const local = path => isAbsolute(path) && !/^[\\/]{2}/u.test(path)
    && (process.platform !== "win32" || /^[a-z]:[\\/]/iu.test(path));
  if (invalid(input) || input.length > LIMIT || !local(input)) {
    throw new Error("请指定有效的本机工作区绝对路径。");
  }
  let dir;
  try {
    dir = realpathSync.native(input);
    if (!local(dir) || invalid(dir) || !statSync(dir).isDirectory()) throw new Error();
  } catch {
    throw new Error("请检查本机工作区是否存在且可访问。");
  }
  return dir;
}

/** The returned URL contains plaintext after decoding. Never put it in logs. */
export function createDraftLink({ workspaceDir, prompt, fileName } = {}) {
  if (invalid(prompt) || prompt.length > LIMIT) {
    throw new Error("请用简短、单行的交接提示，避免包含私密资料。");
  }
  const dir = localDirectory(workspaceDir);
  const url = "codex://threads/new?path=" + encodeURIComponent(dir) + "&prompt=" + encodeURIComponent(prompt);
  if (url.length > LIMIT) throw new Error("草稿链接太长，请改为引用工作区内的交接文档。");

  if (fileName !== undefined) {
    if (typeof fileName !== "string" || !/^[\p{L}\p{Nd}_-]{1,80}\.url$/iu.test(fileName)
        || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\./iu.test(fileName)) {
      throw new Error("请使用简短的 .url 文件名，限文字、数字、短横线和下划线。");
    }
    try {
      writeFileSync(join(dir, fileName), "[InternetShortcut]\r\nURL=" + url + "\r\n", {
        encoding: "ascii", flag: "wx", mode: 0o600,
      });
    } catch (error) {
      throw new Error(error.code === "EEXIST" ? "文件已存在，未覆盖。" : "无法在工作区新建草稿快捷方式。");
    }
  }
  return { state: "draft", ready: false, saved: fileName !== undefined, next: NEXT, url };
}

// Read the prompt from stdin to keep its contents out of the command line.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv.length !== 4 || process.stdin.isTTY) {
      throw new Error("用法：将一行 UTF-8 提示通过管道传给 node draft-link.mjs <工作区绝对路径> <文件名.url>。");
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      if ((size += chunk.length) > LIMIT + 2) throw new Error("输入太长，请改为简短的交接提示。");
      chunks.push(chunk);
    }
    const line = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const [, , workspaceDir, fileName] = process.argv;
    const { state, ready, saved, next } = createDraftLink({ workspaceDir, fileName, prompt: line.replace(/\r?\n$/u, "") });
    console.log(JSON.stringify({ state, ready, saved, next }));
  } catch (error) {
    console.error(error.code === "ERR_ENCODING_INVALID_ENCODED_DATA" ? "请输入 UTF-8 文本。" : error.message);
    process.exitCode = 1;
  }
}
