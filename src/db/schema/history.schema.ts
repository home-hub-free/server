/** What every device and sensor did. */
export const HISTORY_SCHEMA = `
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
`;
