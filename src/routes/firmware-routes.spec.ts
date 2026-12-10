/**
 * GET /firmware/:category — per-chip OTA (docs/plans/ESP32C3_FIRMWARE.md):
 *   1. a chip-tagged request gets that chip's build, 304 when current;
 *   2. an untagged ESP8266 (the installed fleet) gets the esp8266 build, falling back
 *      to the category-level slot;
 *   3. an untagged ESP32-family core gets the category's one ESP32-family build;
 *   4. an image whose header names another chip is refused (409), never served —
 *      above all an ESP32 image to an ESP8266.
 * Handlers off a fake app; the store is a temp dir via HUB_FIRMWARE_DIR.
 */
import fs from "fs";
import os from "os";
import path from "path";

const logSpy = jest.fn();
jest.mock("../logger", () => ({ log: (...args: any[]) => logSpy(...args), EVENT_TYPES: { error: "[ERROR]" } }));

const roster: Record<string, { ip?: string }> = {};
jest.mock("../handlers/node.handler", () => ({
  findNode: (id: string) => roster[id],
  pullIpFromAddress: (address: string) => address.split(":").pop(),
}));

import { initFirmwareRoutes, imageChip } from "./firmware-routes";

type Handler = (req: any, res: any) => any;
const handlers: Record<string, Handler> = {};
const fakeApp: any = { get: (path: string, routeHandler: Handler) => (handlers[`GET ${path}`] = routeHandler) };
initFirmwareRoutes(fakeApp);

function fakeRes() {
  const res: any = { statusCode: 200, headers: {} };
  res.status = (status: number) => ((res.statusCode = status), res);
  res.send = (body: any) => ((res.body = body), res);
  res.end = () => res;
  res.setHeader = (key: string, value: any) => (res.headers[key] = value);
  return res;
}

function get(category: string, opts: { chip?: string; esp8266?: string; esp32?: string; ip?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.esp8266 !== undefined) headers["x-esp8266-version"] = opts.esp8266;
  if (opts.esp32 !== undefined) headers["x-esp32-version"] = opts.esp32;
  const req = { params: { category }, query: opts.chip ? { chip: opts.chip } : {}, headers, ip: opts.ip };
  const res = fakeRes();
  handlers["GET /firmware/:category"](req, res);
  return res;
}

// Minimal images: an ESP-IDF header (magic, wp_pin 0xEE, chip_id) or an ESP8266 one.
function idfImage(chipId: number, tag: string): Buffer {
  const buffer = Buffer.alloc(64);
  buffer[0] = 0xe9;
  buffer[8] = 0xee;
  buffer.writeUInt16LE(chipId, 12);
  buffer.write(tag, 24);
  return buffer;
}
function esp8266Image(tag: string): Buffer {
  const buffer = Buffer.alloc(64);
  buffer[0] = 0xe9;
  buffer.write("\x00\xf0\x10\x40", 8, "latin1");
  buffer.write(tag, 24);
  return buffer;
}

