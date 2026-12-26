// Isolated regression for T-0058 claim-guidance: sibling rerouting keeps the old
// claim safe, overlapping paths never mislead, and narrowing/conflict rules hold.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coordinate, projectTeam, view } from "./coordination.mjs";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

function createFixture(t, tickets = [{ ticketId: "T-0058", nodeId: "project-claim-help", column: "in-progress" }]) {
  const dir = mkdtempSync(join(tmpdir(), "claim-guidance-"));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  if (t?.after) t.after(remove);
  else if (t?.onTestFinished) t.onTestFinished(remove);
  const file = join(dir, "timeline.jsonl");
  const ws = join(dir, "workspace");
  let seq = 0;
  const timeline = {
    readAll() {
      if (!existsSync(file)) return [];
      const raw = readFileSync(file, "utf8").trim();
      return raw ? raw.split(/\r?\n/).map((line) => JSON.parse(line)) : [];
    },
    append(entry) {
      const event = { ...entry, id: "ev-" + randomUUID(), seq: ++seq, recordedAt: new Date().toISOString() };
      appendFileSync(file, JSON.stringify(event) + "\n", "utf8");
      return event;
    },
  };
  const state = {
    workspaceDir: ws,
    blueprint: {
      principles: ["keep claims narrow and explicit"],
      nodes: tickets.map((x) => ({
        id: x.nodeId, title: x.nodeId, summary: "synthetic", form: "module",
        scenario: "test", capability: "claim", parentId: null, previewVersionId: null, dependsOn: [],
      })),
    },
    tickets: { columns: { inProgress: tickets } },
  };
  const kernel = { getState: () => state };
  const team = (now = Date.now()) => projectTeam(timeline, ws, now);
  const call = (actor, sessionId, action, args, now = Date.now()) => {
    const current = team(now);
    const api = { actor, sessionId, ws, timeline, kernel, assertCurrent() {} };
    return coordinate(api, current, action, {
      requestId: args.requestId ?? "req-" + randomUUID(),
      directionRef: args.directionRef ?? current.ref,
      ...args,
    });
  };
  const active = (actor, sessionId, now = Date.now()) => view(team(now), actor, sessionId).activeClaims;
  return { dir, file, ws, timeline, team, call, active, remove };
}

test("同级与不交叠路径拒绝原子替换、零写入且明确提示先取新再放旧", (t) => {
  const f = createFixture(t);
  const held = f.call("antigravity", "ag-root-1", "claim", {
    ticketId: "T-0058", scope: "organs/team/a.mjs", note: "先改 A 文件",
  });
  const prefixHeld = f.call("antigravity", "ag-root-1", "claim", {
    ticketId: "T-0058", scope: "src/claim", note: "前缀边界对照",
  });
  const countBefore = f.timeline.readAll().length;
  const rawBefore = readFileSync(f.file, "utf8");

  for (const [oldClaim, nextScope] of [
    [held, "organs/team/b.mjs"],
    [held, "docs/other.md"],
    [prefixHeld, "src/claim-next"],
  ]) {
    assert.throws(
      () => f.call("antigravity", "ag-root-1", "claim", {
        ticketId: "T-0058", scope: nextScope, replacesClaimId: oldClaim.id, note: "尝试同级替换",
      }),
      (err) => {
        assert.match(err.message, /只能收窄到原范围内的具体子目录或文件/);
        assert.match(err.message, /不带 replacesClaimId 另做 claim/);
        assert.match(err.message, /回读确认新认领有效后再 release 原认领/);
        assert.match(err.message, /失败时保留原件/);
        return true;
      },
    );
  }

  assert.equal(f.timeline.readAll().length, countBefore);
  assert.equal(readFileSync(f.file, "utf8"), rawBefore);
  const claims = f.active("antigravity", "ag-root-1");
  assert.equal(claims.length, 2);
  assert.equal(claims.find((c) => c.id === held.id)?.until, held.until);
  assert.equal(claims.find((c) => c.id === prefixHeld.id)?.scope, "src/claim");
});

