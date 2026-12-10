/**
 * /printer/:id proxy — the auth + audit boundary for a printer node:
 *   1. calls forward to the node at its declared address/port, with the node token,
 *      and MIRROR its status (404/409/504 pass through with their {error} bodies);
 *   2. an action's JSON body becomes the node's query parameters;
 *   3. an unknown id, or a device that is not a printer, is 404; a node that cannot
 *      be reached is 502, never a crash;
 *   4. a report that says a print finished or failed is announced once.
 * Same pure-function harness as camera-routes.spec (handlers off a fake app).
 */
import axios from "axios";

jest.mock("axios");
jest.mock("../auth/middleware", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
}));
jest.mock("../handlers/websockets.handler", () => ({ io: { emit: jest.fn() } }));
jest.mock("../handlers/node.handler", () => ({ findNode: jest.fn() }));

import {
  initPrinterRoutes,
  capturePrinterDeclare,
  notePrinterReport,
  printerEvent,
  __setPrinterAnnounce,
} from "./printer-routes";
import { findNode } from "../handlers/node.handler";
import { io } from "../handlers/websockets.handler";

const mockedAxios = axios as jest.Mocked<typeof axios>;
const mockedFind = findNode as jest.Mock;

type Handler = (req: any, res: any) => Promise<void>;
const handlers: Record<string, Handler> = {};
const fakeApp: any = {
  get: (path: string, routeHandler: Handler) => (handlers[`GET ${path}`] = routeHandler),
  post: (path: string, _auth: any, routeHandler: Handler) => (handlers[`POST ${path}`] = routeHandler),
  delete: (path: string, _auth: any, routeHandler: Handler) => (handlers[`DELETE ${path}`] = routeHandler),
};
initPrinterRoutes(fakeApp);

function fakeRes() {
  const res: any = { statusCode: 200 };
  res.status = (status: number) => ((res.statusCode = status), res);
  res.send = (body: any) => ((res.body = body), res);
  return res;
}

const printer = { id: "printer-1", name: "printer", ip: "192.168.1.50", zone: "taller", value: {} };
const member = { id: "u1", username: "david", displayName: "David", prefs: {}, createdAt: "" };

describe("/printer/:id/camera", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedFind.mockImplementation((id: string) => (id === "printer-1" ? printer : undefined));
    delete process.env.PRINTER_CAM_PORT;
  });

  function streamRes() {
    const res: any = fakeRes();
    res.headers = {};
    res.setHeader = (key: string, value: string) => (res.headers[key] = value);
    res.on = jest.fn();
    res.end = jest.fn();
    return res;
  }

  it("pipes the camera service's stream through, on port 8081 by default", async () => {
    const pipe = jest.fn();
    mockedAxios.request.mockResolvedValueOnce({
      status: 200,
      headers: { "content-type": "multipart/x-mixed-replace; boundary=frame" },
      data: { pipe, on: jest.fn() },
    } as any);
    const res = streamRes();
    await handlers["GET /printer/:id/camera/stream"]({ params: { id: "printer-1" } }, res);
    expect(mockedAxios.request).toHaveBeenCalledWith(expect.objectContaining({
      url: "http://192.168.1.50:8081/stream", responseType: "stream", timeout: 0,
    }));
    expect(res.headers["content-type"]).toBe("multipart/x-mixed-replace; boundary=frame");
    expect(pipe).toHaveBeenCalledWith(res);
  });

  it("a snapshot goes to /snapshot on PRINTER_CAM_PORT; no camera service is 502", async () => {
    process.env.PRINTER_CAM_PORT = "9000";
    mockedAxios.request.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const res = streamRes();
    await handlers["GET /printer/:id/camera/snapshot"]({ params: { id: "printer-1" } }, res);
    expect(mockedAxios.request).toHaveBeenCalledWith(expect.objectContaining({ url: "http://192.168.1.50:9000/snapshot" }));
    expect(res.statusCode).toBe(502);
  });

  it("an unknown printer is 404", async () => {
    const res = streamRes();
    await handlers["GET /printer/:id/camera"]({ params: { id: "nope" } }, res);
    expect(res.statusCode).toBe(404);
    expect(mockedAxios.request).not.toHaveBeenCalled();
  });
});

