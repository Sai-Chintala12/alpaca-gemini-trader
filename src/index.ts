import { Desk } from './agents/desk.js';
import { Llm } from './agents/llm.js';
import { loadEnv } from './config/env.js';
import { Bus } from './core/bus.js';
import { Db } from './core/db.js';
import { createLog } from './core/log.js';
import { Shutdown } from './core/shutdown.js';
import { Alpaca } from './execution/alpaca.js';
import { cancelEntries } from './execution/entries.js';
import { Monitor } from './execution/monitor.js';
import { Router } from './execution/router.js';
import { Feed } from './market/feed.js';
import { Gate } from './risk/gate.js';

const env = loadEnv();
const log = createLog(env.LOG_LEVEL);
const db = new Db(env.DATABASE_PATH);
const api = new Alpaca(env.ALPACA_BASE_URL, env.ALPACA_API_KEY, env.ALPACA_SECRET_KEY);
const bus = new Bus(log);
const shutdown = new Shutdown(log);

shutdown.add('db', () => db.close());
shutdown.add('entries', () => cancelEntries(db, api, log));
shutdown.add('bus', () => bus.drain());

const acct = await api.account();
if (acct.trading_blocked || acct.account_blocked) log.warn({ status: acct.status }, 'account is blocked');
await cancelEntries(db, api, log, { markUnsent: true });

const feed = new Feed(api, bus, log, {
  key: env.ALPACA_API_KEY,
  secret: env.ALPACA_SECRET_KEY,
  symbols: env.WATCHLIST,
  feed: env.ALPACA_DATA_FEED,
  staleMs: env.STALE_BAR_SEC * 1_000,
  onFatal: (err) => {
    log.fatal({ err }, 'market data unavailable');
    void shutdown.run('feed', 1);
  },
});
const llm = new Llm(log, {
  apiKey: env.GEMINI_API_KEY,
  model: env.GEMINI_MODEL,
  timeoutMs: env.GEMINI_TIMEOUT_MS,
  dailyCalls: env.GEMINI_DAILY_CALLS,
  concurrency: env.GEMINI_CONCURRENCY,
});
const desk = new Desk(api, bus, db, feed, llm, log);
bus.on('ind:snapshot', ({ cid, snap }) => {
  log.debug({ cid, snap }, 'snapshot');
  return desk.onSnapshot(cid, snap);
});
bus.on('agent:decision', ({ cid, decision }) => log.info({ cid, ...decision }, 'decision'));

const router = new Router(api, db, bus, log);
const gate = new Gate(api, db, bus, feed, log, {
  slippageBps: env.ENTRY_SLIPPAGE_BPS,
  maxDailyTrades: env.MAX_DAILY_TRADES,
  minConfidence: env.MIN_CONFIDENCE,
  stopAtr: env.STOP_ATR,
  targetAtr: env.TARGET_ATR,
});
bus.on('ind:snapshot', ({ cid, snap }) => gate.onSnapshot(cid, snap));
bus.on('agent:decision', ({ cid, decision }) => {
  if (decision.action === 'BUY') return gate.onBuy(cid, decision);
  if (decision.action === 'SELL') return router.exit(decision.symbol, cid, 'agent sell');
  return undefined;
});
bus.on('risk:approved', (ev) => router.enter(ev));
bus.on('risk:rejected', (ev) => log.info(ev, 'rejected'));
bus.on('order:update', (ev) => log.info(ev, 'order'));

const monitor = new Monitor(api, db, bus, feed, router, log, env.ENTRY_TTL_SEC * 1_000);
shutdown.add('monitor', () => monitor.stop());
shutdown.add('feed', () => {
  gate.close();
  llm.close();
  feed.stop();
});

shutdown.install();
log.info({ equity: acct.equity, buyingPower: acct.buying_power, watchlist: env.WATCHLIST }, 'ready');
await feed.start();
monitor.start();
