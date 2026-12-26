// This evidence must come from the unmodified response of the registered
// original DSH session. A requested ID copied into a receipt is not proof.
import { isAbsolute, relative } from "node:path";

const matches = (provided, expected) => provided == null || provided === expected;
const visible = value => typeof value === "string" && !!value.trim() && !value.includes("\0");

export function roomDshResult(d, { sessionId, workspaceDir, deliveryId }) {
  const unverified = { state: "unverified" };
  if (!sessionId || !deliveryId || d?.ok !== true || d.created || d.sessionId !== sessionId ||
      d.hostId!=="dsh" || !matches(d.targetHostId,"dsh") ||
      !matches(d.targetSessionId,sessionId) || !matches(d.conversationId,sessionId) ||
      d.deliveryId!==deliveryId || typeof d.workspaceDir!=="string" || !isAbsolute(d.workspaceDir) ||
      !workspaceDir || relative(workspaceDir,d.workspaceDir) !== "") return unverified;
  const proof = { sessionId, deliveryId };
  const delivered = { ...proof, state: "delivered" };
  if (d.private || d.hidden || d.internal || d.visible === false || d.queued || d.partial || d.summaryOnly ||
      d.isPrivate || d.isHidden || d.isInternal || d.isVisible === false || d.isSummary ||
      d.error || d.ackStatus === "in_progress" || d.completed === false ||
      !matches(d.ackedSessionId,sessionId) || !matches(d.ackedBy,"dsh")) return delivered;
  // A direct final utterance in this very RPC is evidence. An ordinary RPC
  // acknowledgement, an intermediate update or an automatic summary is not.
  if (visible(d.reply) && d.completed === true && ["replied","completed"].includes(d.state) &&
      (d.phase == null || d.phase === "final_answer")) return { ...proof, state:"replied", reply:d.reply };
  if (d.deliveryId === deliveryId && d.ackedBy === "dsh" && d.ackedSessionId === sessionId &&
      d.ackStatus === "acknowledged" && visible(d.ackEvidence) && d.ackEvidence.length <= 600 &&
      (d.state == null || d.state === "acknowledged")) {
    return { ...proof, state:"acknowledged", summary:d.ackEvidence };
  }
  return delivered;
}