test("按提示先不带 replacesClaimId 认领同级新路径，回读确认后再交还旧认领", (t) => {
  const f = createFixture(t);
  const oldClaim = f.call("antigravity", "ag-root-1", "claim", {
    ticketId: "T-0058", scope: "organs/team/a.mjs", note: "原同级范围",
  });
  const newClaim = f.call("antigravity", "ag-root-1", "claim", {
    ticketId: "T-0058", scope: "organs/team/b.mjs", note: "先取同级新范围",
  });

  const both = f.active("antigravity", "ag-root-1");
  assert.deepEqual(both.map((c) => c.scope).sort(), ["organs/team/a.mjs", "organs/team/b.mjs"]);

  f.call("antigravity", "ag-root-1", "release", { claimId: oldClaim.id, note: "新范围已生效，释放旧范围" });
  const remaining = f.active("antigravity", "ag-root-1");
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, newClaim.id);
  assert.equal(remaining[0].scope, "organs/team/b.mjs");

  const peerClaim = f.call("codex", "cx-root-1", "claim", {
    ticketId: "T-0058", scope: "organs/team/a.mjs", note: "接手已释放旧路径",
  });
  assert.equal(peerClaim.scope, "organs/team/a.mjs");
});

test("同级新认领因他人冲突或方向过期失败时，原认领完整保留", (t) => {
  const f = createFixture(t);
  const agOld = f.call("antigravity", "ag-root-1", "claim", {
    ticketId: "T-0058", scope: "organs/team/a.mjs", note: "原认领",
  });
  const codexHeld = f.call("codex", "cx-root-1", "claim", {
    ticketId: "T-0058", scope: "organs/team/b.mjs", note: "同伴已占同级文件",
  });

  // Attempting replacesClaimId to sibling fails without mutating state
  assert.throws(
    () => f.call("antigravity", "ag-root-1", "claim", {
      ticketId: "T-0058", scope: "organs/team/b.mjs", replacesClaimId: agOld.id, note: "同级改道",
    }),
    /不带 replacesClaimId 另做 claim/,
  );

  // Following guidance: claiming b.mjs fails due to conflict, while a.mjs stays intact
  assert.throws(
    () => f.call("antigravity", "ag-root-1", "claim", {
      ticketId: "T-0058", scope: "organs/team/b.mjs", note: "先尝试新路径",
    }),
    new RegExp(`已由 codex 认领 ${codexHeld.id}`),
  );

  // Stale directionRef failure also preserves original claim
  assert.throws(
    () => f.call("antigravity", "ag-root-1", "claim", {
      ticketId: "T-0058", scope: "organs/team/c.mjs", directionRef: "stale-direction-ref", note: "方向已旧",
    }),
    /directionRef/,
  );

  const claims = f.active("antigravity", "ag-root-1");
  assert.equal(claims.length, 2);
  assert.ok(claims.some((c) => c.id === agOld.id && c.scope === "organs/team/a.mjs"));
  assert.ok(claims.some((c) => c.id === codexHeld.id && c.scope === "organs/team/b.mjs"));
});

test("扩大到父目录、祖先目录或重复原路径等交叠情形拒绝、零写入且不误导先取新再放旧", (t) => {
  const f = createFixture(t);
  const held = f.call("antigravity", "ag-root-1", "claim", {
    ticketId: "T-0058", scope: "organs/team/sub/file.mjs", note: "原窄范围",
  });
  const countBefore = f.timeline.readAll().length;

  for (const overlapScope of ["organs/team/sub", "organs", "organs/team/sub/file.mjs", "organs\\team\\sub\\"]) {
    assert.throws(
      () => f.call("antigravity", "ag-root-1", "claim", {
        ticketId: "T-0058", scope: overlapScope, replacesClaimId: held.id, note: "尝试交叠替换",
      }),
      (err) => {
        assert.match(err.message, /只能收窄到原范围内的具体子目录或文件/);
        assert.match(err.message, /交叠/);
        assert.match(err.message, /保留原认领并先协商/);
        assert.doesNotMatch(err.message, /另做 claim|不带 replacesClaimId|release/);
        return true;
      },
    );
  }

  assert.equal(f.timeline.readAll().length, countBefore);
  const claims = f.active("antigravity", "ag-root-1");
  assert.equal(claims.length, 1);
  assert.equal(claims[0].id, held.id);
});

