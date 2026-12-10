/**
 * A sensor node's readings: the false→true edge and the grace period of a boolean sensor, and the value
 * update of every other one. Each change goes to the dashboard, the ingestion seam and the automations.
 */
import { io } from "../handlers/websockets.handler";
import { emitSensorEvent } from "../clients/ingestion";
import { EventMeta, IngestionSource } from "../clients/ingestion.types";
import { withChannelValue } from "../clients/channels";
import type { ChannelSpec } from "../clients/channels.types";
import { TIME_TO_INACTIVE } from "./node.types";
import type { Node } from "./node.class";

/** The two hooks a reading fires, read from the `Node` class at the moment they are needed. */
export interface SensingHooks {
  automations: (node: Node, channel: string, value: boolean | number) => void;
  isCovered: (node: Node, channel: string, value: boolean | number) => boolean;
}

/** The lone boolean sensor channel, if this node is a single-channel boolean
 * sensor (presence/motion); otherwise undefined. */
export function booleanSensorChannel(node: Node): ChannelSpec | undefined {
  const sensorChannels = node.channels.filter((channel) => channel.role === "sensor");
  return sensorChannels.length === 1 && sensorChannels[0].kind === "boolean"
    ? sensorChannels[0]
    : undefined;
}

/** Coverage stamp for a sensor trigger: a change already mapped by an enabled
 * effect is flagged `coveredByEffect` so the reaction plane drops the chain it
 * crystallized — WITHOUT altering the trigger's true `source` (it stays `device`
 * etc.), keeping the observation plane honest (docs/PATTERN_LIFECYCLE.md §D2). */
function coverage(node: Node, hooks: SensingHooks, channel: string, value: boolean | number): EventMeta {
  return hooks.isCovered(node, channel, value) ? { coveredByEffect: true } : {};
}

/** Writes a boolean sensor channel and tells everyone it changed. Read/write the
 * sensor channel through the codec so a multi-channel node (presence-relay)
 * keeps its co-located actuator sub-value; scalar nodes are unaffected. */
function setBooleanChannel(node: Node, hooks: SensingHooks, channel: string, active: boolean, source: IngestionSource): void {
  node.value = withChannelValue(node.category, node.value, channel, active);
  io.emit("sensor-update", { id: node.id, value: active });
  emitSensorEvent(node.asSensorLike(), source, coverage(node, hooks, channel, active));
  hooks.automations(node, channel, active);
}

/** A boolean sensor's reading: active at once (only on a real false → true edge), inactive after the grace period. */
function updateBooleanSensor(node: Node, hooks: SensingHooks, value: any, channel: string, source: IngestionSource): void {
  const active = value === 1 || value === true;
  if (node.graceTimer) clearTimeout(node.graceTimer);
  node.graceTimer = null;
  if (active) {
    if (node.getChannel(channel) !== true) setBooleanChannel(node, hooks, channel, true, source);
    return;
  }
  node.graceTimer = setTimeout(() => {
    node.graceTimer = null;
    setBooleanChannel(node, hooks, channel, false, source);
  }, TIME_TO_INACTIVE);
}

/** Any other sensor's reading: the value replaces the one held. */
function updateValueSensor(node: Node, hooks: SensingHooks, value: any, sensorChannels: ChannelSpec[], source: IngestionSource): void {
  node.value = value;
  io.emit("sensor-update", { id: node.id, value: node.value, ...node.climateCalFields() });
  // A reading can carry several channels (e.g. temperature + humidity from one "t:h"
  // report). They share ONE ingestion emit, so the emit is flagged coveredByEffect if
  // ANY channel is covered. The `source` stays truthful regardless. (Edge case: a
  // covered temp would also drop a co-reported humidity swing from the reaction plane —
  // acceptable; the reading is still recorded to memory, with true provenance.)
  const present = sensorChannels
    .map((channel) => ({ key: channel.key, value: node.getChannel(channel.key) }))
    .filter((reading) => reading.value !== undefined) as { key: string; value: boolean | number }[];
  const covered = present.some((reading) => hooks.isCovered(node, reading.key, reading.value));
  emitSensorEvent(node.asSensorLike(), source, covered ? { coveredByEffect: true } : {});
  // Re-evaluate every sensor channel this reading carries.
  present.forEach((reading) => hooks.automations(node, reading.key, reading.value));
}

/** A sensor node reported a reading. */
export function reportReading(node: Node, hooks: SensingHooks, value: any, source: IngestionSource): void {
  const sensorChannels = node.channels.filter((channel) => channel.role === "sensor");
  if (sensorChannels.length === 1 && sensorChannels[0].kind === "boolean") {
    updateBooleanSensor(node, hooks, value, sensorChannels[0].key, source);
  } else {
    updateValueSensor(node, hooks, value, sensorChannels, source);
  }
}
