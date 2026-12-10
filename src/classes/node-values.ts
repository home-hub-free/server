/** A node's value: what it starts as, whether a write changes it, and the URL of a whole-value write. */
import { encodeBlobParams, encodeNoiseLayers } from "../clients/channel-set";
import { isObjectBlobValue, isPlainObject } from "../clients/channels";
import type { NodeCategory } from "./node.types";

/** The value a node holds before its device has said anything. */
export function initialValue(category: NodeCategory, type: "boolean" | "value"): any {
  if (category === "evap-cooler") {
    return { fan: false, water: false, target: 26, ["unit-temp"]: 0, ["room-temp"]: 0 };
  }
  if (category === "presence-relay") return { presence: false, relay: false };
  // Display defaults only — the device owns these (precision) and reports its
  // NVS-persisted truth via /device-value-set right after boot.
  if (category === "voice-satellite") return { volume: 55, mic: true, eco: true };
  // Display default only — the printer node reports its real state within seconds.
  if (category === "printer") return { state: "offline", online: false, progress: 0 };
  if (category === "temp/humidity") return "";
  if (type === "boolean") return false;
  return 0;
}

/** True when a write would change what the node holds. */
export function valueDiffers(category: NodeCategory, current: any, next: any): boolean {
  // Object-blob values stringify to "[object Object]" — a naive compare would
  // read every write as a no-op and never notify the device.
  if (isObjectBlobValue(category, next)) return true;
  return String(next) !== String(current);
}

/** SATELLITE_VOLUME_FEEDBACK (docs/plans/SATELLITE_VOLUME_FEEDBACK.md): true only
 * when this write changes a voice-satellite's `volume` field specifically.
 * `valueDiffers()` can't answer that — object blobs always compare unequal — so a
 * mic/eco/flip-only write must not be mistaken for a volume change. Both the
 * previous and incoming volume must be present and finite; an absent/garbage value
 * never counts as "changed". */
export function isVolumeChange(category: NodeCategory, previous: any, next: any): boolean {
  if (category !== "voice-satellite") return false;
  const prevVolume = Number(previous?.volume);
  const nextVolume = Number(next?.volume);
  return Number.isFinite(prevVolume) && Number.isFinite(nextVolume) && prevVolume !== nextVolume;
}

/** A satellite's whole-value write: every setting it owns as a query parameter. */
function satelliteSetUrl(base: string, value: any): string {
  // `flip` only when the blob carries it (camera units) — sending flip=0 to an
  // audio-only unit is harmless but would seed the key into its reported blob.
  const flip = value?.flip === undefined ? "" : `&flip=${value.flip ? 1 : 0}`;
  // `eco` same shape: only forward it once the device has reported the key
  // (pre-eco firmware ignores the arg anyway; this just keeps blobs honest).
  const eco = value?.eco === undefined ? "" : `&eco=${value.eco ? 1 : 0}`;
  // Sleep sounds (docs/plans/SATELLITE_SLEEP_SOUNDS.md) — same forward-compat
  // shape as flip/eco: each param rides only once the blob actually carries
  // the key, so pre-noise firmware never sees an unknown arg and a fresh unit
  // is never seeded with keys it doesn't own. `noiseLayers` is CSV-encoded by
  // the one encoder that owns the blob-array <-> wire-CSV conversion (R4).
  const noise = value?.noise === undefined ? "" : `&noise=${value.noise ? 1 : 0}`;
  const noiseLevel = value?.noiseLevel === undefined ? "" : `&noiseLevel=${Number(value.noiseLevel)}`;
  const noiseTimerMin =
    value?.noiseTimerMin === undefined ? "" : `&noiseTimerMin=${Number(value.noiseTimerMin)}`;
  const noiseLayersCsv = encodeNoiseLayers(value?.noiseLayers);
  const noiseLayers = noiseLayersCsv === undefined ? "" : `&noiseLayers=${encodeURIComponent(noiseLayersCsv)}`;
  return `${base}/set?volume=${Number(value?.volume ?? 55)}&mic=${value?.mic ? 1 : 0}${flip}${eco}${noise}${noiseLevel}${noiseTimerMin}${noiseLayers}`;
}

/** The URL of a whole-value write to a device that is not channel-aware. */
export function wholeValueSetUrl(ip: string, category: NodeCategory, value: any): string {
  const base = `http://${ip}`;
  if (category === "evap-cooler") return `${base}/set?fan=${value.fan}&water=${value.water}`;
  if (category === "voice-satellite") return satelliteSetUrl(base, value);
  // A per-key blob on a category the hub has no URL builder for (a custom
  // multi-channel device that didn't self-declare channels): every key rides as
  // its own param rather than collapsing to "[object Object]".
  if (isPlainObject(value)) return `${base}/set?${encodeBlobParams(value)}`;
  return `${base}/set?value=${value}`;
}
