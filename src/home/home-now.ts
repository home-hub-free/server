/** The home reading as every consumer sees it, and its publication when it changes. */
import { io } from "../handlers/websockets.handler";
import { ConfigRepo } from "../db/config.repo";
import { phonesRepo } from "../db/phones.repo";
import { usersRepo } from "../db/users.repo";
import { AWAY_AFTER_MS, House, Where } from "./home";
import { CONFIG_KEY, REPAIR_AFTER_MS, epochMs, homeState, iso, lower } from "./home.state";

export const homeConfig = new ConfigRepo();

/** Stores the kept state and tells the dashboard the reading changed. */
export function publish(): void {
  homeConfig.set(CONFIG_KEY, homeState.kept);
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
  if (!homeState.startedAt) return null;
  const phones = new Map(phonesRepo.all().map((phone) => [phone.user_id, phone]));
  return {
    house: homeState.kept.house,
    since: homeState.kept.houseSince ? iso(homeState.kept.houseSince) : null,
    stays: homeState.kept.stays ? { who: homeState.kept.stays.who, since: iso(homeState.kept.stays.since) } : null,
    awayAfterS: AWAY_AFTER_MS / 1000,
    members: usersRepo.list().map((user) => {
      const member = homeState.kept.members[user.id];
      const phone = phones.get(user.id);
      const gap = phone ? phonesRepo.openGap(user.id) : undefined;
      return {
        id: user.id, name: user.displayName, where: member?.where ?? "unknown", since: iso(member?.since ?? now),
        ...(member?.returnedAt ? { returnedAt: iso(member.returnedAt) } : {}),
        phone: phone
          ? { label: phone.label, pairedAt: phone.paired_at, lastAnswer: phone.last_answer, repair: !!gap && !!gap.seen_inside && now - epochMs(gap.from_ts) >= REPAIR_AFTER_MS }
          : null,
      };
    }),
  };
}

/** Is this person (an id or a display name; «casa» = the household) known to be out? Unknown is never away. */
export function awayNow(target: string): boolean {
  if (!homeState.startedAt) return false;
  const wanted = lower(target);
  if (wanted === "casa") return homeState.kept.house === "empty";
  const user = usersRepo.list().find((candidate) => lower(candidate.id) === wanted || lower(candidate.displayName) === wanted);
  return !!user && homeState.kept.members[user.id]?.where === "away";
}
