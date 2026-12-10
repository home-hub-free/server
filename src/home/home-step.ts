/**
 * One reading of the house: who answered the knock and who the cameras and voices name, folded into the kept state
 * (home.ts `whereIs` per member, `houseIs` for the house).
 */
import { findNode } from "../handlers/node.handler";
import type { RoomDigest } from "../ambient/room-digest";
import { phonesRepo, PhoneRow } from "../db/phones.repo";
import { usersRepo } from "../db/users.repo";
import { log, EVENT_TYPES } from "../logger";
import { AWAY_AFTER_MS, RETURN_AFTER_MS, houseIs, whereIs } from "./home";
import type { Neighbour } from "./knock";
import { publish } from "./home-now";
import { ANYONE_ID, dropSensor, memberNodeId, sensor } from "./home-sensors";
import { GAP_AFTER_MS, MemberState, epochMs, homeState, iso, lower } from "./home.state";

interface User { id: string; displayName: string }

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

/** When a member's phone last answered, after reading this knock's table: an answer is written down and closes
 *  its silence; a silence long enough is opened in the record, and marked when its person is seen inside. */
function phoneAnsweredAt(phone: PhoneRow, table: Neighbour[] | null, isNamed: boolean, now: number): number {
  const userId = phone.user_id;
  const answeredAt = homeState.answered.get(userId) ?? epochMs(phone.last_answer);
  if (!table) return answeredAt;
  const hit = table.find((neighbour) => neighbour.fresh && neighbour.mac === phone.mac);
  const gap = phonesRepo.openGap(userId);
  if (hit) {
    homeState.answered.set(userId, now);
    if (gap) phonesRepo.closeGap(gap.id, iso(now));
    if (gap || hit.ip !== phone.ip || now - (homeState.lastWrite.get(userId) ?? 0) >= GAP_AFTER_MS) {
      phonesRepo.answered(userId, iso(now), hit.ip);
      homeState.lastWrite.set(userId, now);
    }
    return now;
  }
  // Silence is counted from the hub's own start: the time it was down is not the phone's silence.
  const from = Math.max(answeredAt, homeState.startedAt);
  if (!gap && now - from >= GAP_AFTER_MS) phonesRepo.addGap(userId, iso(from));
  else if (gap && !gap.seen_inside && isNamed && now - epochMs(gap.from_ts) >= AWAY_AFTER_MS) phonesRepo.markGap(gap.id);
  return answeredAt;
}

/** One member's reading. Returns true when where they are changed. */
function memberStep(user: User, phone: PhoneRow | undefined, isNamed: boolean, table: Neighbour[] | null, now: number): boolean {
  const kept = homeState.kept;
  const member: MemberState = kept.members[user.id] ?? { where: "unknown", since: now, returnedAt: 0, namedAt: 0 };
  if (isNamed) member.namedAt = now;
  const answeredAt = phone ? phoneAnsweredAt(phone, table, isNamed, now) : 0;

  const before = member.where;
  const where = whereIs({ paired: !!phone, answeredAt, namedAt: member.namedAt }, member.where, now, homeState.startedAt);
  const changed = where !== before;
  if (changed) {
    if (where === "home" && before === "away") {
      if (now - member.since >= RETURN_AFTER_MS) member.returnedAt = now;
      if (kept.stays) kept.stays = null; // a member is back: whoever stayed is no longer alone with the house
    }
    log(EVENT_TYPES.info, [`home: ${user.id} ${before} -> ${where}`]);
    member.where = where;
    member.since = now;
  }
  kept.members[user.id] = member;

  if (phone && where !== "unknown") sensor(memberNodeId(user.id), `${user.displayName} en casa`, where === "home", before === "home");
  else if (!phone && findNode(memberNodeId(user.id))) dropSensor(memberNodeId(user.id));
  return changed;
}

/** Forgets the members who are no longer in the household. Returns true when one was. */
function dropFormerMembers(users: User[]): boolean {
  let dropped = false;
  for (const id of Object.keys(homeState.kept.members)) {
    if (users.some((user) => user.id === id)) continue;
    delete homeState.kept.members[id];
    dropSensor(memberNodeId(id));
    dropped = true;
  }
  return dropped;
}

/** The house's reading, from its members'. Returns true when it changed. */
function houseStep(users: User[], anyPhone: boolean, now: number): boolean {
  const kept = homeState.kept;
  const houseBefore = kept.house;
  const house = houseIs({
    members: users.map((user) => kept.members[user.id].where), sensedAt: kept.sensedAt, stays: !!kept.stays,
    now, since: homeState.startedAt, prev: kept.house,
  });
  const changed = house !== houseBefore;
  if (changed) {
    log(EVENT_TYPES.info, [`home: house ${houseBefore} -> ${house}`]);
    kept.house = house;
    kept.houseSince = now;
  }
  // «Alguien en casa» exists once a phone is paired: before that the house can never be known empty.
  if (anyPhone && house !== "unknown") sensor(ANYONE_ID, "Alguien en casa", house === "occupied", houseBefore === "occupied");
  else if (!anyPhone && findNode(ANYONE_ID)) dropSensor(ANYONE_ID);
  return changed;
}

/**
 * One reading of the house: fold who answered and who is named into the kept state. Returns true when anything a reader
 * of `homeNow()` sees changed. `table` is null when nobody knocked (a pairing or a «se queda» changed the state between
 * two knocks): the phones' last answers stand. Exported for the tests, which hand it the table and the rooms.
 */
export function step(now: number, table: Neighbour[] | null, rooms: Record<string, RoomDigest>): boolean {
  if (!homeState.startedAt) homeState.startedAt = now;
  const users = usersRepo.list();
  const phones = new Map(phonesRepo.all().map((phone) => [phone.user_id, phone]));
  const { named, sensed } = evidence(rooms);
  if (sensed) homeState.kept.sensedAt = now;

  let changed = false;
  for (const user of users) {
    if (memberStep(user, phones.get(user.id), named.has(lower(user.id)), table, now)) changed = true;
  }
  if (dropFormerMembers(users)) changed = true;
  if (houseStep(users, phones.size > 0, now)) changed = true;

  if (changed) publish();
  return changed;
}
