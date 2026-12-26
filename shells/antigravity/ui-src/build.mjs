import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHELL_ROOT = path.resolve(SRC_DIR, "..");
const REPO_ROOT = path.resolve(SHELL_ROOT, "..", "..");
const ENTRY_JS = path.join(SRC_DIR, "bridge.js");
const OUT_BRIDGE_BUNDLE = path.join(SHELL_ROOT, "ui", "bridge.bundle.js");
const LEGACY_APP_HTML = path.join(SHELL_ROOT, "ui", "app.html");

const nodeModuleDirs = [
  path.join(SRC_DIR, "node_modules"),
  path.join(REPO_ROOT, "node_modules"),
].filter((dir) => fs.existsSync(dir));

function loadEsbuild() {
  for (const dir of nodeModuleDirs) {
    const candidate = path.join(dir, "esbuild");
    if (fs.existsSync(candidate)) {
      const req = createRequire(path.join(dir, "_anchor.js"));
      return req("esbuild");
    }
  }
  throw new Error("未找到 esbuild，请先在仓库根目录或 ui-src 目录执行 npm install。");
}

const esbuild = loadEsbuild();

const result = await esbuild.build({
  entryPoints: [ENTRY_JS],
  bundle: true,
  minify: true,
  charset: "utf8",
  format: "iife",
  target: ["es2020"],
  write: false,
  nodePaths: nodeModuleDirs,
});

const bridgeScriptCode = result.outputFiles[0].text;
const bridgeBytes = Buffer.byteLength(bridgeScriptCode, "utf8");
if (!bridgeScriptCode.trim() || bridgeBytes >= 2 * 1024 * 1024) {
  throw new Error(`bridge.bundle.js 体积异常（${bridgeBytes} bytes）`);
}

fs.mkdirSync(path.dirname(OUT_BRIDGE_BUNDLE), { recursive: true });
fs.writeFileSync(OUT_BRIDGE_BUNDLE, bridgeScriptCode, "utf8");
if (fs.existsSync(LEGACY_APP_HTML)) {
  fs.rmSync(LEGACY_APP_HTML, { force: true });
}
console.log(
  `Built ${OUT_BRIDGE_BUNDLE} (${(bridgeBytes / 1024).toFixed(1)} KB) — live thin-shell mode (static ui/app.html retired)`,
);
