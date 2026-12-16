/**
 * GET /state — single-shot home snapshot for the reader.
 *
 * The reader (nlu/move/house.py) pulls this when it needs the house: it grounds the LLM in the live, authoritative control-plane
 * truth (devices, sensors, automations, time-of-day) without making the LLM
 * stitch together /get-devices + /get-sensors + /get-effects + a clock.
 *
 * Keep the payload compact and structured — every byte ends up in the prompt.
 */
import type { Express } from "express";
import { deviceNodes, sensorNodes } from "../handlers/node.handler";
import { EffectsDB } from "./effects-routes";
import { forecast, astro, weatherLastUpdated } from "../handlers/forecast.handler";
import { recordAmbient, ambientByZone, type AmbientDigest } from "../ambient/ambient.store";
import { recordVision } from "../ambient/vision.store";
import { recordVoice, voiceByZone } from "../ambient/voice.store";
import { requireAuth } from "../auth/middleware";
import { presenceByZone, liveRooms } from "../ambient/live-rooms";
import { dayPart } from "../ambient/daypart";
import { speakGain } from "../ambient/speak-gain";
import { homeNow } from "../home/driver";

interface DeviceSnap {
  id: string;
  name: string;
  category: string;
  value: any;
  channels?: unknown[];
  zone?: string;
  unit?: string;
  manual: boolean;
  operationalRanges: string[];
  online: boolean;
  lastPingMs: number;
}

interface SensorSnap {
  id: string;
  name: string;
  type: string;
  sensorType: string;
  value: any;
  zone?: string;
  unit?: string;
}

