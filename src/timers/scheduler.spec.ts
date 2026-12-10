// Scheduler firing logic + relative/absolute fire-time resolution, with the clock + sink injected
// (no real interval, no audio). Runs against the in-memory test DB via the shared repo.
import { fireDue, resolveFireAt, planDelivery, personZone } from "./scheduler";
import { TimersRepo } from "../db/timers.repo";
import { TimerRow } from "../db/timers.types";
import { computeNotifyAt } from "../db/timers-notify";
import type { RoomDigest } from "../ambient/room-digest";

const repo = new TimersRepo();

const room = (zone: string, people: RoomDigest["people"]): RoomDigest =>
  ({ zone, occupied: true, count: people!.length, people, source: ["vision"], observedAt: "x" });
const rowOf = (overrides: Partial<TimerRow>): TimerRow =>
  ({ id: "t", kind: "reminder", label: null, message: "m", zone: null, for_person: null, fire_at: null, started_at: "x", stopped_at: null, status: "pending", created_at: "x",
     title: null, end_at: null, all_day: 0, recurrence: null, remind_min: 0, notify_at: null, notes: null, created_by: null, action: null, ...overrides });

describe("fireDue", () => {
  it("announces each due timer's message exactly once, then marks it fired", () => {
    const spoken: string[] = [];
    const past = repo.create({ kind: "timer", message: "Saca la basura", fireAt: new Date(Date.now() - 1000).toISOString() });
    const future = repo.create({ kind: "timer", message: "todavía no", fireAt: new Date(Date.now() + 60_000).toISOString() });

    const fired = fireDue(new Date(), (text) => spoken.push(text), repo);

    expect(fired.map((row) => row.id)).toContain(past.id);
    expect(spoken).toContain("Saca la basura");
    expect(spoken).not.toContain("todavía no");
    expect(repo.get(past.id)!.status).toBe("fired");
    expect(repo.get(future.id)!.status).toBe("pending");

    // A second tick does not re-announce the already-fired timer.
    spoken.length = 0;
    fireDue(new Date(), (text) => spoken.push(text), repo);
    expect(spoken).not.toContain("Saca la basura");
  });

  it("a throwing sink does not wedge the tick or re-fire the timer", () => {
    const timer = repo.create({ kind: "timer", message: "boom", fireAt: new Date(Date.now() - 1000).toISOString() });
    expect(() => fireDue(new Date(), () => { throw new Error("speaker down"); }, repo)).not.toThrow();
    expect(repo.get(timer.id)!.status).toBe("fired");
  });
});

