/** The shapes and the category tables of a `Node` (see node.class.ts). */
import type { EventMeta } from "../clients/ingestion.types";

/** A sensor node's self-heating calibration state, as the device reports it
 * (devices/sensor-node/src/thermal.cpp reportFields). */
export interface ClimateCal {
  /** none (battery node) | uncalibrated | waiting | off | measuring | done | failed */
  state: string;
  n?: number;          // cycles accepted
  of?: number;         // cycles wanted
  offset?: number;     // self-heating subtracted when settled, °C
  warming?: boolean;   // still warming up after a boot or an off cycle
  why?: string;        // waiting on: settling
  placed_at?: number;  // the placedAt it calibrates for
  backAt?: number;     // off cycle: when it should be back (epoch ms, hub-side)
}

export type NodeCategory =
  | "light"
  | "door"
  | "evap-cooler"
  | "dimmable-light"
  | "blinds"
  | "camera"
  | "motion"
  | "presence"
  | "presence-relay"
  | "temp/humidity"
  | "voice-satellite"
  | "printer";

/** Categories that own their own value — the hub never pushes on first ping.
 * `voice-satellite` is an audio I/O endpoint, not an actuator: it declares as a
 * device so the hub keeps its IP + zone for playback routing, but `/set` is a
 * firmware no-op and the hub must never push state at it.
 * `printer` (printer-node, routes/printer-routes.ts) owns its state the same way: a
 * value pushed back at it after a restart must never start or stop a print. */
export const PRECISION_CATEGORIES: NodeCategory[] = ["blinds", "camera", "voice-satellite", "printer"];

/** Categories whose value is governed by a hub-side closed loop — the evap-cooler's
 * `coolerControl` decides fan/water from its own drifting temps. A closed-loop device is
 * its OWN crystallized chain: the actuation it produces already emits `source:"automation"`
 * (via `autoTrigger`), but so must the periodic state REPORT it sends back. Otherwise every
 * ≥threshold temp tick that clears the ingestion gate publishes a whole-value `state` event
 * (`source:"device"`, no channel role/kind) that reads downstream as a fresh device report of a loop the hub itself runs. See `deviceSelfReportMeta`. */
export const CLOSED_LOOP_CATEGORIES: NodeCategory[] = ["evap-cooler"];

/** Categories whose state changes the hub already tells people about itself — the printer's
 * "print finished / failed" is announced by routes/printer-routes.ts. Their reports are stamped
 * `coveredByEffect` like a closed-loop device's, so nothing downstream announces the
 * same thing a second time; memory still gets the events. */
export const SELF_ANNOUNCED_CATEGORIES: NodeCategory[] = ["printer"];

/** The ingestion meta a device's OWN state report (`POST /device-value-set`) should carry.
 * A closed-loop device's report is part of a chain the reaction plane must stay blind to, so
 * stamp it `coveredByEffect` — the reaction plane drops it while memory keeps the honest
 * `source:"device"` reading for pattern mining (docs/PATTERN_LIFECYCLE.md §D2). Every other
 * device reports nothing special (an unflagged `device` event). */
export function deviceSelfReportMeta(category: NodeCategory): EventMeta {
  return CLOSED_LOOP_CATEGORIES.includes(category) || SELF_ANNOUNCED_CATEGORIES.includes(category)
    ? { coveredByEffect: true }
    : {};
}

export const TIME_TO_INACTIVE = 1000 * 10;

export const BOOLEAN_CATEGORIES = new Set<NodeCategory>(["light", "door", "motion", "presence"]);

/**
 * Stream-capability block a camera self-declares (docs/CAMERA_VISION_PLAN.md §3.3).
 * The hub stores it VERBATIM and exposes it on the roster so the box-side
 * vision-service can build `http://<ip>:<port><path>` and pull the MJPEG feed. The
 * hub never opens the stream itself — it stays control-plane only. */
export interface CameraStream {
  /** Transport family — currently always "mjpeg-http" (stock esp_camera server). */
  proto: string;
  /** Stream port (ESP32-CAM serves MJPEG on :81 by convention). */
  port: number;
  /** Path of the continuous multipart MJPEG feed, e.g. "/stream". */
  path: string;
  /** Single-JPEG snapshot path, e.g. "/capture". */
  snapshot?: string;
  /** Sensor framesize hint the cam booted with (e.g. "SVGA"). Tunable via /control. */
  res?: string;
  /** Nominal frames/sec the cam emits. */
  fps?: number;
}
