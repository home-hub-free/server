/**
 * Vision perception store — validation, identity normalization, TTL pruning. The fused room-digest the
 * reader reads depends on this map being honest (no embeddings, classes constrained) and FRESH.
 */
import { recordVision, visionByZone, __resetVision } from "./vision.store";

beforeEach(() => __resetVision());

describe("recordVision", () => {
  it("stores a roster, derives count/occupied, and keeps ONLY resolved identity fields", () => {
    const digest = recordVision({
      zone: "sala",
      people: [
        { id: "u1", name: "Juan", class: "household", confidence: 0.82, embedding: [1, 2, 3] },
        { id: null, name: null, class: "unknown", confidence: 0.0 },
      ],
    });
    expect(digest).not.toBeNull();
    expect(digest!.zone).toBe("sala");
    expect(digest!.count).toBe(2);
    expect(digest!.occupied).toBe(true);
    // `class` on the wire → `cls` on /state; embedding stripped (never stored).
    expect(digest!.people[0]).toEqual({ id: "u1", name: "Juan", cls: "household", confidence: 0.82 });
    expect((digest!.people[0] as any).embedding).toBeUndefined();
    expect(digest!.people[1]).toEqual({ id: null, name: null, cls: "unknown", confidence: 0.0 });
  });

  it("rejects a push with no zone", () => {
    expect(recordVision({ people: [] })).toBeNull();
    expect(recordVision({ zone: "  " })).toBeNull();
  });

  it("an empty roster is unoccupied with count 0", () => {
    const digest = recordVision({ zone: "cocina", people: [] });
    expect(digest!.count).toBe(0);
    expect(digest!.occupied).toBe(false);
    expect(digest!.people).toEqual([]);
  });

  it("carries the T0/T1 activity fields (dwell_s→dwellS, moving, posture, zone activity)", () => {
    const digest = recordVision({
      zone: "cocina",
      activity: "settled+standing",
      people: [
        { id: "u1", name: "David", class: "household", confidence: 0.9, dwell_s: 94.2, moving: false, posture: "standing" },
        { id: null, name: null, class: "unknown", confidence: 0, dwell_s: 3.1, moving: true },
      ],
    });
    expect(digest!.activity).toBe("settled+standing");
    expect(digest!.people[0]).toMatchObject({ dwellS: 94.2, moving: false, posture: "standing" });
    expect(digest!.people[1]).toMatchObject({ dwellS: 3.1, moving: true });
    expect(digest!.people[1].posture).toBeUndefined();
  });

  it("carries the SMART_FACE_ID assumed/pending_left hedges (additive, only when truthy)", () => {
    const digest = recordVision({
      zone: "sala",
      people: [
        { id: "u1", name: "David", class: "household", confidence: 0.4, assumed: true, pending_left: true },
        { id: "u2", name: "Ana", class: "household", confidence: 0.9 },
      ],
    });
    expect(digest!.people[0]).toMatchObject({ id: "u1", name: "David", assumed: true, pendingLeft: true });
    // A live, confident read carries neither flag.
    expect(digest!.people[1].assumed).toBeUndefined();
    expect(digest!.people[1].pendingLeft).toBeUndefined();
  });

  it("carries the T2a activity hint verbatim with its confidence tier", () => {
    const digest = recordVision({
      zone: "cocina",
      activity: "settled+standing",
      activity_hint: "making breakfast or coffee",
      activity_hint_conf: "medium",
      people: [{ id: "u1", name: "David", class: "household", confidence: 0.9, dwell_s: 94.2, moving: false }],
    });
    expect(digest!.activityHint).toBe("making breakfast or coffee");
    expect(digest!.activityHintConf).toBe("medium");
    // a missing/garbage conf degrades to "low", never to a stored garbage value
    const low = recordVision({ zone: "sala", activity_hint: "relaxing", activity_hint_conf: "certain" });
    expect(low!.activityHintConf).toBe("low");
  });

  it("drops a malformed activity hint (markup / over-long) instead of storing it", () => {
    const digest = recordVision({ zone: "x", activity_hint: "<script>alert(1)</script>" });
    expect(digest!.activityHint).toBeUndefined();
    expect(digest!.activityHintConf).toBeUndefined();
    const long = recordVision({ zone: "x", activity_hint: "a".repeat(81) });
    expect(long!.activityHint).toBeUndefined();
  });

  it("drops a garbage activity/posture instead of storing it", () => {
    const digest = recordVision({
      zone: "x",
      activity: "sprinting",
      people: [{ class: "household", confidence: 0.9, dwell_s: -5, posture: "backflip" }],
    });
    expect(digest!.activity).toBeUndefined();
    expect(digest!.people[0].dwellS).toBeUndefined();
    expect(digest!.people[0].posture).toBeUndefined();
  });

  it("clamps confidence and defaults an unknown/garbage class", () => {
    const digest = recordVision({ zone: "x", people: [{ id: "g", class: "intruder", confidence: 9 }] });
    expect(digest!.people[0].cls).toBe("unknown");
    expect(digest!.people[0].confidence).toBe(1);
  });

  it("a newer push replaces the older one for a zone", () => {
    recordVision({ zone: "sala", people: [{ class: "unknown", confidence: 0 }] }, 1000);
    recordVision({ zone: "sala", people: [] }, 2000);
    expect(visionByZone(2000)["sala"].count).toBe(0);
  });
});

describe("visionByZone — freshness", () => {
  it("returns only non-expired zones and prunes stale ones", () => {
    const t0 = 1_000_000;
    recordVision({ zone: "sala", people: [{ class: "household", name: "Ana", confidence: 0.9 }] }, t0);
    expect(Object.keys(visionByZone(t0 + 60_000))).toEqual(["sala"]);
    expect(visionByZone(t0 + 6 * 60_000)).toEqual({});
  });
});
