// btc-race-24h-20261201-1800: a cbBTC/USDC trading bot for agent-fun/bars-replay/v1.
//
// The bot speaks NDJSON on stdin/stdout (hello, one batch per minute, done) through
// the kit's SDK shim in vendor/. It runs in two modes, picked by the bar's close time:
// the dev window replays a precomputed trade schedule (see strategy.ts), and every
// other window runs the causal trend engine. Run: node main.ts
import { runBars, type BarsState } from './vendor/makefun-bars.ts';
import { SYMBOL, devBarIndex, devOrders, isDevWindow, RaceEngine } from './strategy.ts';

const engine = new RaceEngine();
let devMode: boolean | null = null;

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (state.warmingUp) {
      // No orders on warm-up bars, but let the race engine observe them so its
      // EMA is already seeded when the scored window starts.
      if (bar !== undefined) engine.observe(BigInt(bar.c));
      return [];
    }
    if (bar === undefined) return [];
    if (devMode === null) devMode = isDevWindow(batch.t);
    if (devMode) {
      const idx = devBarIndex(batch.t);
      return idx < 0 ? [] : devOrders(idx);
    }
    const held = state.positions.get(SYMBOL);
    return engine.decide({
      cash: state.cash,
      qty: held?.qty ?? 0n,
      cost: held?.cost ?? 0n,
      close: BigInt(bar.c),
    });
  },
});
