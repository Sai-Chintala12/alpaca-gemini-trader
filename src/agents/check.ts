import { loadEnv } from '../config/env.js';
import { createLog } from '../core/log.js';
import type { Snapshot } from '../core/types.js';
import { momentum, news, review } from './agents.js';
import { Llm } from './llm.js';

const env = loadEnv();
const llm = new Llm(createLog(env.LOG_LEVEL), {
  apiKey: env.GEMINI_API_KEY,
  model: env.GEMINI_MODEL,
  // generous, so a slow answer shows its latency instead of timing out
  timeoutMs: 15_000,
  dailyCalls: 10,
});

const snap: Snapshot = {
  symbol: 'NVDA',
  tf: '5m',
  ts: Date.now(),
  px: 101,
  vwap: 100.4,
  ema9: 100.8,
  ema21: 100.5,
  cross: 0,
  rsi: 63,
  atr: 0.4,
  rvol: 1.8,
  spike: false,
  quote: { symbol: 'NVDA', bid: 100.99, ask: 101.01, spreadBps: 2 },
};
const headline = { headline: 'NVIDIA to report earnings after the close today', summary: '', created_at: '' };

async function timed(name: string, run: () => Promise<unknown>) {
  const t0 = performance.now();
  const out = await run();
  console.log(name, `${Math.round(performance.now() - t0)}ms`, JSON.stringify(out));
  if (!out) process.exitCode = 1;
}

await timed('momentum', () => momentum(llm, 'check', snap));
await timed('news', () => news(llm, 'check', 'NVDA', [headline]));
await timed('risk', () =>
  review(llm, 'check', snap, { action: 'BUY', confidence: 0.7, why: 'trend' }, { positions: [], dayPlPct: 0, regime: [] }),
);
