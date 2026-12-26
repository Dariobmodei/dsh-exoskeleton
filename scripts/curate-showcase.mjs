/**
 * 离线检查示范资料。默认只读。
 * node scripts/curate-showcase.mjs [--workspace <dir>] [--dry-run]
 * Git 项目仅读取 HEAD。加 --output <项目外新目录> 可写出供人工复核的副本。
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const WORKSPACE_PLACEHOLDER = "<workspace>";
export const HOME_PLACEHOLDER = "~";
export const SHOWCASE_GITIGNORE = ".workbench/\n";

/** 匹配 `C:\Users\<name>` / `C:/Users/<name>` / `/Users/<name>` / `/home/<name>`，兼容 JSON 双反斜杠转义。 */
const WINDOWS_HOME_PREFIX = /[A-Za-z]:(?:\\{1,2}|\/{1,2})Users(?:\\{1,2}|\/{1,2})[^\\/\s"'<>]+/gi;
const WINDOWS_HOME_BARE = /[A-Za-z]:(?:\\{1,2}|\/{1,2})Users(?![\\/\w])/gi;
const ENCODED_HOME_PREFIX = /(?:[A-Z](?::|%3A))?(?:%5C|%2F)+(?:Users|home)(?:%5C|%2F)+(?:(?!%5C|%2F)[^\\/\s"'<>?&#])+/gi;
const POSIX_HOME_PREFIX = /\/(?:Users|home)(?:\/{1,2})[^\\/\s"'<>]+/gi;
const LOCAL_DRIVE = /(?<![a-z0-9])(?:[a-z]:[\\/]+)(?:[^\\/:*?"<>|\r\n，。；]{1,200}[\\/]+)+/gi;
const LOCAL_ORIGIN = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(?![a-z0-9.-])/gi;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 同时处理原生、正斜杠、JSON 转义和网址编码的路径。
 * 长的先替换，避免转义形式被当成两条单反斜杠路径而拼出半个占位符。
 */
function pathVariants(absolutePath) {
  const native = String(absolutePath ?? "");
  if (!native) return [];
  const posix = native.replaceAll("\\", "/");
  const escaped = native.replaceAll("\\", "\\\\");
  const escapedPosix = posix.replaceAll("\\", "\\\\");
  return Array.from(new Set([escaped, escapedPosix, native, posix, encodeURIComponent(native), encodeURIComponent(posix), encodeURI(posix)]))
    .filter((variant) => variant.length > 3)
    .sort((left, right) => right.length - left.length);
}

export function buildSanitizerContext(workspaceDir, homeDir = homedir()) {
  const workspace = String(workspaceDir ?? "").trim();
  const home = String(homeDir ?? "").trim();
  return {
    workspaceDir: workspace,
    homeDir: home,
    workspaceVariants: pathVariants(workspace),
    homeVariants: pathVariants(home),
  };
}

/**
 * 单段文本脱敏：先替换当前工作区路径（最长、最具体），再替换主目录，最后兜住
 * 任意 `C:\Users\<name>` / `/Users/<name>` / `/home/<name>` 形态。
 * 只做字符串替换，不解析外层格式——因此对 .md 与 .json 一视同仁。
 */
export function sanitizeShowcaseText(text, context) {
  let output = String(text ?? "");
  let replacements = 0;

  const substitute = (needle, placeholder) => {
    if (!needle) return;
    const pattern = new RegExp(escapeRegExp(needle), "gi");
    output = output.replace(pattern, () => {
      replacements += 1;
      return placeholder;
    });
  };

  for (const variant of context?.workspaceVariants ?? []) substitute(variant, WORKSPACE_PLACEHOLDER);
  for (const variant of context?.homeVariants ?? []) substitute(variant, HOME_PLACEHOLDER);
  for (const pattern of [ENCODED_HOME_PREFIX, WINDOWS_HOME_PREFIX, WINDOWS_HOME_BARE, POSIX_HOME_PREFIX]) {
    output = output.replace(pattern, () => {
      replacements += 1;
      return HOME_PLACEHOLDER;
    });
  }
  for (const [pattern, replacement] of [[LOCAL_DRIVE, "<local-directory>/"], [LOCAL_ORIGIN, "<local-origin>"]]) {
    output = output.replace(pattern, () => { replacements++; return replacement; });
  }

  return { text: output, replacements };
}

function ordinary(path, directory = false) {
  try {
    const stat = lstatSync(path);
    return directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
  } catch { return false; }
}

// Only copy registered local text previews and known ticket documents. Evidence,
// screenshots, transient drafts and arbitrary files near them are not examples.
export function listShowcaseFiles(workbenchDir) {
  if (!ordinary(workbenchDir, true)) return [];
  const targets = [];
  const add = path => { if (ordinary(path)) targets.push(path); };
  add(join(workbenchDir, "blueprint.json"));
  const previews = join(workbenchDir, "preview");
  const versions = join(previews, "versions.json");
  if (ordinary(previews, true) && ordinary(versions)) {
    add(versions);
    let list;
    try { list = JSON.parse(readFileSync(versions, "utf8")).versions; } catch { /* reported by the scan */ }
    for (const v of Array.isArray(list) ? list : []) {
      const name = String(v?.filePath || "").replaceAll("\\", "/");
      const file = /^\.workbench\/preview\/([^/:*?"<>|\x00-\x1f]+\.(?:html?|md|txt))$/i.exec(name)?.[1];
      if (file) add(join(previews, file));
    }
  }
  const tickets = join(workbenchDir, "tickets");
  const done = join(tickets, "done");
  if (ordinary(tickets, true) && ordinary(done, true)) {
    for (const id of readdirSync(done).sort()) {
      const folder = join(done, id);
      if (!/^T-\d+$/.test(id) || !ordinary(folder, true)) continue;
      for (const file of ["meta.json", "qa-evidence.md", "review.md", "ticket.md", "usage-guide.md"]) {
        add(join(folder, file));
      }
    }
  }
  return [...new Set(targets)];
}

function within(root, dest) {
  const path = relative(root, dest);
  return !path || (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep));
}

// A tracked blueprint or version table may already contain live edits. Read
// immutable blob IDs from one commit, never the worktree or staged contents.
function committedFiles(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const git = args => execFileSync("git", ["--no-optional-locks", ...args], {
    cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
  });
  const top = realpathSync(git(["rev-parse", "--show-toplevel"]).toString().trim());
  if (relative(top, root)) throw Error("请选择仓库根目录");
  const tree = git(["ls-tree", "-rz", "HEAD", "--", ".workbench"]).toString();
  const files = new Map();
  for (const row of tree.split("\0")) {
    const match = /^100(?:644|755) blob ([\da-f]{40,64})\t(.+)$/.exec(row);
    if (!match) continue;
    const [, oid, name] = match;
    if (!/^\.workbench\/(?:blueprint\.json|preview\/(?:versions\.json|[^\\/:*?"<>|\x00-\x1f]+\.(?:html?|md|txt))|tickets\/done\/T-\d+\/(?:meta\.json|(?:qa-evidence|review|ticket|usage-guide)\.md))$/.test(name)) continue;
    files.set(name, () => git(["cat-file", "blob", oid]));
  }
  const readVersions = files.get(".workbench/preview/versions.json");
  const versions = readVersions ? JSON.parse(readVersions().toString()).versions : [];
  const linked = new Set((Array.isArray(versions) ? versions : []).map(v => String(v?.filePath || "").replaceAll("\\", "/")));
  for (const key of files.keys()) {
    if (key.startsWith(".workbench/preview/") && !key.endsWith("/versions.json") && !linked.has(key)) files.delete(key);
  }
  return files;
}

export function curateWorkbenchShowcase(workspaceDir, options = {}) {
  const root = realpathSync(resolve(workspaceDir || process.cwd()));
  const workbenchDir = join(root, ".workbench");
  const context = buildSanitizerContext(root, options.homeDir ?? homedir());
  const dryRun = !!options.dryRun || !options.outputDir;
  const outputDir = dryRun ? undefined : resolve(options.outputDir);
  if (outputDir) {
    // Refuse existing output and redirected parents. The parent must exist.
    if (existsSync(outputDir) || !ordinary(dirname(outputDir), true) ||
        within(root, outputDir) || within(root, realpathSync(dirname(outputDir)))) {
      throw Error("请在项目外选择一个尚不存在的目录，并确认上级目录已存在。");
    }
  }
  const summary = {
    workspaceDir: root, workbenchDir, outputDir, gitignoreChanged: false, filesScanned: 0,
    filesChanged: 0, filesCopied: 0, replacements: 0, changedFiles: [], blockedFiles: [], dryRun,
  };
  const committed = existsSync(join(root, ".git"));
  summary.source = committed ? "HEAD" : "standalone";
  const files = committed ? committedFiles(root) : new Map(listShowcaseFiles(workbenchDir)
    .map(path => [relative(root, path).replaceAll("\\", "/"), () => readFileSync(path)]));
  const copies = [];
  for (const [name, read] of files) {
    summary.filesScanned++;
    try {
      const source = new TextDecoder("utf-8", { fatal: true }).decode(read());
      const { text, replacements } = sanitizeShowcaseText(source, context);
      if (name.toLowerCase().endsWith(".json")) {
        JSON.parse(source);
        JSON.parse(text);
      }
      if (text !== source) {
        summary.filesChanged++;
        summary.replacements += replacements;
        summary.changedFiles.push(name);
      }
      if (outputDir) copies.push({ name, text });
    } catch {
      summary.blockedFiles.push(name);
    }
  }
  if (!outputDir || summary.blockedFiles.length) return summary;
  mkdirSync(outputDir);
  writeFileSync(join(outputDir, ".gitignore"), SHOWCASE_GITIGNORE, { flag: "wx" });
  for (const { name, text } of copies) {
    const path = join(outputDir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { flag: "wx" });
    summary.filesCopied++;
  }
  return summary;
}

export function formatCurationReport(summary) {
  const lines = [
    summary.source === "HEAD" ? "来源为 Git 最近提交，未读取现场修改和暂存项。" : "来源为独立示范目录。",
    "已检查 " + summary.filesScanned + " 份示范资料，其中 " + summary.filesChanged +
      " 份需替换本地路径，共 " + summary.replacements + " 处。",
    "原件、现有忽略规则和 Git 记录保持不变。",
  ];
  if (summary.blockedFiles.length) lines.push(summary.blockedFiles.length + " 份资料不可读取或格式不符，未写出副本。");
  else if (summary.dryRun) lines.push("只读检查。另加 --output 和项目外新目录可导出候审副本。");
  else lines.push("已生成 " + summary.filesCopied + " 份候审副本。发布前请核对正文、版本清单和附件是否适合公开。");
  return lines.join("\n");
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalize = (path) => resolve(path).replaceAll("\\", "/").toLowerCase();
  try {
    return normalize(entry) === normalize(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const argv = process.argv.slice(2);
  try {
    const options = {};
    let workspace;
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i];
      if (flag === "--dry-run") options.dryRun = true;
      else if ((flag === "--workspace" || flag === "--output") && argv[i + 1] && !argv[i + 1].startsWith("--")) {
        if (flag === "--workspace") workspace = argv[++i];
        else options.outputDir = argv[++i];
      } else throw Error("无效选项");
    }
    const summary = curateWorkbenchShowcase(workspace || process.cwd(), options);
    console.log(formatCurationReport(summary));
    if (summary.blockedFiles.length > 0) process.exitCode = 1;
  } catch {
    console.error("检查未完成。请核对 --workspace、项目外新目录 --output 和读写权限。");
    process.exitCode = 1;
  }
}
