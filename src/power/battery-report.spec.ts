import { recordChange } from "../db/history.repo";
import { boardOf, batteryReport } from "./battery-report";
import { percentOf } from "./cell";
import { sunTimes } from "./sun";

// The house: Querétaro (the weather's default place). Times below are local (UTC-6, no daylight saving).
const LAT = 20.5888;
const LNG = -100.3899;
const at = (local: string) => new Date(`${local}-06:00`);
const hhmm = (date: Date) => date.toLocaleTimeString("en-GB", { timeZone: "America/Mexico_City", hour: "2-digit", minute: "2-digit" });

describe("sun", () => {
  it("rises and sets where Querétaro's almanac says, through the year", () => {
    const dec = sunTimes(at("2026-12-08T12:00:00"), LAT, LNG)!;
    expect([hhmm(dec.rise), hhmm(dec.set)]).toEqual(["07:07", "18:02"]);
    const jun = sunTimes(at("2026-06-21T12:00:00"), LAT, LNG)!;
    expect([hhmm(jun.rise), hhmm(jun.set)]).toEqual(["06:03", "19:26"]);
  });
});

describe("cell", () => {
  it("reads a resting voltage the way the board's firmware does", () => {
    expect(percentOf(4200)).toBe(100);
    expect(percentOf(3790)).toBe(50);
    expect(percentOf(3755)).toBeCloseTo(35);
    expect(percentOf(3200)).toBe(0);
  });
});

/** A board waking every 10 minutes for three days: at rest it gains `gain` mV over each day and loses `drain`
 * over each night; while the sun is up the charger lifts what it reads by 80 mV. */
function simulate(node: string, start: number, gain: number, drain: number, until = at("2026-12-10T08:00:00")) {
  let rest = start;
  const from = at("2026-12-07T00:00:00").getTime();
  for (let time = from; time < until.getTime(); time += 600_000) {
    const sun = sunTimes(new Date(time), LAT, LNG)!;
    const day = time >= sun.rise.getTime() && time <= sun.set.getTime();
    const dayLen = sun.set.getTime() - sun.rise.getTime();
    rest = Math.min(4180, rest + (day ? (gain * 600_000) / dayLen : -(drain * 600_000) / (86_400_000 - dayLen)));
    recordChange({ ts: new Date(time).toISOString(), node, channel: "battery_mv", value: Math.round(rest + (day ? 80 : 0)), source: "device" });
  }
}

describe("battery report", () => {
  const now = at("2026-12-10T08:00:00");
  const live = () => ({ batteryAt: now.getTime() - 300_000, sleepS: 600 });

  beforeAll(() => {
    simulate("aaaaaaaaaaaa-climate", 3820, 60, 20);
    simulate("aaaaaaaaaaaa-motion", 3820, 60, 20); // the same board's second sensor: one board, reported once
    simulate("bbbbbbbbbbbb-climate", 3880, 10, 40);
    simulate("cccccccccccc-climate", 3850, 30, 20, at("2026-12-08T09:00:00"));
  });

  it("measures each day's sun and each night from resting readings, and keeps up on a good spot", () => {
    const [good] = batteryReport({ node: "aaaaaaaaaaaa", days: 3, now, lat: LAT, lng: LNG, detail: true, live });
    expect(good.board).toBe("aaaaaaaaaaaa");
    expect(good.verdict).toBe("ok");
    expect(good.flag).toBe(false);
    expect(good.cycles).toBe(3);
    // The charger's 80 mV lift in the sun never reaches a day's gain: dawn and dusk are both read at rest.
    const day = good.days!.find((measured) => measured.date === "2026-12-08")!;
    expect(day.gainMv).toBeGreaterThan(50);
    expect(day.gainMv).toBeLessThan(70);
    expect(day.peakMv! - day.duskMv!).toBeGreaterThan(60);
    expect(good.nights![0].drainMv).toBeGreaterThan(15);
    expect(good.nights![0].hours).toBeGreaterThan(11);
    expect(good.avg!.netPct).toBeGreaterThan(0);
    expect(good.months).toEqual([expect.objectContaining({ month: "2026-12", cycles: 3 })]);
    expect(good.daysWithoutSun).toBeGreaterThan(3);
  });

  it("flags a board whose spot gives it less than its nights take", () => {
    const report = batteryReport({ days: 3, now, lat: LAT, lng: LNG, live: (nodeId) => (nodeId.startsWith("cccc") ? undefined : live()) });
    expect(report.map((entry) => entry.board)).toEqual(["bbbbbbbbbbbb", "cccccccccccc", "aaaaaaaaaaaa"]);
    const short = report[0];
    expect(short.verdict).toBe("short");
    expect(short.flag).toBe(true);
    expect(short.avg!.netPct).toBeLessThan(-2);
    expect(short.note).toMatch(/short a day, over 3 days/);
    expect("days" in short).toBe(false);
  });

  it("flags a board that went quiet", () => {
    const [quiet] = batteryReport({ node: "cccccccccccc-climate", days: 3, now, lat: LAT, lng: LNG, live: () => undefined });
    expect(quiet.verdict).toBe("silent");
    expect(quiet.flag).toBe(true);
  });

  it("names a board by its MAC, and anything else by its id", () => {
    expect(boardOf("2c07f029dac8-climate")).toBe("2c07f029dac8");
    expect(boardOf("outdoor-probe")).toBe("outdoor-probe");
  });
});
