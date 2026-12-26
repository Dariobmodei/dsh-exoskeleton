// A checked save for a single existing project document. Do not replace it
// with writeFileSync(target): an editor can save after a previous preflight.
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";

const limit = 1024 * 1024;
const hash = value => createHash("sha256").update(value).digest("hex");
const canonical = file => process.platform === "win32" ? resolve(file).toLowerCase() : resolve(file);
const same = (a,b) => canonical(a) === canonical(b);
// Some MCP clients only show the first text block. Include the same bounded
// conflict evidence there, without including any part of either document.
function bad(reason, error, status = 409, info = {}) {
  const details = {written:false, overwriteBlocked:true, reason, ...info};
  const facts = ["written","reason","currentVersionId","currentSha256","humanModified","recoveryFile","requestId"]
    .filter(key => details[key] !== undefined).map(key => key + "=" + details[key]);
  return {ok:false, ...details, error:error + "\n" + facts.join(" · "), status};
}
const conflict = state => bad("artifact_version_changed", "保存前原件或登记版本已变化。请先回读现稿并比对，合并后再保存。",409, {
  currentVersionId:state?.currentVersionId, currentSha256:state?.currentSha256,
  humanModified:!!state?.humanModified || state?.lastAuthor === "human_hand_edit",
});
function assert(ok) {
  if (!ok) throw new Error("unavailable");
}

// Reject aliases and non-ordinary components even when a link points inside
// the selected tree. Do not allow an editor to cause a new file to be created.
function targetPath(ws, relative) {
  assert(typeof ws === "string" && isAbsolute(ws) && ws === ws.trim() && same(ws, realpathSync(ws)));
  assert(typeof relative === "string" && relative === relative.trim() && relative.length <= 400 &&
    !isAbsolute(relative) && !/[:\x00-\x1f]/.test(relative));
  const parts = relative.split(/[\\/]/);
  let dir = resolve(ws);
  for (const [index, name] of parts.entries()) {
    assert(name && !name.startsWith(".") && !/[. ]$/.test(name) &&
      !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name));
    dir = join(dir, name);
    if (index < parts.length - 1) assert(lstatSync(dir).isDirectory() && same(dir,realpathSync(dir)));
  }
  return dir;
}

function inspect(file, linked = false) {
  const s = lstatSync(file, { bigint: true });
  assert(s.isFile() && s.size <= BigInt(limit) && (s.nlink === 1n || (linked && s.nlink === 2n)) &&
    same(file,realpathSync(file)));
  const b = readFileSync(file);
  assert(b.length <= limit && !b.includes(0) && Buffer.from(b.toString("utf8")).equals(b));
  return { sha:hash(b), mode:Number(s.mode & 0o777n), id:String(s.dev)+"-"+s.ino, size:b.length };
}
function ordinaryDir(dir) {
  assert(lstatSync(dir).isDirectory() && same(dir,realpathSync(dir)));
}
function record(path, obj) {
  const tmp = path+"."+randomUUID()+".tmp";
  writeFileSync(tmp,JSON.stringify(obj),{encoding:"utf8",mode:0o600,flag:"wx",flush:true});
  renameSync(tmp,path);
}
function removeKnown(file, expected, id) {
  if (!existsSync(file)) return;
  const current = inspect(file,true);
  assert(current.sha === expected && (!id || current.id === id));
  unlinkSync(file);
}

