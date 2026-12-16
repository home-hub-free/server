import mqtt, { MqttClient } from "mqtt";
import { EVENT_TYPES, log } from "../logger";
import { recordChange } from "../db/history.repo";
import {
  Channel,
  ChannelKind,
  ChannelRole,
  DeviceLike,
  SensorLike,
  deviceToChannels,
  sensorToChannels,
} from "./channels";

/**
 * Ingestion seam — the hub's producer-side feed into the memory/LLM layer.
 *
 * DESIGN (see PROJECT_STATE.md §7 + the "all memory R/W goes through
 * memory-service" invariant): live device/sensor state is the single most
 * valuable signal for LLM inference, so every authoritative state change is
 * emitted from here. The hub is a *producer only* — it publishes to MQTT
 * (`homehub/<zone>/<deviceId>/<channel>`, payload `{deviceId, zone, ts, value,
 * unit, source}`); Node-RED (mqtt-to-memory / device-registry-sync) translates
 * that into memory-service writes. The hub never touches memory-service or its
 * Postgres/Kuzu directly.
 *
 * TRANSPORT: `publish()` ships events to Mosquitto over MQTT, but only when
 * `INGESTION_ENABLED=true` — which it now IS in `server/.env` (the seam is live, not
 * a deferred no-op). When the flag is unset (tests + any deploy without `server/.env`)
 * the whole seam stays a guarded no-op, so the control plane has ZERO runtime
 * dependency on the broker/brain being up:
 *  - with the flag unset no client is ever created (tests + default deploys);
 *  - publishes are fire-and-forget QoS 0, gated on a live connection (events are
 *    dropped, never buffered, if the broker is down — this is best-effort
 *    telemetry, not control traffic);
 *  - nothing here ever throws into a device action (`emit` swallows + logs).
 *
 * Params are duck-typed (not `Device`/`Sensor`) to avoid an import cycle with the
 * device/sensor classes.
 */

export type IngestionSource =
  | "device" // an ESP device/sensor event (autonomous)
  | "automation" // an effect/closed-loop rule firing (not a live device report)
  | "dashboard" // user action via the UI
  | "system" // hub-internal (boot restore, schedules)
  | "voice"
  | "llm";

// DeviceLike / SensorLike are the duck-typed inputs shared with the channel
// projection — imported from ./channels to keep a single definition.

/**
 * Reaction-plane hints + audit links carried alongside the TRUE provenance
 * (`source`). The observation plane stores these but NEVER lets them override
 * `source` (see docs/PATTERN_LIFECYCLE.md §D2). Both fields are optional and
 * additive — existing consumers ignore them.
 */
export interface EventMeta {
  /** Set when an enabled effect's WHEN matches this trigger (static coverage,
   * D3). The reaction plane drops the event; memory keeps it for mining. A
   * covered motion trigger stays `source:"device"` — we do NOT relabel it. */
  coveredByEffect?: boolean;
  /** On an effect-driven actuation (`source:"automation"`): the trigger that
   * caused it, so memory/Discovery can reconstruct the exact chain (D6). */
  causedBy?: { nodeId: string; channel: string; correlationId: string };
  /** Which household member drove a `source:"dashboard"` action — so the
   * memory/LLM layer records *who* did a manual write, not just that the UI did.
   * Additive alongside the unchanged `source` (downstream ignores unknown fields). */
  actor?: { id: string; name: string };
  /** WHO a camera/vision observation resolved to (docs/CAMERA_VISION_PLAN.md §5.1).
   * Mirrors `actor`: additive + optional, so existing consumers ignore it. Stamped
   * by the box-side vision-service (NOT the hub — the hub never sees frames) on the
   * person/occupancy events it publishes; resolves to the SAME `users` roster as the
   * voice envelope, differing only in `via`: "face" when a face named them, "body" when the
   * look of their body carried a name given earlier that day, "voice" when the one body a camera
   * could not place took the name of the one member heard in the room. `id` is a `users.id`, a
   * `guest:<n>` handle, or null (unknown). The hub only owns the shared TYPE so any
   * in-hub consumer (and the shared contract) understands the field. */
  identity?: {
    id: string | null;
    name: string | null;
    class: "household" | "guest" | "unknown";
    via: "face" | "body" | "voice";
    confidence: number;
  };
}

