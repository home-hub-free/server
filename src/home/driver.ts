/**
 * Who is home: the running half (docs/plans/HOME_AWAY.md). Every TICK_MS the hub knocks on each paired phone (knock.ts),
 * reads who answered, adds what the cameras and voices name (the fused room picture), and keeps one reading per member
 * (home.ts `whereIs`) and one for the house (`houseIs`).
 *
 * The readings are served three ways, all from here:
 *  - `homeNow()`: GET /home, the `home` block of GET /state (Catalina's picture), socket event `home-update`;
 *  - ordinary sensors in the roster, `home-<member>` («Ana en casa») and `home-anyone` («Alguien en casa»), so rules,
 *    the history, the dashboard and the night's pattern job read them with no code of their own;
 *  - `awayNow()`: the reminder scheduler holds a line for someone who is out until they walk in.
 *
 * When the house is empty is the most sensitive thing it knows (David, 2026-12-01): the record lives in this database
 * only. A sim hub never knocks (index.ts).
 */
import { liveRooms } from "../ambient/live-rooms";
import { phonesRepo, PhoneRow } from "../db/phones.repo";
import { log, EVENT_TYPES } from "../logger";
import { knock, neighbours, subnet } from "./knock";
import { HomeNow, homeConfig, homeNow, publish } from "./home-now";
import { dropHomeSensors } from "./home-sensors";
import { step } from "./home-step";
import {
  CONFIG_KEY, GAP_AFTER_MS, KEEP_GAPS_MS, Kept, READ_AFTER_MS, SECOND_KNOCK_MS, SWEEP_MS, TICK_MS,
  epochMs, homeState, iso, resetHomeState,
} from "./home.state";

let handle: NodeJS.Timeout | null = null;

/** Someone with no phone on the roster stays in the house («se queda mi mamá»): it is occupied until a member is back. */
export function setStays(on: boolean, who = ""): HomeNow | null {
  homeState.kept.stays = on ? { who: who.trim(), since: Date.now() } : null;
  step(Date.now(), null, liveRooms());
  publish();
  return homeNow();
}

async function tick(): Promise<void> {
  const phones: PhoneRow[] = phonesRepo.all();
  const now = Date.now();
  const ips = phones.map((phone) => phone.ip).filter((ip): ip is string => !!ip);
  const silent = phones.some((phone) => now - Math.max(homeState.answered.get(phone.user_id) ?? epochMs(phone.last_answer), homeState.startedAt) >= GAP_AFTER_MS);
  const all = silent && now - homeState.lastSweep >= SWEEP_MS ? subnet() : [];
  if (all.length) homeState.lastSweep = now;
  if (phones.length) {
    knock([...ips, ...all]);
    setTimeout(() => knock(ips), SECOND_KNOCK_MS).unref();
    await new Promise((resolve) => setTimeout(resolve, READ_AFTER_MS));
  }
  step(Date.now(), phones.length ? await neighbours() : [], liveRooms());
}

/** Start watching. What was known before a restart stands until the away wait has been watched again. */
export function initHome(): void {
  if (handle) return;
  const stored = homeConfig.get(CONFIG_KEY) as Kept | undefined;
  if (stored?.members) homeState.kept = { ...homeState.kept, ...stored };
  homeState.startedAt = Date.now();
  phonesRepo.prune(iso(homeState.startedAt - KEEP_GAPS_MS));
  const run = () => tick().catch((error) => log(EVENT_TYPES.error, [`home: tick failed: ${(error as Error)?.message ?? error}`]));
  run();
  handle = setInterval(run, TICK_MS);
  handle.unref();
}

/** Test seam. */
export function __resetHome(): void {
  resetHomeState();
  dropHomeSensors();
}
