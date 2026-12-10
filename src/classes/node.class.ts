import type { EventMeta, IngestionSource } from "../clients/ingestion.types";
import type { ChannelSpec } from "../clients/channels.types";
import { channelSchema } from "../clients/channel-schema";
import { channelValue, isObjectBlobCategory, reconcileValueWrite, toBoolean, withChannelValue } from "../clients/channels";
import { pullIp, simDeviceAddress } from "./node-address";
import { sendToDevice } from "./node-actuation";
import { withinOperationalRanges } from "./node-ranges";
import { booleanSensorChannel, reportReading } from "./node-sensing";
import { adoptClimateCal, clientData, climateCalFields } from "./node-client";
import { initialValue, valueDiffers } from "./node-values";
import { BOOLEAN_CATEGORIES, PRECISION_CATEGORIES } from "./node.types";
import type { CameraStream, ClimateCal, NodeCategory } from "./node.types";

/**
 * Node — the one entity for every device and sensor (see docs/DATA_CONTRACTS.md).
 * One class; the actuator-vs-sensor distinction lives per-channel (`role`):
 *  - actuator/setting channels carry the device behaviours (optimistic-commit +
 *    per-channel revert, `manual` lock, `operationalRanges`, precision, auto-off);
 *  - sensor channels carry the sensor behaviours (grace period, false→true
 *    edge-trigger, value updates).
 *
 * The `value` blob is the internal source of truth; the channel facade (`getChannel`/`setChannel`) reads/writes it
 * through the codec. Two external touchpoints are injected as static hooks so this
 * class has no import cycle with the handlers/registry and can be unit-built in
 * isolation:
 *  - `Node.loadRecord(id)` → the persisted record for boot-restore (wired to the
 *    nodes repo during the route cutover);
 *  - `Node.automations(node, channel, value)` → fire the effect orchestrator on a
 *    sensor change (wired to computeSetActions + the registry).
 */

export class Node {
  /** Boot-restore hook — returns the persisted record for `id`, or undefined. */
  static loadRecord: (id: string) => any = () => undefined;
  /** Automation hook — runs the effect orchestrator for a sensor channel change. */
  static automations: (node: Node, channel: string, value: boolean | number) => void = () => {};
  /** Coverage hook — true when an enabled effect already maps this sensor channel
   * change to a device action. A covered trigger is stamped `coveredByEffect:true`
   * on the ingestion envelope (its `source` stays TRUE, e.g. `device`) so the
   * reaction plane can drop the chain it already crystallized while the observation
   * plane keeps the honest reading for pattern discovery (docs/PATTERN_LIFECYCLE.md
   * §D2). Defaults false → no coverage stamp until wired (so the class unit-builds in
   * isolation and pre-cutover behaviour holds). */
  static isCovered: (node: Node, channel: string, value: boolean | number) => boolean = () => false;

  public id: string;
  public name: string;
  public category: NodeCategory;
  public type: "boolean" | "value";
  public ip: string | null = null;
  /** Camera-only: the self-declared stream block (§3.3). Defaults null and is
   * repopulated on each declare heartbeat — exactly like `ip` (which the DB also
   * does not restore). Surfaced on toClientData so the roster carries it. */
  public stream: CameraStream | null = null;
  /** Firmware version a device reports on declare (camera roster surfaces it). */
  public fwVersion: string = "";
  public manual: boolean = false;
  // Empty-string (not null) defaults so mergeDBData() restores them on reconnect.
  public zone: string = "";
  public unit: string = "";
  /** Presence-only config: light the sensor's onboard LED while it detects
   * someone (live walk-test feedback). Hub-owned like `zone` — the device
   * adopts it from each declare response — and toggled in the sensor edit
   * overlay. Default ON; switched off once placement/range are dialed in. */
  public ledOnActive: boolean = true;
  /** temp/humidity only: when the dashboard's "Placed here" was last pressed
   * (epoch s, 0 = never). Hub-owned like `zone`: the sensor node adopts it from
   * each declare response and (re)starts its on-site self-heating calibration at
   * a new value (devices/sensor-node/src/thermal.h). Persisted. */
  public placedAt: number = 0;
  /** temp/humidity, runtime only (the device re-reports both with every reading):
   * the reading's ± in °C and the board's calibration state as it last reported
   * them (`cal.backAt`, epoch ms, is the hub's estimate of when an off cycle ends). */
  public climateAcc: number | null = null;
  public cal: ClimateCal | null = null;
  /** Runtime: the node declared it will be silent (`sleep`, seconds: a battery
   * node between wakes, a sensor node in a calibration off cycle), so the offline
   * sweep keeps it until this time (epoch ms) instead of dropping it after 30 s. */
  public sleepUntil: number = 0;
  public channelAware: boolean = false;
  public channels: ChannelSpec[] = [];
  /** Declared through `/sensor-declare` — the split endpoints (`/get-sensors` vs
   * `/get-devices`) classify by this flag for any category the hub has no
   * hard-coded SENSOR_CATEGORIES entry for (a custom soil-moisture probe, say).
   * Persisted in the node record so it survives a restart. */
  public isSensor: boolean = false;
  public value: any;
  public operationalRanges: string[];
  public lastPing: Date = new Date();
  /** Battery boards only: how long the board sleeps between wakes (seconds), as
   * it declares it. The offline sweep keeps the node for about two sleeps instead
   * of 30 s (isStale). 0 = always on. Refreshed on every declare. */
  public sleepS: number = 0;
  /** Battery boards only: the cell's charge in % from its last declare; -1 = no
   * battery reported. */
  public battery: number = -1;
  /** Battery boards only: the charger reported a fault at the last declare (sensor
   * node: BQ25185 STAT1 low); null = the board doesn't report it. */
  public chargerFault: boolean | null = null;
  /** Battery boards only: the cell's voltage (mV) at the last declare, read at the
   * start of the wake before the radio loads it; 0 = not reported. */
  public batteryMv: number = 0;
  /** Battery boards only: when the last battery reading arrived (epoch ms); 0 = never. */
  public batteryAt: number = 0;

