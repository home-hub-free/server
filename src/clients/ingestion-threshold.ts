/** Which channel changes are worth emitting through the ingestion seam (see ingestion.ts). */
import type { Channel } from "./channels.types";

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
export function shouldEmitChannel(nodeId: string, ch: Channel): boolean {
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
