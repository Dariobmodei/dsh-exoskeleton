/**
 * Zero-WiFi USB ADB one-click ignition for ShellMind background virtual display (`sm_shz_hub` + optional tcpip 5555).
 * When the Android phone is plugged into the PC via USB debugging (even on cellular 4G/5G with Wi-Fi off),
 * the desktop Exoskeleton core can directly start ShellMind's uid=2000 hub over USB ADB so the user
 * is never forced to connect to Wi-Fi or type a 6-digit wireless pairing code.
 * Pure Node ESM, zero external dependencies.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const SAFE_SERIAL_RE = /^[a-zA-Z0-9._:-]{1,96}$/;
const SHELL_MIND_PKG = "io.github.shellmind";

const AUTO_GRANT_CMD = [
  `pm grant ${SHELL_MIND_PKG} android.permission.WRITE_SECURE_SETTINGS 2>/dev/null || true`,
  `pm grant ${SHELL_MIND_PKG} android.permission.DUMP 2>/dev/null || true`,
  `appops set ${SHELL_MIND_PKG} WRITE_SETTINGS allow 2>/dev/null || true`,
  `appops set ${SHELL_MIND_PKG} GET_USAGE_STATS allow 2>/dev/null || true`,
  `appops set ${SHELL_MIND_PKG} SYSTEM_ALERT_WINDOW allow 2>/dev/null || true`,
].join("; ");

export function buildShellMindHubBootCommand(allowPackages = [SHELL_MIND_PKG]) {
  const safeAllow = [...new Set(
    (Array.isArray(allowPackages) ? allowPackages : [SHELL_MIND_PKG])
      .map((s) => String(s || "").trim())
      .filter((s) => /^[a-zA-Z0-9._]+$/.test(s)),
  )];
  if (!safeAllow.includes(SHELL_MIND_PKG)) safeAllow.unshift(SHELL_MIND_PKG);
  const csv = safeAllow.join(",");
  return (
    `${AUTO_GRANT_CMD}; `
    + `for _p in $(pidof sm_shz_hub 2>/dev/null); do [ "$_p" != "$$" ] && kill "$_p" 2>/dev/null || true; done; `
    + `killall sm_shz_hub 2>/dev/null || true; `
    + `P=$(pm path ${SHELL_MIND_PKG} | head -n 1 | cut -d: -f2 | tr -d '\\r'); `
    + `[ -n "$P" ] || { echo "NO_SHELLMIND_APK"; exit 2; }; `
    + `if command -v setsid >/dev/null 2>&1; then `
    + `CLASSPATH="$P" setsid app_process /system/bin --nice-name=sm_shz_hub io.github.shellmind.StealthShizukuServer "${csv}" </dev/null >/data/local/tmp/sm_shz.log 2>&1 & `
    + `else `
    + `(CLASSPATH="$P" nohup app_process /system/bin --nice-name=sm_shz_hub io.github.shellmind.StealthShizukuServer "${csv}" </dev/null >/data/local/tmp/sm_shz.log 2>&1 &); `
    + `fi; `
    + `sleep 1; `
    + `pidof sm_shz_hub 2>/dev/null || true`
  );
}

function execFileAsync(bin, args, timeoutMs = 12000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: typeof err?.code === "number" ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
        error: err ? String(err.message || err) : "",
      });
    });
  });
}

export function findAdbBinary(env = process.env) {
  const isWin = process.platform === "win32";
  const exe = isWin ? "adb.exe" : "adb";
  const candidates = [];
  if (env.ADB_PATH) candidates.push(String(env.ADB_PATH).trim());
  for (const sdkVar of ["ANDROID_HOME", "ANDROID_SDK_ROOT"]) {
    if (env[sdkVar]) candidates.push(join(String(env[sdkVar]).trim(), "platform-tools", exe));
  }
  if (isWin) {
    if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, "Android", "Sdk", "platform-tools", exe));
    candidates.push("E:\\Android\\Sdk\\platform-tools\\adb.exe", "D:\\Android\\Sdk\\platform-tools\\adb.exe", "C:\\platform-tools\\adb.exe");
  } else {
    candidates.push("/usr/bin/adb", "/usr/local/bin/adb");
  }
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return exe;
}

export function parseAdbDevicesOutput(stdout) {
  const lines = String(stdout || "").split(/\r?\n/);
  const devices = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith("List of devices") || t.startsWith("*")) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    if (!SAFE_SERIAL_RE.test(serial)) continue;
    const isTcp = serial.includes(":");
    devices.push({ serial, state, isUsb: !isTcp });
  }
  return devices;
}

export async function igniteShellMindBgDisplayViaUsb(opts = {}) {
  const execFn = typeof opts.execFn === "function" ? opts.execFn : execFileAsync;
  const adb = typeof opts.adbPath === "string" && opts.adbPath.trim() ? opts.adbPath.trim() : findAdbBinary(opts.env);
  const reqSerial = typeof opts.serial === "string" && SAFE_SERIAL_RE.test(opts.serial.trim()) ? opts.serial.trim() : "";
  const enableTcpip = opts.enableTcpip5555 !== false;

  const listRes = await execFn(adb, ["devices"], 8000);
  if (!listRes.ok && /ENOENT|not recognized|not found/i.test(`${listRes.error} ${listRes.stderr}`)) {
    return { ok: false, status: "adb_missing", hubAlive: false, error: "电脑端未找到 adb 工具，请确认已安装 Android platform-tools" };
  }
  const devices = parseAdbDevicesOutput(listRes.stdout);
  const usbAuthorized = devices.filter((d) => d.state === "device" && d.isUsb);
  const anyAuthorized = devices.filter((d) => d.state === "device");
  const unauth = devices.filter((d) => d.state === "unauthorized");

  let target = reqSerial ? anyAuthorized.find((d) => d.serial === reqSerial) : (usbAuthorized[0] || anyAuthorized[0]);
  if (!target) {
    if (unauth.length > 0) {
      return {
        ok: false,
        status: "usb_unauthorized",
        hubAlive: false,
        serial: unauth[0].serial,
        error: "已检测到 USB 手机，但手机尚未点击「允许 USB 调试」授权弹窗，请在手机屏幕点允许后重试",
      };
    }
    return {
      ok: false,
      status: "no_usb_device",
      hubAlive: false,
      error: "电脑当前未检测到已开启 USB 调试的手机，请插好数据线并开启「USB 调试」后重试",
    };
  }

  let tcpip5555Enabled = false;
  if (enableTcpip && target.isUsb) {
    const portRes = await execFn(adb, ["-s", target.serial, "shell", "getprop service.adb.tcp.port"], 5000);
    const currentPort = String(portRes.stdout || "").trim();
    if (currentPort === "5555") {
      tcpip5555Enabled = true;
    } else {
      const tcpRes = await execFn(adb, ["-s", target.serial, "tcpip", "5555"], 8000);
      tcpip5555Enabled = Boolean(tcpRes.ok && !/error|failed/i.test(`${tcpRes.stdout} ${tcpRes.stderr}`));
      if (tcpip5555Enabled) {
        await execFn(adb, ["-s", target.serial, "wait-for-device"], 8000);
      }
    }
  }

  const bootCmd = buildShellMindHubBootCommand(opts.allowPackages);
  const bootRes = await execFn(adb, ["-s", target.serial, "shell", bootCmd], 15000);
  if (!bootRes.ok && bootRes.stdout.includes("NO_SHELLMIND_APK")) {
    return { ok: false, status: "app_not_installed", serial: target.serial, hubAlive: false, error: "该 USB 手机未安装 ShellMind" };
  }
  let pidOut = bootRes.stdout.trim().split(/\s+/).filter((x) => /^\d+$/.test(x));
  if (pidOut.length === 0) {
    const checkRes = await execFn(adb, ["-s", target.serial, "shell", "pidof sm_shz_hub 2>/dev/null || true"], 6000);
    pidOut = checkRes.stdout.trim().split(/\s+/).filter((x) => /^\d+$/.test(x));
  }
  const hubAlive = pidOut.length > 0;

  if (!hubAlive) {
    return {
      ok: false,
      status: "hub_start_failed",
      serial: target.serial,
      hubAlive: false,
      tcpip5555Enabled,
      error: "已连上 USB 手机，但内置高权限服务尚未拉起，请检查手机 USB 调试（安全设置）开关后重试",
      detail: `${bootRes.stdout} ${bootRes.stderr}`.trim().slice(0, 260),
    };
  }

  return {
    ok: true,
    status: "ignited",
    serial: target.serial,
    isUsb: target.isUsb,
    hubAlive: true,
    hubPid: Number(pidOut[0]),
    tcpip5555Enabled,
    message: tcpip5555Enabled
      ? "已通过电脑 USB 免 Wi-Fi 点亮后台副屏（并开启 5555 脱机自愈，拔线后纯 4G/5G 仍可保持）"
      : "已通过电脑 USB 免 Wi-Fi 点亮后台副屏",
  };
}

export function mountUsbIgniteRoutes(webServer, opts = {}) {
  if (!webServer || typeof webServer.register !== "function") {
    throw new TypeError("mountUsbIgniteRoutes requires WebServer.register()");
  }
  const { checkAccess = () => ({ ok: true, status: 200 }), readJsonBody, sendJson, emitEvent = () => {} } = opts;

  const reg = (path, methods, handler) => webServer.register({
    kind: "exact",
    path,
    methods,
    auth: "anonymous",
    handler: async (req, res) => {
      const gate = checkAccess(req);
      if (!gate.ok) { sendJson(res, gate.status || 403, { ok: false, error: gate.error }); return; }
      return handler(req, res);
    },
  });

  const disposers = [];
  disposers.push(reg("/api/exoskeleton/mobile/usb-ignite", ["POST"], async (req, res) => {
    const body = readJsonBody ? await readJsonBody(req).catch(() => ({})) : {};
    const out = await igniteShellMindBgDisplayViaUsb({
      serial: body?.serial || "",
      enableTcpip5555: body?.enableTcpip5555 !== false,
      allowPackages: Array.isArray(body?.allowPackages) ? body.allowPackages : undefined,
      execFn: opts.execFn,
      adbPath: opts.adbPath,
    });
    if (out.ok) {
      emitEvent("mobile.usb_ignited", { serial: out.serial, hubPid: out.hubPid, tcpip5555Enabled: out.tcpip5555Enabled });
    }
    sendJson(res, out.ok ? 200 : 400, out);
  }));

  return {
    ignite: (params = {}) => igniteShellMindBgDisplayViaUsb({ ...params, execFn: opts.execFn, adbPath: opts.adbPath }),
    dispose() { for (const d of disposers) { try { d(); } catch {} } },
  };
}
