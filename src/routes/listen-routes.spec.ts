/* The dashboard's listen-mode door: auth is required, the body is validated, and the hub
 * forwards with the service token (the listen service never sees a member session). */
jest.mock('axios');
jest.mock('../auth/middleware', () => ({
  requireAuth: (req: any, res: any, next: any) => (req.headers['x-test-auth'] ? next() : res.status(401).send({ error: 'login' })),
}));
import axios from 'axios';
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import { initListenRoutes } from './listen-routes';

const mocked = axios as jest.Mocked<typeof axios>;
let server: http.Server; let base = '';

function call(method: string, path: string, body?: any, auth = true): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(base + path, { method, headers: { 'content-type': 'application/json', ...(auth ? { 'x-test-auth': '1' } : {}) } }, (res) => {
      let raw = ''; res.on('data', (chunk) => (raw += chunk)); res.on('end', () => resolve({ status: res.statusCode || 0, json: raw ? JSON.parse(raw) : null }));
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}

beforeAll((done) => {
  process.env.HUB_SERVICE_TOKEN = 'tok';
  const app = express(); app.use(express.json()); initListenRoutes(app);
  server = app.listen(0, () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; done(); });
});
afterAll((done) => { server.close(done); });
beforeEach(() => { mocked.get.mockReset(); mocked.post.mockReset(); });

test('reading a room needs a signed-in member', async () => {
  expect((await call('GET', '/listen/room?zone=sala', undefined, false)).status).toBe(401);
  expect(mocked.get).not.toHaveBeenCalled();
});

test('a read is forwarded with the service token', async () => {
  mocked.get.mockResolvedValue({ data: { zone: 'sala', on: true } } as any);
  const result = await call('GET', '/listen/room?zone=sala');
  expect(result.json).toEqual({ zone: 'sala', on: true });
  expect(mocked.get.mock.calls[0][1]).toMatchObject({ params: { zone: 'sala' }, headers: { 'X-Hub-Service-Token': 'tok' } });
});

test('a write forwards only what is valid', async () => {
  mocked.post.mockResolvedValue({ data: { zone: 'sala', on: false } } as any);
  await call('POST', '/listen/room', { zone: 'sala', on: false, quiet: [19, 9], extra: 'x' });
  expect(mocked.post.mock.calls[0][1]).toEqual({ zone: 'sala', on: false, quiet: [19, 9] });
  await call('POST', '/listen/room', { zone: 'sala', quiet: null });
  expect(mocked.post.mock.calls[1][1]).toEqual({ zone: 'sala', quiet: null });
});

test('bad hours and empty changes are refused', async () => {
  expect((await call('POST', '/listen/room', { zone: 'sala', quiet: [25, 9] })).status).toBe(400);
  expect((await call('POST', '/listen/room', { zone: 'sala' })).status).toBe(400);
  expect((await call('POST', '/listen/room', { on: true })).status).toBe(400);
  expect(mocked.post).not.toHaveBeenCalled();
});

test('the listen service being down is a 502, not a crash', async () => {
  mocked.get.mockRejectedValue(new Error('ECONNREFUSED'));
  expect((await call('GET', '/listen/room?zone=sala')).status).toBe(502);
});