test("正常收窄、所有权、有效期、工单、冲突与原请求防重均保持原规则", (t) => {
  const f = createFixture(t, [
    { ticketId: "T-0058", nodeId: "project-claim-help", column: "in-progress" },
    { ticketId: "T-0059", nodeId: "project-other", column: "in-progress" },
  ]);
  const parent = f.call("antigravity", "ag-root-1", "claim", {
    ticketId: "T-0058", scope: "organs/team", minutes: 90, note: "目录认领",
  });

  // Ownership, session, ticket, and expiry checks still gate before guidance
  for (const [actor, sid, tid, scope] of [
    ["antigravity", "ag-other-session", "T-0058", "organs/team/coordination.mjs"],
    ["codex", "cx-root-1", "T-0058", "organs/team/coordination.mjs"],
    ["antigravity", "ag-root-1", "T-0059", "organs/team/coordination.mjs"],
    ["codex", "cx-root-1", "T-0058", "docs/sibling.md"],
  ]) {
    assert.throws(
      () => f.call(actor, sid, "claim", { ticketId: tid, scope, replacesClaimId: parent.id, note: "越权替换" }),
      /只有原认领会话可在同一工单收窄自己仍有效的范围/,
    );
  }

  // Normal atomic narrowing preserves original until and idempotency
  const reqId = "narrow-once-1";
  const narrowArgs = {
    ticketId: "T-0058", scope: "organs/team/coordination.mjs",
    replacesClaimId: parent.id, note: "收窄到单文件", requestId: reqId,
  };
  const narrowed = f.call("antigravity", "ag-root-1", "claim", narrowArgs);
  assert.equal(narrowed.scope, "organs/team/coordination.mjs");
  assert.equal(narrowed.replacesClaimId, parent.id);
  assert.equal(narrowed.previousScope, "organs/team");
  assert.equal(narrowed.until, parent.until);

  const replay = f.call("antigravity", "ag-root-1", "claim", narrowArgs);
  assert.equal(replay.replay, true);
  assert.equal(replay.active, true);
  assert.equal(replay.id, narrowed.id);

  assert.throws(
    () => f.call("antigravity", "ag-root-1", "claim", { ...narrowArgs, note: "同号改内容" }),
    /拒绝复用/,
  );

  // Freed sibling under original directory is now claimable by peer; narrowed file remains protected
  const peerSibling = f.call("codex", "cx-root-1", "claim", {
    ticketId: "T-0058", scope: "organs/team/common.mjs", note: "领取已让出的同级文件",
  });
  assert.equal(peerSibling.scope, "organs/team/common.mjs");
  assert.throws(
    () => f.call("codex", "cx-root-1", "claim", {
      ticketId: "T-0058", scope: "organs/team/coordination.mjs", note: "冲突校验",
    }),
    new RegExp(`已由 antigravity 认领 ${narrowed.id}`),
  );

  // Expired claim cannot be narrowed or rerouted
  const expiredNow = Date.parse(narrowed.until) + 1000;
  assert.throws(
    () => f.call("antigravity", "ag-root-1", "claim", {
      ticketId: "T-0058", scope: "organs/team/coordination.mjs/sub", replacesClaimId: narrowed.id, note: "过期替换",
    }, expiredNow),
    /只有原认领会话可在同一工单收窄自己仍有效的范围/,
  );
});
