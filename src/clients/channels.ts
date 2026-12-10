/**
 * Channel projection (see docs/DATA_CONTRACTS.md).
 *
 * Every device/sensor is a `Node` carrying a set of typed `Channel`s (each
 * independently an actuator, a sensor, or a setting). This module projects a
 * node's value blob into that shape and back.
 *
 * These are pure functions over duck-typed inputs (no `Device`/`Sensor` import) to
 * avoid an import cycle with the class modules and to keep them trivially testable.
 */
import { channelSchema } from "./channel-schema";
import type { Channel, ChannelKind, ChannelSpec, DeviceLike, SensorLike } from "./channels.types";

/** Categories whose value blob is a per-channel object (cooler,
 * presence-relay) — as opposed to a scalar or the temp/humidity "t:h" string. The
 * codec keys into these by channel; the `/set` builder emits one request per
 * changed channel. Single point of truth so a new object-blob category rides along
 * everywhere the cooler does. */
export function isObjectBlobCategory(category: string | undefined): boolean {
  return category === "evap-cooler" || category === "presence-relay" || category === "voice-satellite";
}

/** A plain `{...}` value blob (not null, not an array). */
export function isPlainObject(value: any): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Object-blob detection for the GENERIC fleet: a category the codec knows as a
 * blob, OR any node whose live value is a per-channel object — a custom-built
 * device that self-declares several channels (`/device-declare` `channels[]`)
 * without the hub having a hard-coded category for it. Every codec path keys into
 * the blob by channel when this is true, so a new multi-channel device rides the
 * same merge/revert/one-request-per-channel semantics as the cooler, with zero
 * hub code per category.
 */
export function isObjectBlobValue(category: string | undefined, value: any): boolean {
  return isObjectBlobCategory(category) || isPlainObject(value);
}

/**
 * Reconcile a (possibly partial) value write against the node's current value.
 *
 * For **object-blob** categories (evap-cooler, presence-relay) a whole-value write
 * is MERGED into the previous blob rather than replacing it, so a write that omits
 * a channel (e.g. a dashboard fan toggle that doesn't carry `target`) keeps the
 * prior value of every absent channel. This is the structural fix for the cooler
 * losing its `target`/`water` to a partial overwrite. Null/undefined incoming
 * channels are ignored so they can't clobber a good prior value.
 *
 * Ranged numeric channels (the cooler's `target`, 16–30 °C) are CLAMPED into their
 * schema range; a non-finite incoming value (NaN/garbage) is dropped in favour of
 * the prior value (or omitted entirely if there was none). Sensor temps have no
 * range and pass through untouched.
 *
 * Scalar (non-object-blob) categories pass the value through unchanged — a
 * whole-value write there genuinely IS the whole value, so replace is correct.
 */
export function reconcileValueWrite(category: string | undefined, previous: any, incoming: any): any {
  // Generic blobs (a self-described multi-channel device) merge like the cooler;
  // a scalar write to a scalar node replaces, as before. A scalar aimed at an
  // object node is passed through untouched (the caller's contract, not ours).
  if (!isObjectBlobCategory(category) && !(isPlainObject(previous) && isPlainObject(incoming))) return incoming;

  const base: any = previous && typeof previous === "object" ? { ...previous } : {};
  if (incoming && typeof incoming === "object") {
    for (const [key, value] of Object.entries(incoming)) {
      if (value !== null && value !== undefined) base[key] = value;
    }
  }

  for (const spec of channelSchema(category) ?? []) {
    if (spec.kind !== "number" || !spec.range || base[spec.key] == null) continue;
    const current = Number(base[spec.key]);
    if (Number.isFinite(current)) {
      base[spec.key] = Math.min(spec.range.max, Math.max(spec.range.min, current));
    } else if (previous && typeof previous === "object" && previous[spec.key] != null) {
      base[spec.key] = previous[spec.key];
    } else {
      delete base[spec.key];
    }
  }
  return base;
}

/** Read one channel's live value out of a value blob, coerced to its kind.
 * Object-blob devices (evap-cooler, presence-relay) key into the blob; the
 * temp/humidity sensor splits its "t:h" string; single-channel devices carry the
 * value directly. */
function readChannelValue(category: string | undefined, spec: ChannelSpec, deviceValue: any): boolean | number {
  let raw: any;
  if (isObjectBlobValue(category, deviceValue)) {
    raw = (deviceValue ?? {})[spec.key];
  } else if (category === "temp/humidity") {
    const [temperature, humidity] = String(deviceValue ?? "").split(":");
    raw = spec.key === "temperature" ? temperature : humidity;
  } else {
    raw = deviceValue;
  }
  return spec.kind === "boolean" ? toBoolean(raw) : toNumber(raw) ?? 0;
}