describe("person-targeted reminders (late-bound delivery zone, PLAN §3.5)", () => {
  const sala = room("sala", [{ id: "u-ana", name: "Ana", cls: "household", confidence: 0.9 }]);
  const oficina = room("oficina", [{ id: "u-ana", name: "Ana", cls: "household", confidence: 0.9 }]);

  it("personZone matches by id OR display name", () => {
    expect(personZone({ sala }, "u-ana")).toBe("sala");
    expect(personZone({ sala }, "ana")).toBe("sala"); // case-insensitive name
    expect(personZone({ sala }, "Bob")).toBeUndefined();
  });

  it("a general (no-person) timer announces to its stored zone", () => {
    expect(planDelivery(rowOf({ zone: "cocina" }), {}, new Date())).toEqual({ action: "announce", zone: "cocina" });
  });

  it("late-binds to wherever the person is NOW, not the zone it was created with", () => {
    // Reminder carries no zone; Ana is currently in the oficina → deliver there.
    const plan = planDelivery(rowOf({ for_person: "Ana", zone: null }), { oficina }, new Date());
    expect(plan).toEqual({ action: "announce", zone: "oficina", person: "Ana" });
  });

  it("HOLDS (never broadcasts) while the target is away, within the bounded window", () => {
    const justFired = rowOf({ for_person: "Ana", fire_at: new Date(Date.now() - 60_000).toISOString() });
    expect(planDelivery(justFired, {}, new Date()).action).toBe("hold");
  });

  it("falls back to a quiet surface once the hold window lapses", () => {
    const longAgo = rowOf({ for_person: "Ana", fire_at: new Date(Date.now() - 60 * 60_000).toISOString() });
    expect(planDelivery(longAgo, {}, new Date()).action).toBe("quiet-surface");
  });

  it("fireDue routes a person reminder to the resolved zone and marks it fired", () => {
    const spoken: Array<{ text: string; zone?: string | null }> = [];
    const timer = repo.create({ kind: "reminder", message: "Saca la basura", forPerson: "Ana", fireAt: new Date(Date.now() - 1000).toISOString() });
    const fired = fireDue(new Date(), (text, zone) => spoken.push({ text, zone }), repo, { rooms: { oficina } });
    expect(spoken).toEqual([{ text: "Saca la basura", zone: "oficina" }]);
    expect(fired.map((row) => row.id)).toContain(timer.id);
    expect(repo.get(timer.id)!.status).toBe("fired");
  });

  it("fireDue HOLDS an absent target: not announced, not quiet-surfaced, stays pending", () => {
    const spoken: string[] = [];
    const quiet: string[] = [];
    const timer = repo.create({ kind: "reminder", message: "Toma tu pastilla", forPerson: "Ana", fireAt: new Date(Date.now() - 1000).toISOString() });
    fireDue(new Date(), (text) => spoken.push(text), repo, { rooms: {}, quietSurface: (row) => quiet.push(row.id) });
    expect(spoken).toHaveLength(0);
    expect(quiet).toHaveLength(0);
    expect(repo.get(timer.id)!.status).toBe("pending"); // held for a later tick
  });

  it("fireDue quiet-surfaces (never broadcasts) an absent target past the hold window", () => {
    const spoken: string[] = [];
    const quiet: string[] = [];
    const timer = repo.create({ kind: "reminder", message: "Cena lista", forPerson: "Ana", fireAt: new Date(Date.now() - 60 * 60_000).toISOString() });
    fireDue(new Date(), (text) => spoken.push(text), repo, { rooms: {}, quietSurface: (row) => quiet.push(row.id) });
    expect(spoken).toHaveLength(0);
    expect(quiet).toContain(timer.id);
    expect(repo.get(timer.id)!.status).toBe("fired");
  });
});

describe("a reminder «cuando te vea» (no hour, David 2026-12-03)", () => {
  const david = { id: "david", name: "David", confidence: 0.9 } as any;
  const localDate = (year: number, month: number, day: number, hour = 0, min = 0) => new Date(year, month - 1, day, hour, min);
  const seen = (zone: string) => ({ [zone]: room(zone, [david]) });
  const whenSeen = (overrides: Partial<TimerRow> = {}) => rowOf({ for_person: "david", all_day: 1, fire_at: localDate(2026, 12, 6).toISOString(), ...overrides });

  it("is due from 08:00 of its day", () => {
    expect(computeNotifyAt("reminder", localDate(2026, 12, 6).toISOString(), 0, true)).toBe(localDate(2026, 12, 6, 8).toISOString());
    expect(computeNotifyAt("reminder", localDate(2026, 12, 6, 10).toISOString(), 0, false)).toBe(localDate(2026, 12, 6, 10).toISOString());
  });

  it("is said where the person is first seen in waking hours", () => {
    expect(planDelivery(whenSeen(), seen("cocina"), localDate(2026, 12, 6, 11))).toEqual({ action: "announce", zone: "cocina", person: "david" });
  });

  it("is held while the person is not seen, past any window, never quiet-surfaced", () => {
    expect(planDelivery(whenSeen(), {}, localDate(2026, 12, 6, 20, 59)).action).toBe("hold");
    expect(planDelivery(whenSeen(), {}, localDate(2026, 12, 9, 12)).action).toBe("hold");
  });

  it("is not said at night, even when the person is seen", () => {
    expect(planDelivery(whenSeen(), seen("recamara"), localDate(2026, 12, 6, 22)).action).toBe("hold");
    expect(planDelivery(whenSeen(), seen("recamara"), localDate(2026, 12, 7, 7, 30)).action).toBe("hold");
    expect(planDelivery(whenSeen(), seen("recamara"), localDate(2026, 12, 7, 8)).action).toBe("announce");
  });

  it("fireDue keeps it pending until seen, then says it with the person's manners and re-arms the repeat", () => {
    const entry = repo.create({ kind: "reminder", message: "Cortarte el pelo", forPerson: "david", allDay: true, recurrence: "weekly/13",
      fireAt: localDate(2026, 12, 6).toISOString() });
    const said: string[] = [];
    const remind = (text: string, zone: string) => said.push(`${zone}: ${text}`);
    fireDue(localDate(2026, 12, 6, 9), (text: string) => { if (text.includes("pelo")) said.push("broadcast"); }, repo, { rooms: {}, remind });
    fireDue(localDate(2026, 12, 7, 9), (text: string) => { if (text.includes("pelo")) said.push("broadcast"); }, repo, { rooms: {}, remind });
    expect(said).toEqual([]);
    expect(repo.get(entry.id)!.status).toBe("pending");
    fireDue(localDate(2026, 12, 7, 18), (text: string) => { if (text.includes("pelo")) said.push("broadcast"); }, repo, { rooms: seen("sala"), remind });
    expect(said).toEqual(["sala: Cortarte el pelo"]);
    const next = repo.get(entry.id)!;
    expect(next.status).toBe("pending");
    expect(next.fire_at).toBe(localDate(2027, 3, 7).toISOString());
    expect(next.notify_at).toBe(localDate(2027, 3, 7, 8).toISOString());
  });
});

