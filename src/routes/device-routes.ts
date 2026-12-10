import { Express, Request, Response } from "express";
import { PRECISION_CATEGORIES, NodeCategory, deviceSelfReportMeta } from "../classes/node.class";
import { reconcileValueWrite } from "../clients/channels";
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
import { emitDeviceDeclare, emitDeviceState, EventMeta } from "../clients/ingestion";
import { NodeBlinds, captureStreamDeclare } from "../classes/node.class";
import { requireAuth, requireActor } from "../auth/middleware";
import { log, EVENT_TYPES } from "../logger";
import { decideWritePolicy } from "./device-write-policy";
import { capturePrinterDeclare, notePrinterReport } from "./printer-routes";

// Categories a blanket "apaga todas las luces" / "apaga todo en la sala" may sweep. Deliberately the
// switchable + dimmable + positional actuators only: the cooler is excluded (it has its own
// set_cooler + a temperature closed loop a flat on/off write would fight), and camera/sensors aren't
// actuatable. The reader scopes a group call by zone and/or category; both omitted = every device here.
const GROUP_CATEGORIES = new Set<NodeCategory>(["light", "door", "dimmable-light", "blinds"]);

/** Map a group request value (a plain on/off, or a 0–100 level) onto what THIS category expects:
 *  a boolean for light/door, a clamped 0–100 number for dimmable-light/blinds. So one "apágalo todo"
 *  (false) turns booleans off AND drives dimmables/blinds to 0; one "ponlo al 40" lights a plain bulb
 *  (40 > 0 → on) and sets a dimmable to 40. */
function coerceGroupValue(category: NodeCategory, value: boolean | number): boolean | number {
  if (category === "light" || category === "door") {
    return typeof value === "boolean" ? value : value > 0;
  }
  const level = typeof value === "boolean" ? (value ? 100 : 0) : value;
  return Math.max(0, Math.min(100, Math.round(level)));
}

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

// The dashboard or the reader controls a device. Requires a logged-in user so
// the action can be attributed (the ESP fleet never hits this route).
function updateDevice(request: Request, response: Response) {
  const node = findNode(request.body.id);
  if (!node) return response.send(false);

  const source =
    request.body.source === "llm" || request.body.source === "voice"
      ? request.body.source
      : "dashboard";

  // Attribute a dashboard write to the signed-in member so memory/LLM records
  // *who* acted. Reader (llm/voice) writes carry their own provenance via source.
  const actor: EventMeta["actor"] =
    source === "dashboard" && request.user
      ? { id: request.user.id, name: request.user.displayName }
      : undefined;

  // Accept either a whole-value write or a channel-addressed one.
  const channelKey = request.body.channel;
  const channelRole =
    channelKey != null ? (node.channels ?? []).find((channel) => channel.key === channelKey)?.role : undefined;

  // Decide lock semantics from "is a human behind this write?" (see decideWritePolicy):
  // a dashboard/user-command write bypasses + latches `manual`; an agent-initiative write
  // respects the lock. A `setting`-role channel (cooler `target`) is a setpoint — never gated,
  // never latched (latching would freeze the closed loop that tracks the new target).
  const { skip, latch } = decideWritePolicy({
    source,
    onBehalfOf: request.body.onBehalfOf,
    nodeManual: node.manual,
    channelRole,
  });

  // Manual lock held + no human behind this write (the house's own initiative, or an un-flagged caller):
  // drop the actuation so the user's override wins, and log it. 409 makes "did not actuate"
  // unambiguous so the caller can never read a normal node payload back as success.
  if (skip) {
    log(EVENT_TYPES.info, [`Skipped ${source} actuation of ${node.name} — manual lock held (agent initiative)`]);
    return response.status(409).send({ skipped: "manual-locked", id: node.id, name: node.name, manual: true });
  }

  const write =
    channelKey != null
      ? node.setChannel(channelKey, request.body.value, source, latch, undefined, actor)
      : node.manualTrigger(request.body.value, source, actor, latch);

  write
    .then((success) => {
      const clientData = buildClientNodeData(node);
      if (success) persistNode(node);
      response.send(clientData);
    })
    .catch(() => response.send(false));
}

