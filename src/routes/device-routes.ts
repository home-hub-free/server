import { Express, Request, Response } from "express";
import { PRECISION_CATEGORIES, deviceSelfReportMeta } from "../classes/node.types";
import { captureStreamDeclare } from "../classes/node-address";
import {
  nodes,
  findNode,
  createNode,
  assignNodeIp,
  getDeviceNodes,
  buildClientNodeData,
  NodesDB,
  mergeNodeData,
  mergeNodeValue,
  mergeChannelReadings,
  applyDeclaredChannels,
  coolerControl,
  persistNode,
} from "../handlers/node.handler";
import { io } from "../handlers/websockets.handler";
import { emitDeviceDeclare, emitDeviceState } from "../clients/ingestion";
import { requireAuth, requireActor } from "../auth/middleware";
import { updateDevice, updateDeviceGroup, setDeviceManual } from "./device-write.handlers";
import { configureBlinds, setNoiseMix } from "./device-curation.handlers";
import { capturePrinterDeclare, notePrinterReport } from "./printer-routes";

function listDevices(request: Request, response: Response) {
  response.send(getDeviceNodes());
}

function listDeviceActions(request: Request, response: Response) {
  const stored = NodesDB.get(request.body.id);
  return response.send(stored?.actions ?? []);
}

// A device just connected to the network and is trying to declare/ping the server
function declareDevice(request: Request, response: Response) {
  let { id, name, firstPing, channels, stream, fw_version } = request.body;

  let node = findNode(id);
  if (!node) {
    node = createNode(id, name, request.ip);
    nodes.push(node);
    io.emit("device-declare", buildClientNodeData(node));
    emitDeviceDeclare(node.toClientData());
  } else {
    node.lastPing = new Date();
  }

  // Camera (and any future device) declares its stream-capability block + firmware
  // version (CAMERA_VISION_PLAN §3.3). Stored verbatim and refreshed on every
  // declare heartbeat — the roster carries it so the box-side vision-service can
  // build the stream URL. The hub never opens the stream itself.
  captureStreamDeclare(node, { stream, fw_version });
  // A printer node also says which port its API listens on (printer-routes.ts).
  capturePrinterDeclare(node, request.body);

  // Adopt self-described channels (or keep the synthesized schema).
  applyDeclaredChannels(node, channels);
  assignNodeIp(id, request.ip);

  // Re-push stored value on a fresh boot, except for precision (value-owning) devices.
  const isFirstPing = firstPing === "true";
  if (isFirstPing && !PRECISION_CATEGORIES.includes(node.category)) {
    node.notify(node.value);
  }

  // Return the hub-assigned zone so the device can ADOPT it at runtime. One
  // firmware artifact ships to the whole fleet (compile-time SAT_ZONE made every
  // voice-satellite claim the same room — replies then routed to the wrong
  // speaker); the dashboard-set zone is the truth and propagates within one
  // declare heartbeat. Firmware that does not read the body (HomeHubDevice::post
  // only checks the status code) is unaffected.
  response.send({ ok: true, zone: node.zone || null });
}

// Save device config (name, ranges, zone, etc.) — lives in the DB.
function saveDeviceConfig(request: Request, response: Response) {
  const node = findNode(request.body.id);
  if (!node || !request.body.data) return response.send(false);

  mergeNodeData(node, request.body.data);
  const clientData = buildClientNodeData(node);
  persistNode(node);
  io.emit("device-update", clientData);
  emitDeviceDeclare(node.toClientData()); // registry info may have changed
  response.send(true);
}

// Device reports its own readings (e.g. cooler temps); may self-automate.
function reportDeviceValue(request: Request, response: Response) {
  const { id, value, channels } = request.body;
  const node = findNode(id);
  if (!node) return response.send(false);

  const before = node.value;
  if (Array.isArray(channels)) {
    mergeChannelReadings(node, channels);
  } else {
    mergeNodeValue(node, value);
  }
  // A printer's report may be news worth announcing (print finished / failed).
  notePrinterReport(node, before);

  // Cooler closed-loop: apply any fan/water change the new temps warrant.
  const updates = coolerControl(node);
  if (updates) {
    mergeNodeValue(node, updates);
    node.autoTrigger(node.value);
  }

  const clientData = buildClientNodeData(node);
  persistNode(node);
  io.emit("device-update", clientData);
  // A closed-loop device (the evap-cooler) governs its own value, so its self-report is
  // part of a chain the reaction plane stays blind to: stamp it `coveredByEffect` so the
  // wake path drops it (true source stays "device" → memory still mines the temps). See
  // deviceSelfReportMeta / CLOSED_LOOP_CATEGORIES.
  emitDeviceState(node.toClientData(), "device", deviceSelfReportMeta(node.category));
  response.send(true);
}

export function initDeviceRoutes(app: Express) {
  app.get("/get-devices", listDevices);
  app.post("/device-get-actions", listDeviceActions);
  app.post("/device-declare", declareDevice);
  app.post("/device-update", requireActor, updateDevice);
  app.post("/device-update-group", requireActor, updateDeviceGroup);
  app.post("/device-manual", requireActor, setDeviceManual);
  app.post("/device-blinds-configure", requireAuth, configureBlinds);
  app.post("/device-noise-mix", requireAuth, setNoiseMix);
  app.post("/devices-data-set", requireAuth, saveDeviceConfig);
  app.post("/device-value-set", reportDeviceValue);
}
