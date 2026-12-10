/**
 * The Places adapter's two spend bounds (see the SPEND BOUNDS note in places.handler.ts): an in-memory
 * per-UTC-day burst counter and a persisted per-UTC-month fuse. Every network hop asks `spendHop()` first.
 */
import { EVENT_TYPES, log } from '../logger';
import { DAILY_BUDGET, MONTHLY_BUDGET } from './places.config';

// ── Daily call budget (P-H) ─────────────────────────────────────────────────────────────────
let budgetDay = '';
let budgetCount = 0;

function utcDayKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10); // "YYYY-MM-DD", UTC
}

function rollBudgetDay(): void {
  const today = utcDayKey();
  if (today !== budgetDay) {
    budgetDay = today;
    budgetCount = 0;
  }
}

function isBudgetExhausted(): boolean {
  rollBudgetDay();
  return budgetCount >= DAILY_BUDGET;
}

/** Charge one network hop against today's budget. Called right before each real fetch — both a
 *  text-search and a details call each cost one, so a full cold-start resolve spends 2. */
function chargeCall(): void {
  rollBudgetDay();
  budgetCount++;
}

// ── Monthly budget fuse (P-K) ───────────────────────────────────────────────────────────────
/** Persisted shape of the monthly counter — `{month:"YYYY-MM", count}`, UTC. The ONLY state
 *  this module keeps durable across restarts (everything else — both caches, the daily counter
 *  above — is deliberately in-memory/lazy; see the OWNERSHIP header note). */
export interface MonthlyBudgetState {
  month: string;
  count: number;
}

const MONTHLY_BUDGET_KV_KEY = 'placesMonthlyBudget';

/**
 * Lazily-constructed singleton reached via a `require("../db/config.repo")` DEFERRED to the
 * first actual charge — never a top-level import of `../db/config.repo` itself, and especially
 * never of the `../db` barrel (`../db/index.ts` also top-level-imports `./migrate`, which would
 * drag migrate/effects/logger into every `jest.isolateModules()` registry this handler's specs
 * spin up — reviewer MINOR-3). Mirrors `src/briefing/driver.ts`'s `configRepo`/`LATCH_KEY`
 * briefingLatch pattern (a dedicated `kv_config` key holding one JSON blob) and
 * `src/briefing/assemble.ts`'s `weather()` fetcher (the existing precedent for a lazy
 * in-function `require` of a sibling module) — but memoized after the first construction, since
 * "at first charge" is a ONE-TIME event, not a per-call one.
 */
let configRepo: { get(key: string): any; set(key: string, value: any): void } | null = null;
function lazyConfigRepo() {
  if (!configRepo) {
    const { ConfigRepo } = require('../db/config.repo');
    configRepo = new ConfigRepo();
  }
  return configRepo;
}

/**
 * Monomorphic injection point for the monthly counter's persistence, mirroring `placesFetch`'s
 * convention — specs reassign `.get`/`.set` to an in-memory fake so NO case in this module's
 * suite ever touches a real DB. Production's default implementation routes through the lazy
 * `ConfigRepo` singleton above.
 */
export const placesKv = {
  get: (): MonthlyBudgetState | undefined => lazyConfigRepo().get(MONTHLY_BUDGET_KV_KEY),
  set: (value: MonthlyBudgetState): void => lazyConfigRepo().set(MONTHLY_BUDGET_KV_KEY, value),
};

function utcMonthKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 7); // "YYYY-MM", UTC
}

/**
 * Check-and-charge the persistent monthly budget as ONE atomic step (no `await` runs between
 * the read and the write, so nothing else in this single-threaded process can interleave):
 * reads the current count — a stored month different from `utcMonthKey()` (including "never
 * charged before", i.e. `undefined`) is treated as a fresh month, count 0 — and if still under
 * `MONTHLY_BUDGET`, increments and persists before returning `true`. Returns `false` — the
 * caller MUST treat this as "no call" — when the budget is already at/over the cap, OR when
 * EITHER the read OR the write throws (fail-CLOSED for billing, P-K: an unreadable/unwritable
 * counter must never be interpreted as "budget available"; CF16 already makes the resulting
 * dark/plain-default behavior safe).
 */
function chargeMonthlyBudget(): boolean {
  const month = utcMonthKey();
  let state: MonthlyBudgetState | undefined;
  try {
    state = placesKv.get();
  } catch (err) {
    log(EVENT_TYPES.error, [`places: monthly budget read failed, fail-closed: ${err}`]);
    return false;
  }
  const count = state && state.month === month ? state.count : 0;
  if (count >= MONTHLY_BUDGET) return false;
  try {
    placesKv.set({ month, count: count + 1 });
  } catch (err) {
    log(EVENT_TYPES.error, [`places: monthly budget write failed, fail-closed: ${err}`]);
    return false;
  }
  return true;
}

/**
 * Asks for one network hop: true when both budgets allow it, and then it is charged to both. Checked, and
 * charged, for EVERY hop (a full cold-start resolve spends 2). The daily guard comes first, then the
 * monthly fuse (P-K); either one exhausted, or a monthly-counter persistence failure, is "no call".
 */
export function spendHop(): boolean {
  if (isBudgetExhausted()) return false;
  if (!chargeMonthlyBudget()) return false;
  chargeCall();
  return true;
}
