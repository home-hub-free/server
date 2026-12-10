/** The Places adapter's pure sums: distance from home, and Google's opening periods reduced to one closing hour. */
import type { PlaceOpeningPeriod } from './places.types';

// ── Haversine (V5) ──────────────────────────────────────────────────────────────────────────
const EARTH_RADIUS_M = 6371000;

/** Great-circle distance in meters. Pure — exported for reuse/testing. */
export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const haversine =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const angle = 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
  return EARTH_RADIUS_M * angle;
}

// ── P-D: hours reduction — coarse, conservative, crash-safe ────────────────────────────────────
/**
 * Reduces Google's rich per-day opening periods to the coarse `{closeHour, closedDays}` shape.
 * Returns `undefined` (omit `hours` entirely — no shift, dark) whenever:
 *  - there is no period data at all;
 *  - ANY period (any day) has no close (a 24-h venue like OXXO / a 24-h farmacia — would
 *    otherwise yield NaN for that day's effective close, M1.ii);
 *  - the parsed open-day count is 0;
 *  - the final reduction is a non-integer or out of the 0-23 range.
 * Per-day effective close = that weekday's LAST close hour (resolves siesta/split-hours: a
 * 9-14 / 16-20 day closes at 20, M1.i). Cross-day `closeHour` = the MIN of the per-day effective
 * closes across open days (conservative single number; `chooseReminderDefault`'s 08:00 floor
 * absorbs the over-conservatism) — NOT the mode. Bucketing is by `openDay` only (an
 * overnight-crossing period's `closeDay` is not consulted) — a documented coarseness, not a bug:
 * P-D anchors "that weekday's LAST close hour" to the OPEN day.
 */
export function reduceHours(
  periods: PlaceOpeningPeriod[] | null | undefined,
): { closeHour: number; closedDays: number[] } | undefined {
  if (!periods || periods.length === 0) return undefined;

  // Any period anywhere with no close → the whole place is 24-h somewhere → omit entirely.
  if (periods.some((period) => period.closeHour === undefined || period.closeHour === null)) return undefined;

  const perDayClose = new Map<number, number>();
  for (const period of periods) {
    if (!Number.isInteger(period.openDay) || period.openDay < 0 || period.openDay > 6) continue; // defensive
    const close = period.closeHour as number;
    const prev = perDayClose.get(period.openDay);
    if (prev === undefined || close > prev) perDayClose.set(period.openDay, close);
  }

  const openDays = [...perDayClose.keys()];
  if (openDays.length === 0) return undefined;

  const closedDays: number[] = [];
  for (let day = 0; day <= 6; day++) {
    if (!perDayClose.has(day)) closedDays.push(day);
  }

  const closeHour = Math.min(...openDays.map((day) => perDayClose.get(day) as number));
  if (!Number.isInteger(closeHour) || closeHour < 0 || closeHour > 23) return undefined;

  return { closeHour, closedDays };
}
