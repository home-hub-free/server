/**
 * The assistant in the dashboard: a member types (or dictates) to the house and sees every conversation they had with
 * it, typed here or spoken to a satellite.
 *
 * A turn goes to the reader on the real house (`READER_URL`, nlu/move: the same brain the satellites talk to) with the
 * chat's last lines and the member's identity; the reader acts, reads or asks, and its reply is kept in the hub's own
 * chat store (assistant_chats / assistant_turns). Every route is scoped to `req.user`: nobody chooses whose chats to
 * read. The listen service posts spoken turns with the service token so they show up in the member's history too.
 */
import { Express } from 'express';
import axios from 'axios';
import { requireAuth } from '../auth/middleware';
import { assistantChatsRepo } from '../db';
import { usersRepo } from '../db/users.repo';

const READER_URL = (process.env.READER_URL || 'http://127.0.0.1:8145').replace(/\/$/, '');
const VOICE_STALE_MS = 3 * 60 * 1000;

/** Human-only routes: requireAuth also admits the service token (no req.user); without a member there is no chat. */
function member(request: any): { id: string; name: string } | null {
  const u = request.user;
  return u?.id ? { id: u.id, name: u.displayName || u.username || '' } : null;
}

/** What the reader did this turn, as the key the dashboard shows a chip for (none for plain talk). */
function actionOf(card: any): { tool: string } {
  if (card?.lane !== 'act') return { tool: 'reply' };
  const a = card.action || {};
  const key = String(a.via || a.what || '');
  const map: Record<string, string> = { guests: 'people', persona: 'people', lista: 'track_list', lists: 'track_list', remind: 'calendar',
    recordatorio: 'calendar', calendar: 'calendar', agenda: 'calendar', medios: 'music', media: 'music', avisar: 'notify', relay: 'notify', modo: 'set_device_mode' };
  return { tool: map[key] || 'set_device' };
}

/** Answers that arrive after the turn (a look-up outside the house): appended to the chat when they land, for 90 s. */
function followLate(chatId: string, session: string) {
  const until = Date.now() + 90_000;
  const tick = async () => {
    if (Date.now() > until) return;
    try {
      const r = await axios.get(`${READER_URL}/house/late`, { params: { session }, timeout: 5000 });
      for (const it of r.data?.items || []) if (it?.text) assistantChatsRepo.addTurn(chatId, 'assistant', String(it.text));
    } catch { /* the reader is restarting: try again */ }
    setTimeout(tick, 2000);
  };
  setTimeout(tick, 2000);
}

export function initAssistantChatRoutes(app: Express) {
  app.get('/assistant/chats', requireAuth, (request, response) => {
    const me = member(request);
    if (!me) return response.status(401).send({ error: 'member session required' });
    response.send({ chats: assistantChatsRepo.list(me.id) });
  });

  app.get('/assistant/chats/:id', requireAuth, (request, response) => {
    const me = member(request);
    if (!me) return response.status(401).send({ error: 'member session required' });
    const chat = assistantChatsRepo.get(request.params.id, me.id);
    if (!chat) return response.status(404).send({ error: 'no such chat' });
    const { offer: _offer, ...shown } = chat;
    response.send({ chat: shown });
  });

  app.post('/assistant/chats/close', requireAuth, (request, response) => {
    const me = member(request);
    if (!me) return response.status(401).send({ error: 'member session required' });
    assistantChatsRepo.closeLive(me.id);
    response.send({ ok: true });
  });

  app.delete('/assistant/chats/:id', requireAuth, (request, response) => {
    const me = member(request);
    if (!me) return response.status(401).send({ error: 'member session required' });
    response.send({ ok: assistantChatsRepo.remove(request.params.id, me.id) });
  });

  // One turn typed (or dictated) in the dashboard.
  app.post('/assistant/ask', requireAuth, async (request, response) => {
    const me = member(request);
    if (!me) return response.status(401).send({ error: 'member session required' });
    const text = String(request.body?.text || '').trim();
    const zone = String(request.body?.zone || '').trim() || undefined;
    if (!text) return response.status(400).send({ error: 'text required' });
    const chat = assistantChatsRepo.live(me.id, 'dashboard', text);
    const conv = [...chat.turns.slice(-13).map((t) => ({ who: t.role === 'assistant' ? 'house' : 'person', text: t.content })), { who: 'person', text }];
    const meta = { house: 'sim', session: `dash-${chat.id}`, page: 'dashboard', seq: chat.turns.length + 1, speaker: { id: me.id, name: me.name, room: zone ?? null } };
    try {
      const r = await axios.post(`${READER_URL}/turn`, { conv, offer: chat.offer ?? null, gate: 'net', meta }, { timeout: 60_000 });
      if (r.data?.error) throw new Error(String(r.data.error));
      const speech = String(r.data?.reply || '').trim();
      const card = r.data?.card || {};
      assistantChatsRepo.addTurn(chat.id, 'user', text, me.name);
      if (speech) assistantChatsRepo.addTurn(chat.id, 'assistant', speech, undefined, r.data?.offer ?? null);
      if (card.fixed_reply || card.claude) followLate(chat.id, meta.session);
      response.send({ speech, action: actionOf(card), chatId: chat.id });
    } catch {
      response.status(502).send({ error: 'the house did not answer' });
    }
  });

  // A turn spoken to a satellite by a known member (posted by the listen service with the service token).
  app.post('/assistant/voice-turn', requireAuth, (request, response) => {
    if ((request as any).user) return response.status(403).send({ error: 'service only' });
    const { userId, zone, said, reply } = request.body || {};
    const u = userId ? usersRepo.getById(String(userId)) : undefined;
    if (!u || !said) return response.status(400).send({ error: 'userId (a member) and said required' });
    const chat = assistantChatsRepo.live(u.id, 'voice', String(said), String(zone || '') || undefined, VOICE_STALE_MS);
    assistantChatsRepo.addTurn(chat.id, 'user', String(said), u.displayName || u.username);
    if (reply) assistantChatsRepo.addTurn(chat.id, 'assistant', String(reply));
    response.send({ ok: true, chatId: chat.id });
  });
}
