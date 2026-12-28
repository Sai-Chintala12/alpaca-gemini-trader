import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadEnv } from './env.js';

const base = { ALPACA_API_KEY: 'k', ALPACA_SECRET_KEY: 's', GEMINI_API_KEY: 'g' };

test('defaults', () => {
  const env = loadEnv({ ...base, WATCHLIST: '' });
  assert.deepEqual(env.WATCHLIST, ['SPY', 'QQQ', 'NVDA', 'AAPL']);
  assert.equal(env.MAX_DAILY_TRADES, 15);
  assert.equal(env.ALPACA_BASE_URL, 'https://paper-api.alpaca.markets');
});

test('live endpoint needs opt-in', () => {
  const live = { ...base, ALPACA_BASE_URL: 'https://api.alpaca.markets/v2' };
  assert.throws(() => loadEnv(live), /ALLOW_LIVE_TRADING/);
  assert.equal(loadEnv({ ...live, ALLOW_LIVE_TRADING: 'true' }).ALPACA_BASE_URL, 'https://api.alpaca.markets');
});

test('rejects missing key and unknown host', () => {
  assert.throws(() => loadEnv({ ...base, GEMINI_API_KEY: '' }), /GEMINI_API_KEY/);
  assert.throws(() => loadEnv({ ...base, ALPACA_BASE_URL: 'https://example.com' }), /ALPACA_BASE_URL/);
});
