/**
 * /patterns — who may call what, and the read shape. Auth is mocked as in profile-routes.spec: the `x-test-user`
 * header is a signed-in member, `x-test-service` the service token, neither is a 401.
 */
jest.mock("../auth/middleware", () => {
  const who = (req: any) => {
    const id = req.headers["x-test-user"];
    if (id) req.user = { id, username: id, displayName: id };
    return !!id;
  };
  return {
    requireAuth: (req: any, res: any, next: any) => (who(req) || req.headers["x-test-service"] ? next() : res.status(401).json({ error: "unauthorized" })),
    requireMember: (req: any, res: any, next: any) => (who(req) ? next() : res.status(401).json({ error: "unauthorized" })),
    isOwner: (user: any) => user?.id === "david",
  };
});
import express from "express";
import http from "http";
import { AddressInfo } from "net";
import { db } from "../db/connection";
import { initPatternsRoutes } from "./patterns-routes";

let server: http.Server; let base = "";
const SVC = { "x-test-service": "1" };
const DAVID = { "x-test-user": "david" };
const ANA = { "x-test-user": "ana" };

function call(method: string, path: string, body?: any, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(base + path, { method, headers: { "content-type": "application/json", ...headers } }, (res) => {
      let raw = ""; res.on("data", (chunk) => (raw += chunk)); res.on("end", () => resolve({ status: res.statusCode || 0, json: raw ? JSON.parse(raw) : null }));
    });
    req.on("error", reject); if (data) req.write(data); req.end();
  });
}

const pat = (over: any = {}) => ({
  kind: "device", source: "hand", thing: "node:lamp:power:on", node: "lamp", channel: "power", value: true,
  zone: "sala", person: "david", rhythm: "weekdays", from: "06:50", to: "07:20", hits: 7, chances: 8,
  marks: [{ day: "2026-11-25", hit: true }], guess: false, flag: null, text: null, ...over,
});

beforeAll((done) => {
  const app = express(); app.use(express.json()); initPatternsRoutes(app);
  server = app.listen(0, () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; done(); });
});
afterAll((done) => { server.close(done); });
beforeEach(() => {
  for (const table of ["pattern_predictions", "patterns", "effects", "timers", "nodes", "users"]) db.exec(`DELETE FROM ${table}`);
  db.prepare("INSERT INTO nodes (id, data) VALUES ('lamp', ?)").run(JSON.stringify({ name: "Lampara", zone: "sala" }));
  db.prepare("INSERT INTO users (id, username, display_name, pass_hash) VALUES ('david', 'david', 'David', 'x')").run();
});

describe("/patterns", () => {
  it("only the service token may PUT", async () => {
    expect((await call("PUT", "/patterns", { patterns: [] })).status).toBe(401);
    expect((await call("PUT", "/patterns", { patterns: [] }, DAVID)).status).toBe(403);
    expect((await call("PUT", "/patterns", { patterns: [] }, SVC)).status).toBe(200);
  });

  it("GET is for the owner or the service token", async () => {
    expect((await call("GET", "/patterns")).status).toBe(401);
    expect((await call("GET", "/patterns", undefined, ANA)).status).toBe(403);
    expect((await call("GET", "/patterns", undefined, DAVID)).status).toBe(200);
    expect((await call("GET", "/patterns", undefined, SVC)).status).toBe(200);
  });

  it("PUT returns the ids in the order sent, and GET serves them with name, person_name and handled", async () => {
    const put = await call("PUT", "/patterns", { patterns: [pat({ predict: "2026-12-07" }), pat({ thing: "zone:sala", kind: "room", source: "rooms", node: null, channel: null, value: null, person: null })], outcomes: [] }, SVC);
    expect(put.json.ids).toHaveLength(2);
    const got = (await call("GET", "/patterns", undefined, DAVID)).json;
    expect(got.patterns[0]).toMatchObject({ id: put.json.ids[0], name: "Lampara", person_name: "David", handled: null, state: "live", from: "06:50", value: true });
    expect(got.patterns[1]).toMatchObject({ name: null, person_name: null });
    expect(got.open).toEqual([{ id: put.json.ids[0], day: "2026-12-07" }]);
    expect(got.score).toBeNull();
  });

  it("scores outcomes, hides gone unless ?all=1", async () => {
    const [first, second] = (await call("PUT", "/patterns", { patterns: [pat({ predict: "2026-12-07" }), pat({ thing: "node:fan:power:on", node: "fan" })] }, SVC)).json.ids;
    await call("PUT", "/patterns", { patterns: [{ ...pat(), id: first }], outcomes: [{ id: first, day: "2026-12-07", hit: true }] }, SVC);
    const got = (await call("GET", "/patterns", undefined, SVC)).json;
    expect(got.patterns.map((pattern: any) => pattern.id)).toEqual([first]);
    expect(got.score).toEqual({ day: "2026-12-07", right: 1, of: 1 });
    expect((await call("GET", "/patterns?all=1", undefined, SVC)).json.patterns.map((pattern: any) => pattern.id)).toEqual([first, second]);
  });

  it("refuses a malformed body with 400", async () => {
    expect((await call("PUT", "/patterns", {}, SVC)).status).toBe(400);
    expect((await call("PUT", "/patterns", { patterns: [pat({ kind: "pet" })] }, SVC)).status).toBe(400);
    expect((await call("PUT", "/patterns", { patterns: [pat({ from: "7am" })] }, SVC)).status).toBe(400);
    expect((await call("PUT", "/patterns", { patterns: [pat({ marks: "no" })] }, SVC)).status).toBe(400);
    expect((await call("PUT", "/patterns", { patterns: [pat({ id: 999 })] }, SVC)).status).toBe(400);
    expect((await call("PUT", "/patterns", { patterns: [], outcomes: [{ id: 1 }] }, SVC)).status).toBe(400);
  });

  it("only the signed-in owner dismisses; a dismissed pattern stays dismissed", async () => {
    const [id] = (await call("PUT", "/patterns", { patterns: [pat()] }, SVC)).json.ids;
    expect((await call("POST", `/patterns/${id}/dismiss`, {}, SVC)).status).toBe(401);
    expect((await call("POST", `/patterns/${id}/dismiss`, {}, ANA)).status).toBe(403);
    expect((await call("POST", `/patterns/999/dismiss`, {}, DAVID)).status).toBe(404);
    expect((await call("POST", `/patterns/${id}/dismiss`, {}, DAVID)).status).toBe(200);
    await call("PUT", "/patterns", { patterns: [{ ...pat({ hits: 9 }), id }] }, SVC);
    expect((await call("GET", "/patterns", undefined, DAVID)).json.patterns[0]).toMatchObject({ state: "dismissed", hits: 9 });
  });
});
