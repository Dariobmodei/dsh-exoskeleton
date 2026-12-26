// Summaries know the delivery and review ledger, not the state of files.
// A file-checked independent pass can be asserted only by readTicket().
export function reviewState(card,detail) {
  const version=card.deliveryVersion||null;
  const last=card.lastVerification, tested=last?.testedVersion||null;
  const reviewing=card.column==="in-review";
  const mismatch=!!(last&&version&&tested&&version!==tested);
  const old=!!last&&(!tested||!version||mismatch||last.staleForCurrentVersion===true||
    card.column==="in-progress"||detail?.directionCurrent===false||detail?.stale===true||
    (detail?.integrity!=null&&detail.integrity!=="matched"));
  const previous=old ? ({fail:"旧版曾退回",pass:"旧版曾通过",blocked:"旧版曾受阻",unverified:"旧版未完成验收"})[last.verdict] : "";
  let state="not_submitted", label="尚未交卷";
  if(version){
    if(card.column==="in-progress") [state,label]=["reworking","正在返工，尚未送交新版"];
    else if(detail?.integrity!=null && detail.integrity!=="matched") [state,label]=["files_changed",last?"原件已变或无法核对，之前的结论仅作历史":"原件已变或无法核对，请重新核对交付"];
    else if(detail?.directionCurrent===false) [state,label]=["basis_changed","交付依据已变，需要重新核对"];
    else if(detail?.currentPass===true && !old && last?.verdict==="pass" && card.column==="done")
      [state,label]=["independent_pass","本版独立验收有效"];
    else if(reviewing&&mismatch) [state,label]=["awaiting_retest","新版待复验，"+(previous||"上次判定仅适用于旧版")];
    else if(old) [state,label]=["historical","上次判定仅作历史，需重新核实"];
    else if(!last) [state,label]=reviewing?["awaiting_review","本版待独立验收"]:["no_record","本版无验收记录"];
    else if(last.verdict==="fail") [state,label]=["failed","本版验收未通过"];
    else if(last.verdict==="blocked") [state,label]=["blocked","本版验收受阻"];
    else if(last.verdict==="unverified") [state,label]=["unverified","本版尚未完成验收"];
    else if(last.verdict==="pass") [state,label]=["recorded_pass","有同版通过记录，需核对当前有效性"];
    else [state,label]=["unknown","本版结论尚未核实"];
  }
  return {state,label,deliveryVersion:version,testedVersion:tested,
    historical:old,lastVerdict:last?.verdict||null,reviewId:last?.id||null,
    verifiedPass:state==="independent_pass"};
}

// Project a single already-checked ticket back into its own references only.
// Keep the lightweight status, unrelated rows and immutable inputs untouched.
export function checkedSummary(summary, handover) {
  if (!handover?.reviewState || !handover.ticketId || handover.ticketId!==summary.activeTicketId ||
      (handover.deliveryVersion??null)!==(summary.deliveryVersion??null)) return summary;
  const {ticketId,phase,next,blocked,reviewState}=handover;
  const update=row=>row.ticketId===ticketId
    ? {...row,phase,reviewState,...(Object.hasOwn(row,"blocked")?{blocked}:{})} : row;
  return {...summary,phase,next,blocked,reviewState,
    candidates:summary.candidates.map(update),pendingReviews:summary.pendingReviews.map(update)};
}
