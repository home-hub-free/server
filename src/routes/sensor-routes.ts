import type { Node } from "../classes/node.class";
import { Express, Request, Response } from "express";
import axios from "axios";
import { io } from "../handlers/websockets.handler";
import {
  nodes,
  findNode,
  createNode,
  assignNodeIp,
  getSensorNodes,
  buildClientSensorData,
  mergeNodeData,
  persistNode,
  applyDeclaredChannels,
  applySleepDeclare,
  batteryUpdate,
} from "../handlers/node.handler";
import { requireAuth } from "../auth/middleware";
import { liveWakeWant } from "../power/wake-want.live";

// Active calibration polls, keyed by node id, so a re-trigger (or a 409 from a
// still-running pass) never spawns a second poller for the same sensor.
const calibrationPolls = new Set<string>();
const CAL_POLL_INTERVAL_MS = 2000;
// Must outlast the firmware's own CAL_MAX_MS (240s) or the UI reverts to the
// plain button while the device is still mid-pass.
const CAL_POLL_MAX_MS = 300_000;

/**
 * Poll a presence sensor's `GET /status` while it calibrates, relaying `cal_pct`
 * to the dashboard over the existing `sensor-update` channel (Object.assign'd
 * onto the sensor client-side, so the "Calibrate" button can show progress).
 * Detached + self-terminating: stops when the device clears `calibrating` (pass
 * saved, or it bailed) or when the safety cap hits.
 */
async function pollCalibrationProgress(id: string, ip: string): Promise<void> {
  if (calibrationPolls.has(id)) return;
  calibrationPolls.add(id);
  const startedAt = Date.now();
  try {
    // Flip the UI into calibrating state at once — the device just returned 202.
    io.emit("sensor-update", { id, calibrating: true, calPct: 0 });
    while (Date.now() - startedAt < CAL_POLL_MAX_MS) {
      await new Promise((resolve) => setTimeout(resolve, CAL_POLL_INTERVAL_MS));
      let status: any;
      try {
        status = (await axios.get(`http://${ip}/status`, { timeout: 3000 })).data;
      } catch {
        continue; // transient — the radar pass keeps the device busy
      }
      const calibrating = status?.calibrating === true;
      const calPct = Number(status?.cal_pct ?? 0);
      io.emit("sensor-update", { id, calibrating, calPct });
      if (!calibrating) return; // finished (saved) or bailed — final event already sent
    }
    // Safety cap reached without the device clearing the flag — clear the UI.
    io.emit("sensor-update", { id, calibrating: false, calPct: 0 });
  } finally {
    calibrationPolls.delete(id);
  }
}

function listSensors(request: Request, response: Response) {
  response.send(getSensorNodes());
}

// A sensor connected / is pinging (every ~10s).
/** A sensor the hub has not seen before: created, classified, stored and announced to the dashboard. */
function registerSensor(request: Request): Node {
  const { id, name, channels, unit } = request.body;
  // The firmware never sends its IP in the body — capture it from the
  // connection like /device-declare does. assignNodeIp normalizes the
  // IPv6-mapped form (::ffff:192.168.x.x) and logs IP changes. The IP is
  // what makes the dashboard's presence-sensor "Calibrate" button render,
  // so normalize it before emitting the declare payload.
  const node = createNode(id, name, request.ip);
  // Declared on the sensor route → classified as a sensor whatever its
  // category, so a custom probe lands in /get-sensors (not as a dead device).
  node.isSensor = true;
  applyDeclaredChannels(node, channels);
  applySleepDeclare(node, request.body);
  if (typeof unit === "string" && unit && !node.unit) node.unit = unit;
  nodes.push(node);
  assignNodeIp(id, request.ip);
  persistNode(node);
  io.emit("sensor-declare", buildClientSensorData(node));
  return node;
}

