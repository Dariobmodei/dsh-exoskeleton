import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeHomeDecisionGate } from "./cockpit-script.mjs";
import { createHttpWebServerAdapter, startExoskeletonDaemon } from "./server.mjs";
import {
  DEFAULT_AUTO_NUDGE_ENABLED,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_MAX_AUTO_NUDGES,
  DEFAULT_STALL_THRESHOLD_MS,
  DEFAULT_WATCHDOG_MODE,
  mountStallWatchdogRoutes,
  probeWorkspaceActivity,
} from "./stall-watchdog.mjs";
import { mountSurfaceRoutes } from "./surface-routes.mjs";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileWithMtime(filePath: string, content: string, mtimeMs: number) {
  const parent = join(filePath, "..");
  mkdirSync(parent, { recursive: true });
  writeFileSync(filePath, content, "utf8");
  const sec = mtimeMs / 1000;
  utimesSync(filePath, sec, sec);
}

async function startHttpServer(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as { port: number };
  cleanups.push(
    () =>
      new Promise<void>((resolveClose) => {
        try {
          (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
          server.close(() => resolveClose());
        } catch {
          resolveClose();
        }
      }),
  );
  return { server, port: addr.port, origin: `http://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
});

describe("Passive-Facts Stall Watchdog & Strict Existing-Session Guard (daemon/stall-watchdog.mjs)", () => {
  it("defaults to passive_facts mode and never sends unsolicited nudges or creates new sessions", async () => {
    const exoHome = makeTempDir("exo-watchdog-passive-");
    let fakeNow = Date.parse("2026-12-25T08:00:00.000Z");
    const nudges: Array<Record<string, unknown>> = [];
    const events: Array<{ name: string; payload: Record<string, unknown> }> = [];

    expect(DEFAULT_WATCHDOG_MODE).toBe("passive_facts");
    expect(DEFAULT_AUTO_NUDGE_ENABLED).toBe(false);

    const webServer = createHttpWebServerAdapter();
    const watchdog = mountStallWatchdogRoutes(webServer, {
      exoHome,
      nowFn: () => fakeNow,
      scanIntervalMs: 0,
      dispatchNudge: async (payload: Record<string, unknown>) => {
        nudges.push(payload);
        return { ok: true, deliveryStatus: "sent_live" };
      },
      emitEvent: (name: string, payload: Record<string, unknown>) => events.push({ name, payload }),
    });
    cleanups.push(() => watchdog.dispose());

    // 1. Default trackItem without autoNudge/userAuthorized (even with targetHostId + targetSessionId)
    const trk1 = watchdog.trackItem({
      watchId: "passive-bound",
      label: "默认被动观测节点",
      targetHostId: "antigravity",
      targetSessionId: "ag-existing-1",
      stallThresholdMs: 60_000,
      nowMs: fakeNow,
    });
    expect(trk1.ok).toBe(true);
    expect(trk1.item.mode).toBe("passive_facts");
    expect(trk1.item.autoNudgeEnabled).toBe(false);
    expect(trk1.item.neverCreateSession).toBe(true);

    // 2. autoNudge requested WITHOUT userAuthorized -> still strictly passive
    const trk2 = watchdog.trackItem({
      watchId: "unauth-nudge",
      label: "未获用户授权的自动戳醒",
      targetHostId: "dsh",
      targetSessionId: "dsh-sess-9",
      autoNudge: true,
      stallThresholdMs: 60_000,
      nowMs: fakeNow,
    });
    expect(trk2.ok).toBe(true);
    expect(trk2.item.mode).toBe("passive_facts");
    expect(trk2.item.autoNudgeEnabled).toBe(false);

    // Advance well past threshold and scan multiple times
    fakeNow += 185_000;
    const scan1 = await watchdog.scanAll({ nowMs: fakeNow });
    expect(nudges).toHaveLength(0);
    expect(events.some((e) => e.name === "watchdog.auto_nudged")).toBe(false);
    expect(events.some((e) => e.name === "watchdog.needs_human_rescue")).toBe(false);
    expect(events.filter((e) => e.name === "watchdog.idle_advisory")).toHaveLength(2);
    expect(scan1.mode).toBe("passive_facts");
    expect(scan1.neverCreateSession).toBe(true);
    expect(scan1.status.mode).toBe("passive_facts");
    expect(scan1.status.neverCreateSession).toBe(true);
    expect(scan1.status.needsHumanCount).toBe(0);
    expect(scan1.status.idleAdvisoryCount).toBe(2);
    expect(scan1.status.advisoryItems).toHaveLength(2);

    const view1 = scan1.status.items.find((i: { watchId: string }) => i.watchId === "passive-bound");
    expect(view1?.state).toBe("idle_advisory");
    expect(view1?.mode).toBe("passive_facts");
    expect(view1?.idleSeconds).toBe(185);
    expect(view1?.lastActivityAt).toBe("2026-12-25T08:00:00.000Z");
    expect(view1?.activitySource).toBe("track");
    expect(view1?.lastActivityAgoText).toContain("3 分钟前");
    expect(view1?.advisoryReason).toContain("被动观测模式");

    // Repeated scan stays idempotent (no spam events, zero nudges)
    fakeNow += 60_000;
    const scan2 = await watchdog.scanAll({ nowMs: fakeNow });
    expect(scan2.actionCount).toBe(0);
    expect(nudges).toHaveLength(0);
    expect(events.filter((e) => e.name === "watchdog.idle_advisory")).toHaveLength(2);
  });

  it("physically blocks creating new sessions when targetSessionId is missing, mode='new'/'auto', host cannot target existing, or restoring legacy disk state", async () => {
    const exoHome = makeTempDir("exo-watchdog-hardguard-");
    let fakeNow = Date.parse("2026-12-25T09:00:00.000Z");
    const nudges: Array<Record<string, unknown>> = [];
    const events: Array<{ name: string; payload: Record<string, unknown> }> = [];

    // Pre-seed legacy watchdog-state.json containing old dangerous targetMode="auto" without targetSessionId
    writeFileWithMtime(
      join(exoHome, "tape", "watchdog-state.json"),
      JSON.stringify({
        schemaVersion: 1,
        stats: { totalAutoNudges: 5 },
        items: [
          {
            watchId: "legacy-auto-bomb",
            label: "历史遗留无会话监控项",
            targetHostId: "antigravity",
            targetSessionId: "",
            targetMode: "auto",
            stallThresholdMs: 30_000,
            cooldownMs: 30_000,
            maxAutoNudges: 3,
            status: "running",
            createdAtMs: fakeNow - 60_000,
            lastHeartbeatAtMs: fakeNow - 60_000,
          },
        ],
      }),
      fakeNow - 60_000,
    );

    const webServer = createHttpWebServerAdapter();
    const watchdog = mountStallWatchdogRoutes(webServer, {
      exoHome,
      nowFn: () => fakeNow,
      scanIntervalMs: 0,
      supportsExistingSession: async (req: { targetHostId?: string }) => {
        if (req.targetHostId === "readonly-host") {
          return { supported: false, reason: "readonly-host 不支持定向投递到已有会话" };
        }
        return true;
      },
      dispatchNudge: async (payload: Record<string, unknown>) => {
        nudges.push(payload);
        return { ok: true, deliveryStatus: "sent_live" };
      },
      emitEvent: (name: string, payload: Record<string, unknown>) => events.push({ name, payload }),
    });
    cleanups.push(() => watchdog.dispose());

    // 1. Authorized autoNudge WITHOUT targetSessionId -> physically blocked
    const noSid = watchdog.trackItem({
      watchId: "missing-sid",
      label: "缺目标会话的戳醒请求",
      targetHostId: "antigravity",
      autoNudge: true,
      userAuthorized: true,
      stallThresholdMs: 30_000,
      nowMs: fakeNow,
    });
    expect(noSid.ok).toBe(true);
    expect(noSid.createSessionBlocked).toBe(true);
    expect(noSid.nudgeBlockedCode).toBe("missing_target_session_id");
    expect(noSid.item.mode).toBe("passive_facts");
    expect(noSid.item.autoNudgeEnabled).toBe(false);

    // 2. Explicit mode="new" with placeholder sessionId -> physically blocked
    const explicitNew = watchdog.trackItem({
      watchId: "force-new-mode",
      label: "企图新建会话的监控项",
      targetHostId: "antigravity",
      targetSessionId: "new",
      mode: "new",
      autoNudge: true,
      userAuthorized: true,
      stallThresholdMs: 30_000,
      nowMs: fakeNow,
    });
    expect(explicitNew.ok).toBe(true);
    expect(explicitNew.createSessionBlocked).toBe(true);
    expect(explicitNew.nudgeBlockedCode).toBe("create_session_forbidden");
    expect(explicitNew.item.targetSessionId).toBeUndefined();
    expect(explicitNew.item.autoNudgeEnabled).toBe(false);

    // 3. Bound targetSessionId + authorized, BUT host does NOT support existing-session targeting
    const unsupportedHost = watchdog.trackItem({
      watchId: "unsupported-host",
      label: "不支持定向既存会话的宿主",
      targetHostId: "readonly-host",
      targetSessionId: "sess-ro-1",
      autoNudge: true,
      userAuthorized: true,
      stallThresholdMs: 30_000,
      nowMs: fakeNow,
    });
    expect(unsupportedHost.ok).toBe(true);

    // Advance past threshold and scan -> ZERO calls to dispatchNudge, ZERO new sessions!
    fakeNow += 45_000;
    const scanRes = await watchdog.scanAll({ nowMs: fakeNow });
    expect(nudges).toHaveLength(0);
    expect(scanRes.status.needsHumanCount).toBe(0);
    expect(scanRes.status.stats.totalBlockedCreateAttempts).toBeGreaterThanOrEqual(3);

    const itemsById = new Map(
      scanRes.status.items.map((i: { watchId: string }) => [i.watchId, i]),
    ) as Map<string, Record<string, unknown>>;

    // Legacy disk item safely sanitized to passive_facts -> idle_advisory
    expect(itemsById.get("legacy-auto-bomb")?.state).toBe("idle_advisory");
    expect(itemsById.get("legacy-auto-bomb")?.mode).toBe("passive_facts");

    // Missing sessionId & mode="new" & unsupported host -> gentle read-only needs_human_attention
    expect(itemsById.get("missing-sid")?.state).toBe("needs_human_attention");
    expect(itemsById.get("missing-sid")?.nudgeBlocked).toBe(true);
    expect(itemsById.get("missing-sid")?.nudgeBlockedCode).toBe("missing_target_session_id");

    expect(itemsById.get("force-new-mode")?.state).toBe("needs_human_attention");
    expect(itemsById.get("force-new-mode")?.nudgeBlocked).toBe(true);
    expect(itemsById.get("force-new-mode")?.nudgeBlockedCode).toBe("create_session_forbidden");

    expect(itemsById.get("unsupported-host")?.state).toBe("needs_human_attention");
    expect(itemsById.get("unsupported-host")?.nudgeBlocked).toBe(true);
    expect(itemsById.get("unsupported-host")?.nudgeBlockedCode).toBe("host_unsupported_existing_session");

    expect(events.some((e) => e.name === "watchdog.auto_nudged")).toBe(false);
    expect(events.filter((e) => e.name === "watchdog.needs_human_attention")).toHaveLength(3);
  });

  it("passively detects real workspace timeline/file changes and external probe activity to stay active without false stalls", async () => {
    const root = makeTempDir("exo-watchdog-facts-");
    const exoHome = join(root, "home");
    const wsTimeline = join(root, "ws-timeline");
    const wsCode = join(root, "ws-code");
    const wsIdle = join(root, "ws-idle");
    mkdirSync(exoHome, { recursive: true });
    mkdirSync(wsTimeline, { recursive: true });
    mkdirSync(wsCode, { recursive: true });
    mkdirSync(wsIdle, { recursive: true });

    let fakeNow = Date.parse("2026-12-25T10:00:00.000Z");
    // Pre-existing old file in wsIdle before tracking starts
    writeFileWithMtime(join(wsIdle, "README.md"), "old content\n", fakeNow - 120_000);
    // Future-timestamp file (e.g. clock skew) must be ignored by probeWorkspaceActivity
    writeFileWithMtime(join(wsIdle, "future-skew.txt"), "skew\n", fakeNow + 600_000);

    let probeTimeMs: number | null = null;
    const nudges: Array<Record<string, unknown>> = [];
    const webServer = createHttpWebServerAdapter();
    const watchdog = mountStallWatchdogRoutes(webServer, {
      exoHome,
      nowFn: () => fakeNow,
      scanIntervalMs: 0,
      probeActivity: async (item: { watchId: string }) => {
        if (item.watchId === "probe-task" && probeTimeMs !== null) {
          return { atMs: probeTimeMs, source: "swarm:board", detail: "群板刚收到进展汇报" };
        }
        return null;
      },
      dispatchNudge: async (payload: Record<string, unknown>) => {
        nudges.push(payload);
        return { ok: true, deliveryStatus: "sent_live" };
      },
    });
    cleanups.push(() => watchdog.dispose());

    watchdog.trackItem({
      watchId: "timeline-task",
      label: "时间线持续写入任务",
      workspaceDir: wsTimeline,
      stallThresholdMs: 60_000,
      nowMs: fakeNow,
    });
    watchdog.trackItem({
      watchId: "code-task",
      label: "工作区代码持续改动任务",
      workspaceDir: wsCode,
      stallThresholdMs: 60_000,
      nowMs: fakeNow,
    });
    watchdog.trackItem({
      watchId: "idle-task",
      label: "真正静置无改动任务",
      workspaceDir: wsIdle,
      stallThresholdMs: 60_000,
      nowMs: fakeNow,
    });
    watchdog.trackItem({
      watchId: "probe-task",
      label: "外部探针活跃任务",
      stallThresholdMs: 60_000,
      nowMs: fakeNow,
    });

    // At T + 75s (> 60s threshold):
    // - wsTimeline received a `.workbench/timeline.jsonl` append at T + 55s (only 20s ago)
    // - wsCode received a `src/worker.ts` edit at T + 60s (only 15s ago)
    // - probe-task received swarm board activity at T + 65s (only 10s ago)
    // - wsIdle had NO new edits after T0
    const tTimeline = fakeNow + 55_000;
    const tCode = fakeNow + 60_000;
    probeTimeMs = fakeNow + 65_000;

    writeFileWithMtime(
      join(wsTimeline, ".workbench", "timeline.jsonl"),
      `${JSON.stringify({ id: "ev-1", recordedAt: new Date(tTimeline).toISOString() })}\n`,
      tTimeline,
    );
    writeFileWithMtime(
      join(wsCode, "src", "worker.ts"),
      "export const progress = 42;\n",
      tCode,
    );

    fakeNow += 75_000;

    // Direct probeWorkspaceActivity check
    const directProbe = probeWorkspaceActivity(wsTimeline, fakeNow);
    expect(directProbe?.source).toBe("workspace:timeline");
    expect(directProbe?.atMs).toBe(tTimeline);

    const scanRes = await watchdog.scanAll({ nowMs: fakeNow });
    expect(nudges).toHaveLength(0);

    const byId = new Map(
      scanRes.status.items.map((i: { watchId: string }) => [i.watchId, i]),
    ) as Map<string, Record<string, unknown>>;

    // 1. Timeline update kept task active without manual heartbeat
    expect(byId.get("timeline-task")?.state).toBe("active");
    expect(byId.get("timeline-task")?.activitySource).toBe("workspace:timeline");
    expect(byId.get("timeline-task")?.activityDetail).toBe(".workbench/timeline.jsonl");
    expect(byId.get("timeline-task")?.lastObservedActivityAt).toBe(new Date(tTimeline).toISOString());
    expect(byId.get("timeline-task")?.lastActivityAt).toBe(new Date(tTimeline).toISOString());
    expect(byId.get("timeline-task")?.idleSeconds).toBe(20);
    expect(byId.get("timeline-task")?.mode).toBe("passive_facts");

    // 2. Regular workspace code edit kept task active
    expect(byId.get("code-task")?.state).toBe("active");
    expect(byId.get("code-task")?.activitySource).toBe("workspace:file");
    expect(byId.get("code-task")?.activityDetail).toBe("src/worker.ts");
    expect(byId.get("code-task")?.idleSeconds).toBe(15);

    // 3. Async external probe kept task active
    expect(byId.get("probe-task")?.state).toBe("active");
    expect(byId.get("probe-task")?.activitySource).toBe("swarm:board");
    expect(byId.get("probe-task")?.idleSeconds).toBe(10);

    // 4. Truly idle workspace honestly becomes idle_advisory (not falsely active from old/future files)
    expect(byId.get("idle-task")?.state).toBe("idle_advisory");
    expect(byId.get("idle-task")?.idleSeconds).toBe(75);
    expect(byId.get("idle-task")?.lastActivityAgoText).toBe("1 分钟前");

    // 5. Once wsIdle receives a real file edit later, it automatically recovers to active!
    fakeNow += 15_000;
    writeFileWithMtime(join(wsIdle, "notes.md"), "fresh progress\n", fakeNow - 2_000);
    const statusAfterEdit = watchdog.getStatus({ nowMs: fakeNow });
    const recoveredIdle = statusAfterEdit.items.find((i: { watchId: string }) => i.watchId === "idle-task");
    expect(recoveredIdle?.state).toBe("active");
    expect(recoveredIdle?.activitySource).toBe("workspace:file");
    expect(recoveredIdle?.idleSeconds).toBe(2);
  });

  it("distinguishes active, waiting_upstream, explicitly authorized existing-session auto-nudge with cooldown, human escalation, and immediate heartbeat recovery", async () => {
    const exoHome = makeTempDir("exo-watchdog-unit-");
    let fakeNow = Date.parse("2026-12-23T06:00:00.000Z");
    const nudges: Array<Record<string, unknown>> = [];
    const events: Array<{ name: string; payload: Record<string, unknown> }> = [];

    const webServer = createHttpWebServerAdapter();
    const watchdog = mountStallWatchdogRoutes(webServer, {
      exoHome,
      nowFn: () => fakeNow,
      scanIntervalMs: 60_000,
      dispatchNudge: async (payload: Record<string, unknown>) => {
        nudges.push(payload);
        return { ok: true, deliveryId: `DL-${nudges.length}`, deliveryStatus: "sent_live" };
      },
      emitEvent: (name: string, payload: Record<string, unknown>) => events.push({ name, payload }),
    });
    cleanups.push(() => watchdog.dispose());

    // Zero running items -> zero background timer cost
    expect(watchdog.hasActiveTimer()).toBe(false);

    // 1. Track upstream task & downstream task (explicitly authorized + bound existing targetSessionId)
    const up = watchdog.trackItem({
      watchId: "up-research",
      label: "上游调研",
      stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
      nowMs: fakeNow,
    });
    expect(up.ok).toBe(true);
    expect(up.item.state).toBe("active");
    expect(watchdog.hasActiveTimer()).toBe(true);

    const down = watchdog.trackItem({
      watchId: "down-synth",
      label: "下游汇总综合",
      targetHostId: "dsh",
      targetSessionId: "sess-synth-1",
      autoNudge: true,
      userAuthorized: true,
      upstreamIds: ["up-research"],
      stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS, // 180s
      cooldownMs: DEFAULT_COOLDOWN_MS,              // 120s
      maxAutoNudges: DEFAULT_MAX_AUTO_NUDGES,       // 2
      nowMs: fakeNow,
    });
    expect(down.ok).toBe(true);
    expect(down.item.state).toBe("waiting_upstream");
    expect(down.item.mode).toBe("explicit_existing_nudge");
    expect(down.item.pendingUpstreamIds).toEqual(["up-research"]);

    // 2. Active upstream keeps heartbeating; downstream waits for 10 minutes -> NEVER false-stalled!
    for (let m = 1; m <= 5; m += 1) {
      fakeNow += 120_000;
      watchdog.recordHeartbeat({ watchId: "up-research", summary: `调研进度 ${m}/5`, nowMs: fakeNow });
      const scanRes = await watchdog.scanAll({ nowMs: fakeNow });
      expect(scanRes.actionCount).toBe(0);
      const st = watchdog.getStatus({ nowMs: fakeNow });
      const downItem = st.items.find((i: { watchId: string }) => i.watchId === "down-synth");
      expect(downItem?.state).toBe("waiting_upstream");
      expect(st.needsHumanCount).toBe(0);
      expect(nudges).toHaveLength(0);
    }

    // 3. Upstream completes at T_done -> downstream unblocked & clock starts from T_done (NOT createdAt!)
    const doneAt = fakeNow;
    const comp = watchdog.recordHeartbeat({
      watchId: "up-research",
      done: true,
      summary: "调研文档已落盘",
      nowMs: doneAt,
    });
    expect(comp.ok).toBe(true);
    expect(comp.unblockedDownstreams).toEqual(["down-synth"]);

    // 60s after upstream done (< 180s threshold): downstream is active, zero nudge
    fakeNow = doneAt + 60_000;
    const scanBeforeThreshold = await watchdog.scanAll({ nowMs: fakeNow });
    expect(scanBeforeThreshold.actionCount).toBe(0);
    expect(
      scanBeforeThreshold.status.items.find((i: { watchId: string }) => i.watchId === "down-synth")?.state,
    ).toBe("active");
    expect(nudges).toHaveLength(0);

    // 4. 185s after upstream done (>= 180s threshold): 1st controlled existing-session auto-nudge
    fakeNow = doneAt + 185_000;
    const scan1 = await watchdog.scanAll({ nowMs: fakeNow });
    expect(scan1.actionCount).toBe(1);
    expect(scan1.actions[0]?.action).toBe("auto_nudged");
    expect(nudges).toHaveLength(1);
    expect(nudges[0]?.targetHostId).toBe("dsh");
    expect(nudges[0]?.targetSessionId).toBe("sess-synth-1");
    expect(nudges[0]?.mode).toBe("existing");
    expect(nudges[0]?.allowCreateSession).toBe(false);
    expect(String(nudges[0]?.message || "")).toContain("up-research");
    expect(scan1.status.needsHumanCount).toBe(0);
    expect(scan1.status.humanAttentionRequired).toBe(false);
    expect(scan1.status.items.find((i: { watchId: string }) => i.watchId === "down-synth")?.state).toBe("stalled_auto_nudged");
    expect(events.some((e) => e.name === "watchdog.auto_nudged")).toBe(true);
    expect(events.some((e) => e.name === "watchdog.needs_human_rescue")).toBe(false);

    // 5. Cooldown protection: scanning 50s later (< 120s cooldown) must NOT re-nudge
    fakeNow += 50_000;
    const scanCool = await watchdog.scanAll({ nowMs: fakeNow });
    expect(scanCool.actionCount).toBe(0);
    expect(nudges).toHaveLength(1);
    expect(scanCool.status.needsHumanCount).toBe(0);

    // 6. After cooldown expires (+75s => 125s since 1st nudge), still silent -> 2nd existing-session nudge
    fakeNow += 75_000;
    const scan2 = await watchdog.scanAll({ nowMs: fakeNow });
    expect(scan2.actionCount).toBe(1);
    expect(scan2.actions[0]?.action).toBe("auto_nudged");
    expect(scan2.actions[0]?.attempt).toBe(2);
    expect(nudges).toHaveLength(2);
    expect(nudges[1]?.mode).toBe("existing");
    expect(scan2.status.needsHumanCount).toBe(0);

    // Still within 2nd nudge cooldown (+60s < 120s) -> wait before escalating
    fakeNow += 60_000;
    const scan2Cool = await watchdog.scanAll({ nowMs: fakeNow });
    expect(scan2Cool.actionCount).toBe(0);
    expect(scan2Cool.status.needsHumanCount).toBe(0);

    // 7. After 2nd nudge cooldown expires (+65s => 125s) with still no heartbeat -> escalates to needs_human_rescue
    fakeNow += 65_000;
    const scanEsc = await watchdog.scanAll({ nowMs: fakeNow });
    expect(scanEsc.actionCount).toBe(1);
    expect(scanEsc.actions[0]?.action).toBe("escalated_human_rescue");
    expect(nudges).toHaveLength(2);
    expect(scanEsc.status.needsHumanCount).toBe(1);
    expect(scanEsc.status.humanAttentionRequired).toBe(true);
    const rescueItem = scanEsc.status.needsHumanItems[0];
    expect(rescueItem.watchId).toBe("down-synth");
    expect(rescueItem.completedUpstreamIds).toEqual(["up-research"]);
    expect(rescueItem.autoNudgeCount).toBe(2);
    expect(rescueItem.idleSeconds).toBeGreaterThanOrEqual(430);
    expect(rescueItem.rescueReason).toContain("2/2");

    // Repeated scan while already escalated must be idempotent (no duplicate rescue events)
    const rescueEventsBefore = events.filter((e) => e.name === "watchdog.needs_human_rescue").length;
    expect(rescueEventsBefore).toBe(1);
    fakeNow += 60_000;
    const scanAgain = await watchdog.scanAll({ nowMs: fakeNow });
    expect(scanAgain.actionCount).toBe(0);
    expect(events.filter((e) => e.name === "watchdog.needs_human_rescue")).toHaveLength(1);

    // 8. Receiving a real heartbeat immediately clears stalled/rescue state back to active
    fakeNow += 5_000;
    const recov = watchdog.recordHeartbeat({
      watchId: "down-synth",
      summary: "已恢复产出蓝图第 2 节",
      source: "agent",
      nowMs: fakeNow,
    });
    expect(recov.ok).toBe(true);
    expect(recov.recoveredFromStall).toBe(true);
    expect(recov.item.state).toBe("active");
    expect(recov.item.autoNudgeCount).toBe(0);
    expect(watchdog.getStatus({ nowMs: fakeNow }).needsHumanCount).toBe(0);

    // 9. Silent self-healing recovery (nudge -> heartbeat before escalation) increments autoRecoveredCount
    fakeNow += 190_000;
    await watchdog.scanAll({ nowMs: fakeNow });
    expect(watchdog.getStatus({ nowMs: fakeNow }).items.find((i: { watchId: string }) => i.watchId === "down-synth")?.state).toBe("stalled_auto_nudged");
    fakeNow += 15_000;
    watchdog.recordHeartbeat({ watchId: "down-synth", summary: "戳醒后恢复工作", nowMs: fakeNow });
    const afterSelfHeal = watchdog.getStatus({ nowMs: fakeNow });
    expect(afterSelfHeal.stats.autoRecoveredCount).toBe(1);
    expect(afterSelfHeal.needsHumanCount).toBe(0);

    // 10. Completing last running item stops background timer (zero idle cost) and persists atomically
    watchdog.markCompleted({ watchId: "down-synth", summary: "全部完工", nowMs: fakeNow });
    expect(watchdog.hasActiveTimer()).toBe(false);

    const diskPath = join(exoHome, "tape", "watchdog-state.json");
    expect(existsSync(diskPath)).toBe(true);
    const saved = JSON.parse(readFileSync(diskPath, "utf8")) as { items: Array<{ watchId: string }>; stats: { totalAutoNudges: number } };
    expect(saved.items).toHaveLength(2);
    expect(saved.stats.totalAutoNudges).toBe(3);

    // Restoring from disk with zero running items keeps timer stopped
    const webServer2 = createHttpWebServerAdapter();
    const restored = mountStallWatchdogRoutes(webServer2, { exoHome, scanIntervalMs: 60_000 });
    cleanups.push(() => restored.dispose());
    expect(restored.hasActiveTimer()).toBe(false);
    expect(restored.getStatus().counts.done).toBe(2);
  });

  it("escalates immediately to needs_human_rescue when an authorized existing-session nudge fails due to offline host", async () => {
    const exoHome = makeTempDir("exo-watchdog-offline-");
    let fakeNow = Date.parse("2026-12-23T07:00:00.000Z");

    const webServer = createHttpWebServerAdapter();
    const watchdog = mountStallWatchdogRoutes(webServer, {
      exoHome,
      nowFn: () => fakeNow,
      scanIntervalMs: 0,
      dispatchNudge: async () => ({ ok: false, reason: "no_target_host", error: "目标宿主离线" }),
    });
    cleanups.push(() => watchdog.dispose());

    watchdog.trackItem({
      watchId: "offline-task",
      label: "离线宿主子任务",
      targetHostId: "offline-host",
      targetSessionId: "s-99",
      autoNudge: true,
      userAuthorized: true,
      stallThresholdMs: 30_000,
      nowMs: fakeNow,
    });

    fakeNow += 35_000;
    const scanRes = await watchdog.scanAll({ nowMs: fakeNow });
    expect(scanRes.actionCount).toBe(1);
    expect(scanRes.actions[0]?.action).toBe("escalated_human_rescue");
    expect(scanRes.status.needsHumanCount).toBe(1);
    expect(scanRes.status.needsHumanItems[0]?.lastNudgeError).toContain("目标宿主离线");
    expect(scanRes.status.needsHumanItems[0]?.rescueReason).toContain("静默自动叫醒失败");
  });

  it("shares a single source of truth with surface-routes taskGlass.lanes and respects home-screen attention restraint", async () => {
    const exoHome = makeTempDir("exo-watchdog-surface-");
    const wsDir = join(exoHome, "proj");
    mkdirSync(wsDir, { recursive: true });
    let fakeNow = Date.parse("2026-12-23T08:00:00.000Z");

    const webServer = createHttpWebServerAdapter();
    const watchdog = mountStallWatchdogRoutes(webServer, {
      exoHome,
      nowFn: () => fakeNow,
      scanIntervalMs: 0,
      dispatchNudge: async () => ({ ok: true, deliveryStatus: "sent_live" }),
    });
    const surface = mountSurfaceRoutes(webServer, {
      exoHome,
      nowFn: () => fakeNow,
      getWorkspaceDir: () => wsDir,
      getWatchdogStatus: (q: Record<string, unknown>) => watchdog.getStatus(q),
    });
    cleanups.push(() => surface.dispose());
    cleanups.push(() => watchdog.dispose());

    watchdog.trackItem({ watchId: "lane-up", label: "前置分析", workspaceDir: wsDir, stallThresholdMs: 120_000, nowMs: fakeNow });
    watchdog.trackItem({
      watchId: "lane-down",
      label: "下游综合",
      workspaceDir: wsDir,
      upstreamIds: ["lane-up"],
      targetHostId: "dsh",
      targetSessionId: "s-down",
      autoNudge: true,
      userAuthorized: true,
      stallThresholdMs: 60_000,
      cooldownMs: 30_000,
      maxAutoNudges: 1,
      nowMs: fakeNow,
    });

    surface.assemble({
      modules: ["glass"],
      workspaceDir: wsDir,
      taskGlass: {
        attentionState: "hands_off",
        goal: "多路协同任务",
        lastActionSummary: "前置分析运行中",
        lanes: [
          { id: "lane-up", name: "前置分析", status: "running", step: "扫描文档" },
          { id: "lane-down", name: "下游综合", status: "running", step: "等待前置交卷" },
        ],
      },
    });

    // Advance 90s (> surface default 60s): lane-down is waiting_upstream so it MUST NOT flip to stalled!
    fakeNow += 90_000;
    const snapWait = surface.getState(wsDir);
    const downLaneWait = snapWait.taskGlass.lanes.find((l: { id: string }) => l.id === "lane-down");
    expect(downLaneWait?.status).toBe("waiting");
    expect(downLaneWait?.watchdogState).toBe("waiting_upstream");
    expect(downLaneWait?.waitingOn).toEqual(["lane-up"]);

    // Home decision gate remains 0px hidden while waiting_upstream
    expect(
      computeHomeDecisionGate({ watchdogRescues: snapWait.taskGlass.watchdog?.needsHumanItems }).visible,
    ).toBe(false);

    // Upstream finishes -> 65s later downstream gets authorized existing-session auto-nudge (still does NOT nag human!)
    watchdog.markCompleted({ watchId: "lane-up", nowMs: fakeNow });
    fakeNow += 65_000;
    await watchdog.scanAll({ nowMs: fakeNow });

    const snapNudged = surface.getState(wsDir);
    const downLaneNudged = snapNudged.taskGlass.lanes.find((l: { id: string }) => l.id === "lane-down");
    expect(downLaneNudged?.watchdogState).toBe("stalled_auto_nudged");
    expect(downLaneNudged?.autoNudgeCount).toBe(1);
    expect(snapNudged.taskGlass.attentionState).not.toBe("need_human");
    expect(
      computeHomeDecisionGate({ watchdogRescues: snapNudged.taskGlass.watchdog?.needsHumanItems }).visible,
    ).toBe(false);

    // Cooldown expires (+35s) still silent -> escalates to needs_human_rescue -> promoted to lane[0] & opens human gate!
    fakeNow += 35_000;
    await watchdog.scanAll({ nowMs: fakeNow });
    const snapRescue = surface.getState(wsDir);
    expect(snapRescue.taskGlass.attentionState).toBe("need_human");
    expect(snapRescue.taskGlass.lanes[0]?.id).toBe("lane-down");
    expect(snapRescue.taskGlass.lanes[0]?.watchdogState).toBe("needs_human_rescue");
    expect(snapRescue.taskGlass.lanes[0]?.needsHumanRescue).toBe(true);
    const gateRescue = computeHomeDecisionGate({ watchdogRescues: snapRescue.taskGlass.watchdog?.needsHumanItems });
    expect(gateRescue.visible).toBe(true);
    expect(gateRescue.needHumanCount).toBe(1);
  });

  it("works end-to-end on live daemon via HTTP routes, MCP exo_bus, agent/manifest, strict existing-only sessionRelay nudge, and telemetry heartbeat", async () => {
    const root = makeTempDir("exo-watchdog-e2e-");
    const exoHome = join(root, "home");
    const wsDir = join(root, "workspace");
    mkdirSync(exoHome, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    // Start a mock target Harness RPC server exposing `session.sendMessage`
    const receivedNudges: Array<Record<string, unknown>> = [];
    const mockHost = await startHttpServer((req, res) => {
      if (req.url === "/rpc/send" && req.method === "POST") {
        let raw = "";
        req.setEncoding("utf8");
        req.on("data", (c) => { raw += c; });
        req.on("end", () => {
          const parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
          receivedNudges.push(parsed);
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: true, created: false, sessionId: parsed.sessionId || "sess-42", reply: "已收到并继续执行" }));
        });
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const daemon = await startExoskeletonDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir: exoHome,
      workspaceDir: wsDir,
      legacyEndpointPath: null,
      registerSignalHandlers: false,
      watchdogScanIntervalMs: 60_000,
    });
    cleanups.push(() => daemon.close());

    // Register mock host on daemon
    const regRes = await fetch(`${daemon.apiBase}/shell/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hostId: "mock-worker",
        hostName: "Mock Worker",
        capabilities: ["session.sendMessage"],
        provides: [{ id: "session.sendMessage", mode: "rpc", endpoint: `${mockHost.origin}/rpc/send` }],
      }),
    });
    expect(regRes.status).toBe(200);

    const callMcp = async (args: Record<string, unknown>) => {
      const resp = await fetch(`${daemon.origin}/api/exoskeleton/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: Math.floor(Math.random() * 100000),
          method: "tools/call",
          params: { name: "exo_bus", arguments: args },
        }),
      });
      expect(resp.status).toBe(200);
      const rpc = (await resp.json()) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } };
      return rpc.result;
    };

    const t0 = Date.now();
    // 0. Default track WITHOUT autoNudge & WITHOUT targetSessionId -> scan MUST NOT trigger mockHost or create any session!
    const trkPassive = await callMcp({
      op: "watchdog_track",
      watchId: "e2e-passive-no-sid",
      label: "默认被动无会话节点",
      workspaceDir: wsDir,
      targetHostId: "mock-worker",
      stallThresholdMs: 30_000,
      nowMs: t0,
    });
    expect(trkPassive.isError).not.toBe(true);
    const scannedPassive = await callMcp({ op: "watchdog_scan", nowMs: t0 + 35_000 });
    expect(scannedPassive.isError).not.toBe(true);
    expect(receivedNudges).toHaveLength(0);
    await callMcp({ op: "watchdog_untrack", watchId: "e2e-passive-no-sid", purge: true });

    // 1. Track with explicit userAuthorized existing-session nudge via MCP exo_bus
    const trk = await callMcp({
      op: "watchdog_track",
      watchId: "e2e-worker-1",
      label: "跨宿主实盘测试节点",
      workspaceDir: wsDir,
      targetHostId: "mock-worker",
      targetSessionId: "sess-42",
      autoNudge: true,
      userAuthorized: true,
      stallThresholdMs: 30_000,
      cooldownMs: 30_000,
      maxAutoNudges: 2,
      nowMs: t0,
    });
    expect(trk.isError).not.toBe(true);
    expect(trk.structuredContent.ok).toBe(true);

    // 2. Scan past threshold via MCP -> triggers REAL sessionRelay.sendToSession HTTP nudge strictly with mode="existing"!
    const scanned = await callMcp({ op: "watchdog_scan", nowMs: t0 + 35_000 });
    expect(scanned.isError).not.toBe(true);
    expect(scanned.structuredContent.actionCount).toBe(1);
    expect(receivedNudges).toHaveLength(1);
    expect(receivedNudges[0]?.sessionId).toBe("sess-42");
    expect(receivedNudges[0]?.mode).toBe("existing");
    expect(String(receivedNudges[0]?.message || "")).toContain("e2e-worker-1");

    // 3. Check GET /api/exoskeleton/agent/manifest reflects live watchdog snapshot & routes
    const manRes = await fetch(`${daemon.origin}/api/exoskeleton/agent/manifest`);
    expect(manRes.status).toBe(200);
    const manifest = (await manRes.json()) as {
      ok: boolean;
      liveSnapshot: { watchdog: { counts: { running: number; stalledAutoNudged: number }; stats: { totalAutoNudges: number } } };
      routes: { groups: { stallWatchdog: Array<{ path: string }> } };
    };
    expect(manifest.ok).toBe(true);
    expect(manifest.liveSnapshot.watchdog.counts.running).toBe(1);
    expect(manifest.liveSnapshot.watchdog.stats.totalAutoNudges).toBe(1);
    expect(manifest.routes.groups.stallWatchdog.some((r) => r.path === "/api/exoskeleton/watchdog/status")).toBe(true);

    // 4. Passive telemetry heartbeat for sess-42 recovers item automatically back to active
    const telRes = await fetch(`${daemon.origin}/api/exoskeleton/vitals/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "mock-worker",
        hookEvent: "PreInvocation",
        conversationId: "sess-42",
        event: { title: "恢复推理输出" },
      }),
    });
    expect(telRes.status).toBe(200);

    const statusAfterTel = await callMcp({ op: "watchdog_status", workspaceDir: wsDir });
    const itemAfterTel = (statusAfterTel.structuredContent.items as Array<{ watchId: string; state: string; autoNudgeCount: number }>)
      .find((i) => i.watchId === "e2e-worker-1");
    expect(itemAfterTel?.state).toBe("active");
    expect(itemAfterTel?.autoNudgeCount).toBe(0);

    // 5. Untrack via MCP -> zero running items & zero active timer
    const untrk = await callMcp({ op: "watchdog_untrack", watchId: "e2e-worker-1", purge: true });
    expect(untrk.isError).not.toBe(true);
    expect(daemon.stallWatchdog.hasActiveTimer()).toBe(false);

    // Verify GET /api/exoskeleton/watchdog/status returns clean 200 with passive_facts defaults
    const httpStatus = await fetch(`${daemon.origin}/api/exoskeleton/watchdog/status`);
    expect(httpStatus.status).toBe(200);
    const httpBody = (await httpStatus.json()) as { ok: boolean; mode: string; neverCreateSession: boolean; counts: { running: number } };
    expect(httpBody.ok).toBe(true);
    expect(httpBody.mode).toBe("passive_facts");
    expect(httpBody.neverCreateSession).toBe(true);
    expect(httpBody.counts.running).toBe(0);
  }, 25_000);
});
