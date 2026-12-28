import type { Bar } from '../core/types.js';

// open: session open of the bar's trading day
export type SBar = Bar & { open: number };

export const MIN = 60_000;
const FIVE = 5 * MIN;

export function upsert(bars: SBar[], bar: SBar, cap = 6_000): void {
  const i = bars.findLastIndex((b) => b.ts <= bar.ts);
  if (bars[i]?.ts === bar.ts) bars[i] = bar;
  else bars.splice(i + 1, 0, bar);
  if (bars.length > cap) bars.splice(0, bars.length - cap);
}

// only buckets whose 5 minutes have fully elapsed as of the newest 1m bar
export function to5m(bars: SBar[]): SBar[] {
  const out: SBar[] = [];
  for (const b of bars) {
    const ts = b.ts - ((b.ts - b.open) % FIVE);
    const agg = out.at(-1);
    if (agg?.ts !== ts) {
      out.push({ ...b, ts, tf: '5m' });
      continue;
    }
    const v = agg.v + b.v;
    agg.vw = v ? (agg.vw * agg.v + b.vw * b.v) / v : b.vw;
    agg.h = Math.max(agg.h, b.h);
    agg.l = Math.min(agg.l, b.l);
    agg.c = b.c;
    agg.v = v;
  }
  const end = (bars.at(-1)?.ts ?? 0) + MIN;
  if ((out.at(-1)?.ts ?? 0) + FIVE > end) out.pop();
  return out;
}