  /** A boolean sensor's pending "went quiet" timer (node-sensing.ts); null when none runs. */
  public graceTimer: NodeJS.Timeout | null = null;

  constructor(id: string, name: string, operationalRanges?: string[], ip?: string) {
    this.id = id;
    this.name = name;
    this.category = name as NodeCategory;
    this.type = BOOLEAN_CATEGORIES.has(this.category) ? "boolean" : "value";
    this.channels = channelSchema(this.category) ?? [];
    this.operationalRanges = operationalRanges || [];
    this.value = initialValue(this.category, this.type);
    if (ip) this.ip = simDeviceAddress(id) ?? pullIp(ip);

    this.mergeDBData();

    // Some DB records store boolean sensors as 0/1; coerce a restored scalar
    // boolean to a real boolean so strict-equality checks never see a numeric —
    // both the server edge-trigger (`channelValue(...) !== true`) and the
    // dashboard tile's `sensor.value === true`. Object-blob categories
    // (presence-relay) keep their per-channel shape and are left alone.
    if (this.type === "boolean" && !isObjectBlobCategory(this.category)) {
      this.value = toBoolean(this.value);
    }

    // First-ping push: actuator nodes (writable, non-precision) get their
    // restored value pushed on construction. Sensors have nothing to push.
    if (this.hasWritableChannels() && !PRECISION_CATEGORIES.includes(this.category)) {
      this.notify(this.value);
    }
  }

  private hasWritableChannels(): boolean {
    return this.channels.some((channel) => channel.writable);
  }

  // ── Channel facade ─────────────────────────────────────────────────────────

  /** Current value of one channel, read through the codec with THIS node's effective schema — the
   * self-declared one when channel-aware, else the code-owned category schema. */
  getChannel(key: string): boolean | number | undefined {
    return channelValue(this.category, key, this.value, this.channelAware ? this.channels : undefined);
  }

  /**
   * Channel-addressed write (the actuation entry point). Folds the new channel
   * value into the value blob and actuates. For single-channel devices this is
   * equivalent to a whole-value write. `manual:true` makes it a user override —
   * it takes the `manual` lock and clears any pending auto-off timer, exactly like
   * `manualTrigger` (so a dashboard channel toggle isn't immediately overridden by
   * `coolerControl`/automation).
   */
  setChannel(
    key: string,
    value: boolean | number,
    source: IngestionSource = "system",
    manual = false,
    causedBy?: EventMeta["causedBy"],
    actor?: EventMeta["actor"],
  ): Promise<boolean> {
    if (manual) this.manual = true;
    const folded = withChannelValue(this.category, this.value, key, value);
    return this.notify(reconcileValueWrite(this.category, this.value, folded), source, { causedBy, actor });
  }

  // ── Actuator behaviours (ported from Device) ───────────────────────────────

  async autoTrigger(value: any) {
    if (this.canAutoTrigger() && valueDiffers(this.category, this.value, value)) {
      // Origin is a rule firing (cooler closed-loop), not a live device report —
      // tag it so the memory/LLM layer can tell automation apart.
      return this.notify(value, "automation");
    }
  }

