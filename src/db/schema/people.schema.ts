/** Household members, their sessions, and the guests the house knows. */
export const PEOPLE_SCHEMA = `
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
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_guest_relations_member ON guest_relations(member_id);
`;
