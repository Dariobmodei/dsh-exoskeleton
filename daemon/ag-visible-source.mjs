// The phone can name a session, never a file. A root lifecycle event pins
// product + conversation to one mounted project. No log contents go in the index.
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep, basename } from "node:path";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { agVisibleMessage } from "./ag-visible-message.mjs";
import { historyAvailability } from "./history-availability.mjs";
import { createSessionMediaRegistry } from "./mobile-session-media.mjs";
import { isPathWithin, sameWorkspace } from "../core/shared-text-ws.mjs";

const products = new Set(["antigravity","antigravity-cli","antigravity-ide"]);
const lifecycle = new Set(["SessionStart","PreInvocation","Stop"]);
// The official event also permits opaque local identifiers. Use only one
// spelling on case-insensitive filesystems, never device names or path syntax.
const safeConversation = s => typeof s === "string" && /^[a-z0-9][a-z0-9._-]{0,119}$/.test(s) &&
  !s.startsWith("strm_") && !s.includes("..") && !s.endsWith(".") &&
  !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s);
const local = s => typeof s === "string" && s.length <= 4096 && isAbsolute(s) &&
  !/[\0\r\n]/.test(s) && !s.startsWith("\\\\") && !s.startsWith("//") &&
  !s.split(/[\\/]/).includes("..") && (process.platform !== "win32" || /^[a-z]:[\\/][^:]*$/i.test(s));
const same = (a,b) => local(a) && local(b) && sameWorkspace(a,b);
const within = (a,b) => local(a) && local(b) && isPathWithin(a,b);
const project = dir => createHash("sha256").update(process.platform === "win32" ?
  resolve(dir).toLowerCase() : resolve(dir)).digest("hex");
const mismatch = () => ({ok:false,reason:"session_mismatch"});
const stale = () => ({ok:false,reason:"stale_source"});
const maxIndex = 2048;
const maxRow = 2 * 1024 * 1024;
const maxWindow = 4 * 1024 * 1024;
const absoluteText = new TextDecoder("utf-8",{fatal:true});
const notices = new Set(["transcript_missing","transcript_mismatch","workspace_uncertain"]);
const pauses = new Set(["transcript_mismatch","workspace_uncertain","workspace_mismatch","invalid_reference"]);
function safeBinding(row) {
  return row && safeConversation(row.sessionId) && products.has(row.product) &&
    typeof row.project === "string" && /^[0-9a-f]{64}$/.test(row.project) &&
    Number.isSafeInteger(row.at) && row.at > 0 && row.at <= 8640000000000000 &&
    Object.keys(row).every(k => ["sessionId","product","project","at","conflict","pause"].includes(k)) &&
    (row.pause === undefined || pauses.has(row.pause)) &&
    (row.conflict === undefined || row.conflict === true);
}

function registry(home) {
  const file = join(home,"tape","ag-visible-sessions-v1.json");
  const entries = new Map();
  const safeDir = () => {
    const dir = join(home,"tape");
    if (!same(realpathSync.native(home),home) || !same(realpathSync.native(dir),dir) ||
        lstatSync(dir).isSymbolicLink()) throw Error("unsafe index location");
  };
  try {
    const stat = lstatSync(file);
    safeDir();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024*1024) return null;
    const data = JSON.parse(readFileSync(file,"utf8"));
    if (data.v !== 1 || !Array.isArray(data.entries) || data.entries.length > maxIndex) return null;
    for (const e of data.entries) {
      if (!safeBinding(e) || entries.has(e.sessionId)) return null;
      entries.set(e.sessionId,e);
    }
  } catch (e) {
    if (e.code !== "ENOENT") return null;
  }
  function replace(entry) {
    const next = new Map(entries);
    next.delete(entry.sessionId);
    next.set(entry.sessionId,entry);
    // Never forget a quarantined identity to accept a new one.
    if (next.size > maxIndex) {
      const first = [...next.values()].find(v=> !v.conflict && !v.pause && v !== entry);
      if (!first) return false;
      next.delete(first.sessionId);
    }
    const tmp = file+"."+randomUUID()+".tmp";
    let written = false;
    try {
      mkdirSync(join(home,"tape"),{recursive:true,mode:0o700});
      safeDir();
      writeFileSync(tmp, JSON.stringify({v:1,entries:[...next.values()]}),{flag:"wx",mode:0o600});
      written = true;
      renameSync(tmp,file);
      entries.clear();
      for (const [k,v] of next) entries.set(k,v);
      return true;
    } catch {
      if (written) try { unlinkSync(tmp); } catch {}
      // If a conflict could not be persisted, still stop all reads in this process.
      if (entry.conflict || entry.pause) entries.set(entry.sessionId,entry);
      return false;
    }
  }
  return {entries,replace};
}

