// Recurrence rules (LOCAL_AGENDA) — pure local-time date math.
import { describeRecurrence, firstOccurrence, formatRecurrence, nextOccurrence, occurrencesBetween, parseRecurrence } from "./recurrence";

const localDate = (year: number, month: number, day: number, hour = 9, min = 0) => new Date(year, month - 1, day, hour, min);
const iso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;

describe("parseRecurrence", () => {
  it("accepts the supported set and rejects garbage", () => {
    expect(parseRecurrence(null)).toBeNull();
    expect(parseRecurrence("")).toBeNull();
    expect(parseRecurrence("none")).toBeNull();
    expect(parseRecurrence("daily")).toEqual({ freq: "daily" });
    expect(parseRecurrence("Weekly")).toEqual({ freq: "weekly" });
    expect(parseRecurrence("weekly:2,4")).toEqual({ freq: "weekly", days: [2, 4] });
    expect(parseRecurrence("weekly:4,2,2")).toEqual({ freq: "weekly", days: [2, 4] });
    expect(parseRecurrence("hourly")).toBeUndefined();
    expect(parseRecurrence("weekly:9")).toBeUndefined();
    expect(parseRecurrence("daily:1")).toBeUndefined();
  });
});

describe("step rules", () => {
  it("daily keeps the clock time", () => {
    const next = nextOccurrence(localDate(2026, 10, 18, 7, 30), { freq: "daily" }, localDate(2026, 10, 18, 8));
    expect(iso(next!)).toBe("2026-10-19 7:30");
  });

  it("weekdays skips Saturday/Sunday (Fri 2026-10-16 → Mon 10-19)", () => {
    const next = nextOccurrence(localDate(2026, 10, 16), { freq: "weekdays" }, localDate(2026, 10, 16, 10));
    expect(iso(next!)).toBe("2026-10-19 9:00");
  });

  it("weekly with a day set slides the anchor onto the first listed weekday", () => {
    // 2026-10-18 is a Sunday; Tue/Thu → first is Tue 10-20, then Thu 10-22, then Tue 10-27.
    const rule = { freq: "weekly" as const, days: [2, 4] };
    expect(iso(firstOccurrence(localDate(2026, 10, 18), rule))).toBe("2026-10-20 9:00");
    const occ = occurrencesBetween(localDate(2026, 10, 18), rule, localDate(2026, 10, 18, 0), localDate(2026, 10, 28, 0));
    expect(occ.map(iso)).toEqual(["2026-10-20 9:00", "2026-10-22 9:00", "2026-10-27 9:00"]);
  });

  it("monthly clamps to a short month and comes back to the anchor's day", () => {
    const anchor = localDate(2026, 1, 31, 18);
    const occ = occurrencesBetween(anchor, { freq: "monthly" }, localDate(2026, 1, 1, 0), localDate(2026, 5, 31, 23, 59));
    expect(occ.map(iso)).toEqual(["2026-01-31 18:00", "2026-02-28 18:00", "2026-03-31 18:00", "2026-04-30 18:00", "2026-05-31 18:00"]);
  });

  it("yearly handles Feb 29 → Feb 28", () => {
    const occ = occurrencesBetween(localDate(2028, 2, 29), { freq: "yearly" }, localDate(2028, 1, 1), localDate(2030, 12, 31));
    expect(occ.map(iso)).toEqual(["2028-02-29 9:00", "2029-02-28 9:00", "2030-02-28 9:00"]);
  });
});

