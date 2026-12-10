import { Request, Response } from "express";
import { Node } from "../classes/node.class";
import { NodeCategory } from "../classes/node.types";
import { nodes, findNode, buildClientNodeData, persistNode } from "../handlers/node.handler";
import { io } from "../handlers/websockets.handler";
import { EventMeta } from "../clients/ingestion.types";
import { log, EVENT_TYPES } from "../logger";
import { decideWritePolicy } from "./device-write-policy";

type WriteSource = "llm" | "voice" | "dashboard";
type Actor = EventMeta["actor"];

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

/** Who a write says it comes from: the house's own (`llm`, `voice`) or, by default, the dashboard. */
function writeSource(raw: unknown): WriteSource {
  return raw === "llm" || raw === "voice" ? raw : "dashboard";
}

/** Attribute a dashboard write to the signed-in member so memory/LLM records *who* acted.
 *  Reader (llm/voice) writes carry their own provenance via source. */
export function dashboardActor(request: Request, source: WriteSource = "dashboard"): Actor {
  return source === "dashboard" && request.user
    ? { id: request.user.id, name: request.user.displayName }
    : undefined;
}

/** Answers a write with the node as it stands once the device took it or not, stored when it did. */
function answerWrite(write: Promise<boolean>, node: Node, response: Response): void {
  write
    .then((success) => {
      const clientData = buildClientNodeData(node);
      if (success) persistNode(node);
      response.send(clientData);
    })
    .catch(() => response.send(false));
}

// The dashboard or the reader controls a device. Requires a logged-in user so
// the action can be attributed (the ESP fleet never hits this route).
export function updateDevice(request: Request, response: Response) {
  const node = findNode(request.body.id);
  if (!node) return response.send(false);

  const source = writeSource(request.body.source);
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

  const actor = dashboardActor(request, source);
  const write =
    channelKey != null
      ? node.setChannel(channelKey, request.body.value, source, latch, undefined, actor)
      : node.manualTrigger(request.body.value, source, actor, latch);
  answerWrite(write, node, response);
}

/** The switchable devices a group write reaches: every one, or those of a zone and/or a category. */
function groupTargets(zone: unknown, category: NodeCategory | undefined): Node[] {
  const zoneFilter = typeof zone === "string" && zone.trim() ? zone.trim().toLowerCase() : undefined;
  return nodes.filter(
    (node) =>
      GROUP_CATEGORIES.has(node.category) &&
      (!category || node.category === category) &&
      (!zoneFilter || (node.zone || "").toLowerCase() === zoneFilter),
  );
}

/** One device's part of a group write. Per-node lock semantics (same policy as /device-update): an
 *  agent-initiative sweep skips manually-locked devices instead of stomping them; a dashboard/user-command
 *  sweep bypasses + latches. Skips are reported (ok:false + skipped) so the reader doesn't claim them. */
function writeGroupMember(node: Node, value: boolean | number, source: WriteSource, onBehalfOf: "user" | "agent" | undefined, actor: Actor) {
  const base = { id: node.id, name: node.name, zone: node.zone || undefined, category: node.category };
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
}

// Actuate MANY devices in one shot: "apaga todas las luces", "apaga todo en la sala", "cierra todo".
// Resolves the switchable devices matching the optional zone and/or category filters and applies a
// per-category-coerced value to each. Same actor/source contract as /device-update (requireActor):
// an llm/voice source actuates without latching `manual`; a dashboard write is attributed + latches.
export function updateDeviceGroup(request: Request, response: Response) {
  const { value, zone, category, source: rawSource, onBehalfOf } = request.body ?? {};
  if (value === undefined || value === null) {
    return response.status(400).send({ ok: false, error: "value required" });
  }
  if (category != null && !GROUP_CATEGORIES.has(category)) {
    return response.status(400).send({ ok: false, error: `category must be one of ${[...GROUP_CATEGORIES].join(", ")}` });
  }

  const source = writeSource(rawSource);
  const actor = dashboardActor(request, source);
  const targets = groupTargets(zone, category);

  Promise.all(targets.map((node) => writeGroupMember(node, value, source, onBehalfOf, actor))).then((devices) => {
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
export function setDeviceManual(request: Request, response: Response) {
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
