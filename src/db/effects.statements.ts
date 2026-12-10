/** The effects store's SQL statements, each prepared on first use, never at module load. */
import type { Statement } from "better-sqlite3";
import { db } from "./connection";

type Stmt = Statement<unknown[]>;

/** A statement prepared the first time it is asked for. */
function lazy(sql: string): () => Stmt {
  let prepared: Stmt | undefined;
  return () => (prepared ??= db.prepare(sql));
}

export const selEffects = lazy(
  `SELECT id, trigger_source, trigger_node, trigger_channel, trigger_at, enabled, once, expires_at, fired_at
   FROM effects ORDER BY id`,
);
export const selArms = lazy(
  `SELECT id, set_node, set_channel, set_value FROM effect_arms
   WHERE effect_id = ? ORDER BY position`,
);
export const selConds = lazy(
  `SELECT kind, node_id, channel, op, value FROM effect_conditions
   WHERE arm_id = ? ORDER BY position`,
);
export const delEffects = lazy("DELETE FROM effects");
export const delEffectById = lazy("DELETE FROM effects WHERE id = ?");
export const delArmsByEffect = lazy("DELETE FROM effect_arms WHERE effect_id = ?");
export const updEffect = lazy(
  `UPDATE effects SET trigger_source = @trigger_source, trigger_node = @trigger_node,
     trigger_channel = @trigger_channel, trigger_at = @trigger_at, enabled = @enabled,
     once = @once, expires_at = @expires_at, updated_at = datetime('now')
   WHERE id = @id`,
);
export const updEffectEnabled = lazy("UPDATE effects SET enabled = ? WHERE id = ?");
export const updEffectFired = lazy("UPDATE effects SET fired_at = ?, enabled = 0 WHERE id = ? AND once = 1 AND fired_at IS NULL");
export const lapseOnce = lazy("UPDATE effects SET enabled = 0 WHERE once = 1 AND fired_at IS NULL AND enabled = 1 AND expires_at <= ?");
export const sweepOnce = lazy("DELETE FROM effects WHERE once = 1 AND COALESCE(fired_at, expires_at) <= ?");
export const insEffect = lazy(
  `INSERT INTO effects (trigger_source, trigger_node, trigger_channel, trigger_at, enabled, once, expires_at)
   VALUES (@trigger_source, @trigger_node, @trigger_channel, @trigger_at, @enabled, @once, @expires_at)`,
);
export const insArm = lazy(
  `INSERT INTO effect_arms (effect_id, position, set_node, set_channel, set_value)
   VALUES (@effect_id, @position, @set_node, @set_channel, @set_value)`,
);
export const insCond = lazy(
  `INSERT INTO effect_conditions (arm_id, position, kind, node_id, channel, op, value)
   VALUES (@arm_id, @position, @kind, @node_id, @channel, @op, @value)`,
);
