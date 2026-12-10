/** The effects tables' rows, and their mapping to and from the rule model. */
import type { Condition, Effect, Trigger } from "../automation/effect.model";

export interface EffectRow {
  id: number;
  trigger_source: string;
  trigger_node: string | null;
  trigger_channel: string | null;
  trigger_at: string | null;
  enabled: number;
  once: number;
  expires_at: string | null;
  fired_at: string | null;
}

/** The temporary-rule fields of a row, only when it is one (standing rules keep their exact shape). */
export function onceOf(row: EffectRow): Pick<Effect, "once" | "expiresAt" | "firedAt"> {
  return row.once ? { once: true, expiresAt: row.expires_at, firedAt: row.fired_at } : {};
}
export interface ArmRow {
  id: number;
  set_node: string;
  set_channel: string;
  set_value: string;
}
export interface CondRow {
  kind: string;
  node_id: string | null;
  channel: string | null;
  op: string | null;
  value: string | null;
}

export function rowToTrigger(row: EffectRow): Trigger {
  return row.trigger_source === "time"
    ? { source: "time", at: row.trigger_at ?? "" }
    : { source: "sensor", nodeId: row.trigger_node ?? "", channel: row.trigger_channel ?? "" };
}

export function rowToCondition(row: CondRow): Condition {
  const value = row.value === null ? null : JSON.parse(row.value);
  switch (row.kind) {
    case "dow":
      return { kind: "dow", days: (value?.days ?? []) as number[] };
    case "time":
      return { kind: "time", op: row.op as "before" | "after" | "between", from: value?.from ?? "", to: value?.to };
    case "state":
      return { kind: "state", nodeId: row.node_id ?? "", channel: row.channel ?? "", op: row.op as any, value: value };
    case "sensor":
    default:
      return { kind: "sensor", nodeId: row.node_id ?? "", channel: row.channel ?? "", op: row.op as any, value: value };
  }
}

export function conditionToRow(arm_id: number, position: number, condition: Condition) {
  const base = {
    arm_id,
    position,
    kind: condition.kind,
    node_id: null as string | null,
    channel: null as string | null,
    op: null as string | null,
    value: null as string | null,
  };
  if (condition.kind === "dow") return { ...base, value: JSON.stringify({ days: condition.days }) };
  if (condition.kind === "time") return { ...base, op: condition.op, value: JSON.stringify({ from: condition.from, to: condition.to }) };
  // sensor | state
  return { ...base, node_id: condition.nodeId, channel: condition.channel, op: condition.op, value: JSON.stringify(condition.value) };
}