export interface IngestionEvent extends EventMeta {
  deviceId: string;
  zone: string;
  ts: string;
  value: any;
  unit: string;
  source: IngestionSource;
  channel: "state" | "sensor" | "declare" | "camera_control";
  /** The node's category ("light", "voice-satellite", …) — additive, device state
   * blobs only. Lets downstream consumers make CATEGORY-level policy: a voice-satellite's state is telemetry
   * about the assistant's own I/O (volume/mic/battery/eco), context like a
   * camera, never a stimulus. Downstream consumers ignore unknown fields. */
  deviceCategory?: string;
}

/**
 * The flat per-channel event (see docs/DATA_CONTRACTS.md). One node-state
 * change projects to one of these PER CHANNEL — atomic, typed, unit-tagged, and
 * self-describing, which is what the memory/LLM layer consumes. Published to
 * `homehub/<zone>/<nodeId>/<channel>` alongside the whole-value blob event.
 */
export interface ChannelEvent extends EventMeta {
  nodeId: string;
  zone: string;
  channel: string;
  role: ChannelRole;
  kind: ChannelKind;
  value: boolean | number | string;
  unit: string;
  source: IngestionSource;
  ts: string;
}

// Default OFF: the seam exists but emits nothing unless explicitly enabled.
//
// HUB_SIM backstop (docs/plans/DATA_INTEGRITY_FOUNDATION.md): a sim
// hub must NEVER publish to the shared broker, even if INGESTION_ENABLED leaks in true.
// `dotenv.config()` (index.ts) loads `.env` from the process's cwd with no override of
// already-set vars — a sim hub launched as `cd server && HUB_SIM=1 ... exec node
// dist/index.js` (bench/gate/corpus scripts, or any ad-hoc HUB_SIM=1 probe) sits in the
// real `server/` dir, so it picks up the real `server/.env` (INGESTION_ENABLED=true)
// unless the launcher remembers to also pass INGESTION_ENABLED=false. A forgotten override (exactly what happened: a manual HUB_SIM=1 probe outside those
// scripts ran for ~37h publishing bench-* fixtures into prod) must stay harmless — hence
// this line makes HUB_SIM alone sufficient to force the seam off, independent of what
// INGESTION_ENABLED resolves to. Mirrors node.class.ts's identical guard for the ACK-skip
// case. Prod never sets HUB_SIM, so this is a no-op there (see proof in the plan doc).
const ENABLED = process.env.INGESTION_ENABLED === "true" && !process.env.HUB_SIM;
const MQTT_URL = process.env.MQTT_URL || "mqtt://127.0.0.1:1883";

// Per-channel thresholding (see docs/DATA_CONTRACTS.md). The gate is PER CHANNEL: a number channel emits
// only when it moves by ≥ threshold since its last emit; boolean/enum channels
// emit only on change. So the cooler stays visible (fan/water toggles,
// meaningful temp swings) without the sub-0.5°C noise. Override the band via env.
const NUMBER_THRESHOLD = Number(process.env.INGESTION_NUMBER_THRESHOLD ?? 0.5);

// Last value emitted per `${nodeId}:${channel}` — the change/threshold baseline.
const lastEmitted = new Map<string, boolean | number | string>();

/** A number reading is worth emitting if it's the first seen or has moved by at
 * least `threshold` since the last emit. Pure — exported for testing. */
export function crossesThreshold(
  prev: number | undefined,
  next: number,
  threshold: number,
): boolean {
  return prev === undefined || Math.abs(next - prev) >= threshold;
}

/** Test seam: clear the threshold baselines so specs start from a clean slate. */
export function __resetThresholds(): void {
  lastEmitted.clear();
}

/** Decide whether a channel's current value clears its emit gate, and (when it
 * does) advance the baseline. Numbers use the threshold band; everything else
 * emits only on change. */
function shouldEmitChannel(nodeId: string, ch: Channel): boolean {
  const key = `${nodeId}:${ch.key}`;
  const prev = lastEmitted.get(key);
  if (ch.kind === "number") {
    const prevNum = typeof prev === "number" ? prev : undefined;
    if (!crossesThreshold(prevNum, ch.value as number, NUMBER_THRESHOLD)) return false;
  } else if (prev === ch.value) {
    return false;
  }
  lastEmitted.set(key, ch.value);
  return true;
}

