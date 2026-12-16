import { Express } from "express";
import { isOwner, requireAuth, requireMember } from "../auth/middleware";
import { db } from "../db/connection";
import { handledOf } from "../db/patterns-handled";
import { PATTERN_KINDS, PATTERN_SOURCES, PatternInput, PatternOutcome, patternsRepo } from "../db/patterns.repo";

/**
 * Patterns: the regularities the night job finds (docs/plans/PATTERNS.md, «The contract»).
 *
 *   GET  /patterns              → { patterns, open, score }   the owner, or the service token; `?all=1` adds the `gone`
 *   PUT  /patterns              { patterns, outcomes }        the night's whole set: the service token only → { ids }
 *   POST /patterns/:id/dismiss  the owner's session only
 *
 * Each pattern is read with `name` (the node's name now), `person_name` (the member's display name) and `handled`.
 */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^([01]?\d|2[0-3]):[0-5]\d$/;
const nameOfNodeStmt = db.prepare("SELECT name FROM nodes WHERE id = ?");
const userNameStmt = db.prepare("SELECT display_name FROM users WHERE id = ?");

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const strOrNull = (v: unknown): boolean => v === null || v === undefined || typeof v === "string";
const clockOrNull = (v: unknown): boolean => v === null || v === undefined || (typeof v === "string" && CLOCK.test(v));
const count = (v: unknown): boolean => Number.isInteger(v) && (v as number) >= 0;

/** The first thing wrong with one pattern the night job sent, or null. */
function problem(p: any): string | null {
  if (!p || typeof p !== "object") return "a pattern must be an object";
  if (p.id !== undefined && p.id !== null && !Number.isInteger(p.id)) return "id must be an integer";
  if (!PATTERN_KINDS.includes(p.kind)) return "kind must be device, room or person";
  if (!PATTERN_SOURCES.includes(p.source)) return "source must be hand, rooms, cameras, stays or talk";
  if (!isStr(p.thing) || !isStr(p.rhythm)) return "thing and rhythm are required";
  if (![p.node, p.channel, p.zone, p.person, p.flag, p.text].every(strOrNull)) return "node, channel, zone, person, flag and text must be text or null";
  if (!clockOrNull(p.from) || !clockOrNull(p.to)) return "from and to must be HH:MM or null";
  if (!count(p.hits) || !count(p.chances)) return "hits and chances must be whole numbers";
  if (!Array.isArray(p.marks) || !p.marks.every((m: any) => m && DAY.test(m.day) && typeof m.hit === "boolean")) return "marks must be [{day, hit}]";
  if (typeof p.guess !== "boolean") return "guess must be true or false";
  if (p.predict !== undefined && p.predict !== null && !(typeof p.predict === "string" && DAY.test(p.predict))) return "predict must be YYYY-MM-DD";
  return null;
}

function normalize(p: any): PatternInput {
  return {
    ...(p.id != null ? { id: p.id } : {}),
    kind: p.kind, source: p.source, thing: p.thing,
    node: p.node ?? null, channel: p.channel ?? null, value: p.value ?? null,
    zone: p.zone ?? null, person: p.person ?? null, rhythm: p.rhythm,
    from: p.from ?? null, to: p.to ?? null, hits: p.hits, chances: p.chances, marks: p.marks,
    guess: p.guess, flag: p.flag ?? null, text: p.text ?? null, predict: p.predict ?? null,
  };
}

export function initPatternsRoutes(app: Express) {
  app.get("/patterns", requireAuth, (req, res) => {
    if (req.user && !isOwner(req.user)) return res.status(403).json({ error: "forbidden" });
    const patterns = patternsRepo.list(req.query.all === "1").map((p) => {
      const node = p.node ? (nameOfNodeStmt.get(p.node) as { name: string | null } | undefined) : undefined;
      const user = p.person ? (userNameStmt.get(p.person) as { display_name: string } | undefined) : undefined;
      return { ...p, name: node?.name ?? null, person_name: user?.display_name ?? null, handled: handledOf(p, user ? [user.display_name] : []) };
    });
    return res.json({ patterns, open: patternsRepo.open(), score: patternsRepo.score() });
  });

  app.put("/patterns", requireAuth, (req, res) => {
    if (req.user) return res.status(403).json({ error: "forbidden" });
    const { patterns, outcomes = [] } = req.body || {};
    if (!Array.isArray(patterns) || !Array.isArray(outcomes)) return res.status(400).json({ error: "patterns and outcomes must be lists" });
    for (const p of patterns) {
      const why = problem(p);
      if (why) return res.status(400).json({ error: why });
    }
    if (!outcomes.every((o: any) => o && Number.isInteger(o.id) && DAY.test(o.day) && typeof o.hit === "boolean")) return res.status(400).json({ error: "outcomes must be [{id, day, hit}]" });
    try {
      return res.json({ ids: patternsRepo.replace(patterns.map(normalize), outcomes as PatternOutcome[]) });
    } catch (e: any) {
      return res.status(400).json({ error: e?.message || "bad request" });
    }
  });

  app.post("/patterns/:id/dismiss", requireMember, (req, res) => {
    if (!isOwner(req.user)) return res.status(403).json({ error: "forbidden" });
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || !patternsRepo.dismiss(id)) return res.status(404).json({ error: "no such pattern" });
    return res.json({ ok: true });
  });
}
