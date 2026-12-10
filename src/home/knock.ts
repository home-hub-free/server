/**
 * The knock: how the hub asks a phone «are you on the Wi-Fi?» without anything installed on it. A tiny UDP packet sent
 * to the phone's address makes the kernel resolve that address (ARP); the phone's Wi-Fi chip answers that in its sleep,
 * screen off, and the kernel writes the answer into its neighbour table. The packet's content and port are irrelevant
 * (5353 is one a phone quietly drops): the proof is that the phone's own hardware address answered for its IP.
 * No root, no router login. Measured on the house's network 2026-12-09 (docs/plans/HOME_AWAY.md).
 */
import dgram from "dgram";
import os from "os";
import { execFile } from "child_process";

export interface Neighbour { ip: string; mac: string; fresh: boolean }

const PORT = 5353;
let socket: dgram.Socket | null = null;
const sock = (): dgram.Socket => {
  if (!socket) {
    socket = dgram.createSocket("udp4");
    socket.on("error", () => {}); // a refused or unroutable send is the answer «not here», never a crash
    socket.unref();
  }
  return socket;
};

/** One packet to each address. */
export function knock(ips: string[]): void {
  const udp = sock();
  for (const ip of ips) udp.send(Buffer.from([0]), PORT, ip, () => {});
}

/** Parse `ip -j -4 neigh`: who answered. `fresh` = the kernel confirmed that address within its last seconds. */
export function parseNeighbours(json: string): Neighbour[] {
  let rows: any[] = [];
  try { rows = JSON.parse(json); } catch { return []; }
  return (Array.isArray(rows) ? rows : [])
    .filter((entry) => entry && typeof entry.dst === "string" && typeof entry.lladdr === "string")
    .map((entry) => ({ ip: entry.dst, mac: String(entry.lladdr).toLowerCase(), fresh: Array.isArray(entry.state) && entry.state.includes("REACHABLE") }));
}

/** The kernel's neighbour table right now. Empty when `ip` cannot be run. */
export function neighbours(): Promise<Neighbour[]> {
  return new Promise((resolve) => {
    execFile("ip", ["-j", "-4", "neigh"], { timeout: 4000 }, (err, stdout) => resolve(err ? [] : parseNeighbours(String(stdout))));
  });
}

/** Every other address of the hub's own network (a /24 at most), to find a phone whose address changed. */
export function subnet(ifaces = os.networkInterfaces()): string[] {
  for (const list of Object.values(ifaces)) {
    for (const entry of list ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const [first, second, third, own] = entry.address.split(".").map(Number);
      const out: string[] = [];
      for (let host = 1; host < 255; host++) if (host !== own) out.push(`${first}.${second}.${third}.${host}`);
      return out;
    }
  }
  return [];
}

export const normalMac = (mac: string): string => String(mac || "").trim().toLowerCase();
