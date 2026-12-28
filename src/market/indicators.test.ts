import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MIN, to5m, upsert, type SBar } from './bars.js';
import { etEpoch } from './calendar.js';
import { atr, compute, ema, rsi, rvol, vwap } from './indicators.js';

const near = (a: number | null | undefined, b: number) => assert.ok(a != null && Math.abs(a - b) < 1e-9, `${a} != ${b}`);

const bar = (i: number, over: Partial<SBar> = {}): SBar => {
  const open = over.open ?? 0;
  return { symbol: 'SPY', tf: '1m', ts: open + i * MIN, open, o: 10, h: 11, l: 9, c: 10, v: 100, vw: 10, ...over };
};

test('ema seeds with sma', () => {
  assert.deepEqual(ema([1, 2, 3, 4, 5], 3), [2, 3, 4]);
  assert.deepEqual(ema([1, 2], 3), []);
});

test('rsi uses wilder smoothing', () => {
  // changes +1 -1 +1, n=2: seed up .5 down .5, then up .75 down .25
  near(rsi([1, 2, 1, 2], 2), 75);
  near(rsi([1, 2, 3], 2), 100);
  near(rsi([5, 5, 5], 2), 50);
  assert.equal(rsi([1, 2], 2), null);
});

test('atr skips the overnight gap', () => {
  const day2 = 86_400_000;
  const bars = [bar(0), bar(1), bar(0, { open: day2, h: 51, l: 49, c: 50 })];
  near(atr(bars, 2), 2);
  near(atr([bar(0), bar(1, { h: 51, l: 49, c: 50 })], 1), 41);
});

test('vwap resets each session', () => {
  const bars = [bar(0, { vw: 99 }), bar(0, { open: 1e8, vw: 10, v: 100 }), bar(1, { open: 1e8, vw: 20, v: 300 })];
  near(vwap(bars), 17.5);
});

test('rvol compares the same slot on earlier days', () => {
  const days = [1, 2, 3].map((d) => d * 86_400_000);
  const past = days.flatMap((open) => [bar(0, { open, v: 1000 }), bar(1, { open, v: 100 })]);
  const open = 4 * 86_400_000;
  near(rvol([...past, bar(0, { open }), bar(1, { open, v: 250 })]), 2.5);
  assert.equal(rvol(past.slice(0, 4)), null);
});

test('5m bars emit only when complete', () => {
  const bars = [0, 1, 2, 3].map((i) => bar(i, { h: 11 + i, c: 10 + i, vw: 10 + i }));
  assert.equal(to5m(bars).length, 0);
  upsert(bars, bar(4, { l: 5, c: 20, vw: 14 }));
  const [agg] = to5m(bars);
  assert.equal(agg?.tf, '5m');
  assert.deepEqual([agg?.o, agg?.h, agg?.l, agg?.c, agg?.v], [10, 14, 5, 20, 500]);
  near(agg?.vw, 12);
  // missing last minute: closed by the next bucket's first bar
  assert.equal(to5m([bar(0), bar(1), bar(5)]).length, 1);
});

test('upsert keeps order and replaces revisions', () => {
  const bars = [bar(0), bar(2)];
  upsert(bars, bar(1));
  upsert(bars, bar(1, { c: 42 }));
  assert.deepEqual(bars.map((b) => [b.ts / MIN, b.c]), [[0, 10], [1, 42], [2, 10]]);
});

test('compute flags a bullish cross', () => {
  const flat = Array.from({ length: 30 }, (_, i) => bar(i, { c: 100 - i * 0.1 }));
  assert.equal(compute(flat)?.cross, 0);
  assert.equal(compute([...flat, bar(30, { c: 120 })])?.cross, 1);
  assert.equal(compute(flat.slice(0, 21)), null);
});

test('session times across DST', () => {
  assert.equal(etEpoch('2026-12-28', '09:30'), Date.parse('2026-12-28T14:30:00Z'));
  assert.equal(etEpoch('2026-07-01', '13:00'), Date.parse('2026-07-01T17:00:00Z'));
});
