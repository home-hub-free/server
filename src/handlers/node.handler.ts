import { Request } from "express";
import { log, EVENT_TYPES } from "../logger";
import { Node } from "../classes/node.class";
import { NodeBlinds } from "../classes/node-blinds.class";
import { NodeCategory, PRECISION_CATEGORIES } from "../classes/node.types";
import { simDeviceAddress } from "../classes/node-address";
import { isObjectBlobCategory, reconcileValueWrite, toBoolean } from "../clients/channels";
import { NodesRepo } from "../db/nodes.repo";
import { recordChange } from "../db/history.repo";
import { computeCoolerUpdates } from "../automation/cooler-controller";

export const NodesDB = new NodesRepo();

/** The single live registry — every device and sensor on the network. */
export const nodes: Node[] = [];

// Wire boot-restore here (node.class can't import this handler — would cycle).
Node.loadRecord = (id: string) => NodesDB.get(id);

const BLINDS_CATEGORY: NodeCategory = "blinds";

/** Construct the right Node subclass for a category. */
export function createNode(id: string, name: string, ip?: string): Node {
  if (name === BLINDS_CATEGORY) return new NodeBlinds(id, name, undefined, ip);
  return new Node(id, name, undefined, ip);
}

export function findNode(id: string): Node | undefined {
  return nodes.find((node) => String(node.id) === String(id));
}

export function pullIpFromAddress(address: Request["ip"]): string {
  const chunks = address.split(":");
  return chunks[chunks.length - 1];
}

/** Assign/refresh a node's IP from a request. */
export function assignNodeIp(id: string, address: string): void {
  const node = findNode(id);
  if (!node) return;
  const ip = simDeviceAddress(id) ?? pullIpFromAddress(address);

  if (!node.ip) {
    node.ip = ip;
    log(EVENT_TYPES.device_detected, [id, node.name, ip]);
  } else if (node.ip !== ip) {
    node.ip = ip;
    log(EVENT_TYPES.device_new_ip, [id, ip]);
  }
  // Camera media (stream pull + recording) moved off the hub to the box-side
  // vision-service (CAMERA_VISION_PLAN §5.4). The hub keeps the camera in the
  // registry + stream-capability block (see captureStreamDeclare) but never opens
  // a stream — it stays control-plane only.
}

/** How long a node may stay silent before the offline sweep drops it: 30 s for an
 * always-on node (it re-declares every ~10 s); for a battery board that declared
 * its sleep, two sleeps plus that margin, so one missed wake doesn't drop it. */
export function silenceAllowanceMs(node: Node): number {
  return 2 * Math.max(0, node.sleepS) * 1000 + 30 * 1000;
}

export function isStale(node: Node, now: Date): boolean {
  // A declared silence that hasn't run out (sensor node in a calibration off cycle).
  if (node.sleepUntil > now.getTime()) return false;
  return now.getTime() - node.lastPing.getTime() > silenceAllowanceMs(node);
}

/** A sensor declare's battery-board fields (docs/plans/ESP32C3_FIRMWARE.md):
 * `sleep` (seconds between wakes), `battery` (%), `battery_mv` (the cell in mV) and
 * `charger_fault` (the charger's STAT1 low). A declare without them is an always-on
 * node, so a board moved from battery to USB stops being kept long.
 *
 * Each value goes to `node_history` (a change only), so a cell's charge can be
 * followed over days. With sun or USB present BAT is the charger's voltage, not the
 * cell's: the readings that tell the cell's charge are the ones taken at night. */
export function applySleepDeclare(
  node: Node,
  body: { sleep?: unknown; battery?: unknown; battery_mv?: unknown; charger_fault?: unknown },
): boolean {
  const sleep = Number(body.sleep);
  node.sleepS = Number.isFinite(sleep) && sleep > 0 ? Math.min(sleep, 24 * 3600) : 0;
  const ts = new Date().toISOString();
  const keep = (channel: string, value: unknown) =>
    recordChange({ ts, node: node.id, zone: node.zone, channel, value, source: "device" });
  let reported = false;

  if (typeof body.charger_fault === "boolean") {
    node.chargerFault = body.charger_fault;
    keep("charger_fault", body.charger_fault);
    reported = true;
  }
  const mv = Number(body.battery_mv);
  if (body.battery_mv !== undefined && Number.isFinite(mv) && mv > 0) {
    node.batteryMv = Math.round(mv);
    keep("battery_mv", node.batteryMv);
    reported = true;
  }
  const battery = Number(body.battery);
  if (body.battery !== undefined && Number.isFinite(battery)) {
    node.battery = Math.max(0, Math.min(100, Math.round(battery)));
    keep("battery", node.battery);
    reported = true;
  }
  if (reported) node.batteryAt = Date.now();
  // A battery board sets its own wake interval from its cell (devices sensor-node
  // power.h): kept beside the cell, so a year shows what each spot could afford.
  if (reported && node.sleepS > 0) keep("sleep", node.sleepS);
  return reported;
}

