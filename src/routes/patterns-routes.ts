import { Express, Request, Response } from "express";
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

const isStr = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const strOrNull = (value: unknown): boolean => value === null || value === undefined || typeof value === "string";
const clockOrNull = (value: unknown): boolean => value === null || value === undefined || (typeof value === "string" && CLOCK.test(value));
const count = (value: unknown): boolean => Number.isInteger(value) && (value as number) >= 0;

/** The first thing wrong with one pattern the night job sent, or null. */
function problem(pattern: any): string | null {
  if (!pattern || typeof pattern !== "object") return "a pattern must be an object";
  if (pattern.id !== undefined && pattern.id !== null && !Number.isInteger(pattern.id)) return "id must be an integer";
  if (!PATTERN_KINDS.includes(pattern.kind)) return "kind must be device, room or person";
  if (!PATTERN_SOURCES.includes(pattern.source)) return "source must be hand, rooms, cameras or talk";
  if (!isStr(pattern.thing) || !isStr(pattern.rhythm)) return "thing and rhythm are required";
  if (![pattern.node, pattern.channel, pattern.zone, pattern.person, pattern.flag, pattern.text].every(strOrNull)) return "node, channel, zone, person, flag and text must be text or null";
  if (!clockOrNull(pattern.from) || !clockOrNull(pattern.to)) return "from and to must be HH:MM or null";
  if (!count(pattern.hits) || !count(pattern.chances)) return "hits and chances must be whole numbers";
  if (!Array.isArray(pattern.marks) || !pattern.marks.every((mark: any) => mark && DAY.test(mark.day) && typeof mark.hit === "boolean")) return "marks must be [{day, hit}]";
  if (typeof pattern.guess !== "boolean") return "guess must be true or false";
  if (pattern.predict !== undefined && pattern.predict !== null && !(typeof pattern.predict === "string" && DAY.test(pattern.predict))) return "predict must be YYYY-MM-DD";
  return null;
}

function normalize(pattern: any): PatternInput {
  return {
    ...(pattern.id != null ? { id: pattern.id } : {}),
    kind: pattern.kind, source: pattern.source, thing: pattern.thing,
    node: pattern.node ?? null, channel: pattern.channel ?? null, value: pattern.value ?? null,
    zone: pattern.zone ?? null, person: pattern.person ?? null, rhythm: pattern.rhythm,
    from: pattern.from ?? null, to: pattern.to ?? null, hits: pattern.hits, chances: pattern.chances, marks: pattern.marks,
    guess: pattern.guess, flag: pattern.flag ?? null, text: pattern.text ?? null, predict: pattern.predict ?? null,
  };
}

function listPatterns(req: Request, res: Response) {
  if (req.user && !isOwner(req.user)) return res.status(403).json({ error: "forbidden" });
  const patterns = patternsRepo.list(req.query.all === "1").map((pattern) => {
    const node = pattern.node ? (nameOfNodeStmt.get(pattern.node) as { name: string | null } | undefined) : undefined;
    const user = pattern.person ? (userNameStmt.get(pattern.person) as { display_name: string } | undefined) : undefined;
    return { ...pattern, name: node?.name ?? null, person_name: user?.display_name ?? null, handled: handledOf(pattern, user ? [user.display_name] : []) };
  });
  return res.json({ patterns, open: patternsRepo.open(), score: patternsRepo.score() });
}

function replacePatterns(req: Request, res: Response) {
  if (req.user) return res.status(403).json({ error: "forbidden" });
  const { patterns, outcomes = [] } = req.body || {};
  if (!Array.isArray(patterns) || !Array.isArray(outcomes)) return res.status(400).json({ error: "patterns and outcomes must be lists" });
  for (const pattern of patterns) {
    const why = problem(pattern);
    if (why) return res.status(400).json({ error: why });
  }
  if (!outcomes.every((outcome: any) => outcome && Number.isInteger(outcome.id) && DAY.test(outcome.day) && typeof outcome.hit === "boolean")) return res.status(400).json({ error: "outcomes must be [{id, day, hit}]" });
  try {
    return res.json({ ids: patternsRepo.replace(patterns.map(normalize), outcomes as PatternOutcome[]) });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "bad request" });
  }
}

function dismissPattern(req: Request, res: Response) {
  if (!isOwner(req.user)) return res.status(403).json({ error: "forbidden" });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || !patternsRepo.dismiss(id)) return res.status(404).json({ error: "no such pattern" });
  return res.json({ ok: true });
}

export function initPatternsRoutes(app: Express) {
  app.get("/patterns", requireAuth, listPatterns);
  app.put("/patterns", requireAuth, replacePatterns);
  app.post("/patterns/:id/dismiss", requireMember, dismissPattern);
}
