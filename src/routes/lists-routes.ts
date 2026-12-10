import { Express } from "express";
import { listsRepo, REMOVED_HOW } from "../db/lists.repo";
import { requireAuth } from "../auth/middleware";

/**
 * /lists — the household's named lists and notes. Reads stay open like every other hub GET; writes need a
 * signed-in member OR the service token (the voice path), so the dashboard and voice share one surface.
 * `POST /lists/items` creates the list when it does not exist yet ("apunta leche en la del súper");
 * `POST /lists` {name} makes an empty one.
 */
/** The dashboard socket mirror: any list change → `lists-update`, so an open Listas screen refreshes
 * (a thing noted by voice appears without a reload). */
function changed(list?: string) {
  try {
    const { io } = require("../handlers/websockets.handler");
    io?.emit("lists-update", { list, at: new Date().toISOString() });
  } catch {
    // sockets not up (tests / early boot) — nothing to mirror to
  }
}

export function initListsRoutes(app: Express) {
  app.get("/lists", (_req, res) => res.json({ ok: true, lists: listsRepo.list() }));

  // Every item a list ever held and how it left (`?list=` one list). Open like every hub GET: item names only.
  app.get("/lists/history", (req, res) => res.json({ ok: true, history: listsRepo.history(req.query.list ? String(req.query.list) : undefined) }));

  app.get("/lists/:id", (req, res) => {
    const list = listsRepo.get(String(req.params.id));
    return list ? res.json({ ok: true, list: list }) : res.status(404).json({ ok: false, error: "not found" });
  });

  // A list made on purpose, still empty («crea una lista de mandado», the dashboard's «Lista nueva»).
  app.post("/lists", requireAuth, (req, res) => {
    try {
      const list = listsRepo.ensure(String(req.body?.name ?? ""));
      changed(list.id);
      return res.json({ ok: true, list: list });
    } catch (error: any) {
      return res.status(400).json({ ok: false, error: error.message });
    }
  });

  app.post("/lists/items", requireAuth, (req, res) => {
    const { list, text, by } = req.body || {};
    // Who added it: a signed-in member is named by the hub itself; an internal caller (service token) says who it is.
    const who = (req as any).user?.id ? String((req as any).user.id) : by ? String(by).slice(0, 40) : "service";
    try {
      const out = listsRepo.addItem(String(list || "pendientes"), String(text ?? ""), who);
      changed(String(list || "pendientes"));
      return res.json({ ok: true, ...out });
    } catch (error: any) {
      return res.status(400).json({ ok: false, error: error.message });
    }
  });

  app.delete("/lists/items/:itemId", requireAuth, (req, res) => {
    // How it left: `?how=done|removed|undone`. Unsaid, a member's removal is the dashboard's check mark (done) and an
    // internal caller's is a plain take-off (removed).
    const asked = String(req.query?.how ?? "");
    const how = (REMOVED_HOW as readonly string[]).includes(asked) ? asked : (req as any).user?.id ? "done" : "removed";
    const ok = listsRepo.removeItem(Number(req.params.itemId), how);
    if (ok) changed();
    return res.status(ok ? 200 : 404).json({ ok });
  });

  app.delete("/lists/:id/items", requireAuth, (req, res) => {
    const list = listsRepo.get(String(req.params.id));
    if (!list) return res.status(404).json({ ok: false, error: "not found" });
    const removed = listsRepo.clear(list.id);
    changed(list.id);
    return res.json({ ok: true, removed });
  });

  app.delete("/lists/:id", requireAuth, (req, res) => {
    const ok = listsRepo.remove(String(req.params.id));
    if (ok) changed(String(req.params.id));
    return res.status(ok ? 200 : 404).json({ ok });
  });
}
