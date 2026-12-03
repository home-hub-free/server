import { db } from "./connection";
import { historyBetween, pruneHistory, recordChange } from "./history.repo";

const at = (h: number) => new Date(Date.UTC(2026, 11, 2, h)).toISOString();

describe("node_history", () => {
  beforeEach(() => db.exec("DELETE FROM node_history"));

  it("keeps a change once: the same value again is not kept (the seam's baseline restarts with the hub)", () => {
    recordChange({ ts: at(1), node: "l1", zone: "cocina", channel: "power", value: true, source: "voice" });
    recordChange({ ts: at(2), node: "l1", zone: "cocina", channel: "power", value: true, source: "device" });
    recordChange({ ts: at(3), node: "l1", zone: "cocina", channel: "power", value: false, source: "dashboard", actor: "Ana" });
    const { rows } = historyBetween({ from: at(0), to: at(4) });
    expect(rows.map((r) => [r.value, r.source, r.actor])).toEqual([[true, "voice", null], [false, "dashboard", "Ana"]]);
  });

  it("gives the window's rows and, per channel, the last change before it", () => {
    recordChange({ ts: at(1), node: "l1", channel: "power", value: true, source: "voice" });
    recordChange({ ts: at(2), node: "l1", channel: "power", value: false, source: "voice" });
    recordChange({ ts: at(5), node: "l1", channel: "power", value: true, source: "automation" });
    recordChange({ ts: at(1), node: "c1", channel: "fan", value: true, source: "llm" });
    const out = historyBetween({ nodes: ["l1"], from: at(3), to: at(6) });
    expect(out.rows.map((r) => r.ts)).toEqual([at(5)]);
    expect(out.before.map((r) => [r.node, r.value, r.ts])).toEqual([["l1", false, at(2)]]);
    expect(out.more).toBe(false);
  });

  it("says when there is more than the limit", () => {
    for (let h = 0; h < 4; h++) recordChange({ ts: at(h), node: "d", channel: "brightness", value: h * 10, source: "device" });
    const out = historyBetween({ from: at(0), to: at(5), limit: 2 });
    expect(out.rows).toHaveLength(2);
    expect(out.more).toBe(true);
  });

  it("drops what is older than a year", () => {
    recordChange({ ts: "2024-01-01T00:00:00.000Z", node: "l1", channel: "power", value: true, source: "voice" });
    recordChange({ ts: at(1), node: "l1", channel: "power", value: false, source: "voice" });
    expect(pruneHistory(Date.UTC(2026, 11, 3))).toBe(1);
    expect(historyBetween({ from: "2000-01-01T00:00:00.000Z", to: at(9) }).rows).toHaveLength(1);
  });
});
