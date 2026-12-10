/**
 * Who is home: the pure readings (home.ts), the neighbour-table parse (knock.ts) and one reading folded into the kept
 * state (driver.ts `step`), with the table and the rooms handed in.
 */
jest.mock("../handlers/websockets.handler", () => ({ io: { emit: jest.fn() } }));
jest.mock("../clients/ingestion", () => ({ emitSensorEvent: jest.fn(), emitDeviceState: jest.fn(), emitDeviceDeclare: jest.fn(), initIngestion: jest.fn() }));
import { db } from "../db/connection";
import { phonesRepo } from "../db/phones.repo";
import { findNode } from "../handlers/node.handler";
import { AWAY_AFTER_MS, RETURN_AFTER_MS, houseIs, whereIs } from "./home";
import { parseNeighbours, subnet } from "./knock";
import { __resetHome, setStays } from "./driver";
import { awayNow, homeNow } from "./home-now";
import { ANYONE_ID, memberNodeId } from "./home-sensors";
import { step } from "./home-step";

const T0 = Date.parse("2026-12-09T10:00:00Z");
const MIN = 60_000;

describe("whereIs", () => {
  const paired = (answeredAt: number, namedAt = 0) => ({ paired: true, answeredAt, namedAt });
  it("is home on an answer, and stays home through a short silence", () => {
    expect(whereIs(paired(T0), "away", T0, 0)).toBe("home");
    expect(whereIs(paired(T0), "home", T0 + AWAY_AFTER_MS - 1, 0)).toBe("home");
  });
  it("turns away only after the whole wait of silence", () => {
    expect(whereIs(paired(T0), "home", T0 + AWAY_AFTER_MS, 0)).toBe("away");
  });
  it("a camera or a voice overrules a silent phone", () => {
    expect(whereIs(paired(T0, T0 + 50 * MIN), "away", T0 + 55 * MIN, 0)).toBe("home");
  });
  it("without a phone a member is never away", () => {
    expect(whereIs({ paired: false, answeredAt: 0, namedAt: 0 }, "home", T0, 0)).toBe("unknown");
    expect(whereIs({ paired: false, answeredAt: 0, namedAt: T0 }, "unknown", T0 + MIN, 0)).toBe("home");
  });
  it("a restart does not turn anyone away for the time the hub was down", () => {
    const boot = T0 + 3 * 3600_000;
    expect(whereIs(paired(T0), "home", boot + MIN, boot)).toBe("home");
    expect(whereIs(paired(T0), "home", boot + AWAY_AFTER_MS, boot)).toBe("away");
  });
});

describe("houseIs", () => {
  const base = { sensedAt: 0, stays: false, now: T0, since: 0, prev: "occupied" as const };
  it("is empty only when every phone is away, nothing was sensed and nobody stays", () => {
    expect(houseIs({ ...base, members: ["away", "away", "unknown"] })).toBe("empty");
    expect(houseIs({ ...base, members: ["away", "home"] })).toBe("occupied");
    expect(houseIs({ ...base, members: ["away"], sensedAt: T0 - MIN })).toBe("occupied");
    expect(houseIs({ ...base, members: ["away"], stays: true })).toBe("occupied");
  });
  it("with no phone paired it is never known empty", () => {
    expect(houseIs({ ...base, members: ["unknown", "unknown"] })).toBe("unknown");
  });
});

describe("the neighbour table", () => {
  it("keeps who has an address, and marks the ones the kernel just confirmed", () => {
    const rows = parseNeighbours(JSON.stringify([
      { dst: "192.168.1.5", dev: "e0", lladdr: "AA:bb:cc:00:11:22", state: ["REACHABLE"] },
      { dst: "192.168.1.6", dev: "e0", lladdr: "aa:bb:cc:00:11:33", state: ["STALE"] },
      { dst: "192.168.1.7", dev: "e0", state: ["FAILED"] },
    ]));
    expect(rows).toEqual([
      { ip: "192.168.1.5", mac: "aa:bb:cc:00:11:22", fresh: true },
      { ip: "192.168.1.6", mac: "aa:bb:cc:00:11:33", fresh: false },
    ]);
    expect(parseNeighbours("not json")).toEqual([]);
  });
  it("lists the hub's own network without the hub", () => {
    const ips = subnet({ eth: [{ address: "192.168.1.232", family: "IPv4", internal: false } as any] });
    expect(ips).toHaveLength(253);
    expect(ips).not.toContain("192.168.1.232");
  });
});

