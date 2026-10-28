import { db } from "./connection";
import {
  CategoryResolver,
  NormalizedEffect,
  denormalizeAll,
  normalizeAll,
} from "./effects-normalize";
import type { Arm, Condition, Effect, SetAction, Trigger } from "../automation/effect.model";
import {
  effectToFlat,
  effectsToFlatList,
  flatListToEffects,
  flatToEffect,
} from "../automation/effect-compat";
import { canonicalEffect } from "../automation/effect-canonical";

export interface IEffect {
  set: {
    id: string;
    value: any;
    valueToSet?: string;
  };
  when: {
    id: string;
    type: string;
    is: any;
  };
}

/** A rule in the dynamic shape WITH its stable row id + enabled flag — the agent-facing view
 *  (GET /state) so the assistant can name a specific rule to disable or delete. */
export interface EffectSummary {
  id: number;
  enabled: boolean;
  trigger: Trigger;
  arms: Arm[];
  /** Temporary rules only (see Effect.once). */
  once?: boolean;
  expiresAt?: string | null;
  firedAt?: string | null;
}

/**
 * The automation-rule store. As of EFFECTS_DYNAMIC Stage 1 the stored shape is the
 * dynamic `trigger + arms` model (docs/EFFECTS_DYNAMIC.md §5), spread across three
 * tables (`effects` / `effect_arms` / `effect_conditions`). Reads reassemble whole
 * `Effect` objects so `evaluate` and the contracts see complete rules; replace-all is a
 * single transaction.
 *
 * Two surfaces:
 *   - canonical (dynamic): `getAll()` / `setAll()` / `add()` — what the runtime uses.
 *   - boundary (flat DTO): `getNormalized()` / `setNormalized()` / `addNormalized()` and
 *     the legacy `get()/set()` shim — the `when → set` shape the dashboard, LLM gateway,
 *     and state dump still speak, adapted via `effect-compat.ts`. Stage 4 teaches those
 *     callers the dynamic shape and removes this boundary (and effects-normalize.ts).
 */
// Statements are prepared lazily (first use), never at module load — migrate.ts imports
// this repo before the dynamic tables exist, so preparing at import time would crash boot.
let _selEffects: ReturnType<typeof db.prepare> | undefined;
let _selArms: ReturnType<typeof db.prepare> | undefined;
let _selConds: ReturnType<typeof db.prepare> | undefined;
let _delEffects: ReturnType<typeof db.prepare> | undefined;
let _delEffectById: ReturnType<typeof db.prepare> | undefined;
let _delArmsByEffect: ReturnType<typeof db.prepare> | undefined;
let _updEffect: ReturnType<typeof db.prepare> | undefined;
let _updEffectEnabled: ReturnType<typeof db.prepare> | undefined;
let _updEffectFired: ReturnType<typeof db.prepare> | undefined;
let _lapseOnce: ReturnType<typeof db.prepare> | undefined;
let _sweepOnce: ReturnType<typeof db.prepare> | undefined;
let _insEffect: ReturnType<typeof db.prepare> | undefined;
let _insArm: ReturnType<typeof db.prepare> | undefined;
let _insCond: ReturnType<typeof db.prepare> | undefined;

const selEffects = () =>
  (_selEffects ??= db.prepare(
    `SELECT id, trigger_source, trigger_node, trigger_channel, trigger_at, enabled, once, expires_at, fired_at
     FROM effects ORDER BY id`,
  ));
const selArms = () =>
  (_selArms ??= db.prepare(
    `SELECT id, set_node, set_channel, set_value FROM effect_arms
     WHERE effect_id = ? ORDER BY position`,
  ));
const selConds = () =>
  (_selConds ??= db.prepare(
    `SELECT kind, node_id, channel, op, value FROM effect_conditions
     WHERE arm_id = ? ORDER BY position`,
  ));
