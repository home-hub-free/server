/**
 * Catalina's door in the dashboard: it opens for a signed-in household member and for nobody else, tells the harness
 * who is asking, and reaches only the dashboard's own routes. In-memory SQLite (NODE_ENV=test); the guard is the real one.
 */
process.env.HUB_SERVICE_TOKEN = 'test-service-token';

import http from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import { requireMember, isOwner } from '../auth/middleware';
import { usersRepo } from '../db/users.repo';

const david = usersRepo.create({ username: 'david', password: 'x-test-password', displayName: 'David' });
const ana = usersRepo.create({ username: 'ana', password: 'x-test-password', displayName: 'Ana María' });

function ask(headers: Record<string, string>) {
  const req: any = { headers };
  const res: any = { statusCode: 200 };
  res.status = (status: number) => ((res.statusCode = status), res);
  res.json = (body: any) => ((res.body = body), res);
  let passed = false;
  requireMember(req, res, () => (passed = true));
  return { passed, status: res.statusCode, user: req.user };
}

describe("Catalina's door", () => {
  it('opens for any member signed in', () => {
    for (const user of [david, ana]) {
      const result = ask({ authorization: `Bearer ${usersRepo.createSession(user.id)}` });
      expect(result.passed).toBe(true);
      expect(result.user.id).toBe(user.id);
    }
  });

  it('refuses a request with no session with 401', () => {
    expect(ask({})).toMatchObject({ passed: false, status: 401 });
    expect(ask({ authorization: 'Bearer not-a-token' })).toMatchObject({ passed: false, status: 401 });
  });

  it('does not open for the service token', () => {
    expect(ask({ 'x-hub-service-token': 'test-service-token' })).toMatchObject({ passed: false, status: 401 });
  });

  it('knows who the owner is', () => {
    expect(isOwner(david)).toBe(true);
    expect(isOwner(ana)).toBe(false);
    expect(isOwner(undefined)).toBe(false);
  });

  describe('piped to the harness', () => {
    const seen: { url: string; headers: http.IncomingHttpHeaders }[] = [];
    let harness: http.Server, hub: http.Server, base = '';

    beforeAll(async () => {
      harness = http.createServer((req, res) => { seen.push({ url: req.url || '', headers: req.headers }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
      await new Promise<void>((done) => harness.listen(0, '127.0.0.1', done));
      process.env.HARNESS_URL = `http://127.0.0.1:${(harness.address() as AddressInfo).port}`;
      const { initHarnessRoutes } = await import('./harness-routes');
      const app = express(); initHarnessRoutes(app);
      hub = app.listen(0, '127.0.0.1');
      await new Promise<void>((done) => hub.once('listening', done));
      base = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
    });
    afterAll(() => { harness.close(); hub.close(); });

    const as = (user: { id: string }, path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number }>((resolve, reject) => {
        http.get(base + path, { headers: { authorization: `Bearer ${usersRepo.createSession(user.id)}`, ...headers } }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode || 0 })); }).on('error', reject);
      });

    it('names the member to the harness, and never passes on a name the browser sent', async () => {
      seen.length = 0;
      const result = await as(ana, '/harness/sessions?voice=1', { 'x-hub-user-id': 'david', 'x-hub-user-owner': '1' });
      expect(result.status).toBe(200);
      expect(seen[0].url).toBe('/sessions?voice=1');
      expect(seen[0].headers['x-hub-user-id']).toBe('ana');
      expect(seen[0].headers['x-hub-user-name']).toBe(encodeURIComponent('Ana María'));
      expect(seen[0].headers['x-hub-user-owner']).toBe('0');
      expect(seen[0].headers['x-hub-service-token']).toBe('test-service-token');
      expect(seen[0].headers.authorization).toBeUndefined();
    });

    it('marks the owner', async () => {
      seen.length = 0;
      await as(david, '/harness/info');
      expect(seen[0].headers['x-hub-user-owner']).toBe('1');
    });

    it("lets a laptop's answers to the machine's tools through", async () => {
      seen.length = 0;
      expect((await as(david, '/harness/sessions/abc/remote')).status).toBe(200);
      expect(seen.map((request) => request.url)).toEqual(['/sessions/abc/remote']);
    });

    it('lets dev mode through (the harness lets only the owner switch it)', async () => {
      seen.length = 0;
      expect((await as(david, '/harness/devmode')).status).toBe(200);
      expect(seen.map((request) => request.url)).toEqual(['/devmode']);
    });

    it('lets the box view through (`catalina status`; the harness shows it only to the owner)', async () => {
      seen.length = 0;
      expect((await as(david, '/harness/box')).status).toBe(200);
      expect(seen.map((request) => request.url)).toEqual(['/box']);
    });

    it("does not reach a room's door or anything else of the harness", async () => {
      seen.length = 0;
      for (const path of ['/harness/house/turn', '/harness/house/reset', '/harness/health', '/harness/sessions/abc/unknown']) expect((await as(david, path)).status).toBe(404);
      expect(seen).toEqual([]);
    });
  });
});
