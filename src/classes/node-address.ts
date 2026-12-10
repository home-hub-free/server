/** Where a node is reached, and what a camera says about its stream when it declares. */
import type { Node } from "./node.class";

/** House sim (docs/plans/HOUSE_SIM.md): under HUB_SIM, HUB_SIM_DEVICES names the device emulator
 * (e.g. http://127.0.0.1:8156) and every node is reached at `<emulator>/d/<id>` instead of the
 * address it declared from. Undefined outside the sim, so prod addressing is untouched. */
export function simDeviceAddress(id: string): string | undefined {
  const base = process.env.HUB_SIM ? process.env.HUB_SIM_DEVICES : undefined;
  if (!base) return undefined;
  return `${base.replace(/^https?:\/\//, "").replace(/\/+$/, "")}/d/${encodeURIComponent(id)}`;
}

/** The address a declare came from, without the IPv6-mapped prefix. */
export function pullIp(address: string): string {
  const chunks = address.split(":");
  return chunks[chunks.length - 1];
}

/**
 * Adopt a camera's self-declared stream-capability block + firmware version
 * (CAMERA_VISION_PLAN §3.3). Stored verbatim on the node (so the roster carries it
 * for the box-side vision-service) and refreshed on every declare heartbeat — the
 * same lifecycle as `ip`. Minimal validation: a stream needs at least a `path`; a
 * malformed block is ignored rather than throwing into the hot declare path. Pure
 * over a `Node` + body, so it lives here (no registry/repo dependency) and the
 * declare route imports it directly. */
export function captureStreamDeclare(
  node: Node,
  body: { stream?: any; fw_version?: any },
): void {
  if (typeof body.fw_version === "string" && body.fw_version) {
    node.fwVersion = body.fw_version;
  }
  const stream = body.stream;
  if (stream && typeof stream === "object" && typeof stream.path === "string" && stream.path) {
    node.stream = {
      proto: typeof stream.proto === "string" ? stream.proto : "mjpeg-http",
      port: Number(stream.port) || 81,
      path: stream.path,
      ...(typeof stream.snapshot === "string" ? { snapshot: stream.snapshot } : {}),
      ...(typeof stream.res === "string" ? { res: stream.res } : {}),
      ...(stream.fps != null && Number.isFinite(Number(stream.fps)) ? { fps: Number(stream.fps) } : {}),
    };
  }
}
