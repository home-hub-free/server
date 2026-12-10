import type DatabaseType from "better-sqlite3";
import { NODES_SCHEMA } from "./schema/nodes.schema";
import { EFFECTS_SCHEMA } from "./schema/effects.schema";
import { CONFIG_SCHEMA } from "./schema/config.schema";
import { TIMERS_SCHEMA } from "./schema/timers.schema";
import { PEOPLE_SCHEMA } from "./schema/people.schema";
import { LISTS_SCHEMA } from "./schema/lists.schema";
import { HISTORY_SCHEMA } from "./schema/history.schema";
import { PATTERNS_SCHEMA } from "./schema/patterns.schema";
import { PHONES_SCHEMA } from "./schema/phones.schema";

/** Every table group, in the order it is created. */
const TABLE_GROUPS = [
  NODES_SCHEMA,
  EFFECTS_SCHEMA,
  CONFIG_SCHEMA,
  TIMERS_SCHEMA,
  PEOPLE_SCHEMA,
  LISTS_SCHEMA,
  HISTORY_SCHEMA,
  PATTERNS_SCHEMA,
  PHONES_SCHEMA,
];

/**
 * Applies the SQLite schema. Idempotent (CREATE ... IF NOT EXISTS), so it runs on every connection open.
 *
 * `nodes` is the roster: every device and sensor, its full record kept verbatim in the `data` JSON column, with the
 * columns other layers query (`name`, `category`, `zone`, `unit`) exposed as generated columns of that JSON.
 * Effects are relational: one row per automation rule in the normalized `(node, channel, op)` form
 * (effects-normalize.ts), with its conditions and arms in their own tables.
 */
export function applySchema(db: DatabaseType.Database): void {
  for (const tableGroup of TABLE_GROUPS) db.exec(tableGroup);
}
