#!/usr/bin/env node
/**
 * Idempotent Windows Desktop & Start Menu shortcut installer (`apps/desktop/scripts/install-shortcuts.mjs`).
 *
 * Creates or updates 「外骨骼.lnk」 in Windows Desktop and Start Menu Programs without touching
 * any unrelated existing files. Supports `--dry-run`, `--json`, custom target/icon/directories,
 * and UTF-16LE `-EncodedCommand` PowerShell COM invocation so Chinese filenames never mojibake.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const DESKTOP_ROOT = resolve(SCRIPT_DIR, "..");
export const REPO_ROOT = resolve(DESKTOP_ROOT, "..", "..");
export const DEFAULT_SHORTCUT_NAME = "外骨骼";
export const DEFAULT_DESCRIPTION = "外骨骼本地 AI 协作工作台";

const INVALID_SHORTCUT_NAME_RE = /[<>:"/\\|?*\x00-\x1f]/;

export function parseCliArgs(argv = []) {
  const out = {
    dryRun: false,
    json: false,
    help: false,
    name: DEFAULT_SHORTCUT_NAME,
    target: "",
    args: "",
    icon: "",
    workingDir: "",
    desktopDir: "",
    startMenuDir: "",
    includeDesktop: true,
    includeStartMenu: true,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token) continue;
    if (token === "-h" || token === "--help") { out.help = true; continue; }
    if (token === "--dry-run") { out.dryRun = true; continue; }
    if (token === "--json") { out.json = true; continue; }
    if (token === "--no-desktop") { out.includeDesktop = false; continue; }
    if (token === "--no-start-menu") { out.includeStartMenu = false; continue; }
    if (!token.startsWith("--")) continue;

    const eq = token.indexOf("=");
    const key = eq >= 0 ? token.slice(2, eq) : token.slice(2);
    const val = eq >= 0 ? token.slice(eq + 1) : argv[++i];
    if (val === undefined) throw new Error(`参数 --${key} 缺少取值`);

    if (key === "name") out.name = val.trim();
    else if (key === "target") out.target = val.trim();
    else if (key === "args") out.args = val;
    else if (key === "icon") out.icon = val.trim();
    else if (key === "working-dir") out.workingDir = val.trim();
    else if (key === "desktop-dir") out.desktopDir = val.trim();
    else if (key === "start-menu-dir") out.startMenuDir = val.trim();
    else throw new Error(`不支持的参数：--${key}`);
  }

  return out;
}

function encodePowerShellScript(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}

function psSingleQuote(value) {
  return `'${String(value ?? "").replace(/'/g, "''")}'`;
}

function runWindowsPowerShell(script, timeoutMs = 15000) {
  const wrapped = [
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    String(script),
  ].join("\n");
  const encoded = encodePowerShellScript(wrapped);
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { encoding: "utf8", timeout: timeoutMs, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
}

export function resolveWindowsSpecialFolders(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const home = typeof opts.homeDir === "string" && opts.homeDir.trim() ? resolve(opts.homeDir.trim()) : homedir();
  const appData = (typeof env?.APPDATA === "string" && env.APPDATA.trim())
    ? env.APPDATA.trim()
    : join(home, "AppData", "Roaming");

  let desktopDir = join(home, "Desktop");
  let startMenuDir = join(appData, "Microsoft", "Windows", "Start Menu", "Programs");

  if (platform === "win32" && !opts.desktopDir && !opts.startMenuDir && opts.queryOsFolders !== false) {
    try {
      const ps = [
        "$out = @{",
        "  desktop = [Environment]::GetFolderPath('Desktop')",
        "  programs = [Environment]::GetFolderPath('Programs')",
        "}",
        "$out | ConvertTo-Json -Compress",
      ].join("\n");
      const raw = runWindowsPowerShell(ps, 6000).trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed?.desktop === "string" && parsed.desktop.trim()) desktopDir = parsed.desktop.trim();
        if (typeof parsed?.programs === "string" && parsed.programs.trim()) startMenuDir = parsed.programs.trim();
      }
    } catch {
      // Fallback to env-derived paths above
    }
  }

  if (typeof opts.desktopDir === "string" && opts.desktopDir.trim()) desktopDir = resolve(opts.desktopDir.trim());
  if (typeof opts.startMenuDir === "string" && opts.startMenuDir.trim()) startMenuDir = resolve(opts.startMenuDir.trim());

  return { desktopDir, startMenuDir };
}

export function resolveShortcutTarget(opts = {}) {
  const env = opts.env || process.env;
  const desktopRoot = resolve(opts.desktopRoot || DESKTOP_ROOT);
  const repoRoot = resolve(opts.repoRoot || REPO_ROOT);
  const explicitTarget = typeof opts.target === "string" ? opts.target.trim() : "";
  const explicitArgs = typeof opts.args === "string" ? opts.args : "";
  const explicitWorkingDir = typeof opts.workingDir === "string" && opts.workingDir.trim()
    ? resolve(opts.workingDir.trim())
    : "";

  if (explicitTarget) {
    const abs = resolve(explicitTarget);
    return {
      kind: "custom",
      targetPath: abs,
      arguments: explicitArgs,
      workingDirectory: explicitWorkingDir || dirname(abs),
      exists: existsSync(abs),
    };
  }

  const exeCandidates = [];
  if (typeof env?.EXOSKELETON_DESKTOP_EXE === "string" && env.EXOSKELETON_DESKTOP_EXE.trim()) {
    exeCandidates.push({ kind: "desktop-installed", path: resolve(env.EXOSKELETON_DESKTOP_EXE.trim()) });
  }
  if (typeof env?.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) {
    exeCandidates.push({
      kind: "desktop-installed",
      path: join(env.LOCALAPPDATA.trim(), "Programs", "外骨骼", "外骨骼.exe"),
    });
    exeCandidates.push({
      kind: "desktop-installed",
      path: join(env.LOCALAPPDATA.trim(), "Programs", "exoskeleton-desktop", "外骨骼.exe"),
    });
  }
  if (typeof env?.ProgramFiles === "string" && env.ProgramFiles.trim()) {
    exeCandidates.push({
      kind: "desktop-installed",
      path: join(env.ProgramFiles.trim(), "外骨骼", "外骨骼.exe"),
    });
  }
  exeCandidates.push({
    kind: "desktop-unpacked",
    path: join(desktopRoot, "dist", "win-unpacked", "外骨骼.exe"),
  });

  for (const cand of exeCandidates) {
    if (existsSync(cand.path)) {
      return {
        kind: cand.kind,
        targetPath: cand.path,
        arguments: explicitArgs,
        workingDirectory: explicitWorkingDir || dirname(cand.path),
        exists: true,
      };
    }
  }

  const electronExe = join(desktopRoot, "node_modules", "electron", "dist", "electron.exe");
  if (existsSync(electronExe)) {
    return {
      kind: "electron-dev",
      targetPath: electronExe,
      arguments: explicitArgs || `"${desktopRoot}"`,
      workingDirectory: explicitWorkingDir || desktopRoot,
      exists: true,
    };
  }

  const daemonServer = join(repoRoot, "daemon", "server.mjs");
  return {
    kind: "daemon-launcher",
    targetPath: process.execPath,
    arguments: explicitArgs || `"${daemonServer}"`,
    workingDirectory: explicitWorkingDir || repoRoot,
    exists: existsSync(process.execPath) && existsSync(daemonServer),
  };
}

export function resolveShortcutIcon(opts = {}, targetInfo = null) {
  const desktopRoot = resolve(opts.desktopRoot || DESKTOP_ROOT);
  if (typeof opts.icon === "string" && opts.icon.trim()) {
    const abs = resolve(opts.icon.trim());
    return existsSync(abs) ? `${abs},0` : abs;
  }
  const builtIco = join(desktopRoot, "build", "icon.ico");
  if (existsSync(builtIco)) {
    return `${builtIco},0`;
  }
  if (targetInfo?.targetPath && /\.exe$/i.test(targetInfo.targetPath)) {
    return `${targetInfo.targetPath},0`;
  }
  return "";
}

export function planShortcuts(opts = {}) {
  const name = typeof opts.name === "string" && opts.name.trim() ? opts.name.trim() : DEFAULT_SHORTCUT_NAME;
  if (INVALID_SHORTCUT_NAME_RE.test(name) || name === "." || name === "..") {
    throw new Error(`快捷方式名称包含非法字符：${name}`);
  }

  const folders = resolveWindowsSpecialFolders(opts);
  const target = resolveShortcutTarget(opts);
  const iconLocation = resolveShortcutIcon(opts, target);
  const description = typeof opts.description === "string" && opts.description.trim()
    ? opts.description.trim()
    : DEFAULT_DESCRIPTION;

  const entries = [];
  if (opts.includeDesktop !== false) {
    const lnkPath = join(folders.desktopDir, `${name}.lnk`);
    entries.push({
      slot: "desktop",
      directory: folders.desktopDir,
      shortcutPath: lnkPath,
      existed: existsSync(lnkPath),
      action: existsSync(lnkPath) ? "update" : "create",
      targetPath: target.targetPath,
      arguments: target.arguments,
      workingDirectory: target.workingDirectory,
      iconLocation,
      description,
    });
  }
  if (opts.includeStartMenu !== false) {
    const lnkPath = join(folders.startMenuDir, `${name}.lnk`);
    entries.push({
      slot: "start-menu",
      directory: folders.startMenuDir,
      shortcutPath: lnkPath,
      existed: existsSync(lnkPath),
      action: existsSync(lnkPath) ? "update" : "create",
      targetPath: target.targetPath,
      arguments: target.arguments,
      workingDirectory: target.workingDirectory,
      iconLocation,
      description,
    });
  }

  return {
    ok: true,
    name,
    platform: opts.platform || process.platform,
    dryRun: Boolean(opts.dryRun),
    target,
    iconLocation,
    entries,
  };
}

export function readShortcutInfo(shortcutPath) {
  if (process.platform !== "win32") {
    throw new Error("仅支持在 Windows 上回读 .lnk 快捷方式");
  }
  const abs = resolve(shortcutPath);
  if (!existsSync(abs)) return null;
  const ps = [
    "$ws = New-Object -ComObject WScript.Shell",
    `$sc = $ws.CreateShortcut(${psSingleQuote(abs)})`,
    "$res = @{",
    "  targetPath = [string]$sc.TargetPath",
    "  arguments = [string]$sc.Arguments",
    "  workingDirectory = [string]$sc.WorkingDirectory",
    "  iconLocation = [string]$sc.IconLocation",
    "  description = [string]$sc.Description",
    "}",
    "$res | ConvertTo-Json -Compress",
  ].join("\n");
  const raw = runWindowsPowerShell(ps, 10000).trim();
  return raw ? JSON.parse(raw) : null;
}

function createSingleWindowsShortcut(entry) {
  mkdirSync(entry.directory, { recursive: true });
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "$ws = New-Object -ComObject WScript.Shell",
    `$sc = $ws.CreateShortcut(${psSingleQuote(entry.shortcutPath)})`,
    `$sc.TargetPath = ${psSingleQuote(entry.targetPath)}`,
    `$sc.Arguments = ${psSingleQuote(entry.arguments || "")}`,
    `$sc.WorkingDirectory = ${psSingleQuote(entry.workingDirectory || "")}`,
    `$sc.Description = ${psSingleQuote(entry.description || DEFAULT_DESCRIPTION)}`,
    "$sc.WindowStyle = 1",
  ];
  if (entry.iconLocation) {
    lines.push(`$sc.IconLocation = ${psSingleQuote(entry.iconLocation)}`);
  }
  lines.push("$sc.Save()");
  runWindowsPowerShell(lines.join("\n"), 12000);
}

export function installShortcuts(opts = {}) {
  const plan = planShortcuts(opts);
  if (plan.dryRun) {
    return {
      ...plan,
      applied: false,
      results: plan.entries.map((e) => ({ ...e, status: "planned" })),
    };
  }

  if (plan.platform !== "win32") {
    throw new Error(`快捷方式安装脚本仅支持 Windows (.lnk)，当前平台：${plan.platform}`);
  }
  if (!plan.target.exists) {
    throw new Error(`目标程序不存在，拒绝写入无效快捷方式：${plan.target.targetPath}`);
  }

  const results = [];
  for (const entry of plan.entries) {
    const existedBefore = existsSync(entry.shortcutPath);
    createSingleWindowsShortcut(entry);
    results.push({
      ...entry,
      existed: existedBefore,
      status: existedBefore ? "updated" : "created",
    });
  }

  return {
    ...plan,
    applied: true,
    results,
  };
}

function printHelp() {
  console.log([
    "用法：node apps/desktop/scripts/install-shortcuts.mjs [选项]",
    "  --dry-run                仅预演计划，不写入任何快捷方式文件",
    "  --json                   以 JSON 格式输出计划或安装结果",
    "  --name <名称>            快捷方式名称，默认「外骨骼」（生成 外骨骼.lnk）",
    "  --target <路径>          显式指定目标程序（默认优先定位已安装或打包好的 外骨骼.exe）",
    "  --args <参数>            可选启动参数",
    "  --icon <路径>            可选图标文件（默认优先使用 apps/desktop/build/icon.ico）",
    "  --desktop-dir <目录>     自定义桌面目录（可用于测试隔离）",
    "  --start-menu-dir <目录>  自定义开始菜单程序目录（可用于测试隔离）",
    "  --no-desktop             跳过桌面快捷方式",
    "  --no-start-menu          跳过开始菜单快捷方式",
  ].join("\n"));
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  const a = resolve(process.argv[1]);
  const b = resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isDirectRun()) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.help) {
      printHelp();
      process.exit(0);
    }
    const result = installShortcuts(cli);
    if (cli.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const modeLabel = result.dryRun ? "预演（--dry-run，未写入文件）" : "已完成安装";
      console.log(`[install-shortcuts] ${modeLabel}：目标=${result.target.targetPath}（类型=${result.target.kind}）`);
      for (const item of result.results) {
        console.log(`  - [${item.slot}] ${item.status}: ${item.shortcutPath}`);
      }
      if (result.iconLocation) {
        console.log(`  - 图标：${result.iconLocation}`);
      }
    }
  } catch (err) {
    console.error(`[install-shortcuts] 失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
