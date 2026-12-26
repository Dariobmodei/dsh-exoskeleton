import assert from "node:assert/strict";
import { appendFileSync, closeSync, mkdtempSync, openSync, renameSync, rmSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TimelineStore } from "./timeline.ts";
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), "timeline-view-"));
  try {
    const target = join(dir, "timeline.jsonl");
    return fn(new TimelineStore(target), target);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
const input = summary => ({ actor:"codex", kind:"sync", summary, data:{ items:[{ label:summary }] } });
const record = (seq, summary) => JSON.stringify({ id:"ev-"+seq, seq, ...input(summary) });
const names = store => store.readView().map(e => e.summary);

test("readView protects missing files and deeply frozen snapshots while legacy readers get detached copies", () => fixture(store => {
  const empty = store.readView();
  assert.ok(Object.isFrozen(empty));
  const item = store.append(input("alpha"));
  const first = store.readView();
  assert.strictEqual(store.readView(), first);
  assert.throws(() => first[0].data.items.push({}), TypeError);
  assert.throws(() => { first[0].data.items[0].label = "overwrite"; }, TypeError);
  const all = store.readAll(), since = store.readSince(0);
  all[0].data.items[0].label = "all";
  since[0].data.items[0].label = "since";
  item.data.items[0].label = "append";
  assert.equal(first[0].data.items[0].label, "alpha");
  store.append(input("beta"));
  assert.deepEqual(names(store), ["alpha", "beta"]);
  assert.equal(first.length, 1);
  assert.equal(empty.length, 0);
  assert.equal(store.readSince(1)[0].id, "ev-2");
}));

test("a hot reader notices external append, truncation, replacement, removal and recreation", () => fixture((store,file) => {
  store.append(input("one"));
  const original = store.readView();
  new TimelineStore(file).append(input("two"));
  assert.deepEqual(names(store), ["one", "two"]);
  truncateSync(file, 0);
  assert.deepEqual(names(store), []);
  writeFileSync(file, record(3, "three") + "\n");
  assert.deepEqual(names(store), ["three"]);
  writeFileSync(file + ".new", record(3, "other") + "\n");
  renameSync(file + ".new", file);
  assert.deepEqual(names(store), ["other"]);
  assert.equal(store.append(input("four")).seq, 4);
  rmSync(file);
  assert.deepEqual(names(store), []);
  assert.equal(store.append(input("after")).seq, 1);
  assert.equal(original[0].summary, "one");
}));

test("partial external records can finish, and a subsequent local append cannot merge with a torn tail", () => fixture((store,file) => {
  const second = record(2,"中文");
  writeFileSync(file,record(1,"base") + "\r\n" + second.slice(0,-1));
  assert.deepEqual(names(store), ["base"]);
  appendFileSync(file, second.slice(-1));
  assert.deepEqual(names(store), ["base","中文"]);
  store.append(input("three"));
  appendFileSync(file, '{"seq":4,"broken":"');
  const event = store.append(input("four"));
  assert.equal(event.seq, 4);
  assert.deepEqual(names(new TimelineStore(file)), ["base","中文","three","four"]);
}));

test("above the 12 MiB cache bound a valid final record without LF and the following append both survive reopen", () => fixture((store,file) => {
  // Padding avoids creating a large project or allocating many timeline objects.
  const fd = openSync(file,"wx");
  try {
    const spaces = Buffer.alloc(65536,32);
    for (let i=0; i<192; i++) writeSync(fd,spaces);
  } finally { closeSync(fd); }
  appendFileSync(file, "\n" + record(1,"prior"));
  assert.equal(store.append(input("new")).seq, 2);
  assert.deepEqual(names(new TimelineStore(file)), ["prior","new"]);
}));