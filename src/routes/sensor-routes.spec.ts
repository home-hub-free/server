/**
 * /sensor-declare response contract: mirrors /device-declare — the hub returns
 * the config it owns for the device to ADOPT at runtime (zone; and for presence
 * sensors the activity-LED flag, PRESENCE_LED). Old firmware ignored the
 * previous `true` body, so the shape change is compatible; new firmware parses
 * `ledOnActive` to decide whether the onboard LED mirrors detection.
 * Same pure-function harness as camera-routes.spec (handlers off a fake app).
 */
jest.mock("../handlers/websockets.handler", () => ({ io: { emit: jest.fn() } }));
jest.mock("../clients/ingestion", () => ({
  ...jest.requireActual("../clients/ingestion"),
  emitSensorEvent: jest.fn(),
  emitDeviceState: jest.fn(),
}));
jest.mock("../handlers/daily-events.handler", () => ({ dailyEvents: {} }));
jest.mock("../auth/middleware", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
}));

import { initSensorRoutes } from "./sensor-routes";
import { io } from "../handlers/websockets.handler";
import { nodes, findNode, buildClientSensorData, isStale } from "../handlers/node.handler";

type Handler = (req: any, res: any) => any;
const handlers: Record<string, Handler> = {};
const fakeApp: any = {
  get: (path: string, ...chain: Handler[]) => (handlers[`GET ${path}`] = chain[chain.length - 1]),
  post: (path: string, ...chain: Handler[]) => (handlers[`POST ${path}`] = chain[chain.length - 1]),
};
initSensorRoutes(fakeApp);

function fakeRes() {
  const res: any = { statusCode: 200 };
  res.status = (status: number) => ((res.statusCode = status), res);
  res.send = (body: any) => ((res.body = body), res);
  return res;
}

function declare(body: any) {
  const res = fakeRes();
  handlers["POST /sensor-declare"]({ body, ip: "::ffff:192.168.1.60" }, res);
  return res;
}

beforeEach(() => {
  nodes.length = 0;
});

describe("/sensor-declare response — hub-owned config adoption", () => {
  it("presence: carries the activity-LED flag, defaulting ON", () => {
    const res = declare({ id: "p1", name: "presence" });
    expect(res.body).toEqual({ ok: true, zone: null, ledOnActive: true });
  });

  it("presence: reflects the configured LED-off + assigned zone on the heartbeat", () => {
    declare({ id: "p1", name: "presence" });
    const set = fakeRes();
    handlers["POST /sensors-data-set"](
      { body: { id: "p1", data: { ledOnActive: false, zone: "sala" } } },
      set,
    );
    expect(set.body).toBe(true);
    const res = declare({ id: "p1", name: "presence" });
    expect(res.body).toEqual({ ok: true, zone: "sala", ledOnActive: false });
  });

  it("non-presence sensors: no ledOnActive key", () => {
    const res = declare({ id: "m1", name: "motion" });
    expect(res.body.ok).toBe(true);
    expect("ledOnActive" in res.body).toBe(false);
  });
});

describe("ledOnActive plumbing", () => {
  it("ships on the sensor client payload and survives a hub restart", () => {
    declare({ id: "p1", name: "presence" });
    handlers["POST /sensors-data-set"](
      { body: { id: "p1", data: { ledOnActive: false } } },
      fakeRes(),
    );
    expect(buildClientSensorData(findNode("p1")!)).toMatchObject({ ledOnActive: false });

    // A restart re-creates the node from the persisted record (mergeDBData via
    // Node.loadRecord, wired to NodesDB) — the setting must come back.
    nodes.length = 0;
    const res = declare({ id: "p1", name: "presence" });
    expect(res.body.ledOnActive).toBe(false);
  });
});

