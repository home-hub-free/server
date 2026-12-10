/** House settings by key. */
export const CONFIG_SCHEMA = `
    CREATE TABLE IF NOT EXISTS kv_config (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
`;
