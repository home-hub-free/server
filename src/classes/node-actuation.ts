/**
 * Sending a value to a node's device: the optimistic commit, the round-trip in whichever wire shape the
 * device speaks, and the revert when the device did not take it.
 */
import axios from "axios";
import { EVENT_TYPES, log } from "../logger";
import { io } from "../handlers/websockets.handler";
import { emitDeviceState } from "../clients/ingestion";
import { EventMeta, IngestionSource } from "../clients/ingestion.types";
import { buildSetRequests } from "../clients/channel-set";
import { isObjectBlobValue } from "../clients/channels";
import { scheduleVolumeAnnounce } from "../automation/volume-announce";
import { isVolumeChange, wholeValueSetUrl } from "./node-values";
import type { Node } from "./node.class";

/** What a write carries through its round-trip: the value sent, the one it replaced, and who asked. */
interface Write {
  value: any;
  previous: any;
  source: IngestionSource;
  meta: EventMeta;
}

/** Tells the dashboard and the ingestion seam what the node holds now. */
function publish(node: Node, write: Write): void {
  io.emit("device-update", node.toClientData());
  emitDeviceState(node.asDeviceLike(), write.source, write.meta);
}

/** A whole-value write: one request; a failure puts the previous value back. */
function sendWholeValue(node: Node, write: Write): Promise<boolean> {
  return axios
    .get(wholeValueSetUrl(node.ip, node.category, write.value))
    .then(() => {
      log(EVENT_TYPES.device_triggered, [`Node triggered ${node.name}, ${JSON.stringify(node.value, null, 2)}`]);
      return true;
    })
    .catch((reason) => {
      if (node.value === write.value) {
        node.value = write.previous;
        publish(node, write);
      }
      log(EVENT_TYPES.error, [`Node not found 404, ${node.name}, ${reason}`]);
      return false;
    });
}

/** Puts one channel back to what it was (or the whole value, for a single-value device). */
function revertChannel(node: Node, channel: string | undefined, write: Write): void {
  if (channel && isObjectBlobValue(node.category, node.value)) {
    if (node.value && write.previous) node.value[channel] = write.previous[channel];
  } else if (node.value === write.value) {
    node.value = write.previous;
  }
}

/** A channel-addressed write: one request per changed channel; each failure reverts only its channel. */
function sendChannels(node: Node, write: Write): Promise<boolean> {
  const requests = buildSetRequests({
    ip: node.ip,
    category: node.category,
    channelAware: true,
    value: write.value,
    previous: write.previous,
    channels: node.channels,
  });
  if (requests.length === 0) return Promise.resolve(true);

  return Promise.all(
    requests.map((request) =>
      axios
        .get(request.url)
        .then(() => true)
        .catch((reason) => {
          revertChannel(node, request.channel, write);
          log(EVENT_TYPES.error, [`Channel set failed ${node.name} (${request.channel}), ${reason}`]);
          return false;
        }),
    ),
  ).then((results) => {
    if (results.some((ok) => !ok)) publish(node, write);
    else log(EVENT_TYPES.device_triggered, [`Node triggered ${node.name}, ${JSON.stringify(node.value, null, 2)}`]);
    return results.every(Boolean);
  });
}

/** The round-trip to the device, in the wire shape it speaks. */
function roundTrip(node: Node, write: Write): Promise<boolean> {
  // HUB_SIM (bench sim stack): there is no physical fleet — treat the device round-trip as ACKed
  // so the optimistic commit STICKS. Without this, every sim write reverted on the failed device
  // GET, and a later /state read-back served the PRE-write value (a relative
  // delta read a stale base). Prod never sets HUB_SIM.
  // With HUB_SIM_DEVICES set the sim has an emulated fleet (sim/emulator.py), so the round-trip is real.
  if (process.env.HUB_SIM && !process.env.HUB_SIM_DEVICES) return Promise.resolve(true);
  return node.channelAware ? sendChannels(node, write) : sendWholeValue(node, write);
}

/** Commits a value to a node and sends it to its device. Resolves true when the device took it. */
export function sendToDevice(node: Node, value: any, source: IngestionSource, meta: EventMeta): Promise<boolean> {
  if (!node.ip) {
    log(EVENT_TYPES.error, [`Unable to update Node without IP address: ${node.name}`]);
    return Promise.resolve(false);
  }

  // Optimistic commit before the async round-trip.
  const write: Write = { value, previous: node.value, source, meta };
  node.value = value;
  publish(node, write);

  // SATELLITE_VOLUME_FEEDBACK (docs/plans/SATELLITE_VOLUME_FEEDBACK.md): captured
  // BEFORE the round-trip below so it survives whichever branch actually ships the
  // write. The announce itself only fires once that round-trip resolves `true` — see
  // the join point at the bottom, which every branch funnels through.
  const volumeChanged = isVolumeChange(node.category, write.previous, value);
  const result = roundTrip(node, write);
  if (!volumeChanged) return result;

  // Join point: the whole-value URL branch, the channel requests, and even the HUB_SIM ACK all
  // resolve through here, so one hook covers every wire shape. Gated on a truthy
  // resolution (a failed /set — value reverted — must stay silent), a non-"system"
  // source (boot reconcile/schedules stay silent), and the VOLUME_ANNOUNCE kill
  // switch. The announce client itself is inert without SATELLITE_AUDIO_URL, so this
  // firing under HUB_SIM is harmless (tests/sim/gate stay silent regardless).
  return result.then((success) => {
    if (success && source !== "system" && process.env.VOLUME_ANNOUNCE !== "false") {
      scheduleVolumeAnnounce(node.id, node.zone, Number(value?.volume));
    }
    return success;
  });
}
