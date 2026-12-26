// Public MCP operations crossing a real daemon boundary. All data are local synthetic fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startExoskeletonDaemon } from "./server.mjs";
import { createWorkflowLoopOrgan } from "../organs/workflow-loop.mjs";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

async function scenario() {
  const tmp = await realpath(tmpdir());
  const box = await mkdtemp(join(tmp, "exo-agent-operations-"));
  const home = join(box, "exo"), a = join(box, "a"), b = join(box, "b");
  let core, seq = 0;
  const post = async (path, body) => (await fetch(core.origin + "/api/exoskeleton/" + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  })).json();
  const call = async (name, op, args = {}, workspaceDir = a) => {
    const { result } = await post("mcp", { jsonrpc: "2.0", id: ++seq, method: "tools/call",
      params: { name: "exo_" + name, arguments: { op, workspaceDir, ...args } } });
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  const organ = async (organId, action, args, ws = a) => {
    const r = await call("organ", "call", { organId, action, args }, ws);
    return r.data ?? r;
  };
  try {
    await Promise.all([home, a, b].map(d => mkdir(d)));
    core = await startExoskeletonDaemon({ host: "127.0.0.1", port: 0, isolated: true, homeDir: home, workspaceDir: a,
      runtimeFilePath: join(home, "runtime.json"), discoveryPort: null, legacyEndpointPath: null, allowLiveHostDiscovery: false,
      disableHostProcessDiscovery: true, findCloudflaredFn: () => null });
    assert.ok(core.isIsolated && core.liveHostDiscoveryBlocked);
    const reviews = [{ model: "A", verdict: "approve" }, { model: "B", verdict: "revise" }];
    const manual = await call("organ", "review_compare", { args: { topic: "样例", reviews } });
    assert.ok(manual.compare.conflicts.length > 0);
    assert.equal((await call("organ", "review_compare", { reviews: [], topic: "空白" })).ok, false);
    assert.equal((await call("organ", "review_compare", { args: { workspaceDir: b, topic: "甲", reviews } })).ok, false);
    assert.equal((await call("organ", "review_compare", {}, b)).count, 0);

    const filePath = "draft.md", draft = join(a, filePath);
    await writeFile(draft, "original A");
    await writeFile(join(b, filePath), "original B");
    const guard = args => call("exec", "artifact_check", { filePath, ...args });
    const untracked = await guard();
    assert.equal(untracked.tracked, false);
    assert.equal(untracked.overwriteBlocked, true);
    const baseline = (await call("exec", "artifact_track", { filePath, actor: "agent" })).artifact;
    await writeFile(draft, "hand edit");
    assert.equal((await guard({ expectedVersion: baseline.currentVersionId })).overwriteBlocked, true);
    assert.equal((await guard({ expectedSha256: baseline.currentSha256 })).overwriteBlocked, true);
    const wf = (action, args = {}, ws = a) => organ("workflow-loop", action, args, ws);
    const definition = { id: "check-boundaries", targetFiles: [filePath],
      steps: [{ kind: "borrow", id: "ask", capability: "test.absent" }, { kind: "human_gate", id: "confirm" }] };
    await wf("define", { definition });
    const run = { runId: "isolated-run" }, start = { ...run, workflowId: definition.id };
    assert.ok((await wf("start", start)).run);
    await writeFile(draft, "edited");
    assert.equal((await wf("status", run, b)).ok, false);
    assert.equal((await wf("rollback", { ...run, toRound: 0 }, b)).ok, false);
    assert.equal(await readFile(draft, "utf8"), "edited");
    assert.equal((await wf("start", start, b)).ok, false);
    assert.equal((await wf("start", { workflowId: definition.id, workspaceDir: b })).ok, false);
    assert.equal((await wf("run_round", run)).ok, false);
    assert.equal((await wf("status", run)).run.currentRound, 0);
    assert.equal((await wf("conclude", { ...run, conclusion: "尚未确认" })).ok, false);
    const opened = await wf("run_round", { ...run, skipBorrow: true, requestHumanGate: true });
    const questionId = opened.pendingGate.questionId;
    assert.ok(questionId);
    assert.equal((await wf("request_human_gate", run)).pendingGate.questionId, questionId);
    assert.equal((await wf("run_round", { ...run, skipBorrow: true })).ok, false);
    const feedback = change => wf("submit_human_feedback", { ...run, questionId, ...change });
    assert.equal((await feedback({ questionId: "wrong", decision: "approve_finish" })).ok, false);
    await writeFile(draft, "changed since confirmation request");
    assert.equal((await feedback({ decision: "approve_finish" })).ok, false);
    await writeFile(draft, "edited");
    assert.equal((await feedback({ choice: "不满意，继续微调" })).decision, "continue");

    const roomId = "same-room";
    await organ("war-room", "create_room", { roomId, seats: ["author", "qa"] });
    assert.ok(!(await organ("war-room", "status", { roomId }, b)).room);
    const lease = (holder, ws) => organ("adaptive-swarm", "acquire_lease", { holder, paths: ["same/file.md"] }, ws);
    const first = await lease("A", a);
    assert.ok(first.granted && !(await lease("B", a)).granted && (await lease("B", b)).granted);
    assert.equal((await organ("adaptive-swarm", "release_lease", { leaseId: first.leaseId }, b)).removed, 0);
    assert.equal((await lease("B", a)).granted, false);

    const sessionId = randomUUID();
    const { noteId } = await call("bus", "handoff", { targetWorkspaceDir: b, targetSessionId: sessionId,
      title: "定向交接", message: "仅乙收取", idempotencyKey: "handoff-1" });
    assert.ok(noteId);
    assert.equal((await call("bus", "inbox", { markRead: false }, b)).count, 0);
    assert.equal((await call("bus", "inbox", { sessionId, markRead: false }, b)).count, 1);
    const note = { noteId, sessionId, reply: "已读" };
    assert.ok(!(await call("bus", "ack_handoff", note, a)).ok);
    assert.ok(!(await call("bus", "ack_handoff", { ...note, sessionId: randomUUID() }, b)).ok);
    assert.ok((await call("bus", "ack_handoff", note, b)).ok);

    const { deliveryId } = await call("bus", "send_session", { targetHostId: "antigravity", targetSessionId: sessionId,
      idempotencyKey: "queue-1", mode: "existing", wake: "queue", message: "仅甲收取" });
    assert.ok(deliveryId);
    const pull = { sessionId, hostId: "antigravity" };
    assert.equal((await post("sessions/pull", { ...pull, workspaceDir: b })).count, 0);
    assert.equal((await post("sessions/pull", { ...pull, workspaceDir: a })).count, 1);
    const evidence = { deliveryId, actor: "antigravity", summary: "已核对甲" };
    assert.ok(!(await call("bus", "ack_delivery", evidence)).ok);
    assert.ok(!(await call("bus", "ack_delivery", { ...evidence, sessionId }, b)).ok);
    assert.ok((await call("bus", "ack_delivery", { ...evidence, sessionId })).ok);
  } finally {
    await core?.close();
    if (dirname(box) === tmp) await rm(box, { recursive: true, force: true, maxRetries: 3 });
  }
}

