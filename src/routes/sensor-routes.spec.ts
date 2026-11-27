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
import { nodes, findNode, buildClientSensorData } from "../handlers/node.handler";

type Handler = (req: any, res: any) => any;
const handlers: Record<string, Handler> = {};
const fakeApp: any = {
  get: (path: string, ...h: Handler[]) => (handlers[`GET ${path}`] = h[h.length - 1]),
  post: (path: string, ...h: Handler[]) => (handlers[`POST ${path}`] = h[h.length - 1]),
};
initSensorRoutes(fakeApp);

function fakeRes() {
  const res: any = { statusCode: 200 };
  res.status = (s: number) => ((res.statusCode = s), res);
  res.send = (b: any) => ((res.body = b), res);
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
