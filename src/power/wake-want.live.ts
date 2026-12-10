/** `wakeWant` against the live house: the rules as they are stored, the devices as they are now. Kept apart from
 * `wake-want.ts` so that stays pure (no store, no roster) for its tests. */
import type { Node } from "../classes/node.class";
import { nodes } from "../handlers/node.handler";
import { EffectsDB } from "../routes/effects-routes";
import { wakeWant, type WakeWhy } from "./wake-want";

export function liveWakeWant(node: Node): { s: number; why: WakeWhy } {
  return wakeWant(node.id, EffectsDB.getAll(), (id) => {
    const found = nodes.find((candidate) => candidate.id === id);
    return found ? { category: found.category, value: found.value, channels: found.channels } : undefined;
  });
}
