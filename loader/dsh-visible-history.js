// Public DSH events only. This adapter neither prompts nor wakes an agent.
import { isAbsolute, relative } from "node:path";
import { randomUUID } from "node:crypto";
export const historyPath = "/api/workbench-v2/host/sessions/history";
const inside = (a, b) => typeof a === "string" && typeof b === "string" && !a.includes("\0") &&
  !b.includes("\0") && isAbsolute(a) && isAbsolute(b) && !relative(a, b);
const plain = v => v && typeof v === "object" && !Array.isArray(v);
const validSeq = n => Number.isSafeInteger(n) && n >= 0;
const validId = id => typeof id === "string" && /^[a-zA-Z0-9_.:@-]{1,120}$/.test(id) && !/^(?:ws:|strm_)/i.test(id);
const maxBytes = 3 * 1024 * 1024;
const refused = () => ({ok:false,status:409,reason:"session_mismatch",error:"原会话或项目不匹配，请重新选择。"});
const unavailable = (status = 503) => ({ok:false,status,reason:"history_not_available"});
const mismatch = () => { throw Error("session_mismatch"); };
const instanceIds = new WeakMap();
function identityOf(source) {
  if (!plain(source)) return "";
  if (!instanceIds.has(source)) instanceIds.set(source, randomUUID());
  return instanceIds.get(source);
}

function here(x, sid, ws) {
  return x == null || (plain(x) && (x.sessionId == null || x.sessionId === sid) &&
    (x.session_id == null || x.session_id === sid) && (x.workspace_dir == null || inside(x.workspace_dir, ws)) &&
    (x.workspaceDir == null || inside(x.workspaceDir, ws)) && (x.cwd == null || inside(x.cwd, ws)) &&
    (x.hostId == null || x.hostId === "dsh") && (x.session?.id == null || x.session.id === sid) &&
    (x.session?.cwd == null || inside(x.session.cwd, ws)) && (x.session?.workspaceDir == null || inside(x.session.workspaceDir, ws)));
}
const layers = xs => xs.filter(plain).flatMap(x => [x, x.metadata, x.source, x.metadata?.source].filter(plain));
const identified = (xs, sid) => xs.some(x => x?.sessionId === sid || x?.session?.id === sid);

function visible(x, role) {
  if (!plain(x)) return false;
  const kinds = role === "user" ? ["user","human","input"] : ["assistant","model","llm"];
  const kind = typeof x.source === "string" ? x.source : x.source?.kind;
  return !(x.hidden || x.internal || x.visible === false || x.private || x.isThinking || x.isReasoning ||
    x.parentSessionId || x.parent_session_id || x.subagent || x.isSubagent || x.is_subagent || x.subagentId ||
    x.isInternal || x.isPrivate || x.isHidden || x.isVisible === false || x.synthetic || x.isSynthetic ||
    x.recipient != null || x.arguments != null || x.toolCallId != null || x.tool_call_id != null ||
    (x.role != null && x.role !== role) || (kind != null && !kinds.includes(kind)) ||
    (x.visibility != null && !["visible","public","user"].includes(x.visibility)) ||
    (x.channel != null && !(role === "user" ? ["user"] : ["final","commentary","assistant"]).includes(x.channel)) ||
    (x.phase != null && !(role === "user" ? ["user"] : ["commentary","final_answer","final"]).includes(x.phase)));
}

export function dshPublicRecord(record, sessionId, workspaceDir, pageBound = false) {
  const event = record?.event ?? record;
  const pos = event?.seq ?? record?.seq;
  if (record?.seq != null && event?.seq != null && record.seq !== event.seq) mismatch();
  const kind = event?.type ?? record?.type;
  const msg = event?.data?.message ?? event?.message ?? record?.data?.message ?? event?.data;
  const parts = layers([record, record?.data, event, event?.data, msg]);
  if (parts.some(v => !here(v, sessionId, workspaceDir))) mismatch();
  if (!validSeq(pos) || !["user/message", "assistant/message", "message"].includes(kind) || !plain(msg)) return null;
  if (!pageBound && !identified(parts, sessionId)) throw Error("history_not_available");
  const role = msg.role ?? (kind === "user/message" ? "user" : kind === "assistant/message" ? "assistant" : null);
  if (!["user","assistant"].includes(role) || (kind !== "message" && kind !== role + "/message") ||
      (msg.type != null && !["text","message",role,role + "/message"].includes(msg.type)) ||
      parts.some(x => !visible(x, role))) return null;
  let text;
  if (Array.isArray(msg.content)) {
    const blocks = [];
    for (const block of msg.content) {
      const fields = layers([block]);
      if (fields.some(v => !here(v, sessionId, workspaceDir))) mismatch();
      if (block?.type === "text" && typeof block.text === "string" && fields.every(x => visible(x, role))) {
        blocks.push(block.text);
      }
    }
    text = blocks.join("\n");
  } else text = msg.content ?? msg.text;
  if (typeof text !== "string" || !text.trim() || text.includes("\0")) return null;
  const phase = role === "user" ? "user" : parts.some(p => p.phase === "commentary" || p.channel === "commentary")
    ? "commentary" : "final_answer";
  return {pos, role, phase, text};
}

