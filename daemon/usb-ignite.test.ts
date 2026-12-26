import { describe, it, expect, vi } from "vitest";
import {
  parseAdbDevicesOutput,
  buildShellMindHubBootCommand,
  igniteShellMindBgDisplayViaUsb,
  mountUsbIgniteRoutes,
} from "./usb-ignite.mjs";

describe("usb-ignite: Zero-WiFi USB ADB ignition for ShellMind background display", () => {
  it("parses usb, tcp, unauthorized, and offline devices cleanly", () => {
    const raw = [
      "* daemon started successfully",
      "List of devices attached",
      "FY2431010A75\tdevice",
      "192.168.1.50:5555\tdevice",
      "ABC999\tunauthorized",
      "BAD123\toffline",
      "",
    ].join("\n");
    const parsed = parseAdbDevicesOutput(raw);
    expect(parsed).toEqual([
      { serial: "FY2431010A75", state: "device", isUsb: true },
      { serial: "192.168.1.50:5555", state: "device", isUsb: false },
      { serial: "ABC999", state: "unauthorized", isUsb: true },
      { serial: "BAD123", state: "offline", isUsb: true },
    ]);
  });

  it("builds safe hub boot command stripping CR and sanitizing packages", () => {
    const cmd = buildShellMindHubBootCommand(["io.github.shellmind", "bad;rm -rf /", "com.example.ok"]);
    expect(cmd).toContain("tr -d '\\r'");
    expect(cmd).toContain('StealthShizukuServer "io.github.shellmind,com.example.ok"');
    expect(cmd).not.toContain("rm -rf");
  });

  it("enables tcpip 5555 before starting hub when port not yet 5555 and returns ignited", async () => {
    const calls = [];
    const execFn = vi.fn(async (_bin, args) => {
      calls.push(args);
      if (args[0] === "devices") {
        return { ok: true, code: 0, stdout: "List of devices attached\nFY2431010A75\tdevice\n", stderr: "", error: "" };
      }
      if (args[2] === "shell" && String(args[3]).includes("getprop service.adb.tcp.port")) {
        return { ok: true, code: 0, stdout: "\n", stderr: "", error: "" };
      }
      if (args[2] === "tcpip") {
        return { ok: true, code: 0, stdout: "restarting in TCP mode port: 5555\n", stderr: "", error: "" };
      }
      if (args[2] === "wait-for-device") {
        return { ok: true, code: 0, stdout: "", stderr: "", error: "" };
      }
      if (args[2] === "shell" && String(args[3]).includes("StealthShizukuServer")) {
        return { ok: true, code: 0, stdout: "24680\n", stderr: "", error: "" };
      }
      return { ok: true, code: 0, stdout: "", stderr: "", error: "" };
    });

    const res = await igniteShellMindBgDisplayViaUsb({ adbPath: "adb", execFn });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("ignited");
    expect(res.serial).toBe("FY2431010A75");
    expect(res.hubAlive).toBe(true);
    expect(res.hubPid).toBe(24680);
    expect(res.tcpip5555Enabled).toBe(true);

    // Order guarantee: tcpip 5555 + wait-for-device MUST happen before starting StealthShizukuServer
    const tcpIdx = calls.findIndex((c) => c[2] === "tcpip");
    const waitIdx = calls.findIndex((c) => c[2] === "wait-for-device");
    const bootIdx = calls.findIndex((c) => c[2] === "shell" && String(c[3]).includes("StealthShizukuServer"));
    expect(tcpIdx).toBeGreaterThan(0);
    expect(waitIdx).toBeGreaterThan(tcpIdx);
    expect(bootIdx).toBeGreaterThan(waitIdx);
  });

  it("returns usb_unauthorized when phone has not accepted USB debugging prompt", async () => {
    const execFn = vi.fn(async () => ({
      ok: true,
      code: 0,
      stdout: "List of devices attached\nFY2431010A75\tunauthorized\n",
      stderr: "",
      error: "",
    }));
    const res = await igniteShellMindBgDisplayViaUsb({ adbPath: "adb", execFn });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("usb_unauthorized");
    expect(res.hubAlive).toBe(false);
  });

  it("returns no_usb_device when no phone is connected", async () => {
    const execFn = vi.fn(async () => ({
      ok: true,
      code: 0,
      stdout: "List of devices attached\n\n",
      stderr: "",
      error: "",
    }));
    const res = await igniteShellMindBgDisplayViaUsb({ adbPath: "adb", execFn });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("no_usb_device");
  });

  it("returns app_not_installed when ShellMind APK is absent on device", async () => {
    const execFn = vi.fn(async (_bin, args) => {
      if (args[0] === "devices") {
        return { ok: true, code: 0, stdout: "List of devices attached\nDEV1\tdevice\n", stderr: "", error: "" };
      }
      if (args[2] === "shell" && String(args[3]).includes("getprop")) {
        return { ok: true, code: 0, stdout: "5555\n", stderr: "", error: "" };
      }
      return { ok: false, code: 2, stdout: "NO_SHELLMIND_APK\n", stderr: "", error: "exit 2" };
    });
    const res = await igniteShellMindBgDisplayViaUsb({ adbPath: "adb", execFn });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("app_not_installed");
  });

  it("mounts POST /api/exoskeleton/mobile/usb-ignite route and emits mobile.usb_ignited on success", async () => {
    const routes = [];
    const emitted = [];
    const webServer = {
      register(def) {
        routes.push(def);
        return () => {};
      },
    };
    let sentStatus = 0;
    let sentBody = null;
    const ctrl = mountUsbIgniteRoutes(webServer, {
      readJsonBody: async () => ({ enableTcpip5555: false }),
      sendJson: (_res, status, body) => {
        sentStatus = status;
        sentBody = body;
      },
      emitEvent: (ev, payload) => emitted.push({ ev, payload }),
      adbPath: "adb",
      execFn: async (_bin, args) => {
        if (args[0] === "devices") {
          return { ok: true, code: 0, stdout: "List of devices attached\nSER1\tdevice\n", stderr: "", error: "" };
        }
        return { ok: true, code: 0, stdout: "9988\n", stderr: "", error: "" };
      },
    });

    expect(routes).toHaveLength(1);
    expect(routes[0].path).toBe("/api/exoskeleton/mobile/usb-ignite");
    await routes[0].handler({ method: "POST" }, {});
    expect(sentStatus).toBe(200);
    expect(sentBody.ok).toBe(true);
    expect(sentBody.hubPid).toBe(9988);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].ev).toBe("mobile.usb_ignited");
    ctrl.dispose();
  });
});
