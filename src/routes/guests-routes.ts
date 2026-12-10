import { Express, Request, Response } from "express";
import { guestsRepo, Treatment } from "../db/guests.repo";
import { usersRepo } from "../db/users.repo";
import { requireAuth } from "../auth/middleware";

/**
 * /guests — the guest registry: people who are not household members but whom the
 * house may need to address, each with a free-text relationship to one or more
 * members ("mamá de David", "vecina de Ana") and a treatment (tú / usted).
 *
 * Reads stay open like every other hub GET (the roster is LAN-local data); writes
 * need a signed-in member OR the service token (the house's brain, the harness, writing by voice). The
 * dashboard and the harness use the SAME routes, so what one surface can set the other
 * can too. `POST /guests/declare` is the idempotent "learn this in one sentence"
 * shape the voice path needs: create-or-update by name plus one relation.
 */
function toTreatment(value: unknown): Treatment | undefined {
  if (value === undefined || value === null) return undefined;
  return value === "tu" || value === "usted" ? value : "";
}

function cleanAliases(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return [];
  return value.map((alias) => String(alias).trim()).filter(Boolean);
}

// List, or resolve one by name/alias (`?name=lupita`). Open read.
function listGuests(req: Request, res: Response) {
  const name = typeof req.query.name === "string" ? req.query.name.trim() : "";
  if (name) return res.json({ ok: true, guest: guestsRepo.findByName(name) ?? null });
  return res.json({ ok: true, guests: guestsRepo.list() });
}

function readGuest(req: Request, res: Response) {
  const guest = guestsRepo.getById(req.params.id);
  if (!guest) return res.status(404).json({ ok: false, error: "not found" });
  return res.json({ ok: true, guest: guest });
}

function createGuest(req: Request, res: Response) {
  const { name, aliases, treatment, notes, relations } = req.body || {};
  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ ok: false, error: "name required" });
  }
  const rels: Array<{ memberId: string; relation: string }> = Array.isArray(relations)
    ? relations.filter((relation: any) => relation && typeof relation.memberId === "string" && typeof relation.relation === "string" && relation.relation.trim())
    : [];
  for (const relation of rels) {
    if (!usersRepo.getById(relation.memberId)) return res.status(404).json({ ok: false, error: `unknown member ${relation.memberId}` });
  }
  try {
    const guest = guestsRepo.create({
      name,
      aliases: cleanAliases(aliases),
      treatment: toTreatment(treatment),
      notes: typeof notes === "string" ? notes : undefined,
      relations: rels,
    });
    return res.status(201).json({ ok: true, guest });
  } catch (err: any) {
    const msg = err?.message || "could not create guest";
    return res.status(/exists/.test(msg) ? 409 : 400).json({ ok: false, error: msg });
  }
}

// Idempotent one-sentence learn (the voice path): create-or-update by name, set one
// relation and/or the treatment. "Lupita es mi mamá" → {name:"Lupita", memberId:<speaker>, relation:"mamá"}.
function declareGuest(req: Request, res: Response) {
  const { name, memberId, relation, treatment, aliases, notes } = req.body || {};
  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ ok: false, error: "name required" });
  }
  const hasRelation = typeof memberId === "string" && memberId && typeof relation === "string" && relation.trim();
  if ((memberId || relation) && !hasRelation) {
    return res.status(400).json({ ok: false, error: "memberId and relation go together" });
  }
  if (hasRelation && !usersRepo.getById(memberId)) {
    return res.status(404).json({ ok: false, error: `unknown member ${memberId}` });
  }
  let guest = guestsRepo.findByName(name);
  let created = false;
  try {
    if (!guest) {
      guest = guestsRepo.create({ name: name.trim(), aliases: cleanAliases(aliases), treatment: toTreatment(treatment), notes: typeof notes === "string" ? notes : undefined });
      created = true;
    } else {
      const patch: { treatment?: Treatment; aliases?: string[]; notes?: string } = {};
      const given = toTreatment(treatment);
      if (given !== undefined) patch.treatment = given;
      const al = cleanAliases(aliases);
      if (al) patch.aliases = [...new Set([...guest.aliases, ...al])];
      if (typeof notes === "string") patch.notes = notes;
      if (Object.keys(patch).length) guest = guestsRepo.update(guest.id, patch) ?? guest;
    }
    if (hasRelation) guest = guestsRepo.setRelation(guest.id, memberId, relation) ?? guest;
    return res.status(created ? 201 : 200).json({ ok: true, created, guest });
  } catch (err: any) {
    return res.status(400).json({ ok: false, error: err?.message || "could not declare guest" });
  }
}

function editGuest(req: Request, res: Response) {
  const { id } = req.params;
  if (!guestsRepo.getById(id)) return res.status(404).json({ ok: false, error: "not found" });
  const { name, aliases, treatment, notes } = req.body || {};
  const guest = guestsRepo.update(id, {
    name: typeof name === "string" ? name : undefined,
    aliases: cleanAliases(aliases),
    treatment: toTreatment(treatment),
    notes: typeof notes === "string" ? notes : undefined,
  });
  return res.json({ ok: true, guest });
}

function removeGuest(req: Request, res: Response) {
  if (!guestsRepo.remove(req.params.id)) return res.status(404).json({ ok: false, error: "not found" });
  return res.json({ ok: true });
}

function setRelation(req: Request, res: Response) {
  const { id, memberId } = req.params;
  if (!guestsRepo.getById(id)) return res.status(404).json({ ok: false, error: "unknown guest" });
  if (!usersRepo.getById(memberId)) return res.status(404).json({ ok: false, error: "unknown member" });
  const relation = typeof req.body?.relation === "string" ? req.body.relation.trim() : "";
  if (!relation) return res.status(400).json({ ok: false, error: "relation required" });
  return res.json({ ok: true, guest: guestsRepo.setRelation(id, memberId, relation) });
}

function removeRelation(req: Request, res: Response) {
  const { id, memberId } = req.params;
  if (!guestsRepo.getById(id)) return res.status(404).json({ ok: false, error: "unknown guest" });
  return res.json({ ok: true, guest: guestsRepo.removeRelation(id, memberId) });
}

export function initGuestsRoutes(app: Express) {
  app.get("/guests", listGuests);
  app.get("/guests/:id", readGuest);
  app.post("/guests", requireAuth, createGuest);
  app.post("/guests/declare", requireAuth, declareGuest);
  app.patch("/guests/:id", requireAuth, editGuest);
  app.delete("/guests/:id", requireAuth, removeGuest);
  app.put("/guests/:id/relations/:memberId", requireAuth, setRelation);
  app.delete("/guests/:id/relations/:memberId", requireAuth, removeRelation);
}
