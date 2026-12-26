/** Pending question projection, history lookup, and questions.json mirror persistence. */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveWorkbenchDir, type TimelineEvent, type TimelineReaderWriter } from "../../core/contracts.ts";

export interface PendingQuestion {
  questionId: string;
  eventId: string;
  topic: string;
  question: string;
  options: string[];
  ticketId?: string;
  artifactVersion?: string;
  runId?: string;
  workflowId?: string;
  workspaceDir?: string;
  goal?: string;
  previousDecision?: string;
  changeSummary?: string;
  waitingImpact?: string;
  createdAt: string;
  actor: string;
  askedBy?: string;
}

export interface ResolvedQuestionRecord {
  questionId: string;
  eventId: string;
  topic: string;
  question: string;
  answer: string;
  actor: string;
  recordedAt: string;
  ticketId?: string;
  artifactVersion?: string;
  runId?: string;
  workflowId?: string;
  event: TimelineEvent;
}

export function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function syncQuestionsFile(workspaceDir: string | undefined, timeline: TimelineReaderWriter): void {
  if (!workspaceDir) return;
  try {
    const wbDir = resolveWorkbenchDir(workspaceDir);
    mkdirSync(wbDir, { recursive: true });
    const target = join(wbDir, "questions.json");
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(projectPendingQuestions(timeline), null, 2)}\n`, "utf8");
    try {
      renameSync(tmp, target);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  } catch { /* best-effort mirror */ }
}

// Only TimelineStore's immutable snapshot is reusable. Never expose cached
// arrays or their nested options through the mutable legacy projection.
const pendingByView = new WeakMap<readonly TimelineEvent[], PendingQuestion[]>();
const copyQuestions = (rows: PendingQuestion[]) => rows.map(q => ({ ...q, options: q.options.slice() }));

/** Scan timeline.jsonl for open `question` events not yet closed by a `decision`. */
export function projectPendingQuestions(timeline: TimelineReaderWriter): PendingQuestion[] {
  const events = timeline.readView?.() ?? timeline.readAll();
  const cached = pendingByView.get(events);
  if (cached) return copyQuestions(cached);
  const closedIds = new Set<string>();
  const questions: TimelineEvent[] = [];
  for (const ev of events) {
    if (ev.kind === "question") questions.push(ev);
    if (ev.kind !== "decision") continue;
    if (ev.supersedes) closedIds.add(ev.supersedes);
    const data = asRecord(ev.data);
    if (typeof data.questionId === "string" && data.questionId.trim()) closedIds.add(data.questionId.trim());
  }
  const open: PendingQuestion[] = [];
  for (const ev of questions) {
    const data = asRecord(ev.data);
    const qid = typeof data.questionId === "string" && data.questionId.trim() ? data.questionId.trim() : ev.id;
    if (closedIds.has(ev.id) || closedIds.has(qid)) continue;
    const options = Array.isArray(data.options)
      ? data.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
      : [];
    const askedBy = str(data.askedBy) || ev.actor;
    const artifactVersion = str(data.artifactVersion) || undefined;
    const runId = str(data.runId) || undefined;
    const workflowId = str(data.workflowId) || undefined;
    const workspaceDir = str(data.workspaceDir) || undefined;
    const goal = str(data.goal) || undefined;
    const previousDecision = str(data.previousDecision) || undefined;
    const changeSummary = str(data.changeSummary) || undefined;
    const waitingImpact = str(data.waitingImpact) || undefined;
    open.push({
      questionId: qid,
      eventId: ev.id,
      topic: ev.topic,
      question: typeof data.question === "string" && data.question.trim() ? data.question : ev.summary,
      options,
      ...(typeof data.ticketId === "string" && data.ticketId.trim() ? { ticketId: data.ticketId.trim() } : {}),
      ...(artifactVersion ? { artifactVersion } : {}),
      ...(runId ? { runId } : {}),
      ...(workflowId ? { workflowId } : {}),
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(goal ? { goal } : {}),
      ...(previousDecision ? { previousDecision } : {}),
      ...(changeSummary ? { changeSummary } : {}),
      ...(waitingImpact ? { waitingImpact } : {}),
      createdAt: ev.recordedAt,
      actor: ev.actor,
      askedBy,
    });
  }
  if (!Object.isFrozen(events)) return open;
  pendingByView.set(events, open);
  return copyQuestions(open);
}

/** Find historical question & its latest resolution decision (for cross-device idempotency & override). */
export function findQuestionHistory(
  timeline: TimelineReaderWriter,
  questionIdOrEventId: string,
): { question: PendingQuestion; latestDecision?: ResolvedQuestionRecord } | null {
  const key = questionIdOrEventId.trim();
  if (!key) return null;
  const events = timeline.readView?.() ?? timeline.readAll();
  let matchedQ: PendingQuestion | null = null;
  for (const ev of events) {
    if (ev.kind !== "question") continue;
    const data = asRecord(ev.data);
    const qid = str(data.questionId) || ev.id;
    if (qid !== key && ev.id !== key) continue;
    const options = Array.isArray(data.options)
      ? data.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
      : [];
    matchedQ = {
      questionId: qid,
      eventId: ev.id,
      topic: ev.topic,
      question: str(data.question) || ev.summary,
      options,
      ...(str(data.ticketId) ? { ticketId: str(data.ticketId) } : {}),
      ...(str(data.artifactVersion) ? { artifactVersion: str(data.artifactVersion) } : {}),
      ...(str(data.runId) ? { runId: str(data.runId) } : {}),
      ...(str(data.workflowId) ? { workflowId: str(data.workflowId) } : {}),
      ...(str(data.workspaceDir) ? { workspaceDir: str(data.workspaceDir) } : {}),
      ...(str(data.goal) ? { goal: str(data.goal) } : {}),
      ...(str(data.previousDecision) ? { previousDecision: str(data.previousDecision) } : {}),
      ...(str(data.changeSummary) ? { changeSummary: str(data.changeSummary) } : {}),
      ...(str(data.waitingImpact) ? { waitingImpact: str(data.waitingImpact) } : {}),
      createdAt: ev.recordedAt,
      actor: ev.actor,
      askedBy: str(data.askedBy) || ev.actor,
    };
    break;
  }
  if (!matchedQ) return null;
  let latestDecision: ResolvedQuestionRecord | undefined;
  for (const ev of events) {
    if (ev.kind !== "decision") continue;
    const data = asRecord(ev.data);
    const dQid = str(data.questionId);
    if (dQid !== matchedQ.questionId && ev.supersedes !== matchedQ.eventId) continue;
    const ans = str(data.answer) || ev.summary;
    latestDecision = {
      questionId: matchedQ.questionId,
      eventId: matchedQ.eventId,
      topic: matchedQ.topic,
      question: matchedQ.question,
      answer: ans,
      actor: ev.actor,
      recordedAt: ev.recordedAt,
      ...(matchedQ.ticketId ? { ticketId: matchedQ.ticketId } : {}),
      ...(str(data.artifactVersion) || matchedQ.artifactVersion ? { artifactVersion: str(data.artifactVersion) || matchedQ.artifactVersion } : {}),
      ...(matchedQ.runId ? { runId: matchedQ.runId } : {}),
      ...(matchedQ.workflowId ? { workflowId: matchedQ.workflowId } : {}),
      event: ev,
    };
  }
  if (latestDecision) latestDecision.event = structuredClone(latestDecision.event);
  return { question: matchedQ, latestDecision };
}