// Actuate MANY devices in one shot: "apaga todas las luces", "apaga todo en la sala", "cierra todo".
// Resolves the switchable devices matching the optional zone and/or category filters and applies a
// per-category-coerced value to each. Same actor/source contract as /device-update (requireActor):
// an llm/voice source actuates without latching `manual`; a dashboard write is attributed + latches.
function updateDeviceGroup(request: Request, response: Response) {
  const { value, zone, category, source: rawSource, onBehalfOf } = request.body ?? {};
  if (value === undefined || value === null) {
    return response.status(400).send({ ok: false, error: "value required" });
  }
  if (category != null && !GROUP_CATEGORIES.has(category)) {
    return response.status(400).send({ ok: false, error: `category must be one of ${[...GROUP_CATEGORIES].join(", ")}` });
  }

  const source =
    rawSource === "llm" || rawSource === "voice" ? rawSource : "dashboard";
  const actor: EventMeta["actor"] =
    source === "dashboard" && request.user
      ? { id: request.user.id, name: request.user.displayName }
      : undefined;

  const zoneFilter = typeof zone === "string" && zone.trim() ? zone.trim().toLowerCase() : undefined;
  const targets = nodes.filter(
    (node) =>
      GROUP_CATEGORIES.has(node.category) &&
      (!category || node.category === category) &&
      (!zoneFilter || (node.zone || "").toLowerCase() === zoneFilter),
  );

  Promise.all(
    targets.map((node) => {
      const base = { id: node.id, name: node.name, zone: node.zone || undefined, category: node.category };
      // Per-node lock semantics (same policy as /device-update): an agent-initiative sweep
      // skips manually-locked devices instead of stomping them; a dashboard/user-command sweep
      // bypasses + latches. Skips are reported (ok:false + skipped) so the reader doesn't claim them.
      const { skip, latch } = decideWritePolicy({ source, onBehalfOf, nodeManual: node.manual });
      if (skip) {
        log(EVENT_TYPES.info, [`Group: skipped ${source} actuation of ${node.name} — manual lock held`]);
        return Promise.resolve({ ...base, ok: false, skipped: "manual-locked" as const });
      }
      return node
        .manualTrigger(coerceGroupValue(node.category, value), source, actor, latch)
        .then((ok) => {
          if (ok) persistNode(node);
          return { ...base, ok };
        })
        .catch(() => ({ ...base, ok: false }));
    }),
  ).then((devices) => {
    response.send({
      ok: true,
      matched: targets.length,
      applied: devices.filter((device) => device.ok).length,
      skipped: devices.filter((device: any) => device.skipped).length,
      devices,
    });
  });
}

// Set / clear a device's `manual` lock explicitly — the reader's (and dashboard's) "go manual /
// back to automatic" control. requireActor: same trusted-caller contract as /device-update. This
// is the graceful counterpart to the lock-respecting skip: the reader can take a device off manual
// (then actuate) or hand it back, instead of silently stomping — or being silently blocked by — a
// user override. Persisted (survives restart) and broadcast so the dashboard reflects the change.
function setDeviceManual(request: Request, response: Response) {
  const node = findNode(request.body.id);
  if (!node) return response.send(false);

  const on = request.body.manual === true || request.body.manual === "true";
  if (node.setManual(on)) {
    persistNode(node);
    io.emit("device-update", buildClientNodeData(node));
    log(EVENT_TYPES.info, [`${node.name} manual lock ${on ? "engaged" : "released"}`]);
  }
  response.send(buildClientNodeData(node));
}

function configureBlinds(request: Request, response: Response) {
  const { id, action } = request.body;
  const node = findNode(id);
  if (!(node instanceof NodeBlinds)) return response.send(false);

  switch (action) {
    case "spin":
      node.spin();
      break;
    case "switch-direction":
      node.switchDirection();
      break;
    case "home-position":
      node.setHomeValue();
      break;
    case "set-limit":
      node.setLimitValue();
      break;
  }
  response.send(true);
}

// Curate a voice-satellite's sleep-sound layer mix (docs/plans/SATELLITE_SLEEP_
// SOUNDS.md) — the R3 sibling of /device-blinds-configure: device CURATION, not
// actuation. Deliberately off the channel bus (the mix isn't a ChannelSpec — see
// channelSchema's `noise` comment), so this must never latch the `manual` lock
// (a slider drag would freeze the node's own noise automations) and must never
// touch `volume` (which would misfire the spoken volume-announce, locked
// decision 5) — routing the write through node.notify() directly, bypassing
// manualTrigger/setChannel entirely, is what keeps both guarantees.
// Body: { id, layers?: {id,on,level}[], level?: 0-100, timerMin?: 0-720 }.
async function setNoiseMix(request: Request, response: Response) {
  const { id, layers, level, timerMin } = request.body ?? {};
  const node = findNode(id);
  if (!node || node.category !== "voice-satellite") return response.send(false);

  const partial: { noiseLayers?: unknown[]; noiseLevel?: number; noiseTimerMin?: number } = {};
  if (Array.isArray(layers) && layers.every((layer: any) => layer && typeof layer.id === "string")) {
    partial.noiseLayers = layers;
  }
  if (level !== undefined) {
    const number = Number(level);
    if (Number.isFinite(number)) partial.noiseLevel = Math.min(100, Math.max(0, Math.round(number)));
  }
  if (timerMin !== undefined) {
    const number = Number(timerMin);
    if (Number.isFinite(number)) partial.noiseTimerMin = Math.min(720, Math.max(0, Math.round(number)));
  }

  const next = reconcileValueWrite(node.category, node.value, partial);
  // Same actor derivation /device-update uses — this route is dashboard-only
  // (requireAuth), so a resolved session is the only source of an actor.
  const actor: EventMeta["actor"] = request.user
    ? { id: request.user.id, name: request.user.displayName }
    : undefined;

  try {
    const success = await node.notify(next, "dashboard", { actor });
    if (success) persistNode(node);
    response.send(buildClientNodeData(node));
  } catch {
    response.send(false);
  }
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
