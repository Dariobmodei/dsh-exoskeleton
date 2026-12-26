#!/usr/bin/env node
/**
 * 桌面外骨骼唯一可执行设计规范真源与多视口真屏验收门禁脚本 (`scripts/verify-ui-design-gate.mjs`).
 *
 * 单一真值架构：
 *   - 导出 `UI_DESIGN_RULES` 与 `formatRulesForBlueprint()`，供直接同步写入外骨骼本项目蓝图展示与批注；
 *   - 零外部依赖（纯 Node 24 原生 WebSocket + 本机 Edge/Chrome Headless CDP），驱动 6 组真实视口截屏与
 *     6 项硬性 DOM 几何/文案门禁断言，输出结构化 JSON 报告与清晰通过/失败明细。
 *
 * 用法：
 *   node scripts/verify-ui-design-gate.mjs --url http://127.0.0.1:18956/ --out qa-artifacts/ui-design-gate
 *   node scripts/verify-ui-design-gate.mjs --url http://127.0.0.1:18956/ --out <dir> --no-fail
 *   node scripts/verify-ui-design-gate.mjs --dump-rules
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");

// ============================================================================
// 1. 唯一可执行设计规范真源（供门禁断言与外骨骼蓝图双向复用）
// ============================================================================

export const UI_DESIGN_RULES = Object.freeze({
  version: "1.0.0",
  product: "桌面外骨骼",
  positioning: Object.freeze({
    role: "挂在各家原 AI 软件旁边的共享可视化工作台，绝不做成取代原 AI 软件的聊天大框。",
    singleSourceOfTruth: "一份真值，其他全是现算投影；前端如实呈现经核实的状态，不伪造在线绿灯。",
    dedupWithoutDowngrade: "去重不减权：眼前干净台面与顶栏「全部功能」抽屉物理分离，不喊 AI 随时自主调用全部功能。",
  }),
  frameInvariants: Object.freeze({
    topbar: Object.freeze({
      targetHeightPx: 44,
      minHeightPx: 40,
      maxHeightPx: 48,
      singleRow: true,
      allowWrap: false,
      narrowSkeleton: Object.freeze(["外骨骼", "搜索", "全部功能"]),
    }),
    windowControls: Object.freeze({
      count: 4,
      labels: Object.freeze(["收起", "最小化", "最大化", "关闭"]),
      anchor: "top-right",
      maxRightInsetPx: 16,
      maxTopInsetPx: 12,
      hideInEmbeddedSidecar: true,
    }),
    sidebar: Object.freeze({
      exclusiveGlobalNav: true,
      defaultWidthPx: 232,
      minWidthPx: 188,
      maxWidthPx: 340,
      railWidthPx: 52,
      narrowAutoCollapseMaxViewportPx: 640,
      primaryNavItems: Object.freeze([
        "全部项目",
        "群聊",
        "我的项目",
        "已连接 AI 与设备",
        "本机软件",
        "设置",
      ]),
    }),
  }),
  workspaceStage: Object.freeze({
    activeModules: Object.freeze([
      "方案",
      "预览",
      "方案对比",
      "群聊",
      "历史版本",
      "本机软件",
      "ChemSmith 等已装扩展",
    ]),
    features: Object.freeze([
      "单屏聚焦与左右自由分屏",
      "鼠标拖宽分隔线",
      "模块置顶（已置顶）防止 AI 后台撤走",
      "全屏专注模式",
      "按项目独立持久化布局记忆",
    ]),
    allFeaturesDrawer: Object.freeze({
      triggerLabel: "全部功能",
      shortcut: "Cmd/Ctrl+K",
      triggerCountInTopbar: 1,
      minCapabilitiesCount: 18,
      categories: Object.freeze([
        "多 AI 协作与拍板",
        "文件安全与预览",
        "手机与远程连接",
        "记忆、偏好与循环流程",
        "扩展功能与本机软件",
      ]),
    }),
  }),
  visualTokens: Object.freeze({
    light: Object.freeze({
      name: "暖纸白",
      bgCanvas: "#F8F7F4",
      bgSurface: "#FFFFFF",
      bgSubtle: "#F2F0EB",
      inkPrimary: "#1C1B18",
      inkSecondary: "#53514A",
      inkTertiary: "#76736A",
      borderHairline: "rgba(28, 27, 24, 0.09)",
      borderStrong: "rgba(28, 27, 24, 0.16)",
      accentPrimary: "#1E6B52",
      accentPrimaryHover: "#175742",
      accentPrimarySoft: "rgba(30, 107, 82, 0.10)",
      accentPrimaryInk: "#FFFFFF",
    }),
    dark: Object.freeze({
      name: "深墨夜",
      bgCanvas: "#141513",
      bgSurface: "#1C1E1B",
      bgSubtle: "#232622",
      inkPrimary: "#F0EFEA",
      inkSecondary: "#B0AEA6",
      inkTertiary: "#828078",
      borderHairline: "rgba(240, 239, 234, 0.10)",
      borderStrong: "rgba(240, 239, 234, 0.18)",
      accentPrimary: "#2C8C6D",
      accentPrimaryHover: "#35A07D",
      accentPrimarySoft: "rgba(44, 140, 109, 0.16)",
      accentPrimaryInk: "#FFFFFF",
    }),
    restraint: Object.freeze({
      gridUnitPx: 4,
      maxCardNestingDepth: 2,
      maxVisiblePrimaryCtaPerScreen: 2,
      horizontalOverflowTolerancePx: 1,
      concentricRadiusPx: Object.freeze({ xs: 4, sm: 8, md: 12, lg: 16 }),
      zeroColoredEmoji: true,
      zeroExternalCdn: true,
      zeroSetIntervalPolling: true,
    }),
  }),
  vocabulary: Object.freeze({
    standardHumanTerms: Object.freeze([
      "全部功能",
      "全部项目",
      "项目",
      "群聊",
      "方案",
      "待定草稿",
      "预览",
      "方案对比",
      "历史版本",
      "记忆与偏好",
      "任务进度",
      "本机软件",
      "设置",
      "添加",
      "打开",
      "已置顶",
      "创建备份",
      "恢复上一步",
      "待确认",
      "采用方案 A",
      "采用方案 B",
      "合并两版",
      "打回修改",
      "说明与代码",
      "效果预览",
      "重新检测",
      "手机已连接",
      "未连接",
    ]),
    forbiddenJargon: Object.freeze([
      "Harness",
      "Sidecar",
      "MCP",
      "CDP",
      "manifest",
      "Token",
      "SHA-256",
      "Git",
      "JSON",
      "RPC",
      "stdio",
      "SSE",
      "E2EE",
      "frp",
      "daemon",
      "器官架",
      "改动包",
    ]),
    forbiddenCoinages: Object.freeze([
      "AI 摆上",
      "手边工具",
      "去原窗",
      "借模型",
      "+ 挂上",
      "+ 添功能",
      "已留底",
      "随时自取",
      "折中合并",
      "退回重测",
      "改坏风险",
      "摸清家底",
      "绝不擅自决定",
      "总览与大群",
      "全员聊天大群",
      "搭子",
      "外骨骼栏",
    ]),
  }),
  viewports: Object.freeze([
    Object.freeze({
      id: "01_desktop-1440-light",
      label: "桌面标准宽屏 1440x900 亮色",
      width: 1440,
      height: 900,
      theme: "light",
      hostMode: "desktop",
      query: { theme: "light" },
    }),
    Object.freeze({
      id: "02_desktop-1440-dark",
      label: "桌面标准宽屏 1440x900 暗色",
      width: 1440,
      height: 900,
      theme: "dark",
      hostMode: "desktop",
      query: { theme: "dark" },
    }),
    Object.freeze({
      id: "03_laptop-1280-light",
      label: "笔记本常规屏 1280x800 亮色",
      width: 1280,
      height: 800,
      theme: "light",
      hostMode: "desktop",
      query: { theme: "light" },
    }),
    Object.freeze({
      id: "04_compact-820-light",
      label: "半屏小窗 820x720 亮色",
      width: 820,
      height: 720,
      theme: "light",
      hostMode: "desktop",
      query: { theme: "light" },
    }),
    Object.freeze({
      id: "05_sidecar-420-light",
      label: "反重力侧栏 420x840 亮色",
      width: 420,
      height: 840,
      theme: "light",
      hostMode: "antigravity",
      query: { host: "antigravity", theme: "light" },
    }),
    Object.freeze({
      id: "06_sidecar-420-dark",
      label: "反重力侧栏 420x840 暗色",
      width: 420,
      height: 840,
      theme: "dark",
      hostMode: "antigravity",
      query: { host: "antigravity", theme: "dark" },
    }),
  ]),
});

/**
 * 将唯一可执行规则对象格式化为结构化蓝图条目，便于直接通过 `wb_plan(action="quick")` 同步进项目蓝图。
 */
