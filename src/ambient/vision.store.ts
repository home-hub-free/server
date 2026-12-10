/**
 * Vision perception store — the hub's per-zone occupancy+identity digest pushed by the vision-service
 * (cameras) on every salient change (PERCEPTION_TO_AGENT_PLAN §3.1). Sibling to ambient.store: the
 * satellite mic owns noise/activity (ambient); the camera world-model owns WHO/HOW-MANY (vision). They
 * are SEPARATE producers reporting different fields of the same zone, so they get separate stores and
 * are FUSED at read time by room-digest.ts — widening one POST /ambient would let a mic ping and a
 * camera ping clobber each other.
 *
 * Same posture as ambient.store: in-memory, TTL-pruned, best-effort, NEVER touches SQLite. Only resolved
 * identity (`{id, name, cls, confidence}`) is ever stored — NEVER an embedding (biometrics stay on the
 * box, CLAUDE.md identity rule). A zone with no fresh push simply drops out of the map.
 */

/** One resolved person in a zone — the SAME shape voice fills (AgentUserContext), via face. Names are
 *  carried but the reader gates on confidence before USING one (an unsure face is "someone"). */
export interface RoomPerson {
  id?: string | null;
  name?: string | null;
  cls: "household" | "guest" | "unknown";
  confidence: number;
  /** T0 (VISION_CONTEXT_TIERS_PLAN §2): seconds this person has been in the zone. */
  dwellS?: number;
  /** T0: whether their speed EMA is above the "passing" bar right now. */
  moving?: boolean;
  /** T1 (§3): coarse body state from pose — "standing" | "sitting" | "lying" | "bent". */
  posture?: string;
  /** SMART_FACE_ID: this identity is a position/sensor HYPOTHESIS (a still person whose
   *  track dropped, adopted by position), not a live face read — the producer already
   *  capped `confidence`; consumers hedge the name ("David?"). */
  assumed?: boolean;
  /** SMART_FACE_ID: a mid-dropout ghost (no live track), shown as fading rather than solid. */
  pendingLeft?: boolean;
  /** Set by room-digest.ts when the NAME comes from the person's own voice, recognised in the room,
   *  and not from a face (voice.store.ts). Body fields (posture, dwell) are present only when the
   *  cameras saw exactly one person they could not name, so that body is theirs. */
  via?: "voice";
  /** With `via: "voice"`: seconds since their voice was last recognised there. */
  heardAgoS?: number;
}

/** The per-zone vision digest the hub keeps (what the camera pushes, validated/normalized). */
export interface VisionDigest {
  zone: string;
  count: number;
  occupied: boolean;
  people: RoomPerson[];
  /** T0 zone activity from the producer — "passing" | "lingering" | "settled", optionally
   *  "+<posture>" of the max-dwell person (e.g. "settled+sitting"). Absent pre-T0 producers. */
  activity?: string;
  /** T2a (VISION_CONTEXT_TIERS_PLAN §4.2a): the producer's context-rule activity HINT
   *  ("making breakfast or coffee"). Passed through verbatim — the producer is the single
   *  interpretation layer; a consumer only hedges the render by `activityHintConf`. */
  activityHint?: string;
  /** Hint confidence tier — "medium" (rule with posture backing) or "low" (guessier). */
  activityHintConf?: "low" | "medium";
  /** ISO timestamp the hub received the push (for staleness on the consumer side). */
  observedAt: string;
}

/** Raw push body (untrusted → validated/normalized on record). Mirrors hub_push.room_digest_payload. */
export interface VisionPing {
  zone?: unknown;
  count?: unknown;
  occupied?: unknown;
  people?: unknown;
  activity?: unknown;
  activity_hint?: unknown;
  activity_hint_conf?: unknown;
}

const TTL_MS = Number(process.env.VISION_TTL_MS ?? 5 * 60 * 1000); // 5m, like ambient: a gone producer goes stale

const byZone = new Map<string, { digest: VisionDigest; expiresAt: number }>();