describe("step", () => {
  const MAC = "e6:00:00:00:00:01";
  const answer = [{ ip: "192.168.1.50", mac: MAC, fresh: true }];
  const room = (people: any[]) => ({ cocina: { zone: "cocina", occupied: true, count: people.length, people, source: ["vision"], observedAt: "" } }) as any;
  beforeEach(() => {
    __resetHome();
    for (const table of ["phone_gaps", "phones", "nodes", "kv_config", "users"]) db.exec(`DELETE FROM ${table}`);
    db.prepare("INSERT INTO users (id, username, display_name, pass_hash) VALUES ('ana', 'ana', 'Ana', 'x'), ('david', 'david', 'David', 'x')").run();
    phonesRepo.pair({ user_id: "ana", mac: MAC, ip: "192.168.1.50", label: "iPhone", paired_at: new Date(T0).toISOString(), last_answer: null });
  });

  it("follows a member out and back, and the house with her", () => {
    step(T0, answer, {});
    expect(homeNow(T0)!.members.find((member) => member.id === "ana")!.where).toBe("home");
    expect(homeNow(T0)!.members.find((member) => member.id === "david")!.where).toBe("unknown");
    expect(homeNow(T0)!.house).toBe("occupied");
    expect(findNode(memberNodeId("ana"))!.value).toBe(true);
    expect(findNode(memberNodeId("david"))).toBeUndefined();

    step(T0 + 5 * MIN, [], {});
    expect(awayNow("Ana")).toBe(false); // five silent minutes are not away
    step(T0 + AWAY_AFTER_MS + MIN, [], {});
    expect(awayNow("ana")).toBe(true);
    expect(awayNow("david")).toBe(false); // unknown is never away
    expect(homeNow()!.house).toBe("empty");
    expect(awayNow("casa")).toBe(true);
    expect(phonesRepo.openGap("ana")).toBeTruthy();

    const back = T0 + AWAY_AFTER_MS + RETURN_AFTER_MS + 2 * MIN;
    step(back, answer, {});
    const ana = homeNow(back)!.members.find((member) => member.id === "ana")!;
    expect(ana.where).toBe("home");
    expect(ana.returnedAt).toBe(new Date(back).toISOString());
    expect(phonesRepo.openGap("ana")).toBeUndefined();
    expect(homeNow(back)!.house).toBe("occupied");
    expect(findNode(ANYONE_ID)).toBeDefined();
  });

  it("a short trip is not a return", () => {
    step(T0, answer, {});
    step(T0 + AWAY_AFTER_MS + MIN, [], {});
    step(T0 + AWAY_AFTER_MS + 5 * MIN, answer, {});
    expect(homeNow()!.members.find((member) => member.id === "ana")!.returnedAt).toBeUndefined();
  });

  it("a face keeps her home while her phone is silent, and the record says the phone was wrong", () => {
    step(T0, answer, {});
    const named = room([{ id: "ana", name: "Ana", cls: "household" }]);
    step(T0 + 2 * MIN, [], {});
    step(T0 + AWAY_AFTER_MS + MIN, [], named);
    expect(awayNow("ana")).toBe(false);
    expect(phonesRepo.openGap("ana")!.seen_inside).toBe(1);
  });

  it("a body nobody can name, or someone left staying, keeps the house occupied", () => {
    step(T0, answer, {});
    step(T0 + AWAY_AFTER_MS + MIN, [], room([{ cls: "unknown" }]));
    expect(awayNow("ana")).toBe(true);
    expect(homeNow()!.house).toBe("occupied");
    step(T0 + 3 * AWAY_AFTER_MS, [], {});
    expect(homeNow()!.house).toBe("empty");
    setStays(true, "mamá");
    expect(homeNow()!.house).toBe("occupied");
    expect(homeNow()!.stays!.who).toBe("mamá");
  });
});

describe("a reminder for someone who is out", () => {
  it("waits for them instead of dropping to the quiet surface", () => {
    const { planDelivery } = require("../timers/scheduler");
    const row = { kind: "reminder", for_person: "ana", all_day: 0, fire_at: new Date(T0 - 3 * 3600_000).toISOString(), zone: null } as any;
    expect(planDelivery(row, {}, new Date(T0)).action).toBe("quiet-surface");
    expect(planDelivery(row, {}, new Date(T0), (person: string) => person === "ana")).toEqual({ action: "hold", reason: "ana is out" });
  });
});

describe("the roster sensors", () => {
  it("fire the house's rules like any sensor, on the channel the routines read", () => {
    const { Node } = require("../classes/node.class");
    const seen: any[] = [];
    const before = Node.automations;
    Node.automations = (node: any, channel: string, value: any) => seen.push([node.id, channel, value]);
    __resetHome();
    for (const table of ["phone_gaps", "phones", "nodes", "kv_config", "users"]) db.exec(`DELETE FROM ${table}`);
    db.prepare("INSERT INTO users (id, username, display_name, pass_hash) VALUES ('ana', 'ana', 'Ana', 'x')").run();
    phonesRepo.pair({ user_id: "ana", mac: "e6:00:00:00:00:09", ip: "192.168.1.51", label: "", paired_at: new Date(T0).toISOString(), last_answer: null });
    step(T0, [], {});                                                   // paired, never answered: nothing is known yet
    step(T0 + MIN, [{ ip: "192.168.1.51", mac: "e6:00:00:00:00:09", fresh: true }], {});
    Node.automations = before;
    expect(seen).toContainEqual(["home-ana", "presence", true]);
    expect(seen).toContainEqual(["home-anyone", "presence", true]);
  });
});