let store: string;
function stage(rel: string, bin: Buffer) {
  fs.mkdirSync(path.join(store, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(store, rel), bin);
}
function manifest(entries: Record<string, string>) {
  fs.writeFileSync(path.join(store, "manifest.json"), JSON.stringify(entries));
}
const tagOf = (res: any) => (Buffer.isBuffer(res.body) ? res.body.subarray(24).toString().replace(/\0+$/, "") : null);

beforeEach(() => {
  store = fs.mkdtempSync(path.join(os.tmpdir(), "fw-"));
  process.env.HUB_FIRMWARE_DIR = store;
  logSpy.mockClear();
});
afterEach(() => {
  fs.rmSync(store, { recursive: true, force: true });
  delete process.env.HUB_FIRMWARE_DIR;
});

describe("imageChip", () => {
  it("reads the chip from an ESP-IDF header and nothing from an ESP8266 image", () => {
    expect(imageChip(idfImage(5, "x"))).toBe("esp32c3");
    expect(imageChip(idfImage(0, "x"))).toBe("esp32");
    expect(imageChip(idfImage(9, "x"))).toBe("esp32s3");
    expect(imageChip(idfImage(77, "x"))).toBe("esp32-id77");
    expect(imageChip(esp8266Image("x"))).toBeNull();
  });
});

describe("GET /firmware/:category — per chip", () => {
  it("serves each chip its own build of one category, 304 when current", () => {
    stage("light/esp8266/firmware.bin", esp8266Image("light-8266"));
    stage("light/esp32c3/firmware.bin", idfImage(5, "light-c3"));
    manifest({ "light@esp8266": "20261029.1", "light@esp32c3": "20261029.2" });

    const c3 = get("light", { chip: "esp32c3", esp32: "20261001.1" });
    expect(c3.statusCode).toBe(200);
    expect(tagOf(c3)).toBe("light-c3");
    expect(c3.headers["x-MD5"]).toMatch(/^[0-9a-f]{32}$/);

    const esp = get("light", { chip: "esp8266", esp8266: "20261001.1" });
    expect(tagOf(esp)).toBe("light-8266");

    expect(get("light", { chip: "esp32c3", esp32: "20261029.2" }).statusCode).toBe(304);
    expect(get("light", { chip: "esp8266", esp8266: "20261029.1" }).statusCode).toBe(304);
  });

  it("an untagged ESP8266 (installed fleet) gets the esp8266 build, else the legacy slot", () => {
    stage("motion/firmware.bin", esp8266Image("motion-legacy"));
    stage("motion/esp32c3/firmware.bin", idfImage(5, "motion-c3"));
    manifest({ motion: "20260704.2", "motion@esp32c3": "20261029.1" });
    // No esp8266 build: the category-level slot, never the C3 one.
    expect(tagOf(get("motion", { esp8266: "20260601.1" }))).toBe("motion-legacy");
    expect(get("motion", { esp8266: "20260704.2" }).statusCode).toBe(304);

    stage("motion/esp8266/firmware.bin", esp8266Image("motion-8266"));
    manifest({ motion: "20260704.2", "motion@esp8266": "20261029.3", "motion@esp32c3": "20261029.1" });
    expect(tagOf(get("motion", { esp8266: "20260704.2" }))).toBe("motion-8266");
  });

  it("a chip-tagged request never falls back to the legacy slot (except esp8266)", () => {
    stage("presence/firmware.bin", esp8266Image("presence-legacy"));
    manifest({ presence: "20260727.1" });
    expect(get("presence", { chip: "esp32c3", esp32: "1" }).statusCode).toBe(404);
    expect(tagOf(get("presence", { chip: "esp8266", esp8266: "1" }))).toBe("presence-legacy");
  });

  it("an untagged ESP32-family core gets the one ESP32-family build, else the legacy slot", () => {
    stage("camera/firmware.bin", idfImage(0, "camera-legacy"));
    manifest({ camera: "20260704.2" });
    expect(tagOf(get("camera", { esp32: "20260601.1" }))).toBe("camera-legacy");

    stage("camera/esp32/firmware.bin", idfImage(0, "camera-esp32"));
    manifest({ camera: "20260704.2", "camera@esp32": "20261029.1" });
    expect(tagOf(get("camera", { esp32: "20260704.2" }))).toBe("camera-esp32");
    expect(get("camera", { esp32: "20261029.1" }).statusCode).toBe(304);
  });

  it("refuses an image built for another chip instead of serving it", () => {
    // A C3 build landed in the category-level slot of an ESP8266 category.
    stage("light/firmware.bin", idfImage(5, "oops-c3"));
    manifest({ light: "20261029.9" });
    const res = get("light", { esp8266: "20260704.2" });
    expect(res.statusCode).toBe(409);
    expect(String(res.body)).toContain("esp32c3");
    expect(logSpy).toHaveBeenCalled();

    // An ESP8266 image under a C3 key, and an S3 image under a C3 key.
    stage("light/esp32c3/firmware.bin", esp8266Image("oops-8266"));
    manifest({ "light@esp32c3": "20261029.9" });
    expect(get("light", { chip: "esp32c3", esp32: "1" }).statusCode).toBe(409);
    stage("light/esp32c3/firmware.bin", idfImage(9, "oops-s3"));
    expect(get("light", { chip: "esp32c3", esp32: "1" }).statusCode).toBe(409);

    // An ESP8266 image to an untagged ESP32-family core.
    stage("camera/firmware.bin", esp8266Image("oops"));
    manifest({ camera: "20261029.9" });
    expect(get("camera", { esp32: "1" }).statusCode).toBe(409);
  });

  it("404s an unpublished category and 400s a malformed chip", () => {
    manifest({});
    expect(get("blinds", { chip: "esp8266", esp8266: "1" }).statusCode).toBe(404);
    expect(get("blinds", { chip: "../x" }).statusCode).toBe(400);
  });
});

describe("GET /firmware/:category — a trial build for one unit", () => {
  const trials = (content: any) => fs.writeFileSync(path.join(store, "trials.json"), JSON.stringify(content));
  beforeEach(() => {
    for (const key of Object.keys(roster)) delete roster[key];
    roster["aa11"] = { ip: "192.168.1.94" };
    roster["bb22"] = { ip: "192.168.1.253" };
    stage("voice-satellite/esp32s3/firmware.bin", idfImage(9, "fleet"));
    stage("voice-satellite/esp32s3/only-aa11/firmware.bin", idfImage(9, "trial"));
    manifest({ "voice-satellite@esp32s3": "20261127.3" });
  });

  it("the named unit gets the trial build and every other unit the category's", () => {
    trials({ "voice-satellite@esp32s3": { device: "aa11", version: "20261130.1" } });
    const one = get("voice-satellite", { chip: "esp32s3", esp32: "20261127.3", ip: "::ffff:192.168.1.94" });
    expect(tagOf(one)).toBe("trial");
    const other = get("voice-satellite", { chip: "esp32s3", esp32: "20261127.3", ip: "::ffff:192.168.1.253" });
    expect(other.statusCode).toBe(304);
    expect(tagOf(get("voice-satellite", { chip: "esp32s3", esp32: "20260101.1", ip: "::ffff:192.168.1.253" }))).toBe("fleet");
  });

  it("the unit on its trial build is current, and is not handed the category's build", () => {
    trials({ "voice-satellite@esp32s3": { device: "aa11", version: "20261130.1" } });
    expect(get("voice-satellite", { chip: "esp32s3", esp32: "20261130.1", ip: "192.168.1.94" }).statusCode).toBe(304);
  });

  it("with the trial ended the unit returns to the category's build", () => {
    trials({});
    expect(tagOf(get("voice-satellite", { chip: "esp32s3", esp32: "20261130.1", ip: "192.168.1.94" }))).toBe("fleet");
  });

  it("a trial whose unit is unknown, or whose build is missing, serves the category's build", () => {
    trials({ "voice-satellite@esp32s3": { device: "zz99", version: "20261130.1" } });
    expect(get("voice-satellite", { chip: "esp32s3", esp32: "20261127.3", ip: "192.168.1.94" }).statusCode).toBe(304);
    trials({ "voice-satellite@esp32s3": { device: "bb22", version: "20261130.1" } });
    expect(get("voice-satellite", { chip: "esp32s3", esp32: "20261127.3", ip: "192.168.1.253" }).statusCode).toBe(304);
  });
});
