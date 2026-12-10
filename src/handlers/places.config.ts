/** The Places adapter's settings, read once at module load (see the GUARD note in places.handler.ts). */
export const PLACES_API_KEY = process.env.PLACES_API_KEY || '';
export const KEY_PRESENT = !!PLACES_API_KEY;
// HUB_SIM backstop (P-I): forces every call to a no-network null independent of the key,
// mirroring ingestion.ts's `ENABLED = ... && !process.env.HUB_SIM`.
export const SIM = !!process.env.HUB_SIM;

// Home bias point — reuses the SAME env vars as forecast.handler.ts (same defaults: Santiago
// de Querétaro, Vista Hermosa CP 76063) so the two adapters agree on "home" without a second
// pair of coordinates to keep in sync.
export const HOME_LAT = Number(process.env.WEATHER_LATITUDE || '20.5888');
export const HOME_LNG = Number(process.env.WEATHER_LONGITUDE || '-100.3899');

// P-B: days-scale positive cache, hours-scale negative cache. Both overridable.
export const STALE_MS = Number(process.env.PLACES_CACHE_STALE_MS ?? 7 * 24 * 60 * 60 * 1000);
export const NEG_CACHE_MS = Number(process.env.PLACES_NEG_CACHE_MS ?? 6 * 60 * 60 * 1000);
// P-H: cheap daily call budget (network hops, not "resolves" — a resolve that reaches the
// details call spends 2). In-memory only — a BURST guard, resets on every restart.
export const DAILY_BUDGET = Number(process.env.PLACES_DAILY_BUDGET ?? 200);
// P-K: persistent monthly free-tier fuse (same accounting unit as PLACES_DAILY_BUDGET — one
// network hop). Sized against the tightest Google Places SKU (Enterprise, 1,000 free
// calls/month) JOINTLY with PLACES_DAILY_BUDGET — see the SPEND BOUNDS header note above for
// the boundary-skew arithmetic. Unlike DAILY_BUDGET, this one is backed by durable storage (see
// "Monthly budget fuse" below) so a restart/deploy can never reset it.
export const MONTHLY_BUDGET = Number(process.env.PLACES_MONTHLY_BUDGET ?? 750);
// V5: Google's `locationBias` is SOFT (out-of-circle results still come back) — this is the
// HARD haversine cutoff applied before the uniqueness test.
export const BIAS_RADIUS_M = Number(process.env.PLACES_BIAS_RADIUS_M ?? 3000);

// Per-call timeout for each outbound Google request. Deliberately NOT copying
// forecast.handler.ts's timeout-less axios (P-H) — a stalled Google call must never hang the
// hub process. This is independent of (and comfortably under) any caller-side resolve
// deadline — that's a separate budget on the CALLER side.
