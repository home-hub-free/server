import { channelValue, deviceToChannels, reconcileValueWrite, sensorToChannels, withChannelValue } from "./channels";
import { buildSetRequests, encodeNoiseLayers } from "./channel-set";

describe("channel projection (Stage 1 data-contract redesign)", () => {
  describe("deviceToChannels", () => {
    it("projects a light to a single boolean power actuator", () => {
      expect(deviceToChannels({ id: "l1", value: true, deviceCategory: "light" })).toEqual([
        { key: "power", role: "actuator", kind: "boolean", writable: true, value: true },
      ]);
    });

    it("coerces stringy/legacy boolean values", () => {
      expect(deviceToChannels({ id: "d1", value: "false", deviceCategory: "door" })[0].value).toBe(false);
      expect(deviceToChannels({ id: "d2", value: 1, deviceCategory: "door" })[0].value).toBe(true);
    });

    it("projects a dimmable-light to a 0-100 % brightness channel", () => {
      const [ch] = deviceToChannels({ id: "dim1", value: 42, deviceCategory: "dimmable-light" });
      expect(ch).toMatchObject({ key: "brightness", kind: "number", unit: "%", value: 42 });
      expect(ch.range).toEqual({ min: 0, max: 100, step: 1 });
    });

    it("marks blinds position as precision-owned", () => {
      const [ch] = deviceToChannels({ id: "b1", value: 80, deviceCategory: "blinds" });
      expect(ch).toMatchObject({ key: "position", precision: true, value: 80 });
    });

    it("returns no channels for a camera", () => {
      expect(deviceToChannels({ id: "cam1", value: null, deviceCategory: "camera" })).toEqual([]);
    });

    it("explodes the evap-cooler blob into 5 typed channels", () => {
      const channels = deviceToChannels({
        id: "cooler-sala",
        deviceCategory: "evap-cooler",
        zone: "sala",
        value: { fan: true, water: false, target: 26, "room-temp": 29.5, "unit-temp": 31 },
      });
      expect(channels.map((channel) => [channel.key, channel.role, channel.value])).toEqual([
        ["fan", "actuator", true],
        ["water", "actuator", false],
        ["target", "setting", 26],
        ["room-temp", "sensor", 29.5],
        ["unit-temp", "sensor", 31],
      ]);
      // target is a setting with a sane bounded range; readings are read-only.
      expect(channels.find((channel) => channel.key === "target")).toMatchObject({ unit: "C", range: { min: 16, max: 30, step: 1 } });
      expect(channels.find((channel) => channel.key === "room-temp")).toMatchObject({ writable: false, unit: "C" });
    });

    it("tolerates a missing/empty evap-cooler value object", () => {
      const channels = deviceToChannels({ id: "c2", deviceCategory: "evap-cooler", value: undefined });
      expect(channels).toHaveLength(5);
      expect(channels.every((channel) => channel.value === false || channel.value === 0)).toBe(true);
    });

    it("projects a printer to two boolean sensors, ignoring its telemetry", () => {
      const ch = deviceToChannels({
        id: "p1",
        deviceCategory: "printer",
        value: { state: "printing", printing: true, online: true, progress: 41.5, nozzle: 200.3, bed: 50 },
      });
      expect(ch.map((channel) => [channel.key, channel.kind, channel.value])).toEqual([
        ["printing", "boolean", true],
        ["online", "boolean", true],
      ]);
      const idle = deviceToChannels({ id: "p1", deviceCategory: "printer", value: { state: "offline", online: false, progress: 0 } });
      expect(idle.map((channel) => channel.value)).toEqual([false, false]);
    });

    it("falls back to one generic channel for unknown categories", () => {
      expect(deviceToChannels({ id: "x", value: 7, deviceCategory: "future-thing" })).toEqual([
        { key: "value", role: "actuator", kind: "number", writable: true, value: 7 },
      ]);
    });
  });

  describe("sensorToChannels", () => {
    it("projects motion/presence to a boolean presence sensor", () => {
      expect(sensorToChannels({ id: "m1", value: 1, sensorType: "motion" })).toEqual([
        { key: "presence", role: "sensor", kind: "boolean", writable: false, value: true },
      ]);
    });

    it("splits the colon-packed temp/humidity reading into two unit-tagged channels", () => {
      const channels = sensorToChannels({ id: "th1", value: "23.5:10.5", sensorType: "temp/humidity" });
      expect(channels).toEqual([
        { key: "temperature", role: "sensor", kind: "number", unit: "C", writable: false, value: 23.5 },
        { key: "humidity", role: "sensor", kind: "number", unit: "%", writable: false, value: 10.5 },
      ]);
    });

    it("tolerates an empty temp/humidity reading", () => {
      const channels = sensorToChannels({ id: "th2", value: "", sensorType: "temp/humidity" });
      expect(channels.map((channel) => channel.value)).toEqual([0, 0]);
    });
  });

  describe("buildSetRequests (Stage 3 /set shim)", () => {
    const ip = "10.0.0.5";

    describe("legacy fleet (channelAware: false) — byte-identical to the old wire", () => {
      it("emits a single /set?value= for a light", () => {
        expect(buildSetRequests({ ip, category: "light", channelAware: false, value: true })).toEqual([
          { url: "http://10.0.0.5/set?value=true" },
        ]);
      });

      it("emits the combined /set?fan=&water= for the cooler", () => {
        expect(
          buildSetRequests({ ip, category: "evap-cooler", channelAware: false, value: { fan: true, water: false } }),
        ).toEqual([{ url: "http://10.0.0.5/set?fan=true&water=false" }]);
      });

      it("never tags a channel (so failures revert the whole value, as before)", () => {
        const [req] = buildSetRequests({ ip, category: "dimmable-light", channelAware: false, value: 50 });
        expect(req).toEqual({ url: "http://10.0.0.5/set?value=50" });
        expect(req.channel).toBeUndefined();
      });
    });

    describe("channel-aware fleet", () => {
      it("addresses a single-value device by its channel, encoding booleans as 1/0", () => {
        expect(buildSetRequests({ ip, category: "light", channelAware: true, value: true })).toEqual([
          { url: "http://10.0.0.5/set?ch=power&value=1", channel: "power" },
        ]);
        expect(buildSetRequests({ ip, category: "dimmable-light", channelAware: true, value: 50 })).toEqual([
          { url: "http://10.0.0.5/set?ch=brightness&value=50", channel: "brightness" },
        ]);
      });

      it("emits one request per CHANGED cooler channel only", () => {
        const reqs = buildSetRequests({
          ip,
          category: "evap-cooler",
          channelAware: true,
          previous: { fan: false, water: false, target: 26 },
          value: { fan: true, water: false, target: 24 },
        });
        // fan changed (→1) and target changed (→24); water unchanged is omitted.
        expect(reqs).toEqual([
          { url: "http://10.0.0.5/set?ch=fan&value=1", channel: "fan" },
          { url: "http://10.0.0.5/set?ch=target&value=24", channel: "target" },
        ]);
      });

      it("emits nothing when no cooler channel changed", () => {
        expect(
          buildSetRequests({
            ip,
            category: "evap-cooler",
            channelAware: true,
            previous: { fan: true, water: true, target: 26 },
            value: { fan: true, water: true, target: 26 },
          }),
        ).toEqual([]);
      });

      it("emits nothing for a camera (no writable channels)", () => {
        expect(buildSetRequests({ ip, category: "camera", channelAware: true, value: null })).toEqual([]);
      });
    });
  });

  describe("channel value codec (Stage 4)", () => {
    it("reads a single-channel device's scalar value", () => {
      expect(channelValue("light", "power", true)).toBe(true);
      expect(channelValue("dimmable-light", "brightness", 42)).toBe(42);
    });

    it("reads a cooler sub-channel out of the blob", () => {
      const blob = { fan: true, water: false, target: 26, "room-temp": 29.5, "unit-temp": 31 };
      expect(channelValue("evap-cooler", "fan", blob)).toBe(true);
      expect(channelValue("evap-cooler", "room-temp", blob)).toBe(29.5);
    });

    it("reads temperature/humidity out of the t:h string", () => {
      expect(channelValue("temp/humidity", "temperature", "23.5:10.5")).toBe(23.5);
      expect(channelValue("temp/humidity", "humidity", "23.5:10.5")).toBe(10.5);
    });

    it("returns undefined for an unknown channel", () => {
      expect(channelValue("light", "brightness", true)).toBeUndefined();
    });

    it("round-trips read↔write for a cooler sub-channel without mutating input", () => {
      const blob = { fan: false, water: false, target: 26 };
      const next = withChannelValue("evap-cooler", blob, "fan", true);
      expect(next).toEqual({ fan: true, water: false, target: 26 });
      expect(blob.fan).toBe(false); // input untouched
      expect(channelValue("evap-cooler", "fan", next)).toBe(true);
    });

    it("writes a single-channel device value as the scalar itself", () => {
      expect(withChannelValue("dimmable-light", 0, "brightness", 80)).toBe(80);
    });

    it("rebuilds the t:h string when writing one temp/humidity channel", () => {
      expect(withChannelValue("temp/humidity", "23.5:10.5", "temperature", 24)).toBe("24:10.5");
    });
  });

  describe("presence-relay combo node (one node, presence sensor + relay actuator)", () => {
    it("projects both channels with their roles out of the blob", () => {
      const channels = deviceToChannels({
        id: "pr1",
        deviceCategory: "presence-relay",
        value: { presence: true, relay: false },
      });
      expect(channels).toEqual([
        { key: "presence", role: "sensor", kind: "boolean", writable: false, value: true },
        { key: "relay", role: "actuator", kind: "boolean", writable: true, value: false },
      ]);
    });

    it("writing the presence sub-value never clobbers the co-located relay", () => {
      const blob = { presence: false, relay: true };
      const next = withChannelValue("presence-relay", blob, "presence", true);
      expect(next).toEqual({ presence: true, relay: true });
      expect(blob.presence).toBe(false); // input untouched
      expect(channelValue("presence-relay", "relay", next)).toBe(true);
    });

    it("only the writable relay channel is actuated, encoded 1/0", () => {
      const reqs = buildSetRequests({
        ip: "10.0.0.5",
        category: "presence-relay",
        channelAware: true,
        previous: { presence: true, relay: false },
        value: { presence: true, relay: true },
      });
      // presence is a sensor (not writable) → never sent; relay changed → 1.
      expect(reqs).toEqual([{ url: "http://10.0.0.5/set?ch=relay&value=1", channel: "relay" }]);
    });
  });

  describe("reconcileValueWrite (whole-value write integrity — the cooler target-loss fix)", () => {
    const full = { fan: false, water: false, target: 26, "unit-temp": 20, "room-temp": 24 };

    it("merges a partial cooler write into the prior blob — absent channels survive", () => {
      // A dashboard fan toggle posts {fan:true} only. target/water/temps must persist.
      const next = reconcileValueWrite("evap-cooler", full, { fan: true });
      expect(next).toEqual({ fan: true, water: false, target: 26, "unit-temp": 20, "room-temp": 24 });
    });

    it("a write that omits target keeps the prior target (the original bug)", () => {
      const next = reconcileValueWrite("evap-cooler", full, { fan: false, "unit-temp": 21, "room-temp": 24 });
      expect(next.target).toBe(26);
    });

    it("null/undefined incoming channels never clobber a good prior value", () => {
      const next = reconcileValueWrite("evap-cooler", full, { target: null, water: undefined });
      expect(next.target).toBe(26);
      expect(next.water).toBe(false);
    });

    it("clamps an in-write target into the schema range [16,30]", () => {
      expect(reconcileValueWrite("evap-cooler", full, { target: 45 }).target).toBe(30);
      expect(reconcileValueWrite("evap-cooler", full, { target: 5 }).target).toBe(16);
    });

    it("a non-finite target falls back to the prior value, not 0", () => {
      const next = reconcileValueWrite("evap-cooler", full, { target: "garbage" as any });
      expect(next.target).toBe(26);
    });

    it("does not clamp the unranged sensor temps", () => {
      const next = reconcileValueWrite("evap-cooler", full, { "unit-temp": 45, "room-temp": -5 });
      expect(next["unit-temp"]).toBe(45);
      expect(next["room-temp"]).toBe(-5);
    });

    it("scalar (non-object-blob) categories replace as before", () => {
      expect(reconcileValueWrite("light", true, false)).toBe(false);
      expect(reconcileValueWrite("dimmable-light", 80, 40)).toBe(40);
    });
  });

  describe("voice-satellite sleep sounds (docs/plans/SATELLITE_SLEEP_SOUNDS.md)", () => {
    it("channelSchema exposes noise as a writable setting channel (6 total)", () => {
      const specs = deviceToChannels({
        id: "sat1",
        deviceCategory: "voice-satellite",
        value: { volume: 55, mic: true, eco: true, battery: 80, noise: true },
      });
      expect(specs).toHaveLength(6);
      expect(specs.find((spec) => spec.key === "noise")).toMatchObject({
        role: "setting",
        kind: "boolean",
        writable: true,
        precision: true,
        value: true,
      });
    });

    it("channelValue reads the noise toggle out of the blob", () => {
      expect(channelValue("voice-satellite", "noise", { noise: true })).toBe(true);
      expect(channelValue("voice-satellite", "noise", { noise: false })).toBe(false);
    });

    it("reconcileValueWrite replaces noiseLayers wholesale without disturbing volume/mic/battery", () => {
      const previous = {
        volume: 55,
        mic: true,
        eco: true,
        battery: 80,
        noise: true,
        noiseLevel: 60,
        noiseTimerMin: 0,
        noiseLayers: [{ id: "pink", on: true, level: 45 }],
      };
      const next = reconcileValueWrite("voice-satellite", previous, {
        noiseLayers: [{ id: "rain", on: true, level: 35 }],
      });
      expect(next.noiseLayers).toEqual([{ id: "rain", on: true, level: 35 }]);
      expect(next.volume).toBe(55);
      expect(next.mic).toBe(true);
      expect(next.battery).toBe(80);
    });

    describe("encodeNoiseLayers (R4 — complete + authoritative CSV)", () => {
      it("encodes on/off layers with the '-' off-prefix", () => {
        expect(
          encodeNoiseLayers([
            { id: "pink", on: true, level: 45 },
            { id: "rain", on: false, level: 35 },
          ]),
        ).toBe("pink:45,-rain:35");
      });

      it("clamps an out-of-range level and defaults a non-finite one to 0", () => {
        expect(encodeNoiseLayers([{ id: "fan", on: true, level: 150 }])).toBe("fan:100");
        expect(encodeNoiseLayers([{ id: "fan", on: true, level: -5 }])).toBe("fan:0");
        expect(encodeNoiseLayers([{ id: "fan", on: true, level: "garbage" as any }])).toBe("fan:0");
      });

      it("returns undefined for an empty array or undefined input", () => {
        expect(encodeNoiseLayers([])).toBeUndefined();
        expect(encodeNoiseLayers(undefined)).toBeUndefined();
      });

      it("ignores entries without a string id", () => {
        expect(
          encodeNoiseLayers([{ on: true, level: 50 }, { id: "ocean", on: true, level: 40 }]),
        ).toBe("ocean:40");
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Generic fleet (2026-10-17 dashboard scale fix): a custom-built device the hub
// has NO category for must ride the same codec as the cooler, keyed by its own
// self-declared channels or, failing that, by the shape of its value.
// ---------------------------------------------------------------------------
import { channelValue as cv2, withChannelValue as wcv2, reconcileValueWrite as rvw2 } from "./channels";
import { buildSetRequests as bsr2, encodeBlobParams } from "./channel-set";

describe("generic (unknown-category) devices", () => {
  const declared = [
    { key: "pump", role: "actuator", kind: "boolean", writable: true },
    { key: "level", role: "sensor", kind: "number", unit: "%", writable: false },
  ] as any[];

  it("reads a declared channel out of an unknown node's blob", () => {
    expect(cv2("water-pump", "pump", { pump: true, level: 72 }, declared)).toBe(true);
    expect(cv2("water-pump", "level", { pump: true, level: 72 }, declared)).toBe(72);
  });

  it("reads a blob key by shape when nothing was declared, and `value` for a scalar", () => {
    expect(cv2("water-pump", "level", { pump: true, level: "72" })).toBe(72);
    expect(cv2("irrigation-valve", "value", true)).toBe(true);
    expect(cv2("irrigation-valve", "nope", true)).toBeUndefined();
  });

  it("merges a channel write into an unknown node's blob without clobbering siblings", () => {
    expect(wcv2("water-pump", { pump: false, level: 72 }, "pump", true)).toEqual({ pump: true, level: 72 });
    expect(rvw2("water-pump", { pump: false, level: 72 }, { pump: true })).toEqual({ pump: true, level: 72 });
  });

  it("a scalar unknown node still replaces its value", () => {
    expect(wcv2("irrigation-valve", false, "value", true)).toBe(true);
    expect(rvw2("irrigation-valve", false, true)).toBe(true);
  });

  it("channel-aware: one request per changed DECLARED writable channel", () => {
    const reqs = bsr2({
      ip: "10.0.0.9", category: "water-pump", channelAware: true, channels: declared,
      value: { pump: true, level: 72 }, previous: { pump: false, level: 72 },
    });
    expect(reqs).toEqual([{ url: "http://10.0.0.9/set?ch=pump&value=1", channel: "pump" }]);
  });

  it("legacy blob on an unknown category: every scalar key becomes a param", () => {
    expect(encodeBlobParams({ on: true, level: 40, nested: { a: 1 }, nil: null })).toBe("on=1&level=40");
    const reqs = bsr2({ ip: "10.0.0.9", category: "water-pump", channelAware: false, value: { on: true, level: 40 } });
    expect(reqs).toEqual([{ url: "http://10.0.0.9/set?on=1&level=40" }]);
  });

  it("known scalar categories are untouched by the generic paths", () => {
    expect(bsr2({ ip: "10.0.0.9", category: "light", channelAware: false, value: true })).toEqual([{ url: "http://10.0.0.9/set?value=true" }]);
    expect(rvw2("light", false, true)).toBe(true);
  });
});