const CLASSES = new Set(["household", "guest", "unknown"]);

const clamp01 = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;

/** Normalize one untrusted person entry. The producer sends identity meta keyed `class` (the established
 *  identity-meta key); we expose it as `cls` (TS-friendly) on /state. Accepts either. */
const POSTURES = new Set(["standing", "sitting", "lying", "bent"]);

function normalizePerson(person: any): RoomPerson {
  const rawCls = typeof person?.cls === "string" ? person.cls : typeof person?.class === "string" ? person.class : "unknown";
  const cls = (CLASSES.has(rawCls) ? rawCls : "unknown") as RoomPerson["cls"];
  const out: RoomPerson = {
    id: typeof person?.id === "string" ? person.id : null,
    name: typeof person?.name === "string" ? person.name : null,
    cls,
    confidence: clamp01(person?.confidence),
  };
  // T0/T1 activity fields (additive; wire keys are snake_case from the producer).
  const dwell = person?.dwell_s ?? person?.dwellS;
  if (typeof dwell === "number" && Number.isFinite(dwell) && dwell >= 0) {
    out.dwellS = dwell;
    out.moving = person?.moving === true;
  }
  if (typeof person?.posture === "string" && POSTURES.has(person.posture)) out.posture = person.posture;
  // SMART_FACE_ID (additive; wire key `pending_left` snake_case, `assumed` single-word,
  // camelCase tolerated the same way dwell_s ?? dwellS is). Only carried when truthy.
  if (person?.assumed === true) out.assumed = true;
  if (person?.pending_left === true || person?.pendingLeft === true) out.pendingLeft = true;
  return out;
}

/** Validate + record a vision push. Returns the stored digest, or null when zone is missing/invalid
 *  (the route answers 400). `count` is taken from the people roster (the producer's source of truth). */
// "passing" | "lingering" | "settled", optionally "+<posture>" (producer's zone_activity).
const ACTIVITY_RE = /^(passing|lingering|settled)(\+(standing|sitting|lying|bent))?$/;

// T2a hint: short human label from the producer's rule table — plain words only,
// length-capped (this is prompt-bound text; a malformed push must not smuggle markup).
const HINT_RE = /^[a-z0-9 ,'-]{1,80}$/i;

export function recordVision(ping: VisionPing, now = Date.now()): VisionDigest | null {
  const zone = typeof ping.zone === "string" ? ping.zone.trim() : "";
  if (!zone) return null;
  const people = Array.isArray(ping.people) ? ping.people.map(normalizePerson) : [];
  const occupied = typeof ping.occupied === "boolean" ? ping.occupied : people.length > 0;
  const activity =
    typeof ping.activity === "string" && ACTIVITY_RE.test(ping.activity.trim()) ? ping.activity.trim() : undefined;
  const hint =
    typeof ping.activity_hint === "string" && HINT_RE.test(ping.activity_hint.trim())
      ? ping.activity_hint.trim()
      : undefined;
  const hintConf = ping.activity_hint_conf === "medium" ? "medium" : "low";
  const digest: VisionDigest = {
    zone,
    people,
    count: people.length,
    occupied: occupied || people.length > 0,
    ...(activity ? { activity } : {}),
    ...(hint ? { activityHint: hint, activityHintConf: hintConf } : {}),
    observedAt: new Date(now).toISOString(),
  };
  byZone.set(zone, { digest, expiresAt: now + TTL_MS });
  return digest;
}

/** The live per-zone vision map with stale zones pruned — what room-digest.ts fuses. */
export function visionByZone(now = Date.now()): Record<string, VisionDigest> {
  const out: Record<string, VisionDigest> = {};
  for (const [zone, entry] of byZone) {
    if (entry.expiresAt <= now) {
      byZone.delete(zone);
      continue;
    }
    out[zone] = entry.digest;
  }
  return out;
}

/** Test seam: clear all vision state. */
export function __resetVision(): void {
  byZone.clear();
}
