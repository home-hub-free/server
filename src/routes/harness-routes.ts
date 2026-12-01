/**
 * The agent harness in the dashboard: Pi running on the house's Gemma with tools that read and change this machine
 * and the house (harness/, a service on 127.0.0.1:8146 that lets in only a caller holding the hub's secret). The hub is its only door, and the
 * door opens for one person: the owner (`HUB_OWNER`, default `david`), signed in. Everyone else gets 403, and the
 * service token does not pass either (the harness itself holds it).
 *
 * Requests are piped through as they come (a prompt may carry images; the conversation's events are a long-lived
 * event stream), so this is mounted before the JSON body parser.
 */
import { Express, Request, Response } from 'express';
import http from 'http';
import { requireOwner } from '../auth/middleware';

const HARNESS = new URL(process.env.HARNESS_URL || 'http://127.0.0.1:8146');

export function initHarnessRoutes(app: Express) {
  app.all('/harness/*', requireOwner, (req: Request, res: Response) => {
    const upstream = http.request(
      {
        host: HARNESS.hostname,
        port: HARNESS.port,
        method: req.method,
        path: req.originalUrl.replace(/^\/harness/, ''),
        // The owner's own headers stop here; the harness is shown the hub's secret instead (it lets no other caller in).
        headers: { 'content-type': req.headers['content-type'] || 'application/json', ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}), accept: req.headers.accept || '*/*', 'x-hub-service-token': process.env.HUB_SERVICE_TOKEN || '' },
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
