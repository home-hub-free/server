/** The roster: every device and sensor, its full record verbatim in `data`, the queried fields as generated columns. */
export const NODES_SCHEMA = `
    CREATE TABLE IF NOT EXISTS nodes (
      id          TEXT PRIMARY KEY,
      data        TEXT NOT NULL,
      name        TEXT GENERATED ALWAYS AS (json_extract(data, '$.name')) VIRTUAL,
      category    TEXT GENERATED ALWAYS AS (json_extract(data, '$.category')) VIRTUAL,
      zone        TEXT GENERATED ALWAYS AS (json_extract(data, '$.zone')) VIRTUAL,
      unit        TEXT GENERATED ALWAYS AS (json_extract(data, '$.unit')) VIRTUAL,
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_nodes_zone    ON nodes(zone);
    CREATE INDEX IF NOT EXISTS idx_nodes_category ON nodes(category);
`;