export function createGuardedWriter({home, allowed, track, check, baseline, emit = () => {}}) {
  const logDir = join(home,"tape","artifact-saves");
  return function write(body,author = "agent") {
    const {workspaceDir:ws,filePath,requestId,content,expectedVersion,expectedSha256:expected} = body || {};
    if (typeof requestId !== "string" || !/^[\w.:-]{1,100}$/.test(requestId) ||
        typeof expectedVersion !== "string" || !/^v[1-9]\d*$/.test(expectedVersion) ||
        typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected) ||
        typeof content !== "string" || content.includes("\0") || Buffer.byteLength(content) > limit ||
        Buffer.from(content).toString("utf8") !== content)
      return bad("invalid_artifact_write","请传原版本号、完整 SHA-256、稳定请求编号和不超过 1 MiB 的 UTF-8 正文。",400);
    const permitted = () => typeof ws === "string" && isAbsolute(ws) && ws.length <= 400 && allowed?.(ws) === true;
    if (!permitted()) return bad("artifact_blocked","当前项目未明确打开、未获准保存或已暂停操作。",403);
    let file;
    try {
      file = targetPath(ws,filePath);
    } catch { return bad("artifact_path","请使用已打开项目内的普通相对文件名，不能使用链接、隐藏目录或上级目录。",403); }
    const incoming = hash(content), requestKey = hash("artifact/save/v1/"+requestId);
    const fingerprint = hash(JSON.stringify([canonical(ws),canonical(file),expectedVersion,expected,incoming,author]));
    const item = join(logDir,requestKey+".json");
    const slot = join(dirname(file),".exo-save-"+requestKey.slice(0,28));
    const old = join(slot,"original"), stage = join(slot,"next"), probe = join(slot,"link-check");
    let job, installed = false;
    const stopped = () => {
      const state = check({workspaceDir:ws,filePath,expectedVersion,expectedSha256:expected});
      return conflict(state);
    };
    const receipt = (version, replay = false) => {
      let current;
      try { current = inspect(file); }
      catch (e) {
        if (!replay) throw e;
        return {ok:true,written:true,requestId,replay,current:false,changed:incoming!==expected,
          relPath:filePath,savedVersionId:version,savedSha256:incoming,reason:"current_file_unavailable",
          message:"原请求曾成功保存。当前文件已移走或无法核对，本次未重建或覆盖。请先回读现稿。"};
      }
      const tracked = baseline(file);
      const currentVersionId = tracked && same(tracked.workspaceDir,ws) && tracked.currentSha256 === current.sha
        ? tracked.currentVersionId : undefined;
      const stillCurrent = current.sha === incoming && currentVersionId === version;
      return {ok:true, written:true, requestId, replay, current:stillCurrent, changed:incoming !== expected,
        relPath:filePath, savedVersionId:version, savedSha256:incoming,
        currentVersionId, currentSha256:current.sha,
        message:stillCurrent ? (replay ? "同一请求已保存，本次没有重复写入。" : "已保存并回读核对。") :
          "原请求曾成功保存，当前文件有更新。本次未覆盖，请先回读现稿。"};
    };
    const cleanup = () => {
      ordinaryDir(slot);
      if (job.nextId) removeKnown(probe,incoming,job.nextId);
      removeKnown(stage,incoming,job.nextId);
      removeKnown(old,expected,job.originalId);
      rmdirSync(slot);
    };
    const backup = () => ({recoveryFile: filePath.replace(/[^\\/]+$/, "")+".exo-save-"+requestKey.slice(0,28)+"/original"});
    const finish = () => {
      const saved = inspect(file);
      assert(saved.sha === incoming && (!job.nextId || saved.id === job.nextId));
      const next = track({workspaceDir:ws,filePath,actor:author});
      assert(next?.ok && next.artifact.currentSha256 === incoming);
      const version = next.artifact.currentVersionId;
      record(item,{...job,phase:"saved",version});
      const result = receipt(version);
      if (existsSync(slot)) {
        try {cleanup();} catch {Object.assign(result,{cleanupPending:true,...backup()});}
      }
      try {emit("artifact.saved",{workspaceDir:resolve(ws),relPath:filePath,versionId:version,requestId});} catch {}
      return result;
    };
    // On a failed exclusive install never replace an intervening file while
    // restoring. Keep any unrecognised original and surface its exact location.
    const restore = (known = {sha:expected,id:job.originalId}) => {
      if (!existsSync(old)) return;
      ordinaryDir(slot);
      const held = inspect(old,existsSync(file));
      assert(held.id === known.id && held.sha === known.sha);
      if (!existsSync(file)) linkSync(old,file);
      const a = lstatSync(old,{bigint:true}), b = lstatSync(file,{bigint:true});
      assert(a.isFile() && b.isFile() && a.ino === b.ino && a.dev === b.dev);
      unlinkSync(old);
    };
    try {
      mkdirSync(logDir,{recursive:true,mode:0o700});
      ordinaryDir(logDir);
      if (existsSync(item)) {
        assert(lstatSync(item).isFile());
        job = JSON.parse(readFileSync(item,"utf8"));
        if (job?.fingerprint !== fingerprint)
          return bad("artifact_request_conflict","该请求编号已用于另一份保存。请核对文件和正文，不能用它覆盖其他内容。");
        if (job.phase === "saved") {
          const accepted = receipt(job.version,true);
          if (existsSync(slot)) {
            try {cleanup();} catch {Object.assign(accepted,{cleanupPending:true,...backup()});}
          }
          return accepted;
        }
        assert(job.phase === "pending");
        if (existsSync(slot)) {
          ordinaryDir(slot);
          if (existsSync(old) && existsSync(file) && job.nextId && inspect(file,true).id === job.nextId) {
            installed = true;
            removeKnown(stage,incoming,job.nextId);
            return finish();
          }
          restore();
          cleanup();
        }
      }
      const original = inspect(file);
      const prev = baseline(file);
      if (!prev || !same(prev.workspaceDir,ws))
        return bad("artifact_untracked","当前项目没有这份文件的基线，请回读后先用 artifact_track 登记。");
      if (prev.currentVersionId !== expectedVersion || prev.currentSha256 !== expected || original.sha !== expected)
        return stopped();
      const initial = {phase:"pending",fingerprint,originalId:original.id};
      if (!job) {
        if (existsSync(slot)) return bad("artifact_slot_busy","已存在无法核实的暂存目录。请先核对保存记录与原件。");
        writeFileSync(item,JSON.stringify(initial),{flag:"wx",mode:0o600,flush:true});
      } else record(item,initial);
      job = initial;
      if (incoming === expected) return finish();

      mkdirSync(slot,{mode:0o700});
      ordinaryDir(slot);
      writeFileSync(stage,content,{mode:original.mode,flag:"wx",flush:true});
      const ready = inspect(stage);
      assert(ready.sha === incoming);
      job.nextId = ready.id;
      record(item,job);
      // Verify hard links before moving the original. Never fall back to
      // blind overwrite on a filesystem where no-replace linking is absent.
      linkSync(stage,probe);
      removeKnown(probe,incoming,job.nextId);
      assert(permitted() && targetPath(ws,filePath) === file);
      const latest = inspect(file);
      if (latest.id !== original.id || latest.sha !== expected) {
        cleanup();
        return stopped();
      }
      renameSync(file,old);
      const held = inspect(old);
      if (held.sha !== expected || held.id !== original.id) {
        // We just moved this file ourselves. Put a concurrent editor's save
        // back if still identical, never adopt an unknown file after restart.
        restore(held);
        cleanup();
        return stopped();
      }
      assert(permitted() && targetPath(ws,filePath) === file);
      linkSync(stage,file); // EEXIST preserves a concurrent save from any other editor.
      installed = true;
      removeKnown(stage,incoming,job.nextId);
      return finish();
    } catch {
      if (!installed && job?.phase === "pending" && job.fingerprint === fingerprint && existsSync(slot)) {
        try {restore();cleanup();} catch {}
      }
      if (installed) return bad("artifact_save_uncertain", "已提交文件，未能核对全部保存记录。请保留请求号回读，勿换号覆盖。",
        409, {written:null,requestId,...(existsSync(old) ? backup() : {})});
      if (job?.fingerprint === fingerprint && existsSync(old)) return bad("artifact_concurrent_save",
        "检测到同时保存或原件发生变化，未强制替换当前文件。请回读并对比 recoveryFile 留下的材料。",409,backup());
      return bad("artifact_unavailable","未保存。请确认原件是单一的普通 UTF-8 文件、未被独占，且磁盘支持同卷硬链接。");
    }
  };
}