// Local ISO-8601 with offset (e.g. 2026-06-22T15:56:15-06:00). Unlike Date.toISOString() (always
// UTC "Z"), this matches dayPart/hour — which are local (getHours) — so the reader never sees a
// UTC timestamp paired with a local hour.
function localISO(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const tz = d.getTimezoneOffset(); // minutes; positive when local is behind UTC (CST → 360)
  const sign = tz <= 0 ? "+" : "-";
  const abs = Math.abs(tz);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

// dayPart now lives in ../ambient/daypart.ts — speak-gain.ts's night cap needs the exact same
// classification, and state-routes.ts importing speak-gain.ts (for the `ambient` map's speakGain
// field, below) means speak-gain.ts importing dayPart back out of THIS file would be circular.

// Compact outdoor-weather block for the reader. Returns null until the first
// successful Open-Meteo fetch (API unreachable at boot) so the reader never reasons over
// the zero-filled default forecast. hourlyTemperatures and moon times are intentionally
// dropped — too verbose / low-signal for the prompt.
function weatherSnap() {
  if (!weatherLastUpdated) return null;
  return {
    unit: "C",
    currentTemp: forecast.currentTemp,
    minTemp: forecast.minTemp,
    maxTemp: forecast.maxTemp.value,
    maxTempHour: forecast.maxTemp.hour,
    dayAvgTemp: forecast.dayAvgTemp,
    humidityAvg: forecast.humidityAvg,
    description: forecast.description,
    rising: forecast.isRising,
    sunrise: astro.sunrise ? localISO(astro.sunrise) : null,
    sunset: astro.sunset ? localISO(astro.sunset) : null,
    // Multi-day outlook (today + upcoming) so the reader can answer "weather for the week" from
    // local state. Compact per-day shape (date + low/high + description); index 0 is today.
    daily: (forecast.dailyForecast || []).map((d) => ({
      date: d.date,
      min: d.minTemp,
      max: d.maxTemp,
      description: d.description,
    })),
    updatedAt: localISO(weatherLastUpdated),
  };
}

// Per-zone ambient map with each entry's `speakGain` attached (additive field, ADAPTIVE_SPEAK_VOLUME
// plan) — see ambient/speak-gain.ts for the curve. Purely a derived read: ambientByZone() stays the
// single source of truth for the perception fields themselves, this just decorates a copy of it.
function ambientWithGain(now: number): Record<string, AmbientDigest & { speakGain: number }> {
  const map = ambientByZone(now);
  const out: Record<string, AmbientDigest & { speakGain: number }> = {};
  for (const zone of Object.keys(map)) {
    out[zone] = { ...map[zone], speakGain: speakGain(zone, now).gain };
  }
  return out;
}

export function initStateRoutes(app: Express): void {
  app.get("/state", (_req, res) => {
    const now = new Date();
    const deviceSnaps: DeviceSnap[] = deviceNodes().map((d) => ({
      id: d.id,
      name: d.name,
      category: d.category,
      value: d.value,
      // The parts of a device with several values: which one a number is for, which can be written (the harness's house_set reads them).
      channels: d.channels?.length ? d.channels : undefined,
      zone: d.zone || undefined,
      unit: d.unit || undefined,
      manual: d.manual,
      operationalRanges: d.operationalRanges || [],
      online: !!d.ip,
      lastPingMs: d.lastPing ? now.getTime() - new Date(d.lastPing).getTime() : -1,
    }));

    const sensorSnaps: SensorSnap[] = sensorNodes().map((s) => ({
      id: s.id,
      name: s.name,
      type: s.type,
      sensorType: s.category,
      value: s.value,
      zone: s.zone || undefined,
      unit: s.unit || undefined,
    }));

    const zones = Array.from(
      new Set(
        [...deviceSnaps, ...sensorSnaps]
          .map((x) => x.zone)
          .filter((z): z is string => !!z),
      ),
    ).sort();

    res.json({
      ok: true,
      now: localISO(now),
      dayPart: dayPart(now),
      hour: now.getHours(),
      zones,
      devices: deviceSnaps,
      sensors: sensorSnaps,
      // Dynamic shape WITH each rule's id + enabled flag, so the reader can name one to disable/delete
      // (the dashboard uses /get-effects*).
      effects: EffectsDB.summaries(),
      weather: weatherSnap(),
      // Per-zone ambient perception digest (satellite volume/activity). Fresh zones only (TTL-pruned).
      // Empty {} until a producer pings POST /ambient. Each entry also carries `speakGain` (additive) —
      // the ADAPTIVE_SPEAK_VOLUME plan's per-zone reply-volume multiplier; Node-RED's delivery seam is
      // the consumer. `rooms` below is additive too.
      ambient: ambientWithGain(now.getTime()),
      // FUSED per-zone world-model (PERCEPTION_TO_AGENT_PLAN §3.1): camera roster (who/how-many) + ambient
      // (activity/noise) + PIR (fallback occupancy), reconciled into one "who's around" digest. Only zones with a fresh source appear. See ambient/room-digest.ts.
      rooms: liveRooms(now.getTime()),
      // Who is home and whether the house is empty (home/driver.ts); absent while the hub is not watching (a sim hub).
      ...(homeNow(now.getTime()) ? { home: homeNow(now.getTime()) } : {}),
    });
  });

  // Producer seam for ambient perception: the voice satellites (room volume/noise) and, later, the
  // camera world-model (occupancy/activity) POST a per-zone digest here. Ephemeral + best-effort (TTL,
  // never persisted) — a reporting route like the ESP fleet's, so it stays open (no auth). The reader
  // reads the aggregate back inside GET /state. See ambient.store.ts.
  app.post("/ambient", (req, res) => {
    const digest = recordAmbient(req.body ?? {});
    if (!digest) {
      res.status(400).json({ ok: false, error: "ambient ping requires a non-empty 'zone'" });
      return;
    }
    res.json({ ok: true, ambient: digest });
  });

  // Per-zone occupancy derived from the presence/motion sensors — a clean "who/what is where" the
  // reader can read directly instead of inferring it from raw sensor rows. A zone is `occupied` when
  // ANY of its presence/motion sensors reads true. Sensors with no zone are grouped under "(unzoned)".
  app.get("/presence", (req, res) => {
    const zoneParam = typeof req.query.zone === "string" ? req.query.zone.trim().toLowerCase() : undefined;
    const zones = [...presenceByZone().values()]
      .filter((z) => !zoneParam || z.zone.toLowerCase() === zoneParam)
      .sort((a, b) => a.zone.localeCompare(b.zone));
    res.json({ ok: true, anyoneHome: zones.some((z) => z.occupied), zones });
  });

  // Producer seam for the camera world-model: the vision-service POSTs a per-zone occupancy+identity
  // digest here on every salient change (PERCEPTION_TO_AGENT_PLAN §3.1). Like /ambient it's ephemeral +
  // best-effort (TTL, never persisted) and stays OPEN (a reporting route, like the ESP fleet) — only
  // resolved identity crosses, never embeddings. The hub FUSES it into GET /state `rooms`. See
  // ambient/vision.store.ts.
  app.post("/perception", (req, res) => {
    const digest = recordVision(req.body ?? {});
    if (!digest) {
      res.status(400).json({ ok: false, error: "perception push requires a non-empty 'zone'" });
      return;
    }
    res.json({ ok: true, vision: digest });
  });

  // Producer seam for recognised voices: the listen service POSTs here each time a satellite clip is
  // recognised as a household member's own voice. It names a person, so unlike /perception it needs the
  // service token. Ephemeral (TTL, never persisted); the hub FUSES it into `rooms`. See ambient/voice.store.ts.
  app.post("/voice-presence", requireAuth, (req, res) => {
    const heard = recordVoice(req.body ?? {});
    if (!heard) {
      res.status(400).json({ ok: false, error: "voice presence requires a 'zone' and an 'id'" });
      return;
    }
    res.json({ ok: true, heard });
  });

  // The same voices, read back: who was heard in each room just now (id, name, confidence, heardAt), stale
  // ones pruned. The vision service reads it to give a recognised voice's name to the one body a camera sees
  // there and cannot place. It names people, so it needs the service token too.
  app.get("/voice-presence", requireAuth, (_req, res) => {
    res.json({ ok: true, zones: voiceByZone() });
  });

  // Fused per-zone "who's around" world-model — the reader reads THIS instead of
  // raw PIR, so it can answer "Juan y alguien que no reconozco", not just "occupied" (PERCEPTION_TO_AGENT
  // _PLAN §3.1). Camera roster (who/how-many) ⊕ ambient (activity/noise) ⊕ PIR (fallback
  // occupancy). Degrades to PIR-only occupancy when no camera covers a zone. Pass ?zone= for one room
  // (then `occupied` is a definitive boolean — an absent zone means nobody there).
  app.get("/rooms", (req, res) => {
    const zoneParam = typeof req.query.zone === "string" ? req.query.zone.trim() : undefined;
    const fused = liveRooms(Date.now());
    let rooms = Object.values(fused).sort((a, b) => a.zone.localeCompare(b.zone));
    if (zoneParam) {
      const zl = zoneParam.toLowerCase();
      rooms = rooms.filter((r) => r.zone.toLowerCase() === zl);
    }
    const people = rooms.flatMap((r) => (r.people ?? []).map((p) => ({ zone: r.zone, ...p })));
    const out: Record<string, unknown> = {
      ok: true,
      anyoneHome: rooms.some((r) => r.occupied),
      rooms,
      people,
    };
    if (zoneParam) out.occupied = rooms.some((r) => r.occupied); // definitive answer for one room
    res.json(out);
  });
}