// Deliberately do not use the UI directory's deduplication or "last active" fallback.
export function historySessions(agents, sid) {
  const all = agents?.list?.();
  if (!Array.isArray(all)) return [];
  return all.filter(a => a?.session?.id === sid).map(({session}) => ({
    id: sid, workspaceDir: session.cwd ?? session.header?.cwd, identity: session,
    headerDir: session.header?.cwd, headerId: session.header?.sessionId,
  }));
}

export async function readDshHistory(body, {sessions, runtime}) {
  const {sessionId:sid, workspaceDir:ws, through} = body || {};
  if (!validId(sid) || !inside(ws, ws) || !here(body, sid, ws) || (through != null && !validSeq(through))) return refused();
  let identity, sourceRef;
  const validTarget = () => {
    const found = (sessions(sid) || []).filter(s => s.id === sid);
    const target = found[0];
    if (found.length !== 1 || !inside(target.workspaceDir, ws) || (target.headerDir != null && !inside(target.headerDir, ws)) ||
        (target.headerId != null && target.headerId !== sid) || (identity != null && target.identity !== identity)) return false;
    identity = target.identity;
    return true;
  };
  const selected = new Map();
  let end = through, bytes = 0, earlier = false, skipped = false;
  try {
    const rt = runtime();
    if (typeof rt?.visibleEvents !== "function") return unavailable(501);
    if (!validTarget()) return refused();
    if (identity) sourceRef = identityOf(identity) + "." + identityOf(rt.source);
    for (let pass = 0; pass < 6; pass++) {
      const page = await rt.visibleEvents(sid, end);
      if (!validTarget() || (rt.source && runtime()?.source !== rt.source)) return refused();
      if (!plain(page) || page.ok === false || page.output?.ok === false) return unavailable();
      const containers = [page, page.state, page.output, page.output?.state];
      if (containers.some(x => !here(x, sid, ws))) return refused();
      if (layers(containers).some(x => !visible(x, "assistant") && !visible(x, "user"))) return unavailable();
      const bound = identified(containers, sid);
      const records = page.records ?? page.output?.records;
      if (!Array.isArray(records)) return unavailable();
      const sorted = records.map(rec => ({rec, seq:rec?.event?.seq ?? rec?.seq})).filter(r => validSeq(r.seq))
        .sort((a,b) => b.seq - a.seq);
      if (!sorted.length) { earlier = false; break; }
      if (end != null && sorted[0].seq > end) return refused();
      const oldest = sorted.at(-1).seq;
      const hasMore = page.hasMore ?? page.output?.hasMore ?? page.state?.hasMore ?? page.output?.state?.hasMore;
      earlier = oldest > 0 && (hasMore === true || (hasMore == null && sorted.length >= 64));
      let localLimit = false;
      for (const {rec} of sorted) {
        const row = dshPublicRecord(rec, sid, ws, bound);
        if (!row || localLimit) continue;
        if (Buffer.byteLength(row.text) > maxBytes) { skipped = true; continue; }
        const encoded = JSON.stringify(row);
        const size = Buffer.byteLength(encoded);
        if (size > maxBytes) { skipped = true; continue; }
        if (selected.has(row.pos)) {
          if (JSON.stringify(selected.get(row.pos)) !== encoded) return refused();
          continue;
        }
        if (size + bytes > maxBytes || selected.size === 40) { localLimit = true; continue; }
        bytes += size;
        selected.set(row.pos, row);
      }
      if (localLimit) { earlier = true; break; }
      if (!earlier || selected.size >= 32 || bytes >= 256 * 1024) break;
      end = oldest - 1;
    }
  } catch (e) {
    return e?.message === "session_mismatch" ? refused() : unavailable();
  }
  return {ok:true,hostId:"dsh",sessionId:sid,workspaceDir:ws,earlier,skipped,
    ...(sourceRef ? {sourceRef} : {}),rows:[...selected.values()].reverse()};
}

export function mountDshHistory(server,context) {
  return server.register({path:historyPath,kind:"exact",auth:"anonymous",handler:async (req,res)=>{
    const {isLoopbackReq,sendJson,readBody} = context;
    const h=req.headers||{};
    if (!req.socket?.remoteAddress || !isLoopbackReq(req) || h.origin || h.forwarded || h["x-real-ip"] ||
        h["sec-fetch-site"] || h["x-forwarded-for"] || h["cf-connecting-ip"] ||
        !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(h.host || "") ||
        req.method !== "POST" || !/^application\/json(?:\s*;|$)/i.test(h["content-type"] || "")) {
      sendJson(res,403,{ok:false,reason:"local_only"});return;
    }
    try {
      const input=await readBody(req);
      const page=await readDshHistory(input,context);
      sendJson(res,page.ok?200:page.status||409,page);
    } catch { sendJson(res,400,{ok:false,reason:"invalid_history_request"}); }
  }});
}