export function formatRulesForBlueprint() {
  const { frameInvariants, visualTokens, vocabulary, workspaceStage } = UI_DESIGN_RULES;
  return {
    title: "桌面外骨骼界面设计规范与真屏验收标准",
    summary:
      "共享可视化工作台（非取代原 AI 软件的聊天大框），一份真值多态投影，去重不减权；由 scripts/verify-ui-design-gate.mjs 机械门禁强制验收。",
    sections: [
      {
        heading: "1. 刚性外框不变量",
        bullets: [
          `顶栏恒定单行 ${frameInvariants.topbar.targetHeightPx}px（容差 ${frameInvariants.topbar.minHeightPx}~${frameInvariants.topbar.maxHeightPx}px），全视口禁止折行。`,
          `独立窗模式右上角固定 ${frameInvariants.windowControls.count} 枚窗控键（${frameInvariants.windowControls.labels.join(" / ")}）物理贴边（距右 <= ${frameInvariants.windowControls.maxRightInsetPx}px，距顶 <= ${frameInvariants.windowControls.maxTopInsetPx}px）；反重力侧栏模式自动隐藏窗控。`,
          `左栏为唯一全局导航，独家承载「${frameInvariants.sidebar.primaryNavItems.join(" / ")}」，支持拖宽与一键缩成 ${frameInvariants.sidebar.railWidthPx}px 细轨，不在顶栏、中区或首页横幅重复铺设。`,
        ],
      },
      {
        heading: "2. 柔性工作台与全功能平权",
        bullets: [
          `中区仅摆放当前在用模块（${workspaceStage.activeModules.join(" / ")}），支持${workspaceStage.features.join("、")}。`,
          `顶栏唯一「${workspaceStage.allFeaturesDrawer.triggerLabel}」按钮 + ${workspaceStage.allFeaturesDrawer.shortcut} 打开完整功能抽屉，分类陈列全部 ${workspaceStage.allFeaturesDrawer.minCapabilitiesCount}+ 项内置与扩展能力。`,
          `窄屏 420x840 反重力侧栏自动收起左栏，顶部单行保持「${frameInvariants.topbar.narrowSkeleton.join(" + ")}」，次级标签切换简洁不挤爆。`,
        ],
      },
      {
        heading: "3. 视觉令牌与克制纪律",
        bullets: [
          `暖纸白（画布 ${visualTokens.light.bgCanvas}、主卡 ${visualTokens.light.bgSurface}、次面 ${visualTokens.light.bgSubtle}、主字 ${visualTokens.light.inkPrimary}、次字 ${visualTokens.light.inkSecondary}、发丝线 ${visualTokens.light.borderHairline}）与深墨夜（画布 ${visualTokens.dark.bgCanvas}、主卡 ${visualTokens.dark.bgSurface}、次面 ${visualTokens.dark.bgSubtle}）。`,
          `森林青主色 ${visualTokens.light.accentPrimary} 仅用于一屏核心主动作（全屏可见实心主色按钮 <= ${visualTokens.restraint.maxVisiblePrimaryCtaPerScreen} 个），其余次动作一律中性白底浅灰边。`,
          `卡片嵌套 <= ${visualTokens.restraint.maxCardNestingDepth} 层，遵守 ${visualTokens.restraint.gridUnitPx}px 栅格与同心圆角，零横向溢出、零彩色图标、零外部在线资源。`,
        ],
      },
      {
        heading: "4. 人机双语分离与人类惯常用词",
        bullets: [
          `标准前台用词：${vocabulary.standardHumanTerms.join("、")}。`,
          `前台严禁工程黑话：${vocabulary.forbiddenJargon.join("、")}。`,
          `前台严禁自造词与小作文：${vocabulary.forbiddenCoinages.join("、")}。`,
        ],
      },
    ],
  };
}

