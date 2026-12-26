import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { serve } from "./adapter.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

test("serve 在父进程失联时自动清理并注销退出，不留孤儿僵尸", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let closed = 0;
  let parentAlive = true;
  const done = serve({
    input,
    output,
    ppid: 999999,
    parentCheckIntervalMs: 25,
    isParentAlive: () => parentAlive,
    shell: {
      async observe() {},
      async close() { closed += 1; },
    },
  });

  // 正常响应一次 ping，证明父进程存活时不被误杀
  const lines = [];
  output.on("data", chunk => lines.push(chunk.toString("utf8")));
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
  await new Promise(r => setTimeout(r, 40));
  assert.match(lines.join(""), /"id":1/);

  // 模拟父进程退出，看护定时器应在短时间内触发干净注销退出
  parentAlive = false;
  await Promise.race([
    done,
    new Promise((_, reject) => setTimeout(() => reject(new Error("serve 未在父进程失联后退出")), 2000)),
  ]);
  assert.equal(closed, 1);
});

test("serve 在 stdout 发生 EPIPE 时安全注销退出而不抛未捕获异常", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let closed = 0;
  const done = serve({
    input,
    output,
    ppid: process.pid,
    parentCheckIntervalMs: 5000,
    isParentAlive: () => true,
    shell: {
      async observe() {},
      async close() { closed += 1; },
    },
  });

  await new Promise(r => setTimeout(r, 20));
  const err = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
  output.emit("error", err);

  await Promise.race([
    done,
    new Promise((_, reject) => setTimeout(() => reject(new Error("serve 未在 EPIPE 后退出")), 2000)),
  ]);
  assert.equal(closed, 1);
});

test("serve 在 stdin 结束且无进行中任务时干净注销退出", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let closed = 0;
  const done = serve({
    input,
    output,
    ppid: process.pid,
    parentCheckIntervalMs: 5000,
    isParentAlive: () => true,
    shell: {
      async observe() {},
      async close() { closed += 1; },
    },
  });

  input.end(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
  await Promise.race([
    done,
    new Promise((_, reject) => setTimeout(() => reject(new Error("serve 未在 stdin 结束后退出")), 2000)),
  ]);
  assert.equal(closed, 1);
});
