import type { Effect } from "../automation/effect.model";
import { WAKE_WANT_S, wakeWant, type WantTarget } from "./wake-want";

// A climate sensor that starts the cooler at 28 °C, and one that only guards a rule's arm.
const coolerRule: Effect = {
  trigger: { source: "sensor", nodeId: "s1", channel: "value" },
  arms: [{ when: [{ kind: "sensor", nodeId: "s1", channel: "temp", op: "gt", value: 28 }], set: { nodeId: "cooler", channel: "fan", value: true } }],
  enabled: true,
};
const guardRule: Effect = {
  trigger: { source: "time", at: "18:00" },
  arms: [{ when: [{ kind: "sensor", nodeId: "s2", channel: "temp", op: "lt", value: 18 }], set: { nodeId: "heater", channel: "value", value: true } }],
  enabled: true,
};
const roster = (devices: Record<string, WantTarget>) => (id: string) => devices[id];

describe("wakeWant: how often the hub wants a battery sensor's readings", () => {
  it("no rule reads it: only people and Catalina look", () => {
    expect(wakeWant("s9", [coolerRule, guardRule], roster({}))).toEqual({ s: WAKE_WANT_S.free, why: "free" });
  });

  it("a rule reads it and what it drives is off", () => {
    const devices = roster({ cooler: { category: "evap-cooler", value: { fan: false, water: false } } });
    expect(wakeWant("s1", [coolerRule], devices)).toEqual({ s: WAKE_WANT_S.wired, why: "wired" });
  });

  it("a rule reads it and what it drives runs: the cooler's fan on", () => {
    const devices = roster({ cooler: { category: "evap-cooler", value: { fan: true, water: false } } });
    expect(wakeWant("s1", [coolerRule], devices)).toEqual({ s: WAKE_WANT_S.running, why: "running" });
  });

  it("read through an arm's condition counts, for any device: a heater on", () => {
    expect(wakeWant("s2", [guardRule], roster({ heater: { category: "light", value: true } })).why).toBe("running");
    expect(wakeWant("s2", [guardRule], roster({ heater: { category: "dimmable-light", value: 0 } })).why).toBe("wired");
  });

  it("a disabled or already fired rule reads nothing", () => {
    expect(wakeWant("s1", [{ ...coolerRule, enabled: false }], roster({})).why).toBe("free");
    expect(wakeWant("s1", [{ ...coolerRule, once: true, firedAt: "2026-12-09T10:00:00Z" }], roster({})).why).toBe("free");
  });

  it("a target the hub doesn't know is not running", () => {
    expect(wakeWant("s1", [coolerRule], roster({})).why).toBe("wired");
  });
});