/** A battery board's cell as the dashboard shows it; empty for a board without one. */
function batteryFields(node: Node) {
  return {
    ...(node.battery >= 0 ? { battery: node.battery } : {}),
    ...(node.batteryMv > 0 ? { batteryMv: node.batteryMv } : {}),
    ...(node.chargerFault !== null ? { chargerFault: node.chargerFault } : {}),
    ...(node.batteryAt > 0 ? { batteryAt: node.batteryAt } : {}),
  };
}

/** The live update a declare with a battery reading sends to the dashboard. */
export function batteryUpdate(node: Node) {
  return { id: node.id, ...batteryFields(node) };
}

const SENSOR_CATEGORIES = new Set<NodeCategory>(["motion", "presence", "temp/humidity"]);

/** A node is a "sensor" if it's a pure sensor category; everything else (incl. the
 * cooler, which also reports temps) is a "device" for the split device/sensor endpoints. */
export function isSensorNode(node: Node): boolean {
  // Hard-coded sensor categories, OR anything that introduced itself through
  // `/sensor-declare` (a custom-built sensor the hub has no category for).
  return SENSOR_CATEGORIES.has(node.category) || node.isSensor === true;
}

export const deviceNodes = () => nodes.filter((node) => !isSensorNode(node));
export const sensorNodes = () => nodes.filter(isSensorNode);

export function getNodes() {
  return nodes.map((node) => node.toClientData());
}

export function getDeviceNodes() {
  return deviceNodes().map((node) => node.toClientData());
}

export function getSensorNodes() {
  return sensorNodes().map(buildClientSensorData);
}

export function buildClientNodeData(node: Node) {
  return node.toClientData();
}

/** Sensor-shaped client payload. */
export function buildClientSensorData(node: Node) {
  // Defensive normalization at the client seam: a scalar boolean sensor always
  // ships a real boolean, so the dashboard's `value === true` never trips on a
  // numeric (0/1) — even before a server restart re-normalizes the node.
  const value =
    node.type === "boolean" && !isObjectBlobCategory(node.category)
      ? toBoolean(node.value)
      : node.value;
  return {
    id: node.id,
    type: node.type,
    name: node.name,
    value,
    sensorType: node.category,
    ip: node.ip,
    ...(node.zone ? { zone: node.zone } : {}),
    ...(node.unit ? { unit: node.unit } : {}),
    // A self-described sensor ships its declared channels so the dashboard can
    // render a reading it has no hard-coded chip for (kind/unit per channel).
    ...(node.channelAware && node.channels?.length ? { channels: node.channels } : {}),
    ...(node.category === "presence" ? { ledOnActive: node.ledOnActive } : {}),
    ...node.climateCalFields(),
    ...(node.sleepS > 0 ? { sleepS: node.sleepS } : {}),
    ...batteryFields(node),
  };
}

/** Merge incoming config (name/zone/ranges/etc.) into a node, by matching keys. */
export function mergeNodeData(node: Node, data: any): void {
  Object.keys(data).forEach((key) => {
    if (key in node) (node as any)[key] = data[key];
  });
}

/** Persist a node's current state to the unified store. */
export function persistNode(node: Node): void {
  NodesDB.set(node.id, node.toClientData());
}

/** Adopt a device's self-declared channel schema (marks it channel-aware). */
export function applyDeclaredChannels(node: Node, channels: any): void {
  if (Array.isArray(channels) && channels.length) {
    node.channelAware = true;
    node.channels = channels;
  }
}

/** Fold a {key,value} channel-reading array into the value blob. */
export function mergeChannelReadings(node: Node, channels: any[]): void {
  channels.forEach((channel) => {
    if (!channel || channel.key == null) return;
    if (node.value && typeof node.value === "object") {
      node.value[channel.key] = channel.value;
    } else {
      node.value = channel.value;
    }
  });
}

/** Merge a partial value object into a node's value blob (cooler telemetry).
 * Routes through `reconcileValueWrite` so object-blob categories merge (never drop
 * absent channels) and ranged settings (`target`) are clamped — the same integrity
 * guard the Node write paths use, applied to the device-telemetry route. */
export function mergeNodeValue(node: Node, value: any): void {
  node.value = reconcileValueWrite(node.category, node.value, value);
}

/**
 * Evap-cooler closed-loop controller. Reads the cooler's channels into a flat
 * snapshot and delegates the hysteresis to the pure `computeCoolerUpdates`
 * (automation/cooler-controller.ts); returns the fan/water updates, or null when
 * nothing should change. Stays hub-local control (works with the brain down).
 */
export function coolerControl(node: Node): { fan?: boolean; water?: boolean } | null {
  if (node.category !== "evap-cooler") return null;
  if (!node.canAutoTrigger()) return null;

  const value = node.value ?? {};
  const updates = computeCoolerUpdates({
    roomTemp: value["room-temp"],
    unitTemp: value["unit-temp"],
    target: value.target,
    fan: value.fan,
    water: value.water,
  });

  return Object.keys(updates).length ? updates : null;
}
