import { EVENT_TYPES, log } from '../logger';
import { spendHop } from './places-budget';
import { BIAS_RADIUS_M, HOME_LAT, HOME_LNG, KEY_PRESENT, NEG_CACHE_MS, SIM, STALE_MS } from './places.config';
import { haversineMeters, reduceHours } from './places-geo';
import { placesFetch } from './places-google';
import type { PlaceCandidate, PlaceDetailsResult, PlaceFact } from './places.types';

// The two seams the specs stub (the network and the monthly counter's storage), reachable from the adapter's own module.
export { placesFetch } from './places-google';
export { placesKv } from './places-budget';

/**
 * Places adapter — generalizes the weather seam (forecast.handler.ts +
 * weather-routes.ts: fetch, cache, serve compact JSON, refresh lazily past a
 * staleness TTL) to a KEYED source (Google Places), spend-bounded and inert by
 * default. See docs/plans/PLACES_ADAPTER.md, pinned decisions P-A/P-B/P-D/P-H/P-I/P-K.
 *
 * OWNERSHIP (CF15): this adapter owns facts about the PLACE (hours, location).
 * It never learns which place is "ours" — that's the memory-service personal
 * registry's job. The two in-memory caches below are cheap+lazy and
 * deliberately NOT durable (a restart cold-starts them harmlessly) — but the
 * monthly spend counter (P-K, below) is the one intentional exception: it
 * PERSISTS across restarts in the hub's own SQLite (`kv_config`), because the
 * entire point of a free-tier fuse is that a deploy/restart must never reset it.
 *
 * GUARD (P-I, mirrors src/clients/ingestion.ts's HUB_SIM/D1 pattern): both
 * `PLACES_API_KEY` and `HUB_SIM` are read ONCE at module load into top-level
 * consts (not re-read per call) — exactly like ingestion.ts's `ENABLED`. A sim
 * hub launches with `PLACES_API_KEY=""` belt-and-braces
 * AND this module's own `HUB_SIM` check backstops it independently: either one
 * alone is sufficient to force every call to a no-network `null`. Tests that
 * need a specific key/HUB_SIM combination MUST `jest.resetModules()` +
 * `jest.isolateModules()` to get a fresh module instance with the env set
 * beforehand (see places.hub-sim.spec.ts / places.handler.spec.ts) — mutating
 * `process.env` after this module has already loaded has no effect on it.
 *
 * SPEND BOUNDS (P-H/P-K/M3): every network hop has its own request timeout (NOT
 * copying forecast.handler.ts's timeout-less axios) and there are NO retries.
 * TWO independent, additive budgets gate every hop — checked, and charged, right
 * after the key/HUB_SIM guard and the free cache-hit paths, before the actual
 * fetch: an in-memory per-UTC-day BURST counter (`PLACES_DAILY_BUDGET`, default
 * 200) that resets on every restart/deploy; and a SQLite-PERSISTED per-UTC-month
 * counter (`PLACES_MONTHLY_BUDGET`, default 750) that a restart/deploy can NEVER
 * reset — sized jointly with the daily fuse against the tightest Google Places
 * SKU quota (Enterprise, 1,000 free calls/month): 750 + one full daily budget
 * (200) of Pacific-billing-month boundary skew = 950 < 1,000 (see
 * docs/plans/PLACES_ADAPTER.md pin P-K; do not raise `PLACES_DAILY_BUDGET` past
 * 200 without re-doing that arithmetic). Either budget being exhausted, OR any
 * monthly-counter persistence read/write failure, returns `null` without
 * attempting the call (fail-CLOSED for billing — CF16 already makes the
 * resulting dark/plain-default behavior safe).
 */


// ── Caches (exported — P-B; tests seed/inspect these directly) ────────────────────────────────
/** Positive cache: a resolved place's fact, keyed by `placeId`. `fetchedAt` (epoch ms) is the
 *  staleness baseline `refreshPlace` compares against `PLACES_CACHE_STALE_MS`. */
export const placeCache = new Map<string, { fact: PlaceFact; fetchedAt: number }>();
/** Negative/ambiguous-result cache, keyed by the raw query string. Value is the absolute expiry
 *  (epoch ms) — CF16: a multi-result alias like "banco" must not re-run a paid search on every
 *  venue reminder inside `PLACES_NEG_CACHE_MS`. */
export const negativeCache = new Map<string, number>();

/** The one candidate of a text search that lies within `PLACES_BIAS_RADIUS_M` of home; null when the
 *  budgets refuse the hop, the search fails, or it is not exactly one (then the query is negative-cached). */