  async manualTrigger(
    value: any,
    source: IngestionSource = "dashboard",
    actor?: EventMeta["actor"],
    latch: boolean = source === "dashboard",
  ): Promise<boolean> {
    // Only a write with a human behind it grabs the wheel. A dashboard tap always is;
    // an agent (llm/voice) write only when the caller flags it as relaying a user
    // command — the route passes that decision via `latch` (see decideWritePolicy).
    // Agent *initiative* and system writes actuate without latching, so automations
    // keep applying — mirrors the source-aware lock setChannel does for channel writes.
    if (latch) this.manual = true;
    return this.notify(reconcileValueWrite(this.category, this.value, value), source, { actor });
  }

  /** Set or clear the `manual` lock explicitly — the reader's (and dashboard's) "go manual /
   * back to automatic" control. The graceful counterpart to a lock-respecting skip: control
   * can be handed to/from automations on purpose, not only implicitly via a write. Idempotent;
   * returns true if the lock changed. */
  setManual(on: boolean): boolean {
    if (this.manual === on) return false;
    this.manual = on;
    return true;
  }

  /** Release the `manual` lock — control returns to automations (the "natural reset" of
   * docs/EFFECTS_DYNAMIC.md §8). Idempotent. Called by the daily reset. Returns true if changed. */
  releaseManual(): boolean {
    return this.setManual(false);
  }

  /** Commit a value and send it to the device (node-actuation.ts). Resolves true when the device took it. */
  notify(value: any, source: IngestionSource = "system", meta: EventMeta = {}): Promise<boolean> {
    return sendToDevice(this, value, source, meta);
  }

  /** Automations may drive the node: no manual lock, and now is inside its operational ranges. */
  canAutoTrigger(): boolean {
    return !this.manual && withinOperationalRanges(this.operationalRanges);
  }

  // ── Sensor behaviours (ported from Sensor) ─────────────────────────────────

  /** A sensor node reported a reading. */
  report(value: any, source: IngestionSource = "device") {
    reportReading(this, Node, value, source);
  }

  /**
   * Heartbeat reconvergence. The sensor declare carries the device's current value
   * (its latched state), so a missed `/sensor-update` edge — a dropped POST, or the
   * hub restarting while the sensor was already active — heals within one heartbeat
   * instead of persisting until the next physical edge. Re-applies the value through
   * the normal `report` path ONLY when it differs from what we hold, so a periodic
   * re-report is a no-op when already in sync (no redundant WS emit).
   *
   * Scoped to single-channel BOOLEAN sensors (presence/motion). A boolean has a
   * clean "in sync vs flipped" comparison, so a steady heartbeat is genuinely
   * silent. Value sensors (temp/humidity) are deliberately excluded — every
   * changed reading would differ and emit, which is the opposite of the "only on
   * a missed edge" intent; those report through `/sensor-update` as before.
   */
  reconcile(value: any, source: IngestionSource = "device") {
    const channel = booleanSensorChannel(this);
    if (!channel) return;
    const incoming = value === 1 || value === true;
    if (this.getChannel(channel.key) !== incoming) {
      this.report(value, source);
    }
  }

  /** Adopt the ± and calibration state a sensor node sends with a climate reading
   * (`acc`, `cal` on /sensor-update). Absent fields leave what we have. */
  setClimateCal(acc: unknown, cal: unknown) {
    adoptClimateCal(this, acc, cal);
  }

  /** The climate ± / calibration fields for client payloads (empty for other sensors). */
  climateCalFields() {
    return climateCalFields(this);
  }

  // ── Persistence / serialization ────────────────────────────────────────────

  mergeDBData() {
    const stored = Node.loadRecord(this.id);
    if (stored) {
      Object.keys(stored).forEach((key) => {
        // `channels` is code-owned (channelSchema) unless the device self-declared
        // its own schema (channelAware). Restoring the persisted copy would pin the
        // node to the schema from whenever it was last saved — a schema added in a
        // hub upgrade (e.g. the satellite's battery channel) would never appear.
        if (key === "channels" && !stored.channelAware) return;
        if (this[key] !== null && stored[key] !== null) this[key] = stored[key];
      });
    }
  }

  /** device-update payload for the dashboard. */
  toClientData() {
    return clientData(this);
  }

  /** The node as the ingestion seam reads a device. */
  asDeviceLike() {
    return { id: this.id, value: this.value, zone: this.zone, unit: this.unit, deviceCategory: this.category };
  }

  /** The node as the ingestion seam reads a sensor. */
  asSensorLike() {
    return { id: this.id, value: this.value, zone: this.zone, unit: this.unit, sensorType: this.category };
  }
}
