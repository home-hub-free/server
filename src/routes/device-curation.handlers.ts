import { Request, Response } from "express";
import { NodeBlinds } from "../classes/node-blinds.class";
import { reconcileValueWrite } from "../clients/channels";
import { findNode, buildClientNodeData, persistNode } from "../handlers/node.handler";
import { dashboardActor } from "./device-write.handlers";

export function configureBlinds(request: Request, response: Response) {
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

/** A whole number within a range, or undefined when what was sent is not a number. */
function clampedNumber(raw: unknown, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const number = Number(raw);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : undefined;
}

/** The part of a satellite's value a noise-mix request changes: only the fields that were sent and are valid. */
function noiseMixWrite(layers: unknown, level: unknown, timerMin: unknown) {
  const partial: { noiseLayers?: unknown[]; noiseLevel?: number; noiseTimerMin?: number } = {};
  if (Array.isArray(layers) && layers.every((layer: any) => layer && typeof layer.id === "string")) {
    partial.noiseLayers = layers;
  }
  const noiseLevel = clampedNumber(level, 0, 100);
  if (noiseLevel !== undefined) partial.noiseLevel = noiseLevel;
  const noiseTimerMin = clampedNumber(timerMin, 0, 720);
  if (noiseTimerMin !== undefined) partial.noiseTimerMin = noiseTimerMin;
  return partial;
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
export async function setNoiseMix(request: Request, response: Response) {
  const { id, layers, level, timerMin } = request.body ?? {};
  const node = findNode(id);
  if (!node || node.category !== "voice-satellite") return response.send(false);

  const partial = noiseMixWrite(layers, level, timerMin);

  const next = reconcileValueWrite(node.category, node.value, partial);
  // Same actor derivation /device-update uses — this route is dashboard-only
  // (requireAuth), so a resolved session is the only source of an actor.
  const actor = dashboardActor(request);

  try {
    const success = await node.notify(next, "dashboard", { actor });
    if (success) persistNode(node);
    response.send(buildClientNodeData(node));
  } catch {
    response.send(false);
  }
}
