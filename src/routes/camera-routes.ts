/**
 * Camera control proxy (docs/CAMERA_ONVIF_CONTROL_PLAN.md §2/§4) — the AUTH + AUDIT
 * boundary for the vision-service's ONVIF seam.
 *
 * The vision-service (:8130) is the only thing that speaks SOAP to the cameras; its
 * control routes are open on the LAN, so the DASHBOARD comes through here instead:
 * `requireAuth` resolves the member (or admits the reader via HUB_SERVICE_TOKEN), the
 * call is forwarded verbatim, and on success the actuation is emitted on the ingestion
 * bus (`camera_control` channel, `source` dashboard/llm + `meta.actor`) so a physical
 * repoint is auditable exactly like a device write. Reads (`/controls`) stay open,
 * matching the house rule that GETs are unauthenticated.
 *
 * Vision-service error contract is forwarded as-is: 404 unknown camera · 409 not
 * PTZ/ONVIF-capable ({ptz:false}) · 503 camera unreachable · 502 camera fault.
 */
import { Express, Request, Response } from "express";
import axios, { Method } from "axios";
import { requireAuth } from "../auth/middleware";
import { emitCameraControl } from "../clients/ingestion";
import { EventMeta, IngestionSource } from "../clients/ingestion.types";

const VISION_URL = process.env.VISION_URL || "http://127.0.0.1:8130";
const TIMEOUT = 8000; // above the vision-side ONVIF timeout so its 503s arrive as 503s

/** Attribute the actuation: a member session → dashboard + actor; a service-token
 * caller (the reader / scheduler — requireAuth admits it with no req.user) → llm. */
function attribution(request: Request): { source: IngestionSource; meta: EventMeta } {
  if (request.user) {
    return {
      source: "dashboard",
      meta: { actor: { id: request.user.id, name: request.user.displayName || request.user.username } },
    };
  }
  return { source: "llm", meta: {} };
}

/** Forward one call to the vision-service, mirroring its status/body back. Returns the
 * response body on 2xx (for the audit emit), null otherwise. 5xx from the service is
 * passed through; a dead service maps to 502. */
async function forward(
  request: Request,
  response: Response,
  method: Method,
  path: string,
  body?: unknown,
): Promise<any | null> {
  try {
    const upstream = await axios.request({
      method,
      url: `${VISION_URL}${path}`,
      data: body,
      timeout: TIMEOUT,
      validateStatus: () => true, // mirror everything, even 4xx/5xx
    });
    response.status(upstream.status).send(upstream.data);
    return upstream.status >= 200 && upstream.status < 300 ? upstream.data : null;
  } catch {
    response.status(502).send({ error: "vision-service unreachable" });
    return null;
  }
}

/** The camera id of a request, safe to place in a path. */
function camId(request: Request): string {
  return encodeURIComponent(request.params.id);
}

// One-shot control summary for the dashboard tile: capabilities + presets +
// imaging + aim. Open read (the tile renders before login; controls stay gated).
async function readCameraControls(request: Request, response: Response) {
  await forward(request, response, "get", `/camctl/${camId(request)}`);
}

async function movePtz(request: Request, response: Response) {
  const { vx = 0, vy = 0, ttl_ms = 500 } = request.body ?? {};
  const data = await forward(request, response, "post",
    `/ptz/${camId(request)}/move`, { vx, vy, ttl_ms });
  if (data) {
    const { source, meta } = attribution(request);
    emitCameraControl(request.params.id, data.zone || "", "ptz_move",
      { vx: data.vx, vy: data.vy, ttl_s: data.ttl_s }, source, meta);
  }
}

// Stop is the tail of a move (or a panic tap) — forwarded but not audited
// separately; the move already carries the audit record.
async function stopPtz(request: Request, response: Response) {
  await forward(request, response, "post", `/ptz/${camId(request)}/stop`);
}

async function gotoPreset(request: Request, response: Response) {
  const token = String(request.body?.token ?? "");
  const data = await forward(request, response, "post",
    `/ptz/${camId(request)}/goto`, { token });
  if (data) {
    const { source, meta } = attribution(request);
    emitCameraControl(request.params.id, data.zone || "", "ptz_goto_preset", { token }, source, meta);
  }
}

async function savePreset(request: Request, response: Response) {
  const name = String(request.body?.name ?? "");
  const data = await forward(request, response, "post",
    `/ptz/${camId(request)}/preset`, { name });
  if (data) {
    const { source, meta } = attribution(request);
    emitCameraControl(request.params.id, data.zone || "", "ptz_save_preset",
      { name, token: data.token }, source, meta);
  }
}

async function removePreset(request: Request, response: Response) {
  const data = await forward(request, response, "delete",
    `/ptz/${camId(request)}/preset/${encodeURIComponent(request.params.token)}`);
  if (data) {
    const { source, meta } = attribution(request);
    emitCameraControl(request.params.id, data.zone || "", "ptz_delete_preset",
      { token: request.params.token }, source, meta);
  }
}

// Privacy mode — the per-camera "stop streaming & recording NOW" switch. The
// vision-service enforces it at the camera worker (frames never reach the box);
// this proxy is the auth + audit boundary: WHO covered the cameras is a record
// worth keeping, so a successful toggle emits like any other camera actuation.
async function setPrivacy(request: Request, response: Response) {
  const on = !!request.body?.on;
  const data = await forward(request, response, "post",
    `/privacy/${camId(request)}`, { on });
  if (data) {
    const { source, meta } = attribution(request);
    emitCameraControl(request.params.id, data.zone || "", "privacy_set", { on }, source, meta);
  }
}

async function setImaging(request: Request, response: Response) {
  const { brightness, saturation, contrast, sharpness, ir_cut } = request.body ?? {};
  const data = await forward(request, response, "post",
    `/imaging/${camId(request)}`, { brightness, saturation, contrast, sharpness, ir_cut });
  if (data) {
    const { source, meta } = attribution(request);
    emitCameraControl(request.params.id, data.zone || "", "imaging_set",
      { brightness, saturation, contrast, sharpness, ir_cut }, source, meta);
  }
}

export function initCameraRoutes(app: Express): void {
  app.get("/camera/:id/controls", readCameraControls);
  app.post("/camera/:id/ptz/move", requireAuth, movePtz);
  app.post("/camera/:id/ptz/stop", requireAuth, stopPtz);
  app.post("/camera/:id/ptz/goto", requireAuth, gotoPreset);
  app.post("/camera/:id/ptz/preset", requireAuth, savePreset);
  app.delete("/camera/:id/ptz/preset/:token", requireAuth, removePreset);
  app.post("/camera/:id/privacy", requireAuth, setPrivacy);
  app.post("/camera/:id/imaging", requireAuth, setImaging);
}
