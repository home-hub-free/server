import { Express, Request, Response } from "express";
import { TimersRepo } from "../db/timers.repo";
import { TimerRow, TimerAction, UpdateTimerInput } from "../db/timers.types";
import { usersRepo } from "../db/users.repo";
import { requireAuth } from "../auth/middleware";
import { expandAgenda, fmtLocalDate, parseLocalDate, parseWhen, rowMatchesOwner, Occurrence } from "../timers/agenda";
import { parseRecurrence } from "../timers/recurrence";
import { notifyAgendaChanged, onAgendaChanged } from "../timers/agenda-events";
import { log, EVENT_TYPES } from "../logger";

/**
 * The household agenda HTTP surface (LOCAL_AGENDA) — calendar events + reminders live in the hub's
 * `timers` table and are announced by the hub scheduler through the satellites; nothing leaves the box.
 *
 *   GET    /agenda?from=YYYY-MM-DD&to=YYYY-MM-DD   occurrences in the window (dashboard; open read)
 *   POST   /agenda                                  create an event/reminder (auth: member or service token)
 *   PATCH  /agenda/:id                              edit (auth)
 *   DELETE /agenda/:id                              remove (auth) — cancels the row, occurrences vanish
 *   GET    /events?from&to&within_days&owner        flat dated read ({ok, events, sources}) for the morning brief.
 *   GET    /sources                                 compat: the one local calendar ("casa"), kind personal.
 *
 * Writes are gated by `requireAuth` like every other dashboard config mutation (the service token
 * satisfies it too, so the reader can write by voice).
 * Mutations + scheduler fires raise `agenda-update` on the dashboard socket so the calendar view refreshes.
 */
export const AgendaDB = new TimersRepo();

type Body = Record<string, any>;

/** Rows the agenda writes and edits. Everything new is an `event` (one calendar, David 2026-12-04); the `reminder` rows
 *  stored before it stay, are read, edited and fired as they were. */
const WRITABLE_KINDS = new Set(["event", "reminder"]);

/** Device writes an entry makes at its start: [{id, value, channel?}]; null when the body names none, false when bad. */
function actionsFrom(body: Body): TimerAction[] | null | false {
  if (body.action == null) return null;
  if (!Array.isArray(body.action)) return false;
  const ok = body.action.filter((entry: unknown): entry is TimerAction => !!entry && typeof (entry as TimerAction).id === "string" && "value" in (entry as object));
  return ok.length === body.action.length ? ok : false;
}

/** Normalise the create/patch body into repo input. Returns an error string when invalid. */
type FieldsInput = UpdateTimerInput & { kind?: never };
const hasField = (body: Body, key: string) => Object.prototype.hasOwnProperty.call(body, key);

/** The entry's words and where it belongs: title, message, notes, zone, person, all day. */
function readTextFields(body: Body, input: UpdateTimerInput): void {
  if (hasField(body, "title")) input.title = body.title == null ? null : String(body.title).trim();
  if (hasField(body, "message")) input.message = body.message == null ? null : String(body.message).trim();
  if (hasField(body, "notes")) input.notes = body.notes == null ? null : String(body.notes).trim() || null;
  if (hasField(body, "zone")) input.zone = body.zone ? String(body.zone).trim() : null;
  if (hasField(body, "for_person") || hasField(body, "forPerson")) {
    const person = body.for_person ?? body.forPerson;
    input.forPerson = person ? String(person).trim() : null;
  }
  if (hasField(body, "all_day") || hasField(body, "allDay")) input.allDay = !!(body.all_day ?? body.allDay);
}

/** How the entry repeats and how long before its start it is said. Returns what is wrong, if anything. */
function readRepeatFields(body: Body, input: UpdateTimerInput): string | undefined {
  if (hasField(body, "recurrence")) {
    const recurrence = body.recurrence == null || body.recurrence === "" ? null : String(body.recurrence);
    if (recurrence !== null && parseRecurrence(recurrence) === undefined) return "invalid recurrence";
    input.recurrence = recurrence;
  }
  if (hasField(body, "remind_min") || hasField(body, "remindMin")) {
    const given = body.remind_min ?? body.remindMin;
    if (given == null || given === "") input.remindMin = null;
    else {
      const minutes = Number(given);
      if (!Number.isFinite(minutes) || minutes < 0) return "remind_min must be a non-negative number of minutes";
      input.remindMin = Math.round(minutes);
    }
  }
  return undefined;
}

/** When the entry starts and ends. Returns what is wrong, if anything. */
function readTimeFields(body: Body, input: UpdateTimerInput): string | undefined {
  if (hasField(body, "start")) {
    const start = body.start == null ? null : parseWhen(String(body.start));
    if (!start) return "start must be a date (YYYY-MM-DD) or local datetime (YYYY-MM-DDTHH:MM)";
    if (input.allDay) start.setHours(0, 0, 0, 0);
    input.fireAt = start.toISOString();
  }
  if (hasField(body, "end")) {
    if (body.end == null || body.end === "") input.endAt = null;
    else {
      const end = parseWhen(String(body.end));
      if (!end) return "end must be a local datetime (YYYY-MM-DDTHH:MM)";
      input.endAt = end.toISOString();
    }
  }
  return undefined;
}