const label = "公共工具通过实际中枢核对项目隔离、便笺、手改、人工复核与工作流拍板";
if (process.env.VITEST) test(label, scenario, 60000);
else test(label, { timeout: 60000 }, scenario);

test("急停时外部步骤尚在执行，阻止下一步和并发记账", async () => {
  const tmp = await realpath(tmpdir()), box = await mkdtemp(join(tmp, "exo-steps-"));
  const entered = Promise.withResolvers(), unblock = Promise.withResolvers();
  let count = 0;
  try {
    const loop = createWorkflowLoopOrgan({ exoHome: box, dispatchBorrow: async () => {
      count++;
      entered.resolve();
      await unblock.promise;
      return { ok: true };
    } });
    const invoke = (action, args = {}) => loop.invoke(action, { workspaceDir: box, ...args });
    const definition = { id: "concurrent", steps: ["first", "next"].map(id => ({ kind: "borrow", id, capability: "qa.delay" })) };
    await invoke("define", { definition });
    const { run } = await invoke("start", { workflowId: definition.id });
    const running = invoke("run_round", { runId: run.runId });
    await Promise.race([entered.promise, running.then(() => assert.fail("外部步骤未启动"))]);
    const parallel = await invoke("run_round", { runId: run.runId, skipBorrow: true });
    await loop.stopAll("测试急停");
    unblock.resolve();
    const result = await running;
    assert.equal(parallel.reason, "run_busy");
    assert.equal(result.reason, "run_halted");
    assert.equal(count, 1);
    const status = (await invoke("status", { runId: run.runId })).run;
    assert.equal(status.status, "halted");
    assert.equal(status.currentRound, 0);
  } finally {
    unblock.resolve();
    if (dirname(box) === tmp) await rm(box, { recursive: true, force: true, maxRetries: 3 });
  }
});
