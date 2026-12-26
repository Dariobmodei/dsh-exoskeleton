import { submissionRecord } from "../../core/room-record.ts";
/** Ticket delivery submission, manual rework, and live human intervention actions. */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { BoardHelpers } from "./ticket-actions.ts";
import {
  assertTicketId, sanitizePrefix, writeMetaAtomic,
  type InterveneDelivery, type InterveneResult, type TicketMeta,
} from "./ticket-packet.ts";

function findMissingLocalDeliverables(workspaceDir: string, deliverables?: string[]): string[] {
  if (!Array.isArray(deliverables) || deliverables.length === 0) return [];
  const missing: string[] = [];
  for (const raw of deliverables) {
    const item = typeof raw === "string" ? raw.trim() : "";
    if (!item || /^https?:\/\//i.test(item)) continue;
    // Treat strings containing path separator or file extension as local deliverable paths to verify
    if (!/[\\/]|\.[a-z0-9]{1,8}$/i.test(item)) continue;
    const abs = isAbsolute(item) ? item : resolve(workspaceDir, item);
    if (!existsSync(abs)) missing.push(item);
  }
  return missing;
}

export function submitTicket(
  h: BoardHelpers,
  ticketId: string,
  usageGuide: string,
  actor = "worker",
  opts: { deliveryVersion?: string; deliverables?: string[]; dispatchStatus?: "accepted_only" | "delivered" } = {},
): TicketMeta & {
  column: "in-progress" | "in-review" | "done";
  dir: string;
  usageGuidePath: string;
  acceptedOnly?: boolean;
  awaitingArtifact?: boolean;
  missingDeliverables?: string[];
  message?: string;
  nextHints?: string[];
} {
  const id = assertTicketId(ticketId);
  if (typeof usageGuide !== "string" || !usageGuide.trim()) throw new Error("wb_submit 需要非空的 usageGuide");
  const found = h.mustFind(id);
  if (found.column === "done") throw new Error(`工单 ${id} 已完成，无法重复交卷`);
  const beforeMeta = h.readMeta(found.dir, id);
  const deliverables = Array.isArray(opts.deliverables)
    ? opts.deliverables.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : beforeMeta.deliverables;

  // v0.3 Sec. 19: external tool returning "accepted" or listing inaccessible files must NOT enter成品验收 (`in-review`)
  const missingDeliverables = findMissingLocalDeliverables(h.workspaceDir, deliverables);
  const isAcceptedOnly = opts.dispatchStatus === "accepted_only" || missingDeliverables.length > 0;
  if (isAcceptedOnly) {
    const dir = found.column === "in-progress" ? found.dir : h.move(id, found.dir, "in-progress");
    const updatedMeta: TicketMeta = {
      ...beforeMeta,
      ...(deliverables?.length ? { deliverables } : {}),
      deliveryState: "accepted_awaiting_artifact",
      ...(missingDeliverables.length > 0 ? { missingDeliverables } : {}),
    };
    writeMetaAtomic(join(dir, "meta.json"), updatedMeta);
    writeFileSync(join(dir, "usage-guide.md"), usageGuide, "utf8");
    const msg = missingDeliverables.length > 0
      ? `声明的交付物文件尚不可访问（${missingDeliverables.join("、")}），工单保留在执行中，待成品文件实际可访问后再进入独立验收。`
      : "外部服务目前仅返回已接单，尚无实际可访问成品；已记录接单事实，暂不进入独立验收。";
    h.log("accepted_only", id, actor, msg, updatedMeta.roleId, {
      deliveryState: "accepted_awaiting_artifact",
      ...(missingDeliverables.length > 0 ? { missingDeliverables } : {}),
    });
    return {
      ...updatedMeta,
      column: "in-progress" as const,
      dir,
      usageGuidePath: h.rel(join(dir, "usage-guide.md")),
      acceptedOnly: true,
      awaitingArtifact: true,
      ...(missingDeliverables.length > 0 ? { missingDeliverables } : {}),
      message: msg,
      nextHints: [msg],
    };
  }

  const deliveryCount = (beforeMeta.deliveryCount ?? 0) + 1;
  const deliveryVersion = typeof opts.deliveryVersion === "string" && opts.deliveryVersion.trim()
    ? opts.deliveryVersion.trim()
    : `v${deliveryCount}`;
  const deliveredAt = new Date().toISOString();
  const prevVerifs = Array.isArray(beforeMeta.verifications)
    ? beforeMeta.verifications.map((v) => ({
        ...v,
        ...(v.testedVersion !== deliveryVersion ? { staleForCurrentVersion: true } : {}),
      }))
    : undefined;
  const prevLastVerif = beforeMeta.lastVerification
    ? {
        ...beforeMeta.lastVerification,
        ...(beforeMeta.lastVerification.testedVersion !== deliveryVersion ? { staleForCurrentVersion: true } : {}),
      }
    : undefined;
  const stampedMeta: TicketMeta = {
    ...beforeMeta,
    deliveryVersion,
    deliveryCount,
    deliveredBy: actor,
    deliveredAt,
    deliveryState: "delivered",
    missingDeliverables: undefined,
    ...(deliverables?.length ? { deliverables } : {}),
    ...(prevLastVerif ? { lastVerification: prevLastVerif } : {}),
    ...(prevVerifs?.length ? { verifications: prevVerifs } : {}),
  };
  writeMetaAtomic(join(found.dir, "meta.json"), stampedMeta);

  const fastSettle = Boolean(
    beforeMeta.skipQa === true ||
    beforeMeta.tier === "errand_no_qa" ||
    (beforeMeta.roleId && h.isRoleSkipQa?.(beforeMeta.roleId)),
  );
  writeFileSync(join(found.dir, "usage-guide.md"), usageGuide, "utf8");
  if (fastSettle) {
    const dir = h.move(id, found.dir, "done"), meta = h.readMeta(dir, id);
    const usageGuidePath = h.rel(join(dir, "usage-guide.md"));
    const conclusion = usageGuide.slice(0, 1500);
    h.log("complete", id, actor, `外勤免审结单 ${id}（${deliveryVersion}）：${usageGuide.trim().slice(0, 120)}`, meta.roleId, {
      ticketId: id, roleId: meta.roleId, deliveryVersion, deliveredBy: actor, skipQa: true, conclusion,
      ...submissionRecord(deliveryVersion, usageGuide),
    });
    const completed = { ...meta, column: "done" as const, dir, usageGuidePath, skipQa: true, conclusion };
    h.emit("ticket.completed", { ...completed });
    return completed;
  }
  const dir = found.column === "in-review" ? found.dir : h.move(id, found.dir, "in-review"), meta = h.readMeta(dir, id);
  h.log("submit", id, actor, `提交工单 ${id}（${deliveryVersion}）进入独立验收`, meta.roleId, {
    deliveryVersion,
    deliveredBy: actor,
    ...submissionRecord(deliveryVersion, usageGuide),
    ...(deliverables?.length ? { deliverables } : {}),
  });
  const submitted = {
    ...meta,
    column: "in-review" as const,
    dir,
    usageGuidePath: h.rel(join(dir, "usage-guide.md")),
    nextHints: [
      `工单 ${id} 已交付版本 ${deliveryVersion}（交付者：${actor}）。请由独立验收者（不同 actor）实操后调用 wb_review(ticketId="${id}", testedVersion="${deliveryVersion}", verdict="pass|fail|unverified", report=...) 完成验收。`,
    ],
  };
  h.emit("ticket.submitted", { ...submitted });
  return submitted;
}

export function reworkTicket(h: BoardHelpers, ticketId: string, reason: string, actor = "coordinator"): TicketMeta & { column: "in-progress"; dir: string; reason: string } {
  const id = assertTicketId(ticketId);
  if (typeof reason !== "string" || !reason.trim()) throw new Error("rework 需要非空的返工原因 reason");
  const found = h.mustFind(id);
  const dir = found.column === "in-progress" ? found.dir : h.move(id, found.dir, "in-progress");
  const file = join(dir, "ticket.md");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const marker = "## 返工记录";
  const lead = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  const entry = `- [${new Date().toISOString()}] ${reason}\n`;
  appendFileSync(file, existing.includes(marker) ? `${lead}${entry}` : `${lead}\n${marker}\n\n${entry}`, "utf8");
  const meta = h.readMeta(dir, id);
  meta.reworkCount = (meta.reworkCount ?? 0) + 1;
  writeMetaAtomic(join(dir, "meta.json"), meta);
  h.log("rework", id, actor, `退回返工 ${id}（第 ${meta.reworkCount} 次）：${reason.trim()}`, meta.roleId);
  const reworked = { ...meta, column: "in-progress" as const, dir, reason: reason.trim() };
  h.emit("ticket.reworked", { ...reworked });
  return reworked;
}

export async function interveneTicket(h: BoardHelpers, ticketId: string, text: string, prefix?: string): Promise<InterveneResult> {
  const id = assertTicketId(ticketId);
  if (typeof text !== "string" || !text.trim()) throw new Error("intervene 需要非空的干预内容 text");
  const found = h.mustFind(id);
  const at = new Date().toISOString();
  const tag = sanitizePrefix(prefix);
  const line = `[${tag} | ${at}] ${text}`;
  const file = join(found.dir, "ticket.md");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  appendFileSync(file, `${existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""}${line}\n`, "utf8");
  const meta = h.readMeta(found.dir, id);
  h.log("intervene", id, "human", line, meta.roleId, { prefix: tag, text });
  const pending: Array<Promise<InterveneDelivery>> = [];
  h.emit("ticket.intervene", {
    event: "ticket.intervene", ticketId: id, nodeId: meta.nodeId, roleId: meta.roleId,
    prefix: tag, text, at, line, ticketPath: meta.ticketPath,
    ack: (receipt: InterveneDelivery | Promise<InterveneDelivery>) => { pending.push(Promise.resolve(receipt)); },
  });
  if (pending.length === 0) {
    return { ticketId: id, at, line, ticketPath: meta.ticketPath, delivered: false, reason: "已写入工单文件，当前无运行中执行代理可实时推送" };
  }
  const settled = await Promise.all(
    pending.map((p) => p.catch((err) => ({ delivered: false, reason: err instanceof Error ? err.message : String(err) } as InterveneDelivery))),
  );
  const delivered = settled.find((item) => item.delivered);
  if (delivered) return { ticketId: id, at, line, ticketPath: meta.ticketPath, delivered: true, ...(delivered.sessionId ? { sessionId: delivered.sessionId } : {}) };
  const first = settled[0];
  const reason = first?.reason === "no-active-worker" || !first?.reason
    ? "已写入工单文件，当前无运行中执行代理可实时推送"
    : `已写入工单文件，实时推送未送达（${first.reason}）`;
  return { ticketId: id, at, line, ticketPath: meta.ticketPath, delivered: false, ...(first?.sessionId ? { sessionId: first.sessionId } : {}), reason };
}
