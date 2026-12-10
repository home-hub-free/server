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
import { Node } from "../classes/node.class";
import { NodeCategory } from "../classes/node.types";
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
const ms = (stamp: string | null | undefined) => (stamp ? Date.parse(stamp) || 0 : 0);
const lower = (value: unknown) => String(value ?? "").trim().toLowerCase();

/** Who the cameras and voices name right now (a live read, not a position guess), and whether any room senses a body. */
export function evidence(rooms: Record<string, RoomDigest>): { named: Set<string>; sensed: boolean } {
  const named = new Set<string>();
  let sensed = false;
  for (const room of Object.values(rooms)) {
    if ((room.count ?? 0) > 0 || (room.people?.length ?? 0) > 0 || room.source.includes("pir")) sensed = true;
    for (const person of room.people ?? []) if (person.cls === "household" && person.id && !person.assumed) named.add(lower(person.id));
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
  const index = nodes.findIndex((node) => node.id === id);
  if (index >= 0) nodes.splice(index, 1);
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
  const phones = new Map(phonesRepo.all().map((phone) => [phone.user_id, phone]));
  const { named, sensed } = evidence(rooms);
  if (sensed) kept.sensedAt = now;
  let changed = false;

  for (const user of users) {
    const phone = phones.get(user.id);
    const isNamed = named.has(lower(user.id));
    const member: MemberState = kept.members[user.id] ?? { where: "unknown", since: now, returnedAt: 0, namedAt: 0 };
    if (isNamed) member.namedAt = now;

    let answeredAt = phone ? answered.get(user.id) ?? ms(phone.last_answer) : 0;
    if (phone && table) {
      const hit = table.find((neighbour) => neighbour.fresh && neighbour.mac === phone.mac);
      const gap = phonesRepo.openGap(user.id);
      if (hit) {
        answeredAt = now;
        answered.set(user.id, now);
        if (gap) phonesRepo.closeGap(gap.id, iso(now));
        if (gap || hit.ip !== phone.ip || now - (lastWrite.get(user.id) ?? 0) >= GAP_AFTER_MS) {
          phonesRepo.answered(user.id, iso(now), hit.ip);
          lastWrite.set(user.id, now);
        }
      } else {
        // Silence is counted from the hub's own start: the time it was down is not the phone's silence.
        const from = Math.max(answeredAt, startedAt);
        if (!gap && now - from >= GAP_AFTER_MS) phonesRepo.addGap(user.id, iso(from));
        else if (gap && !gap.seen_inside && isNamed && now - ms(gap.from_ts) >= AWAY_AFTER_MS) phonesRepo.markGap(gap.id);
      }
    }

    const before = member.where;
    const where = whereIs({ paired: !!phone, answeredAt, namedAt: member.namedAt }, member.where, now, startedAt);
    if (where !== member.where) {
      if (where === "home" && member.where === "away") {
        if (now - member.since >= RETURN_AFTER_MS) member.returnedAt = now;
        if (kept.stays) kept.stays = null; // a member is back: whoever stayed is no longer alone with the house
      }
      log(EVENT_TYPES.info, [`home: ${user.id} ${member.where} -> ${where}`]);
      member.where = where;
      member.since = now;
      changed = true;
    }
    kept.members[user.id] = member;

    if (phone && where !== "unknown") sensor(memberNodeId(user.id), `${user.displayName} en casa`, where === "home", before === "home");
    else if (!phone && findNode(memberNodeId(user.id))) dropSensor(memberNodeId(user.id));
  }
  for (const id of Object.keys(kept.members)) if (!users.some((user) => user.id === id)) { delete kept.members[id]; dropSensor(memberNodeId(id)); changed = true; }

  const houseBefore = kept.house;
  const house = houseIs({
    members: users.map((user) => kept.members[user.id].where), sensedAt: kept.sensedAt, stays: !!kept.stays,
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
  const phones = new Map(phonesRepo.all().map((phone) => [phone.user_id, phone]));
  return {
    house: kept.house,
    since: kept.houseSince ? iso(kept.houseSince) : null,
    stays: kept.stays ? { who: kept.stays.who, since: iso(kept.stays.since) } : null,
    awayAfterS: AWAY_AFTER_MS / 1000,
    members: usersRepo.list().map((user) => {
      const member = kept.members[user.id];
      const phone = phones.get(user.id);
      const gap = phone ? phonesRepo.openGap(user.id) : undefined;
      return {
        id: user.id, name: user.displayName, where: member?.where ?? "unknown", since: iso(member?.since ?? now),
        ...(member?.returnedAt ? { returnedAt: iso(member.returnedAt) } : {}),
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
  const wanted = lower(target);
  if (wanted === "casa") return kept.house === "empty";
  const user = usersRepo.list().find((candidate) => lower(candidate.id) === wanted || lower(candidate.displayName) === wanted);
  return !!user && kept.members[user.id]?.where === "away";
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
  const find = async () => (await neighbours()).find((neighbour) => neighbour.ip === ip)?.mac ?? null;
  const first = await find();
  if (first) return first;
  knock([ip]);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return find();
}

export type PairResult = { ok: true } | { ok: false; why: "not-on-wifi" | "taken" };

/** Pair the device this request came from as its member's phone. Once: the address a phone uses on a network is fixed. */
export async function pair(userId: string, ip: string, label: string): Promise<PairResult> {
  const mac = normalMac((await macOf(ip)) ?? "");
  if (!mac) return { ok: false, why: "not-on-wifi" };
  if (phonesRepo.all().some((phone) => phone.mac === mac && phone.user_id !== userId)) return { ok: false, why: "taken" };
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
  if (phonesRepo.all().some((paired) => paired.mac === mac && paired.user_id !== userId)) return;
  phonesRepo.moved(userId, mac, ip);
  log(EVENT_TYPES.info, [`home: ${userId}'s phone answers under a new address; pairing updated`]);
}

async function tick(): Promise<void> {
  const phones: PhoneRow[] = phonesRepo.all();
  const now = Date.now();
  const ips = phones.map((phone) => phone.ip).filter((ip): ip is string => !!ip);
  const silent = phones.some((phone) => now - Math.max(answered.get(phone.user_id) ?? ms(phone.last_answer), startedAt) >= GAP_AFTER_MS);
  const all = silent && now - lastSweep >= SWEEP_MS ? subnet() : [];
  if (all.length) lastSweep = now;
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
  const stored = config.get(KEY) as Kept | undefined;
  if (stored?.members) kept = { ...kept, ...stored };
  startedAt = Date.now();
  phonesRepo.prune(iso(startedAt - KEEP_GAPS_MS));
  const run = () => tick().catch((error) => log(EVENT_TYPES.error, [`home: tick failed: ${(error as Error)?.message ?? error}`]));
  run();
  handle = setInterval(run, TICK_MS);
  handle.unref();
}

/** Test seam. */
export function __resetHome(): void {
  kept = { members: {}, house: "unknown", houseSince: 0, stays: null, sensedAt: 0 };
  startedAt = 0; lastSweep = 0; lastWrite.clear(); answered.clear();
  for (const node of [...nodes]) if (node.category === HOME_CATEGORY) nodes.splice(nodes.indexOf(node), 1);
}
