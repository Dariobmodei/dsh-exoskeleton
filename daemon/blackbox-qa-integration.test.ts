import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KernelRuntime } from "../core/contracts.ts";
import { createKernel } from "../core/kernel.ts";
import { blackboxQaPart } from "../parts/blackbox-qa/index.ts";
import { blueprintBoardPart } from "../parts/blueprint-board/index.ts";

const tempDirs: string[] = [];
const kernels: KernelRuntime[] = [];

const makeTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "wb-blackbox-qa-int-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (kernels.length > 0) await kernels.pop()!.dispose();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("blackbox-qa + blueprint-board integration", () => {
  it("enforces separation of duties, version binding, verifier-driven auto-rework/escalation, and authorized auto-continue", async () => {
    const dir = makeTemp();
    const ticketsRoot = join(dir, ".workbench", "tickets");
    const timelineFile = join(dir, "timeline.jsonl");
    const kernel = await createKernel({
      workspaceDir: dir,
      timelinePath: timelineFile,
      parts: [blueprintBoardPart, blackboxQaPart],
    });
    kernels.push(kernel);

    // 1. Dispatch fix ticket with autoReworkOnFail (max 1) + autoContinueOnPass, and a dependent held follow-up ticket
    const tFix = (await kernel.handleTool("wb_ticket", {
      action: "quick",
      title: "修复跨项目确认归属",
      goal: "确保项目 B 的待决问题只留在 B。",
      autoReworkOnFail: true,
      maxReworkRounds: 1,
      autoContinueOnPass: true,
    })) as { ticketId: string };
    const tNext = (await kernel.handleTool("wb_ticket", {
      action: "quick",
      title: "继续下一项：生成汇总报告",
      goal: "在修复验收通过后自动解锁接单。",
      dependsOn: [tFix.ticketId],
      hold: true,
      autoContinueOnPass: true,
    })) as { ticketId: string };

    await kernel.handleTool("wb_ticket", { action: "start", ticketId: tFix.ticketId }, { actor: "worker.dev" });
    writeFileSync(join(dir, "fix.mjs"), "// real fix deliverable\n", "utf8");
    const subV1 = (await kernel.handleTool(
      "wb_submit",
      { ticketId: tFix.ticketId, usageGuide: "交付 v1，自称已测。", deliverables: ["fix.mjs"] },
      { actor: "worker.dev" },
    )) as { deliveryVersion: string; deliveredBy: string };
    expect(subV1.deliveryVersion).toBe("v1");
    expect(subV1.deliveredBy).toBe("worker.dev");

    // Developer CANNOT self-sign pass on their own delivery
    await expect(
      kernel.handleTool(
        "wb_review",
        { ticketId: tFix.ticketId, verdict: "pass", report: "我改完自己测过了。" },
        { actor: "worker.dev", role: "qa" },
      ),
    ).rejects.toThrow(/不能为自己提交的版本/);

    // Independent verifier fails v1 -> auto-reworked back to in-progress (round 1/1)
    const failV1 = (await kernel.handleTool(
      "wb_review",
      {
        ticketId: tFix.ticketId,
        verdict: "fail",
        testedVersion: "v1",
        environment: "隔离真实中枢",
        report: "在 B 提问后切到 A 仍可见问题，预期只在 B。",
      },
      { actor: "verifier.stranger", role: "qa" },
    )) as { autoReworked?: boolean; reworkCount?: number; remainingReworkRounds?: number };
    expect(failV1.autoReworked).toBe(true);
    expect(failV1.reworkCount).toBe(1);
    expect(failV1.remainingReworkRounds).toBe(0);
    expect(existsSync(join(ticketsRoot, "in-progress", tFix.ticketId, "ticket.md"))).toBe(true);

    // Developer delivers v2 -> old v1 verification is marked stale, and old testedVersion="v1" cannot pass v2
    const subV2 = (await kernel.handleTool(
      "wb_submit",
      { ticketId: tFix.ticketId, usageGuide: "交付 v2，已修好按 workspaceDir 路由。" },
      { actor: "worker.dev" },
    )) as { deliveryVersion: string; lastVerification?: { staleForCurrentVersion?: boolean } };
    expect(subV2.deliveryVersion).toBe("v2");
    expect(subV2.lastVerification?.staleForCurrentVersion).toBe(true);

    await expect(
      kernel.handleTool(
        "wb_review",
        { ticketId: tFix.ticketId, verdict: "pass", testedVersion: "v1", report: "拿旧版报告放行。" },
        { actor: "verifier.stranger", role: "qa" },
      ),
    ).rejects.toThrow(/旧版验收凭据不能直接放行新版/);

    // unverified verdict records environment gap without moving ticket to done
    const unv = (await kernel.handleTool(
      "wb_review",
      {
        ticketId: tFix.ticketId,
        verdict: "unverified",
        testedVersion: "v2",
        environment: "离线环境",
        uncoveredScope: ["真机通知栏"],
        report: "当前缺少真机，未能验证手机通知栏消卡。",
      },
      { actor: "verifier.stranger", role: "qa" },
    )) as { moved: boolean; verdict: string };
    expect(unv.moved).toBe(false);
    expect(unv.verdict).toBe("unverified");

    // Independent verifier passes v2 -> moves to done & auto-unlocks held tNext
    const passV2 = (await kernel.handleTool(
      "wb_review",
      {
        ticketId: tFix.ticketId,
        verdict: "pass",
        testedVersion: "v2",
        environment: "桌面隔离实测",
        coveredScope: ["A/B 项目确认隔离"],
        operations: ["在 B 发起问题", "检查 A 不显示"],
        report: "v2 在 A/B 双工作区实测通过，A 中零泄漏。",
      },
      { actor: "verifier.stranger", role: "qa" },
    )) as { moved: boolean; unlockedNextTickets?: string[]; verification?: { testedVersion: string; actor: string } };
    expect(passV2.moved).toBe(true);
    expect(passV2.unlockedNextTickets).toEqual([tNext.ticketId]);
    expect(passV2.verification?.testedVersion).toBe("v2");
    expect(passV2.verification?.actor).toBe("verifier.stranger");
    const nextMeta = JSON.parse(readFileSync(join(ticketsRoot, "backlog", tNext.ticketId, "meta.json"), "utf8"));
    expect(nextMeta.held).toBeUndefined();

    // Separate ticket failing beyond maxReworkRounds escalates cleanly to human question
    const tEsc = (await kernel.handleTool("wb_ticket", {
      action: "quick",
      title: "超限升级测试",
      goal: "达到最大返工后应交由人拍板。",
      autoReworkOnFail: true,
      maxReworkRounds: 1,
    })) as { ticketId: string };
    await kernel.handleTool("wb_ticket", { action: "start", ticketId: tEsc.ticketId }, { actor: "worker.dev" });
    await kernel.handleTool("wb_submit", { ticketId: tEsc.ticketId, usageGuide: "r1" }, { actor: "worker.dev" });
    await kernel.handleTool("wb_review", { ticketId: tEsc.ticketId, verdict: "fail", report: "第 1 次失败" }, { actor: "verifier.stranger", role: "qa" });
    await kernel.handleTool("wb_submit", { ticketId: tEsc.ticketId, usageGuide: "r2" }, { actor: "worker.dev" });
    const escRes = (await kernel.handleTool("wb_review", { ticketId: tEsc.ticketId, verdict: "fail", report: "第 2 次仍失败" }, { actor: "verifier.stranger", role: "qa" })) as {
      escalatedToHuman?: boolean;
      escalationQuestionId?: string;
    };
    expect(escRes.escalatedToHuman).toBe(true);
    expect(escRes.escalationQuestionId).toBeTruthy();
  });
});