/** What a new entry must carry: a start and its words. Returns what is missing, if anything. */
function completeNewEntry(input: UpdateTimerInput, kind: TimerRow["kind"]): string | undefined {
  if (!input.fireAt) return "start is required";
  const label = kind === "event" ? input.title : input.message ?? input.title;
  if (!label) return kind === "event" ? "title is required" : "message is required";
  if (kind === "reminder" && !input.message) input.message = input.title ?? null;
  return undefined;
}

function readFields(body: Body, kind: TimerRow["kind"], partial: boolean): { input: FieldsInput; error?: string } {
  const input: UpdateTimerInput = {};
  readTextFields(body, input);
  const error =
    readRepeatFields(body, input) ??
    readTimeFields(body, input) ??
    (partial ? undefined : completeNewEntry(input, kind)) ??
    (input.fireAt && input.endAt && input.endAt < input.fireAt ? "end must be after start" : undefined);
  return error ? { input, error } : { input };
}

/** Local window from query strings; `from` alone = that single day. */
function windowFromQuery(query: Record<string, any>, now: Date): { from: Date; to: Date } | null {
  const fromS = typeof query.from === "string" ? query.from : "";
  const toS = typeof query.to === "string" ? query.to : "";
  if (fromS) {
    const from = parseLocalDate(fromS);
    if (!from) return null;
    const to = toS ? parseLocalDate(toS) : new Date(from);
    if (!to) return null;
    to.setHours(23, 59, 59, 999);
    return { from, to };
  }
  const within = Number(query.within_days ?? query.withinDays ?? 7);
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  const to = new Date(from);
  to.setDate(to.getDate() + (Number.isFinite(within) && within > 0 ? Math.min(within, 366) : 7));
  to.setHours(23, 59, 59, 999);
  return { from, to };
}

/** A row's owner aliases (id + display name) so `owner=u1` and `owner=David` both match. */
function ownerAliases(owner: string): string[] {
  const byId = usersRepo.getById(owner);
  if (byId) return [byId.id, byId.displayName];
  const hit = usersRepo.list().find((user) => user.displayName.trim().toLowerCase() === owner.trim().toLowerCase());
  return hit ? [hit.id, hit.displayName] : [owner];
}

/** Occurrences for a window + optional owner — shared by /agenda, /events and the brief. */
export function readAgenda(from: Date, to: Date, owner?: string | null, now = new Date()): Occurrence[] {
  const rows = AgendaDB.agendaRows().filter((row) => rowMatchesOwner(row, owner, owner ? ownerAliases(owner) : []));
  return expandAgenda(rows, from, to, now);
}

/** The agenda entry a route answers with (the row + its next occurrence, local-naive). */
function entryView(row: TimerRow, now: Date) {
  const far = new Date(now.getFullYear() + 2, 0, 1);
  const past = new Date(0);
  const occ = expandAgenda([row], past, far, now).find((occurrence) => !occurrence.past) ?? expandAgenda([row], past, far, now).pop();
  return { id: row.id, kind: row.kind, status: row.status, ...(occ ? { next: occ } : {}) };
}

function readAgendaWindow(req: Request, res: Response) {
  const now = new Date();
  const query = { ...req.query } as Record<string, any>;
  if (!query.from) {
    // Default: this month ± a week, the dashboard's month grid.
    const first = new Date(now.getFullYear(), now.getMonth(), 1);
    first.setDate(first.getDate() - 7);
    const last = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    last.setDate(last.getDate() + 7);
    query.from = fmtLocalDate(first);
    query.to = fmtLocalDate(last);
  }
  const win = windowFromQuery(query, now);
  if (!win) return res.status(400).send({ ok: false, error: "from/to must be YYYY-MM-DD" });
  const owner = typeof query.owner === "string" && query.owner ? query.owner : null;
  res.send({ ok: true, from: fmtLocalDate(win.from), to: fmtLocalDate(win.to), items: readAgenda(win.from, win.to, owner, now) });
}

// Flat dated read (brief `calendarEvents`).
function readEvents(req: Request, res: Response) {
  const now = new Date();
  const win = windowFromQuery(req.query as Record<string, any>, now);
  if (!win) return res.status(400).send({ ok: false, error: "from/to must be YYYY-MM-DD" });
  const owner = typeof req.query.owner === "string" && req.query.owner ? req.query.owner : null;
  const events = readAgenda(win.from, win.to, owner, now).map((occurrence) => ({
    id: occurrence.id,
    title: occurrence.title,
    start: occurrence.start,
    ...(occurrence.end ? { end: occurrence.end } : {}),
    ...(occurrence.all_day ? { all_day: true } : {}),
    calendar: occurrence.calendar,
    ...(occurrence.day ? { day: occurrence.day } : {}),
    kind: occurrence.kind,
  }));
  res.send({ ok: true, events, sources: [LOCAL_SOURCE] });
}

