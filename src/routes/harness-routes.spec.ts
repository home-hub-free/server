/**
 * The agent harness door: it runs shell commands on this machine, so it opens for the owner's own session and for
 * nobody else. In-memory SQLite (NODE_ENV=test); the guard is the real one.
 */
process.env.HUB_SERVICE_TOKEN = 'test-service-token';

import { requireOwner, isOwner } from '../auth/middleware';
import { usersRepo } from '../db/users.repo';
import { initHarnessRoutes } from './harness-routes';

const david = usersRepo.create({ username: 'david', password: 'x-test-password', displayName: 'David' });
const ana = usersRepo.create({ username: 'ana', password: 'x-test-password', displayName: 'Ana' });

function ask(headers: Record<string, string>) {
  const req: any = { headers };
  const res: any = { statusCode: 200 };
  res.status = (s: number) => ((res.statusCode = s), res);
  res.json = (b: any) => ((res.body = b), res);
  let passed = false;
  requireOwner(req, res, () => (passed = true));
  return { passed, status: res.statusCode, user: req.user };
}

describe('the harness door', () => {
  it('opens for the owner signed in', () => {
    const r = ask({ authorization: `Bearer ${usersRepo.createSession(david.id)}` });
    expect(r.passed).toBe(true);
    expect(r.user.id).toBe('david');
  });

  it('refuses another member with 403', () => {
    const r = ask({ authorization: `Bearer ${usersRepo.createSession(ana.id)}` });
    expect(r.passed).toBe(false);
    expect(r.status).toBe(403);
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

  it('puts every harness route behind that guard', () => {
    const seen: any[] = [];
    initHarnessRoutes({ all: (path: string, guard: any) => seen.push([path, guard]) } as any);
    expect(seen).toEqual([['/harness/*', requireOwner]]);
  });
});
