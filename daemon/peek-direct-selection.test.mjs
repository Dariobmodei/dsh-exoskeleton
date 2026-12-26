import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
import { mountAiDiscoveryRoutes } from "./ai-discovery-routes.mjs";
import { directSelection } from "./peek-material-routes.mjs";

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function fixture(t) {
  const homeDir = mkdtempSync(join(tmpdir(), "exo-peek-direct-"));
  const registry = new Map(), calls = [];
  const config = { provider:"openai", providerName:"模拟", model:"demo", baseUrl:"http://127.0.0.1:9/test", apiKey:"fixture-only" };
  function configure(overrides = {}) {
    writeFileSync(join(homeDir, "desktop-brain.json"), JSON.stringify({ ...config, ...overrides }));
  }
  configure();
  const options = { reply:"已核对", duringRead:undefined };
  const instance = mountAiDiscoveryRoutes({
    register(route) { registry.set(route.path, route.handler); return () => registry.delete(route.path); },
  }, {
    homeDir, exoHome:homeDir, directSelection,
    async readDirectBody(req) {
      await options.duringRead?.();
      return req.body;
    },
    async fetchFn(url, init) {
      calls.push({ url,body:JSON.parse(init.body) });
      return Response.json({ choices:[{message:{content:options.reply}}] });
    },
    sendJson(res, status, json) { Object.assign(res, { status, json }); },
  });
  (t.after ? t.after.bind(t) : t.onTestFinished.bind(t))(() => { instance.dispose(); rmSync(homeDir, { recursive:true, force:true }); });
  const directTarget = directSelection(instance.getDirectBrainState());
  const send = async (override = {}) => {
    const response = {};
    const body = {
      message:"核对这份校样", directTarget, history:[],
      attachments:[{name:"图.png",mimeType:"image/png",dataB64:pixel},{name:"文.md",content:"尾句-441"}], ...override,
    };
    await registry.get("/api/exoskeleton/desktop/direct-chat")({method:"POST",body}, response);
    return response;
  };
  return { send, directTarget, calls, configure, options };
}

test("quick drop pins the exact provider, model and base URL after the last upload byte", async t => {
  const { send, calls, configure, options } = fixture(t);
  for (const change of [{ model:"other" }, { provider:"anthropic" }, { baseUrl:"http://127.0.0.1:9/other" }]) {
    configure();
    const onReading = Promise.withResolvers(), uploaded = Promise.withResolvers();
    options.duringRead = () => { onReading.resolve(); return uploaded.promise; };
    const pending = send({message:"长".repeat(65000)});
    await onReading.promise;
    configure(change);
    uploaded.resolve();
    const result = await pending;
    assert.equal(result.status, 409);
    assert.equal(result.json.reason, "selection_changed");
  }
  assert.equal(calls.length, 0);
});

test("quick drop rejects a missing selection or an empty model answer", async t => {
  const { send, calls, options } = fixture(t);
  const none = await send({directTarget:undefined});
  assert.equal(none.status, 400);
  assert.equal(none.json.reason, "selection_required");
  assert.equal(calls.length, 0);
  options.reply = "  \n";
  const empty = await send();
  assert.equal(empty.status, 502);
  assert.equal(empty.json.reason, "empty_reply");
  assert.equal(calls.length, 1);
});

test("quick drop confirms its target and the whole text and binary payload before success", async t => {
  const { send, calls, directTarget } = fixture(t);
  const result = await send();
  assert.equal(result.status, 200);
  assert.equal(result.json.target, directTarget);
  assert.equal(result.json.reply, "已核对");
  assert.deepEqual(result.json.attachmentsAccepted, {
    total:2, textCount:1, binaryCount:1, binaryBytes:Buffer.from(pixel,"base64").length,
  });
  assert.equal(calls.length, 1);
  const actual = JSON.stringify(calls[0].body);
  assert.ok(actual.includes(pixel) && actual.includes("尾句-441"));
});

test("same-provider text-only quick notes still work with no mixed attachment selection", async t => {
  const { send, calls } = fixture(t);
  const result = await send({directTarget:undefined,attachments:[{name:"稿.txt",content:"稿件末句"}]});
  assert.equal(result.status, 200);
  assert.equal(result.json.attachmentsAccepted.binaryCount, 0);
  assert.equal(calls.length, 1);
  assert.ok(JSON.stringify(calls[0].body).includes("稿件末句"));
});
