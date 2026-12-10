/** The household's lists, their items, and every item a list ever held. */
export const LISTS_SCHEMA = `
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
`;
