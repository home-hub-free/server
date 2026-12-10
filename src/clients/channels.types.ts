/** The shapes of the channel projection (see channels.ts and docs/DATA_CONTRACTS.md). */

export type ChannelRole = "actuator" | "sensor" | "setting";
export type ChannelKind = "boolean" | "number" | "enum";

/**
 * The static shape of a channel — its key/role/kind/unit/range, WITHOUT a live
 * value. This is the single source of truth for "what channels does category X
 * have", shared by:
 *  - the projection (`deviceToChannels`, zips in live values),
 *  - declare synthesis (a device that doesn't self-describe), and
 *  - `/set` routing (which channels are writable and their keys).
 */
export interface ChannelSpec {
  /** "power" | "brightness" | "position" | "fan" | "water" | "target" | ... */
  key: string;
  role: ChannelRole;
  kind: ChannelKind;
  /** Per-channel unit ("C", "%"); omitted when dimensionless. */
  unit?: string;
  range?: { min: number; max: number; step?: number };
  options?: string[];
  writable: boolean;
  /** Device owns this value (blinds/camera position) — no first-ping push. */
  precision?: boolean;
}

/** A channel spec carrying its current value (the projected, live form). */
export interface Channel extends ChannelSpec {
  value: boolean | number | string;
}

/** Duck-typed view of a `Device` — only what the projection needs. */
export interface DeviceLike {
  id: string;
  value: any;
  zone?: string;
  unit?: string;
  name?: string;
  deviceCategory?: string;
}

/** Duck-typed view of a `Sensor`. */
export interface SensorLike {
  id: string;
  value: any;
  zone?: string;
  unit?: string;
  sensorType?: string;
}

/** One outbound device request. `channel` is set for channel-addressed requests so
 * the caller can revert just that channel on failure; absent for the
 * whole-value request. */
export interface SetRequest {
  url: string;
  channel?: string;
}