describe("/printer/:id proxy", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedFind.mockImplementation((id: string) => (id === "printer-1" ? printer : id === "lamp" ? { id: "lamp", name: "light", ip: "192.168.1.9" } : undefined));
    delete process.env.PRINTER_NODE_TOKEN;
  });

  it("forwards a read to the node on port 80 by default", async () => {
    mockedAxios.request.mockResolvedValueOnce({ status: 200, data: { state: "idle" } } as any);
    const res = fakeRes();
    await handlers["GET /printer/:id/status"]({ params: { id: "printer-1" }, query: {} }, res);
    expect(mockedAxios.request).toHaveBeenCalledWith(expect.objectContaining({ method: "get", url: "http://192.168.1.50/status" }));
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ state: "idle" });
  });

  it("uses the port the node declared, and sends the node token", async () => {
    capturePrinterDeclare(printer, { port: 8140 });
    process.env.PRINTER_NODE_TOKEN = "s3cret";
    mockedAxios.request.mockResolvedValueOnce({ status: 200, data: { state: "printing" } } as any);
    const res = fakeRes();
    await handlers["POST /printer/:id/print"]({ params: { id: "printer-1" }, body: { file: "case.gcode" }, user: member }, res);
    expect(mockedAxios.request).toHaveBeenCalledWith(expect.objectContaining({
      method: "post",
      url: "http://192.168.1.50:8140/print",
      params: { file: "case.gcode" },
      headers: expect.objectContaining({ "X-Node-Token": "s3cret" }),
    }));
    expect(res.statusCode).toBe(200);
    capturePrinterDeclare(printer, { port: 80 });
  });

  it("turns booleans in an action body into the node's 1/0 parameters and drops blanks", async () => {
    mockedAxios.request.mockResolvedValueOnce({ status: 200, data: {} } as any);
    await handlers["POST /printer/:id/power"]({ params: { id: "printer-1" }, body: { on: false, force: true, junk: "x" }, user: member }, fakeRes());
    expect(mockedAxios.request).toHaveBeenCalledWith(expect.objectContaining({ params: { on: "0", force: "1" } }));

    mockedAxios.request.mockResolvedValueOnce({ status: 200, data: {} } as any);
    await handlers["POST /printer/:id/upload-sd"]({ params: { id: "printer-1" }, body: { file: "a.gcode", name: "", print: true }, user: member }, fakeRes());
    expect(mockedAxios.request).toHaveBeenLastCalledWith(expect.objectContaining({ params: { file: "a.gcode", print: "1" } }));
  });

  it("mirrors the node's refusals", async () => {
    mockedAxios.request.mockResolvedValueOnce({ status: 409, data: { error: "a job is already running" } } as any);
    const res = fakeRes();
    await handlers["POST /printer/:id/print"]({ params: { id: "printer-1" }, body: { file: "case.gcode" } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: "a job is already running" });
  });

  it("streams an upload to the node and requires a name", async () => {
    const res = fakeRes();
    await handlers["POST /printer/:id/files"]({ params: { id: "printer-1" }, query: {}, headers: {} }, res);
    expect(res.statusCode).toBe(400);
    expect(mockedAxios.request).not.toHaveBeenCalled();

    mockedAxios.request.mockResolvedValueOnce({ status: 200, data: { name: "case.gcode" } } as any);
    const upload = { params: { id: "printer-1" }, query: { name: "case.gcode" }, headers: { "content-length": "42" }, user: member };
    const res2 = fakeRes();
    await handlers["POST /printer/:id/files"](upload, res2);
    expect(mockedAxios.request).toHaveBeenCalledWith(expect.objectContaining({
      method: "post",
      url: "http://192.168.1.50/files",
      params: { name: "case.gcode" },
      data: upload, // the request itself: its body is piped through
      headers: expect.objectContaining({ "Content-Length": "42", "Content-Type": "application/octet-stream" }),
    }));
    expect(res2.body).toEqual({ name: "case.gcode" });
  });

  it("escapes the file name on delete", async () => {
    mockedAxios.request.mockResolvedValueOnce({ status: 200, data: { ok: true } } as any);
    await handlers["DELETE /printer/:id/files/:name"]({ params: { id: "printer-1", name: "battery case.gcode" }, user: member }, fakeRes());
    expect(mockedAxios.request).toHaveBeenCalledWith(expect.objectContaining({ method: "delete", url: "http://192.168.1.50/files/battery%20case.gcode" }));
  });

  it("answers 404 for an unknown id and for a device that is not a printer", async () => {
    for (const id of ["nope", "lamp"]) {
      const res = fakeRes();
      await handlers["POST /printer/:id/cancel"]({ params: { id }, body: {} }, res);
      expect(res.statusCode).toBe(404);
    }
    expect(mockedAxios.request).not.toHaveBeenCalled();
  });

  it("maps an unreachable node to 502", async () => {
    mockedAxios.request.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const res = fakeRes();
    await handlers["POST /printer/:id/pause"]({ params: { id: "printer-1" }, body: {} }, res);
    expect(res.statusCode).toBe(502);
  });
});

