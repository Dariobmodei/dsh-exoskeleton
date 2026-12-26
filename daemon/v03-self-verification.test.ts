import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startExoskeletonDaemon } from "./server.mjs";

const tempDirs: string[] = [];
const runningDaemons: Array<{ close: () => Promise<void> }> = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function postJson(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

async function getJson(url: string) {
  const res = await fetch(url);
  return { status: res.status, data: await res.json() };
}

async function mcpCall(origin: string, name: string, args: Record<string, unknown>) {
  const { data } = await postJson(`${origin}/api/exoskeleton/mcp`, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return data?.result;
}

afterEach(async () => {
  while (runningDaemons.length > 0) {
    const d = runningDaemons.pop()!;
    await d.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("Exoskeleton v0.3 End-to-End Self-Verification (Sec 15-19 + Handoff Inbox + High-Privilege Surface)", () => {
  it("runs the full dual-workspace independent verification, human listening separation, idempotency, draft unadopt, handoff inbox, and custom card loop", async () => {
    const root = makeTemp("exo-v03-e2e-");
    const home = join(root, "home");
    const wsA = join(root, "Project-A");
    const wsB = join(root, "Project-B");
    mkdirSync(home, { recursive: true });
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });
    writeFileSync(join(wsA, "mix.json"), JSON.stringify({ track: "A-v1" }), "utf8");
    writeFileSync(join(wsB, "mix.json"), JSON.stringify({ track: "B-v1" }), "utf8");
    const editingFileB = join(wsB, "in-progress-draft.md");
    writeFileSync(editingFileB, "正在编辑的原始文稿，外部便笺不得改动。\n", "utf8");

    const daemon = await startExoskeletonDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir: home,
      workspaceDir: wsA,
      runtimeFilePath: join(home, "runtime.json"),
      legacyEndpointPath: null,
    });
    runningDaemons.push(daemon);
    const origin = daemon.origin;

    // Warm up workspace B while active stays on A
    await getJson(`${origin}/api/workbench-v2/state?workspaceDir=${encodeURIComponent(wsB)}`);

    // 1. In B, start a listening workflow with identical name and request human decision while desktop sits on A
    await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "workflow-loop",
      action: "define",
      args: {
        id: "mix-listen",
        title: "混音试听",
        domain: "music",
        targetFiles: ["mix.json"],
        steps: [{ id: "listen", kind: "human_gate", title: "试听选版", options: ["留第一版", "继续微调下一轮", "回退上一轮"] }],
      },
    });
    const started = (await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "workflow-loop",
      action: "start",
      args: { workflowId: "mix-listen" },
    })).data.data;
    const runId = started.run.runId;
    const round1 = (await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "workflow-loop",
      action: "run_round",
      args: { runId, skipBorrow: true, summary: "三版混音已生成，等待本人试听选择", requestHumanGate: true },
    })).data.data;
    expect(round1.status).toBe("waiting_human");
    const listenQuestionId = round1.pendingGate.questionId;

    // A must NOT see B's listening question; B sees it; mobile aggregates with explicit workspaceDir=wsB
    const stateA = (await getJson(`${origin}/api/workbench-v2/state?workspaceDir=${encodeURIComponent(wsA)}`)).data;
    const stateB = (await getJson(`${origin}/api/workbench-v2/state?workspaceDir=${encodeURIComponent(wsB)}`)).data;
    expect((stateA.questions || []).map((q: { topic: string }) => q.topic)).not.toContain("workflow:mix-listen");
    expect((stateB.questions || []).map((q: { topic: string }) => q.topic)).toContain("workflow:mix-listen");

    const mobStatus = (await getJson(`${origin}/api/exoskeleton/mobile/status`)).data;
    const mobListenQ = (mobStatus.questions || []).find((q: { questionId: string }) => q.questionId === listenQuestionId);
    expect(mobListenQ).toBeTruthy();
    expect(mobListenQ.workspaceDir.toLowerCase()).toBe(wsB.toLowerCase());

    // Attempting to conclude without human listening answer MUST be blocked and write ZERO long-term memory
    const blockedConclude = (await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "workflow-loop",
      action: "conclude",
      args: { runId, conclusion: "不得冒签的结论" },
    })).data;
    expect(blockedConclude.ok).toBe(false);
    expect(blockedConclude.reason).toBe("pending_human_decision");
    expect(existsSync(join(home, "cortex", "domains", "music.md"))).toBe(false);

    // 2. In B, dispatch a repair ticket + dependent next ticket: dev self-sign blocked -> verifier fail auto-reworks -> v2 verified pass auto-unlocks next ticket while listening stays untouched
    const tFix = (await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "wb_ticket",
      action: "quick",
      args: {
        title: "修复跨项目确认归属",
        goal: "修完交给独立验收者实操，通过后自动继续下一项。",
        autoReworkOnFail: true,
        maxReworkRounds: 2,
        autoContinueOnPass: true,
      },
    })).data.data;
    const tNext = (await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "wb_ticket",
      action: "quick",
      args: {
        title: "授权自动继续的下一项",
        goal: "修复验收通过后自动解锁。",
        dependsOn: [tFix.ticketId],
        hold: true,
        autoContinueOnPass: true,
      },
    })).data.data;

    await postJson(`${origin}/api/exoskeleton/organ/call`, { workspaceDir: wsB, organId: "wb_ticket", action: "start", args: { ticketId: tFix.ticketId, actor: "dev.alice" } });
    const sub1 = (await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "wb_submit",
      actor: "dev.alice",
      args: { ticketId: tFix.ticketId, usageGuide: "交付 v1" },
    })).data.data;
    expect(sub1.deliveryVersion).toBe("v1");

    // Developer self-sign pass MUST fail
    const selfSign = await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "wb_review",
      actor: "dev.alice",
      args: { ticketId: tFix.ticketId, verdict: "pass", report: "我自测过了" },
    });
    expect(selfSign.status).toBe(500);
    expect(String(selfSign.data.error || "")).toContain("不能为自己提交的版本");

    // Independent verifier fails v1 -> automatic rework without bothering human
    const failRes = (await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "wb_review",
      actor: "verifier.bob",
      args: { ticketId: tFix.ticketId, verdict: "fail", testedVersion: "v1", environment: "真实隔离中枢", report: "切到 A 仍见问题" },
    })).data.data;
    expect(failRes.autoReworked).toBe(true);
    expect(failRes.reworkCount).toBe(1);

    // Developer submits v2 -> independent verifier passes v2 -> tNext unlocked, listening still waiting for human, zero music preference added
    const sub2 = (await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "wb_submit",
      actor: "dev.alice",
      args: { ticketId: tFix.ticketId, usageGuide: "交付 v2" },
    })).data.data;
    expect(sub2.deliveryVersion).toBe("v2");
    expect(sub2.lastVerification?.staleForCurrentVersion).toBe(true);

    const passRes = (await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "wb_review",
      actor: "verifier.bob",
      args: { ticketId: tFix.ticketId, verdict: "pass", testedVersion: "v2", environment: "真实隔离中枢", report: "A/B 严格隔离，实测通过" },
    })).data.data;
    expect(passRes.moved).toBe(true);
    expect(passRes.unlockedNextTickets).toEqual([tNext.ticketId]);

    const stateBAfterFix = (await getJson(`${origin}/api/workbench-v2/state?workspaceDir=${encodeURIComponent(wsB)}`)).data;
    expect((stateBAfterFix.questions || []).some((q: { questionId: string }) => q.questionId === listenQuestionId)).toBe(true);
    expect(existsSync(join(home, "cortex", "domains", "music.md"))).toBe(false);

    // 3. Cross-device idempotency, conflict explicit override, and artifact version change guard
    const mobilePick1 = (await postJson(`${origin}/api/exoskeleton/mobile/approve`, {
      questionId: listenQuestionId,
      choice: "继续微调下一轮",
      actor: "human:mobile",
    })).data;
    expect(mobilePick1.ok).toBe(true);
    expect(mobilePick1.idempotent).toBe(false);

    // Desktop reconnect replays identical decision -> idempotent receipt, no duplicate execution
    const desktopReplay = (await postJson(`${origin}/api/exoskeleton/mobile/approve`, {
      questionId: listenQuestionId,
      choice: "继续微调下一轮",
      actor: "human:desktop",
    })).data;
    expect(desktopReplay.ok).toBe(true);
    expect(desktopReplay.idempotent).toBe(true);
    expect(desktopReplay.alreadyResolved).toBe(true);

    // Submitting a different decision without override -> conflict + existing decision shown
    const diffConflict = (await postJson(`${origin}/api/exoskeleton/mobile/approve`, {
      questionId: listenQuestionId,
      choice: "满意结束",
      actor: "human:desktop",
    })).data;
    expect(diffConflict.ok).toBe(false);
    expect(diffConflict.conflict).toBe(true);
    expect(diffConflict.existingAnswer).toBe("继续微调下一轮");

    // Explicit override succeeds with traceable previousAnswer
    const diffOverride = (await postJson(`${origin}/api/exoskeleton/mobile/approve`, {
      questionId: listenQuestionId,
      choice: "满意结束",
      override: true,
      actor: "human:desktop",
    })).data;
    expect(diffOverride.ok).toBe(true);
    expect(diffOverride.overridden).toBe(true);
    expect(diffOverride.previousAnswer).toBe("继续微调下一轮");

    // Version change guard: start second run, mutate mix.json on disk, verify stale decision is blocked
    const run2Id = (await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "workflow-loop",
      action: "start",
      args: { workflowId: "mix-listen" },
    })).data.data.run.runId;
    await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "workflow-loop",
      action: "run_round",
      args: { runId: run2Id, skipBorrow: true, summary: "新版试听", requestHumanGate: true },
    });
    writeFileSync(join(wsB, "mix.json"), JSON.stringify({ track: "B-v2-modified" }), "utf8");
    const staleChoice = (await postJson(`${origin}/api/exoskeleton/organ/call`, {
      workspaceDir: wsB,
      organId: "workflow-loop",
      action: "submit_human_feedback",
      args: { runId: run2Id, decision: "approve_finish", feedback: "留旧版" },
    })).data;
    expect(staleChoice.ok).toBe(false);
    expect(staleChoice.reason).toBe("artifact_version_changed");

    // 4. Blueprint draft separation & lossless unadopt via real Streamable-HTTP MCP
    await mcpCall(origin, "exo_organ", { op: "call", workspaceDir: wsB, organId: "wb_plan", action: "commit", args: { id: "sec-home", title: "首页视图", summary: "首屏默认清爽。" } });
    const dr1 = (await mcpCall(origin, "exo_organ", { op: "call", workspaceDir: wsB, organId: "wb_plan", action: "draft", args: { topic: "sec-home", summary: "互斥方案1：只显示待决" } })).structuredContent.data;
    const dr2 = (await mcpCall(origin, "exo_organ", { op: "call", workspaceDir: wsB, organId: "wb_plan", action: "draft", args: { topic: "sec-home", summary: "互斥方案2：全局项目总览" } })).structuredContent.data;
    const editTitle = (await mcpCall(origin, "exo_organ", { op: "call", workspaceDir: wsB, organId: "wb_plan", action: "commit", args: { id: "sec-home", title: "首页与待决视图", summary: "首屏先回答现在需要我吗。" } })).structuredContent.data;
    expect(editTitle.openDraftsForNode.map((d: { draftId: string }) => d.draftId)).toEqual([dr1.id, dr2.id]);
    await mcpCall(origin, "exo_organ", { op: "call", workspaceDir: wsB, organId: "wb_plan", action: "adopt_draft", args: { draftId: dr1.id, nodeId: "sec-home", mode: "merge" } });
    const unadoptRes = (await mcpCall(origin, "exo_organ", { op: "call", workspaceDir: wsB, organId: "wb_plan", action: "unadopt_draft", args: { draftId: dr1.id } })).structuredContent.data;
    expect(unadoptRes.reopened).toBe(true);
    expect(unadoptRes.node.title).toBe("首页与待决视图");
    expect(unadoptRes.node.summary).toBe("首屏先回答现在需要我吗。");

    // 5. Non-invasive cross-session handoff inbox: zero file mutation, honest queued status, idempotent resend, automatic liveCues discovery, and ack
    const beforeContent = readFileSync(editingFileB, "utf8");
    const handoff1 = (await mcpCall(origin, "exo_bus", {
      op: "handoff",
      targetWorkspaceDir: wsB,
      fromHost: "codex-design",
      title: "对齐随笔：交接便笺边界",
      message: "给同事递话和改对方桌上的稿子完全不同，请查阅后按需吸收。",
      idempotencyKey: "handoff-20261223-b",
    })).structuredContent;
    expect(handoff1.ok).toBe(true);
    expect(handoff1.deliveryStatus).toBe("queued_in_inbox");
    expect(handoff1.touchedTargetFiles).toBe(false);
    expect(readFileSync(editingFileB, "utf8")).toBe(beforeContent);

    const handoffDup = (await mcpCall(origin, "exo_bus", {
      op: "handoff",
      targetWorkspaceDir: wsB,
      fromHost: "codex-design",
      title: "对齐随笔：交接便笺边界",
      message: "给同事递话和改对方桌上的稿子完全不同，请查阅后按需吸收。",
      idempotencyKey: "handoff-20261223-b",
    })).structuredContent;
    expect(handoffDup.idempotent).toBe(true);

    // Recipient calls exo_exec(state) and naturally discovers unread handoff + nextHints without human prompting
    const bMcpState = (await mcpCall(origin, "exo_exec", { op: "state", workspaceDir: wsB })).structuredContent;
    expect(bMcpState.liveCues.unreadHandoffCount).toBe(1);
    expect(bMcpState.liveCues.unreadHandoffs[0].noteId).toBe(handoff1.noteId);
    expect(bMcpState.liveCues.nextHints.some((h: string) => h.includes("ack_handoff"))).toBe(true);

    const acked = (await mcpCall(origin, "exo_bus", { op: "ack_handoff", noteId: handoff1.noteId, actor: "antigravity-dev", reply: "已收到并对齐" })).structuredContent;
    expect(acked.ok).toBe(true);
    expect(acked.note.deliveryStatus).toBe("acked");
    const bMcpStateAfterAck = (await mcpCall(origin, "exo_exec", { op: "state", workspaceDir: wsB })).structuredContent;
    expect(bMcpStateAfterAck.liveCues.unreadHandoffCount).toBe(0);

    // 6. High-privilege Agent UI custom card orchestration isolated per workspace
    await mcpCall(origin, "exo_organ", {
      op: "assemble",
      workspaceDir: wsB,
      customCards: [
        {
          id: "mix-compare-b",
          title: "三版混音试听对比",
          badge: "需要你决定",
          tone: "warn",
          needHuman: true,
          summary: "三版均可打开切换，回退原文件已由独立验收验证一致。",
          artifactPath: "mix.json",
          actions: [{ label: "看预览", kind: "open_preview", primary: true }],
        },
      ],
    });
    const surfB = (await getJson(`${origin}/api/exoskeleton/surface/state?workspaceDir=${encodeURIComponent(wsB)}`)).data;
    const surfA = (await getJson(`${origin}/api/exoskeleton/surface/state?workspaceDir=${encodeURIComponent(wsA)}`)).data;
    expect(surfB.customCards.some((c: { id: string }) => c.id === "mix-compare-b")).toBe(true);
    expect(surfA.customCards.some((c: { id: string }) => c.id === "mix-compare-b")).toBe(false);
  });
});
