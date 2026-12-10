/** The shapes of the ingestion seam's events (see ingestion.ts). */
import type { ChannelKind, ChannelRole } from "./channels.types";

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
   * voice envelope, differing only in `via:"face"`. `id` is a `users.id`, a
   * `guest:<n>` handle, or null (unknown). The hub only owns the shared TYPE so any
   * in-hub consumer (and the shared contract) understands the field. */
  identity?: {
    id: string | null;
    name: string | null;
    class: "household" | "guest" | "unknown";
    via: "face";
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
