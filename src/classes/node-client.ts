/** What a node shows the dashboard, and the climate calibration fields a sensor node reports. */
import type { Node } from "./node.class";
import type { ClimateCal } from "./node.types";

/** Adopt the ± and calibration state a sensor node sends with a climate reading
 * (`acc`, `cal` on /sensor-update). Absent fields leave what the node has. */
export function adoptClimateCal(node: Node, acc: unknown, cal: unknown): void {
  if (typeof acc === "number" && Number.isFinite(acc)) node.climateAcc = acc;
  if (cal && typeof cal === "object") {
    const calibration = { ...(cal as ClimateCal) };
    const backS = Number((cal as any).back_s);
    if (Number.isFinite(backS) && backS > 0) calibration.backAt = Date.now() + backS * 1000;
    delete (calibration as any).back_s;
    node.cal = calibration;
  }
}

/** The climate ± / calibration fields for client payloads (empty for other sensors). */
export function climateCalFields(node: Node) {
  if (node.category !== "temp/humidity") return {};
  return {
    ...(node.climateAcc !== null ? { acc: node.climateAcc } : {}),
    ...(node.cal ? { cal: node.cal } : {}),
    ...(node.placedAt ? { placedAt: node.placedAt } : {}),
  };
}

/** What a battery board last declared about its cell; nothing for a board that never did. */
function batteryFields(node: Node) {
  return {
    ...(node.sleepS > 0 ? { sleepS: node.sleepS } : {}),
    ...(node.battery >= 0 ? { battery: node.battery } : {}),
    ...(node.chargerFault !== null ? { chargerFault: node.chargerFault } : {}),
    ...(node.batteryMv > 0 ? { batteryMv: node.batteryMv } : {}),
    ...(node.batteryAt > 0 ? { batteryAt: node.batteryAt } : {}),
  };
}

/** device-update payload for the dashboard. */
export function clientData(node: Node) {
  return {
    id: node.id,
    name: node.name,
    value: node.value,
    type: node.type,
    deviceCategory: node.category,
    manual: node.manual,
    operationalRanges: node.operationalRanges,
    ...(node.zone ? { zone: node.zone } : {}),
    ...(node.unit ? { unit: node.unit } : {}),
    ...(node.category === "presence" ? { ledOnActive: node.ledOnActive } : {}),
    ...(node.category === "temp/humidity" && node.placedAt ? { placedAt: node.placedAt } : {}),
    ...(node.channels?.length ? { channels: node.channels } : {}),
    ...(node.isSensor ? { isSensor: true } : {}),
    ...(node.stream ? { stream: node.stream } : {}),
    // Camera roster carries the device ip so the box-side vision-service can build
    // the MJPEG pull URL (`http://<ip>:<port><path>`). Contract: vision-service/
    // FIRMWARE_CONTRACT.md §roster + hub_client.Camera.stream_url. Scoped so other
    // categories keep their ip-free client shape; `voice-satellite` also
    // carries it — the Node-RED satellite_audio delivery POSTs TTS clips to
    // `http://<ip>/play` for the target zone (docs/VOICE_SATELLITE.md §4).
    ...((node.category === "camera" || node.category === "voice-satellite") && node.ip ? { ip: node.ip } : {}),
    ...(node.fwVersion ? { fwVersion: node.fwVersion } : {}),
    ...batteryFields(node),
    channelAware: node.channelAware ?? false,
  };
}
