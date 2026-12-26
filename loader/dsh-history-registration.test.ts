import { expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { apply } from "./index.js";
import { historyPath } from "./dsh-visible-history.js";

const shell = vi.hoisted(() => ({ getProvides: () => [] as { id:string; endpoint:string }[] }));
vi.mock("../shells/dsh/index.mjs", () => ({
  createDshShellBridge: (options: typeof shell) => {
    shell.getProvides = options.getProvides;
    return { start: async () => {}, sync: async () => {}, dispose: async () => {} };
  },
}));
vi.mock("./bootloader.js", () => ({
  createBootloader: () => ({
    start: async () => {}, stop: async () => {}, attachWebServer() {}, setBootOptions() {}, getKernel: () => null,
  }),
}));
vi.mock("./host-config.js", async importOriginal => ({
  ...await importOriginal<typeof import("./host-config.js")>(),
  loadDefineTool: async () => undefined,
  readManifestTools: () => [],
}));

it("advertises the mounted history callback only while the actual public controller is available", async () => {
  const root = await mkdtemp(join(tmpdir(), "fake-dsh-loader-"));
  const sid = "only.qa";
  const session = { id:sid, cwd:root };
  const routes = new Map<string, any>();
  const services = new Map<string, any>();
  const injections = new Map<string, (s:any)=>unknown>();
  let dispose = () => {};
  let reads = 0;
  services.set("agents", { list:() => [{ session }] });
  const ctx = {
    get: (name:string) => services.get(name),
    on: (event:string, cb:()=>void) => { if (event === "dispose") dispose = cb; return () => {}; },
    inject: (deps:string[], cb:(s:any)=>unknown) => injections.set(deps.join(),cb),
  };
  const webServer = {
    getOrigin: () => "http://127.0.0.1:1",
    register: (r:any) => { routes.set(r.path,r); return () => routes.delete(r.path); },
  };
  const advertised = () => shell.getProvides().find(r => r.id === "session.history");
  const post = async (extra = {}) => {
    const req = { method:"POST", socket:{remoteAddress:"127.0.0.1"},
      headers:{"content-type":"application/json",host:"127.0.0.1:1"},
      body:{sessionId:sid,workspaceDir:root}, ...extra };
    let payload: any;
    const res = { end:(body:string)=>{payload=JSON.parse(body);} };
    await routes.get(historyPath).handler(req,res);
    return payload;
  };
  try {
    apply(ctx,{homeDir:root,workspaceDir:root,exoskeletonBridge:true,exoskeletonDaemon:false});
    injections.get("webServer")?.({webServer});
    expect(routes.has(historyPath)).toBe(true);
    expect(advertised()).toBeUndefined();
    expect((await post()).reason).toBe("history_not_available");
    const sc = {events: async ({sessionId}:any, signal:AbortSignal) => {
      expect(sessionId).toBe(sid);
      expect(signal).toBeInstanceOf(AbortSignal);
      reads++;
      return {sessionId:sid,records:[{seq:1,type:"user/message",data:{role:"user",content:"demo"}}]};
    }};
    services.set("sessionController",sc);
    injections.get("sessionController")?.({sessionController:sc});
    expect(advertised()?.endpoint).toBe(webServer.getOrigin()+historyPath);
    expect((await post()).rows).toEqual([{pos:1,role:"user",phase:"user",text:"demo"}]);
    expect((await post({socket:{}})).reason).toBe("local_only");
    services.delete("sessionController");
    expect(advertised()).toBeUndefined();
    expect((await post()).reason).toBe("history_not_available");
    expect(reads).toBe(1);
    let prompts = 0, waits = 0;
    let response:any = {accepted:true};
    const sc2 = {
      create() { throw Error("must not create a new session"); },
      state: async () => ({cursor:32}),
      prompt: async (input:any) => {
        prompts++;
        expect(input.sessionId).toBe(sid);
        expect(input.mode).toBe("queue");
        expect(input.content).toEqual([{type:"text",text:"只发本条"}]);
        return typeof response === "function" ? response(input) : response;
      },
      wait: async () => {
        waits++;
        return { records:[{seq:33,type:"assistant/message",data:{message:{role:"assistant",content:"无关消息"}}}] };
      },
    };
    services.set("sessionController",sc2);
    injections.get("sessionController")?.({sessionController:sc2});
    const send = async (patch={}) => {
      const req={method:"POST",socket:{remoteAddress:"127.0.0.1"},headers:{"content-type":"application/json",host:"127.0.0.1:1"},
        body:{fromHost:"shellmind",pairedMobileTurn:true,sessionId:sid,workspaceDir:root,deliveryId:"SD-test-one",
          waitForReply:true,mode:"existing",message:"只发本条",...patch}};
      let payload:any;
      await routes.get("/api/workbench-v2/host/sessions/send").handler(req,{end:(body:string)=>{payload=JSON.parse(body);}});
      return payload;
    };
    const accepted=await send();
    expect(accepted.reply).toBeUndefined();
    expect(accepted.completed).toBe(false);
    expect(waits).toBe(0);
    response={message:{role:"assistant",content:[{type:"text",text:"直接答复"},{type:"thinking",text:"排除"}]}};
    expect(await send()).toMatchObject({ok:true,sessionId:sid,deliveryId:"SD-test-one",reply:"直接答复",completed:true});
    response={reply:"排除",partial:true};
    expect((await send()).reply).toBeUndefined();
    for (const patch of [{message:{role:"assistant",content:"排除",partial:true}},
      {type:"thinking",reply:"排除"},{reply:"排除",hidden:true},{reply:"排除",phase:"commentary"}]) {
      response=patch;
      expect((await send()).reply).toBeUndefined();
    }
    response={sessionId:"wrong",reply:"排除"};
    expect((await send()).ok).toBe(false);
    response={requestId:"wrong",reply:"排除"};
    expect((await send()).ok).toBe(false);
    const before=prompts;
    expect((await send({workspaceDir:join(root,"elsewhere")})).ok).toBe(false);
    expect((await send({sessionId:"wrong"})).ok).toBe(false);
    expect(prompts).toBe(before);
    response=()=>{ session.cwd=join(root,"changed"); return {reply:"排除"}; };
    expect((await send()).ok).toBe(false);
    expect(waits).toBe(0);
    dispose();
    expect(routes.has(historyPath)).toBe(false);
  } finally {
    dispose();
    await rm(root, {recursive:true,force:true});
  }
});
