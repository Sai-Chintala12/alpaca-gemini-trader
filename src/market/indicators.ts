import type { Indicators } from '../core/types.js';
import type { SBar } from './bars.js';

const SPIKE = 2;
const RVOL_DAYS = 10;
const RVOL_MIN_DAYS = 3;

// SMA seed; out[0] lines up with xs[n - 1]
export function ema(xs: number[], n: number): number[] {
  if (xs.length < n) return [];
  const k = 2 / (n + 1);
  let prev = xs.slice(0, n).reduce((a, x) => a + x, 0) / n;
  const out = [prev];
  for (const x of xs.slice(n)) out.push((prev += k * (x - prev)));
  return out;
}

// Wilder smoothing: avg = (avg * (n - 1) + x) / n, seeded with the SMA
function wilder(xs: number[], n: number): number | null {
  if (xs.length < n) return null;
  const seed = xs.slice(0, n).reduce((a, x) => a + x, 0) / n;
  return xs.slice(n).reduce((avg, x) => (avg * (n - 1) + x) / n, seed);
}

export function rsi(closes: number[], n = 14): number | null {
  const d = closes.slice(1).map((c, i) => c - (closes[i] as number));
  const up = wilder(d.map((x) => Math.max(x, 0)), n);
  const down = wilder(d.map((x) => Math.max(-x, 0)), n);
  if (up === null || down === null) return null;
  if (down === 0) return up === 0 ? 50 : 100;
  return 100 - 100 / (1 + up / down);
}

export function atr(bars: SBar[], n = 14): number | null {
  const tr = bars.slice(1).map((b, i) => {
    const prev = bars[i] as SBar;
    // the overnight gap would inflate stops for the first 14 bars of the day
    if (prev.open !== b.open) return b.h - b.l;
    return Math.max(b.h - b.l, Math.abs(b.h - prev.c), Math.abs(b.l - prev.c));
  });
  return wilder(tr, n);
}

export function vwap(bars: SBar[]): number | null {
  const open = bars.at(-1)?.open;
  let pv = 0;
  let v = 0;
  for (let i = bars.length - 1; i >= 0 && bars[i]?.open === open; i--) {
    const b = bars[i] as SBar;
    pv += b.vw * b.v;
    v += b.v;
  }
  return v ? pv / v : null;
}

// against the same time-of-day slot on earlier days, since intraday volume is U-shaped
export function rvol(bars: SBar[]): number | null {
  const cur = bars.at(-1);
  if (!cur) return null;
  const slot = cur.ts - cur.open;
  const past = bars.filter((b) => b.open !== cur.open && b.ts - b.open === slot).slice(-RVOL_DAYS);
  if (past.length < RVOL_MIN_DAYS) return null;
  const avg = past.reduce((a, b) => a + b.v, 0) / past.length;
  return avg ? cur.v / avg : null;
}

export function compute(bars: SBar[]): Indicators | null {
  const cur = bars.at(-1);
  const closes = bars.map((b) => b.c);
  const fast = ema(closes, 9);
  const slow = ema(closes, 21);
  const [f0, f1] = fast.slice(-2);
  const [s0, s1] = slow.slice(-2);
  const r = rsi(closes);
  const a = atr(bars);
  const vw = vwap(bars);
  if (!cur || f0 === undefined || f1 === undefined || s0 === undefined || s1 === undefined) return null;
  if (r === null || a === null || vw === null) return null;

  let cross: Indicators['cross'] = 0;
  if (f0 <= s0 && f1 > s1) cross = 1;
  else if (f0 >= s0 && f1 < s1) cross = -1;

  const rv = rvol(bars);
  return {
    symbol: cur.symbol,
    tf: cur.tf,
    ts: cur.ts,
    px: cur.c,
    vwap: vw,
    ema9: f1,
    ema21: s1,
    cross,
    rsi: r,
    atr: a,
    rvol: rv,
    spike: rv !== null && rv >= SPIKE,
  };
}
