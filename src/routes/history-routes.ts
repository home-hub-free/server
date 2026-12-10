import { Express, Request, Response } from "express";
import { requireAuth } from "../auth/middleware";
import { historyBetween } from "../db/history.repo";

function readHistory(req: Request, res: Response) {
  const to = req.query.to ? new Date(String(req.query.to)) : new Date();
  const from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - 86_400_000);
  if (Number.isNaN(+to) || Number.isNaN(+from) || from >= to) return res.status(400).json({ ok: false, error: "from and to must be times, from before to" });
  const nodes = req.query.nodes ? String(req.query.nodes).split(",").map((node) => node.trim()).filter(Boolean) : [];
  const out = historyBetween({ nodes, channel: req.query.channel ? String(req.query.channel) : undefined, from: from.toISOString(), to: to.toISOString(), limit: req.query.limit ? Number(req.query.limit) : undefined });
  return res.json({ ok: true, from: from.toISOString(), to: to.toISOString(), ...out });
}

/**
 * GET /history — what devices and sensors did (`node_history`): `?nodes=id,id` (all when left out), `&channel=`,
 * `&from=` and `&to=` (ISO times; the last 24 hours when left out), `&limit=`. Rows oldest first, plus `before`: each
 * channel's last change before `from`. Not open like the other reads: a year of presence sensors says when each room
 * was occupied, so it takes a member's session or the service token (the harness's `history` tool).
 */
export function initHistoryRoutes(app: Express) {
  app.get("/history", requireAuth, readHistory);
}
