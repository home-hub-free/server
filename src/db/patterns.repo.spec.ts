/**
 * Patterns repo + the `handled` lookup, against the in-memory test DB: replace semantics (update by id, create without,
 * left out → gone, gone found again → live, dismissed never changes state), predictions and their score, and each kind
 * of «handled».
 */
import { db } from "./connection";
import { handledOf } from "./patterns-handled";
import { PatternInput, patternsRepo } from "./patterns.repo";

const pat = (over: Partial<PatternInput> = {}): PatternInput => ({
  kind: "device", source: "hand", thing: "node:lamp:power:on",
  node: "lamp", channel: "power", value: true, zone: "sala", person: null,
  rhythm: "weekdays", from: "06:50", to: "07:20", hits: 7, chances: 8,
  marks: [{ day: "2026-11-25", hit: true }], guess: false, flag: null, text: null, ...over,
});

beforeEach(() => {
  for (const t of ["pattern_predictions", "patterns", "effect_conditions", "effect_arms", "effects", "timers", "nodes"]) db.exec(`DELETE FROM ${t}`);
});

describe("patterns repo", () => {
  it("creates without an id, updates by id, sets first_seen on create only", () => {
    const [id] = patternsRepo.replace([pat()]);
    const first = patternsRepo.get(id)!;
    expect(first).toMatchObject({ state: "live", hits: 7, value: true, from: "06:50", guess: false });
    db.prepare("UPDATE patterns SET first_seen = '2026-01-01' WHERE id = ?").run(id);
    expect(patternsRepo.replace([pat({ id, hits: 8, chances: 9 })])).toEqual([id]);
    expect(patternsRepo.get(id)).toMatchObject({ hits: 8, chances: 9, first_seen: "2026-01-01" });
  });

  it("finds a pattern sent without an id by thing, rhythm and from instead of duplicating it", () => {
    const [id] = patternsRepo.replace([pat()]);
    expect(patternsRepo.replace([pat({ hits: 9 })])).toEqual([id]);
    expect(patternsRepo.list(true)).toHaveLength(1);
    const [other] = patternsRepo.replace([pat({ hits: 9 }), pat({ from: "08:00", to: "08:30" })]).slice(1);
    expect(other).not.toBe(id);
    const [talk] = patternsRepo.replace([pat({ kind: "person", source: "talk", thing: "talk:3", from: null, to: null, guess: true, text: "x", node: null, channel: null, value: null })]);
    expect(patternsRepo.replace([pat({ kind: "person", source: "talk", thing: "talk:3", from: null, to: null, guess: true, text: "y", node: null, channel: null, value: null })]).slice(-1)).toEqual([talk]);
  });

  it("a live pattern left out becomes gone, and live again when found again", () => {
    const [a, b] = patternsRepo.replace([pat(), pat({ thing: "node:fan:power:on", node: "fan" })]);
    patternsRepo.replace([pat({ id: a })]);
    expect(patternsRepo.get(b)!.state).toBe("gone");
    expect(patternsRepo.list().map((p) => p.id)).toEqual([a]);
    expect(patternsRepo.list(true).map((p) => p.id)).toEqual([a, b]);
    patternsRepo.replace([pat({ id: a }), pat({ thing: "node:fan:power:on", node: "fan" })]);
    expect(patternsRepo.get(b)!.state).toBe("live");
  });

  it("dismissed never changes state, but its evidence is updated", () => {
    const [id] = patternsRepo.replace([pat()]);
    expect(patternsRepo.dismiss(id)).toBe(true);
    expect(patternsRepo.dismiss(999)).toBe(false);
    patternsRepo.replace([]);
    expect(patternsRepo.get(id)!.state).toBe("dismissed");
    patternsRepo.replace([pat({ id, hits: 10 })]);
    expect(patternsRepo.get(id)).toMatchObject({ state: "dismissed", hits: 10 });
    expect(patternsRepo.list().map((p) => p.id)).toEqual([id]);
  });

  it("an unknown id rolls the whole set back", () => {
    const [id] = patternsRepo.replace([pat()]);
    expect(() => patternsRepo.replace([pat({ id, hits: 1 }), pat({ id: 999 })])).toThrow();
    expect(patternsRepo.get(id)!.hits).toBe(7);
  });

  it("keeps one prediction per pattern and day; outcomes score them; the score is of the latest scored day", () => {
    const [a, b] = patternsRepo.replace([pat({ predict: "2026-12-07" }), pat({ thing: "node:fan:power:on", predict: "2026-12-07" })]);
    patternsRepo.replace([pat({ id: a, predict: "2026-12-07" }), pat({ id: b, predict: "2026-12-07" })]);
    expect(patternsRepo.open()).toEqual([{ id: a, day: "2026-12-07" }, { id: b, day: "2026-12-07" }]);
    expect(patternsRepo.score()).toBeNull();
    patternsRepo.replace([pat({ id: a, predict: "2026-12-08" }), pat({ id: b })], [{ id: a, day: "2026-12-07", hit: true }, { id: b, day: "2026-12-07", hit: false }]);
    expect(patternsRepo.score()).toEqual({ day: "2026-12-07", right: 1, of: 2 });
    expect(patternsRepo.open()).toEqual([{ id: a, day: "2026-12-08" }]);
    patternsRepo.replace([pat({ id: a }), pat({ id: b })], [{ id: a, day: "2026-12-08", hit: true }]);
    expect(patternsRepo.score()).toEqual({ day: "2026-12-08", right: 1, of: 1 });
  });
});

