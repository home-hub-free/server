/**
 * 3D printer proxy — the AUTH + AUDIT boundary for a printer node.
 *
 * A printer node (`printer-node/` on a Raspberry Pi plugged into the printer's USB)
 * declares itself like any device (`name: "printer"`), reports its state through
 * `/device-value-set`, and serves its own HTTP API. That API can start heaters and
 * motors, so the node only accepts changes that carry its shared token, and the
 * DASHBOARD comes through here instead: `requireAuth` resolves the member (or admits
 * the reader via HUB_SERVICE_TOKEN), the call is forwarded with the token, and a
 * successful action is logged with who asked for it. Reads stay open, matching the
 * house rule that GETs are unauthenticated.
 *
 * The node's status and error bodies are forwarded as-is: 404 no such file, 409 the
 * printer cannot do that right now ({error}), 504 the printer did not answer. A node
 * that cannot be reached maps to 502.
 *
 * It also turns the node's state reports into announcements: a print that finished
 * or failed is spoken through the assistant and pushed to the dashboard
 * (`printer-event`).
 */
import { Express, Request, Response } from "express";
import axios, { Method } from "axios";
import { requireAuth } from "../auth/middleware";
import { findNode } from "../handlers/node.handler";
import { io } from "../handlers/websockets.handler";
import { log, EVENT_TYPES } from "../logger";

export const PRINTER_CATEGORY = "printer";

const TIMEOUT = 30000; // listing the printer's SD card can take 20 s

/** The port each printer node's API listens on, from its declare (default 80, like
 * the ESP fleet). Runtime only, refreshed on every declare heartbeat like `ip`. */
const ports = new Map<string, number>();

type PrinterNode = { id: string; name: string; ip: string | null; zone: string; value: any };

/** Called from `/device-declare`: remember where a printer node's API listens. */
export function capturePrinterDeclare(node: { id: string; name: string }, body: any): void {
  if (node.name !== PRINTER_CATEGORY) return;
  const port = Number(body?.port);
  if (Number.isInteger(port) && port > 0 && port < 65536) ports.set(String(node.id), port);
}

function nodeUrl(node: PrinterNode): string {
  const port = ports.get(String(node.id)) ?? 80;
  return `http://${node.ip}${port === 80 ? "" : `:${port}`}`;
}