/** A known sensor pinging again: its heartbeat, its channels, its cell and its address brought up to date. */
function refreshSensor(node: Node, request: Request): void {
  const { id, channels, unit } = request.body;
  node.lastPing = new Date();
  if (!node.isSensor) {
    node.isSensor = true;
    persistNode(node);
  }
  applyDeclaredChannels(node, channels);
  // A battery board reports its cell on every wake: the dashboard's card and
  // sheet show it live, not only after a reload.
  if (applySleepDeclare(node, request.body)) io.emit("sensor-update", batteryUpdate(node));
  if (typeof unit === "string" && unit && !node.unit) node.unit = unit;
  assignNodeIp(id, request.ip);
}

/** Until when a node that said it is going silent is kept. A node about to go silent (battery node between
 *  wakes, sensor node in a calibration off cycle) says for how long: keep it 1.5x that before the offline
 *  sweep drops it. A declare without it means it is awake again. */
function sleepUntil(sleep: unknown): number {
  const sleepSeconds = Number(sleep);
  return Number.isFinite(sleepSeconds) && sleepSeconds > 0 ? Date.now() + sleepSeconds * 1500 : 0;
}

/** What the hub answers a declare with. Mirror /device-declare: return the hub-owned config the device
 *  ADOPTS at runtime — the zone, and for presence sensors the activity-LED flag (dashboard Settings is the
 *  truth; one firmware artifact serves the whole fleet). Old firmware ignored the previous `true` body, so
 *  the shape change is compatible. */
function sensorDeclareReply(node: Node) {
  return {
    ok: true,
    zone: node.zone || null,
    ...(node.category === "presence" ? { ledOnActive: node.ledOnActive !== false } : {}),
    // "Placed here" (dashboard): a new value (re)starts the sensor node's
    // on-site temperature calibration. Absent until first pressed.
    ...(node.category === "temp/humidity" && node.placedAt ? { placedAt: node.placedAt } : {}),
    // A battery board: how often the hub wants its readings (power/wake-want.ts); the
    // board wakes at that or at what its cell affords, whichever is longer.
    ...(node.batteryMv > 0 ? { wakeWant: liveWakeWant(node).s } : {}),
  };
}

function declareSensor(request: Request, response: Response) {
  const { id, value, sleep } = request.body;
  let node = findNode(id);
  if (node) refreshSensor(node, request);
  else node = registerSensor(request);
  // Heartbeat reconvergence: when the declare carries the device's current
  // value (latched state), re-apply it so a missed `/sensor-update` edge heals
  // within one heartbeat. No-op when already in sync. Inert for firmware that
  // doesn't yet include `value` in its declare body.
  if (value !== undefined) node.reconcile(value);
  node.sleepUntil = sleepUntil(sleep);
  response.send(sensorDeclareReply(node));
}

// A sensor reported a new value.
function reportSensor(request: Request, response: Response) {
  const { id, value, acc, cal } = request.body;
  const node = findNode(id);
  if (node && value !== undefined) {
    // A sensor node's climate reading carries its ± and calibration state;
    // adopted before report() so the sensor-update emit includes them.
    if (acc !== undefined || cal !== undefined) node.setClimateCal(acc, cal);
    node.report(value);
    response.send(true);
  } else {
    response.send(false);
  }
}

// Save sensor config (name, zone, etc.) — lives in the DB.
function saveSensorConfig(request: Request, response: Response) {
  const node = findNode(request.body.id);
  if (!node || !request.body.data) return response.send(false);

  mergeNodeData(node, request.body.data);
  persistNode(node);
  io.emit("sensor-update", buildClientSensorData(node));
  response.send(true);
}