describe("handled", () => {
  const read = (p: PatternInput) => handledOf(patternsRepo.get(patternsRepo.replace([p])[0])!);
  const effect = (at: string | null, source: string, node: string | null, arms: [string, string, any][], enabled = 1) => {
    const id = Number(db.prepare("INSERT INTO effects (trigger_source, trigger_node, trigger_channel, trigger_at, enabled) VALUES (?, ?, 'presence', ?, ?)").run(source, node, at, enabled).lastInsertRowid);
    arms.forEach(([n, c, v], i) => db.prepare("INSERT INTO effect_arms (effect_id, position, set_node, set_channel, set_value) VALUES (?, ?, ?, ?, ?)").run(id, i, n, c, JSON.stringify(v)));
    return id;
  };
  const timer = (id: string, fire: Date, extra: Record<string, any> = {}) =>
    db.prepare("INSERT INTO timers (id, kind, fire_at, recurrence, status, action, for_person) VALUES (?, 'event', ?, ?, ?, ?, ?)")
      .run(id, fire.toISOString(), "recurrence" in extra ? extra.recurrence : "daily", extra.status ?? "pending", extra.action ? JSON.stringify(extra.action) : null, extra.for_person ?? null);
  const at = (h: number, m: number) => { const d = new Date(2026, 11, 7, h, m); return d; };

  it("device: a time rule within the window ± 30 min that sets the same on/off", () => {
    const e = effect("07:40", "time", null, [["lamp", "power", true]]);
    expect(read(pat())).toEqual({ by: "rule", id: e });
  });

  it("device: not outside the margin, not for the other on/off, not disabled, not a sensor rule, not sunrise", () => {
    effect("08:00", "time", null, [["lamp", "power", true]]);
    effect("07:00", "time", null, [["lamp", "power", false]]);
    effect("07:00", "time", null, [["lamp", "power", true]], 0);
    effect("sunrise", "time", null, [["lamp", "power", true]]);
    effect(null, "sensor", "pir", [["lamp", "power", true]]);
    expect(read(pat())).toBeNull();
  });

  it("device: a number counts as on above zero", () => {
    const e = effect("07:00", "time", null, [["dim", "brightness", 40]]);
    expect(read(pat({ thing: "node:dim:brightness:on", node: "dim", channel: "brightness", value: 80 }))).toEqual({ by: "rule", id: e });
    expect(read(pat({ thing: "node:dim:brightness:off", node: "dim", channel: "brightness", value: 0 }))).toBeNull();
  });

  it("device: a pending recurring calendar row whose action sets the node the same way", () => {
    timer("t1", at(7, 0), { action: [{ id: "lamp", value: true }] });
    expect(read(pat())).toEqual({ by: "calendar", id: "t1" });
    timer("t2", at(7, 0), { action: [{ id: "fan", value: false, channel: "power" }] });
    expect(read(pat({ thing: "node:fan:power:off", node: "fan", channel: "power", value: false }))).toEqual({ by: "calendar", id: "t2" });
  });

  it("device: a calendar row that does not recur, is not pending, is far away or sets another channel does not count", () => {
    timer("a", at(7, 0), { action: [{ id: "lamp", value: true }], recurrence: null });
    timer("b", at(7, 0), { action: [{ id: "lamp", value: true }], status: "fired" });
    timer("c", at(12, 0), { action: [{ id: "lamp", value: true }] });
    timer("d", at(7, 0), { action: [{ id: "lamp", value: true, channel: "color" }] });
    expect(read(pat())).toBeNull();
  });

  it("room: an enabled sensor rule whose trigger sensor is in that zone", () => {
    db.prepare("INSERT INTO nodes (id, data) VALUES ('pir', ?)").run(JSON.stringify({ name: "PIR", zone: "sala" }));
    const e = effect(null, "sensor", "pir", [["lamp", "power", true]]);
    const room = pat({ kind: "room", source: "rooms", thing: "zone:sala", node: null, channel: null, value: null });
    expect(read(room)).toEqual({ by: "rule", id: e });
    expect(read({ ...room, thing: "zone:cocina", zone: "cocina" })).toBeNull();
  });

  it("person from the cameras: a pending recurring row for that person in the window; talk never", () => {
    timer("p", at(7, 10), { for_person: "david" });
    const seen = pat({ kind: "person", source: "cameras", thing: "seen:david:sala", node: null, channel: null, value: null, person: "david" });
    expect(read(seen)).toEqual({ by: "calendar", id: "p" });
    expect(read({ ...seen, thing: "seen:ana:sala", person: "ana" })).toBeNull();
    expect(read({ ...seen, source: "talk", thing: "talk:1", from: null, to: null, guess: true, text: "x" })).toBeNull();
  });

  it("a stay (who was where doing what) is kept with its activity word and handled like a person seen", () => {
    timer("p", at(7, 10), { for_person: "david" });
    const stay = pat({ kind: "person", source: "stays", thing: "did:david:cocina:cocinando", node: null, channel: null, value: null, zone: "cocina", person: "david", text: "cocinando" });
    expect(read(stay)).toEqual({ by: "calendar", id: "p" });
    expect(read({ ...stay, thing: "did:ana:cocina:cocinando", person: "ana" })).toBeNull();
  });
});