function camPort(): number {
  const port = Number(process.env.PRINTER_CAM_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 8081;
}

/** Resolve `:id` to a declared printer node, answering 404/503 itself otherwise. */
function printerNode(request: Request, response: Response): PrinterNode | null {
  const node = findNode(request.params.id) as unknown as PrinterNode | undefined;
  if (!node || node.name !== PRINTER_CATEGORY) {
    response.status(404).send({ error: "unknown printer" });
    return null;
  }
  if (!node.ip) {
    response.status(503).send({ error: "the printer node has not reported its address yet" });
    return null;
  }
  return node;
}

type ForwardOptions = { params?: Record<string, unknown>; data?: unknown; headers?: Record<string, string> };

/** Forward one call to the printer node, mirroring its status/body back. Returns the
 * response body on 2xx (for the audit line), null otherwise. */
async function forward(
  node: PrinterNode,
  response: Response,
  method: Method,
  path: string,
  options: ForwardOptions = {},
): Promise<any | null> {
  // Read the token per call so a hub restart is not needed to pick it up in tests.
  const token = process.env.PRINTER_NODE_TOKEN || "";
  try {
    const upstream = await axios.request({
      method,
      url: `${nodeUrl(node)}${path}`,
      params: options.params,
      data: options.data,
      headers: { ...(token ? { "X-Node-Token": token } : {}), ...(options.headers || {}) },
      timeout: TIMEOUT,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      validateStatus: () => true, // mirror everything, even 4xx/5xx
    });
    response.status(upstream.status).send(upstream.data);
    return upstream.status >= 200 && upstream.status < 300 ? upstream.data : null;
  } catch {
    response.status(502).send({ error: "printer node unreachable" });
    return null;
  }
}

/** Who asked: a member session by name, otherwise the reader / scheduler. */
function actor(request: Request): string {
  return request.user ? request.user.displayName || request.user.username : "service";
}

function audit(node: PrinterNode, request: Request, action: string, detail = ""): void {
  log(EVENT_TYPES.info, [`printer ${node.id}: ${action}${detail ? ` ${detail}` : ""} by ${actor(request)}`]);
}

// ── G-code library ────────────────────────────────────────────────────────
// Upload: the request body is the G-code itself (any content type but JSON, which
// the global body parser would swallow); it is streamed straight to the node.
async function uploadPrintFile(request: Request, response: Response) {
  const node = printerNode(request, response);
  if (!node) return;
  const name = String(request.query.name || "");
  if (!name) {
    response.status(400).send({ error: "name is required" });
    return;
  }
  const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
  if (request.headers["content-length"]) headers["Content-Length"] = String(request.headers["content-length"]);
  const saved = await forward(node, response, "post", "/files", { params: { name }, data: request, headers });
  if (saved) audit(node, request, "uploaded", saved.name);
}

async function deletePrintFile(request: Request, response: Response) {
  const node = printerNode(request, response);
  if (!node) return;
  const done = await forward(node, response, "delete", `/files/${encodeURIComponent(request.params.name)}`);
  if (done) audit(node, request, "deleted", request.params.name);
}

const READ_PATHS = ["status", "files", "history", "sd-list", "power"];

// The node's camera is a separate program on the same machine (printer-cam, port
// PRINTER_CAM_PORT, default 8081) so that it can never disturb a print. `camera`
// answers its health (502 = no camera service), `camera/snapshot` one JPEG, and
// `camera/stream` a live MJPEG stream piped through for as long as the viewer stays.
const CAMERA_PATHS: Record<string, string> = { camera: "/health", "camera/snapshot": "/snapshot", "camera/stream": "/stream" };

// Each action takes its arguments in the JSON body and passes them on as the node's
// query parameters: print {file} · upload-sd {file, name?, print?} · sd-print
// {file} · power {on, force?} · pause / resume / cancel / clear-fault {}.
const ACTION_FIELDS: Record<string, string[]> = {
  print: ["file"],
  "upload-sd": ["file", "name", "print"],
  "sd-print": ["file"],
  power: ["on", "force"],
  pause: [],
  resume: [],
  cancel: [],
  "clear-fault": [],
};

/** The handler of one of the printer's reads, passed on to the node as it comes. */
function readPrinter(path: string) {
  return async (request: Request, response: Response) => {
    const node = printerNode(request, response);
    if (!node) return;
    await forward(node, response, "get", `/${path}`, { params: request.query as Record<string, unknown> });
  };
}

/** The handler of one of the camera's paths: the camera program's answer piped through. */
function pipeCamera(camPath: string) {
  return async (request: Request, response: Response) => {
    const node = printerNode(request, response);
    if (!node) return;
    const live = camPath === "/stream";
    const abort = new AbortController();
    response.on("close", () => abort.abort());
    try {
      const upstream = await axios.request({
        method: "get",
        url: `http://${node.ip}:${camPort()}${camPath}`,
        responseType: "stream",
        timeout: live ? 0 : 20000,
        signal: abort.signal,
        validateStatus: () => true,
      });
      response.status(upstream.status);
      for (const header of ["content-type", "content-length", "cache-control"]) {
        if (upstream.headers?.[header]) response.setHeader(header, upstream.headers[header]);
      }
      // nginx (/api/) would otherwise buffer the stream into bursts.
      if (live) response.setHeader("X-Accel-Buffering", "no");
      upstream.data.on("error", () => response.end());
      upstream.data.pipe(response);
    } catch {
      if (!response.headersSent) response.status(502).send({ error: "printer camera unreachable" });
    }
  };
}

/** An action's arguments as the node's query parameters: only the fields sent, a boolean as 1 or 0. */
function actionParams(body: Record<string, unknown> | undefined, fields: string[]): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const field of fields) {
    const value = body?.[field];
    if (value === undefined || value === null || value === "") continue;
    params[field] = typeof value === "boolean" ? (value ? "1" : "0") : String(value);
  }
  return params;
}

