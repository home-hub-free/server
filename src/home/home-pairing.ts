/** Pairing a member's phone: the hardware address of the device a request came from, kept once. */
import { liveRooms } from "../ambient/live-rooms";
import { phonesRepo } from "../db/phones.repo";
import { log, EVENT_TYPES } from "../logger";
import { knock, neighbours, normalMac } from "./knock";
import { publish } from "./home-now";
import { step } from "./home-step";
import { homeState, iso } from "./home.state";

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
  homeState.lastWrite.set(userId, now);
  homeState.answered.set(userId, now);
  step(now, null, liveRooms());
  publish();
  return { ok: true };
}

export function unpair(userId: string): void {
  phonesRepo.remove(userId);
  homeState.answered.delete(userId);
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
