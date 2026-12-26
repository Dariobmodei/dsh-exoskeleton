import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startExoskeletonDaemon } from "./server.mjs";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function mcpCall(origin: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${origin}/api/exoskeleton/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const data = await res.json();
  return data?.result;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()!(); } catch {}
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

describe("Exoskeleton v0.3 Full Capabilities E2E (Preferences, Policies, Anti-Echo Review, Hand-Edit Guard)", () => {
  it("enforces physical separation of preferences vs ephemeral facts, scheduling/quiet/cost policies, anti-echo multi-review, and human hand-edit protection", async () => {
    const root = makeTemp("exo-v03-full-");
    const home = join(root, "home");
    const ws = join(root, "Project-Poster");
    mkdirSync(home, { recursive: true });
    mkdirSync(ws, { recursive: true });

    const daemon = await startExoskeletonDaemon({
      host: "127.0.0.1",
      port: 0,
      homeDir: home,
      workspaceDir: ws,
      runtimeFilePath: join(home, "runtime.json"),
      legacyEndpointPath: null,
    });
    cleanups.push(() => daemon.close());
    const origin = daemon.origin;

    // 1. Long-term Preference vs Ephemeral Fact Separation ("照上次的来，这次换成招生宣讲")
    const pref1 = (await mcpCall(origin, "exo_memory", {
      op: "save_preference",
      id: "poster-style",
      title: "宣讲与读书会海报视觉偏好",
      category: "style",
      appliesTo: ["*"],
      exceptions: ["音乐"],
      rules: ["清淡配色、字号清晰、留白充足", "导出高清 PDF + PNG"],
      preferredTools: { layout: "HTML-to-PDF" },
      costRule: "不额外花钱",
    })).structuredContent;
    expect(pref1.ok).toBe(true);

    const pref2 = (await mcpCall(origin, "exo_memory", {
      op: "save_preference",
      id: "music-style",
      title: "音乐听感专用偏好",
      category: "style",
      appliesTo: ["音乐"],
      rules: ["仅用于高解析耳机试听"],
    })).structuredContent;
    expect(pref2.ok).toBe(true);

    // Record ephemeral single-run facts from last time (reading club) -> MUST NOT leak into recallRecipe
    const eph = (await mcpCall(origin, "exo_memory", {
      op: "save_ephemeral",
      project: "读书会",
      runId: "run-reading-2026-11",
      facts: {
        date: "2026-11-15 19:00",
        location: "3楼B会议室",
        attendees: ["张三", "李四"],
        oneTimeAllowance: "允许临时调用收费短信通道一次",
        reviewConclusion: "上次海报已通过",
      },
    })).structuredContent;
    expect(eph.ok).toBe(true);
    expect(eph.isolatedInTape).toBe(true);

    // Recall for "招生宣讲": inherits poster-style, excludes music-style, zero ephemeral leakage, lists mustReverifyFields
    const recipe = (await mcpCall(origin, "exo_memory", {
      op: "recall_recipe",
      project: "招生宣讲",
    })).structuredContent;
    expect(recipe.ok).toBe(true);
    expect(recipe.inheritedPreferences.map((p: any) => p.id)).toEqual(["poster-style"]);
    expect(recipe.ephemeralIsolatedCount).toBe(1);
    expect(recipe.ephemeralInherited).toEqual([]);
    expect(JSON.stringify(recipe)).not.toContain("3楼B会议室");
    expect(JSON.stringify(recipe)).not.toContain("2026-11-15");
    expect(JSON.stringify(recipe)).not.toContain("收费短信通道");
    expect(recipe.mustReverifyFields.length).toBeGreaterThanOrEqual(4);

    // Recall for "音乐": exception excludes poster-style, inherits music-style
    const musicRecipe = (await mcpCall(origin, "exo_memory", {
      op: "recall_recipe",
      project: "音乐",
    })).structuredContent;
    expect(musicRecipe.inheritedPreferences.map((p: any) => p.id)).toEqual(["music-style"]);

    // Revoking a preference immediately removes it from future recalls
    const revoked = (await mcpCall(origin, "exo_memory", { op: "revoke_preference", id: "music-style" })).structuredContent;
    expect(revoked.ok).toBe(true);
    const musicAfterRevoke = (await mcpCall(origin, "exo_memory", { op: "recall_recipe", project: "音乐" })).structuredContent;
    expect(musicAfterRevoke.inheritedPreferences).toHaveLength(0);

    // 2. Scheduling Rules, Quiet Window & Cost/Resource Bounds
    const setPol = (await mcpCall(origin, "exo_bus", {
      op: "set_policy",
      action: "add_rule",
      rule: {
        id: "rule-proj-a",
        project: "项目A",
        mode: "wait_human_after_done",
        text: "项目A 跑完这一步先等我看一眼再继续；优先用指定强模型，不许擅自降级",
        preferredModel: "pro",
        allowAutoFallback: false,
      },
      quietWindow: {
        enabled: true,
        untilIso: new Date(Date.now() + 3600_000).toISOString(),
        label: "专注写作到今晚 10 点",
        allowImmediateKinds: ["outage", "critical_error"],
      },
      resourceBounds: {
        noExtraCost: true,
        confirmBeforeExternalShare: true,
      },
    })).structuredContent;
    expect(setPol.ok).toBe(true);

    // Project A finishes step and pauses for human review; Project B keeps running unaffected
    const evalA = (await mcpCall(origin, "exo_bus", {
      op: "check_policy",
      project: "项目A",
    })).structuredContent;
    expect(evalA.allowed).toBe(true);
    expect(evalA.waitHumanAfterDone).toBe(true);

    const evalB = (await mcpCall(origin, "exo_bus", {
      op: "check_policy",
      project: "项目B",
    })).structuredContent;
    expect(evalB.allowed).toBe(true);
    expect(evalB.waitHumanAfterDone).toBe(false);

    // Preferred model unavailable -> blocks silent fallback when allowAutoFallback=false
    const evalFallback = (await mcpCall(origin, "exo_bus", {
      op: "check_policy",
      project: "项目A",
      model: "pro",
      modelUnavailable: true,
    })).structuredContent;
    expect(evalFallback.allowed).toBe(false);
    expect(evalFallback.reason).toBe("model_unavailable_wait");

    // Paid external service blocked by noExtraCost; free steps continue
    const evalPaid = (await mcpCall(origin, "exo_bus", {
      op: "check_policy",
      project: "项目B",
      estimatedCost: 0.5,
      provider: "paid-sms",
    })).structuredContent;
    expect(evalPaid.allowed).toBe(false);
    expect(evalPaid.reason).toBe("extra_cost_blocked");
    expect(evalPaid.continueFreeSteps).toBe(true);

    // Quiet window holds normal alerts without pausing background work, while outage passes immediately
    const held1 = (await mcpCall(origin, "exo_bus", {
      op: "notify_policy",
      project: "项目A",
      kind: "decision_needed",
      title: "配色二选一",
      summary: "蓝白 vs 暖灰",
    })).structuredContent;
    expect(held1.deliverNow).toBe(false);
    expect(held1.heldForDigest).toBe(true);
    expect(held1.pausedBackgroundWork).toBe(false);

    const held2 = (await mcpCall(origin, "exo_bus", {
      op: "notify_policy",
      project: "项目B",
      kind: "progress",
      title: "草稿已生成",
      summary: "等待复核",
    })).structuredContent;
    expect(held2.heldForDigest).toBe(true);

    const outage = (await mcpCall(origin, "exo_bus", {
      op: "notify_policy",
      project: "项目A",
      kind: "outage",
      title: "本地磁盘空间不足",
      summary: "写入失败需立刻处理",
    })).structuredContent;
    expect(outage.deliverNow).toBe(true);
    expect(outage.heldForDigest).toBe(false);

    // 10pm digest preserves per-project details separately
    const digest = (await mcpCall(origin, "exo_bus", { op: "quiet_digest", consume: true })).structuredContent;
    expect(digest.totalCount).toBe(2);
    expect(digest.projectCount).toBe(2);
    expect(digest.byProject["项目A"]).toHaveLength(1);
    expect(digest.byProject["项目B"]).toHaveLength(1);

    // 3. Multi-Reviewer Anti-Echo Comparison (same model twice vs 2 independent models with conflict + unresponsive reviewer)
    const sameModelEcho = (await mcpCall(origin, "exo_organ", {
      op: "review_compare",
      workspaceDir: ws,
      topic: "宣讲海报初稿核查",
      reviews: [
        { reviewerId: "pass-1", hostId: "dsh", model: "deepseek-chat", summary: "看起来不错", claims: [{ field: "日期", value: "12月25日", citation: "poster.md:3" }] },
        { reviewerId: "pass-2", hostId: "dsh", model: "deepseek-chat", summary: "我也觉得不错", claims: [{ field: "日期", value: "12月25日", citation: "poster.md:3" }] },
      ],
    })).structuredContent;
    expect(sameModelEcho.ok).toBe(true);
    expect(sameModelEcho.compare.sameModelMultiPass).toBe(true);
    expect(sameModelEcho.compare.independentMultiModel).toBe(false);
    expect(sameModelEcho.compare.honestyNotice).toContain("同一模型");

    const independentConflict = (await mcpCall(origin, "exo_organ", {
      op: "review_compare",
      workspaceDir: ws,
      topic: "宣讲时间地点双模型独立复核",
      reviews: [
        { reviewerId: "rev-gemini", hostId: "antigravity", model: "gemini-pro", claims: [{ field: "时间", value: "12月25日 14:00", citation: "海报第2行" }, { field: "地点", value: "报告厅A", citation: "海报第3行" }] },
        { reviewerId: "rev-ds", hostId: "dsh", model: "deepseek-r1", claims: [{ field: "时间", value: "12月26日 14:00", citation: "报名表第1行" }, { field: "地点", value: "报告厅A", citation: "报名表第2行" }] },
        { reviewerId: "rev-codex", hostId: "codex", model: "gpt-5", status: "timeout" },
      ],
    })).structuredContent;
    expect(independentConflict.ok).toBe(true);
    expect(independentConflict.compare.independentMultiModel).toBe(true);
    expect(independentConflict.compare.sameModelMultiPass).toBe(false);
    expect(independentConflict.compare.autoDecidedByVote).toBe(false);
    expect(independentConflict.compare.needsHumanDecision).toBe(true);
    expect(independentConflict.compare.agreements.map((a: any) => a.field)).toEqual(["地点"]);
    expect(independentConflict.compare.conflicts).toHaveLength(1);
    expect(independentConflict.compare.conflicts[0].field).toBe("时间");
    expect(independentConflict.compare.conflicts[0].positions).toHaveLength(2);
    expect(independentConflict.compare.incompleteReviewers).toHaveLength(1);
    expect(independentConflict.compare.incompleteReviewers[0].status).toBe("timeout");

    // 4. Human Hand-Edit Overwrite Guard
    const posterFile = join(ws, "poster-draft.md");
    writeFileSync(posterFile, "# 招生宣讲海报\n时间：12月25日 14:00\n", "utf8");
    const tracked = (await mcpCall(origin, "exo_exec", {
      op: "artifact_track",
      workspaceDir: ws,
      filePath: "poster-draft.md",
      actor: "agent",
    })).structuredContent;
    expect(tracked.ok).toBe(true);
    expect(tracked.artifact.currentVersionId).toBe("v1");

    // Clean check before human edit passes
    const cleanCheck = (await mcpCall(origin, "exo_exec", {
      op: "artifact_check",
      workspaceDir: ws,
      filePath: "poster-draft.md",
      expectedVersion: "v1",
    })).structuredContent;
    expect(cleanCheck.humanModified).toBe(false);
    expect(cleanCheck.overwriteBlocked).toBe(false);

    // Human manually edits the file on disk
    writeFileSync(posterFile, "# 招生宣讲海报（人工定稿）\n时间：12月26日 15:00\n", "utf8");

    // Stale agent job expecting v1 is physically blocked and file is promoted to v2
    const staleCheck = (await mcpCall(origin, "exo_exec", {
      op: "artifact_check",
      workspaceDir: ws,
      filePath: "poster-draft.md",
      expectedVersion: "v1",
    })).structuredContent;
    expect(staleCheck.humanModified).toBe(true);
    expect(staleCheck.overwriteBlocked).toBe(true);
    expect(staleCheck.currentVersionId).toBe("v2");
    expect(staleCheck.lastAuthor).toBe("human_hand_edit");

    // Live state cues + GET /policies + GET /review/compare endpoints
    const getPol = (await mcpCall(origin, "exo_bus", { op: "policies" })).structuredContent;
    expect(getPol.ok).toBe(true);
    expect(getPol.scheduleRules).toHaveLength(1);
    expect(getPol.resourceBounds.noExtraCost).toBe(true);

    const getCompares = (await mcpCall(origin, "exo_organ", { op: "review_compare", workspaceDir: ws })).structuredContent;
    expect(getCompares.ok).toBe(true);
    expect(getCompares.items.length).toBeGreaterThanOrEqual(2);

    const stateRes = (await mcpCall(origin, "exo_exec", { op: "state", workspaceDir: ws })).structuredContent;
    expect(stateRes.liveCues.nextHints.some((h: string) => h.includes("多方独立复核存在分歧"))).toBe(true);
    expect(stateRes.liveCues.nextHints.some((h: string) => h.includes("不要额外花钱"))).toBe(true);
    expect(stateRes.liveCues.nextHints.some((h: string) => h.includes("专注时段"))).toBe(true);
  }, 20_000);
});
