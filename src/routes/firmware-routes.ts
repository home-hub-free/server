import { Express, Request, Response } from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { log, EVENT_TYPES } from "../logger";
import { findNode, pullIpFromAddress } from "../handlers/node.handler";

/**
 * Pull-based OTA endpoint. Devices (via HomeHubDevice::checkForUpdate) call
 * GET /firmware/<category>?chip=<chip> with their current build in the
 * x-ESP8266-version / x-ESP32-version header. We answer 304 when they already run
 * the published build, otherwise stream the .bin with an x-MD5 header the ESP
 * update client verifies before flashing.
 *
 * Store layout (populated by `./hub publish`):
 *   server/firmware/manifest.json                  { "<category>@<chip>": "<version>", ... }
 *   server/firmware/<category>/<chip>/firmware.bin one build per chip
 *   server/firmware/<category>/firmware.bin        category-level slot, manifest key "<category>"
 *
 * One category can have units on several chips (an ESP8266 fleet and ESP32-C3
 * boards), so builds are kept per chip (docs/plans/ESP32C3_FIRMWARE.md). The
 * requester's chip is `?chip=` (the firmware core sends it); without it, an
 * x-ESP8266-version header means esp8266 and anything else is an older ESP32-family
 * core of unknown chip:
 *  - known chip → that chip's build; an esp8266 with no per-chip build falls back
 *    to the category-level slot (those slots of ESP8266 categories hold ESP8266 builds);
 *  - unknown → the category's one ESP32-family build if it has exactly one, else the
 *    category-level slot. Never a C3 by construction: every C3 firmware sends `chip`.
 * Whatever is picked must match the requester by its image header (see imageChip):
 * an ESP32 rejects a foreign image itself, but an ESP8266 would flash it and need a
 * USB reflash, so a mismatch is refused with 409 instead of served.
 *
 * Category is the device's firmware name with '/' sanitized to '-'
 * (e.g. "temp/humidity" -> "temp-humidity"), matching the firmware key.
 *
 * A trial build for ONE unit (`./hub publish --only <deviceId> <name>`):
 *   server/firmware/trials.json                              { "<category>@<chip>": { "device": "<id>", "version": "<v>" } }
 *   server/firmware/<category>/<chip>/only-<id>/firmware.bin
 * The unit is told apart by the address it asks from (the roster's ip for that id).
 * While a trial exists that unit gets the trial build and never the category's;
 * every other unit is served as before. `./hub publish --end-trial <name>` removes
 * the trial and the unit returns to the category's build at its next check.
 */

function firmwareDir(): string {
  return process.env.HUB_FIRMWARE_DIR || path.resolve("firmware");
}

function manifestPath(): string {
  return path.join(firmwareDir(), "manifest.json");
}

export function ensureFirmwareStore() {
  if (!fs.existsSync(firmwareDir())) {
    fs.mkdirSync(firmwareDir(), { recursive: true });
  }
  if (!fs.existsSync(manifestPath())) {
    fs.writeFileSync(manifestPath(), JSON.stringify({}, null, 2));
  }
}

function readManifest(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(manifestPath(), "utf8"));
  } catch {
    return {};
  }
}

interface Trial {
  device: string;
  version: string;
}

function readTrials(): Record<string, Trial> {
  try {
    return JSON.parse(fs.readFileSync(path.join(firmwareDir(), "trials.json"), "utf8"));
  } catch {
    return {};
  }
}

/** The trial build this requester is the one unit of, or null. */
function pickTrial(category: string, chip: string | null, address: string | undefined): (Pick & Trial) | null {
  if (!chip || !address) return null;
  const key = `${category}@${chip}`;
  const trial = readTrials()[key];
  if (!trial || !/^[A-Za-z0-9_-]+$/.test(String(trial.device)) || !trial.version) return null;
  const node = findNode(trial.device);
  if (!node?.ip || node.ip !== pullIpFromAddress(address)) return null;
  const binPath = path.join(firmwareDir(), category, chip, `only-${trial.device}`, "firmware.bin");
  return fs.existsSync(binPath) ? { key: `${key} only ${trial.device}`, binPath, ...trial } : null;
}

// ESP-IDF image header: magic 0xE9 at 0, wp_pin at 8 (esptool writes 0xEE), chip_id
// (u16 LE) at 12. ESP8266 images have no such field.
const IDF_CHIP_IDS: Record<number, string> = {
  0: "esp32",
  2: "esp32s2",
  5: "esp32c3",
  9: "esp32s3",
  12: "esp32c2",
  13: "esp32c6",
  16: "esp32h2",
};

