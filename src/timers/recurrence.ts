/**
 * Recurrence rules for agenda rows (LOCAL_AGENDA) — pure date math, no DB, no clock of its own.
 *
 * The rule is a compact string stored in `timers.recurrence`:
 *   'daily' | 'weekdays' | 'weekly' | 'weekly:1,3,5' (0 = Sunday) | 'monthly' | 'yearly'
 * and an interval after a slash: 'daily/2' (every other day), 'weekly/2' or 'weekly/2:1,3' (every other week, on
 * Monday and Wednesday), 'monthly/3' (every three months), 'yearly/2'. 'weekdays' takes none.
 * Deliberately NOT RRULE: the household asks for "every day", "weekdays", "every Tuesday and
 * Thursday", "every month on the 5th", "every three months", "every year" — nothing an RRULE parser
 * would add is reachable from the dashboard form or from speech today.
 *
 * All arithmetic is in LOCAL time (the box runs America/Mexico_City, no DST) so "every day at
 * 7:00" stays at 7:00 across the year. Monthly clamps to the last day of a short month (anchor on
 * the 31st → the 30th in April); yearly clamps Feb 29 → Feb 28.
 */
export type RecurrenceFreq = "daily" | "weekdays" | "weekly" | "monthly" | "yearly";

export interface Recurrence {
  freq: RecurrenceFreq;
  /** weekly only: weekdays (0 = Sunday … 6 = Saturday); absent = the anchor's weekday. */
  days?: number[];
  /** every Nth period (2 = every other one); absent = every one. */
  every?: number;
}

const FREQS: RecurrenceFreq[] = ["daily", "weekdays", "weekly", "monthly", "yearly"];

/** Parse the stored string. null for none/empty; undefined for a malformed rule (callers 400). */
export function parseRecurrence(text: string | null | undefined): Recurrence | null | undefined {
  if (text == null) return null;
  const spec = String(text).trim().toLowerCase();
  if (!spec || spec === "none") return null;
  const [head, rest, more] = spec.split(":");
  if (more !== undefined) return undefined;
  const [freq, interval, extra] = head.split("/");
  if (!FREQS.includes(freq as RecurrenceFreq) || extra !== undefined) return undefined;
  let every: number | undefined;
  if (interval !== undefined) {
    const count = Number(interval);
    if (!/^\d+$/.test(interval) || !Number.isInteger(count) || count < 1 || count > 99 || freq === "weekdays") return undefined;
    if (count > 1) every = count;
  }
  const out: Recurrence = { freq: freq as RecurrenceFreq, ...(every ? { every } : {}) };
  if (freq === "weekly" && rest) {
    const days = rest.split(",").map((day) => Number(day.trim())).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6);
    if (!days.length) return undefined;
    return { ...out, days: Array.from(new Set(days)).sort() };
  }
  if (rest) return undefined;
  return out;
}

export function formatRecurrence(recurrence: Recurrence | null): string | null {
  if (!recurrence) return null;
  const head = recurrence.every && recurrence.every > 1 ? `${recurrence.freq}/${recurrence.every}` : recurrence.freq;
  return recurrence.freq === "weekly" && recurrence.days?.length ? `${head}:${recurrence.days.join(",")}` : head;
}

function addDays(date: Date, count: number): Date {
  const moved = new Date(date);
  moved.setDate(moved.getDate() + count);
  return moved;
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month + 1, 0).getDate();
}

/** The anchor's time-of-day placed on year/month/day (clamped to that month's length). */
function placeOn(anchor: Date, year: number, month: number, day: number): Date {
  const placed = new Date(anchor);
  placed.setFullYear(year, month, Math.min(day, daysInMonth(year, month)));
  return placed;
}

/** Weeks between the week (Sunday first) of `a` and that of `b`. */
function weeksApart(first: Date, second: Date): number {
  const sunday = (date: Date) => { const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()); start.setDate(start.getDate() - start.getDay()); return start.getTime(); };
  return Math.round((sunday(second) - sunday(first)) / (7 * 86_400_000));
}

