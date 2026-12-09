import type DatabaseType from "better-sqlite3";

/**
 * Applies the SQLite schema. Idempotent (CREATE ... IF NOT EXISTS), so it runs on every connection open.
 *
 * `nodes` is the roster: every device and sensor, its full record kept verbatim in the `data` JSON column, with the
 * columns other layers query (`name`, `category`, `zone`, `unit`) exposed as generated columns of that JSON.
 * Effects are relational: one row per automation rule in the normalized `(node, channel, op)` form
 * (effects-normalize.ts), with its conditions and arms in their own tables.
 */
export function applySchema(db: DatabaseType.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS nodes (
      id          TEXT PRIMARY KEY,
      data        TEXT NOT NULL,
      name        TEXT GENERATED ALWAYS AS (json_extract(data, '$.name')) VIRTUAL,
      category    TEXT GENERATED ALWAYS AS (json_extract(data, '$.category')) VIRTUAL,
      zone        TEXT GENERATED ALWAYS AS (json_extract(data, '$.zone')) VIRTUAL,
      unit        TEXT GENERATED ALWAYS AS (json_extract(data, '$.unit')) VIRTUAL,
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );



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

    CREATE TABLE IF NOT EXISTS kv_config (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- User-facing timers, reminders and time-tracking ("stopwatch") entries. The hub
    -- owns these because it is the always-on control plane: the reader is event-driven
    -- (no internal cron), so a timer that fires minutes later must be driven by something
    -- that is always running. The scheduler tick (src/timers/scheduler.ts) announces a
    -- due timer/reminder through the hub's announce sink.
    --   kind 'timer'/'reminder' → one-shot at fire_at, status pending → fired|cancelled
    --   kind 'event'            → a calendar entry (LOCAL_AGENDA); announced remind_min before fire_at
    --   kind 'stopwatch'        → open-ended, status running → stopped (elapsed from started_at)
    CREATE TABLE IF NOT EXISTS timers (
      id          TEXT PRIMARY KEY,
      kind        TEXT NOT NULL,            -- 'timer' | 'reminder' | 'stopwatch'
      label       TEXT,                     -- activity / human label (stopwatch + optional for timers)
      message     TEXT,                     -- spoken line announced when a timer/reminder fires
      zone        TEXT,                     -- optional zone (routing / context)
      for_person  TEXT,                     -- person-targeted reminder: their id or name; zone is late-bound
      fire_at     TEXT,                     -- ISO8601 fire time (timer/reminder) / START of the current occurrence (event); NULL for stopwatch
      -- LOCAL_AGENDA: the agenda columns. An 'event' is a calendar entry (title, start=fire_at, end_at,
      -- all_day) that the scheduler ANNOUNCES remind_min minutes before its start (NULL = silent);
      -- a 'reminder' keeps using message/fire_at. recurrence ('daily'|'weekdays'|'weekly[:d,d]'|
      -- 'monthly'|'yearly') makes the row re-arm itself after firing (fire_at advances to the next
      -- occurrence). notify_at is the derived moment the scheduler watches (fire_at - remind_min).
      title       TEXT,
      end_at      TEXT,
      all_day     INTEGER NOT NULL DEFAULT 0,
      recurrence  TEXT,
      remind_min  INTEGER,
      notify_at   TEXT,
      notes       TEXT,
      created_by  TEXT,
      action      TEXT,                     -- JSON [{id, value, channel?}]: device writes executed when the row fires (deferred commands)
      started_at  TEXT NOT NULL DEFAULT (datetime('now')),  -- creation / stopwatch start
      stopped_at  TEXT,                     -- stopwatch stop time
      status      TEXT NOT NULL DEFAULT 'pending', -- pending | fired | cancelled | running | stopped
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Household members + login sessions. The hub owns these because it is the
    -- always-on control plane and the single front door for the dashboard. Each
    -- user carries a prefs blob (JSON) for per-user settings. Passwords are stored
    -- as a scrypt hash ('salt:key' hex, see src/auth/passwords.ts) -- never plaintext.
    CREATE TABLE IF NOT EXISTS users (
      id            TEXT PRIMARY KEY,           -- slug, e.g. 'david'
      username      TEXT NOT NULL UNIQUE,
      display_name  TEXT NOT NULL,
      pass_hash     TEXT NOT NULL,              -- scrypt 'salt:derivedKey' hex
      prefs         TEXT NOT NULL DEFAULT '{}', -- JSON per-user settings blob
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
    -- Opaque bearer tokens minted on login; deleted on logout. No expiry (home LAN).
    CREATE TABLE IF NOT EXISTS sessions (
      token       TEXT PRIMARY KEY,            -- 32-byte hex
      user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Guests: people who are NOT household members but whom the house may need to
    -- address (a parent visiting, a neighbour, a friend of a member). One row per
    -- person; aliases is a JSON array of other names they go by. treatment is
    -- how the house should speak to them ('tu' | 'usted' | '' = unspecified).
    -- The relationship to each member lives in guest_relations ("Lupita is
    -- david's mamá", "Lupita is ana's suegra") — generic free text per pair.
    -- Writes come from the dashboard (Settings → Household) or from the reader by
    -- voice (service token); both go through the same /guests routes.
    CREATE TABLE IF NOT EXISTS guests (
      id            TEXT PRIMARY KEY,           -- slug of the name, e.g. 'lupita'
      name          TEXT NOT NULL,              -- display name, as the house says it
      aliases       TEXT NOT NULL DEFAULT '[]', -- JSON string[]
      treatment     TEXT NOT NULL DEFAULT '',   -- 'tu' | 'usted' | ''
      notes         TEXT NOT NULL DEFAULT '',
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS guest_relations (
      guest_id   TEXT NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
      member_id  TEXT NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
      relation   TEXT NOT NULL,                 -- free text, guest's role to the member: 'mamá', 'vecino', 'amiga'
      PRIMARY KEY (guest_id, member_id)
    );

    -- Lists: the household's named lists and notes ("súper", "home depot", "pendientes"). One row per list
    -- (id = slug of the name); items are free text in order of addition. Writes come from the dashboard or
    -- by voice (service token) through the same /lists routes.
    CREATE TABLE IF NOT EXISTS lists (
      id          TEXT PRIMARY KEY,           -- slug of the name, e.g. 'super'
      name        TEXT NOT NULL,              -- display name, as it was first said
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS list_items (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      list_id     TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
      text        TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_list_items_list ON list_items(list_id);
    -- Every item a list ever held (david, 2026-12-01: the house is surer of an offer for something the family kept on
    -- that list before). One row per item added: who added it (a member, 'offer' = the house after a «sí», 'catalina'
    -- = asked of the house), and when and how it left: 'done' (checked off in the dashboard), 'removed' (taken off),
    -- 'undone' (a mistaken yes taken back), 'cleared' / 'list_removed'. Rows from before the history began are
    -- written once from list_items, added_by 'before history'.
    CREATE TABLE IF NOT EXISTS list_history (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id      INTEGER,
      list_id      TEXT NOT NULL,
      list_name    TEXT NOT NULL,
      text         TEXT NOT NULL,
      added_at     TEXT NOT NULL DEFAULT (datetime('now')),
      added_by     TEXT,
      removed_at   TEXT,
      removed_how  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_list_history_list ON list_history(list_id);
    INSERT INTO list_history (item_id, list_id, list_name, text, added_at, added_by)
      SELECT i.id, i.list_id, l.name, i.text, i.created_at, 'before history' FROM list_items i JOIN lists l ON l.id = i.list_id
      WHERE NOT EXISTS (SELECT 1 FROM list_history h WHERE h.item_id = i.id);

    -- What every device and sensor did (harness \`history\` tool: «¿cuánto estuvo prendido el cooler?», «¿quién apagó
    -- la luz?»). One row per channel change as the ingestion seam passes it (clients/ingestion.ts: a number that moved
    -- by the threshold, anything else on change), with what caused it (\`source\`) and, from the dashboard, who
    -- (\`actor\`). \`value\` is JSON. Kept a year (history.repo.ts). Rows before 2026-12-02 were copied once from the
    -- memory-service's chain_events.
    CREATE TABLE IF NOT EXISTS node_history (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      ts       TEXT NOT NULL,
      node     TEXT NOT NULL,
      zone     TEXT,
      channel  TEXT NOT NULL,
      value    TEXT NOT NULL,
      source   TEXT NOT NULL,
      actor    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_node_history_node ON node_history(node, channel, ts);
    CREATE INDEX IF NOT EXISTS idx_node_history_ts   ON node_history(ts);

    -- Patterns: the regularities the night job finds in how the house is lived in (docs/plans/PATTERNS.md). One row per
    -- pattern, kept by its stable \`thing\` ('node:<id>:<channel>:<on|off>', 'zone:<zone>', 'seen:<person>:<zone>',
    -- 'talk:<fact id>'). \`state\` is live, gone (the night job no longer finds it) or dismissed (thrown out by the owner;
    -- stays so). \`value\` and \`marks\` are JSON. A pattern may carry a prediction for a day, scored later: outcome NULL
    -- until then, then 1 (it happened) or 0.
    CREATE TABLE IF NOT EXISTS patterns (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      kind        TEXT NOT NULL,              -- 'device' | 'room' | 'person'
      source      TEXT NOT NULL,              -- 'hand' | 'rooms' | 'cameras' | 'talk'
      thing       TEXT NOT NULL,
      node        TEXT,
      channel     TEXT,
      value       TEXT,                       -- JSON: what the channel was set to (device only)
      zone        TEXT,
      person      TEXT,                       -- a member's user id, or 'casa'
      rhythm      TEXT NOT NULL,
      from_time   TEXT,                       -- local 'HH:MM'; NULL for talk
      to_time     TEXT,
      hits        INTEGER NOT NULL DEFAULT 0,
      chances     INTEGER NOT NULL DEFAULT 0,
      marks       TEXT NOT NULL DEFAULT '[]', -- JSON [{day, hit}], oldest first
      guess       INTEGER NOT NULL DEFAULT 0,
      flag        TEXT,                       -- 'undoes_rule' | NULL
      text        TEXT,                       -- the remembered sentence (talk only)
      state       TEXT NOT NULL DEFAULT 'live',
      first_seen  TEXT NOT NULL,
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS pattern_predictions (
      pattern_id  INTEGER NOT NULL REFERENCES patterns(id) ON DELETE CASCADE,
      day         TEXT NOT NULL,              -- 'YYYY-MM-DD'
      outcome     INTEGER,                    -- NULL not scored yet | 1 | 0
      PRIMARY KEY (pattern_id, day)
    );
    CREATE INDEX IF NOT EXISTS idx_patterns_thing ON patterns(thing);

    CREATE INDEX IF NOT EXISTS idx_nodes_zone    ON nodes(zone);
    CREATE INDEX IF NOT EXISTS idx_nodes_category ON nodes(category);
    CREATE INDEX IF NOT EXISTS idx_effect_arms_eff  ON effect_arms(effect_id);
    -- Who is home (src/home/, docs/plans/HOME_AWAY.md). A member pairs their phone once: the address its Wi-Fi uses
    -- on this network (mac), where it was last found (ip) and when it last answered the hub's knock. One phone a member.
    CREATE TABLE IF NOT EXISTS phones (
      user_id      TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      mac          TEXT NOT NULL,
      ip           TEXT,
      label        TEXT NOT NULL DEFAULT '',     -- 'iPhone' | 'Android' | ''
      paired_at    TEXT NOT NULL,
      last_answer  TEXT                           -- ISO, null until its first answer
    );
    -- Each stretch a paired phone did not answer for over a minute: the record the away wait is set from.
    -- seen_inside = a camera or a voice named its person after the phone had been silent for the whole away wait
    -- (the phone alone would have said "away" wrongly). to_ts is null while the silence lasts.
    CREATE TABLE IF NOT EXISTS phone_gaps (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id      TEXT NOT NULL,
      from_ts      TEXT NOT NULL,
      to_ts        TEXT,
      seen_inside  INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_phone_gaps_user ON phone_gaps(user_id, from_ts);

    CREATE INDEX IF NOT EXISTS idx_effect_conds_arm ON effect_conditions(arm_id);
    CREATE INDEX IF NOT EXISTS idx_timers_status ON timers(status);
    CREATE INDEX IF NOT EXISTS idx_timers_fire   ON timers(fire_at);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_guest_relations_member ON guest_relations(member_id);
  `);

  db.exec("CREATE INDEX IF NOT EXISTS idx_effects_trigger ON effects(trigger_node);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_timers_notify ON timers(status, notify_at);");
}
