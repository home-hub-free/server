import { Express, Request, Response } from "express";
import { requireAuth } from "../auth/middleware";
import { findNode } from "../handlers/node.handler";
import { batteryReport } from "../power/battery-report";
import { liveWakeWant } from "../power/wake-want.live";

const LAT = Number(process.env.WEATHER_LATITUDE || "20.5888");
const LNG = Number(process.env.WEATHER_LONGITUDE || "-100.3899");

function readBatteryReport(req: Request, res: Response) {
  const days = Math.max(1, Math.min(365, Math.round(Number(req.query.days ?? 7)) || 7));
  const boards = batteryReport({
    node: req.query.node ? String(req.query.node) : undefined,
    days, now: new Date(), lat: LAT, lng: LNG, detail: req.query.detail === "1" || req.query.detail === "true",
    live: (id) => {
      const node = findNode(id);
      if (!node) return undefined;
      const want = liveWakeWant(node);
      return { zone: node.zone || undefined, batteryAt: node.batteryAt, sleepS: node.sleepS, wantS: want.s, wantWhy: want.why };
    },
  });
  return res.json({ ok: true, days, flagged: boards.filter((board) => board.flag).map((board) => board.board), boards });
}

/**
 * GET /battery-report — how each battery board lives on its sun (`power/battery-report.ts`): per board what a
 * day's sun puts in and a night takes out, a month-by-month summary, how many days its charge lasts with no sun,
 * and `flag` on a board whose spot does not keep up (`short`) or that went quiet (`silent`). `?node=` one board
 * (a board's MAC or any of its sensor ids), `&days=` how far back (7 when left out, up to 365: the history keeps a
 * year), `&detail=1` adds each day and night. Behind a member's session or the service token, like `/history`.
 */
export function initBatteryRoutes(app: Express) {
  app.get("/battery-report", requireAuth, readBatteryReport);
}