// Shared client + liveness flag. The client is created lazily the first time the
// seam is used while enabled, so disabled deploys (and the Jest suite) never open
// a socket or keep the event loop alive.
let client: MqttClient | null = null;
let connected = false;

/**
 * ensureClient lazily connects to Mosquitto the first time it's needed while
 * enabled. Returns null when disabled. mqtt.js reconnects on its own; we only
 * track liveness so publishes are dropped (not queued) while the broker is down.
 */
function ensureClient(): MqttClient | null {
  if (!ENABLED) return null;
  if (client) return client;

  client = mqtt.connect(MQTT_URL, {
    clientId: `home-hub-server-${process.pid}`,
    reconnectPeriod: 5000, // retry every 5s; never give up
    connectTimeout: 10_000,
    queueQoSZero: false, // do not buffer telemetry while offline
    clean: true,
  });

  client.on("connect", () => {
    connected = true;
    log(EVENT_TYPES.info, [`ingestion: MQTT connected (${MQTT_URL})`]);
  });
  client.on("reconnect", () => {
    connected = false;
  });
  client.on("close", () => {
    connected = false;
  });
  // Never let a broker error bubble up; just note it and let mqtt.js retry.
  client.on("error", (err) => {
    connected = false;
    log(EVENT_TYPES.error, [`ingestion: MQTT error: ${err.message}`]);
  });

  return client;
}

/**
 * Connect eagerly at boot so the first device event isn't dropped waiting on the
 * handshake. Safe to call when disabled (no-op). Idempotent.
 */
export function initIngestion(): void {
  ensureClient();
}

/**
 * Close the MQTT client (graceful shutdown / test teardown). No-op when nothing
 * was ever opened.
 */
export function closeIngestion(): void {
  if (client) {
    client.end(true);
    client = null;
    connected = false;
  }
}

/**
 * Publish one event to `homehub/<zone>/<deviceId>/<channel>`. Fire-and-forget
 * QoS 0, gated on a live connection — best-effort telemetry, never control
 * traffic. Returns immediately and never throws.
 */
function publish(event: IngestionEvent): void {
  if (!ENABLED) return;
  const c = ensureClient();
  if (!c || !connected) return; // broker not up yet — drop, don't buffer

  const topic = `homehub/${event.zone || "_"}/${event.deviceId}/${event.channel}`;
  const payload = JSON.stringify({
    deviceId: event.deviceId,
    zone: event.zone,
    ts: event.ts,
    value: event.value,
    unit: event.unit,
    source: event.source,
    // Category rides device state blobs so the wake path can drop context
    // categories (voice-satellite) without keying on device ids.
    ...(event.deviceCategory ? { deviceCategory: event.deviceCategory } : {}),
    // Reaction-plane hints / audit links — only present when set (D2/D6).
    ...(event.coveredByEffect !== undefined ? { coveredByEffect: event.coveredByEffect } : {}),
    ...(event.causedBy ? { causedBy: event.causedBy } : {}),
    // WHO drove a dashboard write (EventMeta.actor). The field was typed + stamped upstream but
    // never serialized here, so memory couldn't attribute manual actions (nor accrete its
    // person-CONTROLS habit edges) — the documented contract needs it on the wire.
    ...(event.actor ? { actor: event.actor } : {}),
    // Identity payload (CAMERA_VISION_PLAN §5.1). The vision-service is its own MQTT
    // producer and stamps this directly; the hub never sees frames, so this branch is
    // forward-compat only (no-op unless an in-hub path ever carries identity).
    ...(event.identity ? { identity: event.identity } : {}),
  });
  c.publish(topic, payload, { qos: 0 }, (err) => {
    if (err) log(EVENT_TYPES.error, [`ingestion: publish to ${topic} failed: ${err.message}`]);
  });
}

function emit(event: IngestionEvent): void {
  try {
    publish(event);
  } catch (err) {
    log(EVENT_TYPES.error, [`ingestion publish failed: ${err}`]);
  }
}

/**
 * Publish one flat channel event to `homehub/<zone>/<nodeId>/<channel>`. Same
 * fire-and-forget QoS-0, drop-don't-buffer semantics as `publish()`.
 */
function publishChannel(event: ChannelEvent): void {
  if (!ENABLED) return;
  const c = ensureClient();
  if (!c || !connected) return;

  const topic = `homehub/${event.zone || "_"}/${event.nodeId}/${event.channel}`;
  const payload = JSON.stringify(event);
  c.publish(topic, payload, { qos: 0 }, (err) => {
    if (err) log(EVENT_TYPES.error, [`ingestion: publish to ${topic} failed: ${err.message}`]);
  });
}

