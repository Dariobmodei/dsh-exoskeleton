/** Pending human arbitration questions backed by timeline.jsonl supersedes projection (+ questions.json mirror). */
import type { TimelineEvent, TimelineReaderWriter } from "../../core/contracts.ts";
import {
  asRecord,
  findQuestionHistory,
  projectPendingQuestions,
  str,
  syncQuestionsFile,
  type PendingQuestion,
  type ResolvedQuestionRecord,
} from "./ticket-question-store.ts";

export {
  findQuestionHistory,
  projectPendingQuestions,
  type PendingQuestion,
  type ResolvedQuestionRecord,
};

/** Record an unresolved ambiguity for arbitration without blocking parallel tickets. */
export function deferQuestion(
  timeline: TimelineReaderWriter,
  emit: (event: string, payload: unknown) => void,
  input: {
    topic?: unknown;
    question?: unknown;
    options?: unknown;
    ticketId?: unknown;
    artifactVersion?: unknown;
    runId?: unknown;
    workflowId?: unknown;
    goal?: unknown;
    previousDecision?: unknown;
    changeSummary?: unknown;
    waitingImpact?: unknown;
    actor?: string;
    workspaceDir?: string;
  },
): PendingQuestion & { event: TimelineEvent } {
  const question = typeof input.question === "string" ? input.question.trim() : "";
  if (!question) throw new Error("wb_ticket(defer) 需要非空的 question 问题文本");
  const topic = typeof input.topic === "string" && input.topic.trim() ? input.topic.trim() : "arbitration";
  const ticketId = typeof input.ticketId === "string" && input.ticketId.trim() ? input.ticketId.trim() : undefined;
  const artifactVersion = str(input.artifactVersion) || undefined;
  const runId = str(input.runId) || undefined;
  const workflowId = str(input.workflowId) || undefined;
  const workspaceDir = str(input.workspaceDir) || undefined;
  const goal = str(input.goal) || undefined;
  const previousDecision = str(input.previousDecision) || undefined;
  const changeSummary = str(input.changeSummary) || undefined;
  const waitingImpact = str(input.waitingImpact) || undefined;
  const options = Array.isArray(input.options)
    ? input.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0).map((o) => o.trim())
    : [];
  const questionId = `Q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const actor = input.actor?.trim() || "coordinator";
  const richFields = {
    ...(goal ? { goal } : {}),
    ...(previousDecision ? { previousDecision } : {}),
    ...(changeSummary ? { changeSummary } : {}),
    ...(waitingImpact ? { waitingImpact } : {}),
  };
  const data = {
    questionId,
    topic,
    question,
    options,
    askedBy: actor,
    ...(ticketId ? { ticketId } : {}),
    ...(artifactVersion ? { artifactVersion } : {}),
    ...(runId ? { runId } : {}),
    ...(workflowId ? { workflowId } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    ...richFields,
    resolved: false,
  };
  const event = timeline.append({ kind: "question", topic, actor, summary: question, data });
  syncQuestionsFile(input.workspaceDir, timeline);
  emit("question.opened", {
    event: "question.opened",
    questionId,
    eventId: event.id,
    topic,
    question,
    options,
    askedBy: actor,
    ...(ticketId ? { ticketId } : {}),
    ...(artifactVersion ? { artifactVersion } : {}),
    ...(runId ? { runId } : {}),
    ...(workflowId ? { workflowId } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    ...richFields,
    at: event.recordedAt,
    actor,
  });
  return {
    questionId,
    eventId: event.id,
    topic,
    question,
    options,
    ...(ticketId ? { ticketId } : {}),
    ...(artifactVersion ? { artifactVersion } : {}),
    ...(runId ? { runId } : {}),
    ...(workflowId ? { workflowId } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    ...richFields,
    createdAt: event.recordedAt,
    actor,
    askedBy: actor,
    event,
  };
}

/** Record human/coordinator's answer with idempotent receipt, explicit conflict override, and artifact version binding. */
export function resolveQuestion(
  timeline: TimelineReaderWriter,
  emit: (event: string, payload: unknown) => void,
  input: {
    questionId?: unknown;
    answer?: unknown;
    actor?: string;
    workspaceDir?: string;
    override?: boolean;
    currentArtifactVersion?: unknown;
    authoritativeArtifactVersion?: unknown;
    seenArtifactVersion?: unknown;
    confirmVersionChange?: boolean;
  },
): {
  resolved: boolean;
  questionId: string;
  answer: string;
  idempotent?: boolean;
  alreadyResolved?: boolean;
  conflict?: boolean;
  overridden?: boolean;
  versionChanged?: boolean;
  reason?: string;
  hint?: string;
  existingAnswer?: string;
  existingActor?: string;
  existingAt?: string;
  previousAnswer?: string;
  expectedVersion?: string;
  currentVersion?: string;
  artifactVersion?: string;
  ticketId?: string;
  runId?: string;
  workflowId?: string;
  workspaceDir?: string;
  event?: TimelineEvent;
} {
  const questionId = typeof input.questionId === "string" ? input.questionId.trim() : "";
  const answer = typeof input.answer === "string" ? input.answer.trim() : "";
  if (!questionId) throw new Error("wb_ticket(resolve_question) 需要非空的 questionId");
  if (!answer) throw new Error("wb_ticket(resolve_question) 需要非空的 answer 裁决内容");
  const history = findQuestionHistory(timeline, questionId);
  if (!history) throw new Error(`未找到待裁决问题：${questionId}`);

  const target = history.question;
  const actor = input.actor?.trim() || "human";
  const currentVersion = str(input.currentArtifactVersion) || str(input.authoritativeArtifactVersion) || undefined;
  const seenVersion = str(input.seenArtifactVersion) || undefined;
  const expectedVersion = target.artifactVersion || seenVersion;
  const workspaceDir = str(input.workspaceDir) || target.workspaceDir;

  if (expectedVersion && currentVersion && expectedVersion !== currentVersion && input.confirmVersionChange !== true) {
    return {
      resolved: false,
      versionChanged: true,
      conflict: true,
      reason: "artifact_version_changed",
      questionId: target.questionId,
      answer,
      expectedVersion,
      currentVersion,
      ...(target.ticketId ? { ticketId: target.ticketId } : {}),
      ...(target.runId ? { runId: target.runId } : {}),
      ...(target.workflowId ? { workflowId: target.workflowId } : {}),
      ...(workspaceDir ? { workspaceDir } : {}),
      hint: "对应成品已更新为新版本，旧选择不会静默迁到新版；请核对新版后显式传 confirmVersionChange: true 确认。",
    };
  }
  if (seenVersion && currentVersion && seenVersion !== currentVersion && input.confirmVersionChange !== true) {
    return {
      resolved: false,
      versionChanged: true,
      conflict: true,
      reason: "artifact_version_changed",
      questionId: target.questionId,
      answer,
      expectedVersion: seenVersion,
      currentVersion,
      ...(target.ticketId ? { ticketId: target.ticketId } : {}),
      ...(target.runId ? { runId: target.runId } : {}),
      ...(target.workflowId ? { workflowId: target.workflowId } : {}),
      ...(workspaceDir ? { workspaceDir } : {}),
      hint: "你在手机上看到的卡片版本与电脑当前最新成品版本不一致；请先刷新查看新版后再确认。",
    };
  }

  if (history.latestDecision) {
    const prev = history.latestDecision;
    if (prev.answer === answer && input.override !== true) {
      return {
        resolved: true,
        idempotent: true,
        alreadyResolved: true,
        questionId: target.questionId,
        answer: prev.answer,
        existingAnswer: prev.answer,
        existingActor: prev.actor,
        existingAt: prev.recordedAt,
        ...(prev.artifactVersion ? { artifactVersion: prev.artifactVersion } : {}),
        ...(target.ticketId ? { ticketId: target.ticketId } : {}),
        ...(target.runId ? { runId: target.runId } : {}),
        ...(target.workflowId ? { workflowId: target.workflowId } : {}),
        ...(workspaceDir ? { workspaceDir } : {}),
        event: prev.event,
      };
    }
    if (prev.answer !== answer && input.override !== true) {
      return {
        resolved: false,
        conflict: true,
        reason: "already_resolved_different_answer",
        questionId: target.questionId,
        answer,
        existingAnswer: prev.answer,
        existingActor: prev.actor,
        existingAt: prev.recordedAt,
        ...(prev.artifactVersion ? { artifactVersion: prev.artifactVersion } : {}),
        ...(target.ticketId ? { ticketId: target.ticketId } : {}),
        ...(target.runId ? { runId: target.runId } : {}),
        ...(target.workflowId ? { workflowId: target.workflowId } : {}),
        ...(workspaceDir ? { workspaceDir } : {}),
        hint: `该事项已于 ${prev.recordedAt} 生效（原决定：${prev.answer}）。如需更改决定，请显式传 override: true。`,
      };
    }
  }

  const isOverride = Boolean(history.latestDecision && input.override === true);
  const boundVersion = currentVersion || expectedVersion;
  const event = timeline.append({
    kind: "decision",
    topic: target.topic,
    actor,
    summary: isOverride
      ? `人类变更裁决 [${target.questionId}]：${answer}（原：${history.latestDecision!.answer}）`
      : `人类裁决 [${target.questionId}]：${answer}`,
    supersedes: target.eventId,
    data: {
      questionId: target.questionId,
      answer,
      resolved: true,
      ...(isOverride ? { override: true, previousAnswer: history.latestDecision!.answer, previousEventId: history.latestDecision!.event.id } : {}),
      ...(boundVersion ? { artifactVersion: boundVersion } : {}),
      ...(target.ticketId ? { ticketId: target.ticketId } : {}),
      ...(target.runId ? { runId: target.runId } : {}),
      ...(target.workflowId ? { workflowId: target.workflowId } : {}),
      ...(workspaceDir ? { workspaceDir } : {}),
    },
  });
  syncQuestionsFile(input.workspaceDir, timeline);
  emit("question.resolved", {
    event: "question.resolved",
    questionId: target.questionId,
    topic: target.topic,
    question: target.question,
    answer,
    ...(isOverride ? { override: true, previousAnswer: history.latestDecision!.answer } : {}),
    ...(boundVersion ? { artifactVersion: boundVersion } : {}),
    ...(target.ticketId ? { ticketId: target.ticketId } : {}),
    ...(target.runId ? { runId: target.runId } : {}),
    ...(target.workflowId ? { workflowId: target.workflowId } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    at: event.recordedAt,
    actor,
  });
  return {
    resolved: true,
    idempotent: false,
    ...(isOverride ? { overridden: true, previousAnswer: history.latestDecision!.answer } : {}),
    questionId: target.questionId,
    answer,
    ...(boundVersion ? { artifactVersion: boundVersion } : {}),
    ...(target.ticketId ? { ticketId: target.ticketId } : {}),
    ...(target.runId ? { runId: target.runId } : {}),
    ...(target.workflowId ? { workflowId: target.workflowId } : {}),
    ...(workspaceDir ? { workspaceDir } : {}),
    event,
  };
}

/** Auto-open a pending decision question when an agent emits `wb_sync(needDecision: true)` without an existing questionId. */
export function handleSyncQuestionEvent(
  timeline: TimelineReaderWriter,
  emit: (event: string, payload: unknown) => void,
  payload: unknown,
  workspaceDir?: string,
): (PendingQuestion & { event: TimelineEvent }) | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const rec = payload as Record<string, unknown>;
  const data = asRecord(rec.data);
  const needDecision = rec.needDecision === true || data.needDecision === true;
  if (!needDecision) return null;
  if (data.isReply === true || data.autoCaptured === true) return null;
  if (str(data.questionId) || str(rec.questionId)) return null;
  const question = str(rec.message) || str(rec.summary) || str(data.question);
  if (!question) return null;
  const topic = str(rec.topic) || str(data.topic) || "arbitration";
  const ticketId = str(rec.ticketId) || str(data.ticketId) || undefined;
  const options = Array.isArray(rec.options) ? rec.options : data.options;
  const actor = str(rec.actor) || str(rec.fromRole) || "agent";
  return deferQuestion(timeline, emit, { topic, question, options, ticketId, actor, workspaceDir });
}
