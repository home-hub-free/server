/**
 * Live room fusion from the hub's three perception sources — the single place that turns the ambient
 * store + vision store + PIR sensors into the fused `rooms` world-model (room-digest.ts). Shared by the
 * reader-facing routes (GET /state, GET /rooms) AND the timer scheduler's person-targeted late-bind
 * (PERCEPTION_TO_AGENT_PLAN §3.5) so "where is this person now?" reads the exact same truth the reader does.
 */
import { sensorNodes } from "../handlers/node.handler";
import { ambientByZone } from "./ambient.store";
import { visionByZone } from "./vision.store";
import { voiceByZone } from "./voice.store";
import { roomDigest, RoomDigest } from "./room-digest";

/** Per-zone presence from the PIR/motion sensors (occupied when ANY of a zone's presence/motion sensors
 *  reads true). Unzoned sensors group under "(unzoned)". Used by GET /presence and the fusion below. */
export function presenceByZone(): Map<string, { zone: string; occupied: boolean; sensors: any[] }> {
  const presence = sensorNodes().filter((sensor) => sensor.category === "presence" || sensor.category === "motion");
  const byZone = new Map<string, { zone: string; occupied: boolean; sensors: any[] }>();
  for (const sensor of presence) {
    const zone = sensor.zone || "(unzoned)";
    const active = sensor.value === true;
    const entry = byZone.get(zone) ?? { zone, occupied: false, sensors: [] };
    entry.occupied = entry.occupied || active;
    entry.sensors.push({ id: sensor.id, name: sensor.name, category: sensor.category, active });
    byZone.set(zone, entry);
  }
  return byZone;
}

/** zone -> occupied, for the room-digest fusion. Drops "(unzoned)" (a real zone keys every other source,
 *  and an "(unzoned): occupied" room is meaningless to a consumer). */
export function pirOccupiedByZone(): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const zone of presenceByZone().values()) {
    if (zone.zone === "(unzoned)") continue;
    out[zone.zone] = zone.occupied;
  }
  return out;
}

/** The fused per-zone world-model (camera roster ⊕ ambient ⊕ PIR) from the live stores. */
export function liveRooms(now = Date.now()): Record<string, RoomDigest> {
  return roomDigest(
    { ambient: ambientByZone(now), vision: visionByZone(now), pir: pirOccupiedByZone(), voice: voiceByZone(now) },
    now,
  );
}
