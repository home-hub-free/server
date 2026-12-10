import { Express, Request, Response } from 'express';
import { resolvePlace, refreshPlace } from '../handlers/places.handler';

async function resolvePlaceQuery(request: Request, response: Response) {
  const query = typeof request.query.q === 'string' ? request.query.q.trim() : '';
  if (!query) {
    response.send({ ok: true, place: null });
    return;
  }
  const place = await resolvePlace(query).catch(() => null);
  response.send({ ok: true, place });
}

async function refreshPlaceById(request: Request, response: Response) {
  const place = await refreshPlace(request.params.placeId).catch(() => null);
  response.send({ ok: true, place });
}

/**
 * GET /places/* — hub-side Places adapter surface (docs/plans/PLACES_ADAPTER.md).
 * Generalizes the weather seam (weather-routes.ts) to a KEYED source: both routes stay on the
 * open LAN GET surface (ARCHITECTURE_RULES.md §2 "GETs stay open" — a place's hours leak
 * nothing, same posture as `GET /weather`); billing is bounded by the handler's own in-process
 * daily call budget (P-H), not by auth. Both handler entry points already fail-safe to `null`
 * on any error/guard (unset key, HUB_SIM, exhausted budget, network failure) — these routes
 * never throw regardless of live-key state.
 */
export function initPlacesRoutes(app: Express) {
  app.get('/places/resolve', resolvePlaceQuery);
  app.get('/places/:placeId/refresh', refreshPlaceById);
}