/**
 * Project a node's channels and emit one flat event per channel that clears its
 * threshold gate. Returns the channels actually emitted (so the caller can gate
 * the whole-value blob on "did anything meaningful change"). Never throws — channel
 * emits are additive telemetry and must not break a device action.
 */
function emitChannels(
  nodeId: string,
  zone: string,
  channels: Channel[],
  source: IngestionSource,
  meta: EventMeta = {},
): Channel[] {
  const ts = new Date().toISOString();
  const emitted: Channel[] = [];
  for (const ch of channels) {
    if (!shouldEmitChannel(nodeId, ch)) continue;
    // The hub's own record of the change (`node_history`), kept whether or not the broker is on.
    recordChange({ ts, node: nodeId, zone, channel: ch.key, value: ch.value, source, actor: meta.actor?.name });
    try {
      publishChannel({
        nodeId,
        zone: zone || "",
        channel: ch.key,
        role: ch.role,
        kind: ch.kind,
        value: ch.value,
        unit: ch.unit || "",
        source,
        ts,
        ...meta,
      });
      emitted.push(ch);
    } catch (err) {
      log(EVENT_TYPES.error, [`ingestion channel publish failed: ${err}`]);
    }
  }
  return emitted;
}

/**
 * Emit a node's per-channel events (threshold-gated) plus the whole-value
 * blob — but only emit the blob when at least one channel cleared its gate (or the
 * node has no scalar channels, e.g. camera, where the blob is the only signal).
 * This is what lets us drop the old per-category mute: a sub-threshold cooler temp
 * tick now emits nothing, a fan toggle or a real temp swing emits both.
 */
function emitNode(
  id: string,
  zone: string,
  value: any,
  unit: string,
  source: IngestionSource,
  channel: IngestionEvent["channel"],
  channels: Channel[],
  meta: EventMeta = {},
  deviceCategory?: string,
): void {
  const emitted = emitChannels(id, zone, channels, source, meta);
  if (channels.length === 0 || emitted.length > 0) {
    emit({
      deviceId: id,
      zone,
      ts: new Date().toISOString(),
      value,
      unit,
      source,
      channel,
      ...(deviceCategory ? { deviceCategory } : {}),
      ...meta,
    });
  }
}

/** An actor changed value (manual, auto, or boot-restore). `meta.causedBy` links
 * an effect-driven actuation back to its trigger (D6). */
export function emitDeviceState(device: DeviceLike, source: IngestionSource, meta: EventMeta = {}): void {
  emitNode(device.id, device.zone || "", device.value, device.unit || "", source, "state", deviceToChannels(device), meta, device.deviceCategory);
}

/** A sensor reported a reading / state transition. `meta.coveredByEffect` marks a
 * trigger already crystallized into an effect (D2) — true provenance stays in `source`. */
export function emitSensorEvent(sensor: SensorLike, source: IngestionSource, meta: EventMeta = {}): void {
  emitNode(sensor.id, sensor.zone || "", sensor.value, sensor.unit || "", source, "sensor", sensorToChannels(sensor), meta);
}

/**
 * A camera control actuation (PTZ move/preset, imaging write) proxied through the
 * hub (docs/CAMERA_ONVIF_CONTROL_PLAN.md §2) — physical actuation, so it is audited
 * like any device write: `source` dashboard/llm + `meta.actor` for a member session.
 * Publishes on the dedicated `camera_control` channel
 * (an action is not a stimulus — same posture as `motion`/`occupancy`);
 * memory keeps it for attribution/mining.
 */
export function emitCameraControl(
  camId: string,
  zone: string,
  action: string,
  params: Record<string, unknown>,
  source: IngestionSource,
  meta: EventMeta = {},
): void {
  emit({
    deviceId: camId,
    zone: zone || "",
    ts: new Date().toISOString(),
    value: { action, ...params },
    unit: "",
    source,
    channel: "camera_control",
    ...meta,
  });
}

/** A device joined or its registry info (name/zone/category) changed. */
export function emitDeviceDeclare(device: DeviceLike): void {
  emitNode(device.id, device.zone || "", device.value, device.unit || "", "device", "declare", deviceToChannels(device));
}
