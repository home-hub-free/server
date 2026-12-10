/**
 * Listen mode, per room — the dashboard's door to the listen service (nlu/listen, :8144;
 * docs/plans/LISTEN_MODE.md). A signed-in member reads and changes one room's listening from the
 * satellite's sheet: on/off and that room's quiet hours. The hub is the auth boundary (the listen
 * service trusts the shared service token), exactly like the assistant chat routes.
 *
 *   GET  /listen/room?zone=   → { zone, house_on, on, quiet:[from,to], own_quiet, house_quiet, why, … }
 *   POST /listen/room         { zone, on?, quiet?: [from,to] | null }   (null = the house's hours)
 */
import { Express, Request, Response } from 'express';
import axios from 'axios';
import { requireAuth } from '../auth/middleware';

const LISTEN_URL = process.env.LISTEN_URL || 'http://127.0.0.1:8144';
const headers = () => ({ 'X-Hub-Service-Token': process.env.HUB_SERVICE_TOKEN || '' });
const hour = (value: any) => Number.isInteger(value) && value >= 0 && value <= 23;

async function readListenRoom(request: Request, response: Response) {
  const zone = typeof request.query.zone === 'string' ? request.query.zone.trim() : '';
  if (!zone) return response.status(400).send({ error: 'zone required' });
  try {
    const upstream = await axios.get(`${LISTEN_URL}/api/room`, { params: { zone }, headers: headers(), timeout: 4000 });
    response.send(upstream.data);
  } catch {
    response.status(502).send({ error: 'listen service unreachable' });
  }
}

async function setListenRoom(request: Request, response: Response) {
  const { zone, on, quiet } = request.body || {};
  if (typeof zone !== 'string' || !zone.trim()) return response.status(400).send({ error: 'zone required' });
  const body: any = { zone: zone.trim() };
  if (typeof on === 'boolean') body.on = on;
  if (quiet === null) body.quiet = null;
  else if (Array.isArray(quiet) && quiet.length === 2 && hour(quiet[0]) && hour(quiet[1])) body.quiet = quiet;
  else if (quiet !== undefined) return response.status(400).send({ error: 'quiet must be [from, to] hours (0-23) or null' });
  if (body.on === undefined && !('quiet' in body)) return response.status(400).send({ error: 'nothing to change' });
  try {
    const upstream = await axios.post(`${LISTEN_URL}/api/room`, body, { headers: headers(), timeout: 8000 });
    response.send(upstream.data);
  } catch {
    response.status(502).send({ error: 'listen service unreachable' });
  }
}

export function initListenRoutes(app: Express) {
  app.get('/listen/room', requireAuth, readListenRoom);
  app.post('/listen/room', requireAuth, setListenRoom);
}
