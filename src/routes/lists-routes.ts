import { Express } from "express";
import { listsRepo } from "../db/lists.repo";
import { requireAuth } from "../auth/middleware";

/**
 * /lists — the household's named lists and notes. Reads stay open like every other hub GET; writes need a
 * signed-in member OR the service token (the voice path), so the dashboard and voice share one surface.
 * `POST /lists/items` creates the list when it does not exist yet ("apunta leche en la del súper").
 */
export function initListsRoutes(app: Express) {
  app.get("/lists", (_req, res) => res.json({ ok: true, lists: listsRepo.list() }));

  app.get("/lists/:id", (req, res) => {
    const l = listsRepo.get(String(req.params.id));
    return l ? res.json({ ok: true, list: l }) : res.status(404).json({ ok: false, error: "not found" });
  });

  app.post("/lists/items", requireAuth, (req, res) => {
    const { list, text } = req.body || {};
    try {
      return res.json({ ok: true, ...listsRepo.addItem(String(list || "pendientes"), String(text ?? "")) });
    } catch (e: any) {
      return res.status(400).json({ ok: false, error: e.message });
    }
  });

  app.delete("/lists/items/:itemId", requireAuth, (req, res) => {
    const ok = listsRepo.removeItem(Number(req.params.itemId));
    return res.status(ok ? 200 : 404).json({ ok });
  });

  app.delete("/lists/:id/items", requireAuth, (req, res) => {
    const l = listsRepo.get(String(req.params.id));
    if (!l) return res.status(404).json({ ok: false, error: "not found" });
    return res.json({ ok: true, removed: listsRepo.clear(l.id) });
  });

  app.delete("/lists/:id", requireAuth, (req, res) => {
    const ok = listsRepo.remove(String(req.params.id));
    return res.status(ok ? 200 : 404).json({ ok });
  });
}
