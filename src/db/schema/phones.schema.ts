/** Each member's paired phone and its record of silences. */
export const PHONES_SCHEMA = `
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
`;