// ============================================================================
// 2. CLI 参数解析与浏览器 CDP 驱动
// ============================================================================

function parseCliArgs(argv) {
  const opts = {
    url: "http://127.0.0.1:18956/",
    outDir: join(REPO_ROOT, "qa-artifacts", "ui-design-gate"),
    jsonPath: "",
    browserPath: "",
    noFail: false,
    dumpRules: false,
    waitMs: 1100,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--url" && argv[i + 1]) {
      opts.url = argv[++i];
    } else if (arg.startsWith("--url=")) {
      opts.url = arg.slice("--url=".length);
    } else if (arg === "--out" && argv[i + 1]) {
      opts.outDir = resolve(argv[++i]);
    } else if (arg.startsWith("--out=")) {
      opts.outDir = resolve(arg.slice("--out=".length));
    } else if (arg === "--json" && argv[i + 1]) {
      opts.jsonPath = resolve(argv[++i]);
    } else if (arg.startsWith("--json=")) {
      opts.jsonPath = resolve(arg.slice("--json=".length));
    } else if (arg === "--browser" && argv[i + 1]) {
      opts.browserPath = argv[++i];
    } else if (arg.startsWith("--browser=")) {
      opts.browserPath = arg.slice("--browser=".length);
    } else if (arg === "--wait-ms" && argv[i + 1]) {
      opts.waitMs = Math.max(200, Number(argv[++i]) || 1100);
    } else if (arg === "--no-fail" || arg === "--baseline") {
      opts.noFail = true;
    } else if (arg === "--dump-rules") {
      opts.dumpRules = true;
    }
  }
  if (!opts.jsonPath) {
    opts.jsonPath = join(opts.outDir, "report.json");
  }
  return opts;
}

function findBrowserExecutable(overridePath = "") {
  const candidates = [
    overridePath,
    process.env.EXO_BROWSER_PATH,
    process.env.CHROME_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error("未找到本机 Edge 或 Chrome 可执行文件，请通过 --browser 指定路径。");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function buildScenarioUrl(baseUrl, query = {}) {
  const u = new URL(baseUrl);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === "") u.searchParams.delete(k);
    else u.searchParams.set(k, String(v));
  }
  return u.href;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.pageErrors = [];
    this.consoleErrors = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      this.ws.addEventListener("open", () => resolveOpen(), { once: true });
      this.ws.addEventListener("error", (err) => rejectOpen(new Error(`CDP 连接失败: ${err?.message || err}`)), {
        once: true,
      });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const detail = msg.params?.exceptionDetails;
        this.pageErrors.push(detail?.exception?.description || detail?.text || "Runtime exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
        if (text) this.consoleErrors.push(text);
      }
    });
  }

  resetLogs() {
    this.pageErrors = [];
    this.consoleErrors = [];
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalInPage(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "页面脚本执行异常");
    }
    return res?.result?.value;
  }

  async capturePng(outPath) {
    const res = await this.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(outPath, Buffer.from(res.data, "base64"));
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

async function launchHeadlessBrowser(browserExe, profileDir) {
  const child = spawn(
    browserExe,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "--window-size=1440,900",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );

  const wsBase = await new Promise((resolveWs, rejectWs) => {
    let buf = "";
    const timer = setTimeout(() => rejectWs(new Error(`浏览器 DevTools 启动超时；输出=${buf.slice(-400)}`)), 15000);
    const onData = (chunk) => {
      buf += String(chunk);
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolveWs(m[1]);
      }
    };
    child.stderr.on("data", onData);
    child.stdout.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectWs(new Error(`浏览器提前退出 (${code}): ${buf.slice(-400)}`));
    });
  });

  const debugPort = new URL(wsBase).port;
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page") || targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error("未找到可用的浏览器页面调试目标");
  }

  return { child, wsUrl: pageTarget.webSocketDebuggerUrl };
}

// ============================================================================
// 3. 页面内 6 项硬性几何与文案检测脚本（注入目标视口执行）
// ============================================================================

function buildDesktopBridgeInitScript() {
  return `(() => {
    if (window.__EXO_DESKTOP__) return;
    window.__EXO_DESKTOP__ = Object.freeze({
      isDesktopApp: true,
      platform: "win32",
      version: "0.7.0",
      minimizeWindow: () => Promise.resolve({ ok: true }),
      toggleMaximizeWindow: () => Promise.resolve({ ok: true }),
      toggleMaximize: () => Promise.resolve({ ok: true }),
      maximizeWindow: () => Promise.resolve({ ok: true }),
      closeToTray: () => Promise.resolve({ ok: true }),
      hideToEdge: () => Promise.resolve({ ok: true }),
      closeToSide: () => Promise.resolve({ ok: true }),
      hideWindow: () => Promise.resolve({ ok: true }),
      closeWindow: () => Promise.resolve({ ok: true }),
      quitApp: () => Promise.resolve({ ok: true }),
      openMainWindow: () => Promise.resolve({ ok: true }),
      getSettings: () => Promise.resolve({ ok: true, settings: {} }),
      onThemeChanged: () => () => {},
      onPeekDrop: () => () => {},
    });
  })();`;
}