describe("printer announcements", () => {
  it("speaks up when a print finishes or fails, and not otherwise", () => {
    const at = (state: string, extra: any = {}) => ({ state, file: "battery_case.gcode", error: "", ...extra });
    expect(printerEvent(at("printing"), at("done"), "en")).toEqual({ kind: "finished", text: "The print of battery case is finished." });
    expect(printerEvent(at("heating"), at("error"), "en")).toEqual({ kind: "failed", text: "The print of battery case failed." });
    expect(printerEvent(at("sd-printing", { file: "" }), at("idle", { file: "" }), "en")).toEqual({ kind: "finished", text: "The print is finished." });
    expect(printerEvent(at("printing"), at("done"), "es")?.text).toBe("La impresión de battery case terminó.");

    expect(printerEvent(at("printing"), at("printing"), "en")).toBeNull(); // a progress report
    expect(printerEvent(at("printing"), at("paused"), "en")).toBeNull();
    expect(printerEvent(at("printing"), at("cancelled"), "en")).toBeNull(); // someone did that on purpose
    expect(printerEvent(at("uploading"), at("done"), "en")).toBeNull();     // a transfer, not a print
    expect(printerEvent(at("done"), at("done"), "en")).toBeNull();
    expect(printerEvent(0, at("idle"), "en")).toBeNull();                   // the first report after a declare
  });

  it("reports a temperature fault once", () => {
    const fault = { state: "error", file: "a.gcode", error: "temperature fault: the nozzle is at 290 C (limit 275)" };
    expect(printerEvent({ state: "printing", file: "a.gcode", error: "" }, fault, "en")?.kind).toBe("fault");
    expect(printerEvent(fault, fault, "en")).toBeNull();
  });

  it("announces in the printer's zone and tells the dashboard", () => {
    const said: Array<[string, string | null | undefined]> = [];
    __setPrinterAnnounce((text, zone) => said.push([text, zone]));
    const node = { id: "printer-1", name: "printer", zone: "taller", value: { state: "done", file: "case.gcode", error: "" } };
    notePrinterReport(node, { state: "printing", file: "case.gcode", error: "" });
    expect(said).toHaveLength(1);
    expect(said[0][1]).toBe("taller");
    expect((io.emit as jest.Mock)).toHaveBeenCalledWith("printer-event", expect.objectContaining({ id: "printer-1", kind: "finished" }));

    notePrinterReport({ ...node, name: "light" }, { state: "printing" }); // not a printer
    notePrinterReport(node, node.value);                                   // nothing changed
    expect(said).toHaveLength(1);
    __setPrinterAnnounce(null);
  });
});