async function locate(root,binding) {
  const chain = [root, binding.product,"brain",binding.sessionId,".system_generated","logs","transcript.jsonl"];
  let path = root;
  for (const [i,name] of chain.entries()) {
    if (i) path = join(path,name);
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || (i === chain.length-1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()))
      return null;
    if (i === chain.length-1) {
      if (!same(path,await realpath(path))) return null;
      return {path,stat};
    }
  }
  return null;
}

const fileMatch = (x,y) => x.isFile() && y.isFile() && x.nlink === 1 && y.nlink === 1 &&
  x.ino === y.ino && x.dev === y.dev && x.birthtimeMs === y.birthtimeMs;

function matches(row,sid,dir,ignoreWorkspace=false) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  for (const k of ["sessionId","session_id","conversationId","conversation_id"]) {
    if (row[k] != null && row[k] !== sid) return false;
  }
  if (!ignoreWorkspace && dir !== "") {
    for (const k of ["workspaceDir","workspace_dir","projectDir","project_dir"]) {
      if (row[k] != null && !same(row[k],dir)) return false;
    }
    for (const k of ["workspacePaths","workspace_paths"]) {
      if (row[k] != null && (!Array.isArray(row[k]) || row[k].length !== 1 || !same(row[k][0],dir))) return false;
    }
  }
  return true;
}

// JSONL offsets use original bytes, including multibyte characters and CR.
// A position is the byte index of LF, or EOF for a final line without LF.
// This also keeps an unterminated complete final record stable on append.
async function readPage(fd,size,sid,dir,through,directMode=false,registerMedia=null) {
  if (!Number.isSafeInteger(size) || size < 0 || (through !== undefined &&
      (!Number.isSafeInteger(through) || through < 0 || through > size))) return stale();
  let end = through == null ? size : Math.min(size,through+1);
  const rows = [];
  let skipped = false, bytes = 0, count = 0;
  const packet = earlier => ({ok:true,rows:rows.reverse(),skipped,earlier,
    sessionId:sid,workspaceDir:dir,hostId:"antigravity",...(directMode ? {directMode:true} : {})});
  // Only walk through older windows if an entire window has no visible rows.
  // Bound both memory and the amount of old history scanned by a single request.
  const window = Buffer.allocUnsafe(Math.min(end,maxWindow));
  for (let pass=0; pass<8 && end>0; pass++) {
    const start = Math.max(0,end-maxWindow);
    const buf = window.subarray(0,end-start);
    let done = 0;
    while (done < buf.length) {
      const {bytesRead} = await fd.read(buf,done,buf.length-done,start+done);
      if (!bytesRead) return stale();
      done += bytesRead;
    }
    let right = end===size && buf.at(-1)!==10 ? buf.length : buf.lastIndexOf(10);
    let nextEnd = start;
    if (right < 0 && start) skipped = true;
    while (right > 0) {
      const left = buf.lastIndexOf(10,right-1)+1;
      const payloadEnd = buf[right-1] === 13 ? right-1 : right;
      if (!left && start) {
        // The first line starts in an older window. Include its LF on the
        // next read unless the visible fragment alone already exceeds the cap.
        if (payloadEnd > maxRow) skipped = true;
        else nextEnd = start + right + 1;
        break;
      }
      if (payloadEnd-left > maxRow) skipped = true;
      else if (left < payloadEnd) {
        try {
          const row = JSON.parse(absoluteText.decode(buf.subarray(left,payloadEnd)));
          if (!matches(row,sid,dir,directMode)) skipped = true;
          else {
            const value = agVisibleMessage(row);
            if (value?.text && !value.text.includes("\0")) {
              let attachments;
              if (Array.isArray(value.attachments) && value.attachments.length && typeof registerMedia === "function") {
                const publicList = [];
                for (const att of value.attachments) {
                  const tokenObj = registerMedia({ sessionId: sid, ...att });
                  if (tokenObj) publicList.push(tokenObj);
                }
                if (publicList.length) attachments = publicList;
              }
              const n = Buffer.byteLength(value.text) + (attachments ? Buffer.byteLength(JSON.stringify(attachments)) : 0);
              if (rows.length && bytes+n > 3 * 1024 * 1024) return packet(true);
              bytes+=n;
              rows.push({
                pos:start+right,
                role:value.role,
                phase:value.phase,
                text:value.text,
                ...(attachments ? {attachments} : {}),
              });
              if (rows.length === 48) return packet(start+left > 0);
            }
          }
        } catch { skipped=true; }
      }
      right = left-1;
      if (++count%256 === 0 || payloadEnd-left > 256*1024) await new Promise(resolve=>setImmediate(resolve));
    }
    if (!start) return packet(false);
    if (right === 0) nextEnd = start+1;
    if (rows.length >= 24) return packet(true);
    if (nextEnd >= end) return stale();
    end = nextEnd;
    await new Promise(resolve=>setImmediate(resolve));
  }
  if (end && !rows.length) skipped = true;
  return packet(end > 0);
}

