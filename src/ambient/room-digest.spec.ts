/**
 * Room-digest fusion — the §3.1 reconciliation of vision (who/how-many) + ambient (activity/noise) + PIR
 * (fallback occupancy) into one per-zone world-model. Q2 fusion rules: camera roster wins for *who*;
 * occupied = OR of every source. Pure, so it's tested without the stores or HTTP.
 */
import { roomDigest } from "./room-digest";
import type { AmbientDigest } from "./ambient.store";
import type { VisionDigest } from "./vision.store";

const amb = (zone: string, overrides: Partial<AmbientDigest> = {}): AmbientDigest => ({
  zone, observedAt: "2026-06-29T20:00:00.000Z", ...overrides,
});
const vis = (zone: string, overrides: Partial<VisionDigest> = {}): VisionDigest => ({
  zone, count: 0, occupied: false, people: [], observedAt: "2026-06-29T20:00:01.000Z", ...overrides,
});

describe("roomDigest fusion", () => {
  it("the camera roster wins for who/how-many; ambient supplies activity/noise", () => {
    const rooms = roomDigest({
      ambient: { sala: amb("sala", { activityLevel: 0.7, noiseLevel: 0.5, occupied: false }) },
      vision: { sala: vis("sala", { count: 2, occupied: true, people: [
        { id: "u1", name: "Juan", cls: "household", confidence: 0.82 },
        { id: null, name: null, cls: "unknown", confidence: 0 },
      ] }) },
      pir: {},
    });
    const sala = rooms.sala;
    expect(sala.count).toBe(2);
    expect(sala.people?.[0].name).toBe("Juan");
    expect(sala.activityLevel).toBe(0.7);
    expect(sala.noiseLevel).toBe(0.5);
    expect(sala.source.sort()).toEqual(["ambient", "vision"]);
    expect(sala.occupied).toBe(true);
  });

  it("occupied is the OR of every source (PIR catches a person the camera missed)", () => {
    const rooms = roomDigest({
      ambient: {},
      vision: { sala: vis("sala", { count: 0, occupied: false }) }, // camera says empty
      pir: { sala: true }, // ...but a PIR is firing
    });
    expect(rooms.sala.occupied).toBe(true);
    expect(rooms.sala.source).toContain("pir");
    expect(rooms.sala.source).toContain("vision");
    // PIR/ambient can't count — count comes from vision only (0 here).
    expect(rooms.sala.count).toBe(0);
  });

  it("a PIR-only zone is occupied with no count/people (PIR can't say who)", () => {
    const rooms = roomDigest({ ambient: {}, vision: {}, pir: { bedroom: true } });
    expect(rooms.bedroom.occupied).toBe(true);
    expect(rooms.bedroom.count).toBeUndefined();
    expect(rooms.bedroom.people).toBeUndefined();
    expect(rooms.bedroom.source).toEqual(["pir"]);
  });

  it("an idle PIR zone (false) does not appear", () => {
    const rooms = roomDigest({ ambient: {}, vision: {}, pir: { cocina: false } });
    expect(rooms.cocina).toBeUndefined();
  });

  it("an ambient-only quiet zone still appears (its activity/noise reach the agent); occupied false", () => {
    const rooms = roomDigest({
      ambient: { cocina: amb("cocina", { activityLevel: 0.05, noiseLevel: 0.0, occupied: false }) },
      vision: {}, pir: {},
    });
    expect(rooms.cocina.occupied).toBe(false);
    expect(rooms.cocina.activityLevel).toBe(0.05);
    expect(rooms.cocina.source).toEqual(["ambient"]);
  });

  it("T0 zone activity + per-person dwell/posture ride the fusion untouched", () => {
    const rooms = roomDigest({
      ambient: {},
      vision: { cocina: vis("cocina", { count: 1, occupied: true, activity: "settled+standing", people: [
        { id: "u1", name: "David", cls: "household", confidence: 0.9, dwellS: 240, moving: false, posture: "standing" },
      ] }) },
      pir: {},
    });
    expect(rooms.cocina.activity).toBe("settled+standing");
    expect(rooms.cocina.people?.[0]).toMatchObject({ dwellS: 240, posture: "standing" });
    // A producer without T0 fields yields no activity key at all.
    const legacy = roomDigest({ ambient: {}, vision: { sala: vis("sala", { occupied: true }) }, pir: {} });
    expect("activity" in legacy.sala).toBe(false);
  });

  it("T2a activity hint rides the fusion verbatim; conf defaults to low", () => {
    const rooms = roomDigest({
      ambient: {},
      vision: { cocina: vis("cocina", { count: 1, occupied: true,
        activityHint: "making breakfast or coffee", activityHintConf: "medium" }) },
      pir: {},
    });
    expect(rooms.cocina.activityHint).toBe("making breakfast or coffee");
    expect(rooms.cocina.activityHintConf).toBe("medium");
    const bare = roomDigest({ ambient: {}, vision: { sala: vis("sala", {
      occupied: true, activityHint: "relaxing" }) }, pir: {} });
    expect(bare.sala.activityHintConf).toBe("low");
    // no hint from the producer → no hint keys at all
    const none = roomDigest({ ambient: {}, vision: { sala: vis("sala", { occupied: true }) }, pir: {} });
    expect("activityHint" in none.sala).toBe(false);
  });

  it("observedAt is the most-recent contributing source", () => {
    const rooms = roomDigest({
      ambient: { sala: amb("sala", { observedAt: "2026-06-29T20:00:00.000Z" }) },
      vision: { sala: vis("sala", { observedAt: "2026-06-29T20:05:00.000Z" }) },
      pir: {},
    });
    expect(rooms.sala.observedAt).toBe("2026-06-29T20:05:00.000Z");
  });

  // ── voices name the people the cameras cannot ──────────────────────────────────────────────
  const NOW = Date.parse("2026-06-29T20:00:30.000Z");
  const heard = (id: string, name: string, agoS: number) => ({ id, name, confidence: 0.8, heardAt: NOW - agoS * 1000 });
  const body = (overrides: object = {}) => ({ id: null, name: null, cls: "unknown" as const, confidence: 0, ...overrides });

  it("two bodies the cameras cannot name + two voices recognised there: the room's people are those two", () => {
    const rooms = roomDigest({ ambient: {}, pir: {},
      vision: { cocina: vis("cocina", { count: 2, occupied: true, people: [body(), body({ id: "guest:9", cls: "guest" })] }) },
      voice: { cocina: [heard("david", "David", 10), heard("ana", "Ana", 40)] } }, NOW);
    expect(rooms.cocina.people?.map((person) => person.name).sort()).toEqual(["Ana", "David"]);
    expect(rooms.cocina.count).toBe(2);
    expect(rooms.cocina.people?.every((person) => person.via === "voice" && person.posture === undefined)).toBe(true);
    expect(rooms.cocina.source).toContain("voice");
  });

  it("one unnamed body and one voice: the body is theirs and keeps its posture and dwell", () => {
    const rooms = roomDigest({ ambient: {}, pir: {},
      vision: { cocina: vis("cocina", { count: 1, occupied: true, people: [body({ posture: "sitting", dwellS: 300 })] }) },
      voice: { cocina: [heard("ana", "Ana", 5)] } }, NOW);
    expect(rooms.cocina.people).toEqual([expect.objectContaining({ id: "ana", name: "Ana", cls: "household", via: "voice", posture: "sitting", dwellS: 300, heardAgoS: 5 })]);
  });

  it("the cameras already name them in the room: the voice adds nothing", () => {
    const seen = { id: "ana", name: "Ana", cls: "household" as const, confidence: 0.8 };
    const rooms = roomDigest({ ambient: {}, pir: {},
      vision: { cocina: vis("cocina", { count: 2, occupied: true, people: [seen, body()] }) },
      voice: { cocina: [heard("ana", "Ana", 5)] } }, NOW);
    expect(rooms.cocina.people).toEqual([seen, body()]);
    expect(rooms.cocina.source).not.toContain("voice");
  });

  it("the cameras name them in another room right now: the cameras win", () => {
    const rooms = roomDigest({ ambient: {}, pir: {},
      vision: { oficina: vis("oficina", { count: 1, occupied: true, people: [{ id: "ana", name: "Ana", cls: "household", confidence: 0.8 }] }),
                cocina: vis("cocina", { count: 1, occupied: true, people: [body()] }) },
      voice: { cocina: [heard("ana", "Ana", 5)] } }, NOW);
    expect(rooms.cocina.people).toEqual([body()]);
  });

  it("a position hypothesis in another room does not outrank their own voice", () => {
    const rooms = roomDigest({ ambient: {}, pir: {},
      vision: { oficina: vis("oficina", { count: 1, occupied: true, people: [{ id: "ana", name: "Ana", cls: "household", confidence: 0.4, assumed: true }] }),
                cocina: vis("cocina", { count: 1, occupied: true, people: [body()] }) },
      voice: { cocina: [heard("ana", "Ana", 5)] } }, NOW);
    expect(rooms.cocina.people?.[0].name).toBe("Ana");
  });

  it("the cameras cover the room and see nobody unnamed: an old voice has left, a fresh one is still there", () => {
    const empty = { cocina: vis("cocina", { count: 0, occupied: false, people: [] }) };
    expect(roomDigest({ ambient: {}, pir: {}, vision: empty, voice: { cocina: [heard("ana", "Ana", 60)] } }, NOW).cocina.people).toEqual([]);
    const fresh = roomDigest({ ambient: {}, pir: {}, vision: empty, voice: { cocina: [heard("ana", "Ana", 8)] } }, NOW).cocina;
    expect(fresh.people?.[0].name).toBe("Ana");
    expect(fresh.occupied).toBe(true);
    expect(fresh.count).toBe(1);
  });

  it("a room with no camera: the voices heard there are its people", () => {
    const rooms = roomDigest({ ambient: { sala: amb("sala", { occupied: true }) }, pir: {}, vision: {}, voice: { sala: [heard("david", "David", 70)] } }, NOW);
    expect(rooms.sala.people).toEqual([expect.objectContaining({ id: "david", via: "voice" })]);
    expect(rooms.sala.count).toBeUndefined();
  });
});
