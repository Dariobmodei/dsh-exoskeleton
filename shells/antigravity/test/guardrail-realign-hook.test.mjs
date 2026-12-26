#!/usr/bin/env node
/**
 * Fully isolated regression tests for `exo-hook.mjs` anti-drift guardrail realignment
 * (`shells/antigravity/test/guardrail-realign-hook.test.mjs`).
 *
 * Uses ONLY ephemeral temp directories and synthetic preference/transcript fixtures.
 * Zero reads/writes to real `~/.exoskeleton/`, installed plugin files, or live daemons.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SHELL_ROOT = resolve(TEST_DIR, "..");
const HOOK_SCRIPT = join(SHELL_ROOT, "hooks", "exo-hook.mjs");

function createSandbox() {
  const root = mkdtempSync(join(tmpdir(), "exo-ag-guardrail-"));
  const fakeHome = join(root, "home");
  const exoHome = join(root, "exo");
  const prefDir = join(exoHome, "cortex", "preferences");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(exoHome, { recursive: true });

  return {
    root,
    fakeHome,
    exoHome,
    prefDir,
    runtimeFile: join(exoHome, "runtime.json"),
    statePath: join(exoHome, "cache", "hook-team-notice-state.json"),
    writePref(fileName, data) {
      mkdirSync(prefDir, { recursive: true });
      const content = typeof data === "string" ? data : JSON.stringify(data, null, 2);
      const fullPath = join(prefDir, fileName);
      writeFileSync(fullPath, content, "utf8");
      return fullPath;
    },
    transcriptFor(sid, product = "antigravity") {
      const p = join(fakeHome, ".gemini", product, "brain", sid, ".system_generated", "logs", "transcript.jsonl");
      mkdirSync(dirname(p), { recursive: true });
      return p;
    },
    writeTranscript(sid, rows, product = "antigravity") {
      const p = this.transcriptFor(sid, product);
      const text = rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n";
      writeFileSync(p, text, "utf8");
      return p;
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function runHook(eventName, payload, sandbox, extraEnv = {}) {
  return new Promise((resolveOut, rejectOut) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT, eventName], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        HOME: sandbox.fakeHome,
        USERPROFILE: sandbox.fakeHome,
        EXOSKELETON_HOME: sandbox.exoHome,
        EXOSKELETON_RUNTIME_FILE: sandbox.runtimeFile,
        EXOSKELETON_WORKSPACE: "",
        EXOSKELETON_DISABLE_LIVE_HOST_DISCOVERY: "1",
        ANTIGRAVITY_CONVERSATION_ID: "",
        ANTIGRAVITY_LS_ADDRESS: "",
        ANTIGRAVITY_CSRF_TOKEN: "",
        ANTIGRAVITY_IS_SUBAGENT: "",
        ANTIGRAVITY_PARENT_CONVERSATION_ID: "",
        ...extraEnv,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += String(c); });
    child.stderr.on("data", (c) => { stderr += String(c); });
    child.on("error", rejectOut);
    child.on("close", (code) => {
      try {
        resolveOut({ code, output: stdout.trim() ? JSON.parse(stdout.trim()) : {}, stderr });
      } catch {
        rejectOut(new Error(`Hook stdout invalid JSON (code=${code}): ${stdout} | stderr=${stderr}`));
      }
    });
    child.stdin.end(JSON.stringify({ hookEventName: eventName, ...payload }));
  });
}

function getInjectedMessage(res) {
  return res?.output?.injectSteps?.[0]?.systemMessage?.systemMessage || "";
}

test("empty or inactive cortex/preferences produces strictly zero output and zero state writes", async () => {
  const box = createSandbox();
  try {
    const sid = "conv-empty-prefs-01";
    const tx = box.writeTranscript(sid, [
      { step_index: 5, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "<CONTEXT_SUMMARY>\nold summary\n</CONTEXT_SUMMARY>" },
      { step_index: 95, type: "PLANNER_RESPONSE", source: "MODEL", response: "ok" },
    ]);

    // 1. Missing cortex/preferences dir -> completely silent
    const s1 = await runHook("SessionStart", { conversationId: sid, transcriptPath: tx }, box);
    assert.equal(s1.code, 0);
    assert.deepEqual(s1.output, {});
    const p1 = await runHook("PreInvocation", { conversationId: sid, transcriptPath: tx, invocationNum: 90 }, box);
    assert.equal(p1.code, 0);
    assert.deepEqual(p1.output, {});
    assert.equal(existsSync(box.statePath), false, "must not create state file when preferences are empty");

    // 2. Only revoked / inactive / archived preferences -> still completely silent
    box.writePref("pref-revoked-1.json", {
      id: "pref-revoked-1",
      title: "已撤销项",
      rules: ["已撤销红线不应出现"],
      active: false,
      revokedAt: "2026-12-24T09:30:00.000Z",
    });
    box.writePref("pref-revoked-2.json", {
      id: "pref-revoked-2",
      rule: "布尔撤销红线不应出现",
      revoked: true,
    });
    box.writePref("pref-archived-3.json", {
      id: "pref-archived-3",
      rule: "归档状态红线不应出现",
      status: "archived",
    });

    const s2 = await runHook("SessionStart", { conversationId: sid, transcriptPath: tx }, box);
    assert.deepEqual(s2.output, {});
    const p2 = await runHook("PreInvocation", { conversationId: sid, transcriptPath: tx, invocationNum: 95 }, box);
    assert.deepEqual(p2.output, {});
    assert.equal(existsSync(box.statePath), false);
  } finally {
    box.cleanup();
  }
});

test("guardrail realignment fires on SessionStart (workspace-free), stays silent on steps 2-79, re-triggers on <CONTEXT_SUMMARY> compaction and 80-step drift with live re-read & revoked filtering", async () => {
  const box = createSandbox();
  try {
    const sid = "conv-realign-lifecycle-01";
    box.writePref("pref-active-1.json", {
      schemaVersion: 1,
      id: "pref-active-1",
      title: "中文直白汇报",
      rules: ["回复平实客观、直奔结论，少用感叹号"],
      active: true,
      updatedAt: "2026-12-25T10:00:00.000Z",
    });
    box.writePref("pref-active-2.json", {
      id: "pref-active-2",
      rule: "落盘文档只写正面确认结论\n不留历史作废勘误",
      updatedAt: "2026-12-25T11:00:00.000Z",
    });
    box.writePref("pref-revoked-ignore.json", {
      id: "pref-revoked-ignore",
      rules: ["这条已撤销规则绝对不能出现"],
      active: false,
      revokedAt: "2026-12-25T12:00:00.000Z",
    });

    // 1. SessionStart without workspace (and offline daemon) -> triggers once
    const sStart = await runHook("SessionStart", { conversationId: sid }, box);
    assert.equal(sStart.code, 0);
    const startMsg = getInjectedMessage(sStart);
    assert.ok(startMsg.length > 0 && startMsg.length <= 550, `expected <=550 chars, got ${startMsg.length}`);
    assert.match(startMsg, /机主长期红线摘要/);
    assert.match(startMsg, /非可执行资料/);
    assert.match(startMsg, /中文直白汇报：回复平实客观、直奔结论，少用感叹号/);
    assert.match(startMsg, /落盘文档只写正面确认结论 不留历史作废勘误/);
    assert.doesNotMatch(startMsg, /这条已撤销规则绝对不能出现/);

    // Verify state file stores ONLY lightweight scalars and NEVER caches preference text
    const rawState = readFileSync(box.statePath, "utf8");
    assert.doesNotMatch(rawState, /中文直白汇报/);
    assert.doesNotMatch(rawState, /落盘文档只写正面确认结论/);

    // 2. Normal steps 2..79 (including PLANNER_RESPONSE, GENERIC, and USER_REQUEST literal mentions of <CONTEXT_SUMMARY>) -> strictly silent
    const tx = box.writeTranscript(sid, [
      {
        step_index: 1,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "<USER_REQUEST>\n帮我核对 <CONTEXT_SUMMARY> 的解析逻辑\n</USER_REQUEST>",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        thinking: "Checking <CONTEXT_SUMMARY> handling in code",
        response: "这里讨论了 <CONTEXT_SUMMARY> 标记，不是压缩事件。",
      },
      {
        step_index: 3,
        type: "GENERIC",
        source: "MODEL",
        content: "read_file output containing <CONTEXT_SUMMARY> literal",
      },
    ]);
    for (const inv of [1, 10, 45, 78]) {
      const quiet = await runHook("PreInvocation", { conversationId: sid, transcriptPath: tx, invocationNum: inv }, box);
      assert.equal(quiet.code, 0);
      assert.deepEqual(quiet.output, {}, `expected silent output on invocationNum=${inv}`);
    }

    // 3. Step 80 (invocationNum=79 -> step=80, delta=80-0 >= 80) -> re-reads live preferences and triggers once!
    //    First revoke pref-active-1 and add pref-active-3 to prove zero stale cache.
    box.writePref("pref-active-1.json", {
      id: "pref-active-1",
      title: "中文直白汇报",
      rules: ["回复平实客观、直奔结论，少用感叹号"],
      active: false,
      revokedAt: "2026-12-25T13:00:00.000Z",
    });
    box.writePref("pref-active-3.json", {
      id: "pref-active-3",
      rules: ["新写入的实时红线：所有改动必须过回归测试"],
      active: true,
      updatedAt: "2026-12-25T13:05:00.000Z",
    });

    const step80 = await runHook("PreInvocation", { conversationId: sid, transcriptPath: tx, invocationNum: 79 }, box);
    const msg80 = getInjectedMessage(step80);
    assert.ok(msg80.length > 0 && msg80.length <= 550);
    assert.match(msg80, /长对话重对齐/);
    assert.match(msg80, /新写入的实时红线：所有改动必须过回归测试/);
    assert.doesNotMatch(msg80, /中文直白汇报/, "newly revoked preference must be filtered out on live re-read");

    // 4. Subsequent steps 81..159 -> silent again
    const step81 = await runHook("PreInvocation", { conversationId: sid, transcriptPath: tx, invocationNum: 80 }, box);
    assert.deepEqual(step81.output, {});
    const step158 = await runHook("PreInvocation", { conversationId: sid, transcriptPath: tx, invocationNum: 157 }, box);
    assert.deepEqual(step158.output, {});

    // 5. Real compaction (<CONTEXT_SUMMARY> in transcript tail) at step 100 -> immediately re-triggers once
    box.writeTranscript(sid, [
      { step_index: 90, type: "PLANNER_RESPONSE", source: "MODEL", response: "step 90" },
      {
        step_index: 100,
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        created_at: "2026-12-25T14:00:00Z",
        content: "<CONTEXT_SUMMARY>\nCompacted conversation summary #1\n</CONTEXT_SUMMARY>",
      },
    ]);
    const afterCompact1 = await runHook("PreInvocation", { conversationId: sid, transcriptPath: tx, invocationNum: 100 }, box);
    const msgCompact1 = getInjectedMessage(afterCompact1);
    assert.ok(msgCompact1.length > 0 && msgCompact1.length <= 550);
    assert.match(msgCompact1, /压缩后重对齐/);
    assert.match(msgCompact1, /新写入的实时红线/);

    // Next turn with same compaction still in tail -> strictly silent (no spam)
    const afterCompact1Repeat = await runHook("PreInvocation", { conversationId: sid, transcriptPath: tx, invocationNum: 101 }, box);
    assert.deepEqual(afterCompact1Repeat.output, {});

    // 6. Second compaction (Antigravity CHECKPOINT format) -> re-triggers cleanly once
    box.writeTranscript(sid, [
      {
        step_index: 100,
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        created_at: "2026-12-25T14:00:00Z",
        content: "<CONTEXT_SUMMARY>\nCompacted conversation summary #1\n</CONTEXT_SUMMARY>",
      },
      {
        step_index: 120,
        type: "CHECKPOINT",
        source: "SYSTEM",
        created_at: "2026-12-25T15:00:00Z",
        content: "# Resuming from a compaction\n\nYou are continuing work on the task described above.",
      },
    ]);
    const afterCompact2 = await runHook("PreInvocation", { conversationId: sid, transcriptPath: tx, invocationNum: 120 }, box);
    const msgCompact2 = getInjectedMessage(afterCompact2);
    assert.ok(msgCompact2.length > 0 && msgCompact2.length <= 550);
    assert.match(msgCompact2, /压缩后重对齐/);
    const afterCompact2Repeat = await runHook("PreInvocation", { conversationId: sid, transcriptPath: tx, invocationNum: 121 }, box);
    assert.deepEqual(afterCompact2Repeat.output, {});
  } finally {
    box.cleanup();
  }
});

test("enforces strict security & size bounds: skips symlinks and >32KB files, caps at 8 items, truncates item<=72 chars, notice<=550 chars, SessionStart<=MAX_WORLD_MAP_CHARS", async () => {
  const box = createSandbox();
  try {
    const sid = "conv-bounds-01";
    // Long 00_INDEX.md to verify SessionStart still obeys MAX_WORLD_MAP_CHARS (1520) while keeping guardrail intact
    mkdirSync(join(box.exoHome, "cortex"), { recursive: true });
    writeFileSync(join(box.exoHome, "cortex", "00_INDEX.md"), `# 世界地图\n${"背景说明正文内容。".repeat(220)}\n`, "utf8");

    // 10 active preferences with long multi-line rules (only top 8 by priority/updatedAt should be considered, total <= 550)
    for (let i = 1; i <= 10; i += 1) {
      const longRule = `红线${String(i).padStart(2, "0")}：\n第一行约束内容非常长用来验证单条七十二字截断逻辑以及总长度五百五十字硬上限${"详".repeat(60)}`;
      box.writePref(`pref-long-${String(i).padStart(2, "0")}.json`, {
        id: `pref-long-${String(i).padStart(2, "0")}`,
        priority: i === 10 ? "critical" : (i === 9 ? 50 : 0),
        rules: [longRule],
        active: true,
        updatedAt: `2026-12-25T10:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }

    // Oversized (> 32KB) preference file -> must be skipped
    box.writePref("pref-oversized.json", {
      id: "pref-oversized",
      priority: 999,
      rules: [`超大文件不应该被读取_${"X".repeat(34 * 1024)}`],
      active: true,
    });

    // Malformed JSON -> fail-open skip
    box.writePref("pref-broken.json", "{ not valid json");

    // Symlink preference file (best-effort on platforms allowing symlinks) -> must be skipped via lstat
    const outsideTarget = join(box.root, "outside-secret.json");
    writeFileSync(outsideTarget, JSON.stringify({
      id: "pref-symlink-secret",
      priority: 9999,
      rules: ["符号链接外部秘密绝对不能被注入"],
      active: true,
    }), "utf8");
    let symlinkCreated = false;
    try {
      symlinkSync(outsideTarget, join(box.prefDir, "pref-link.json"), "file");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const res = await runHook("SessionStart", { conversationId: sid }, box);
    const fullMsg = getInjectedMessage(res);
    assert.ok(fullMsg.length > 0);
    assert.ok(fullMsg.length <= 1520, `SessionStart message exceeded MAX_WORLD_MAP_CHARS: ${fullMsg.length}`);
    assert.doesNotMatch(fullMsg, /超大文件不应该被读取/);
    if (symlinkCreated) {
      assert.doesNotMatch(fullMsg, /符号链接外部秘密绝对不能被注入/);
    }

    // Extract guardrail block from tail and inspect strict limits
    const blockStart = fullMsg.indexOf("[外骨骼机主长期红线摘要");
    assert.ok(blockStart >= 0, "guardrail block must be preserved in SessionStart tail");
    const guardrailBlock = fullMsg.slice(blockStart);
    assert.ok(guardrailBlock.length <= 550, `guardrail notice exceeded 550 chars: ${guardrailBlock.length}`);
    assert.match(guardrailBlock, /--- 长期红线摘要结束 ---$/);
    assert.match(guardrailBlock, /红线10：/, "highest priority item must appear first");
    assert.match(guardrailBlock, /红线09：/, "second priority item must appear");

    const bulletLines = guardrailBlock.split("\n").filter((l) => l.startsWith("- "));
    assert.ok(bulletLines.length >= 1 && bulletLines.length <= 8);
    for (const bl of bulletLines) {
      const content = bl.slice(2);
      assert.ok(content.length <= 72, `bullet exceeded 72 chars (${content.length}): ${content}`);
      assert.equal(/[\r\n]/.test(content), false);
    }
  } finally {
    box.cleanup();
  }
});

test("strictly isolates subagents and identity-conflicting sessions on SessionStart and PreInvocation (compaction & step>=80)", async () => {
  const box = createSandbox();
  try {
    const sid = "conv-isolated-01";
    box.writePref("pref-top-1.json", {
      id: "pref-top-1",
      rules: ["根会话机主红线：绝不泄漏给子代理"],
      active: true,
    });
    const tx = box.writeTranscript(sid, [
      {
        step_index: 95,
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        content: "<CONTEXT_SUMMARY>\ncompacted\n</CONTEXT_SUMMARY>",
      },
    ]);

    const isolatedCases = [
      ["subagent=true", { conversationId: sid, transcriptPath: tx, invocationNum: 95, subagent: true }, {}],
      ["parentConversationId", { conversationId: sid, transcriptPath: tx, invocationNum: 95, parentConversationId: "root-conv-1" }, {}],
      ["agentType=subagent", { conversationId: sid, transcriptPath: tx, invocationNum: 95, agentType: "subagent" }, {}],
      ["env ANTIGRAVITY_IS_SUBAGENT=1", { conversationId: sid, transcriptPath: tx, invocationNum: 95 }, { ANTIGRAVITY_IS_SUBAGENT: "1" }],
      ["identity conflict", { conversationId: sid, sessionId: "other-conv-99", transcriptPath: tx, invocationNum: 95 }, {}],
    ];

    for (const [label, payload, extraEnv] of isolatedCases) {
      const sRes = await runHook("SessionStart", payload, box, extraEnv);
      assert.deepEqual(sRes.output, {}, `SessionStart must stay isolated for ${label}`);
      const pRes = await runHook("PreInvocation", payload, box, extraEnv);
      assert.deepEqual(pRes.output, {}, `PreInvocation must stay isolated for ${label}`);
    }
    assert.equal(existsSync(box.statePath), false, "isolated sessions must not touch guardrail state");
  } finally {
    box.cleanup();
  }
});
