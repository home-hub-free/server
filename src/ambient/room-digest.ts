/**
 * Room digest — the hub FUSES its per-zone perception sources into one world-model the reader reads
 * on GET /state as `rooms` (PERCEPTION_TO_AGENT_PLAN §3.1). It reconciles the
 * three presence notions:
 *
 *   - vision  (camera world-model) — authoritative for WHO and HOW MANY (identity roster + count).
 *   - ambient (satellite mic)      — activity/noise levels + a coarse occupied flag.
 *   - pir     (presence/motion)    — fallback occupancy (can only ever say ">=1 person", never who).
 *   - voice   (recognised voices)  — names a person the cameras see but cannot name, or do not see.
 *
 * Voice rule: a household member whose own voice was just recognised in a room is in that room. The
 * cameras count bodies and often cannot name them; a voice names a person and cannot say which body is
 * theirs. So a heard person takes the place of one body the cameras could not name (keeping that body's
 * posture and dwell only when there is exactly one such body and one such voice). The cameras win when
 * they name that person in ANOTHER room right now, and when they cover the room, name everyone in it,
 * and the voice is older than VOICE_FRESH_S (the person has most likely walked out).
 *
 * Fusion rules (plan Q2): the camera roster wins for *who/how many*; `occupied` is the OR of every source
 * (never miss a person). Pure over its inputs (no I/O, no clock dependency beyond the passed `now`), so
 * the fusion is unit-testable without the stores or HTTP — state-routes.ts wires the live maps in.
 */
import type { AmbientDigest } from "./ambient.store";
import type { RoomPerson, VisionDigest } from "./vision.store";
import type { HeardPerson } from "./voice.store";

/** A voice this recent places its person even where the cameras name everybody else in the room. */
const VOICE_FRESH_S = 20;
const same = (first?: string | null, second?: string | null) => !!first && !!second && String(first).toLowerCase() === String(second).toLowerCase();

/** One fused per-zone room — the "who's around" shape served in GET /state. */
export interface RoomDigest {
  zone: string;
  /** Fused: vision roster OR ambient.occupied OR a firing PIR — the OR of every source. */
  occupied: boolean;
  /** People in the zone — vision only (PIR/ambient can't count). Omitted when no camera covers the zone. */
  count?: number;
  /** Identity roster (confidence-gated downstream) — vision only. Omitted when no camera covers the zone. */
  people?: RoomPerson[];
  /** T0 zone activity (VISION_CONTEXT_TIERS_PLAN §2) — "passing" | "lingering" | "settled",
   *  optionally "+<posture>" (T1). Vision only; omitted when the producer pre-dates T0. */
  activity?: string;
  /** T2a activity hint (§4.2a) — the producer's context-rule guess ("making breakfast or
   *  coffee"), passed through verbatim with its confidence tier. Vision only. */
  activityHint?: string;
  activityHintConf?: "low" | "medium";
  /** 0..1 ambient activity density (satellite mic). */
  activityLevel?: number;
  /** 0..1 ambient room volume (satellite mic). */
  noiseLevel?: number;
  /** Which sources contributed — for trust/debug + the reader's grounding confidence. */
  source: Array<"vision" | "ambient" | "pir" | "voice">;
  /** Most-recent observation among the contributing sources. */
  observedAt: string;
}

export interface RoomDigestInputs {
  ambient: Record<string, AmbientDigest>;
  vision: Record<string, VisionDigest>;
  /** zone -> any PIR/presence sensor firing. Only `true` zones contribute (an idle PIR isn't presence). */
  pir: Record<string, boolean>;
  /** zone -> household members whose own voice was recognised there just now (voice.store.ts). */
  voice?: Record<string, HeardPerson[]>;
}

/** Where the cameras name each household member by a live face read (a position hypothesis does not outrank a voice). */
function namedByCameras(vision: Record<string, VisionDigest>): Map<string, string> {
  const seenIn = new Map<string, string>();
  for (const [zone, seen] of Object.entries(vision))
    for (const person of seen.people) if (person.cls === "household" && person.id && !person.assumed) seenIn.set(String(person.id).toLowerCase(), zone);
  return seenIn;
}

/** The voices recognised in a zone that the cameras do not already name, here or in another room. */
function voicesToPlace(zone: string, heard: HeardPerson[], people: RoomPerson[] | undefined, seenIn: Map<string, string>): HeardPerson[] {
  return heard.filter((heardVoice) => {
    if (people?.some((person) => same(person.id, heardVoice.id) || same(person.name, heardVoice.name))) return false; // the cameras already name them here
    const elsewhere = seenIn.get(heardVoice.id.toLowerCase());
    return !(elsewhere && elsewhere !== zone); // the cameras name them in another room right now
  });
}

