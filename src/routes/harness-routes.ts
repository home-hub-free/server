/**
 * Catalina in the dashboard: the house's brain (harness/, a service on 127.0.0.1:8146 that lets in only a caller
 * holding the hub's secret), typed to by a signed-in household member. The hub is the dashboard's only door to it.
 *
 * The harness does not know who anybody is: the hub tells it, in three headers it writes itself (nothing the
 * browser sent is passed on). The harness then gives each member their own conversations, and the owner
 * (`HUB_OWNER`, default `david`) what is the owner's alone: the machine's tools, the harness's files and the rooms'
 * spoken conversations. The service token does not open this door (the harness itself holds it), and only the
 * dashboard's own routes are piped: a room's door (`/house/*`) is never reachable from here.
 *
 * Requests are piped through as they come (a message may carry images; a conversation's events are a long-lived
 * event stream), so this is mounted before the JSON body parser.
 */
import { Express, Request, Response } from 'express';
import http from 'http';
import { isOwner, requireMember } from '../auth/middleware';

const HARNESS = new URL(process.env.HARNESS_URL || 'http://127.0.0.1:8146');
/** What the dashboard (and the `catalina` command, harness/cli/catalina) may reach in the harness. `remote`: a laptop's
 *  answer to one operation of the machine's tools (harness/src/laptop.ts). `devmode`: `catalina dev on|off` (the harness lets
 *  only the owner switch it, harness/src/devmode.ts). `box`: `catalina status`, what the box is doing (owner only, box.ts). */
export const PIPED = /^\/(info|sessions(\/[\w-]+(\/(events|prompt|warm|abort|approve|settings|compact|remote))?)?|files|file|devmode|box)$/;

export function initHarnessRoutes(app: Express) {
  app.all('/harness/*', requireMember, (req: Request, res: Response) => {
    const path = req.originalUrl.replace(/^\/harness/, '');
    if (!PIPED.test(path.split('?')[0])) return void res.status(404).json({ error: 'not found' });
    const user = req.user!;
    const upstream = http.request(
      {
        host: HARNESS.hostname,
        port: HARNESS.port,
        method: req.method,
        path,
        // The member's own headers stop here; the harness is shown the hub's secret and who is asking.
        headers: {
          'content-type': req.headers['content-type'] || 'application/json',
          ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}),
          accept: req.headers.accept || '*/*',
          'x-hub-service-token': process.env.HUB_SERVICE_TOKEN || '',
          'x-hub-user-id': user.id,
          'x-hub-user-name': encodeURIComponent(user.displayName || user.username),
          'x-hub-user-owner': isOwner(user) ? '1' : '0',
        },
      },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.status(502).json({ error: 'the harness is not running' });
      else res.end();
    });
    // The page closed (or left the tab): end the stream to the harness too, so it stops writing to nobody.
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
}
