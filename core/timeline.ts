import { appendFileSync, statSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TimelineEvent, TimelineEventInput, TimelineReaderWriter } from "./contracts.ts";

const MAX_CACHE_BYTES = 12 * 1024 * 1024;
type ReadSnapshot = { events: readonly TimelineEvent[]; needsBreak: boolean };
type ReadCache = ReadSnapshot & { stamp: string };
const EMPTY_VIEW: readonly TimelineEvent[] = Object.freeze([]);
function immutable<T extends object>(value: T): T {
  // JSON.parse yields an acyclic tree. Use an explicit stack for deep input.
  const stack: object[] = [value];
  while (stack.length) {
    const current = stack.pop()!;
    for (const child of Object.values(current)) {
      if (child !== null && typeof child === "object") stack.push(child);
    }
    Object.freeze(current);
  }
  return value;
}

/**
 * Append-only bi-temporal project spine (`timeline.jsonl`).
 * Scratchpad drafts, blueprint decisions, cross-agent syncs, rotation handoffs,
 * and activity stream entries are all pure projections of this single log.
 */
export class TimelineStore implements TimelineReaderWriter {
  private readonly filePath: string;
  private listeners = new Set<(event: TimelineEvent) => void>();
  private cached: ReadCache | undefined;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /** Hot paths may share this view. Neither its entries nor nested payloads
   * are mutable, and the legacy readAll API still returns detached values. */
  readView(): readonly TimelineEvent[] {
    return this.snapshot().events;
  }

  // A file may be too large to cache. Keep its trailing delimiter state with
  // the current read so an append never joins two JSON records on disk.
  private snapshot(): ReadSnapshot {
    const before = this.stamp();
    if (!before) {
      this.cached = undefined;
      return { events: EMPTY_VIEW, needsBreak: false };
    }
    if (this.cached?.stamp === before) return this.cached;
    const raw = readFileSync(this.filePath, "utf8");
    const events: TimelineEvent[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as TimelineEvent;
        if (parsed && typeof parsed === "object" && typeof parsed.seq === "number") {
          events.push(immutable(parsed));
        }
      } catch {
        // Preserve a partial trailing record so a later append can finish it.
      }
    }
    const snapshot = { events: Object.freeze(events), needsBreak: !!raw && !raw.endsWith("\n") };
    const after = this.stamp();
    this.cached = before === after && Buffer.byteLength(raw) <= MAX_CACHE_BYTES
      ? { stamp: before, ...snapshot }
      : undefined;
    return snapshot;
  }

  private stamp(): string | undefined {
    const stat = statSync(this.filePath, { bigint: true, throwIfNoEntry: false });
    if (!stat) return undefined;
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
  }

  readAll(): TimelineEvent[] {
    return structuredClone(this.readView()) as TimelineEvent[];
  }

  readSince(afterSeq: number): TimelineEvent[] {
    return structuredClone(this.readView().filter((e) => e.seq > afterSeq));
  }

  append(input: TimelineEventInput): TimelineEvent {
    const { events: existing, needsBreak } = this.snapshot();
    const seq = existing.length > 0 ? existing[existing.length - 1].seq + 1 : 1;
    const now = new Date().toISOString();
    const event: TimelineEvent = {
      ...input,
      id: `ev-${seq}`,
      seq,
      recordedAt: now,
      validFrom: input.validFrom ?? now,
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const cached = this.cached;
    const line = JSON.stringify(event);
    const payload = (needsBreak ? "\n" : "") + line + "\n";
    appendFileSync(this.filePath, payload, "utf8");
    this.cached = undefined;
    if (cached) {
      const next = this.stamp();
      const [dev, ino, bytes] = cached.stamp.split("/");
      const newSize = Number(bytes) + Buffer.byteLength(payload);
      if (next?.startsWith([dev, ino, newSize, ""].join("/")) && newSize <= MAX_CACHE_BYTES) {
        this.cached = { stamp: next, events: Object.freeze([...existing, immutable(JSON.parse(line))]), needsBreak: false };
      }
    }
    for (const fn of this.listeners) fn(event);
    return event;
  }

  subscribe(fn: (event: TimelineEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Project active unpromoted/undiscarded scratchpad drafts directly from timeline.jsonl. */
  getOpenDrafts(): TimelineEvent[] {
    const all = this.readAll();
    const closedIds = new Set<string>();
    for (const ev of all) {
      if (ev.supersedes) closedIds.add(ev.supersedes);
      if (ev.data && typeof ev.data.closedDraftId === "string") {
        closedIds.add(ev.data.closedDraftId);
      }
    }
    return all.filter((ev) => ev.kind === "draft" && !closedIds.has(ev.id));
  }

  /** Project the latest rotation handoff snapshot for a role. */
  getLatestHandoff(actorRole: string): TimelineEvent | undefined {
    const all = this.readAll();
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].kind === "handoff" && all[i].actor === actorRole) return all[i];
    }
    return undefined;
  }

  /** Project cross-agent sync events visible to a target since a given sequence number. */
  getSyncMessagesSince(afterSeq: number, target: string): TimelineEvent[] {
    return this.readSince(afterSeq).filter(
      (ev) =>
        ev.kind === "sync" &&
        ev.actor !== target &&
        (!ev.to || ev.to === "broadcast" || ev.to === target),
    );
  }

  /** Reconstruct full causal history by following `supersedes` links backwards. */
  traceHistory(eventId: string): TimelineEvent[] {
    const byId = new Map(this.readAll().map((e) => [e.id, e]));
    const chain: TimelineEvent[] = [];
    const seen = new Set<string>();
    let cursor = byId.get(eventId);
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push(cursor);
      cursor = cursor.supersedes ? byId.get(cursor.supersedes) : undefined;
    }
    return chain;
  }
}