/** People: the camera roster, with the voices recognised here naming whoever the cameras could not.
 *  Returns the zone's people and how many of them a voice placed. */
function peopleIn(zone: string, seen: VisionDigest | undefined, heardHere: HeardPerson[], seenIn: Map<string, string>, now: number): { people?: RoomPerson[]; placedCount: number } {
  let people: RoomPerson[] | undefined = seen ? [...seen.people] : undefined;
  const heard = voicesToPlace(zone, heardHere, people, seenIn);
  const unnamed = (people ?? []).filter((person) => !person.name);
  const placed: RoomPerson[] = [];
  heard.forEach((heardVoice, index) => {
    const heardAgoS = Math.max(0, Math.round((now - heardVoice.heardAt) / 1000));
    const body = unnamed[index];
    if (seen && !body && heardAgoS > VOICE_FRESH_S) return; // the cameras cover the room and see nobody unnamed: they left
    const one = heard.length === 1 && unnamed.length === 1 ? body : undefined; // one voice, one unnamed body: it is theirs
    if (body) people = people!.filter((person) => person !== body);
    placed.push({
      ...(one ? { dwellS: one.dwellS, moving: one.moving, posture: one.posture } : {}),
      id: heardVoice.id, name: heardVoice.name, cls: "household", confidence: heardVoice.confidence, via: "voice", heardAgoS,
    });
  });
  if (placed.length) people = [...(people ?? []), ...placed];
  return { people, placedCount: placed.length };
}

/** Latest observation among the sources; PIR has no timestamp of its own, so fall back to `now`. */
function latestObservation(seen: VisionDigest | undefined, sound: AmbientDigest | undefined, now: number): string {
  const stamps = [seen?.observedAt, sound?.observedAt].filter((stamp): stamp is string => !!stamp);
  return stamps.length
    ? stamps.reduce((latest, stamp) => (stamp > latest ? stamp : latest))
    : new Date(now).toISOString();
}

/** One zone's fused room. */
function fuseZone(zone: string, inputs: RoomDigestInputs, seenIn: Map<string, string>, now: number): RoomDigest {
  const seen = inputs.vision[zone];
  const sound = inputs.ambient[zone];
  const motion = inputs.pir[zone] === true;
  const { people, placedCount } = peopleIn(zone, seen, inputs.voice?.[zone] ?? [], seenIn, now);

  const source: RoomDigest["source"] = [];
  if (seen) source.push("vision");
  if (sound) source.push("ambient");
  if (motion) source.push("pir");
  if (placedCount) source.push("voice");

  const occupied =
    (seen ? seen.occupied || seen.count > 0 : false) || sound?.occupied === true || motion || placedCount > 0;

  return {
    zone,
    occupied,
    ...(seen ? { count: Math.max(seen.count, people!.length) } : {}),
    ...(people ? { people } : {}),
    ...(seen?.activity ? { activity: seen.activity } : {}),
    ...(seen?.activityHint
      ? { activityHint: seen.activityHint, activityHintConf: seen.activityHintConf ?? "low" }
      : {}),
    ...(sound?.activityLevel !== undefined ? { activityLevel: sound.activityLevel } : {}),
    ...(sound?.noiseLevel !== undefined ? { noiseLevel: sound.noiseLevel } : {}),
    source,
    observedAt: latestObservation(seen, sound, now),
  };
}

/** Fuse the three per-zone perception maps into one `rooms` world-model. A zone is emitted when ANY
 *  source is fresh/active for it (the stores already TTL-prune, so a zone present here has live data);
 *  the consumer applies its own activity threshold + identity confidence gate. */
export function roomDigest(inputs: RoomDigestInputs, now = Date.now()): Record<string, RoomDigest> {
  const { ambient, vision, pir } = inputs;
  const seenIn = namedByCameras(vision);
  const zones = new Set<string>([
    ...Object.keys(ambient),
    ...Object.keys(vision),
    ...Object.keys(inputs.voice ?? {}),
    ...Object.keys(pir).filter((zone) => pir[zone]),
  ]);

  const out: Record<string, RoomDigest> = {};
  for (const zone of zones) out[zone] = fuseZone(zone, inputs, seenIn, now);
  return out;
}
