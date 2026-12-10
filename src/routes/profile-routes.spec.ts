/* The dashboard's door to the members' cards: a person's own session is required, the owner reads
 * every card and any other member only their own, and the hub forwards with the service token. */
jest.mock('axios');
jest.mock('../auth/middleware', () => ({
  requireMember: (req: any, res: any, next: any) => {
    const id = req.headers['x-test-user'];
    if (!id) return res.status(401).send({ error: 'unauthorized' });
    req.user = { id, username: id, displayName: id }; next();
  },
  isOwner: (user: any) => user?.id === 'david',
}));
import axios from 'axios';
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import { initProfileRoutes } from './profile-routes';

const mocked = axios as jest.Mocked<typeof axios>;
let server: http.Server; let base = '';

function call(method: string, path: string, body?: any, user?: string): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(base + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}) } }, (res) => {
      let raw = ''; res.on('data', (chunk) => (raw += chunk)); res.on('end', () => resolve({ status: res.statusCode || 0, json: raw ? JSON.parse(raw) : null }));
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}

beforeAll((done) => {
  process.env.HUB_SERVICE_TOKEN = 'tok';
  const app = express(); app.use(express.json()); initProfileRoutes(app);
  server = app.listen(0, () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; done(); });
});
afterAll((done) => { server.close(done); });
beforeEach(() => { mocked.get.mockReset(); mocked.post.mockReset(); });

test('the cards need a signed-in member', async () => {
  expect((await call('GET', '/profiles')).status).toBe(401);
  expect((await call('POST', '/profiles/forget', { kind: 'seen', id: 1 })).status).toBe(401);
  expect(mocked.get).not.toHaveBeenCalled();
});

test('the owner reads every card', async () => {
  mocked.get.mockResolvedValue({ data: { profiles: [{ id: 'david' }, { id: 'ana' }], need: 3 } } as any);
  const result = await call('GET', '/profiles', undefined, 'david');
  expect(result.json.profiles).toHaveLength(2);
  expect(mocked.get.mock.calls[0][1]).toMatchObject({ params: {}, headers: { 'X-Hub-Service-Token': 'tok' } });
});

test('any other member reads only their own', async () => {
  mocked.get.mockResolvedValue({ data: { profiles: [{ id: 'ana' }], need: 3 } } as any);
  await call('GET', '/profiles', undefined, 'ana');
  expect(mocked.get.mock.calls[0][1]).toMatchObject({ params: { who: 'ana' } });
});

test('a member throws out only what is on their own card', async () => {
  mocked.post.mockResolvedValue({ data: { ok: true } } as any);
  await call('POST', '/profiles/forget', { kind: 'word', id: 4, who: 'david' }, 'ana');
  expect(mocked.post.mock.calls[0][1]).toEqual({ kind: 'word', id: 4, who: 'ana' });
  await call('POST', '/profiles/forget', { kind: 'seen', id: 7 }, 'david');
  expect(mocked.post.mock.calls[1][1]).toEqual({ kind: 'seen', id: 7 });
  await call('POST', '/profiles/forget', { kind: 'birthday', id: 2 }, 'ana');   // the birthday Catalina keeps
  expect(mocked.post.mock.calls[2][1]).toEqual({ kind: 'birthday', id: 2, who: 'ana' });
});

test('a forget with no kind or id is refused', async () => {
  expect((await call('POST', '/profiles/forget', { kind: 'fact', id: 1 }, 'david')).status).toBe(400);
  expect((await call('POST', '/profiles/forget', { kind: 'seen' }, 'david')).status).toBe(400);
  expect(mocked.post).not.toHaveBeenCalled();
});
