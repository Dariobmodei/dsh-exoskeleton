import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDraftLink } from "./draft-link.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const cli = fileURLToPath(new URL("./draft-link.mjs", import.meta.url));
const prompt = "接手 #蓝图 100% + 🧠 &model=xxx ?=（只看项目文档）";
const fileName = "GPT-接续.url";

function isolated(run) {
  const dir = mkdtempSync(join(tmpdir(), "exo-draft-中文 #%-"));
  try { run(realpathSync.native(dir)); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

test("only path and prompt survive URI decoding, no model or persistence claim", () => isolated(workspaceDir => {
  const draft = createDraftLink({ workspaceDir, prompt });
  assert.equal(draft.saved, false);
  assert.equal(draft.ready, false);
  assert.equal(draft.state, "draft");
  assert.match(draft.next, /Persistent.*发送/u);
  const uri = new URL(draft.url);
  assert.equal(uri.protocol + "//" + uri.host + uri.pathname, "codex://threads/new");
  assert.equal(uri.hash, "");
  assert.deepEqual([...uri.searchParams], [["path", workspaceDir], ["prompt", prompt]]);
}));

test("shortcut uses exclusive create in the selected directory", () => isolated(workspaceDir => {
  const args = { workspaceDir, prompt, fileName };
  const { url, saved } = createDraftLink(args);
  assert.equal(saved, true);
  assert.throws(() => createDraftLink({ ...args, prompt: "替换" }), /未覆盖/u);
  assert.equal(readFileSync(join(workspaceDir, fileName), "ascii"), "[InternetShortcut]\r\nURL=" + url + "\r\n");
}));

test("reject invalid destinations, unintended lines, devices and overlong shortcuts", () => isolated(workspaceDir => {
  for (const path of ["relative", "//share/dir", "\\\\server\\share", "file:///tmp", cli, join(workspaceDir, "missing")]) {
    assert.throws(() => createDraftLink({ workspaceDir: path, prompt }));
  }
  for (const name of ["", "../bad.url", "x\\bad.url", "x.url:out", "bad.url.exe", "con.url", "COM1.URL", "x\r\n.url", "a".repeat(81) + ".url"]) {
    assert.throws(() => createDraftLink({ workspaceDir, prompt, fileName: name }));
  }
  for (const text of [null, " ", "one\nURL=two", "a\0b", "a\tb", "\ud800", "中".repeat(300), "x".repeat(2001)]) {
    assert.throws(() => createDraftLink({ workspaceDir, prompt: text }));
  }
}));

test("CLI creates only the draft and does not print content, URL or path", () => isolated(workspaceDir => {
  const invoke = input => spawnSync(process.execPath, [cli, workspaceDir, fileName], { input, encoding: "utf8" });
  const result = invoke(prompt + "\r\n");
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output).sort(), ["next", "ready", "saved", "state"]);
  assert.equal(output.ready, false);
  assert.equal(output.saved, true);
  assert.equal(output.state, "draft");
  assert.ok(!result.stdout.includes(workspaceDir) && !result.stdout.includes(prompt));
  assert.ok(readFileSync(join(workspaceDir, fileName), "ascii").includes(encodeURIComponent(prompt)));
  for (const bad of [prompt, "a\nb", Buffer.from([0xff]), "x".repeat(2100)]) {
    const failure = invoke(bad);
    assert.equal(failure.status, 1);
    assert.equal(failure.stdout, "");
    assert.ok(!failure.stderr.includes(workspaceDir) && !failure.stderr.includes(prompt));
  }
}));
