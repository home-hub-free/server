import { db } from "./connection";

/** A member's paired phone and its record of silences (schema.ts `phones`, `phone_gaps`; src/home/). */
export interface PhoneRow { user_id: string; mac: string; ip: string | null; label: string; paired_at: string; last_answer: string | null }
export interface GapRow { id: number; user_id: string; from_ts: string; to_ts: string | null; seen_inside: number }

const all = db.prepare("SELECT * FROM phones");
const one = db.prepare("SELECT * FROM phones WHERE user_id = ?");
const put = db.prepare(
  `INSERT INTO phones (user_id, mac, ip, label, paired_at, last_answer) VALUES (@user_id, @mac, @ip, @label, @paired_at, @last_answer)
   ON CONFLICT(user_id) DO UPDATE SET mac = @mac, ip = @ip, label = @label, paired_at = @paired_at, last_answer = @last_answer`,
);
const answered = db.prepare("UPDATE phones SET last_answer = ?, ip = ? WHERE user_id = ?");
const moved = db.prepare("UPDATE phones SET mac = ?, ip = ? WHERE user_id = ?");
const del = db.prepare("DELETE FROM phones WHERE user_id = ?");
const delGaps = db.prepare("DELETE FROM phone_gaps WHERE user_id = ?");
const openGap = db.prepare("SELECT * FROM phone_gaps WHERE user_id = ? AND to_ts IS NULL ORDER BY id DESC LIMIT 1");
const addGap = db.prepare("INSERT INTO phone_gaps (user_id, from_ts) VALUES (?, ?)");
const closeGap = db.prepare("UPDATE phone_gaps SET to_ts = ? WHERE id = ?");
const markGap = db.prepare("UPDATE phone_gaps SET seen_inside = 1 WHERE id = ?");
const gapsSince = db.prepare("SELECT * FROM phone_gaps WHERE from_ts >= ? ORDER BY from_ts");
const prune = db.prepare("DELETE FROM phone_gaps WHERE from_ts < ?");

export const phonesRepo = {
  all: (): PhoneRow[] => all.all() as PhoneRow[],
  get: (userId: string): PhoneRow | undefined => one.get(userId) as PhoneRow | undefined,
  /** Pair (or pair again): the record of the phone it replaces goes with it. */
  pair(row: PhoneRow): void { delGaps.run(row.user_id); put.run(row); },
  answered: (userId: string, ts: string, ip: string): void => { answered.run(ts, ip, userId); },
  /** The same phone under a new address (the dashboard was opened on it): its record stays. */
  moved: (userId: string, mac: string, ip: string): void => { moved.run(mac, ip, userId); },
  remove(userId: string): void { delGaps.run(userId); del.run(userId); },
  openGap: (userId: string): GapRow | undefined => openGap.get(userId) as GapRow | undefined,
  addGap: (userId: string, from: string): void => { addGap.run(userId, from); },
  closeGap: (id: number, to: string): void => { closeGap.run(to, id); },
  markGap: (id: number): void => { markGap.run(id); },
  gapsSince: (from: string): GapRow[] => gapsSince.all(from) as GapRow[],
  prune: (before: string): void => { prune.run(before); },
};