function readSources(_req: Request, res: Response) {
  res.send({ ok: true, sources: [LOCAL_SOURCE] });
}

function createEntry(req: Request, res: Response) {
  const body: Body = req.body ?? {};
  const kind = String(body.kind ?? "event");
  if (!WRITABLE_KINDS.has(kind)) return res.status(400).send({ ok: false, error: "kind must be event or reminder" });
  const action = actionsFrom(body);
  if (action === false) return res.status(400).send({ ok: false, error: "each action needs {id, value, channel?}" });
  // An entry that changes devices needs no title of its own: what it does is its title.
  if (action && !body.title && !body.message) body.title = action.map((change) => `${change.id} → ${JSON.stringify(change.value)}`).join(", ");
  const { input, error } = readFields(body, kind as TimerRow["kind"], false);
  if (error) return res.status(400).send({ ok: false, error });
  // A reminder is an entry said at its start (remind_min 0), in its own words, to its person.
  const reminder = kind === "reminder";
  const defaultRemind = reminder || action ? 0 : 15;
  const row = AgendaDB.create({
    kind: "event",
    title: input.title ?? input.message ?? null,
    message: reminder ? input.message ?? input.title ?? null : input.message ?? null,
    action: action || null,
    notes: input.notes ?? null,
    zone: input.zone ?? null,
    forPerson: input.forPerson ?? null,
    fireAt: input.fireAt!,
    endAt: input.endAt ?? null,
    allDay: input.allDay ?? false,
    recurrence: input.recurrence ?? null,
    remindMin: input.remindMin === undefined ? defaultRemind : input.remindMin,
    createdBy: (req as any).user?.id ?? "service",
  });
  log(EVENT_TYPES.info, [`[agenda] created ${row.kind} ${row.id} "${row.title ?? row.message}" by ${row.created_by}`]);
  notifyAgendaChanged({ reason: "create", id: row.id });
  res.send({ ok: true, item: entryView(row, new Date()) });
}

function editEntry(req: Request, res: Response) {
  const id = String(req.params.id);
  const existing = AgendaDB.get(id);
  if (!existing || !WRITABLE_KINDS.has(existing.kind) || existing.status === "cancelled") {
    return res.status(404).send({ ok: false, error: "no agenda entry with that id" });
  }
  const body: Body = req.body ?? {};
  // allDay affects how `start` is normalised — carry the stored value when the patch doesn't say.
  if (!Object.prototype.hasOwnProperty.call(body, "all_day") && !Object.prototype.hasOwnProperty.call(body, "allDay")) {
    body.all_day = existing.all_day === 1;
  }
  const { input, error } = readFields(body, existing.kind, true);
  if (error) return res.status(400).send({ ok: false, error });
  const now = new Date();
  const row = AgendaDB.update(id, input, now.toISOString());
  if (!row) return res.status(404).send({ ok: false, error: "no agenda entry with that id" });
  notifyAgendaChanged({ reason: "update", id });
  res.send({ ok: true, item: entryView(row, now) });
}

function removeEntry(req: Request, res: Response) {
  const id = String(req.params.id);
  // Looked at before it is removed: a timer's id used to be cancelled here and then answered "not found".
  const existing = AgendaDB.get(id);
  if (!existing || !WRITABLE_KINDS.has(existing.kind)) return res.status(404).send({ ok: false, error: "no agenda entry with that id" });
  const row = AgendaDB.remove(id);
  if (!row) return res.status(404).send({ ok: false, error: "no agenda entry with that id" });
  log(EVENT_TYPES.info, [`[agenda] removed ${row.kind} ${row.id} "${row.title ?? row.message}"`]);
  notifyAgendaChanged({ reason: "cancel", id });
  res.send({ ok: true });
}

export function initAgendaRoutes(app: Express) {
  // The dashboard socket mirror: any agenda change → `agenda-update` so open calendars refresh.
  onAgendaChanged((change) => {
    try {
      const { io } = require("../handlers/websockets.handler");
      io?.emit("agenda-update", { ...change, at: new Date().toISOString() });
    } catch {
      // sockets not up (tests / early boot) — nothing to mirror to
    }
  });

  app.get("/agenda", readAgendaWindow);
  app.get("/events", readEvents);
  app.get("/sources", readSources);
  app.post("/agenda", requireAuth, createEntry);
  app.patch("/agenda/:id", requireAuth, editEntry);
  app.delete("/agenda/:id", requireAuth, removeEntry);
}

/** The single local calendar every member reads from — `kind:"personal"` so the brief's personal-source
 *  gate (briefing/assemble.ts) passes for everyone; person-targeting is per row, not per calendar. */
const LOCAL_SOURCE = { id: "casa", kind: "personal", label: "Casa", writable: true, backend: "hub" };