// Trigger calibration mode on a presence sensor.
async function calibrateSensor(request: Request, response: Response) {
  const node = findNode(request.body.id);
  if (!node || !node.ip) {
    return response.status(400).send({ error: "Sensor not found or IP unknown" });
  }
  try {
    // Firmware: POST /calibrate (non-blocking; 202 "started", 409 if a pass
    // is already running). Defaults trigger/hold/micro=3.0 on the device.
    const deviceRes = await axios.post(`http://${node.ip}/calibrate`, {}, { timeout: 10_000 });
    // Relay live progress to the dashboard until the pass completes (detached).
    void pollCalibrationProgress(node.id, node.ip);
    response.send(deviceRes.data ?? { ok: true });
  } catch (err) {
    // A 409 (already calibrating) surfaces here as a response error.
    if (err.response) {
      return response.status(err.response.status).send(err.response.data);
    }
    // Weak-RSSI units can swallow the POST's *response* while the request
    // itself landed and started the pass (seen live: RSSI −85, 5s timeout,
    // yet the device calibrated to 100%). Before failing the UI, probe
    // /status once — if the pass is running, report started + poll progress.
    try {
      const status = (await axios.get(`http://${node.ip}/status`, { timeout: 5000 })).data;
      if (status?.calibrating === true) {
        void pollCalibrationProgress(node.id, node.ip);
        return response.send({ ok: true, status: "started" });
      }
    } catch {
      // Fall through to the original error.
    }
    console.error(`Failed to calibrate sensor ${request.body.id} at ${node.ip}:`, err.message);
    response.status(500).send({ error: "Failed to reach device" });
  }
}

// "Placed here": the climate sensor is now at its permanent spot. Stamps
// placedAt (epoch s), which the sensor node adopts from its next declare
// response (within ~10 s) and restarts its self-heating calibration there.
// Pressing it again after a move restarts it again.
function markSensorPlaced(request: Request, response: Response) {
  const node = findNode(request.body.id);
  if (!node || node.category !== "temp/humidity") {
    return response.status(400).send({ error: "Not a temperature sensor" });
  }
  // Strictly increasing, even for two presses within the same second.
  node.placedAt = Math.max(Math.floor(Date.now() / 1000), node.placedAt + 1);
  node.cal = { ...(node.cal ?? {}), state: "waiting", n: 0, placed_at: node.placedAt };
  persistNode(node);
  io.emit("sensor-update", buildClientSensorData(node));
  response.send({ ok: true, placedAt: node.placedAt });
}

// Toggle a presence sensor's radar debug (engineering) mode. The device
// streams per-gate energies while it's on and auto-reverts to normal mode
// after `secs` (firmware-capped), so a dropped dashboard can't strand it.
async function setSensorDebug(request: Request, response: Response) {
  const { id, on, secs } = request.body;
  const node = findNode(id);
  if (!node || !node.ip) {
    return response.status(400).send({ error: "Sensor not found or IP unknown" });
  }
  try {
    const qs = on === false ? "off=1" : `secs=${Number(secs) || 60}`;
    const deviceRes = await axios.post(`http://${node.ip}/debug-bins?${qs}`, {}, { timeout: 10_000 });
    response.send(deviceRes.data ?? { ok: true });
  } catch (err) {
    if (err.response) {
      return response.status(err.response.status).send(err.response.data);
    }
    response.status(500).send({ error: "Failed to reach device" });
  }
}

// Live per-gate radar energies for the dashboard's debug view. Plain proxy —
// the dashboard polls this while the detail overlay's live view is open.
async function readSensorBins(request: Request, response: Response) {
  const node = findNode(String(request.query.id || ""));
  if (!node || !node.ip) {
    return response.status(400).send({ error: "Sensor not found or IP unknown" });
  }
  try {
    const deviceRes = await axios.get(`http://${node.ip}/bins`, { timeout: 4000 });
    response.send(deviceRes.data);
  } catch {
    response.status(504).send({ error: "Device did not answer" });
  }
}

export function initSensorRoutes(app: Express) {
  app.get("/get-sensors", listSensors);
  app.post("/sensor-declare", declareSensor);
  app.post("/sensor-update", reportSensor);
  app.post("/sensors-data-set", requireAuth, saveSensorConfig);
  app.post("/sensor-calibrate", requireAuth, calibrateSensor);
  app.post("/sensor-placed", requireAuth, markSensorPlaced);
  app.post("/sensor-debug", requireAuth, setSensorDebug);
  app.get("/sensor-bins", readSensorBins);
}