describe("one calendar: an all-day entry for a person (David 2026-12-04)", () => {
  const david = { id: "david", name: "David", confidence: 0.9 } as any;
  const localDate = (year: number, month: number, day: number, hour = 0, min = 0) => new Date(year, month - 1, day, hour, min);

  it("waits until the person is seen, as the reminders stored before it do, and both kinds still fire", () => {
    const entry = rowOf({ kind: "event", for_person: "david", all_day: 1, remind_min: 0, fire_at: localDate(2026, 12, 6).toISOString() });
    expect(planDelivery(entry, {}, localDate(2026, 12, 9, 12)).action).toBe("hold");
    expect(planDelivery(entry, { sala: room("sala", [david]) }, localDate(2026, 12, 9, 12))).toEqual({ action: "announce", zone: "sala", person: "david" });
    const old = rowOf({ kind: "reminder", for_person: "david", all_day: 1, fire_at: localDate(2026, 12, 6).toISOString() });
    expect(planDelivery(old, {}, localDate(2026, 12, 9, 12)).action).toBe("hold");
    expect(computeNotifyAt("event", localDate(2026, 12, 6).toISOString(), 0, true)).toBe(localDate(2026, 12, 6, 8).toISOString());
  });
});

describe("a reminder for the household («recuérdanos»)", () => {
  const localDate = (year: number, month: number, day: number, hour = 0, min = 0) => new Date(year, month - 1, day, hour, min);
  it("is said to the first member seen, named to the reminder rules; a guest does not count", () => {
    const entry = rowOf({ for_person: "casa", all_day: 1, fire_at: localDate(2026, 12, 6).toISOString() });
    const guest = { sala: room("sala", [{ id: "guest:7", name: "Lupita", confidence: 0.9 } as any]) };
    expect(planDelivery(entry, guest, localDate(2026, 12, 6, 10)).action).toBe("hold");
    const ana = { ...guest, cocina: room("cocina", [{ id: "ana", name: "Ana", confidence: 0.9 } as any]) };
    expect(planDelivery(entry, ana, localDate(2026, 12, 6, 10))).toEqual({ action: "announce", zone: "cocina", person: "ana" });
    expect(planDelivery(rowOf({ for_person: "casa", fire_at: new Date().toISOString() }), ana, new Date())).toEqual({ action: "announce", zone: "cocina", person: "ana" });
  });
});

