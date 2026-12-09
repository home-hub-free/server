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
import { Node, NodeCategory } from "../classes/node.class";
import { nodes, findNode, persistNode, NodesDB } from "../handlers/node.handler";
import { io } from "../handlers/websockets.handler";
import { liveRooms } from "../ambient/live-rooms";
import type { RoomDigest } from "../ambient/room-digest";
import { ConfigRepo } from "../db/config.repo";
import { phonesRepo, PhoneRow } from "../db/phones.repo";
import { usersRepo } from "../db/users.repo";
import { log, EVENT_TYPES } from "../logger";
import { AWAY_AFTER_MS, RETURN_AFTER_MS, House, Where, houseIs, whereIs } from "./home";
import { knock, neighbours, Neighbour, normalMac, subnet } from "./knock";

const TICK_MS = 20_000;
/** A sleeping phone may miss the first packet: a second one follows, and the table is read once the kernel has asked. */
const SECOND_KNOCK_MS = 3_000;
const READ_AFTER_MS = 9_000;
/** A phone that stays silent may have been given another address: the whole network is knocked this often. */
const SWEEP_MS = 5 * 60_000;
/** A silence this long is written to the record. */
const GAP_AFTER_MS = 60_000;
/** Silent this long while its person keeps being seen inside: the phone's address changed, pair it again. */
const REPAIR_AFTER_MS = 3 * 86_400_000;
const KEEP_GAPS_MS = 60 * 86_400_000;

export const HOME_CATEGORY = "home" as NodeCategory;
export const ANYONE_ID = "home-anyone";
export const memberNodeId = (userId: string) => `home-${userId}`;

interface MemberState { where: Where; since: number; returnedAt: number; namedAt: number }
interface Kept { members: Record<string, MemberState>; house: House; houseSince: number; stays: { who: string; since: number } | null; sensedAt: number }

const config = new ConfigRepo();
const KEY = "home";
let kept: Kept = { members: {}, house: "unknown", houseSince: 0, stays: null, sensedAt: 0 };
let startedAt = 0;
let lastSweep = 0;
let handle: NodeJS.Timeout | null = null;
const lastWrite = new Map<string, number>();
/** Each phone's last answer, epoch ms: the database copy is written at most once a minute. */
const answered = new Map<string, number>();

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string | null | undefined) => (s ? Date.parse(s) || 0 : 0);
const lower = (s: unknown) => String(s ?? "").trim().toLowerCase();

/** Who the cameras and voices name right now (a live read, not a position guess), and whether any room senses a body. */
export function evidence(rooms: Record<string, RoomDigest>): { named: Set<string>; sensed: boolean } {
  const named = new Set<string>();
  let sensed = false;
  for (const r of Object.values(rooms)) {
    if ((r.count ?? 0) > 0 || (r.people?.length ?? 0) > 0 || r.source.includes("pir")) sensed = true;
    for (const p of r.people ?? []) if (p.cls === "household" && p.id && !p.assumed) named.add(lower(p.id));
  }
  return { named, sensed };
}

/** A sensor in the roster owned by the hub itself: created on first use, kept alive each tick, changed only on a change.
 *  `was`: the reading before this one. A sensor created now starts from it, so a restart of the hub is not an arrival
 *  (no rule fires), and a member's first reading as home is one. */
function sensor(id: string, name: string, value: boolean, was: boolean): void {
  let node = findNode(id);
  if (!node) {
    node = new Node(id, HOME_CATEGORY);
    node.isSensor = true;
    node.channelAware = true;
    // The key every boolean sensor of the house uses: the routines and their builder read `presence`.
    node.channels = [{ key: "presence", role: "sensor", kind: "boolean", writable: false }];
    node.type = "boolean";
    node.value = was;
    nodes.push(node);
  }
  if (node.name !== name) { node.name = name; persistNode(node); }
  node.lastPing = new Date();
  node.reconcile(value, "system");
}

function dropSensor(id: string): void {
  const i = nodes.findIndex((n) => n.id === id);
  if (i >= 0) nodes.splice(i, 1);
  NodesDB.delete(id);
}

/**
 * One reading of the house: fold who answered and who is named into the kept state. Returns true when anything a reader
 * of `homeNow()` sees changed. `table` is null when nobody knocked (a pairing or a «se queda» changed the state between
 * two knocks): the phones' last answers stand. Exported for the tests, which hand it the table and the rooms.
 */
