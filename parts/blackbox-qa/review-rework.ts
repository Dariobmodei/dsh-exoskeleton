/** Finalize-hook execution with conflict rollback, plus verifier-driven auto-rework and human escalation. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  formatReviewMarkdown,
  readTicketMeta,
  renameWithRetry,
  type BlackboxReview,
} from "./validator.ts";
import {
  recordAndEmitReview,
  writeMetaAtomicRaw,
  type SubmitBlackboxReviewInput,
  type SubmitBlackboxReviewResult,
  type VerificationSlotRecord,
} from "./review-helpers.ts";

export interface FinalizeHooksParams {
  input: SubmitBlackboxReviewInput;
  ticketId: string;
  actor: string;
  workspaceDir: string;
  sourceDir: string;
  doneDir: string;
  ticketDir: string;
  sourceReviewPath: string;
  prevReview: string | undefined;
  meta: Record<string, unknown> | undefined;
  review: BlackboxReview;
  blueprintCheck: string;
  evidenceImages: string[];
  requestedTestedVersion: string;
  verificationRecord: VerificationSlotRecord;
}

export async function runFinalizeHooks(
  p: FinalizeHooksParams,
): Promise<{ merged: boolean; mergeDetail?: string; blockedResult?: SubmitBlackboxReviewResult }> {
  const {
    input, ticketId, actor, workspaceDir, sourceDir, doneDir, ticketDir, sourceReviewPath,
    prevReview, meta, review, blueprintCheck, evidenceImages, requestedTestedVersion, verificationRecord,
  } = p;
  let merged = false;
  let mergeDetail: string | undefined;
  if (!Array.isArray(input.finalizeHooks) || input.finalizeHooks.length === 0) {
    return { merged, mergeDetail };
  }
  try {
    for (const hook of input.finalizeHooks) {
      const hookRes = await hook({ ticketId, workspaceDir, ticketDir, meta });
      if (!hookRes) continue;
      if (!hookRes.ok) {
        renameWithRetry(doneDir, sourceDir);
        const conflictNote = `\n\n## 结单合入阻断说明\n\n${hookRes.detail || "主仓合入失败，工单暂留待验区。"}`;
        const blockedReport = `${review.report}${conflictNote}`;
        const blockedMarkdown = formatReviewMarkdown({
          verdict: "blocked",
          missingBlocks: review.missingBlocks,
          report: blockedReport,
        });
        writeFileSync(sourceReviewPath, blockedMarkdown, "utf8");
        const blockedVerif: VerificationSlotRecord = {
          ...verificationRecord,
          verdict: "blocked",
          reviewPath: relative(workspaceDir, sourceReviewPath).replaceAll("\\", "/"),
        };
        if (meta && existsSync(join(sourceDir, "meta.json"))) {
          const curM = readTicketMeta(sourceDir) ?? meta;
          const prevList = Array.isArray(curM.verifications) ? (curM.verifications as VerificationSlotRecord[]) : [];
          writeMetaAtomicRaw(join(sourceDir, "meta.json"), {
            ...curM,
            lastVerification: blockedVerif,
            verifications: [...prevList.slice(0, -1), blockedVerif],
          });
        }
        return {
          merged: false,
          mergeDetail: hookRes.detail,
          blockedResult: recordAndEmitReview({
            input,
            ticketId,
            actor,
            verdict: "blocked",
            requestedVerdict: review.verdict,
            missingBlocks: review.missingBlocks,
            report: blockedReport,
            reviewMarkdown: blockedMarkdown,
            reviewPath: sourceReviewPath,
            ticketDir: sourceDir,
            moved: false,
            merged: false,
            conflict: Boolean(hookRes.conflict),
            mergeDetail: hookRes.detail,
            blueprintCheck: blueprintCheck || undefined,
            evidenceImages: evidenceImages.length > 0 ? evidenceImages : undefined,
            testedVersion: requestedTestedVersion,
            verification: blockedVerif,
          }),
        };
      }
      if (hookRes.merged) merged = true;
      if (hookRes.detail) mergeDetail = hookRes.detail;
    }
  } catch (err) {
    if (existsSync(doneDir) && !existsSync(sourceDir)) renameWithRetry(doneDir, sourceDir);
    if (prevReview !== undefined) writeFileSync(sourceReviewPath, prevReview, "utf8");
    else rmSync(sourceReviewPath, { force: true });
    throw err;
  }
  return { merged, mergeDetail };
}

export interface AutoReworkParams {
  input: SubmitBlackboxReviewInput;
  ticketsRoot: string;
  workspaceDir: string;
  sourceDir: string;
  ticketId: string;
  actor: string;
  nowIso: string;
  meta: Record<string, unknown>;
  review: BlackboxReview;
  requestedTestedVersion: string;
  verificationRecord: VerificationSlotRecord;
  reworkCount: number;
}

export interface AutoReworkOutcome {
  ticketDir: string;
  autoReworked: boolean;
  reworkCount: number;
  remainingReworkRounds?: number;
  escalatedToHuman: boolean;
  stalledNoNewEvidence?: boolean;
  escalationQuestionId?: string;
  hint: string;
}

function failureSignature(report: string, missingBlocks?: string[]): string {
  const normReport = String(report || "")
    .toLowerCase()
    .replace(/v\d+|第\s*\d+\s*轮|第\s*\d+\s*次/g, "")
    .replace(/[\s,，。.:：;；!！?？()（）【】[\]「」"'`]+/g, " ")
    .trim()
    .slice(0, 140);
  const normMissing = Array.isArray(missingBlocks)
    ? missingBlocks.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean).sort().join("|")
    : "";
  return `${normMissing}::${normReport}`;
}

export function handleAutoReworkOrEscalate(p: AutoReworkParams): AutoReworkOutcome {
  const {
    input, ticketsRoot, workspaceDir, sourceDir, ticketId, actor, nowIso,
    meta, review, requestedTestedVersion, verificationRecord,
  } = p;
  let { reworkCount } = p;
  const maxRounds = typeof meta.maxReworkRounds === "number" && Number.isFinite(meta.maxReworkRounds) && meta.maxReworkRounds >= 1
    ? Math.min(10, Math.floor(meta.maxReworkRounds))
    : 3;

  // Draft ev-17: detect stalled rework where consecutive failures produce zero new evidence
  const curSig = failureSignature(review.report, review.missingBlocks);
  const priorFails = (Array.isArray(meta.verifications) ? (meta.verifications as VerificationSlotRecord[]) : [])
    .filter((v) => v && v.verdict === "fail" && v.id !== verificationRecord.id);
  const lastPriorFail = priorFails.length > 0 ? priorFails[priorFails.length - 1] : null;
  const prevSig = lastPriorFail ? failureSignature(lastPriorFail.reportSummary) : "";
  const stalledNoNewEvidence = Boolean(
    reworkCount >= 1 && lastPriorFail && prevSig && curSig && (
      prevSig === curSig ||
      (prevSig.split("::")[1] && curSig.split("::")[1] && prevSig.split("::")[1] === curSig.split("::")[1])
    ),
  );

  if (reworkCount < maxRounds && !stalledNoNewEvidence) {
    const inProgressRoot = join(ticketsRoot, "in-progress");
    const reworkDir = join(inProgressRoot, ticketId);
    mkdirSync(inProgressRoot, { recursive: true });
    renameWithRetry(sourceDir, reworkDir);
    reworkCount += 1;
    const remainingReworkRounds = Math.max(0, maxRounds - reworkCount);
    const ticketMdPath = join(reworkDir, "ticket.md");
    const existingMd = existsSync(ticketMdPath) ? readFileSync(ticketMdPath, "utf8") : "";
    const marker = "## 返工记录";
    const lead = existingMd.length > 0 && !existingMd.endsWith("\n") ? "\n" : "";
    const shortFail = review.report.trim().replace(/\s+/g, " ").slice(0, 260);
    const entry = `- [${nowIso}] [独立验收退回 · 版本 ${requestedTestedVersion} · 第 ${reworkCount}/${maxRounds} 轮] ${shortFail}\n`;
    appendFileSync(ticketMdPath, existingMd.includes(marker) ? `${lead}${entry}` : `${lead}\n${marker}\n\n${entry}`, "utf8");
    const curMeta = readTicketMeta(reworkDir) ?? meta;
    const updatedVerif: VerificationSlotRecord = {
      ...verificationRecord,
      reviewPath: relative(workspaceDir, join(reworkDir, "review.md")).replaceAll("\\", "/"),
    };
    const prevList = Array.isArray(curMeta.verifications) ? (curMeta.verifications as VerificationSlotRecord[]) : [];
    writeMetaAtomicRaw(join(reworkDir, "meta.json"), {
      ...curMeta,
      reworkCount,
      ticketPath: relative(workspaceDir, ticketMdPath).replaceAll("\\", "/"),
      lastVerification: updatedVerif,
      verifications: [...prevList.slice(0, -1), updatedVerif],
    });
    input.emit("ticket.reworked", {
      ticketId,
      reworkCount,
      remainingReworkRounds,
      reason: shortFail,
      actor,
      autoReworked: true,
      column: "in-progress",
      dir: reworkDir,
    });
    return {
      ticketDir: reworkDir,
      autoReworked: true,
      reworkCount,
      remainingReworkRounds,
      escalatedToHuman: false,
      hint: `独立验收未通过，已自动退回施工（第 ${reworkCount}/${maxRounds} 轮），修复后请由开发重新 wb_submit 提交新版本再验。`,
    };
  }

  const escalationQuestionId = `Q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const shortFail = review.report.trim().replace(/\s+/g, " ").slice(0, 240);
  const qText = stalledNoNewEvidence
    ? `工单 ${ticketId} 连续两轮出现相同失败症状、证据未再增长（版本 ${requestedTestedVersion}）：${shortFail}。已提前暂停自动返工，请拍板下一步处理方式。`
    : `工单 ${ticketId} 已连续自动返工 ${reworkCount} 次仍未通过独立验收（版本 ${requestedTestedVersion}）：${shortFail}。请拍板下一步处理方式。`;
  const options = ["补充线索后继续修", "调整目标或改由人工接手", "暂缓该任务"];
  const goal = typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : `完成工单 ${ticketId}`;
  const changeSummary = stalledNoNewEvidence
    ? `第 ${reworkCount + 1} 次独立验收与上轮失败症状一致，未产生新进展。`
    : `已达最大自动返工轮次（${maxRounds} 轮）仍未通过独立验收。`;
  const waitingImpact = `仅暂停工单 ${ticketId} 的后续自动返工，其他独立任务与项目照常继续。`;
  const qEv = input.timeline.append({
    kind: "question",
    topic: `rework:${ticketId}`,
    actor,
    summary: qText,
    data: {
      questionId: escalationQuestionId,
      topic: `rework:${ticketId}`,
      question: qText,
      options,
      ticketId,
      artifactVersion: requestedTestedVersion,
      workspaceDir,
      goal,
      changeSummary,
      waitingImpact,
      stalledNoNewEvidence,
      askedBy: actor,
      resolved: false,
    },
  });
  input.emit("question.opened", {
    event: "question.opened",
    questionId: escalationQuestionId,
    eventId: qEv.id,
    topic: `rework:${ticketId}`,
    question: qText,
    options,
    ticketId,
    artifactVersion: requestedTestedVersion,
    workspaceDir,
    goal,
    changeSummary,
    waitingImpact,
    stalledNoNewEvidence,
    askedBy: actor,
    at: qEv.recordedAt,
    actor,
  });
  return {
    ticketDir: sourceDir,
    autoReworked: false,
    reworkCount,
    escalatedToHuman: true,
    ...(stalledNoNewEvidence ? { stalledNoNewEvidence: true } : {}),
    escalationQuestionId,
    hint: stalledNoNewEvidence
      ? `检测到连续两轮失败症状相同、证据不再增长，已提前暂停自动返工并提交人类待决问题 ${escalationQuestionId}。`
      : `自动返工已达上限（${maxRounds} 轮），已提交人类待决问题 ${escalationQuestionId} 等待拍板。`,
  };
}
