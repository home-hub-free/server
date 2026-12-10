/** The outbound `/set` requests of a device write, and the encodings they carry (see channels.ts). */
import { channelSchema } from "./channel-schema";
import { isObjectBlobCategory, isObjectBlobValue, isPlainObject, toBoolean } from "./channels";
import type { ChannelSpec, SetRequest } from "./channels.types";

/**
 * Encode the hub's `noiseLayers` blob array (docs/plans/SATELLITE_SLEEP_SOUNDS.md)
 * into the wire CSV param the firmware parses — `"pink:45,-rain:35"`, a leading
 * `-` meaning "present but off, remember this level". R4: the CSV is complete
 * and authoritative — the firmware turns OFF any roster layer not named in it,
 * so a caller must encode every layer it knows about, not just the ones that
 * changed. Returns `undefined` for a non-array/empty input so `legacySetUrl` can
 * omit the `noiseLayers` param entirely (firmware without noise layers, or a blob that
 * hasn't reported layers yet) — the same forward-compat shape as `flip`/`eco`.
 * Entries without a string `id` are ignored; `level` is clamped to 0-100 and a
 * non-finite level defaults to 0.
 */
export function encodeNoiseLayers(layers: unknown): string | undefined {
  if (!Array.isArray(layers) || layers.length === 0) return undefined;
  const tokens = layers
    .filter((layer): layer is { id: string; on?: boolean; level?: number } => !!layer && typeof layer === "object" && typeof (layer as any).id === "string")
    .map((layer) => {
      const raw = Number((layer as any).level);
      const level = Number.isFinite(raw) ? Math.min(100, Math.max(0, Math.round(raw))) : 0;
      return `${toBoolean((layer as any).on) ? "" : "-"}${(layer as any).id}:${level}`;
    });
  return tokens.length ? tokens.join(",") : undefined;
}

/** Encode a channel value for the `/set?...&value=` query. Booleans go to 1/0 to
 * match the firmware contract; numbers/strings pass through. */
function encodeSetValue(value: any): string | number {
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

/** `{fan:true, level:40}` → `fan=1&level=40` (scalar keys only; nested blobs and
 * arrays are the device's own business and never ride the generic wire). */
export function encodeBlobParams(value: Record<string, any>): string {
  return Object.entries(value)
    .filter(([, entryValue]) => entryValue !== null && entryValue !== undefined && typeof entryValue !== "object")
    .map(([key, entryValue]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(encodeSetValue(entryValue)))}`)
    .join("&");
}

export interface SetWrite {
  ip: string;
  category: string | undefined;
  channelAware: boolean;
  value: any;
  previous?: any;
  /** The node's self-declared schema (channel-aware devices) — wins over the
   * code-owned one so a custom device's channels route without a hub release. */
  channels?: ChannelSpec[];
}

/** The one request of a whole-value write. */
function wholeValueRequest(base: string, write: SetWrite): SetRequest {
  if (write.category === "evap-cooler") {
    return { url: `${base}/set?fan=${write.value.fan}&water=${write.value.water}` };
  }
  // A whole-value node whose value is a per-key blob (no hub category for it): one
  // request carrying every key as its own param — never "[object Object]".
  if (isPlainObject(write.value) && !isObjectBlobCategory(write.category)) {
    return { url: `${base}/set?${encodeBlobParams(write.value)}` };
  }
  return { url: `${base}/set?value=${write.value}` };
}

/** The channels a write may reach: the node's declared ones, its category's, or a lone `value`. */
function writableSpecs(write: SetWrite): ChannelSpec[] {
  const schema =
    write.channels?.length
      ? write.channels
      : channelSchema(write.category) ?? [{ key: "value", role: "actuator", kind: "number", writable: true } as ChannelSpec];
  return schema.filter((spec) => spec.writable);
}

/**
 * Build the outbound `/set` request(s) for a device write,
 * isolated here as a pure function so it can be tested
 * without importing the device/socket/camera side-effect modules.
 *
 *  - **whole-value** (`channelAware:false`):
 *    `/set?fan=&water=` for the cooler, `/set?value=` otherwise. One request, no
 *    `channel` (so a failure reverts the whole value).
 *  - **channel-aware**: one channel-addressed request per WRITABLE channel. The
 *    multi-channel cooler emits only the channels that changed vs `previous`;
 *    single-channel devices emit their one channel. Camera (no writable channels)
 *    emits nothing.
 */
export function buildSetRequests(write: SetWrite): SetRequest[] {
  const base = `http://${write.ip}`;
  if (!write.channelAware) return [wholeValueRequest(base, write)];

  const specs = writableSpecs(write);
  if (isObjectBlobValue(write.category, write.value)) {
    const next = write.value ?? {};
    const prev = write.previous ?? {};
    return specs
      .filter((spec) => prev[spec.key] !== next[spec.key]) // only changed channels
      .map((spec) => ({
        url: `${base}/set?ch=${spec.key}&value=${encodeSetValue(next[spec.key])}`,
        channel: spec.key,
      }));
  }

  // Single-value device: its lone writable channel carries the scalar value.
  return specs.map((spec) => ({
    url: `${base}/set?ch=${spec.key}&value=${encodeSetValue(write.value)}`,
    channel: spec.key,
  }));
}
