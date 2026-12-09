import { db } from "./connection";

/**
 * What every device and sensor did (schema.ts `node_history`). Written by the ingestion seam for each channel change
 * it passes (clients/ingestion.ts), read by `GET /history` (the harness's `history` tool). A value equal to the one
 * last kept for that channel is not kept again: the seam's change baseline starts empty when the hub restarts.
 */
export interface HistoryRow { ts: string; node: string; zone: string | null; channel: string; value: unknown; source: string; actor: string | null }

export const HISTORY_DAYS = 365;
export const HISTORY_LIMIT = 5000;

const lastStmt = db.prepare("SELECT value FROM node_history WHERE node = ? AND channel = ? ORDER BY ts DESC, id DESC LIMIT 1");
const insertStmt = db.prepare("INSERT INTO node_history (ts, node, zone, channel, value, source, actor) VALUES (?, ?, ?, ?, ?, ?, ?)");
const pruneStmt = db.prepare("DELETE FROM node_history WHERE ts < ?");

const row = (r: any): HistoryRow => ({ ts: r.ts, node: r.node, zone: r.zone, channel: r.channel, value: JSON.parse(r.value), source: r.source, actor: r.actor });

/** Keep one channel change. Never throws: history must not break a device action. */
export function recordChange(c: { ts: string; node: string; zone?: string; channel: string; value: unknown; source: string; actor?: string | null }): void {
  try {
    const value = JSON.stringify(c.value);
    const last = lastStmt.get(c.node, c.channel) as { value: string } | undefined;
    if (last && last.value === value) return;
    insertStmt.run(c.ts, c.node, c.zone || null, c.channel, value, c.source, c.actor || null);
  } catch { /* a history row is never worth a failed write */ }
}

/**
 * The changes of `nodes` (all when empty) between `from` and `to` (ISO), oldest first, at most `limit`; and for each
 * channel the last change before `from` (what it was when the window opened, and since when).
 */
export function historyBetween(q: { nodes?: string[]; channel?: string; from: string; to: string; limit?: number }): { rows: HistoryRow[]; before: HistoryRow[]; more: boolean } {
  const nodes = (q.nodes || []).filter(Boolean);
  const where = [nodes.length ? `node IN (${nodes.map(() => "?").join(",")})` : "1=1", q.channel ? "channel = ?" : "1=1"].join(" AND ");
  const args = [...nodes, ...(q.channel ? [q.channel] : [])];
  const limit = Math.max(1, Math.min(HISTORY_LIMIT, q.limit || HISTORY_LIMIT));
  const rows = db.prepare(`SELECT * FROM node_history WHERE ${where} AND ts >= ? AND ts < ? ORDER BY ts ASC, id ASC LIMIT ?`).all(...args, q.from, q.to, limit + 1) as any[];
  const before = db.prepare(`SELECT h.* FROM node_history h JOIN (SELECT node, channel, MAX(ts) AS ts FROM node_history WHERE ${where} AND ts < ? GROUP BY node, channel) b
    ON h.node = b.node AND h.channel = b.channel AND h.ts = b.ts`).all(...args, q.from) as any[];
  return { rows: rows.slice(0, limit).map(row), before: before.map(row), more: rows.length > limit };
}

/** Drop what is older than a year. */
export function pruneHistory(now = Date.now()): number {
  return pruneStmt.run(new Date(now - HISTORY_DAYS * 86_400_000).toISOString()).changes;
}

/** The nodes that kept `channel` since `from` (ISO): which boards have a battery to report on. */
export function nodesWithChannel(channel: string, from: string): string[] {
  return (db.prepare("SELECT DISTINCT node FROM node_history WHERE channel = ? AND ts >= ?").all(channel, from) as { node: string }[]).map((r) => r.node);
}

/** One node's values of one channel from `from` to `to` (ISO), oldest first, with the last one before `from` in
 * front of them: a whole year of a battery's readings in one read, past the row cap of `historyBetween`. */
export function channelSeries(node: string, channel: string, from: string, to: string): { ts: string; value: unknown }[] {
  const before = db.prepare("SELECT ts, value FROM node_history WHERE node = ? AND channel = ? AND ts < ? ORDER BY ts DESC, id DESC LIMIT 1").get(node, channel, from) as { ts: string; value: string } | undefined;
  const rows = db.prepare("SELECT ts, value FROM node_history WHERE node = ? AND channel = ? AND ts >= ? AND ts < ? ORDER BY ts ASC, id ASC").all(node, channel, from, to) as { ts: string; value: string }[];
  return [...(before ? [before] : []), ...rows].map((r) => ({ ts: r.ts, value: JSON.parse(r.value) }));
}
