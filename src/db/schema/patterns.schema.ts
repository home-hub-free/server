/** What the night job finds repeats, and the predictions made from it. */
export const PATTERNS_SCHEMA = `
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
`;