export function step(now: number, table: Neighbour[] | null, rooms: Record<string, RoomDigest>): boolean {
  if (!startedAt) startedAt = now;
  const users = usersRepo.list();
  const phones = new Map(phonesRepo.all().map((p) => [p.user_id, p]));
  const { named, sensed } = evidence(rooms);
  if (sensed) kept.sensedAt = now;
  let changed = false;

  for (const u of users) {
    const phone = phones.get(u.id);
    const isNamed = named.has(lower(u.id));
    const m: MemberState = kept.members[u.id] ?? { where: "unknown", since: now, returnedAt: 0, namedAt: 0 };
    if (isNamed) m.namedAt = now;

    let answeredAt = phone ? answered.get(u.id) ?? ms(phone.last_answer) : 0;
    if (phone && table) {
      const hit = table.find((n) => n.fresh && n.mac === phone.mac);
      const gap = phonesRepo.openGap(u.id);
      if (hit) {
        answeredAt = now;
        answered.set(u.id, now);
        if (gap) phonesRepo.closeGap(gap.id, iso(now));
        if (gap || hit.ip !== phone.ip || now - (lastWrite.get(u.id) ?? 0) >= GAP_AFTER_MS) {
          phonesRepo.answered(u.id, iso(now), hit.ip);
          lastWrite.set(u.id, now);
        }
      } else {
        // Silence is counted from the hub's own start: the time it was down is not the phone's silence.
        const from = Math.max(answeredAt, startedAt);
        if (!gap && now - from >= GAP_AFTER_MS) phonesRepo.addGap(u.id, iso(from));
        else if (gap && !gap.seen_inside && isNamed && now - ms(gap.from_ts) >= AWAY_AFTER_MS) phonesRepo.markGap(gap.id);
      }
    }

    const before = m.where;
    const where = whereIs({ paired: !!phone, answeredAt, namedAt: m.namedAt }, m.where, now, startedAt);
    if (where !== m.where) {
      if (where === "home" && m.where === "away") {
        if (now - m.since >= RETURN_AFTER_MS) m.returnedAt = now;
        if (kept.stays) kept.stays = null; // a member is back: whoever stayed is no longer alone with the house
      }
      log(EVENT_TYPES.info, [`home: ${u.id} ${m.where} -> ${where}`]);
      m.where = where;
      m.since = now;
      changed = true;
    }
    kept.members[u.id] = m;

    if (phone && where !== "unknown") sensor(memberNodeId(u.id), `${u.displayName} en casa`, where === "home", before === "home");
    else if (!phone && findNode(memberNodeId(u.id))) dropSensor(memberNodeId(u.id));
  }
  for (const id of Object.keys(kept.members)) if (!users.some((u) => u.id === id)) { delete kept.members[id]; dropSensor(memberNodeId(id)); changed = true; }

  const houseBefore = kept.house;
  const house = houseIs({
    members: users.map((u) => kept.members[u.id].where), sensedAt: kept.sensedAt, stays: !!kept.stays,
    now, since: startedAt, prev: kept.house,
  });
  if (house !== kept.house) {
    log(EVENT_TYPES.info, [`home: house ${kept.house} -> ${house}`]);
    kept.house = house;
    kept.houseSince = now;
    changed = true;
  }
  // «Alguien en casa» exists once a phone is paired: before that the house can never be known empty.
  if (phones.size && house !== "unknown") sensor(ANYONE_ID, "Alguien en casa", house === "occupied", houseBefore === "occupied");
  else if (!phones.size && findNode(ANYONE_ID)) dropSensor(ANYONE_ID);

  if (changed) publish();
  return changed;
}

function publish(): void {
  config.set(KEY, kept);
  try { io?.emit("home-update", homeNow()); } catch { /* no socket in a test */ }
}

export interface HomeMember {
  id: string; name: string; where: Where; since: string;
  /** When they last came back after being out RETURN_AFTER_MS or more; absent when never. */
  returnedAt?: string;
  phone: { label: string; pairedAt: string; lastAnswer: string | null; repair: boolean } | null;
}
export interface HomeNow { house: House; since: string | null; stays: { who: string; since: string } | null; awayAfterS: number; members: HomeMember[] }

/** The reading as every consumer sees it; null while the hub is not watching (a sim hub, a test). */
export function homeNow(now = Date.now()): HomeNow | null {
  if (!startedAt) return null;
  const phones = new Map(phonesRepo.all().map((p) => [p.user_id, p]));
  return {
    house: kept.house,
    since: kept.houseSince ? iso(kept.houseSince) : null,
    stays: kept.stays ? { who: kept.stays.who, since: iso(kept.stays.since) } : null,
    awayAfterS: AWAY_AFTER_MS / 1000,
    members: usersRepo.list().map((u) => {
      const m = kept.members[u.id];
      const phone = phones.get(u.id);
      const gap = phone ? phonesRepo.openGap(u.id) : undefined;
      return {
        id: u.id, name: u.displayName, where: m?.where ?? "unknown", since: iso(m?.since ?? now),
        ...(m?.returnedAt ? { returnedAt: iso(m.returnedAt) } : {}),
        phone: phone
          ? { label: phone.label, pairedAt: phone.paired_at, lastAnswer: phone.last_answer, repair: !!gap && !!gap.seen_inside && now - ms(gap.from_ts) >= REPAIR_AFTER_MS }
          : null,
      };
    }),
  };
}