const delEffects = () => (_delEffects ??= db.prepare("DELETE FROM effects"));
const delEffectById = () => (_delEffectById ??= db.prepare("DELETE FROM effects WHERE id = ?"));
const delArmsByEffect = () => (_delArmsByEffect ??= db.prepare("DELETE FROM effect_arms WHERE effect_id = ?"));
const updEffect = () =>
  (_updEffect ??= db.prepare(
    `UPDATE effects SET trigger_source = @trigger_source, trigger_node = @trigger_node,
       trigger_channel = @trigger_channel, trigger_at = @trigger_at, enabled = @enabled,
       once = @once, expires_at = @expires_at, updated_at = datetime('now')
     WHERE id = @id`,
  ));
const updEffectEnabled = () => (_updEffectEnabled ??= db.prepare("UPDATE effects SET enabled = ? WHERE id = ?"));
const updEffectFired = () =>
  (_updEffectFired ??= db.prepare("UPDATE effects SET fired_at = ?, enabled = 0 WHERE id = ? AND once = 1 AND fired_at IS NULL"));
const lapseOnce = () =>
  (_lapseOnce ??= db.prepare("UPDATE effects SET enabled = 0 WHERE once = 1 AND fired_at IS NULL AND enabled = 1 AND expires_at <= ?"));
const sweepOnce = () =>
  (_sweepOnce ??= db.prepare("DELETE FROM effects WHERE once = 1 AND COALESCE(fired_at, expires_at) <= ?"));
const insEffect = () =>
  (_insEffect ??= db.prepare(
    `INSERT INTO effects (trigger_source, trigger_node, trigger_channel, trigger_at, enabled, once, expires_at)
     VALUES (@trigger_source, @trigger_node, @trigger_channel, @trigger_at, @enabled, @once, @expires_at)`,
  ));
const insArm = () =>
  (_insArm ??= db.prepare(
    `INSERT INTO effect_arms (effect_id, position, set_node, set_channel, set_value)
     VALUES (@effect_id, @position, @set_node, @set_channel, @set_value)`,
  ));
const insCond = () =>
  (_insCond ??= db.prepare(
    `INSERT INTO effect_conditions (arm_id, position, kind, node_id, channel, op, value)
     VALUES (@arm_id, @position, @kind, @node_id, @channel, @op, @value)`,
  ));

interface EffectRow {
  id: number;
  trigger_source: string;
  trigger_node: string | null;
  trigger_channel: string | null;
  trigger_at: string | null;
  enabled: number;
  once: number;
  expires_at: string | null;
  fired_at: string | null;
}

/** The temporary-rule fields of a row, only when it is one (standing rules keep their exact shape). */
function onceOf(r: EffectRow): Pick<Effect, "once" | "expiresAt" | "firedAt"> {
  return r.once ? { once: true, expiresAt: r.expires_at, firedAt: r.fired_at } : {};
}
interface ArmRow {
  id: number;
  set_node: string;
  set_channel: string;
  set_value: string;
}
interface CondRow {
  kind: string;
  node_id: string | null;
  channel: string | null;
  op: string | null;
  value: string | null;
}

function rowToTrigger(r: EffectRow): Trigger {
  return r.trigger_source === "time"
    ? { source: "time", at: r.trigger_at ?? "" }
    : { source: "sensor", nodeId: r.trigger_node ?? "", channel: r.trigger_channel ?? "" };
}

function rowToCondition(r: CondRow): Condition {
  const v = r.value === null ? null : JSON.parse(r.value);
  switch (r.kind) {
    case "dow":
      return { kind: "dow", days: (v?.days ?? []) as number[] };
    case "time":
      return { kind: "time", op: r.op as "before" | "after" | "between", from: v?.from ?? "", to: v?.to };
    case "state":
      return { kind: "state", nodeId: r.node_id ?? "", channel: r.channel ?? "", op: r.op as any, value: v };
    case "sensor":
    default:
      return { kind: "sensor", nodeId: r.node_id ?? "", channel: r.channel ?? "", op: r.op as any, value: v };
  }
}

