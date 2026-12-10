/** Automation rules: one trigger and an ordered list of arms, each with its conditions. */
export const EFFECTS_SCHEMA = `
    -- Dynamic effects (docs/EFFECTS_DYNAMIC.md §5): one master trigger + an ordered
    -- list of arms (first arm whose conditions ALL hold wins). The arm/condition
    -- fan-out lives in child tables; reads reassemble whole Effect objects.
    CREATE TABLE IF NOT EXISTS effects (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger_source  TEXT NOT NULL,           -- 'sensor' | 'time'
      trigger_node    TEXT,                     -- sensor only
      trigger_channel TEXT,                     -- sensor only
      trigger_at      TEXT,                     -- time only: 'HH:MM' | 'sunrise' | 'sunset'
      enabled         INTEGER NOT NULL DEFAULT 1,
      once            INTEGER NOT NULL DEFAULT 0, -- temporary rule: fires at most once
      expires_at      TEXT,                     -- temporary rule: lapses unfired (ISO)
      fired_at        TEXT,                     -- temporary rule: when it fired (ISO)
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS effect_arms (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      effect_id   INTEGER NOT NULL REFERENCES effects(id) ON DELETE CASCADE,
      position    INTEGER NOT NULL,            -- arm order (first match wins)
      set_node    TEXT NOT NULL,
      set_channel TEXT NOT NULL,
      set_value   TEXT NOT NULL                -- JSON (boolean | number)
    );
    CREATE TABLE IF NOT EXISTS effect_conditions (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      arm_id    INTEGER NOT NULL REFERENCES effect_arms(id) ON DELETE CASCADE,
      position  INTEGER NOT NULL,              -- condition order within the arm
      kind      TEXT NOT NULL,                 -- 'time' | 'dow' | 'sensor' | 'state'
      node_id   TEXT,                          -- sensor/state
      channel   TEXT,                          -- sensor/state
      op        TEXT,                          -- sensor/state: eq|gt|lt ; time: before|after|between
      value     TEXT                           -- JSON: number/boolean ; time: {from,to} ; dow: days[]
    );
    CREATE INDEX IF NOT EXISTS idx_effect_arms_eff  ON effect_arms(effect_id);
    CREATE INDEX IF NOT EXISTS idx_effect_conds_arm ON effect_conditions(arm_id);
    CREATE INDEX IF NOT EXISTS idx_effects_trigger ON effects(trigger_node);
`;
