/**
 * Who is home: the pure half (docs/plans/HOME_AWAY.md). The house's senses see people only in the rooms with a camera
 * or a satellite, so «not seen» used to read the same for a person in a bedroom and a person at the supermarket. Each
 * member's phone on the Wi-Fi gives the missing reading: a phone that answers the hub's knock (knock.ts) means its
 * person is in the house.
 *
 * The phone is evidence, never the judge: a camera or a voice that names the person counts as much as an answer, and a
 * phone alone can only ever say «home». Home is fast (one answer), away is slow (AWAY_AFTER_MS of silence from the phone
 * AND from the cameras and voices): a wrong «away» costs more than ten more minutes of lights.
 */

/** How long a phone must be silent, with nothing naming its person, before that person is away. */
export const AWAY_AFTER_MS = Number(process.env.HOME_AWAY_AFTER_S ?? 600) * 1000;
/** How long someone must have been out for their coming back to be a return (the welcome's condition). */
export const RETURN_AFTER_MS = Number(process.env.HOME_RETURN_AFTER_S ?? 1800) * 1000;

/** `unknown`: no phone paired and nothing names them. Never counted as away. */
export type Where = "home" | "away" | "unknown";

export interface Evidence {
  /** A phone is paired for this member. */
  paired: boolean;
  /** Epoch ms of the phone's last answer; 0 when it never answered. */
  answeredAt: number;
  /** Epoch ms a camera or a voice last named this member; 0 when never. */
  namedAt: number;
}

/**
 * Where a member is. `since` is when the hub started watching (its boot): silence is only counted from there, so a
 * restart never turns a person away on the strength of the time the hub itself was down. Until that much silence has
 * been watched the previous reading stands.
 */
export function whereIs(evidence: Evidence, prev: Where, now: number, since: number, awayAfter = AWAY_AFTER_MS): Where {
  const last = Math.max(evidence.answeredAt, evidence.namedAt);
  if (last && now - last < awayAfter) return "home";
  if (!evidence.paired) return "unknown";
  if (now - since < awayAfter) return prev;
  return "away";
}

export type House = "occupied" | "empty" | "unknown";

/**
 * The whole house. Empty needs all three: every paired phone's person is away, no room has sensed a body for the away
 * wait, and nobody was left staying (a guest or a sitter with no phone: «se queda mi mamá»). With no phone paired the
 * house can be known occupied (a body is sensed) but never known empty.
 */
export function houseIs(facts: { members: Where[]; sensedAt: number; stays: boolean; now: number; since: number; prev: House; awayAfter?: number }): House {
  const awayAfter = facts.awayAfter ?? AWAY_AFTER_MS;
  if (facts.members.includes("home") || facts.stays) return "occupied";
  if (facts.sensedAt && facts.now - facts.sensedAt < awayAfter) return "occupied";
  if (!facts.members.includes("away")) return "unknown";
  if (facts.now - facts.since < awayAfter) return facts.prev;
  return "empty";
}