describe("resolveFireAt", () => {
  const now = new Date("2026-06-23T20:00:00.000Z");

  it("resolves relative minutes and seconds", () => {
    expect(resolveFireAt(now, { minutes: 10 })).toBe("2026-06-23T20:10:00.000Z");
    expect(resolveFireAt(now, { seconds: 30 })).toBe("2026-06-23T20:00:30.000Z");
  });

  it("resolves an HH:MM clock time to the next occurrence (local clock, like the impl)", () => {
    // Mirror the implementation's LOCAL-time construction so the assertion is TZ-independent.
    const atLocal = (hour: number, minute: number, addDays = 0) => {
      const date = new Date(now);
      date.setHours(hour, minute, 0, 0);
      if (addDays) date.setDate(date.getDate() + addDays);
      return date;
    };
    const r2230 = resolveFireAt(now, { at: "22:30" })!;
    const passed = atLocal(22, 30).getTime() <= now.getTime();
    expect(r2230).toBe(atLocal(22, 30, passed ? 1 : 0).toISOString());

    const r0600 = resolveFireAt(now, { at: "06:00" })!;
    const passed6 = atLocal(6, 0).getTime() <= now.getTime();
    expect(r0600).toBe(atLocal(6, 0, passed6 ? 1 : 0).toISOString());
    // Whatever the local zone, the resolved time must be in the future.
    expect(Date.parse(r0600)).toBeGreaterThan(now.getTime());
  });

  it("passes a full ISO timestamp through and rejects junk", () => {
    expect(resolveFireAt(now, { at: "2026-12-25T09:00:00.000Z" })).toBe("2026-12-25T09:00:00.000Z");
    expect(resolveFireAt(now, { at: "luego" })).toBeNull();
    expect(resolveFireAt(now, { at: "99:99" })).toBeNull();
    expect(resolveFireAt(now, {})).toBeNull();
  });
});


describe("deferred device commands (timer.action)", () => {
  it("performs each action through the injected actuate sink, once, and still retires the row", () => {
    const done: Array<{ id: string; value: unknown; channel?: string }> = [];
    const spoken: string[] = [];
    const row = repo.create({ kind: "timer", message: null, fireAt: new Date(Date.now() - 1000).toISOString(),
      action: [{ id: "luz-cocina", value: 0 }, { id: "cafetera", value: false, channel: "power" }] });
    const fired = fireDue(new Date(), (text) => spoken.push(text), repo, { actuate: (action) => done.push(action) });
    expect(fired.map((firedRow) => firedRow.id)).toEqual([row.id]);
    expect(done).toEqual([{ id: "luz-cocina", value: 0 }, { id: "cafetera", value: false, channel: "power" }]);
    expect(spoken).toEqual([]); // silent deferred command: nothing announced
    expect(repo.get(row.id)!.status).toBe("fired");
    fireDue(new Date(), (text) => spoken.push(text), repo, { actuate: (action) => done.push(action) });
    expect(done).toHaveLength(2);
  });

  it("an actuate failure on one device neither wedges the tick nor skips the message", () => {
    const spoken: string[] = [];
    const row = repo.create({ kind: "timer", message: "listo", fireAt: new Date(Date.now() - 1000).toISOString(),
      action: [{ id: "bad", value: true }] });
    expect(() => fireDue(new Date(), (text) => spoken.push(text), repo, { actuate: () => { throw new Error("no such node"); } })).not.toThrow();
    expect(spoken).toEqual(["listo"]);
    expect(repo.get(row.id)!.status).toBe("fired");
  });

  it("round-trips the action column through the repo", () => {
    const row = repo.create({ kind: "timer", message: "x", fireAt: new Date(Date.now() + 60_000).toISOString(), action: [{ id: "a", value: 50 }] });
    expect(JSON.parse(repo.get(row.id)!.action!)).toEqual([{ id: "a", value: 50 }]);
    const plain = repo.create({ kind: "timer", message: "y", fireAt: new Date(Date.now() + 60_000).toISOString() });
    expect(repo.get(plain.id)!.action).toBeNull();
  });
});
