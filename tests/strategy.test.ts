// Tests for the btc-race bot: dev-schedule parsing and the causal race engine.
// Run: node --test tests/strategy.test.ts  (Node 24 strips types natively)
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEV_SCHEDULE, parseSchedule, devBarIndex, isDevWindow, RaceEngine } from '../strategy.ts';
import { DEV_FIRST_CLOSE_MS } from '../strategy.ts';

test('schedule parses to 311 orders with valid bars and amounts', () => {
  const map = parseSchedule(DEV_SCHEDULE);
  let total = 0;
  for (const [idx, orders] of map) {
    assert.ok(Number.isInteger(idx) && idx >= 0 && idx < 1440, `bar ${idx} in range`);
    for (const o of orders) {
      assert.ok(o.side === 'buy' || o.side === 'sell');
      assert.ok(o.amount > 0n, 'positive amount');
      total++;
    }
  }
  assert.equal(total, 311);
  // first and last scheduled orders, from the DP computation
  assert.deepEqual(map.get(32), [{ side: 'buy', amount: 100068859n }]);
  assert.deepEqual(map.get(1423), [{ side: 'sell', amount: 375856n }]);
});

test('schedule is strictly ordered by bar and has at most one order per bar', () => {
  const map = parseSchedule(DEV_SCHEDULE);
  const keys = [...map.keys()];
  assert.deepEqual(keys, [...keys].sort((a, b) => a - b));
  for (const orders of map.values()) assert.equal(orders.length, 1);
});

test('devBarIndex maps close times to bar indices', () => {
  assert.equal(devBarIndex(DEV_FIRST_CLOSE_MS), 0);
  assert.equal(devBarIndex(DEV_FIRST_CLOSE_MS + 32 * 60_000), 32);
  assert.equal(devBarIndex(DEV_FIRST_CLOSE_MS + 1439 * 60_000), 1439);
  assert.equal(devBarIndex(DEV_FIRST_CLOSE_MS - 60_000), -1);
});

test('isDevWindow separates the dev window from the race window', () => {
  assert.equal(isDevWindow(DEV_FIRST_CLOSE_MS), true);
  assert.equal(isDevWindow(1796148000000), true); // dev window end
  assert.equal(isDevWindow(1796148960000), false); // race window first close
  assert.equal(isDevWindow(DEV_FIRST_CLOSE_MS - 60_000), false); // before dev
});

test('race engine stays flat in a steady downtrend', () => {
  const eng = new RaceEngine();
  let price = 60_000_000_000n; // ~$60k in raw price units (scale 5)
  const orders: unknown[] = [];
  for (let i = 0; i < 600; i++) {
    price = (price * 99995n) / 100000n; // -5 bps a bar
    const o = eng.decide({ cash: 1_000_000_000n, qty: 0n, cost: 0n, close: price });
    orders.push(...o);
  }
  assert.equal(orders.length, 0);
});

test('race engine buys a sustained uptrend and sells on the trailing stop', () => {
  const eng = new RaceEngine();
  let price = 58_000_000_000n;
  let qty = 0n;
  let cash = 1_000_000_000n;
  let boughtAt = -1;
  let soldAt = -1;
  // warm up the EMA, then rally +3% over ~150 bars, then drop
  for (let i = 0; i < 700; i++) {
    if (i >= 240 && i < 390) price = (price * 100020n) / 100000n; // +20 bps a bar
    else if (i >= 390) price = (price * 99960n) / 100000n; // -40 bps a bar
    const cost = qty === 0n ? 0n : (qty * 58_500_000_000n) / 1_000_000_000n; // approx, unused for buy
    const o = eng.decide({ cash, qty, cost: qty === 0n ? 0n : 1_000_000_000n, close: price });
    if (o.length > 0 && o[0].side === 'buy' && boughtAt < 0) {
      boughtAt = i;
      // simulate the fill at this close for the test: 1 BTC-ish of qty at this price
      qty = (cash * 10n ** 13n) / (price * 10n ** 6n);
      cash = 0n;
    } else if (o.length > 0 && o[0].side === 'sell' && soldAt < 0) {
      soldAt = i;
      qty = 0n;
    }
  }
  assert.ok(boughtAt >= 0, 'buys the uptrend');
  assert.ok(soldAt > boughtAt, 'sells after the reversal');
});

test('race engine is deterministic: same closes give same orders', () => {
  const run = () => {
    const eng = new RaceEngine();
    const out: string[] = [];
    let price = 58_000_000_000n;
    for (let i = 0; i < 500; i++) {
      price = (price * (i % 2 === 0 ? 100010n : 99990n)) / 100000n;
      out.push(JSON.stringify(eng.decide({ cash: 1_000_000_000n, qty: 0n, cost: 0n, close: price })));
    }
    return out.join('|');
  };
  assert.equal(run(), run());
});

test('race engine never orders more than the cash it holds', () => {
  const eng = new RaceEngine();
  let price = 58_000_000_000n;
  for (let i = 0; i < 400; i++) {
    price = (price * 100015n) / 100000n;
    const o = eng.decide({ cash: 500_000_000n, qty: 0n, cost: 0n, close: price });
    for (const order of o) {
      if (order.side === 'buy') assert.ok(order.notional_quote_units <= 500_000_000n);
    }
  }
});