/** The handler of one of the printer's actions, written to the audit log when the node took it. */
function runPrinterAction(action: string, fields: string[]) {
  return async (request: Request, response: Response) => {
    const node = printerNode(request, response);
    if (!node) return;
    const params = actionParams(request.body, fields);
    const done = await forward(node, response, "post", `/${action}`, { params });
    if (done) audit(node, request, action, Object.values(params).join(" "));
  };
}

export function initPrinterRoutes(app: Express) {
  // Reads and the camera are open, like every read.
  for (const path of READ_PATHS) app.get(`/printer/:id/${path}`, readPrinter(path));
  for (const [path, camPath] of Object.entries(CAMERA_PATHS)) app.get(`/printer/:id/${path}`, pipeCamera(camPath));

  app.post("/printer/:id/files", requireAuth, uploadPrintFile);
  app.delete("/printer/:id/files/:name", requireAuth, deletePrintFile);

  for (const [action, fields] of Object.entries(ACTION_FIELDS)) {
    app.post(`/printer/:id/${action}`, requireAuth, runPrinterAction(action, fields));
  }
}

// ── Announcements ───────────────────────────────────────────────────────────

type PrinterEvent = { kind: "finished" | "failed" | "fault"; text: string };

const RUNNING = new Set(["printing", "heating", "paused"]);

const LINES = {
  es: {
    finished: (file: string) => (file ? `La impresión de ${file} terminó.` : "La impresión terminó."),
    failed: (file: string) => (file ? `La impresión de ${file} falló.` : "La impresión falló."),
    fault: () => "Alerta: falla de temperatura en la impresora. Se detuvo.",
  },
  en: {
    finished: (file: string) => (file ? `The print of ${file} is finished.` : "The print is finished."),
    failed: (file: string) => (file ? `The print of ${file} failed.` : "The print failed."),
    fault: () => "Warning: temperature fault on the printer. It was stopped.",
  },
};

/** A file name the way a person would say it: no extension, no separators. */
function spokenName(file: unknown): string {
  return String(file || "")
    .replace(/\.(gcode|gco|g)$/i, "")
    .replace(/[_-]+/g, " ")
    .trim();
}

/**
 * Decide what, if anything, a printer's new report is worth telling people.
 * Pure: `previous` is the node's value before the report, `current` after.
 */
export function printerEvent(previous: any, current: any, lang: string = process.env.PRINTER_ANNOUNCE_LANG || "es"): PrinterEvent | null {
  const lines = lang === "en" ? LINES.en : LINES.es;
  const isFault = (value: any) => typeof value?.error === "string" && value.error.startsWith("temperature fault");
  if (isFault(current) && !isFault(previous)) return { kind: "fault", text: lines.fault() };

  const before = previous?.state;
  const now = current?.state;
  if (!now || before === now) return null;
  const file = spokenName(current?.file || previous?.file);
  if (RUNNING.has(before) && now === "done") return { kind: "finished", text: lines.finished(file) };
  if (RUNNING.has(before) && now === "error") return { kind: "failed", text: lines.failed(file) };
  // A print from the printer's own SD card just stops reporting as one.
  if (before === "sd-printing" && (now === "idle" || now === "done")) return { kind: "finished", text: lines.finished("") };
  return null;
}

function defaultAnnounce(text: string, zone?: string | null): void {
  // Lazy import: pulling the assistant singleton at module load would drag in play-sound.
  const { announcer } = require("../announce/announcer");
  announcer.say(text, false, zone || undefined).catch(() => {});
}

let announce = defaultAnnounce;

/** Test seam: swap the speech sink. */
export function __setPrinterAnnounce(fn: typeof defaultAnnounce | null): void {
  announce = fn || defaultAnnounce;
}

/** Called from `/device-value-set` with the node's value before the report was merged. */
export function notePrinterReport(node: { id: string; name: string; zone: string; value: any }, previous: any): void {
  if (node.name !== PRINTER_CATEGORY) return;
  const event = printerEvent(previous, node.value);
  if (!event) return;
  log(EVENT_TYPES.info, [`printer ${node.id}: ${event.kind}`]);
  io?.emit("printer-event", { id: node.id, kind: event.kind, text: event.text, file: node.value?.file || "" });
  announce(event.text, node.zone);
}