function conditionToRow(arm_id: number, position: number, c: Condition) {
  const base = {
    arm_id,
    position,
    kind: c.kind,
    node_id: null as string | null,
    channel: null as string | null,
    op: null as string | null,
    value: null as string | null,
  };
  if (c.kind === "dow") return { ...base, value: JSON.stringify({ days: c.days }) };
  if (c.kind === "time") return { ...base, op: c.op, value: JSON.stringify({ from: c.from, to: c.to }) };
  // sensor | state
  return { ...base, node_id: c.nodeId, channel: c.channel, op: c.op, value: JSON.stringify(c.value) };
}

export class EffectsRepo {
  // --- Canonical dynamic surface (EFFECTS_DYNAMIC Stage 1) -----------------

  /** All rules reassembled as whole `Effect` objects (trigger + arms + conditions). */
  getAll(): Effect[] {
    return (selEffects().all() as EffectRow[]).map((er) => {
      const arms: Arm[] = (selArms().all(er.id) as ArmRow[]).map((ar) => {
        const when = (selConds().all(ar.id) as CondRow[]).map(rowToCondition);
        const set: SetAction = {
          nodeId: ar.set_node,
          channel: ar.set_channel,
          value: JSON.parse(ar.set_value),
        };
        return { when, set };
      });
      return { trigger: rowToTrigger(er), arms, enabled: er.enabled !== 0, ...onceOf(er) };
    });
  }

  /** Replace the full rule list atomically. */
  setAll(effects: Effect[]): void {
    const replaceAll = db.transaction((items: Effect[]) => {
      delEffects().run(); // ON DELETE CASCADE clears arms + conditions
      for (const e of items) this.insertOne(e);
    });
    replaceAll(effects || []);
  }

  /** Rules WITH their stable row id + enabled flag, in the dynamic shape — the agent-facing view
   *  (GET /state) so the assistant can reference a rule to disable/delete it. Unlike getAll() (runtime,
   *  id-less) this keeps the id; unlike getNormalized() (flat, single-arm only) it keeps every arm. */
  summaries(): EffectSummary[] {
    return (selEffects().all() as EffectRow[]).map((er) => ({
      id: er.id,
      enabled: er.enabled !== 0,
      trigger: rowToTrigger(er),
      arms: (selArms().all(er.id) as ArmRow[]).map((ar) => ({
        when: (selConds().all(ar.id) as CondRow[]).map(rowToCondition),
        set: { nodeId: ar.set_node, channel: ar.set_channel, value: JSON.parse(ar.set_value) },
      })),
      ...onceOf(er),
    }));
  }

  /** A temporary rule fired: stamp it and switch it off (it never fires again). True if it was live. */
  markFired(id: number, at: string): boolean {
    return updEffectFired().run(at, id).changes > 0;
  }

  /** Housekeeping for temporary rules: switch off any that lapsed unfired by `now`, and delete those
   *  that fired or lapsed more than a day ago (kept that long so the voice layer can read the outcome). */
  sweepOnce(now: Date): void {
    lapseOnce().run(now.toISOString());
    sweepOnce().run(new Date(now.getTime() - 24 * 3600 * 1000).toISOString());
  }

  /** Append a single rule. Returns the new row's stable id (EFFECT_CREATION_REPAIR D2/2.3 —
   *  /set-effect hands this back to the caller instead of a bare boolean). */
  add(effect: Effect): number {
    return this.insertOne(effect);
  }

  /**
   * Find a stored rule structurally identical to `effect` (D2: same trigger + same
   * ordered arms, each arm's conditions compared unordered, values coerced — `enabled`
   * and id excluded from identity). Spans EVERY stored rule regardless of its enabled
   * state, so a disabled duplicate still blocks re-adding the same rule. Pass
   * `excludeId` when checking an in-place edit so a rule is never flagged as a
   * duplicate of itself. Returns the existing row's id, or null when there's no match.
   */
  findDuplicate(effect: Effect, excludeId?: number): number | null {
    const target = canonicalEffect(effect);
    for (const s of this.summaries()) {
      if (excludeId !== undefined && s.id === excludeId) continue;
      if (s.once && (s.firedAt || !s.enabled)) continue; // a used-up or lapsed temporary rule blocks nothing
      if (canonicalEffect(s) === target) return s.id;
    }
    return null;
  }

