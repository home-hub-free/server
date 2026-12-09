import { Express, Request } from "express";
import { isOwner, requireAuth, requireMember } from "../auth/middleware";
import { phonesRepo } from "../db/phones.repo";
import { usersRepo } from "../db/users.repo";
import { AWAY_AFTER_MS } from "../home/home";
import { homeNow, pair, seenOn, setStays, unpair } from "../home/driver";

/** The address a request came from. Behind the box's own nginx it is the `X-Real-IP` nginx wrote; that header is only
 *  believed from the box itself. */
export function clientIp(req: Request): string {
  const remote = String(req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  const real = req.headers["x-real-ip"];
  const local = remote === "127.0.0.1" || remote === "::1";
  return (local && typeof real === "string" && real.trim()) || remote;
}

const phoneKind = (ua: unknown): string => (/iPhone/.test(String(ua)) ? "iPhone" : /Android/.test(String(ua)) ? "Android" : "");

/**
 * Who is home (src/home/, docs/plans/HOME_AWAY.md).
 *  - GET /home: each member home, away or unknown, and the house occupied, empty or unknown (a session or the service
 *    token). Opened by a paired member from a phone, it also lets the pairing follow a phone whose address changed.
 *  - POST /home/phone: the signed-in member pairs the phone the request comes from. DELETE removes it (the owner may
 *    name another member with `?user=`).
 *  - POST /home/stays `{on, who?}`: someone with no phone stays in the house; it is occupied until a member is back.
 *  - GET /home/record?days=: the owner's alone. Each paired phone's silences, the record the away wait is set from.
 */
export function initHomeRoutes(app: Express): void {
  app.get("/home", requireAuth, (req, res) => {
    const kind = phoneKind(req.headers["user-agent"]);
    if (req.user && kind) void seenOn(req.user.id, clientIp(req)).catch(() => {});
    res.json({ ok: true, watching: !!homeNow(), home: homeNow() });
  });

  app.post("/home/phone", requireMember, async (req, res) => {
    const kind = phoneKind(req.headers["user-agent"]);
    if (!kind) return res.status(400).json({ ok: false, error: "Abre el panel en tu teléfono para vincularlo." });
    const out = await pair(req.user!.id, clientIp(req), kind);
    if (out.ok === false) {
      const error = out.why === "taken" ? "Este teléfono ya está vinculado a otra persona de la casa." : "Conéctate al Wi-Fi de la casa para vincular este teléfono.";
      return res.status(out.why === "taken" ? 409 : 400).json({ ok: false, error });
    }
    return res.json({ ok: true, home: homeNow() });
  });

  app.delete("/home/phone", requireMember, (req, res) => {
    const other = typeof req.query.user === "string" ? req.query.user : "";
    if (other && other !== req.user!.id && !isOwner(req.user)) return res.status(403).json({ ok: false, error: "forbidden" });
    unpair(other || req.user!.id);
    return res.json({ ok: true, home: homeNow() });
  });

  app.post("/home/stays", requireAuth, (req, res) => {
    const on = req.body?.on !== false;
    res.json({ ok: true, home: setStays(on, typeof req.body?.who === "string" ? req.body.who : "") });
  });

  app.get("/home/record", requireMember, (req, res) => {
    if (!isOwner(req.user)) return res.status(403).json({ ok: false, error: "forbidden" });
    const days = Math.max(1, Math.min(60, Math.round(Number(req.query.days ?? 7)) || 7));
    const now = Date.now();
    const from = new Date(now - days * 86_400_000).toISOString();
    const gaps = phonesRepo.gapsSince(from);
    const names = new Map(usersRepo.list().map((u) => [u.id, u.displayName]));
    const phones = phonesRepo.all().map((p) => {
      const mine = gaps.filter((g) => g.user_id === p.user_id).map((g) => {
        const s = Math.round(((g.to_ts ? Date.parse(g.to_ts) : now) - Date.parse(g.from_ts)) / 1000);
        return { from: g.from_ts, to: g.to_ts, seconds: s, seenInside: !!g.seen_inside };
      });
      const short = mine.filter((g) => g.seconds * 1000 < AWAY_AFTER_MS);
      return {
        user: p.user_id, name: names.get(p.user_id) ?? p.user_id, label: p.label, pairedAt: p.paired_at, lastAnswer: p.last_answer,
        // Silences shorter than the away wait: the phone was most likely home and slow to answer.
        blips: short.length,
        longestBlipS: short.reduce((m, g) => Math.max(m, g.seconds), 0),
        // Silences past the away wait: the person was out — or, with seenInside, in the house (the phone alone was wrong).
        outs: mine.length - short.length,
        wrongAways: mine.filter((g) => g.seenInside).length,
        gaps: mine,
      };
    });
    return res.json({ ok: true, days, awayAfterS: AWAY_AFTER_MS / 1000, phones });
  });
}