/** The occurrence right after `d` (strictly later), given the anchor (for day-of-month / weekday). */
function step(anchor: Date, date: Date, recurrence: Recurrence): Date {
  const every = recurrence.every && recurrence.every > 1 ? recurrence.every : 1;
  switch (recurrence.freq) {
    case "daily":
      return addDays(date, every);
    case "weekdays": {
      let next = addDays(date, 1);
      while (next.getDay() === 0 || next.getDay() === 6) next = addDays(next, 1);
      return next;
    }
    case "weekly": {
      if (!recurrence.days?.length) return addDays(date, 7 * every);
      // The next listed weekday in a week the rule is on (every nth week, counted from the anchor's week).
      let next = addDays(date, 1);
      while (!recurrence.days.includes(next.getDay()) || weeksApart(anchor, next) % every !== 0) next = addDays(next, 1);
      return next;
    }
    case "monthly": {
      // n months after d's month, on the anchor's day-of-month (clamped).
      const year = date.getFullYear();
      const month = date.getMonth() + every;
      return placeOn(anchor, year + Math.floor(month / 12), month % 12, anchor.getDate());
    }
    case "yearly":
      return placeOn(anchor, date.getFullYear() + every, anchor.getMonth(), anchor.getDate());
  }
}

/** The first occurrence at or after the anchor (a weekly rule whose anchor misses its day set
 *  slides forward to the first listed weekday). */
export function firstOccurrence(anchor: Date, recurrence: Recurrence | null): Date {
  if (!recurrence) return new Date(anchor);
  if (recurrence.freq === "weekly" && recurrence.days?.length && !recurrence.days.includes(anchor.getDay())) return step(anchor, anchor, recurrence);
  if (recurrence.freq === "weekdays" && (anchor.getDay() === 0 || anchor.getDay() === 6)) return step(anchor, anchor, recurrence);
  return new Date(anchor);
}

/** The first occurrence strictly AFTER `after` (and ≥ the anchor). Bounded: returns null only for a
 *  rule that can't advance (never, for the supported set) or after an absurd number of steps. */
export function nextOccurrence(anchor: Date, recurrence: Recurrence, after: Date): Date | null {
  let occurrence = firstOccurrence(anchor, recurrence);
  // Fast-forward the fixed-period rules so a years-old anchor doesn't cost thousands of steps.
  if (occurrence.getTime() <= after.getTime() && (recurrence.freq === "daily" || (recurrence.freq === "weekly" && !recurrence.days?.length))) {
    const period = (recurrence.freq === "daily" ? 1 : 7) * (recurrence.every && recurrence.every > 1 ? recurrence.every : 1);
    const gapDays = Math.floor((after.getTime() - occurrence.getTime()) / 86_400_000);
    occurrence = addDays(occurrence, Math.max(0, Math.floor(gapDays / period) * period));
    // Re-seat the clock time (a DST-free TZ keeps it; harmless otherwise).
    occurrence.setHours(anchor.getHours(), anchor.getMinutes(), anchor.getSeconds(), anchor.getMilliseconds());
  }
  let guard = 0;
  while (occurrence.getTime() <= after.getTime()) {
    occurrence = step(anchor, occurrence, recurrence);
    if (++guard > 5000) return null;
  }
  return occurrence;
}

/** Every occurrence of (anchor, rule) inside [from, to] (inclusive), oldest first, capped at `max`.
 *  A non-recurring row yields its anchor when that falls inside the window. */
export function occurrencesBetween(anchor: Date, recurrence: Recurrence | null, from: Date, to: Date, max = 400): Date[] {
  if (to.getTime() < from.getTime()) return [];
  if (!recurrence) {
    const anchorTime = anchor.getTime();
    return anchorTime >= from.getTime() && anchorTime <= to.getTime() ? [new Date(anchor)] : [];
  }
  const out: Date[] = [];
  let occurrence: Date | null = firstOccurrence(anchor, recurrence);
  if (occurrence.getTime() < from.getTime()) occurrence = nextOccurrence(anchor, recurrence, new Date(from.getTime() - 1));
  while (occurrence && occurrence.getTime() <= to.getTime() && out.length < max) {
    out.push(occurrence);
    occurrence = step(anchor, occurrence, recurrence);
  }
  return out;
}

/** Spanish label for the dashboard/speech ("cada día", "entre semana", "cada semana", …). */
export function describeRecurrence(recurrence: Recurrence | null): string {
  if (!recurrence) return "";
  const DAY = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
  const every = recurrence.every && recurrence.every > 1 ? recurrence.every : 0;
  switch (recurrence.freq) {
    case "daily": return every ? `cada ${every} días` : "cada día";
    case "weekdays": return "entre semana";
    case "weekly":
      if (!every) return recurrence.days?.length ? `cada ${recurrence.days.map((day) => DAY[day]).join(", ")}` : "cada semana";
      return recurrence.days?.length ? `cada ${every} semanas: ${recurrence.days.map((day) => DAY[day]).join(", ")}` : `cada ${every} semanas`;
    case "monthly": return every ? `cada ${every} meses` : "cada mes";
    case "yearly": return every ? `cada ${every} años` : "cada año";
  }
}
