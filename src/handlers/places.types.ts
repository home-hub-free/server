/** The shapes the Places adapter works with (see places.handler.ts). */

/**
 * The canonical place-fact shape (CF17); it round-trips as JSON over `GET /places/*`.
 */
export interface PlaceFact {
  name: string;
  hours?: { closeHour: number; closedDays: number[] };
  location?: string;
  source: 'places-api' | 'personal-registry' | 'calendar';
  fetchedAt: string;
  placeId?: string;
}

/** A text-search hit, reduced to just what the haversine filter + uniqueness test need. */
export interface PlaceCandidate {
  placeId: string;
  name: string;
  lat: number;
  lng: number;
}

/** One Google opening-hours period, weekday-indexed 0=Sun..6=Sat (matches `PlaceFact.hours`). A
 *  period with no `closeHour` means "open with no close that day" (24-h venue) — Google's own
 *  representation for OXXO-style locations. */
export interface PlaceOpeningPeriod {
  openDay: number;
  openHour: number;
  closeDay?: number;
  closeHour?: number;
}

export interface PlaceDetailsResult {
  placeId: string;
  name: string;
  location?: string;
  /** null when Google reports no known hours at all for this place. */
  periods: PlaceOpeningPeriod[] | null;
}
