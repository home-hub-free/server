/**
 * Voice presence store — who was HEARD in each zone just now, by their own voice. The listen service
 * (nlu/listen) posts here each time a satellite clip is recognised as a household member's voice. Sibling
 * to vision.store: the cameras say how many bodies are in a room and often cannot name them; a recognised
 * voice names a person and cannot say which body is theirs. room-digest.ts fuses the two.
 *
 * Same posture as the other perception stores: in-memory, TTL-pruned, best-effort, never persisted. Only
 * a resolved identity (`{id, name, confidence}`) is stored — never audio, never an embedding.
 */

/** One person whose own voice was recognised in a zone. */
export interface HeardPerson {
  id: string;
  name: string;
  confidence: number;
  /** Epoch ms of the last recognised clip. */
  heardAt: number;
}

const TTL_MS = Number(process.env.VOICE_PRESENCE_TTL_S ?? 90) * 1000;
const byZone = new Map<string, Map<string, HeardPerson>>();

/** Record one recognised voice. Returns null when the body names no zone or no person. */
export function recordVoice(body: any, now = Date.now()): HeardPerson | null {
  const zone = typeof body?.zone === "string" ? body.zone.trim() : "";
  const id = body?.id === undefined || body?.id === null ? "" : String(body.id).trim();
  if (!zone || !id) return null;
  const conf = Number(body?.confidence);
  const person: HeardPerson = {
    id,
    name: typeof body?.name === "string" && body.name.trim() ? body.name.trim() : id,
    confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0.7,
    heardAt: now,
  };
  for (const people of byZone.values()) people.delete(id.toLowerCase()); // a voice is in one room: the newest clip wins
  const people = byZone.get(zone) ?? new Map<string, HeardPerson>();
  people.set(id.toLowerCase(), person);
  byZone.set(zone, people);
  return person;
}

/** The live per-zone map of recognised voices, stale ones pruned — what room-digest.ts fuses. */
export function voiceByZone(now = Date.now()): Record<string, HeardPerson[]> {
  const out: Record<string, HeardPerson[]> = {};
  for (const [zone, people] of byZone) {
    for (const [key, person] of people) if (now - person.heardAt > TTL_MS) people.delete(key);
    if (!people.size) {
      byZone.delete(zone);
      continue;
    }
    out[zone] = [...people.values()];
  }
  return out;
}

/** Test seam: clear all voice state. */
export function __resetVoice(): void {
  byZone.clear();
}
