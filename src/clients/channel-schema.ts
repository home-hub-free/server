/** What channels each device category has: the static specs, no values (see channels.ts). */
import type { ChannelSpec } from "./channels.types";

const PCT = { min: 0, max: 100, step: 1 };

const LIGHT_CHANNELS: ChannelSpec[] = [{ key: "power", role: "actuator", kind: "boolean", writable: true }];

const DIMMABLE_LIGHT_CHANNELS: ChannelSpec[] = [{ key: "brightness", role: "actuator", kind: "number", unit: "%", range: PCT, writable: true }];

const BLINDS_CHANNELS: ChannelSpec[] = [{ key: "position", role: "actuator", kind: "number", unit: "%", range: PCT, writable: true, precision: true }];

const CAMERA_CHANNELS: ChannelSpec[] = [];

const EVAP_COOLER_CHANNELS: ChannelSpec[] = [
  { key: "fan", role: "actuator", kind: "boolean", writable: true },
  { key: "water", role: "actuator", kind: "boolean", writable: true },
  { key: "target", role: "setting", kind: "number", unit: "C", range: { min: 16, max: 30, step: 1 }, writable: true },
  { key: "room-temp", role: "sensor", kind: "number", unit: "C", writable: false },
  // unit-temp = the air coming OUT of the unit (outlet/supply probe, not outdoor).
  { key: "unit-temp", role: "sensor", kind: "number", unit: "C", writable: false },
];

// Audio I/O endpoint (docs/VOICE_SATELLITE.md): both channels are `setting`s —
// never gated by / latching the manual lock (a volume tweak must not freeze
// automations), and `precision` (the device owns them; NVS-persisted on board,
// reported back via /device-value-set — the hub never pushes on first ping).
const VOICE_SATELLITE_CHANNELS: ChannelSpec[] = [
  { key: "volume", role: "setting", kind: "number", unit: "%", range: PCT, writable: true, precision: true },
  { key: "mic", role: "setting", kind: "boolean", writable: true, precision: true },
  // Camera 180° rotation (the board mounts its DVP connector opposite the
  // ESP32-CAM's). Only camera-equipped units ever report the key, and the
  // dashboard hides the control when it's absent from the value blob.
  { key: "flip", role: "setting", kind: "boolean", writable: true, precision: true },
  // Presence power-save: when the zone's presence sensors report it empty
  // (presence-power watcher, grace-debounced), the satellite sheds camera/
  // mic/WiFi/CPU draw. This is the ENABLE switch (device-owned, NVS); the
  // live occupancy signal is pushed separately (GET /presence on the board).
  { key: "eco", role: "setting", kind: "boolean", writable: true, precision: true },
  // Master sleep-sound toggle (docs/plans/SATELLITE_SLEEP_SOUNDS.md). `setting`,
  // not `actuator`, on purpose (R2): an actuator-role dashboard write latches the
  // `manual` lock (device-write-policy.ts), which would freeze the node's OWN
  // noise automations — an effect arming this toggle would immediately disable
  // itself. The layer mix (which layers are on, at what level) is deliberately
  // NOT a channel (R3) — it rides its own curation route, POST /device-noise-mix,
  // the same family as /device-blinds-configure.
  { key: "noise", role: "setting", kind: "boolean", writable: true, precision: true },
  // Battery % from the board's VBAT divider, self-reported ~5-min/on-change.
  // No range on purpose: -1 = "no battery on the connector" must survive
  // reconcileValueWrite's clamp (the dashboard hides the readout for < 0).
  { key: "battery", role: "sensor", kind: "number", unit: "%", writable: false },
];

// Sensor categories (a Node treats these the same).
const MOTION_CHANNELS: ChannelSpec[] = [{ key: "presence", role: "sensor", kind: "boolean", writable: false }];

// Combo board: a PIR + an on-board relay on one MCU. One node, two channels —
// the relay is hub-authoritative (driven by a presence→relay effect, source
// "automation"), with a firmware fail-safe that closes it locally when the hub
// is unreachable (reported back as source "device"). See docs/DATA_CONTRACTS.md.
const PRESENCE_RELAY_CHANNELS: ChannelSpec[] = [
  { key: "presence", role: "sensor", kind: "boolean", writable: false },
  { key: "relay", role: "actuator", kind: "boolean", writable: true },
];

// 3D printer node (printer-node/, routes/printer-routes.ts). Its value blob is a
// stream of telemetry (temperatures, progress, elapsed time) reported every 10 s;
// only these two booleans are channels, so the ingestion seam emits when a print
// starts or ends and when the printer comes or goes — not on every report.
const PRINTER_CHANNELS: ChannelSpec[] = [
  { key: "printing", role: "sensor", kind: "boolean", writable: false },
  { key: "online", role: "sensor", kind: "boolean", writable: false },
];

const TEMP_HUMIDITY_CHANNELS: ChannelSpec[] = [
  { key: "temperature", role: "sensor", kind: "number", unit: "C", writable: false },
  { key: "humidity", role: "sensor", kind: "number", unit: "%", writable: false },
];

const CATEGORY_CHANNELS = new Map<string, ChannelSpec[]>([
  ["light", LIGHT_CHANNELS],
  ["door", LIGHT_CHANNELS],
  ["dimmable-light", DIMMABLE_LIGHT_CHANNELS],
  ["blinds", BLINDS_CHANNELS],
  ["camera", CAMERA_CHANNELS],
  ["evap-cooler", EVAP_COOLER_CHANNELS],
  ["voice-satellite", VOICE_SATELLITE_CHANNELS],
  ["motion", MOTION_CHANNELS],
  ["presence", MOTION_CHANNELS],
  ["presence-relay", PRESENCE_RELAY_CHANNELS],
  ["printer", PRINTER_CHANNELS],
  ["temp/humidity", TEMP_HUMIDITY_CHANNELS],
]);

/**
 * The channel schema for a device category — the static specs, no values. Returns
 * null for unknown categories so callers can fall back to a generic,
 * value-inferred channel. Keep this in lockstep with the firmware contract in
 * docs/DATA_CONTRACTS.md.
 */
export function channelSchema(category: string | undefined): ChannelSpec[] | null {
  const specs = category === undefined ? undefined : CATEGORY_CHANNELS.get(category);
  return specs ? specs.map((spec) => ({ ...spec })) : null;
}
