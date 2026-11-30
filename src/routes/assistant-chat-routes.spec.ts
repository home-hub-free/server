/**
 * The assistant routes: a member's turn goes to the reader and lands in the hub's chat store.
 *   1. every route is scoped to req.user (the verified member), never to anything the caller sent;
 *   2. a service-token caller (requireAuth passes, no req.user) cannot read or ask as a member;
 *   3. /assistant/ask sends the chat's lines + the member's identity to the reader and keeps both turns;
 *   4. /assistant/voice-turn is for the service only and files the spoken turn under that member.
 * In-memory SQLite (NODE_ENV=test); the reader (axios) is mocked; handlers are captured off a fake app.
 */
import axios from 'axios';

jest.mock('axios');
jest.mock('../auth/middleware', () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
}));

import { initAssistantChatRoutes } from './assistant-chat-routes';
import { usersRepo } from '../db/users.repo';

const mockedAxios = axios as jest.Mocked<typeof axios>;

type Handler = (req: any, res: any) => any;
const handlers: Record<string, Handler> = {};
const fakeApp: any = {
  get: (path: string, _auth: any, h: Handler) => (handlers[`GET ${path}`] = h),
  post: (path: string, _auth: any, h: Handler) => (handlers[`POST ${path}`] = h),
  delete: (path: string, _auth: any, h: Handler) => (handlers[`DELETE ${path}`] = h),
};
initAssistantChatRoutes(fakeApp);

function fakeRes() {
  const res: any = { statusCode: 200 };
  res.status = (s: number) => ((res.statusCode = s), res);
  res.send = (b: any) => ((res.body = b), res);
  return res;
}

const david = usersRepo.create({ username: 'david', password: 'x-test-password', displayName: 'David' });
const ana = usersRepo.create({ username: 'ana', password: 'x-test-password', displayName: 'Ana' });
const as = (u: any, extra: any = {}) => ({ user: u, query: {}, params: {}, body: {}, ...extra });

describe('assistant routes', () => {
  beforeEach(() => mockedAxios.post.mockReset());

  it('sends the turn to the reader with the member\'s identity and keeps both turns', async () => {
    mockedAxios.post.mockResolvedValue({ data: { reply: 'Listo, ya prendí la luz.', card: { lane: 'act', action: { what: 'activar' } }, offer: null } } as any);
    const res = fakeRes();
    await handlers['POST /assistant/ask'](as(david, { body: { text: 'prende la luz', zone: 'oficina' } }), res);
    expect(res.body.speech).toBe('Listo, ya prendí la luz.');
    expect(res.body.action).toEqual({ tool: 'set_device' });
    const [url, body] = mockedAxios.post.mock.calls[0] as any[];
    expect(url).toMatch(/\/turn$/);
    expect(body.conv[body.conv.length - 1]).toEqual({ who: 'person', text: 'prende la luz' });
    expect(body.meta.speaker).toEqual({ id: david.id, name: 'David', room: 'oficina' });

    const list = fakeRes();
    handlers['GET /assistant/chats'](as(david), list);
    expect(list.body.chats).toHaveLength(1);
    expect(list.body.chats[0].turnCount).toBe(2);
    const one = fakeRes();
    handlers['GET /assistant/chats/:id'](as(david, { params: { id: list.body.chats[0].id } }), one);
    expect(one.body.chat.turns.map((t: any) => t.role)).toEqual(['user', 'assistant']);
    expect(one.body.chat.offer).toBeUndefined();
  });

  it('the next turn carries the chat so far', async () => {
    mockedAxios.post.mockResolvedValue({ data: { reply: 'Va.', card: { lane: 'talk' } } } as any);
    await handlers['POST /assistant/ask'](as(david, { body: { text: 'gracias' } }), fakeRes());
    const body = (mockedAxios.post.mock.calls[0] as any[])[1];
    expect(body.conv.map((t: any) => t.who)).toEqual(['person', 'house', 'person']);
  });

  it('a member never sees another member\'s chats', () => {
    const mine = fakeRes();
    handlers['GET /assistant/chats'](as(david), mine);
    const theirs = fakeRes();
    handlers['GET /assistant/chats'](as(ana), theirs);
    expect(theirs.body.chats).toHaveLength(0);
    const peek = fakeRes();
    handlers['GET /assistant/chats/:id'](as(ana, { params: { id: mine.body.chats[0].id } }), peek);
    expect(peek.statusCode).toBe(404);
  });

  it('a caller with no member session is refused', async () => {
    for (const k of ['GET /assistant/chats', 'POST /assistant/chats/close', 'POST /assistant/ask']) {
      const res = fakeRes();
      await handlers[k]({ query: {}, params: {}, body: { text: 'hola' } }, res);
      expect(res.statusCode).toBe(401);
    }
    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it('"new chat" closes the live one; the next turn starts another', async () => {
    mockedAxios.post.mockResolvedValue({ data: { reply: 'Hola.', card: { lane: 'talk' } } } as any);
    handlers['POST /assistant/chats/close'](as(david), fakeRes());
    await handlers['POST /assistant/ask'](as(david, { body: { text: 'hola otra vez' } }), fakeRes());
    const list = fakeRes();
    handlers['GET /assistant/chats'](as(david), list);
    expect(list.body.chats).toHaveLength(2);
    expect(list.body.chats.filter((c: any) => !c.closedAt)).toHaveLength(1);
  });

  it('the reader failing is a 502 and nothing is stored', async () => {
    mockedAxios.post.mockRejectedValue(new Error('down'));
    const res = fakeRes();
    await handlers['POST /assistant/ask'](as(ana, { body: { text: 'hola' } }), res);
    expect(res.statusCode).toBe(502);
    const list = fakeRes();
    handlers['GET /assistant/chats'](as(ana), list);
    expect(list.body.chats.every((c: any) => c.turnCount === 0)).toBe(true);
  });

  it('a spoken turn is filed under the member by the service only', () => {
    const asMember = fakeRes();
    handlers['POST /assistant/voice-turn'](as(david, { body: { userId: ana.id, zone: 'cocina', said: 'x' } }), asMember);
    expect(asMember.statusCode).toBe(403);
    const ok = fakeRes();
    handlers['POST /assistant/voice-turn']({ query: {}, params: {}, body: { userId: ana.id, zone: 'cocina', said: '¿va a llover?', reply: 'No parece.' } }, ok);
    expect(ok.body.ok).toBe(true);
    const list = fakeRes();
    handlers['GET /assistant/chats'](as(ana), list);
    const voice = list.body.chats.find((c: any) => c.surface === 'voice');
    expect(voice.zone).toBe('cocina');
    expect(voice.turnCount).toBe(2);
  });

  it('deleting is scoped to the owner', () => {
    const list = fakeRes();
    handlers['GET /assistant/chats'](as(david), list);
    const id = list.body.chats[0].id;
    const no = fakeRes();
    handlers['DELETE /assistant/chats/:id'](as(ana, { params: { id } }), no);
    expect(no.body.ok).toBe(false);
    const yes = fakeRes();
    handlers['DELETE /assistant/chats/:id'](as(david, { params: { id } }), yes);
    expect(yes.body.ok).toBe(true);
  });
});
