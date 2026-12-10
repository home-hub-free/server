/** The home readings as ordinary sensors in the roster: `home-<member>` and `home-anyone`. */
import { Node } from "../classes/node.class";
import { NodeCategory } from "../classes/node.types";
import { nodes, findNode, persistNode, NodesDB } from "../handlers/node.handler";

export const HOME_CATEGORY = "home" as NodeCategory;
export const ANYONE_ID = "home-anyone";
export const memberNodeId = (userId: string) => `home-${userId}`;

/** A sensor in the roster owned by the hub itself: created on first use, kept alive each tick, changed only on a change.
 *  `was`: the reading before this one. A sensor created now starts from it, so a restart of the hub is not an arrival
 *  (no rule fires), and a member's first reading as home is one. */
export function sensor(id: string, name: string, value: boolean, was: boolean): void {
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

/** Takes a home sensor off the roster and out of the database. */
export function dropSensor(id: string): void {
  const index = nodes.findIndex((node) => node.id === id);
  if (index >= 0) nodes.splice(index, 1);
  NodesDB.delete(id);
}

/** Takes every home sensor off the roster (a test starts clean). */
export function dropHomeSensors(): void {
  for (const node of [...nodes]) if (node.category === HOME_CATEGORY) nodes.splice(nodes.indexOf(node), 1);
}