/**
 * Read a single channel's current value out of a value blob, by key. The
 * channel-value codec's read half — used by the evaluator and the Node facade to
 * see channel state without caring how it's packed. Returns undefined for an
 * unknown channel/category.
 */
export function channelValue(
  category: string | undefined,
  key: string,
  deviceValue: any,
  declared?: ChannelSpec[],
): boolean | number | undefined {
  // A self-described node's declared schema wins over the (absent) code-owned one.
  const spec =
    (declared?.length ? declared : channelSchema(category) ?? []).find((candidate) => candidate.key === key) ??
    inferredSpec(key, deviceValue);
  if (!spec) return undefined;
  return readChannelValue(category, spec, deviceValue);
}

/** Last-resort spec for a node with NO schema at all (unknown category, nothing
 * declared): a blob key reads by its own type; `value` is the scalar itself. */
function inferredSpec(key: string, deviceValue: any): ChannelSpec | undefined {
  if (isPlainObject(deviceValue)) {
    if (!(key in deviceValue)) return undefined;
    const value = deviceValue[key];
    return { key, role: "sensor", kind: typeof value === "boolean" ? "boolean" : "number", writable: false };
  }
  if (key !== "value") return undefined;
  return { key, role: "actuator", kind: typeof deviceValue === "boolean" ? "boolean" : "number", writable: true };
}

/**
 * Write a single channel's value back into the value blob, returning the new
 * blob (the codec's write half). Multi-channel devices key into the object; the
 * temp/humidity sensor rebuilds its "t:h" string; single-channel devices become the
 * scalar value. Pure — does not mutate the input.
 */
export function withChannelValue(
  category: string | undefined,
  deviceValue: any,
  key: string,
  newValue: boolean | number,
): any {
  if (isObjectBlobValue(category, deviceValue)) {
    return { ...(deviceValue ?? {}), [key]: newValue };
  }
  if (category === "temp/humidity") {
    const [temperature, humidity] = String(deviceValue ?? "").split(":");
    const temperatureNow = key === "temperature" ? newValue : temperature ?? "";
    const humidityNow = key === "humidity" ? newValue : humidity ?? "";
    return `${temperatureNow}:${humidityNow}`;
  }
  return newValue;
}

/** Coerce a possibly-stringy reading to a finite number, else null. */
function toNumber(value: any): number | null {
  const number = typeof value === "boolean" ? (value ? 1 : 0) : Number(value);
  return Number.isFinite(number) ? number : null;
}

/** Coerce a possibly-stringy boolean ('false'/0/'') to a real boolean. */
export function toBoolean(value: any): boolean {
  return value === true || value === 1 || value === "true" || value === "1";
}

/**
 * Project a device into its channels. Returns [] for categories with no scalar
 * channels (e.g. camera). The category drives the shape; unknown categories fall
 * back to a single generic channel inferred from the value type.
 */
export function deviceToChannels(device: DeviceLike): Channel[] {
  const specs = channelSchema(device.deviceCategory);
  if (specs) {
    return specs.map((spec) => ({
      ...spec,
      value: readChannelValue(device.deviceCategory, spec, device.value),
    }));
  }

  // Unknown category: infer a single generic actuator channel from the value.
  const kind: ChannelKind = typeof device.value === "boolean" ? "boolean" : "number";
  const value = kind === "boolean" ? toBoolean(device.value) : toNumber(device.value) ?? 0;
  return [
    { key: "value", role: "actuator", kind, writable: true, value, ...(device.unit ? { unit: device.unit } : {}) },
  ];
}

/**
 * Project a sensor into its channels. The temp/humidity sensor's colon-packed
 * "t:h" reading becomes two separate, unit-tagged number channels.
 */
export function sensorToChannels(sensor: SensorLike): Channel[] {
  const specs = channelSchema(sensor.sensorType);
  if (specs) {
    return specs.map((spec) => ({
      ...spec,
      value: readChannelValue(sensor.sensorType, spec, sensor.value),
    }));
  }

  // Unknown sensor: emit one generic channel preserving the raw value.
  const kind: ChannelKind = typeof sensor.value === "boolean" ? "boolean" : "number";
  const value = kind === "boolean" ? toBoolean(sensor.value) : toNumber(sensor.value) ?? 0;
  return [
    { key: "value", role: "sensor", kind, writable: false, value, ...(sensor.unit ? { unit: sensor.unit } : {}) },
  ];
}