describe("occurrencesBetween", () => {
  it("a one-shot yields its anchor only when inside the window", () => {
    expect(occurrencesBetween(localDate(2026, 10, 20), null, localDate(2026, 10, 18), localDate(2026, 10, 25)).map(iso)).toEqual(["2026-10-20 9:00"]);
    expect(occurrencesBetween(localDate(2026, 10, 20), null, localDate(2026, 10, 21), localDate(2026, 10, 25))).toEqual([]);
  });

  it("fast-forwards a years-old daily anchor into this week's window", () => {
    const occ = occurrencesBetween(localDate(2020, 1, 1, 6, 15), { freq: "daily" }, localDate(2026, 10, 18, 0), localDate(2026, 10, 20, 23, 59));
    expect(occ.map(iso)).toEqual(["2026-10-18 6:15", "2026-10-19 6:15", "2026-10-20 6:15"]);
  });

  it("respects the cap and an inverted window", () => {
    expect(occurrencesBetween(localDate(2026, 1, 1), { freq: "daily" }, localDate(2026, 1, 1), localDate(2030, 1, 1), 5)).toHaveLength(5);
    expect(occurrencesBetween(localDate(2026, 1, 1), { freq: "daily" }, localDate(2026, 2, 1), localDate(2026, 1, 1))).toEqual([]);
  });
});

describe("an interval (every nth period)", () => {
  it("parses and rejects", () => {
    expect(parseRecurrence("monthly/3")).toEqual({ freq: "monthly", every: 3 });
    expect(parseRecurrence("weekly/2:3,1")).toEqual({ freq: "weekly", every: 2, days: [1, 3] });
    expect(parseRecurrence("daily/1")).toEqual({ freq: "daily" });
    expect(parseRecurrence("weekdays/2")).toBeUndefined();
    expect(parseRecurrence("monthly/0")).toBeUndefined();
    expect(parseRecurrence("monthly/x")).toBeUndefined();
    expect(parseRecurrence("monthly/3/2")).toBeUndefined();
    expect(formatRecurrence(parseRecurrence("weekly/2:1,3")!)).toBe("weekly/2:1,3");
  });

  it("every three months keeps the anchor's day", () => {
    const anchor = localDate(2026, 12, 3, 10);
    expect(occurrencesBetween(anchor, parseRecurrence("monthly/3")!, localDate(2026, 12, 1), localDate(2027, 12, 31)).map(iso))
      .toEqual(["2026-12-03 10:00", "2027-03-03 10:00", "2027-06-03 10:00", "2027-09-03 10:00", "2027-12-03 10:00"]);
    expect(iso(nextOccurrence(anchor, parseRecurrence("monthly/3")!, localDate(2027, 3, 3, 10))!)).toBe("2027-06-03 10:00");
  });

  it("every other day, week and year", () => {
    expect(occurrencesBetween(localDate(2026, 12, 1, 8), parseRecurrence("daily/2")!, localDate(2026, 12, 1, 0), localDate(2026, 12, 7, 23)).map(iso))
      .toEqual(["2026-12-01 8:00", "2026-12-03 8:00", "2026-12-05 8:00", "2026-12-07 8:00"]);
    expect(iso(nextOccurrence(localDate(2026, 1, 5, 8), parseRecurrence("weekly/2")!, localDate(2026, 12, 3))!)).toBe("2026-12-07 8:00");
    expect(iso(nextOccurrence(localDate(2026, 5, 1), parseRecurrence("yearly/2")!, localDate(2026, 5, 2))!)).toBe("2028-05-01 9:00");
  });

  it("every other week on two days skips the weeks between", () => {
    // Anchor Monday 2026-11-30; Mon+Wed every other week.
    expect(occurrencesBetween(localDate(2026, 11, 30, 18), parseRecurrence("weekly/2:1,3")!, localDate(2026, 11, 30), localDate(2026, 12, 31)).map(iso))
      .toEqual(["2026-11-30 18:00", "2026-12-02 18:00", "2026-12-14 18:00", "2026-12-16 18:00", "2026-12-28 18:00", "2026-12-30 18:00"]);
  });
});

describe("describeRecurrence", () => {
  it("speaks Spanish", () => {
    expect(describeRecurrence(parseRecurrence("daily")!)).toBe("cada día");
    expect(describeRecurrence(parseRecurrence("weekly:1,3")!)).toBe("cada lunes, miércoles");
    expect(describeRecurrence(parseRecurrence("monthly/3")!)).toBe("cada 3 meses");
    expect(describeRecurrence(parseRecurrence("weekly/2")!)).toBe("cada 2 semanas");
    expect(describeRecurrence(null)).toBe("");
  });
});
