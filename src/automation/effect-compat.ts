import type { Arm, Condition, Effect, Op, Trigger } from "./effect.model";
import type { NormalizedEffect } from "../db/effects-normalize";

/**
 * Flat ↔ dynamic effect adapters (docs/EFFECTS_DYNAMIC.md).
 *
 * The runtime + storage are `Effect`-native (trigger + arms). The flat
 * `NormalizedEffect` (`when → set`) is the **boundary DTO** the dashboard speaks.
 *
 * These converters are the seam. They are exact inverses for every rule the flat shape
 * can express, so the flat HTTP surface round-trips losslessly.
 */

/**
 * Flat → dynamic. A flat sensor rule's `when` is BOTH the trigger and a value guard, so
 * it becomes: trigger = the (node, channel) edge; a single arm whose `when` carries the
 * op/value as a `sensor` condition (re-checked against live state at fire time — exactly
 * the flat semantics: wake on the channel change, act only if the comparison holds). A
 * flat time rule becomes a time trigger with one unconditional arm.
 */
export function flatToEffect(flat: NormalizedEffect): Effect {
  if (flat.when.source === "time") {
    return {
      trigger: { source: "time", at: flat.when.at },
      arms: [{ when: [], set: flat.set }],
      enabled: flat.enabled !== false,
    };
  }
  return {
    trigger: { source: "sensor", nodeId: flat.when.nodeId, channel: flat.when.channel },
    arms: [
      {
        when: [
          {
            kind: "sensor",
            nodeId: flat.when.nodeId,
            channel: flat.when.channel,
            op: flat.when.op,
            value: flat.when.value,
          },
        ],
        set: flat.set,
      },
    ],
    enabled: flat.enabled !== false,
  };
}

/**
 * Dynamic → flat. Only a SINGLE-arm rule is representable in the flat shape; a multi-arm
 * (context-conditioned) rule has no flat equivalent and returns null — the boundary skips
 * it.
 *
 * For a sensor trigger, the flat `when` is reconstructed from the arm's sensor condition
 * on the trigger channel (the inverse of `flatToEffect`); absent one, it defaults to a
 * boolean `eq true` guard (a bare trigger). For a time trigger, the arm's guards are
 * dropped (flat time rules carry none).
 */
export function effectToFlat(effect: Effect): NormalizedEffect | null {
  if (effect.arms.length !== 1) return null;
  const arm = effect.arms[0];

  const trigger = effect.trigger;
  if (trigger.source === "time") {
    return { when: { source: "time", at: trigger.at }, set: arm.set, enabled: effect.enabled !== false };
  }

  const guard = arm.when.find(
    (condition): condition is Extract<Condition, { kind: "sensor" }> =>
      condition.kind === "sensor" &&
      condition.nodeId === trigger.nodeId &&
      condition.channel === trigger.channel,
  );
  return {
    when: {
      source: "sensor",
      nodeId: trigger.nodeId,
      channel: trigger.channel,
      op: guard ? guard.op : "eq",
      value: guard ? guard.value : true,
    },
    set: arm.set,
    enabled: effect.enabled !== false,
  };
}

/** Convert a full flat list to dynamic effects. */
export function flatListToEffects(list: NormalizedEffect[]): Effect[] {
  return (list || []).map(flatToEffect);
}

/** Convert a full dynamic list to flat, dropping rules with no flat equivalent. */
export function effectsToFlatList(effects: Effect[]): NormalizedEffect[] {
  const out: NormalizedEffect[] = [];
  for (const effect of effects) {
    const flat = effectToFlat(effect);
    if (flat) out.push(flat);
  }
  return out;
}

/**
 * Parse a wire-shaped dynamic effect (`{ trigger, arms, enabled? }`) into a typed `Effect`
 * (native ingest). Tolerant of form-encoded values (strings) via
 * `decode`, so it serves both well-typed JSON and a
 * form post. The opposite direction of `effectToFlat` — this is what lets the
 * reader author multi-arm, context-conditioned rules the flat shape can't express.
 */
export function parseDynamicEffect(raw: any, decode: (value: any) => any = (value) => value): Effect {
  const rawTrigger = raw?.trigger ?? {};
  const trigger: Trigger =
    rawTrigger.source === "time"
      ? { source: "time", at: String(rawTrigger.at ?? "") }
      : { source: "sensor", nodeId: String(rawTrigger.nodeId ?? ""), channel: String(rawTrigger.channel ?? "") };

  const arms: Arm[] = (raw?.arms ?? []).map((arm: any) => ({
    when: (arm?.when ?? []).map((condition: any) => parseCondition(condition, decode)),
    set: {
      nodeId: String(arm?.set?.nodeId ?? ""),
      channel: String(arm?.set?.channel ?? ""),
      value: decode(arm?.set?.value),
    },
  }));

  return {
    trigger,
    arms,
    enabled: raw?.enabled !== false,
    ...(raw?.once ? { once: true, expiresAt: raw?.expiresAt ? String(raw.expiresAt) : null } : {}),
  };
}

function parseCondition(condition: any, decode: (value: any) => any): Condition {
  switch (condition?.kind) {
    case "time":
      return { kind: "time", op: condition.op, from: String(condition.from ?? ""), to: condition.to !== undefined ? String(condition.to) : undefined };
    case "dow":
      return { kind: "dow", days: (condition.days ?? []).map((day: any) => Number(day)) };
    case "state":
      return { kind: "state", nodeId: String(condition.nodeId ?? ""), channel: String(condition.channel ?? ""), op: condition.op as Op, value: decode(condition.value) };
    case "sensor":
    default:
      return { kind: "sensor", nodeId: String(condition.nodeId ?? ""), channel: String(condition.channel ?? ""), op: condition.op as Op, value: decode(condition.value) };
  }
}
