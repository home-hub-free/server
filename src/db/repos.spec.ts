// Runs against an in-memory SQLite DB (NODE_ENV=test -> ":memory:" in connection.ts), isolated per test file.
import { db } from "./connection";
import { EffectsRepo } from "./effects.repo";
import { NodesRepo } from "./nodes.repo";
import { ConfigRepo } from "./config.repo";
import type { Effect } from "../automation/effect.model";

describe("EffectsRepo (relational storage, {when,set} surface)", () => {
  const repo = new EffectsRepo();

  it("set('effects', ...) then get('effects') round-trips, preserving valueToSet and string when.is", () => {
    const effects = [
      {
        set: { id: "10260975", valueToSet: "fan", value: true },
        when: { id: "123", type: "sensor", is: "temp:higher-than:25" },
      },
      {
        set: { id: "999", value: 80 },
        when: { id: "456", type: "sensor", is: true },
      },
    ];
    repo.set("effects", effects);
    expect(repo.get("effects")).toEqual(effects);
  });

  it("set replaces the full list (not append)", () => {
    repo.set("effects", [
      { set: { id: "a", value: false }, when: { id: "x", type: "sensor", is: false } },
    ]);
    expect(repo.get("effects")).toHaveLength(1);
  });

  it("returns an empty array after clearing", () => {
    repo.set("effects", []);
    expect(repo.get("effects")).toEqual([]);
  });

  it("setNormalized then getNormalized is identity (Stage 4b canonical surface)", () => {
    const normalized = [
      {
        when: { source: "sensor" as const, nodeId: "th", channel: "temperature", op: "gt" as const, value: 28 },
        set: { nodeId: "cooler", channel: "fan", value: true },
        enabled: true,
      },
      {
        when: { source: "time" as const, at: "sunset" },
        set: { nodeId: "light", channel: "power", value: true },
        enabled: false,
      },
    ];
    repo.setNormalized(normalized);
    expect(repo.getNormalized()).toEqual(normalized);
  });

  it("addNormalized appends a single rule", () => {
    repo.setNormalized([]);
    repo.addNormalized({
      when: { source: "sensor", nodeId: "pir", channel: "presence", op: "eq", value: true },
      set: { nodeId: "light", channel: "power", value: true },
      enabled: true,
    });
    expect(repo.getNormalized()).toHaveLength(1);
  });
});

describe("ConfigRepo (house settings kv)", () => {
  const repo = new ConfigRepo();
  it("round-trips nested config blobs", () => {
    const screenData = { motionSensors: ["a", "b", "c"] };
    repo.set("screenData", screenData);
    expect(repo.get("screenData")).toEqual(screenData);
    expect(repo.get("missing")).toBeUndefined();
  });
});

// The reader-facing rule surface (GET /state → summaries; delete / setEnabled). Each
// rule must carry a stable id the assistant can name to disable or remove it.
describe("EffectsRepo agent surface (summaries / setEnabled / delete)", () => {
  const repo = new EffectsRepo();

  it("summaries() exposes id + enabled + the dynamic trigger/arms shape", () => {
    repo.setAll([
      {
        trigger: { source: "sensor", nodeId: "pir", channel: "presence" },
        arms: [{ when: [], set: { nodeId: "light", channel: "power", value: true } }],
        enabled: true,
      },
    ]);
    const sums = repo.summaries();
    expect(sums).toHaveLength(1);
    expect(typeof sums[0].id).toBe("number");
    expect(sums[0].enabled).toBe(true);
    expect(sums[0].trigger).toEqual({ source: "sensor", nodeId: "pir", channel: "presence" });
    expect(sums[0].arms[0].set).toEqual({ nodeId: "light", channel: "power", value: true });
  });

  it("setEnabled flips one rule by id; an unknown id is a no-op", () => {
    const id = repo.summaries()[0].id;
    expect(repo.setEnabled(id, false)).toBe(true);
    expect(repo.summaries()[0].enabled).toBe(false);
    expect(repo.setEnabled(id, true)).toBe(true);
    expect(repo.summaries()[0].enabled).toBe(true);
    expect(repo.setEnabled(999999, false)).toBe(false);
  });

  it("delete removes one rule by id and reports false for an unknown id", () => {
    const id = repo.summaries()[0].id;
    expect(repo.delete(id)).toBe(true);
    expect(repo.summaries()).toHaveLength(0);
    expect(repo.delete(id)).toBe(false);
  });

  it("update replaces one rule in place — same id, new trigger/arms — and no-ops on an unknown id", () => {
    repo.setAll([
      {
        trigger: { source: "sensor", nodeId: "pir", channel: "presence" },
        arms: [{ when: [], set: { nodeId: "light", channel: "power", value: true } }],
        enabled: true,
      },
    ]);
    const id = repo.summaries()[0].id;

    const edited = {
      trigger: { source: "sensor" as const, nodeId: "temp", channel: "temperature" },
      arms: [
        {
          when: [{ kind: "sensor" as const, nodeId: "temp", channel: "temperature", op: "gt" as const, value: 26 }],
          set: { nodeId: "cooler", channel: "fan", value: true },
        },
      ],
      enabled: false,
    };
    expect(repo.update(id, edited)).toBe(true);

    const after = repo.summaries();
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(id); // id (and list position) preserved
    expect(after[0].enabled).toBe(false);
    expect(after[0].trigger).toEqual(edited.trigger);
    expect(after[0].arms).toEqual(edited.arms); // old empty-when arm fully replaced

    expect(repo.update(999999, edited)).toBe(false);
  });
});