describe("sensor-node climate calibration (placedAt, acc/cal, sleep)", () => {
  function update(body: any) {
    const res = fakeRes();
    handlers["POST /sensor-update"]({ body }, res);
    return res;
  }

  it("no placedAt in the declare response until 'Placed here' is pressed", () => {
    const res = declare({ id: "c1", name: "temp/humidity" });
    expect("placedAt" in res.body).toBe(false);
  });

  it("'Placed here' stamps placedAt, the declare response carries it, a re-press moves it on", () => {
    declare({ id: "c1", name: "temp/humidity" });
    const placed = fakeRes();
    handlers["POST /sensor-placed"]({ body: { id: "c1" } }, placed);
    expect(placed.body.ok).toBe(true);
    const first = placed.body.placedAt;
    expect(declare({ id: "c1", name: "temp/humidity" }).body.placedAt).toBe(first);

    const again = fakeRes();
    handlers["POST /sensor-placed"]({ body: { id: "c1" } }, again);
    expect(again.body.placedAt).toBeGreaterThan(first);
    expect(findNode("c1")!.toClientData()).toMatchObject({ placedAt: again.body.placedAt });
  });

  it("'Placed here' refuses a non-temperature sensor", () => {
    declare({ id: "m1", name: "motion" });
    const res = fakeRes();
    handlers["POST /sensor-placed"]({ body: { id: "m1" } }, res);
    expect(res.statusCode).toBe(400);
  });

  it("acc/cal ride on /sensor-update; the value stays the plain 't:h' string", () => {
    declare({ id: "c1", name: "temp/humidity" });
    update({ id: "c1", value: "22.4:48.0", acc: 0.3, cal: { state: "measuring", n: 1, of: 3, offset: 5.8 } });
    const node = findNode("c1")!;
    expect(node.value).toBe("22.4:48.0");
    expect(buildClientSensorData(node)).toMatchObject({
      value: "22.4:48.0",
      acc: 0.3,
      cal: { state: "measuring", n: 1, of: 3, offset: 5.8 },
    });
    // runtime only: never persisted
    expect("acc" in node.toClientData()).toBe(false);
    expect("cal" in node.toClientData()).toBe(false);
  });

  it("an off cycle's back_s becomes a hub-side backAt", () => {
    declare({ id: "c1", name: "temp/humidity" });
    const before = Date.now();
    update({ id: "c1", value: "22.4:48.0", acc: 1, cal: { state: "off", back_s: 900 } });
    const cal = findNode("c1")!.cal!;
    expect(cal.backAt).toBeGreaterThanOrEqual(before + 900_000);
    expect("back_s" in cal).toBe(false);
  });

  it("a declared sleep keeps the node 1.5x as long; the next plain declare clears it", () => {
    const before = Date.now();
    declare({ id: "c1", name: "temp/humidity", sleep: 1080 });
    expect(findNode("c1")!.sleepUntil).toBeGreaterThanOrEqual(before + 1080 * 1500);
    declare({ id: "c1", name: "temp/humidity" });
    expect(findNode("c1")!.sleepUntil).toBe(0);
  });
});

// docs/plans/ESP32C3_FIRMWARE.md — the ESP32-C3 sensor node.
describe("one board, one hub sensor per reading", () => {
  it("a sensor node's readings land as ordinary sensors on one IP", () => {
    declare({ id: "a0b1c2d3e4f5-presence", name: "presence", version: "20261029.1" });
    declare({ id: "a0b1c2d3e4f5-climate", name: "temp/humidity", version: "20261029.1" });
    declare({ id: "a0b1c2d3e4f5-motion", name: "motion", version: "20261029.1" });

    const presence = findNode("a0b1c2d3e4f5-presence")!;
    const climate = findNode("a0b1c2d3e4f5-climate")!;
    const motion = findNode("a0b1c2d3e4f5-motion")!;
    expect([presence.category, climate.category, motion.category]).toEqual(["presence", "temp/humidity", "motion"]);
    expect(new Set([presence.ip, climate.ip, motion.ip])).toEqual(new Set(["192.168.1.60"]));
    // The presence one keeps every presence feature (here: the LED flag on its heartbeat).
    expect(declare({ id: "a0b1c2d3e4f5-presence", name: "presence" }).body.ledOnActive).toBe(true);
  });
});

