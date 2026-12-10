/** The Places adapter's two calls to Google. Nothing else in the hub talks to the Places API. */
import axios from 'axios';
import { BIAS_RADIUS_M, HOME_LAT, HOME_LNG, PLACES_API_KEY } from './places.config';
import type { PlaceCandidate, PlaceDetailsResult, PlaceOpeningPeriod } from './places.types';

// Per-call timeout for each outbound Google request. Deliberately NOT copying
// forecast.handler.ts's timeout-less axios (P-H) — a stalled Google call must never hang the
// hub process. This is independent of (and comfortably under) any caller-side resolve
// deadline — that's a separate budget on the CALLER side.
const REQUEST_TIMEOUT_MS = 5000;

const GOOGLE_TEXT_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
const GOOGLE_PLACE_DETAILS_URL = 'https://places.googleapis.com/v1/places';

async function textSearch(query: string): Promise<PlaceCandidate[]> {
  const response = await axios.post(
    GOOGLE_TEXT_SEARCH_URL,
    {
      textQuery: query,
      locationBias: {
        circle: {
          center: { latitude: HOME_LAT, longitude: HOME_LNG },
          radius: BIAS_RADIUS_M,
        },
      },
    },
    {
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': PLACES_API_KEY,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.location,places.formattedAddress',
      },
    },
  );
  const places = (response.data && response.data.places) || [];
  return places
    .filter((place: any) => place && place.id && place.location)
    .map((place: any) => ({
      placeId: place.id,
      name: (place.displayName && place.displayName.text) || '',
      lat: place.location.latitude,
      lng: place.location.longitude,
    }));
}

async function placeDetails(placeId: string): Promise<PlaceDetailsResult | null> {
  const response = await axios.get(
    `${GOOGLE_PLACE_DETAILS_URL}/${encodeURIComponent(placeId)}`,
    {
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        'X-Goog-Api-Key': PLACES_API_KEY,
        'X-Goog-FieldMask': 'id,displayName,regularOpeningHours,formattedAddress',
      },
    },
  );
  const data = response.data;
  if (!data) return null;
  const rawPeriods = data.regularOpeningHours && data.regularOpeningHours.periods;
  const periods: PlaceOpeningPeriod[] | null = Array.isArray(rawPeriods)
    ? rawPeriods.map((period: any) => ({
        openDay: period.open && period.open.day,
        openHour: period.open && period.open.hour,
        closeDay: period.close && period.close.day,
        closeHour: period.close && period.close.hour,
      }))
    : null;
  return {
    placeId: data.id || placeId,
    name: (data.displayName && data.displayName.text) || '',
    location: data.formattedAddress,
    periods,
  };
}

/** Monomorphic injection point — specs
 *  reassign these two properties to stub the network hermetically. Production code (this
 *  module) never calls `axios` directly outside these two functions. */
export const placesFetch = { textSearch, placeDetails };