// D2 duplicate guard — structural-equality
// lookup across the stored rule set, used by /set-effect and /update-effect.
describe("EffectsRepo.findDuplicate (D2 duplicate guard)", () => {
  const repo = new EffectsRepo();

  const ruleA: Effect = {
    trigger: { source: "sensor", nodeId: "pir-sala", channel: "presence" },
    arms: [
      {
        when: [{ kind: "sensor", nodeId: "pir-sala", channel: "presence", op: "eq", value: true }],
        set: { nodeId: "light-sala", channel: "power", value: true },
      },
    ],
    enabled: true,
  };
  const ruleB: Effect = {
    trigger: { source: "time", at: "22:00" },
    arms: [{ when: [], set: { nodeId: "lamp-hall", channel: "power", value: false } }],
    enabled: true,
  };

  it("returns null against an empty store", () => {
    repo.setAll([]);
    expect(repo.findDuplicate(ruleA)).toBeNull();
  });

  it("finds the existing row's id for a structurally-identical effect", () => {
    repo.setAll([ruleA, ruleB]);
    const [first, second] = repo.summaries();
    expect(repo.findDuplicate(ruleA)).toBe(first.id);
    expect(repo.findDuplicate(ruleB)).toBe(second.id);
  });

  it("returns null for a genuinely different effect", () => {
    repo.setAll([ruleA]);
    expect(
      repo.findDuplicate({
        trigger: { source: "sensor", nodeId: "pir-other", channel: "presence" },
        arms: [{ when: [], set: { nodeId: "light-sala", channel: "power", value: true } }],
        enabled: true,
      }),
    ).toBeNull();
  });

  it("matches regardless of the stored row's enabled state", () => {
    repo.setAll([{ ...ruleA, enabled: false }]);
    const id = repo.summaries()[0].id;
    expect(repo.findDuplicate({ ...ruleA, enabled: true })).toBe(id);
  });

  it("excludeId lets an in-place edit skip flagging itself as its own duplicate", () => {
    repo.setAll([ruleA]);
    const id = repo.summaries()[0].id;
    expect(repo.findDuplicate(ruleA, id)).toBeNull(); // same shape, but it's the excluded row
    expect(repo.findDuplicate(ruleA)).toBe(id); // without excludeId, it still matches
  });

  it("excludeId only skips the named row — a duplicate of a DIFFERENT row still matches", () => {
    repo.setAll([ruleA, ruleB]);
    const [first, second] = repo.summaries();
    // Editing rule B into rule A's shape (excludeId = B's own id) must still find A as a dup.
    expect(repo.findDuplicate(ruleA, second.id)).toBe(first.id);
  });
});

describe("EffectsRepo temporary rules (once / expiresAt / firedAt)", () => {
  const repo = new EffectsRepo();
  const shape = {
    trigger: { source: "sensor" as const, nodeId: "pres-cocina", channel: "presence" },
    arms: [{ when: [{ kind: "sensor" as const, nodeId: "pres-cocina", channel: "presence", op: "eq" as const, value: false }], set: { nodeId: "luz-cocina", channel: "power", value: false } }],
    enabled: true,
  };

  it("round-trips once + expiresAt; standing rules keep their exact shape", () => {
    repo.setAll([shape]);
    const id = repo.add({ ...shape, once: true, expiresAt: "2026-06-01T23:00:00.000Z" });
    const [standing, temp] = repo.summaries();
    expect(standing).not.toHaveProperty("once");
    expect(temp).toMatchObject({ id, once: true, expiresAt: "2026-06-01T23:00:00.000Z", firedAt: null, enabled: true });
  });

  it("is not a duplicate of a standing rule with the same shape (and vice versa)", () => {
    repo.setAll([shape]);
    expect(repo.findDuplicate({ ...shape, once: true })).toBeNull();
    expect(repo.findDuplicate(shape)).not.toBeNull();
  });

  it("a used-up temporary rule does not block an identical new one; a live one does", () => {
    repo.setAll([]);
    const first = repo.add({ ...shape, once: true, expiresAt: "2099-01-01T00:00:00.000Z" });
    expect(repo.findDuplicate({ ...shape, once: true })).toBe(first);
    repo.markFired(first, "2026-06-01T12:00:00.000Z");
    expect(repo.findDuplicate({ ...shape, once: true })).toBeNull();
  });

  it("markFired stamps and switches it off, only once", () => {
    repo.setAll([]);
    const id = repo.add({ ...shape, once: true, expiresAt: "2026-06-01T23:00:00.000Z" });
    expect(repo.markFired(id, "2026-06-01T12:00:00.000Z")).toBe(true);
    expect(repo.markFired(id, "2026-06-01T12:05:00.000Z")).toBe(false);
    expect(repo.summaries()[0]).toMatchObject({ enabled: false, firedAt: "2026-06-01T12:00:00.000Z" });
  });

  it("sweepOnce switches off lapsed rules and deletes those done for more than a day", () => {
    repo.setAll([shape]);
    const lapsed = repo.add({ ...shape, once: true, expiresAt: "2026-06-01T10:00:00.000Z" });
    const old = repo.add({ ...shape, arms: [{ ...shape.arms[0], set: { ...shape.arms[0].set, nodeId: "lampara" } }], once: true, expiresAt: "2026-05-30T10:00:00.000Z" });
    repo.sweepOnce(new Date("2026-06-01T12:00:00.000Z"));
    const ids = repo.summaries().map((summary) => summary.id);
    expect(ids).not.toContain(old);
    expect(repo.summaries().find((summary) => summary.id === lapsed)).toMatchObject({ enabled: false, firedAt: null });
    expect(repo.summaries().filter((summary) => !summary.once)).toHaveLength(1); // the standing rule is untouched
  });
});