describe("battery boards: declared sleep + battery", () => {
  it("keeps a sleepy node for about two sleeps instead of 30 s, and takes its battery", () => {
    declare({ id: "b1-climate", name: "temp/humidity", sleep: 600, battery: 87.4 });
    const node = findNode("b1-climate")!;
    expect(node.sleepS).toBe(600);
    expect(buildClientSensorData(node)).toMatchObject({ sleepS: 600, battery: 87 });

    const t0 = node.lastPing.getTime();
    expect(isStale(node, new Date(t0 + 60_000))).toBe(false);
    expect(isStale(node, new Date(t0 + 1_200_000))).toBe(false);
    expect(isStale(node, new Date(t0 + 1_240_000))).toBe(true);
  });

  it("an always-on node still goes stale after 30 s; dropping `sleep` restores that", () => {
    declare({ id: "m2", name: "motion" });
    const node = findNode("m2")!;
    const t0 = node.lastPing.getTime();
    expect(isStale(node, new Date(t0 + 29_000))).toBe(false);
    expect(isStale(node, new Date(t0 + 31_000))).toBe(true);

    declare({ id: "m2", name: "motion", sleep: 600 });
    expect(node.sleepS).toBe(600);
    declare({ id: "m2", name: "motion" });
    expect(node.sleepS).toBe(0);
    expect("sleepS" in buildClientSensorData(node)).toBe(false);
  });

  it("ignores junk: negative or non-numeric sleep, out-of-range battery is clamped", () => {
    declare({ id: "b2", name: "motion", sleep: "abc", battery: 140 });
    const node = findNode("b2")!;
    expect(node.sleepS).toBe(0);
    expect(node.battery).toBe(100);
    declare({ id: "b2", name: "motion", sleep: -5, battery: "x" });
    expect(node.sleepS).toBe(0);
    expect(node.battery).toBe(100); // a junk battery keeps the last good one
  });

  it("keeps battery, battery_mv, charger_fault and the board's wake interval in history, a change only", () => {
    const { historyBetween } = jest.requireActual("../db/history.repo");
    const from = new Date(Date.now() - 1000).toISOString();
    declare({ id: "b3-climate", name: "temp/humidity", sleep: 600, battery: 62, battery_mv: 3830, charger_fault: false });
    declare({ id: "b3-climate", name: "temp/humidity", sleep: 600, battery: 62, battery_mv: 3825, charger_fault: true });
    declare({ id: "b3-climate", name: "temp/humidity", sleep: 1200, battery: 62, battery_mv: 3825, charger_fault: true });
    const node = findNode("b3-climate")!;
    expect(buildClientSensorData(node)).toMatchObject({ battery: 62, chargerFault: true });

    const to = new Date(Date.now() + 1000).toISOString();
    const rows = historyBetween({ nodes: ["b3-climate"], from, to }).rows.map((row: any) => [row.channel, row.value, row.source]);
    expect(rows).toEqual([
      ["charger_fault", false, "device"], ["battery_mv", 3830, "device"], ["battery", 62, "device"], ["sleep", 600, "device"],
      ["charger_fault", true, "device"], ["battery_mv", 3825, "device"],
      ["sleep", 1200, "device"],
    ]);
  });
  it("tells a battery board how often its readings are wanted; a board without a cell is not told", () => {
    expect(declare({ id: "b5-climate", name: "temp/humidity", sleep: 600, battery: 70, battery_mv: 3870 }).body.wakeWant).toBe(1800);
    expect(declare({ id: "u1-climate", name: "temp/humidity" }).body.wakeWant).toBeUndefined();
  });
  it("sends the cell's voltage and when it was read, live to the dashboard on every wake", () => {
    declare({ id: "b4-climate", name: "temp/humidity", sleep: 600, battery: 80, battery_mv: 3980, charger_fault: false });
    (io.emit as jest.Mock).mockClear();
    const before = Date.now();
    declare({ id: "b4-climate", name: "temp/humidity", sleep: 600, battery: 79, battery_mv: 3970, charger_fault: false });
    const node = findNode("b4-climate")!;
    expect(buildClientSensorData(node)).toMatchObject({ battery: 79, batteryMv: 3970, chargerFault: false });
    expect(node.batteryAt).toBeGreaterThanOrEqual(before);
    expect(io.emit).toHaveBeenCalledWith("sensor-update", {
      id: "b4-climate", battery: 79, batteryMv: 3970, chargerFault: false, batteryAt: node.batteryAt,
    });

    // A board without a battery says nothing about one.
    (io.emit as jest.Mock).mockClear();
    declare({ id: "m5", name: "motion" });
    declare({ id: "m5", name: "motion" });
    expect(io.emit).not.toHaveBeenCalledWith("sensor-update", expect.anything());
    expect("batteryAt" in buildClientSensorData(findNode("m5")!)).toBe(false);
  });
});