/** Is this person (an id or a display name; «casa» = the household) known to be out? Unknown is never away. */
export function awayNow(target: string): boolean {
  if (!startedAt) return false;
  const t = lower(target);
  if (t === "casa") return kept.house === "empty";
  const u = usersRepo.list().find((x) => lower(x.id) === t || lower(x.displayName) === t);
  return !!u && kept.members[u.id]?.where === "away";
}

/** Someone with no phone on the roster stays in the house («se queda mi mamá»): it is occupied until a member is back. */
export function setStays(on: boolean, who = ""): HomeNow | null {
  kept.stays = on ? { who: who.trim(), since: Date.now() } : null;
  step(Date.now(), null, liveRooms());
  publish();
  return homeNow();
}

/** The hardware address the hub's network knows for an IP, asking once more when it has none yet. */
async function macOf(ip: string): Promise<string | null> {
  const find = async () => (await neighbours()).find((n) => n.ip === ip)?.mac ?? null;
  const first = await find();
  if (first) return first;
  knock([ip]);
  await new Promise((r) => setTimeout(r, 1500));
  return find();
}

export type PairResult = { ok: true } | { ok: false; why: "not-on-wifi" | "taken" };

/** Pair the device this request came from as its member's phone. Once: the address a phone uses on a network is fixed. */
export async function pair(userId: string, ip: string, label: string): Promise<PairResult> {
  const mac = normalMac((await macOf(ip)) ?? "");
  if (!mac) return { ok: false, why: "not-on-wifi" };
  if (phonesRepo.all().some((p) => p.mac === mac && p.user_id !== userId)) return { ok: false, why: "taken" };
  const now = Date.now();
  phonesRepo.pair({ user_id: userId, mac, ip, label, paired_at: iso(now), last_answer: iso(now) });
  lastWrite.set(userId, now);
  answered.set(userId, now);
  step(now, null, liveRooms());
  publish();
  return { ok: true };
}

export function unpair(userId: string): void {
  phonesRepo.remove(userId);
  answered.delete(userId);
  step(Date.now(), null, liveRooms());
  publish();
}

/**
 * The paired member opened the dashboard on a phone: when that phone now shows another address than the one paired
 * (it was reset, or told to forget the Wi-Fi and join again), the pairing follows it. Nothing depends on this.
 */
export async function seenOn(userId: string, ip: string): Promise<void> {
  const phone = phonesRepo.get(userId);
  if (!phone) return;
  const mac = normalMac((await macOf(ip)) ?? "");
  if (!mac || mac === phone.mac) return;
  if (phonesRepo.all().some((p) => p.mac === mac && p.user_id !== userId)) return;
  phonesRepo.moved(userId, mac, ip);
  log(EVENT_TYPES.info, [`home: ${userId}'s phone answers under a new address; pairing updated`]);
}

async function tick(): Promise<void> {
  const phones: PhoneRow[] = phonesRepo.all();
  const now = Date.now();
  const ips = phones.map((p) => p.ip).filter((x): x is string => !!x);
  const silent = phones.some((p) => now - Math.max(answered.get(p.user_id) ?? ms(p.last_answer), startedAt) >= GAP_AFTER_MS);
  const all = silent && now - lastSweep >= SWEEP_MS ? subnet() : [];
  if (all.length) lastSweep = now;
  if (phones.length) {
    knock([...ips, ...all]);
    setTimeout(() => knock(ips), SECOND_KNOCK_MS).unref();
    await new Promise((r) => setTimeout(r, READ_AFTER_MS));
  }
  step(Date.now(), phones.length ? await neighbours() : [], liveRooms());
}

/** Start watching. What was known before a restart stands until the away wait has been watched again. */
export function initHome(): void {
  if (handle) return;
  const stored = config.get(KEY) as Kept | undefined;
  if (stored?.members) kept = { ...kept, ...stored };
  startedAt = Date.now();
  phonesRepo.prune(iso(startedAt - KEEP_GAPS_MS));
  const run = () => tick().catch((e) => log(EVENT_TYPES.error, [`home: tick failed: ${(e as Error)?.message ?? e}`]));
  run();
  handle = setInterval(run, TICK_MS);
  handle.unref();
}

/** Test seam. */
export function __resetHome(): void {
  kept = { members: {}, house: "unknown", houseSince: 0, stays: null, sensedAt: 0 };
  startedAt = 0; lastSweep = 0; lastWrite.clear(); answered.clear();
  for (const n of [...nodes]) if (n.category === HOME_CATEGORY) nodes.splice(nodes.indexOf(n), 1);
}
