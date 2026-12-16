import { db } from "./connection";

/**
 * Patterns (see schema.ts): the regularities the night job finds, kept by the hub and served to the dashboard
 * (docs/plans/PATTERNS.md). The night job sends its whole set each night (`replace`); a pattern is found by its
 * id, or, sent without one, by its `thing`, `rhythm` and `from`. `handled` (is a rule or a calendar row already
 * doing it) is worked out on read, never stored.
 */
export const PATTERN_KINDS = ["device", "room", "person"] as const;
export const PATTERN_SOURCES = ["hand", "rooms", "cameras", "stays", "talk"] as const;
export type PatternState = "live" | "gone" | "dismissed";

export interface PatternMark { day: string; hit: boolean }
/** What the night job sends for one pattern (and what is stored). */
export interface PatternInput {
  id?: number;
  kind: string; source: string; thing: string;
  node: string | null; channel: string | null; value: unknown;
  zone: string | null; person: string | null;
  rhythm: string; from: string | null; to: string | null;
  hits: number; chances: number; marks: PatternMark[];
  guess: boolean; flag: string | null; text: string | null;
  predict?: string | null;
}
export interface PatternRow extends Omit<PatternInput, "predict" | "id"> {
  id: number; state: PatternState; first_seen: string; updated_at: string;
}
export interface PatternOutcome { id: number; day: string; hit: boolean }
export interface OpenPrediction { id: number; day: string }
export interface PatternScore { day: string; right: number; of: number }

const allStmt = db.prepare("SELECT * FROM patterns ORDER BY id ASC");
const liveStateStmt = db.prepare("SELECT * FROM patterns WHERE state != 'gone' ORDER BY id ASC");
const byIdStmt = db.prepare("SELECT * FROM patterns WHERE id = ?");
const byKeyStmt = db.prepare("SELECT id FROM patterns WHERE thing = ? AND rhythm = ? AND from_time IS ? ORDER BY id ASC LIMIT 1");
const insertStmt = db.prepare(
  `INSERT INTO patterns (kind, source, thing, node, channel, value, zone, person, rhythm, from_time, to_time, hits, chances, marks, guess, flag, text, state, first_seen)
   VALUES (@kind, @source, @thing, @node, @channel, @value, @zone, @person, @rhythm, @from_time, @to_time, @hits, @chances, @marks, @guess, @flag, @text, 'live', @first_seen)`,
);
const updateStmt = db.prepare(
  `UPDATE patterns SET kind = @kind, source = @source, thing = @thing, node = @node, channel = @channel, value = @value, zone = @zone,
     person = @person, rhythm = @rhythm, from_time = @from_time, to_time = @to_time, hits = @hits, chances = @chances, marks = @marks,
     guess = @guess, flag = @flag, text = @text, updated_at = datetime('now') WHERE id = @id`,
);
const stateStmt = db.prepare("UPDATE patterns SET state = ?, updated_at = datetime('now') WHERE id = ?");
const goneStmt = db.prepare("UPDATE patterns SET state = 'gone', updated_at = datetime('now') WHERE state = 'live' AND id NOT IN (SELECT value FROM json_each(?))");
const predictStmt = db.prepare("INSERT OR IGNORE INTO pattern_predictions (pattern_id, day) VALUES (?, ?)");
const outcomeStmt = db.prepare("UPDATE pattern_predictions SET outcome = ? WHERE pattern_id = ? AND day = ?");
const openStmt = db.prepare("SELECT pattern_id AS id, day FROM pattern_predictions WHERE outcome IS NULL ORDER BY day ASC, pattern_id ASC");
const lastScoredStmt = db.prepare("SELECT day FROM pattern_predictions WHERE outcome IS NOT NULL ORDER BY day DESC LIMIT 1");
const scoreStmt = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(outcome), 0) AS hit FROM pattern_predictions WHERE day = ? AND outcome IS NOT NULL");

function today(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function toRow(r: any): PatternRow {
  return {
    id: r.id, kind: r.kind, source: r.source, thing: r.thing,
    node: r.node, channel: r.channel, value: r.value == null ? null : JSON.parse(r.value),
    zone: r.zone, person: r.person, rhythm: r.rhythm, from: r.from_time, to: r.to_time,
    hits: r.hits, chances: r.chances, marks: JSON.parse(r.marks),
    guess: !!r.guess, flag: r.flag, text: r.text,
    state: r.state, first_seen: r.first_seen, updated_at: r.updated_at,
  };
}

function params(p: PatternInput) {
  return {
    kind: p.kind, source: p.source, thing: p.thing, node: p.node, channel: p.channel,
    value: p.value === undefined || p.value === null ? null : JSON.stringify(p.value),
    zone: p.zone, person: p.person, rhythm: p.rhythm, from_time: p.from, to_time: p.to,
    hits: p.hits, chances: p.chances, marks: JSON.stringify(p.marks), guess: p.guess ? 1 : 0, flag: p.flag, text: p.text,
  };
}

export class PatternsRepo {
  /** Every pattern not `gone`; with `all`, those too. Oldest first. */
  list(all = false): PatternRow[] {
    return ((all ? allStmt : liveStateStmt).all() as any[]).map(toRow);
  }

  get(id: number): PatternRow | undefined {
    const r = byIdStmt.get(id);
    return r ? toRow(r) : undefined;
  }

  /**
   * The night's whole set, in one transaction. A pattern with an id is updated (an id that is not there throws), one
   * without is found by its thing, rhythm and from, or created. A `gone` one found again is `live` again; a `dismissed`
   * one keeps its state (its evidence is updated). A `live` pattern left out becomes `gone`. `predict` keeps one
   * prediction for that day; `outcomes` score earlier ones. Returns the ids in the order sent.
   */
  replace(patterns: PatternInput[], outcomes: PatternOutcome[] = []): number[] {
    return db.transaction(() => {
      const ids: number[] = [];
      for (const p of patterns) {
        let id = p.id ?? (byKeyStmt.get(p.thing, p.rhythm, p.from) as { id: number } | undefined)?.id;
        if (id !== undefined) {
          const current = byIdStmt.get(id) as any;
          if (!current) throw new Error(`pattern ${id} not found`);
          updateStmt.run({ ...params(p), id });
          if (current.state === "gone") stateStmt.run("live", id);
        } else {
          id = Number(insertStmt.run({ ...params(p), first_seen: today() }).lastInsertRowid);
        }
        if (p.predict) predictStmt.run(id, p.predict);
        ids.push(id);
      }
      goneStmt.run(JSON.stringify(ids));
      for (const o of outcomes) outcomeStmt.run(o.hit ? 1 : 0, o.id, o.day);
      return ids;
    })();
  }

  /** Throw the pattern out: it stays dismissed even when the night job finds it again. */
  dismiss(id: number): boolean {
    return stateStmt.run("dismissed", id).changes > 0;
  }

  /** The predictions not scored yet. */
  open(): OpenPrediction[] {
    return openStmt.all() as OpenPrediction[];
  }

  /** How the most recent day that has scored predictions went; null when none is scored. */
  score(): PatternScore | null {
    const last = lastScoredStmt.get() as { day: string } | undefined;
    if (!last) return null;
    const s = scoreStmt.get(last.day) as { n: number; hit: number };
    return { day: last.day, right: s.hit, of: s.n };
  }
}

export const patternsRepo = new PatternsRepo();
