import { randomUUID } from "crypto";
import { Node } from "../classes/node.class";
import type { EventMeta } from "../clients/ingestion.types";
import { nodes } from "../handlers/node.handler";
import { EffectsDB } from "../routes/effects-routes";
import { onceFires, triggerCovers } from "./dynamic-evaluate";
import type { SetAction } from "./effect.model";
import { onPresenceEdge } from "./presence-power";
import { computeSetActions } from "./run-effects";
import { channelValue } from "../clients/channels";
import { defaultActuate } from "../timers/scheduler";
import { log, EVENT_TYPES } from "../logger";

/**
 * Apply effect-driven set-actions: actuate each target node's channel tagged
 * `source:"automation"` (honest — it WAS caused by automation) and linked to the trigger
 * via `causedBy`. The reaction plane drops it on `source`; the observation plane keeps the
 * link for chain reconstruction. Shared by the sensor hook (below) and the time scheduler.
 */
export function applyEffectActions(
  actions: SetAction[],
  causedBy: NonNullable<EventMeta["causedBy"]>,
): void {
  actions.forEach((action) => {
    const target = nodes.find((node) => node.id === action.nodeId);
    if (target) target.setChannel(action.channel, action.value, "automation", false, causedBy);
  });
}

/**
 * Temporary rules: «apaga la luz de la cocina cuando no haya nadie». On the edge that
 * fulfils one, its write goes through the user-command write policy (a deferred voice request, like a
 * timer's deferred command — not `automation`), then the rule is stamped fired and switched off. Fired
 * even when the target is already at the value: the request is done either way.
 */
function fireTemporaryRules(nodeId: string, channel: string, value: boolean | number): void {
  const now = new Date();
  const read = (id: string, ch: string) => {
    const found = nodes.find((node) => node.id === id);
    return found ? channelValue(found.category, ch, found.value) : undefined;
  };
  for (const rule of EffectsDB.summaries()) {
    if (!rule.once) continue;
    const { fired, action } = onceFires(rule, { source: "sensor", nodeId, channel, value }, read, now);
    if (!fired) continue;
    if (!EffectsDB.markFired(rule.id, now.toISOString())) continue; // already used up
    if (action) {
      try {
        defaultActuate({ id: action.nodeId, value: action.value, channel: action.channel }, { id: `rule-${rule.id}` });
      } catch (error) {
        log(EVENT_TYPES.error, [`Temporary rule ${rule.id}: action on ${action.nodeId} failed: ${(error as Error)?.message ?? error}`]);
      }
    }
    log(EVENT_TYPES.info, [`Temporary rule ${rule.id} fired on ${nodeId}.${channel}=${value}${action ? "" : " (already at value)"}`]);
  }
}

/** A sensor channel changed: run the standing rules it triggers, then the temporary ones. */
function runEffects(node: Node, channel: string, value: boolean | number): void {
  // Satellite eco fast path: a presence/motion edge re-evaluates its zone's
  // occupancy (immediate wake push / arm the empty-grace timer). Not an effect
  // rule — it rides this hook because it fires on exactly the same sensor edges.
  onPresenceEdge(node);

  // Standing rules only — a temporary (`once`) rule is a person's deferred request, handled below.
  const effects = EffectsDB.getAll().filter((effect) => !effect.once);

  const actions = computeSetActions(
    effects,
    { nodeId: node.id, channel, value },
    (id) => {
      const target = nodes.find((candidate) => candidate.id === id);
      return target ? { category: target.category, value: target.value, manual: target.manual } : undefined;
    },
    new Date(),
  );

  // One correlation id per trigger OCCURRENCE — every actuation this trigger drives
  // carries the same id back to it, so memory/Discovery can reconstruct the exact
  // chain (docs/PATTERN_LIFECYCLE.md §D6).
  applyEffectActions(actions, { nodeId: node.id, channel, correlationId: randomUUID() });
  fireTemporaryRules(node.id, channel, value);
}

/** Temporary rules lapse unfired after their expiry and are deleted a day after firing/lapsing. */
function startTemporaryRuleSweep(): void {
  setInterval(() => {
    try {
      EffectsDB.sweepOnce(new Date());
    } catch (error) {
      log(EVENT_TYPES.error, [`temporary-rule sweep failed: ${(error as Error)?.message ?? error}`]);
    }
  }, 60_000).unref();
}

/**
 * Wire the Node automation hook (docs/EFFECTS_DYNAMIC.md). On any sensor channel change,
 * load the dynamic effect rules live (`trigger + arms`), evaluate them against current
 * node state + the clock, and apply each resulting set-action by actuating the target
 * node's channel.
 *
 * Lives outside node.handler.ts to avoid an import cycle (node.handler ↔
 * effects-routes). Called once at boot from index.ts.
 */
export function wireAutomations(): void {
  Node.automations = runEffects;
  startTemporaryRuleSweep();

  // Coverage predicate (§4): true when an enabled rule's TRIGGER matches a sensor edge.
  // Node uses it to stamp the trigger `coveredByEffect:true` WITHOUT altering its true
  // `source` (§D2) — so BOTH ends of the crystallized chain drop off the reaction plane
  // (trigger via the flag, actuation via `source:"automation"`) while the observation
  // plane keeps honest provenance. Coverage is trigger-MATCH, not actuation — a
  // motion→light rule covers the motion edge even when every arm is a no-op (light
  // already at value, so computeSetActions yields nothing). Reads the same live store.
  Node.isCovered = (node, channel, value) =>
    triggerCovers(EffectsDB.getAll(), {
      source: "sensor",
      nodeId: node.id,
      channel,
      value,
    });
}
