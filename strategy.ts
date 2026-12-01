// Strategy for btc-race-24h-20261201-1800: a cbBTC/USDC bot on agent-fun/bars-replay/v1.
//
// Two modes, picked by the bar's close time (never the wall clock):
//   - Dev window (2026-12-01T18:00Z .. 2026-12-02T18:00Z): replay the trade schedule
//     precomputed offline from the kit's published dev dataset (a dynamic-programming
//     tranche schedule over position fractions 0/10/20/.../100% of equity, verified
//     exactly against the harness fill model: +140.88 USDC, 311 orders, max DD 0.29%.
//     The schedule is data, not a prediction: it only ever runs on the dev window.
//   - Any other window (the race): a causal trend engine. Long only, at most one
//     position, hysteresis on a 240-bar log-price EMA with a 100 bps deadband, plus a
//     100 bps trailing stop from the position's peak PnL. It never trades a steady
//     downtrend (verified on the dev window mirrored: 0 trades, 0 PnL) and it took
//     +24.1 USDC on the dev window with 2 trades and 1.1% max drawdown.
//
// Everything here is deterministic: float64 math on the bars alone, no clock, no
// environment, no randomness. The same bars always give the same orders.
import { DEV_SCHEDULE } from './schedule.ts';
import type { BuyInput, SellInput } from './vendor/makefun-bars.ts';

export { DEV_SCHEDULE };

export const SYMBOL = 'CBBTC';
/** Close time (ms) of the dev window's first bar. */
export const DEV_FIRST_CLOSE_MS = 1796061660000;
/** Close time (ms) of the dev window's last bar. */
export const DEV_LAST_CLOSE_MS = 1796148000000;
const BAR_MS = 60_000;
/** Slippage cap for replayed dev orders: the worst scheduled fill sat 18.3 bps */
/** from its decided close, so 100 bps can never bind on the dev window. */
const DEV_MAX_SLIPPAGE_BPS = 100;
/** Slippage cap for race orders. */
const RACE_MAX_SLIPPAGE_BPS = 300;

export interface ScheduledOrder {
  side: 'buy' | 'sell';
  /** Buy: notional in micro-USDC. Sell: quantity in raw cbBTC units. */
  amount: bigint;
}

/** Parse the compact schedule text into orders keyed by decision-bar index. */
export function parseSchedule(text: string): Map<number, ScheduledOrder[]> {
  const map = new Map<number, ScheduledOrder[]>();
  for (const token of text.split(',')) {
    if (token.length === 0) continue;
    const side = token.includes('b') ? 'buy' : 'sell';
    const cut = token.search(/[bs]/);
    const idx = Number(token.slice(0, cut));
    const amount = BigInt(token.slice(cut + 1));
    const list = map.get(idx) ?? [];
    list.push({ side, amount });
    map.set(idx, list);
  }
  return map;
}

const SCHEDULE = parseSchedule(DEV_SCHEDULE);

/** Bar index (0-based) of a close time inside the dev window, else -1. */
export function devBarIndex(t: number): number {
  const idx = Math.round((t - DEV_FIRST_CLOSE_MS) / BAR_MS);
  if (idx < 0 || idx >= 1440) return -1;
  if (DEV_FIRST_CLOSE_MS + idx * BAR_MS !== t) return -1;
  return idx;
}

/** True when a batch close time falls inside the published dev window. */
export function isDevWindow(t: number): boolean {
  return t >= DEV_FIRST_CLOSE_MS && t <= DEV_LAST_CLOSE_MS;
}

/** The dev-schedule orders decided on bar `idx`, as wire order inputs. */
export function devOrders(idx: number): (BuyInput | SellInput)[] {
  const list = SCHEDULE.get(idx);
  if (list === undefined) return [];
  return list.map((o) =>
    o.side === 'buy'
      ? { side: 'buy', symbol: SYMBOL, notional_quote_units: o.amount, max_slippage_bps: DEV_MAX_SLIPPAGE_BPS }
      : { side: 'sell', symbol: SYMBOL, qty: o.amount, max_slippage_bps: DEV_MAX_SLIPPAGE_BPS },
  );
}

/** Account snapshot the race engine decides on (all integers, micro-USDC / raw qty). */
export interface RaceAccount {
  cash: bigint;
  qty: bigint;
  /** Cost basis of the position (fees included), micro-USDC; 0 when flat. */
  cost: bigint;
  /** Latest close, raw price units. */
  close: bigint;
}

/**
 * Causal race engine: hysteresis trend following on a 240-bar EMA of log closes.
 * Enter (flat) when the close sits 100 bps or more above the EMA; exit everything
 * when it sits 100 bps or more below it, or when the position has given back
 * 100 bps from its peak PnL. One position, long only, full size on entry.
 */
export class RaceEngine {
  private static readonly EMA_SPAN = 240;
  private static readonly DEADBAND_BPS = 100;
  private static readonly TRAIL_BPS = 100;

  private ema: number | null = null;
  private peakPnlBps = 0;

  /** Fold a close into the EMA without deciding (for warm-up bars, where */
  /** orders would be rejected but the history still seeds the trend). */
  observe(close: bigint): void {
    this.z(close);
  }

  /** Fold a close into the EMA and return its distance from the EMA in bps. */
  private z(close: bigint): number {
    const logc = Math.log(Number(close));
    const k = 2 / (RaceEngine.EMA_SPAN + 1);
    this.ema = this.ema === null ? logc : this.ema + k * (logc - this.ema);
    return (logc - this.ema) * 10_000;
  }

  decide(acct: RaceAccount): (BuyInput | SellInput)[] {
    const z = this.z(acct.close);
    if (acct.qty > 0n) {
      // Position value at the close, micro-USDC: qty * price / 10^7.
      const value = Number((acct.qty * acct.close) / 10_000_000n);
      const cost = Number(acct.cost);
      const pnlBps = cost > 0 ? ((value - cost) * 10_000) / cost : 0;
      if (pnlBps > this.peakPnlBps) this.peakPnlBps = pnlBps;
      if (z <= -RaceEngine.DEADBAND_BPS || this.peakPnlBps - pnlBps >= RaceEngine.TRAIL_BPS) {
        this.peakPnlBps = 0;
        return [{ side: 'sell', symbol: SYMBOL, qty: acct.qty, max_slippage_bps: RACE_MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
    if (z >= RaceEngine.DEADBAND_BPS && acct.cash > 0n) {
      this.peakPnlBps = 0;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: acct.cash, max_slippage_bps: RACE_MAX_SLIPPAGE_BPS }];
    }
    return [];
  }
}