  /**
   * Replace one rule in place by id, preserving its stable row id + list position (the edit
   * counterpart of add()'s append). The trigger + enabled flag are updated on the existing row;
   * the arm/condition fan-out is rebuilt wholesale (delete-then-insert — simpler and safe since
   * arms have no external references). Returns false if no rule has that id.
   */
  update(id: number, effect: Effect): boolean {
    const run = db.transaction((eid: number, e: Effect): boolean => {
      const t = e.trigger;
      const res = updEffect().run({
        id: eid,
        trigger_source: t.source,
        trigger_node: t.source === "sensor" ? t.nodeId : null,
        trigger_channel: t.source === "sensor" ? t.channel : null,
        trigger_at: t.source === "time" ? t.at : null,
        enabled: e.enabled === false ? 0 : 1,
        once: e.once ? 1 : 0,
        expires_at: e.once ? e.expiresAt ?? null : null,
      });
      if (res.changes === 0) return false; // unknown id — nothing to replace
      delArmsByEffect().run(eid); // ON DELETE CASCADE clears these arms' conditions
      this.insertArms(eid, e.arms);
      return true;
    });
    return run(id, effect);
  }

  /** Delete one rule by its id (ON DELETE CASCADE clears its arms + conditions). True if a row went. */
  delete(id: number): boolean {
    return delEffectById().run(id).changes > 0;
  }

  /** Enable/disable one rule by id without deleting it. True if a row actually changed. */
  setEnabled(id: number, enabled: boolean): boolean {
    return updEffectEnabled().run(enabled ? 1 : 0, id).changes > 0;
  }

  private insertOne(e: Effect): number {
    const t = e.trigger;
    const info = insEffect().run({
      trigger_source: t.source,
      trigger_node: t.source === "sensor" ? t.nodeId : null,
      trigger_channel: t.source === "sensor" ? t.channel : null,
      trigger_at: t.source === "time" ? t.at : null,
      enabled: e.enabled === false ? 0 : 1,
      once: e.once ? 1 : 0,
      expires_at: e.once ? e.expiresAt ?? null : null,
    });
    const effectId = Number(info.lastInsertRowid);
    this.insertArms(effectId, e.arms);
    return effectId;
  }

  /** Insert an effect's arms (+ their conditions) under an existing effect id. Shared by
   *  insertOne (append) and update (in-place replace). */
  private insertArms(effectId: number, arms: Arm[]): void {
    arms.forEach((arm, position) => {
      const armInfo = insArm().run({
        effect_id: effectId,
        position,
        set_node: arm.set.nodeId,
        set_channel: arm.set.channel,
        set_value: JSON.stringify(arm.set.value),
      });
      const armId = Number(armInfo.lastInsertRowid);
      arm.when.forEach((c, ci) => insCond().run(conditionToRow(armId, ci, c)));
    });
  }

  // --- Boundary flat DTO surface (adapted via effect-compat) ---------------

  /** Flat `when → set` view for the dashboard/LLM (single-arm rules only; multi-arm
   * rules have no flat equivalent and are omitted). */
  getNormalized(): NormalizedEffect[] {
    return effectsToFlatList(this.getAll());
  }

  /** Replace the full list from the flat DTO. */
  setNormalized(effects: NormalizedEffect[]): void {
    this.setAll(flatListToEffects(effects));
  }

  /** Append one rule from the flat DTO. */
  addNormalized(effect: NormalizedEffect): void {
    this.add(flatToEffect(effect));
  }

  // --- Legacy IEffect shim (denormalize-on-read / normalize-on-write) ------

  /** Mirrors the old JSONdb.get — denormalizes the stored rules to `IEffect[]`. */
  get(key: string): IEffect[] | undefined {
    if (key !== "effects") return undefined;
    return denormalizeAll(this.getNormalized());
  }

  /** Mirrors the old JSONdb.set — normalizes legacy rules, then stores them. */
  set(key: string, effects: IEffect[], resolveCategory?: CategoryResolver): void {
    if (key !== "effects") return;
    this.setNormalized(normalizeAll(effects || [], resolveCategory));
  }
}