// Only the existing root hook can offer an additional reference. Do not
// broaden the legacy lifecycle branch, clear a pause, or accept a raw path.
export function validActiveSource(body) {
  const ref=body?.historyRef;
  return body?.source==="antigravity" && body.hookEvent==="PreToolUse" &&
    !Array.isArray(body) && Object.keys(body).sort().join(" ")==="conversationId cwd historyRef hookEvent source" &&
    safeConversation(body.conversationId) && local(body.cwd) && body.cwd.trim()===body.cwd &&
    !!ref && typeof ref==="object" && !Array.isArray(ref) &&
    Object.keys(ref).sort().join(" ")==="product sessionId workspaceDir" &&
    products.has(ref.product) && ref.sessionId===body.conversationId && local(ref.workspaceDir) &&
    ref.workspaceDir.trim()===ref.workspaceDir && within(ref.workspaceDir,body.cwd);
}

export function createAgVisibleSource({ exoHome, root, workspaces, isKnownSession, sessionMedia, registerMedia }) {
  const db = local(root) && local(exoHome) ? registry(exoHome) : null;
  const mediaRegistry = sessionMedia || createSessionMediaRegistry({ exoHome: local(exoHome) ? exoHome : "", geminiRoot: local(root) ? root : "" });
  const registerAtt = typeof registerMedia === "function" ? registerMedia : mediaRegistry.register;
  const directEnabled = typeof isKnownSession === "function";
  const mounted = () => {
    try { return (workspaces() || []).filter(local); } catch { return []; }
  };
  // Retain only bounded, project-scoped observation codes in memory. A
  // heartbeat without an attributable workspace is never assigned to a project.
  const seen = new Map();
  const warning = s => pauses.has(s?.state);
  const rememberSignal = (sid, hash, state) => {
    if (safeConversation(sid) && hash) {
      const key = hash+":"+sid;
      const previous=seen.get(key);
      const bound=db?.entries.get(sid);
      if (pauses.has(state) && bound?.project===hash && !bound.conflict && bound.pause!==state) {
        db.replace({...bound,pause:state,at:Date.now()});
      }
      // A bare heartbeat cannot clear contrary evidence about an older binding.
      if (state==="registered" || pauses.has(state) ||
          (!warning(previous) && (state!=="heartbeat_only" || !notices.has(previous?.state)))) {
        seen.delete(key);
        seen.set(key,{state,at:Date.now()});
      }
      if (seen.size>1024) seen.delete(seen.keys().next().value);
    }
    return historyAvailability(state,Date.now());
  };
  const unavailable = () => historyAvailability(local(root)?"index_unavailable":"disabled");
  function observeActive(input) {
    if (!validActiveSource(input)) return historyAvailability("invalid_reference");
    const {conversationId:sid,cwd,historyRef:ref}=input;
    const candidates=mounted().filter(dir=>within(dir,cwd));
    if (candidates.length!==1 || !same(candidates[0],ref.workspaceDir))
      return historyAvailability("unknown_workspace");
    const hash=project(ref.workspaceDir), old=db.entries.get(sid), prior=seen.get(hash+":"+sid);
    if (old && (old.conflict || old.project!==hash || old.product!==ref.product))
      return historyAvailability("source_changed");
    if (old?.pause || warning(prior)) return historyAvailability(old?.pause || prior.state);
    const now=Date.now();
    if (old && prior?.state==="registered" && now>=prior.at && now-prior.at<120000)
      return historyAvailability("registered",prior.at);
    const stored=old && now>=old.at && now-old.at<300000 ||
      db.replace({sessionId:sid,product:ref.product,project:hash,at:now});
    return rememberSignal(sid,hash,stored?"registered":"index_unavailable");
  }
  function observe(input={}) {
    if (!db) return unavailable();
    if (input?.hookEvent==="PreToolUse") return observeActive(input);
    const {conversationId:sid,hookEvent,cwd,historyRef:ref,historyNotice}=input;
    if (!lifecycle.has(hookEvent) || !safeConversation(sid)) return historyAvailability("invalid_reference");
    const dirs = mounted();
    const candidates = dirs.filter(dir=>within(dir,cwd));
    const probable = candidates.length===1 ? project(candidates[0]) : null;
    if (historyNotice!==undefined) {
      if (!probable) return historyAvailability("unknown_workspace");
      if (ref || !notices.has(historyNotice)) return rememberSignal(sid,probable,"invalid_reference");
      return rememberSignal(sid,probable,historyNotice);
    }
    if (!ref) return rememberSignal(sid,probable,"heartbeat_only");
    if (!products.has(ref.product) || ref.sessionId!==sid || !local(ref.workspaceDir) ||
        Object.keys(ref).sort().join(" ") !== "product sessionId workspaceDir") {
      return rememberSignal(sid,probable,"invalid_reference");
    }
    const old = db.entries.get(sid), hash = project(ref.workspaceDir);
    if (old?.conflict) return historyAvailability("source_changed");
    if (old && (hash!==old.project || ref.product!==old.product)) {
      db.replace({...old,conflict:true});
      return historyAvailability("source_changed");
    }
    // Mount state is checked live by describe(). Don't label a later mount
    // as absent, or silently promote an event that preceded the mount.
    if (dirs.filter(d=>same(d,ref.workspaceDir)).length !== 1)
      return historyAvailability("unknown_workspace",Date.now());
    if (cwd && (!within(ref.workspaceDir,cwd) ||
        dirs.some(d=>!same(d,ref.workspaceDir) && within(ref.workspaceDir,d) && within(d,cwd))))
      return rememberSignal(sid,hash,"workspace_mismatch");
    const registered = old && !old.pause && Date.now()-old.at<300000 ||
      db.replace({sessionId:sid,product:ref.product,project:hash,at:Date.now()});
    return rememberSignal(sid,hash,registered ? "registered" : "index_unavailable");
  }
  function remember(input) {
    return observe(input).state==="registered";
  }
  function describe({hostId,sessionId,workspaceDir}={}) {
    const standalone = directEnabled && workspaceDir === "";
    if (hostId!=="antigravity" || !safeConversation(sessionId) || (!standalone && !local(workspaceDir)))
      return historyAvailability("invalid_reference");
    if (!db) return unavailable();
    const old=db.entries.get(sessionId);
    if (directEnabled) {
      if (old?.conflict) return historyAvailability("source_changed");
      if (old?.pause) return historyAvailability(old.pause,old.at);
      if (!standalone) {
        const key = project(workspaceDir);
        const signal = seen.get(key+":"+sessionId);
        if (warning(signal) && signal.at>Date.now()-21600000) return historyAvailability(signal.state,signal.at);
      }
      return historyAvailability("registered", old?.at);
    }
    const key = project(workspaceDir);
    if (mounted().filter(d=>same(d,workspaceDir)).length!==1) return historyAvailability("unknown_workspace");
    if (old?.conflict && old.project===key) return historyAvailability("source_changed");
    if (old?.pause && old.project===key) return historyAvailability(old.pause,old.at);
    const signal = seen.get(key+":"+sessionId);
    if (warning(signal) && signal.at>Date.now()-21600000) return historyAvailability(signal.state,signal.at);
    if (old && old.project===key) return historyAvailability("registered",signal?.state==="registered"?signal.at:old.at);
    if (signal && signal.at>Date.now()-21600000) return historyAvailability(signal.state,signal.at);
    return historyAvailability("unobserved");
  }
  function merge(receiver) {
    if (!db?.entries.size || !Array.isArray(receiver?.sessions)) return receiver;
    const dirs = mounted();
    const byProject = new Map(dirs.map(d=>[project(d),d]));
    const sessions = [...receiver.sessions];
    const known = new Set(sessions.map(s=>s.sessionId||s.id));
    for (const {sessionId,project:key,at,conflict} of [...db.entries.values()].reverse()) {
      const dir = byProject.get(key);
      if (!dir || conflict || known.has(sessionId)) continue;
      sessions.push({id:sessionId,sessionId,hostId:"antigravity",source:"project-telemetry",
        workspaceDir:dir,title:basename(dir)+" · "+sessionId.slice(0,8),
        updatedAt:new Date(at).toISOString(),runState:"RUN_STATE_UNKNOWN"});
    }
    return {...receiver,sessions};
  }
  async function read({hostId,sessionId,workspaceDir,through}={}) {
    if (!db || hostId !== "antigravity" || !safeConversation(sessionId)) return null;
    const existing = db.entries.get(sessionId);
    const standalone = directEnabled && workspaceDir === "";
    let binding = existing;
    let directMode = false;
    if (directEnabled) {
      if (!standalone && !local(workspaceDir)) return mismatch();
      if (existing?.conflict || existing?.pause) return mismatch();
      if (warning(describe({hostId,sessionId,workspaceDir}))) return null;
      let known = false;
      try { known = Boolean(await isKnownSession(sessionId)); } catch { return null; }
      if (known) {
        binding = { sessionId, product: existing?.product || "antigravity", project: "direct" };
        directMode = true;
      } else if (!binding) {
        return null;
      }
    } else if (!binding) {
      return null;
    }
    const contradicted = () => warning(describe({hostId,sessionId,workspaceDir}));
    if (contradicted()) return null;
    const valid = () => {
      const latest = db.entries.get(sessionId);
      if (directMode) {
        if (latest?.conflict || latest?.pause) return false;
        return standalone || local(workspaceDir);
      }
      return latest && !latest.conflict && !latest.pause && latest.product === binding.product &&
        latest.project === binding.project && local(workspaceDir) && project(workspaceDir) === latest.project &&
        mounted().filter(d=>same(d,workspaceDir)).length === 1;
    };
    if (!valid()) return mismatch();
    let fd;
    try {
      const file = await locate(root,binding);
      if (!file) return stale();
      fd = await open(file.path,"r");
      const stat = await fd.stat();
      if (!fileMatch(file.stat,stat) || !same(file.path,await realpath(file.path))) return stale();
      const result = await readPage(fd,stat.size,sessionId,workspaceDir,through,directMode,registerAtt);
      const after = await lstat(file.path);
      if (!fileMatch(stat,after) || after.size < stat.size ||
          after.size === stat.size && after.mtimeMs !== stat.mtimeMs ||
          !same(file.path,await realpath(file.path))) return stale();
      if (!valid() || contradicted()) return mismatch();
      if (!result.ok) return result;
      // Stable across appends. Replacing the source invalidates an old page
      // even when the text and position of its anchor happen to be identical.
      const sourceRef = createHash("sha256").update(JSON.stringify([binding.product,binding.project,
        stat.dev,stat.ino,stat.birthtimeMs])).digest("hex").slice(0,28);
      return {...result,sourceRef};
    } catch(e) {
      return e.code === "ENOENT" && through == null ? null : stale();
    } finally {
      if (fd) await fd.close().catch(()=>{});
    }
  }
  return Object.freeze({remember,observe,describe,read,merge,sessionMedia:mediaRegistry});
}