async function soleCandidateNearHome(query: string): Promise<PlaceCandidate | null> {
  if (!spendHop()) return null; // P-H then P-K — before the hop
  let candidates: PlaceCandidate[];
  try {
    candidates = await placesFetch.textSearch(query);
  } catch (err) {
    log(EVENT_TYPES.error, [`places: textSearch(${query}) failed: ${err}`]);
    return null;
  }

  const inRadius = (candidates || []).filter(
    (place) => haversineMeters(HOME_LAT, HOME_LNG, place.lat, place.lng) <= BIAS_RADIUS_M,
  );
  if (inRadius.length !== 1) {
    // Zero, multiple, or all-out-of-radius — CF16 abstain. Cache the query itself (not a
    // placeId — there isn't one yet) so a repeated ambiguous alias is cheap.
    negativeCache.set(query, Date.now() + NEG_CACHE_MS);
    return null;
  }
  return inRadius[0];
}

/** A place's fact from one details call, kept in the positive cache; null when the budgets refuse the hop,
 *  the call fails or Google knows nothing. `caller` names the entry point in the error log; `fallbackName`
 *  is the search hit's name, used when the details carry none. */
async function fetchFact(placeId: string, caller: string, fallbackName?: string): Promise<PlaceFact | null> {
  if (!spendHop()) return null;
  let details: PlaceDetailsResult | null;
  try {
    details = await placesFetch.placeDetails(placeId);
  } catch (err) {
    log(EVENT_TYPES.error, [`places: ${caller}(${placeId}) failed: ${err}`]);
    return null;
  }
  if (!details) return null;

  const fact: PlaceFact = {
    name: fallbackName === undefined ? details.name : details.name || fallbackName,
    hours: reduceHours(details.periods),
    location: details.location,
    source: 'places-api',
    fetchedAt: new Date().toISOString(),
    placeId,
  };
  placeCache.set(placeId, { fact, fetchedAt: Date.now() });
  return fact;
}

// ── Public entry points ─────────────────────────────────────────────────────────────────────
/**
 * Cold-start resolve: given free-text (a venue alias like "banco"), text-search near home,
 * hard-filter to `PLACES_BIAS_RADIUS_M` (V5 — Google's `locationBias` is soft), and require
 * EXACTLY one in-radius candidate before spending a details call. Zero/multiple/out-of-radius
 * all abstain (CF16) and negative-cache the query so a repeated ambiguous alias doesn't re-pay
 * for a search inside `PLACES_NEG_CACHE_MS`. Guard (P-I): unset key OR `HUB_SIM` OR an exhausted
 * daily budget short-circuits to `null` with NO network call at all — checked before the
 * (free) negative-cache read even runs its lookup logic, so the fail-safe is unconditional.
 * The persistent monthly fuse (P-K) is checked — and charged — right after the daily one, for
 * BOTH hops (the search below and, again, the details call further down); either budget being
 * exhausted, or a monthly-counter persistence failure, is the same "no call" outcome.
 */
export async function resolvePlace(query: string): Promise<PlaceFact | null> {
  if (!KEY_PRESENT || SIM) return null;

  const negExpiry = negativeCache.get(query);
  if (negExpiry !== undefined && Date.now() < negExpiry) return null;

  const candidate = await soleCandidateNearHome(query);
  if (!candidate) return null;

  // Budget may have been exhausted BY the search call just above (a full resolve spends 2) —
  // the details call asks both budgets again, so an over-budget day never spends a details call
  // either, matching P-H's "over budget -> return null without a call" for EVERY hop, not just
  // the first. Same "every hop, not just the first" rule applies to the monthly fuse (P-K) —
  // charging it again there is what the (f) mid-resolve-exhaustion spec case proves.
  return fetchFact(candidate.placeId, 'placeDetails', candidate.name);
}

/**
 * Read a KNOWN place's current hours — details-only (no search). Lazy refresh (P-B): a cache
 * hit fresher than `PLACES_CACHE_STALE_MS` is returned WITHOUT any network call (free, so it is
 * never blocked by EITHER budget — P-H's daily counter or P-K's persistent monthly one); only a
 * stale-or-missing entry spends a details call, gated by both in sequence.
 * Guard (P-I) applies first, same as `resolvePlace`.
 */
export async function refreshPlace(placeId: string): Promise<PlaceFact | null> {
  if (!KEY_PRESENT || SIM) return null;

  const cached = placeCache.get(placeId);
  if (cached && Date.now() - cached.fetchedAt < STALE_MS) {
    return cached.fact; // free — never gated by EITHER budget (P-B/P-K cache-before-budget)
  }
  return fetchFact(placeId, 'refreshPlace');
}
