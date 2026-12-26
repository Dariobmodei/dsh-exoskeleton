const { test: register } = process.env.VITEST ? await import("vitest") : await import("node:test");
const test = process.env.VITEST
  ? (name, run) => register(name, ctx => run({ after: fn => ctx.onTestFinished(fn) }))
  : register;
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mountSessionRelayRoutes } from "../daemon/session-relay.mjs";
import { createWarRoomOrgan } from "./war-room.mjs";
import { seatPointers, seats } from "./team/seats.mjs";
import { sendProjectMessage } from "./team/participation.mjs";

function fixture(t, reverse = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "exo-seat-")));
  const ws = join(home,"校样");
  mkdirSync(ws);
  const actor = reverse ? "antigravity" : "codex", sessionId = randomUUID(), targetSessionId = randomUUID();
  const targetHostId = reverse ? "codex" : "antigravity";
  const rows = [], handoffs = [], state = {};
  const install = () => mountSessionRelayRoutes({register:() => () => {}}, {
    exoHome:home, codexReturnEnabled:false, getConnectedShells:() => [],
    insertProjectCodex:async () => ({state:"unknown",reason:"host_timeout"}),
    handoffInbox:{async sendHandoff(body) {
      handoffs.push(body);
      return {ok:true,noteId:"test-"+handoffs.length};
    }},
  });
  const api = {
    ws, actor, sessionId, directionRef:"demo-owner-direction", assertCurrent() {},
    team:{
      latest:{ id:"ev-1" }, confirmedSessions:new Set([JSON.stringify([actor,sessionId])]),
      events:[{actor:targetHostId,data:{participantSessionId:targetSessionId}}],
    },
    relay:install(),
    timeline:{
      readAll:() => rows,
      append(event) {
        if (state.interrupt && event.data.action === "sent") throw Error("simulated interruption");
        const item = {id:"ev-"+(rows.length+1), ...event};
        rows.push(item);
        return item;
      },
    },
  };
  t.after(() => { api.relay.dispose(); rmSync(home,{recursive:true,force:true}); });
  let war = createWarRoomOrgan();
  const args = {roomId:"proof",seatId:"review",requestId:"verify",targetHostId,targetSessionId,message:"核对编号 441"};
  const plan = (extra={}) => seats(api,"seat_plan",{...args,...extra},war);
  const send = (p,extra={}) => {
    const {directionRef,...params}=p.next.args;
    assert.equal(directionRef,api.directionRef);
    return seats(api,"seat_send",{...params,confirmed:true,...extra},war);
  };
  const receipt = key => seats(api,"seat_receipt",key,war);
  function restart() { api.relay.dispose(); api.relay = install(); war = createWarRoomOrgan(); }
  const room = (action,extra) => war.invoke(action,{roomId:args.roomId,workspaceDir:ws,...extra});
  return {state,api,args,rows,plan,send,receipt,handoffs,room,restart};
}

test("preview is safe before a direction and while the originating session has yet to align", async t => {
  const f = fixture(t);
  f.api.team.latest = null;
  const p = await f.plan();
  assert.ok(p.previewOnly && !p.dispatched);
  await assert.rejects(f.send(p),/direction/);
  f.api.team.latest = {id:"ev-1"};
  f.api.team.confirmedSessions.clear();
  await assert.rejects(f.send(p),/align/);
  assert.equal(f.handoffs.length,0);
});

test("a matching regular letter cannot impersonate a confirmed seat delivery", async t => {
  const f = fixture(t), p = await f.plan();
  const {message,targetHostId,targetSessionId,requestId} = f.args;
  await sendProjectMessage(f.api,{message,targetHostId,targetSessionId,requestId:"seat-"+requestId});
  await assert.rejects(f.receipt({planId:p.planId}),/其他来信/);
  await assert.rejects(f.send(p),/其他来信/);
  assert.equal(f.handoffs.length,1);
  assert.equal(seatPointers(f.api)[0].deliveryId,undefined);
});

