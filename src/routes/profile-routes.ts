/**
 * Each member's card: how they prefer to deal with the house (nlu/profiles.py, kept by the listen
 * service, :8144). The hub is the door and decides who sees whose: the owner (`HUB_OWNER`) reads
 * every card, any other member only their own. The owner's reading of the others' cards is for
 * the time before anything uses them (David, 2026-12-02); the change that first uses a card ends it. The service token does not pass: a card is read
 * by a person.
 *
 *   GET  /profiles          → { profiles: [card…], need }   (the owner: everyone's; a member: theirs)
 *   POST /profiles/forget   { kind: "seen" | "word" | "birthday", id }   one thing the house noted is thrown out
 */
import { Express, Request, Response } from 'express';
import axios from 'axios';
import { isOwner, requireMember } from '../auth/middleware';

const LISTEN_URL = process.env.LISTEN_URL || 'http://127.0.0.1:8144';
const headers = () => ({ 'X-Hub-Service-Token': process.env.HUB_SERVICE_TOKEN || '' });

async function readProfiles(request: Request, response: Response) {
  const user = request.user!;
  try {
    const upstream = await axios.get(`${LISTEN_URL}/api/profiles`, { params: isOwner(user) ? {} : { who: user.id }, headers: headers(), timeout: 5000 });
    response.send(upstream.data);
  } catch {
    response.status(502).send({ error: 'listen service unreachable' });
  }
}

async function forgetProfileNote(request: Request, response: Response) {
  const user = request.user!; const { kind, id } = request.body || {};
  if (!['seen', 'word', 'birthday'].includes(kind) || !Number.isInteger(id)) return response.status(400).send({ error: 'kind (seen | word | birthday) and id required' });
  try {
    // A member throws out only what is on their own card; the owner, on any.
    const upstream = await axios.post(`${LISTEN_URL}/api/profiles/forget`, { kind, id, ...(isOwner(user) ? {} : { who: user.id }) }, { headers: headers(), timeout: 5000 });
    response.send(upstream.data);
  } catch {
    response.status(502).send({ error: 'listen service unreachable' });
  }
}

export function initProfileRoutes(app: Express) {
  app.get('/profiles', requireMember, readProfiles);
  app.post('/profiles/forget', requireMember, forgetProfileNote);
}