/** The chip an ESP32-family image is built for, or null for anything else (an
 * ESP8266 image). An ESP32-family header with an unlisted chip id reads as
 * "esp32-id<N>", so it matches no requester. */
export function imageChip(bin: Buffer): string | null {
  if (bin.length < 24 || bin[0] !== 0xe9 || bin[8] !== 0xee) return null;
  const id = bin.readUInt16LE(12);
  return IDF_CHIP_IDS[id] ?? `esp32-id${id}`;
}

interface Pick {
  key: string; // manifest key
  binPath: string;
}

function pickBuild(category: string, chip: string | null, manifest: Record<string, string>): Pick | null {
  const dir = firmwareDir();
  const perChip = (chipName: string): Pick => ({
    key: `${category}@${chipName}`,
    binPath: path.join(dir, category, chipName, "firmware.bin"),
  });
  const legacy: Pick = { key: category, binPath: path.join(dir, category, "firmware.bin") };
  const published = (pick: Pick) => !!manifest[pick.key] && fs.existsSync(pick.binPath);

  if (chip) {
    const own = perChip(chip);
    if (published(own)) return own;
    return chip === "esp8266" && published(legacy) ? legacy : null;
  }
  const esp32Family = Object.keys(manifest)
    .filter((key) => key.startsWith(`${category}@esp32`))
    .map((key) => perChip(key.slice(category.length + 1)))
    .filter(published);
  if (esp32Family.length === 1) return esp32Family[0];
  return published(legacy) ? legacy : null;
}

/** Why this image must not go to this requester, or null when it may. */
function chipMismatch(bin: Buffer, chip: string | null): string | null {
  const built = imageChip(bin);
  if (chip === "esp8266") return built ? `image is for ${built}` : null;
  if (chip) return built === chip ? null : `image is for ${built ?? "esp8266"}`;
  return built ? null : "image is for esp8266";
}

/** The chip a request is for: named in `?chip=`, or esp8266 when its version header says so; null = unknown. */
function requesterChip(request: Request): { chip: string | null; bad: boolean } {
  const rawChip = typeof request.query.chip === "string" ? request.query.chip.toLowerCase() : "";
  if (rawChip && !/^[a-z0-9]+$/.test(rawChip)) return { chip: null, bad: true };
  // Express lower-cases header names; ESP sends x-ESP8266-version / x-ESP32-version.
  const isEsp8266 = request.headers["x-esp8266-version"] !== undefined;
  return { chip: rawChip || (isEsp8266 ? "esp8266" : null), bad: false };
}

/** The version the device says it runs. */
function runningVersion(request: Request): string {
  return (request.headers["x-esp8266-version"] as string) || (request.headers["x-esp32-version"] as string) || "";
}

/** Streams a build to the device with the MD5 it verifies. */
function sendBuild(response: Response, category: string, bin: Buffer) {
  const md5 = crypto.createHash("md5").update(bin).digest("hex");
  response.setHeader("Content-Type", "application/octet-stream");
  response.setHeader("Content-Length", bin.length);
  response.setHeader(
    "Content-Disposition",
    `attachment; filename=${category}.bin`
  );
  response.setHeader("x-MD5", md5);
  return response.send(bin);
}

function serveFirmware(request: Request, response: Response) {
  const category = request.params.category;
  const { chip, bad } = requesterChip(request);
  if (bad) return response.status(400).send("bad chip");

  const manifest = readManifest();
  const trial = pickTrial(category, chip, request.ip);
  const pick = trial ?? pickBuild(category, chip, manifest);
  if (!pick) {
    return response.status(404).send("no firmware published for category");
  }
  const published = trial ? trial.version : manifest[pick.key];
  const current = runningVersion(request);
  if (current && current === published) {
    return response.status(304).end();
  }

  const bin = fs.readFileSync(pick.binPath);
  const mismatch = chipMismatch(bin, chip);
  if (mismatch) {
    log(EVENT_TYPES.error, [
      `OTA refused: ${pick.key} ${published} for a ${chip ?? "esp32-family"} requester (${mismatch})`,
    ]);
    return response.status(409).send(`firmware chip mismatch: ${mismatch}`);
  }

  // Delivery record: a device is pulling a new build (current -> published).
  log(EVENT_TYPES.info, [
    `OTA: serving ${pick.key} v${published} (${bin.length} bytes) to ${request.ip}` +
      (current ? ` [was v${current}]` : ""),
  ]);
  return sendBuild(response, category, bin);
}

export function initFirmwareRoutes(app: Express) {
  app.get("/firmware/:category", serveFirmware);
}