test("an untrusted request body alone cannot set a seat marker", async t => {
  const f = fixture(t), p = await f.plan();
  const r = await f.api.relay.sendToSession({...f.args,fromHost:f.api.actor,fromSessionId:f.api.sessionId,
    mode:"existing",workspaceDir:f.api.ws,seatPlanId:p.planId,queueOnly:true,idempotencyKey:"synthetic"});
  assert.equal(r.ok,true);
  assert.equal(r.delivery.seatPlanId,undefined);
  await assert.rejects(f.receipt({deliveryId:r.deliveryId}));
});

for (const reverse of [false,true]) {
  test((reverse?"AG to Codex":"Codex to AG")+" remains one original after a crash before saving the sent event", async t => {
    const f = fixture(t,reverse), p = await f.plan();
    f.state.interrupt = true;
    await assert.rejects(f.send(p),/simulated interruption/);
    assert.equal(f.handoffs.length,1);
    f.restart();
    f.state.interrupt = false;
    const [ptr] = seatPointers(f.api);
    assert.ok(ptr.deliveryId);
    const r = await f.receipt({deliveryId:ptr.deliveryId});
    assert.equal(r.planId,p.planId);
    assert.equal(r.readConfirmed,false);
    const replay = await f.plan();
    assert.equal(replay.dispatched,true);
    assert.equal(replay.next.action,"seat_receipt");
    assert.equal(replay.next.args.deliveryId,ptr.deliveryId);
    assert.equal((await f.send(p)).deliveryId,ptr.deliveryId);
    assert.equal(f.handoffs.length,1);
    assert.equal(f.rows.filter(e=>e.data.action==="sent").length,1);
  });
}

test("unconfirmed plan does not change seats on sleep, reassignment, or restart", async t => {
  const f = fixture(t);
  f.room("create_room",{seats:["review","backup"]});
  const p = await f.plan();
  f.room("mark_seat_sleep",{seatId:"review"});
  await assert.rejects(f.send(p),/休眠/);
  f.room("wake_seat",{seatId:"review"});
  await f.plan({requestId:"different",targetSessionId:randomUUID()});
  await f.plan({requestId:"back"});
  await assert.rejects(f.send(p),/变化/);
  f.restart();
  await assert.rejects(f.send(p),/重启/);
  assert.equal(f.handoffs.length,0);
});

test("only the original recipient's dated evidence confirms a read, independent of transport", async t => {
  const f = fixture(t), p = await f.plan(), sent = await f.send(p);
  const deliveryId = sent.deliveryId;
  const original = f.api.relay.projectOriginal({...f.api,workspaceDir:f.api.ws,deliveryId});
  const check = () => f.receipt({deliveryId});
  const seen = {ackedAt:original.createdAt,ackedBy:f.args.targetHostId,ackedSessionId:f.args.targetSessionId,
    ackEvidence:"本人已核对来信",ackStatus:"acknowledged"};
  for (const bad of [{ackEvidence:" "},{ackedBy:f.api.actor},{ackedSessionId:randomUUID()},
    {ackedAt:"1990-01-01T00:00:00Z"},{ackedAt:"unknown"},{deliveredToSessionId:randomUUID()}]) {
    Object.assign(original,seen,bad);
    assert.equal((await check()).readConfirmed,false);
    delete original.deliveredToSessionId;
  }
  Object.assign(original,seen);
  assert.equal((await check()).workStatus,"read");
  original.ackStatus="in_progress";
  assert.equal((await check()).workStatus,"in_progress");
  original.ackStatus="done";
  assert.equal((await check()).workStatus,"reported_done");
});

test("legacy receipt requires the exact prior sender timeline and matching original", async t => {
  const f = fixture(t), p = await f.plan(), sent = await f.send(p);
  const deliveryId = sent.deliveryId;
  const original = f.api.relay.projectOriginal({...f.api,workspaceDir:f.api.ws,deliveryId});
  delete original.seatPlanId;
  assert.equal((await f.receipt({deliveryId})).planId,p.planId);
  original.message+="wrong";
  await assert.rejects(f.receipt({deliveryId}),/不一致/);
  original.message=f.args.message;
  f.rows.pop();
  await assert.rejects(f.receipt({planId:p.planId}),/其他来信/);
});
