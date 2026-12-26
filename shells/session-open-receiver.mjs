// Bind to a host's own local RPC handler only when it has these native capabilities.
// createOnce must atomically check the active account, pin (fromHost, requestId) and
// enforce the requested profile. inspect must read the host, not reconstruct a request.
import { createHash } from "node:crypto";
import { sameWorkspace } from "../core/shared-text-ws.mjs";

const protocol = "exo.session.open.v1";
const sha = text => createHash("sha256").update(text, "utf8").digest("hex");
const fail = reason => ({ ok: false, reason });
const str = x => typeof x === "string" && x.trim().length > 0;

export function createOpenReceiver({ hostId, describe, createOnce, inspect }) {
  if (!str(hostId) || [describe, createOnce, inspect].some(fn => typeof fn !== "function"))
    throw new TypeError("缺少原生宿主的账号、创建或会话观察能力。");
  return async function receive(b) {
    try {
      if (b?.protocol !== protocol || !["describe", "create", "status"].includes(b.op)) return fail("bad_protocol");
      const current = await describe();
      if (!str(current?.accountRef) || !Array.isArray(current.profiles)) return fail("no_current_account");
      if (b.op === "describe") return {
        ok: true, protocol, hostId, accountRef: current.accountRef,
        profiles: current.profiles.map(({ model, sessionMode, extraCost, externalShare }) =>
          ({ model, sessionMode, extraCost, externalShare })),
      };
      if (b.targetHostId !== hostId || b.accountScope !== "current" || b.accountRef !== current.accountRef ||
          ![b.requestId, b.fromHost, b.workspaceDir, b.model, b.sessionMode].every(str)) return fail("wrong_target");
      if (!current.profiles.some(p => p.model === b.model && p.sessionMode === b.sessionMode))
        return fail("missing_profile");
      const key = { fromHost: b.fromHost, requestId: b.requestId, accountRef: current.accountRef };
      if (b.op === "create") {
        if (b.mode !== "new" || b.sessionId !== undefined || !str(b.message) || b.message.length > 16000 ||
            sha(b.message) !== b.messageSha256) return fail("invalid_payload");
        const created = await createOnce({
          ...key, workspaceDir: b.workspaceDir, model: b.model, sessionMode: b.sessionMode,
          ...(b.title ? { title: b.title } : {}), message: b.message,
        });
        return str(created?.sessionId) ? { ok: true, sessionId: created.sessionId } : fail("creation_unconfirmed");
      }
      if ("message" in b || "messageSha256" in b) return fail("unexpected_content");
      const actual = await inspect(key);
      if (!actual || actual.accountRef !== current.accountRef || actual.created !== true ||
          actual.fromHost !== key.fromHost || actual.requestId !== key.requestId || !str(actual.sessionId) ||
          (b.sessionId && b.sessionId !== actual.sessionId) || actual.model !== b.model ||
          actual.sessionMode !== b.sessionMode || !sameWorkspace(actual.workspaceDir, b.workspaceDir)) return fail("wrong_session");
      if ((await describe())?.accountRef !== current.accountRef) return fail("account_changed");
      const accepted = str(actual.firstUserMessage);
      const usable = actual.nativeVisible === true && actual.inputReady === true;
      return {
        ok: true, protocol, ...key, accountScope: "current", targetHostId: hostId,
        created: true, sessionId: actual.sessionId, workspaceDir: actual.workspaceDir, model: actual.model,
        sessionMode: actual.sessionMode, contextAccepted: accepted, nativeVisible: actual.nativeVisible === true,
        inputReady: actual.inputReady === true,
        ...(accepted ? { messageSha256: sha(actual.firstUserMessage) } : {}),
        ...(usable && accepted && str(actual.firstReply) ? { firstReply: actual.firstReply } : {}),
      };
    } catch { return fail("host_unavailable"); }
  };
}