function inspectPageInBrowser(cfg) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const docEl = document.documentElement;
  const body = document.body;

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity || "1") <= 0.01) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0.5 || r.height <= 0.5) return false;
    let cur = el.parentElement;
    while (cur && cur !== docEl) {
      const pst = getComputedStyle(cur);
      if (pst.display === "none" || pst.visibility === "hidden" || parseFloat(pst.opacity || "1") <= 0.01) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  function normalizeText(raw) {
    return String(raw || "").replace(/\s+/g, " ").trim();
  }

  function cleanNavLabel(raw) {
    return normalizeText(raw)
      .replace(/\s*[×✕✖]\s*$/g, "")
      .replace(/\s+\d+\+?$/g, "")
      .replace(/^\+\s*/g, "")
      .trim();
  }

  function parseRgb(colorStr) {
    const m = String(colorStr || "").match(
      /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)/i,
    );
    if (!m) return null;
    return {
      r: Number(m[1]),
      g: Number(m[2]),
      b: Number(m[3]),
      a: m[4] === undefined ? 1 : Number(m[4]),
    };
  }

  function isSolidAccentOrPrimaryBg(el) {
    const st = getComputedStyle(el);
    const rgb = parseRgb(st.backgroundColor);
    if (!rgb || rgb.a < 0.7) return false;
    const { r, g, b } = rgb;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const sat = max === 0 ? 0 : (max - min) / max;
    // 森林青 / 深绿主色系（如 #1E6B52 / #1F6F5B / #2C8C6D）
    const isForestTeal = g >= 80 && g <= 185 && g > r + 18 && b >= 50 && sat >= 0.25;
    // 实心主行动按钮类（如 .btn-primary / .btn-mini.primary）
    const cls = typeof el.className === "string" ? el.className : "";
    const hasPrimaryClass = /\bbtn-primary\b|\bprimary\b/.test(cls) && !/\bfilter-chip\b/.test(cls);
    const isDarkSolidCta = hasPrimaryClass && max <= 85 && rgb.a >= 0.9;
    const isHighSatSolid = hasPrimaryClass && sat >= 0.3;
    return isForestTeal || isDarkSolidCta || isHighSatSolid;
  }

  // --------------------------------------------------------------------------
  // Check 1: 顶栏单行 44px（容差 40~48px）无折行
  // --------------------------------------------------------------------------
  const topbar = document.getElementById("topbar") || document.querySelector("header.topbar, header");
  const topbarRect = topbar ? topbar.getBoundingClientRect() : null;
  const topbarHeight = topbarRect ? Math.round(topbarRect.height * 10) / 10 : 0;
  const topbarLeaves = topbar
    ? [...topbar.querySelectorAll("button, select, input, a, .ws-switcher-wrap, .brand-chip, .desktop-win-controls")]
        .filter((el) => {
          if (!isVisible(el)) return false;
          if (el.closest(".desktop-win-controls") && el !== el.closest(".desktop-win-controls")) return false;
          if (el.closest(".ws-switcher-wrap") && el !== el.closest(".ws-switcher-wrap")) return false;
          return true;
        })
    : [];

  const rowCenters = [];
  const topbarWrappedItems = [];
  const topbarOverflowItems = [];
  for (const el of topbarLeaves) {
    const r = el.getBoundingClientRect();
    const cy = r.top + r.height / 2;
    let matched = false;
    for (const center of rowCenters) {
      if (Math.abs(center - cy) <= 10) {
        matched = true;
        break;
      }
    }
    if (!matched) rowCenters.push(cy);
    if (topbarRect && (r.bottom > topbarRect.bottom + 2 || r.top < topbarRect.top - 2)) {
      topbarWrappedItems.push({
        id: el.id || "",
        text: normalizeText(el.textContent).slice(0, 24),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
      });
    }
    if (r.right > vw + 1.5) {
      topbarOverflowItems.push({
        id: el.id || "",
        text: normalizeText(el.textContent).slice(0, 24),
        right: Math.round(r.right),
        vw,
      });
    }
  }

  const topbarHeightOk = Boolean(
    topbarRect &&
    topbarHeight >= cfg.topbar.minHeightPx &&
    topbarHeight <= cfg.topbar.maxHeightPx,
  );
  // 检查顶栏按钮内部并列子元素是否水平挤压重叠（如搜索图标与 ⌘K 重叠）
  const topbarOverlapItems = [];
  for (const el of topbarLeaves) {
    const kids = [...el.children].filter(isVisible);
    if (kids.length < 2) continue;
    const boxes = kids.map((k) => k.getBoundingClientRect()).sort((a, b) => a.left - b.left);
    for (let i = 1; i < boxes.length; i += 1) {
      const prev = boxes[i - 1];
      const curr = boxes[i];
      const sameRow = Math.abs((prev.top + prev.bottom) / 2 - (curr.top + curr.bottom) / 2) <= 10;
      if (sameRow && prev.right > curr.left + 2) {
        topbarOverlapItems.push({
          id: el.id || "",
          text: normalizeText(el.textContent).slice(0, 24),
          overlapPx: Math.round((prev.right - curr.left) * 10) / 10,
        });
        break;
      }
    }
  }
  const topbarSingleRowOk =
    rowCenters.length === 1 &&
    topbarWrappedItems.length === 0 &&
    topbarOverflowItems.length === 0 &&
    topbarOverlapItems.length === 0;
  const checkTopbar = {
    id: "topbar_single_row_44px",
    name: "顶栏单行 44px 门禁",
    pass: topbarHeightOk && topbarSingleRowOk,
    metrics: {
      heightPx: topbarHeight,
      expectedRange: [cfg.topbar.minHeightPx, cfg.topbar.maxHeightPx],
      rowCount: rowCenters.length,
      visibleLeafCount: topbarLeaves.length,
      wrappedItems: topbarWrappedItems,
      overflowItems: topbarOverflowItems,
      overlapItems: topbarOverlapItems,
    },
    reason: !topbarRect
      ? "未找到顶栏容器 (#topbar)"
      : !topbarHeightOk
        ? `顶栏高度 ${topbarHeight}px 超出允许区间 [${cfg.topbar.minHeightPx}, ${cfg.topbar.maxHeightPx}]px（检测到 ${rowCenters.length} 行）`
        : topbarOverlapItems.length > 0
          ? `顶栏存在控件内部挤压重叠（${topbarOverlapItems.map((x) => x.id || x.text).join("、")}）`
          : !topbarSingleRowOk
            ? `顶栏发生折行或溢出（检测到 ${rowCenters.length} 行，溢出项 ${topbarOverflowItems.length} 个）`
            : `顶栏单行 ${topbarHeight}px，无折行无溢出`,
  };

  // --------------------------------------------------------------------------
  // Check 2: 独立窗窗控 4 键物理锁定最右端；?host=antigravity 侧栏模式自动隐藏
  // --------------------------------------------------------------------------
  const winCtrlBox = document.getElementById("desktopWinControls") || document.querySelector("[data-window-controls]");
  const winCtrlBtns = winCtrlBox ? [...winCtrlBox.querySelectorAll("button")].filter(isVisible) : [];
  const winCtrlRect = winCtrlBox && isVisible(winCtrlBox) ? winCtrlBox.getBoundingClientRect() : null;
  const embeddedHostAttr = docEl.getAttribute("data-embedded-host") || "";

  let checkWinControls;
  if (cfg.scenario.hostMode === "desktop") {
    const rightEdgeDist = winCtrlRect ? Math.round((vw - winCtrlRect.right) * 10) / 10 : null;
    const topEdgeDist = winCtrlRect ? Math.round(winCtrlRect.top * 10) / 10 : null;
    const itemsRightOfWinCtrl = winCtrlRect
      ? topbarLeaves
          .filter((el) => el !== winCtrlBox && !winCtrlBox.contains(el))
          .filter((el) => el.getBoundingClientRect().right > winCtrlRect.left + 2)
          .map((el) => ({
            id: el.id || "",
            text: normalizeText(el.textContent).slice(0, 20),
            right: Math.round(el.getBoundingClientRect().right),
          }))
      : [];
    const countOk = winCtrlBtns.length >= cfg.windowControls.count;
    const rightOk = Boolean(
      winCtrlRect && winCtrlRect.right >= vw - cfg.windowControls.maxRightInsetPx && winCtrlRect.right <= vw + 1.5,
    );
    const topOk = Boolean(
      winCtrlRect && winCtrlRect.top <= cfg.windowControls.maxTopInsetPx && winCtrlRect.top >= -1,
    );
    const rightmostOk = itemsRightOfWinCtrl.length === 0;
    const pass = countOk && rightOk && topOk && rightmostOk;
    checkWinControls = {
      id: "window_controls_anchor",
      name: "桌面窗控 4 键最右贴边门禁",
      pass,
      metrics: {
        mode: "desktop",
        visibleButtonCount: winCtrlBtns.length,
        expectedCount: cfg.windowControls.count,
        rect: winCtrlRect
          ? {
              left: Math.round(winCtrlRect.left),
              top: Math.round(winCtrlRect.top),
              right: Math.round(winCtrlRect.right),
              bottom: Math.round(winCtrlRect.bottom),
            }
          : null,
        rightEdgeDistPx: rightEdgeDist,
        topEdgeDistPx: topEdgeDist,
        itemsRightOfWinCtrl,
      },
      reason: pass
        ? `4 枚窗控键贴顶栏最右端（距右 ${rightEdgeDist}px，距顶 ${topEdgeDist}px）`
        : !countOk
          ? `独立窗模式下可见窗控按钮仅 ${winCtrlBtns.length} 枚（要求 ${cfg.windowControls.count} 枚）`
          : !topOk
            ? `窗控顶缘 ${topEdgeDist}px 超出 <= ${cfg.windowControls.maxTopInsetPx}px（顶栏折行将窗控挤离第一行）`
            : !rightOk
              ? `窗控右缘距视口右边界 ${rightEdgeDist}px，未锁在最右端（要求 <= ${cfg.windowControls.maxRightInsetPx}px）`
              : `窗控右侧仍有其他元素：${JSON.stringify(itemsRightOfWinCtrl)}`,
    };
  } else {
    const hiddenOk = winCtrlBtns.length === 0 && !winCtrlRect;
    const recognizedEmbedded = embeddedHostAttr === "antigravity" || !winCtrlBox;
    const sidebarEl = document.getElementById("sidebar");
    const sidebarVisible = Boolean(sidebarEl && isVisible(sidebarEl));
    const pass = hiddenOk && recognizedEmbedded && !sidebarVisible;
    checkWinControls = {
      id: "window_controls_anchor",
      name: "反重力侧栏隐藏窗控与收起左栏门禁",
      pass,
      metrics: {
        mode: "antigravity",
        visibleButtonCount: winCtrlBtns.length,
        domHasDesktopWinControls: Boolean(winCtrlBox),
        embeddedHostAttr,
        sidebarVisible,
      },
      reason: pass
        ? "侧栏模式已识别 host=antigravity，窗控已隐藏且左栏已自动收起"
        : !hiddenOk
          ? `侧栏模式下仍可见 ${winCtrlBtns.length} 枚窗控按钮`
          : !recognizedEmbedded
            ? `页面未识别 ?host=antigravity（data-embedded-host="${embeddedHostAttr}" 且 DOM 仍保留 #desktopWinControls）`
            : "窄屏侧栏模式下左侧导航栏未自动收起",
    };
  }

  // --------------------------------------------------------------------------
  // Check 3: 零横向溢出（含按钮文字裁切检测）
  // --------------------------------------------------------------------------
  const docScrollW = docEl.scrollWidth;
  const bodyScrollW = body ? body.scrollWidth : 0;
  const horizOverflow =
    docScrollW > vw + cfg.restraint.horizontalOverflowTolerancePx ||
    bodyScrollW > vw + cfg.restraint.horizontalOverflowTolerancePx;
  const clippedControls = [];
  for (const btn of document.querySelectorAll("button, a.btn-mini, a.btn-secondary")) {
    if (!isVisible(btn)) continue;
    const r = btn.getBoundingClientRect();
    if (r.top > vh || r.bottom < 0) continue;
    if (r.right > vw + 2 || (btn.scrollWidth > btn.clientWidth + 3 && getComputedStyle(btn).overflowX !== "visible")) {
      clippedControls.push({
        id: btn.id || "",
        text: normalizeText(btn.textContent).slice(0, 28),
        scrollWidth: btn.scrollWidth,
        clientWidth: btn.clientWidth,
        right: Math.round(r.right),
        vw,
      });
    }
  }
  const checkOverflow = {
    id: "zero_horizontal_overflow",
    name: "零横向溢出与零控件裁切门禁",
    pass: !horizOverflow && clippedControls.length === 0,
    metrics: {
      viewportWidth: vw,
      docScrollWidth: docScrollW,
      bodyScrollWidth: bodyScrollW,
      clippedControls: clippedControls.slice(0, 12),
      clippedCount: clippedControls.length,
    },
    reason: horizOverflow
      ? `存在横向溢出（scrollWidth=${Math.max(docScrollW, bodyScrollW)} > innerWidth=${vw}）`
      : clippedControls.length > 0
        ? `发现 ${clippedControls.length} 个首屏按钮文字裁切或越出右边界`
        : "零横向溢出，首屏按钮无裁切",
  };

  // --------------------------------------------------------------------------
  // Check 4: 唯一一级导航（左栏导航不与中区标签/顶栏/首页废话横幅重复）
  // --------------------------------------------------------------------------
  const sidebarEl = document.getElementById("sidebar");
  const sidebarVisible = Boolean(sidebarEl && isVisible(sidebarEl));
  const sidebarNavButtons = sidebarVisible
    ? [...sidebarEl.querySelectorAll(".nav-item, [data-view], [data-nav]")]
        .filter(isVisible)
        .map((el) => ({
          id: el.id || "",
          view: el.getAttribute("data-view") || "",
          label: cleanNavLabel(el.textContent),
        }))
        .filter((x) => x.label)
    : [];

  const spaceTabsBar = document.getElementById("spaceTabsBar");
  const spaceTabs =
    spaceTabsBar && isVisible(spaceTabsBar)
      ? [...spaceTabsBar.querySelectorAll("button, a")]
          .filter(isVisible)
          .map((el) => ({ id: el.id || "", label: cleanNavLabel(el.textContent) }))
          .filter((x) => x.label)
      : [];

  const homeQuietStrip = document.getElementById("homeQuietStrip");
  const homeBannerVisible = Boolean(
    homeQuietStrip && isVisible(homeQuietStrip) && normalizeText(homeQuietStrip.innerText).length > 0,
  );
  const homeBannerText = homeBannerVisible ? normalizeText(homeQuietStrip.innerText).slice(0, 80) : "";

  const navConcept = (label) => {
    const s = cleanNavLabel(label);
    if (/^(首页总览|首页|全部项目)$/.test(s)) return "home";
    if (/^(聊天室|群聊|主屏群聊|项目群聊|进入聊天室)$/.test(s)) return "chat";
    if (/^(项目蓝图|蓝图|方案)$/.test(s)) return "plan";
    if (/^(成果与文件|成品画板|成果|预览|效果预览)$/.test(s)) return "preview";
    if (/^(习惯与记忆|记忆与偏好|记忆)$/.test(s)) return "memory";
    if (/^(版本撤回与扩展|历史版本)$/.test(s)) return "history";
    if (/^(本机软件|接入网页 AI)$/.test(s)) return "local_apps";
    if (/^(设置)$/.test(s)) return "settings";
    return s;
  };

  const duplicatedNavs = [];
  const sidebarConcepts = new Map();
  for (const item of sidebarNavButtons) {
    const c = navConcept(item.label);
    if (sidebarConcepts.has(c)) {
      duplicatedNavs.push({ where: "sidebar-internal", concept: c, a: sidebarConcepts.get(c), b: item.label });
    } else {
      sidebarConcepts.set(c, item.label);
    }
  }
  for (const tab of spaceTabs) {
    const c = navConcept(tab.label);
    if (sidebarConcepts.has(c)) {
      duplicatedNavs.push({
        where: "sidebar-vs-spaceTabsBar",
        concept: c,
        sidebarLabel: sidebarConcepts.get(c),
        tabLabel: tab.label,
      });
    }
  }

  const sentinelTabs = document.getElementById("sentinelTabs");
  const sentinelVisible = Boolean(sentinelTabs && isVisible(sentinelTabs));
  const sentinelTabItems = sentinelVisible
    ? [...sentinelTabs.querySelectorAll("button, a")]
        .filter(isVisible)
        .map((el) => ({ id: el.id || "", label: cleanNavLabel(el.textContent) }))
        .filter((x) => x.label)
    : [];
  if (sidebarVisible && sentinelVisible) {
    duplicatedNavs.push({ where: "sidebar-vs-sentinelTabs", detail: "宽屏左栏与窄屏 4-Tab 栏同时可见" });
  }
  if (sentinelVisible && spaceTabs.length > 0) {
    const sentinelConcepts = new Map(sentinelTabItems.map((x) => [navConcept(x.label), x.label]));
    for (const tab of spaceTabs) {
      const c = navConcept(tab.label);
      if (sentinelConcepts.has(c)) {
        duplicatedNavs.push({
          where: "sentinelTabs-vs-spaceTabsBar",
          concept: c,
          sentinelLabel: sentinelConcepts.get(c),
          tabLabel: tab.label,
        });
      }
    }
  }

  const homeView = document.getElementById("viewHome");
  const homeStageVisible = Boolean(homeView && isVisible(homeView));
  const homeRedundantBanner = homeStageVisible && homeBannerVisible;

  const navPass = duplicatedNavs.length === 0 && !homeRedundantBanner;
  const checkUniqueNav = {
    id: "unique_primary_navigation",
    name: "唯一一级导航与零重复横幅门禁",
    pass: navPass,
    metrics: {
      sidebarVisible,
      sidebarNavCount: sidebarNavButtons.length,
      sidebarLabels: sidebarNavButtons.map((x) => x.label),
      spaceTabsCount: spaceTabs.length,
      spaceTabLabels: spaceTabs.map((x) => x.label),
      sentinelVisible,
      homeBannerVisible: homeRedundantBanner,
      homeBannerText,
      duplicatedNavs,
    },
    reason: navPass
      ? "一级导航唯一归属左栏，无跨区重复导航与首页废话横幅"
      : [
          duplicatedNavs.length > 0 ? `发现 ${duplicatedNavs.length} 处重复导航` : "",
          homeRedundantBanner ? `首页存在冗余状态/提示横幅（“${homeBannerText}”）` : "",
        ]
          .filter(Boolean)
          .join("；"),
  };

  // --------------------------------------------------------------------------
  // Check 5: 可见实心主色按钮克制（首屏 <= 2 个）
  // --------------------------------------------------------------------------
  const primaryButtons = [];
  for (const el of document.querySelectorAll("button, a")) {
    if (!isVisible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
    if (r.width < 24 || r.height < 20) continue;
    if (el.id === "brandHomeBtn") continue;
    if (isSolidAccentOrPrimaryBg(el)) {
      primaryButtons.push({
        id: el.id || "",
        text: normalizeText(el.textContent).slice(0, 32),
        bg: getComputedStyle(el).backgroundColor,
        rect: {
          left: Math.round(r.left),
          top: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
      });
    }
  }
  const maxCta = cfg.restraint.maxVisiblePrimaryCtaPerScreen;
  const checkPrimaryCta = {
    id: "primary_cta_restraint",
    name: "首屏实心主色按钮克制门禁",
    pass: primaryButtons.length <= maxCta,
    metrics: {
      visiblePrimaryCount: primaryButtons.length,
      maxAllowed: maxCta,
      buttons: primaryButtons,
    },
    reason:
      primaryButtons.length <= maxCta
        ? `首屏可见实心主色按钮 ${primaryButtons.length} 个（<= ${maxCta}）`
        : `首屏可见实心主色按钮过多（${primaryButtons.length} > ${maxCta}）`,
  };

  // --------------------------------------------------------------------------
  // Check 6: 前台可见文本（document.body.innerText + 可见节点精确定位）零黑话/零自造词全量扫描
  // --------------------------------------------------------------------------
  function escapeRe(s) {
    return s.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  }

  function compileTermMatcher(term, category) {
    const asciiOnly = /^[A-Za-z0-9_+\s-]+$/.test(term) && !term.startsWith("+");
    if (asciiOnly) {
      return {
        term,
        category,
        re: new RegExp(`(?<![A-Za-z0-9])${escapeRe(term).replace(/\s+/g, "\\s+")}(?![A-Za-z0-9])`, "i"),
      };
    }
    return {
      term,
      category,
      re: new RegExp(escapeRe(term).replace(/\s+/g, "\\s*"), "i"),
    };
  }

  const matchers = [
    ...cfg.forbiddenJargon.map((t) => compileTermMatcher(t, "jargon")),
    ...cfg.forbiddenCoinages.map((t) => compileTermMatcher(t, "coinage")),
  ];

  const hits = [];
  const seenKeys = new Set();
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const el = node.parentElement;
      if (!el) return NodeFilter.FILTER_REJECT;
      const tag = el.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") {
        return NodeFilter.FILTER_REJECT;
      }
      return isVisible(el) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });

  let textNode;
  while ((textNode = walker.nextNode())) {
    const txt = normalizeText(textNode.nodeValue);
    if (!txt) continue;
    const el = textNode.parentElement;
    for (const m of matchers) {
      if (m.re.test(txt)) {
        const clsPart =
          typeof el.className === "string" && el.className.trim()
            ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
            : "";
        const elDesc = `${(el.tagName || "").toLowerCase()}${el.id ? `#${el.id}` : ""}${clsPart}`;
        const key = `${m.term}|${elDesc}|${txt.slice(0, 40)}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          hits.push({
            term: m.term,
            category: m.category,
            element: elDesc,
            snippet: txt.slice(0, 90),
          });
        }
      }
    }
  }

  const fullInnerText = normalizeText(body.innerText || "");
  const hitTermSet = new Set(hits.map((h) => h.term));
  for (const m of matchers) {
    if (hitTermSet.has(m.term)) continue;
    const found = m.re.exec(fullInnerText);
    if (found) {
      const idx = found.index;
      const start = Math.max(0, idx - 24);
      const end = Math.min(fullInnerText.length, idx + found[0].length + 24);
      hits.push({
        term: m.term,
        category: m.category,
        element: "body.innerText(跨节点拼接)",
        snippet: fullInnerText.slice(start, end),
      });
    }
  }

  const hitTermsSummary = [...new Set(hits.map((h) => h.term))];
  const checkCopy = {
    id: "zero_jargon_and_coinages",
    name: "前台零工程黑话与零自造词门禁",
    pass: hits.length === 0,
    metrics: {
      hitCount: hits.length,
      uniqueTerms: hitTermsSummary,
      hits: hits.slice(0, 40),
      scannedTextLength: fullInnerText.length,
    },
    reason:
      hits.length === 0
        ? `前台可见文本零黑话、零自造词（共扫描 ${fullInnerText.length} 字符）`
        : `命中 ${hitTermsSummary.length} 个禁用词（共 ${hits.length} 处）：${hitTermsSummary.join("、")}`,
  };

  const checks = [
    checkTopbar,
    checkWinControls,
    checkOverflow,
    checkUniqueNav,
    checkPrimaryCta,
    checkCopy,
  ];

  return {
    themeApplied: docEl.getAttribute("data-theme") || "",
    bodyBg: getComputedStyle(body).backgroundColor,
    viewport: { width: vw, height: vh },
    allPassed: checks.every((c) => c.pass),
    passedCount: checks.filter((c) => c.pass).length,
    totalCount: checks.length,
    checks,
  };
}

function buildDomInspectionExpression(scenario, rules) {
  const payload = JSON.stringify({
    scenario,
    topbar: rules.frameInvariants.topbar,
    windowControls: rules.frameInvariants.windowControls,
    sidebar: rules.frameInvariants.sidebar,
    restraint: rules.visualTokens.restraint,
    forbiddenJargon: rules.vocabulary.forbiddenJargon,
    forbiddenCoinages: rules.vocabulary.forbiddenCoinages,
  });
  return `(${inspectPageInBrowser.toString()})(${payload})`;
}

// ============================================================================
// 4. 主执行编排
// ============================================================================

export async function runUiDesignGate(options = {}) {
  const baseUrl = options.url || "http://127.0.0.1:18956/";
  const outDir = resolve(options.outDir || join(REPO_ROOT, "qa-artifacts", "ui-design-gate"));
  const jsonPath = resolve(options.jsonPath || join(outDir, "report.json"));
  const waitMs = typeof options.waitMs === "number" ? options.waitMs : 1100;

  mkdirSync(outDir, { recursive: true });
  mkdirSync(dirname(jsonPath), { recursive: true });

  // 先快速探活目标地址
  try {
    const probe = await fetch(baseUrl, { signal: AbortSignal.timeout(4000) });
    if (!probe.ok) {
      throw new Error(`目标地址返回 HTTP ${probe.status}`);
    }
  } catch (err) {
    throw new Error(`无法访问目标页面 ${baseUrl}：${err instanceof Error ? err.message : String(err)}`);
  }

  const browserExe = findBrowserExecutable(options.browserPath || "");
  const profileDir = mkdtempSync(join(tmpdir(), "exo-ui-gate-"));
  let browserChild = null;
  let cdp = null;

  try {
    const launched = await launchHeadlessBrowser(browserExe, profileDir);
    browserChild = launched.child;
    cdp = new CdpClient(launched.wsUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    const results = [];

    for (const scenario of UI_DESIGN_RULES.viewports) {
      cdp.resetLogs();
      let injectedScriptId = null;

      // 先导航至 about:blank 释放上一视口的 SSE 连接，防止占满浏览器同源连接池
      await cdp.send("Page.navigate", { url: "about:blank" });
      await sleep(180);

      // 桌面独立窗场景注入只读 __EXO_DESKTOP__ 桥以真实验收 Windows 右上角 4 键窗控
      if (scenario.hostMode === "desktop") {
        const added = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
          source: buildDesktopBridgeInitScript(),
        });
        injectedScriptId = added?.identifier || null;
      }

      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: scenario.width,
        height: scenario.height,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await cdp.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: scenario.theme }],
      });

      const targetUrl = buildScenarioUrl(baseUrl, scenario.query);
      await cdp.send("Page.navigate", { url: targetUrl });

      // 等待 DOM 就绪且首屏核心数据脱离“正在读取/同步中”骨架态（最多 5s）
      for (let i = 0; i < 40; i += 1) {
        await sleep(125);
        const ready = await cdp.evalInPage(`(() => {
          if (document.readyState !== "complete") return false;
          if (!document.getElementById("topbar") && !document.querySelector("header")) return false;
          const ws = document.getElementById("workspaceSelect");
          const wsReady = !ws || (ws.options.length > 0 && !/加载工作区/.test(ws.options[0]?.textContent || ""));
          const strip = document.getElementById("homeQuietStrip");
          const stripReady = !strip || !/正在读取/.test(strip.textContent || "");
          return wsReady && stripReady;
        })()`);
        if (ready) break;
      }
      await sleep(waitMs);

      const shotFile = `${scenario.id}.png`;
      const shotPath = join(outDir, shotFile);
      await cdp.capturePng(shotPath);

      const inspection = await cdp.evalInPage(buildDomInspectionExpression(scenario, UI_DESIGN_RULES));

      if (injectedScriptId) {
        await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: injectedScriptId });
      }

      results.push({
        scenarioId: scenario.id,
        label: scenario.label,
        url: targetUrl,
        hostMode: scenario.hostMode,
        requestedTheme: scenario.theme,
        appliedTheme: inspection.themeApplied,
        bodyBg: inspection.bodyBg,
        viewport: inspection.viewport,
        screenshot: shotPath,
        pageErrors: [...cdp.pageErrors],
        consoleErrors: [...cdp.consoleErrors],
        allPassed: inspection.allPassed && cdp.pageErrors.length === 0,
        passedCount: inspection.passedCount,
        totalCount: inspection.totalCount,
        checks: inspection.checks,
      });
    }

    const totalChecks = results.reduce((sum, r) => sum + r.totalCount, 0);
    const passedChecks = results.reduce((sum, r) => sum + r.passedCount, 0);
    const allPassed = results.every((r) => r.allPassed);

    // 汇总全视口命中的禁用词，方便重构一网打尽
    const allTermHits = new Map();
    for (const r of results) {
      const copyCheck = r.checks.find((c) => c.id === "zero_jargon_and_coinages");
      for (const h of copyCheck?.metrics?.hits || []) {
        if (!allTermHits.has(h.term)) {
          allTermHits.set(h.term, { term: h.term, category: h.category, samples: [] });
        }
        const entry = allTermHits.get(h.term);
        if (entry.samples.length < 3) {
          entry.samples.push({ scenarioId: r.scenarioId, element: h.element, snippet: h.snippet });
        }
      }
    }

    const report = {
      ok: allPassed,
      generatedAt: new Date().toISOString(),
      targetUrl: baseUrl,
      browser: browserExe,
      rulesVersion: UI_DESIGN_RULES.version,
      summary: {
        scenariosTotal: results.length,
        scenariosPassed: results.filter((r) => r.allPassed).length,
        checksTotal: totalChecks,
        checksPassed: passedChecks,
        checksFailed: totalChecks - passedChecks,
        uniqueForbiddenTermsHit: [...allTermHits.keys()],
      },
      forbiddenTermsSummary: [...allTermHits.values()],
      scenarios: results,
    };

    writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    return { report, jsonPath, outDir };
  } finally {
    cdp?.close();
    try {
      browserChild?.kill();
    } catch {
      /* ignore */
    }
    await sleep(200);
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

function printHumanSummary(report, jsonPath) {
  console.log(`\n=== 桌面外骨骼 UI 设计规范真屏门禁报告 ===`);
  console.log(`目标地址: ${report.targetUrl}`);
  console.log(
    `总体结论: ${report.ok ? "PASS (全部通过)" : "FAIL (存在违例)"} | 视口 ${report.summary.scenariosPassed}/${report.summary.scenariosTotal} | 断言 ${report.summary.checksPassed}/${report.summary.checksTotal}`,
  );
  console.log(`JSON 报告: ${jsonPath}\n`);

  for (const sc of report.scenarios) {
    const tag = sc.allPassed ? "[PASS]" : "[FAIL]";
    console.log(`${tag} ${sc.scenarioId} (${sc.viewport.width}x${sc.viewport.height}, theme=${sc.appliedTheme || sc.requestedTheme}, mode=${sc.hostMode})`);
    for (const c of sc.checks) {
      const mark = c.pass ? "  OK  " : "  ERR ";
      console.log(`  ${mark} ${c.name}: ${c.reason}`);
    }
    if (sc.pageErrors.length > 0) {
      console.log(`  ERR  运行时页面异常: ${sc.pageErrors.join(" | ")}`);
    }
  }

  if (report.forbiddenTermsSummary.length > 0) {
    console.log(`\n--- 全视口命中的禁用黑话/自造词明细 (${report.forbiddenTermsSummary.length} 个词) ---`);
    for (const item of report.forbiddenTermsSummary) {
      const first = item.samples[0];
      console.log(`  - [${item.category}] "${item.term}" @ ${first.element} (${first.scenarioId}) -> "${first.snippet}"`);
    }
  }
  console.log("");
}

// 仅作为主脚本直接执行时触发 CLI
const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.dumpRules) {
    console.log(JSON.stringify({ rules: UI_DESIGN_RULES, blueprint: formatRulesForBlueprint() }, null, 2));
    process.exit(0);
  }
  runUiDesignGate(opts)
    .then(({ report, jsonPath }) => {
      printHumanSummary(report, jsonPath);
      if (!report.ok && !opts.noFail) {
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error("[verify-ui-design-gate] 执行失败:", err instanceof Error ? err.message : String(err));
      process.exit(2);
    });
}
