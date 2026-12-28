import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Bus } from '../core/bus.js';
import { Db } from '../core/db.js';
import { createLog } from '../core/log.js';
import type { Events, Snapshot } from '../core/types.js';
import { Gate } from '../risk/gate.js';
import { size } from '../risk/size.js';
import { Alpaca } from './alpaca.js';
import { Monitor } from './monitor.js';
import { Router } from './router.js';

const log = createLog('silent');
const OPEN = 1_000_000;
const CLOSE = OPEN + 390 * 60_000;
const NOON = OPEN + 150 * 60_000;

async function broker() {
  const state = {
    equity: 100_000,
    positions: [] as { symbol: string; qty: number; avail: number }[],
    orders: [] as Record<string, unknown>[],
    fills: [] as object[],
    calls: [] as string[],
    posted: [] as Record<string, unknown>[],
    reject: 0,
  };
  const srv = createServer((req, res) => {
    const url = new URL(req.url ?? '', 'http://x');
    const path = url.pathname;
    const send = (body: unknown, code = 200) => void res.writeHead(code).end(JSON.stringify(body));
    state.calls.push(`${req.method} ${path}`);

    if (path === '/v2/account') {
      const acct = { status: 'ACTIVE', equity: String(state.equity), last_equity: '100000', buying_power: '200000' };
      return send({ ...acct, trading_blocked: false, account_blocked: false });
    }
    if (path === '/v2/positions') {
      return send(
        state.positions.map((p) => ({
          symbol: p.symbol,
          qty: String(p.qty),
          qty_available: String(p.avail),
          market_value: '1000',
          unrealized_plpc: '0',
        })),
      );
    }
    if (path === '/v2/account/activities/FILL') return send(state.fills);
    if (path === '/v2/orders:by_client_order_id') {
      const o = state.orders.find((x) => x['client_order_id'] === url.searchParams.get('client_order_id'));
      return o ? send(o) : send({}, 404);
    }
    if (path === '/v2/orders' && req.method === 'GET') return send(state.orders);
    if (path === '/v2/orders') {
      let body = '';
      req.on('data', (d) => (body += d));
      return void req.on('end', () => {
        if (state.reject) return send({ message: 'no' }, state.reject);
        const b = JSON.parse(body) as Record<string, unknown>;
        state.posted.push(b);
        send({ id: 'n1', client_order_id: b['client_order_id'], symbol: b['symbol'], status: 'new', filled_qty: '0' });
      });
    }
    if (path.startsWith('/v2/orders/')) {
      const o = state.orders.find((x) => x['id'] === path.split('/').at(-1));
      if (o) o['status'] = 'canceled';
      return send({});
    }
    send({});
  });
  srv.listen(0);
  await once(srv, 'listening');
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const api = new Alpaca(base, 'k', 's', base);
  const db = new Db(':memory:');
  const bus = new Bus(log);
  const router = new Router(api, db, bus, log, 1);
  const feed = {
    session: () => ({ open: OPEN, close: CLOSE }),
    stale: () => false,
    quote: (symbol: string) => ({ symbol, bid: 99.99, ask: 100, spreadBps: 1 }),
  };
  const close = () => {
    db.close();
    srv.closeAllConnections();
    srv.close();
  };
  const monitor = new Monitor(api, db, bus, feed, router, log, 60_000);
  return { state, api, db, bus, router, feed, monitor, close };
}

const snap = (symbol: string): Snapshot => ({
  ...{ symbol, tf: '5m', ts: NOON, px: 100, vwap: 99, ema9: 100, ema21: 99 },
  ...{ cross: 0, rsi: 60, atr: 0.4, rvol: 1.5, spike: false, quote: null },
});
const opts = { slippageBps: 5, maxDailyTrades: 15, minConfidence: 0.6, stopAtr: 1.5, targetAtr: 3 };
const buy = (symbol: string, confidence = 0.8) => ({ symbol, action: 'BUY' as const, confidence, rationale: '' });
const pos = (symbol: string) => ({ symbol, qty: 10, avgPx: 100, cid: 'c', openedAt: OPEN });
const leg = (id: string, status: string, type: string) => ({
  ...{ id, client_order_id: id, symbol: 'SPY', status, filled_qty: '0' },
  ...{ side: 'sell', type },
});

async function gated(setup: (t: Awaited<ReturnType<typeof broker>>) => void, symbols = ['SPY'], now = NOON) {
  const t = await broker();
  setup(t);
  const gate = new Gate(t.api, t.db, t.bus, t.feed, log, opts);
  const ok: Events['risk:approved'][] = [];
  const no: string[] = [];
  t.bus.on('risk:approved', (ev) => void ok.push(ev));
  t.bus.on('risk:rejected', (ev) => void no.push(ev.reason));
  for (const s of symbols) gate.onSnapshot(s, snap(s));
  await Promise.all(symbols.map((s) => gate.onBuy(s, buy(s), now)));
  await t.bus.drain();
  t.close();
  return { ok, no };
}

test('size is bounded by risk and notional', () => {
  const base = { ask: 100, equity: 100_000, buyingPower: 200_000, slippageBps: 0, stopAtr: 1.5, targetAtr: 3 };
  assert.deepEqual(size({ ...base, atr: 4 }), { qty: 166, limitPx: 100, stopPx: 94, targetPx: 112 });
  assert.equal(size({ ...base, atr: 0.1 })?.qty, 333);
  assert.equal(size({ ...base, atr: 0.1, buyingPower: 500 })?.qty, 5);
  assert.equal(size({ ...base, atr: 0.001 }), null);
});

test('gate approves and fills only three slots', async () => {
  const { ok, no } = await gated(() => {}, ['SPY', 'QQQ', 'NVDA', 'AAPL']);
  assert.equal(ok.length, 3);
  assert.deepEqual(no, ['max positions']);
  assert.deepEqual([ok[0]?.ticket.limitPx, ok[0]?.stopPx, ok[0]?.targetPx], [100.05, 99.45, 101.25]);
});

test('gate rejections', async () => {
  const why = async (...a: Parameters<typeof gated>) => (await gated(...a)).no[0];
  assert.equal(await why((t) => (t.state.equity = 97_900)), 'daily drawdown limit');
  assert.equal(await why((t) => t.db.halt()), 'halted for the day');
  assert.equal(await why((t) => (t.feed.quote = (symbol) => ({ symbol, bid: 99, ask: 100, spreadBps: 100 }))), 'spread 100.0bps');
  assert.equal(await why((t) => t.db.putPos(pos('SPY'))), 'already exposed');
  assert.equal(await why(() => {}, ['SPY'], CLOSE - 14 * 60_000), 'outside entry window');
});

test('router sends a bracket once and marks refusals', async () => {
  const t = await broker();
  const ticket = { clientId: 'a', cid: 'c', symbol: 'SPY', side: 'buy' as const, qty: 3, limitPx: 100.05 };
  t.db.claim(ticket);
  await t.router.enter({ cid: 'c', ticket, stopPx: 99.45, targetPx: 101.25 });
  assert.deepEqual(t.state.posted[0]?.['stop_loss'], { stop_price: '99.45' });
  assert.equal(t.state.posted[0]?.['order_class'], 'bracket');

  t.state.reject = 403;
  t.db.claim({ ...ticket, clientId: 'b' });
  await t.router.enter({ cid: 'c', ticket: { ...ticket, clientId: 'b' }, stopPx: 99.45, targetPx: 101.25 });
  assert.deepEqual(t.db.working().map((o) => o.clientId), ['a']);
  t.close();
});

test('liquidation cancels legs, held stop included, then closes only bot positions', async () => {
  const t = await broker();
  t.db.putPos(pos('SPY'));
  t.state.positions = [{ symbol: 'SPY', qty: 10, avail: 0 }, { symbol: 'TSLA', qty: 5, avail: 5 }];
  t.state.orders = [leg('tp', 'new', 'limit'), leg('sl', 'held', 'stop')];
  await t.monitor.tick(CLOSE - 9 * 60_000);
  const writes = t.state.calls.filter((c) => c.startsWith('DELETE'));
  assert.deepEqual(writes, ['DELETE /v2/orders/tp', 'DELETE /v2/orders/sl', 'DELETE /v2/positions/SPY']);
  t.close();
});

test('kill switch halts and flattens', async () => {
  const t = await broker();
  t.db.putPos(pos('SPY'));
  t.state.positions = [{ symbol: 'SPY', qty: 10, avail: 0 }];
  t.state.equity = 98_000;
  await t.monitor.tick(NOON);
  assert.ok(t.db.day().halted);
  assert.ok(t.state.calls.includes('DELETE /v2/positions/SPY'));
  t.close();
});

test('closes an unprotected position on the second pass', async () => {
  const t = await broker();
  t.db.putPos(pos('SPY'));
  t.state.positions = [{ symbol: 'SPY', qty: 10, avail: 10 }];
  await t.monitor.tick(NOON);
  assert.ok(!t.state.calls.includes('DELETE /v2/positions/SPY'));
  await t.monitor.tick(NOON);
  assert.ok(t.state.calls.includes('DELETE /v2/positions/SPY'));
  t.close();
});

test('adopts a fill, then books P&L when it closes', async () => {
  const t = await broker();
  t.db.claim({ clientId: 'a', cid: 'c', symbol: 'SPY', side: 'buy', qty: 10, limitPx: 100 });
  t.state.orders = [{ id: 'o', client_order_id: 'a', symbol: 'SPY', status: 'filled', filled_qty: '10' }];
  t.state.positions = [{ symbol: 'SPY', qty: 10, avail: 0 }];
  await t.monitor.tick(NOON);
  assert.equal(t.db.positions()[0]?.qty, 10);

  t.state.positions = [];
  t.state.fills = [
    { symbol: 'SPY', side: 'buy', qty: '10', price: '100' },
    { symbol: 'SPY', side: 'sell', qty: '10', price: '101.5' },
  ];
  await t.monitor.tick(NOON);
  assert.equal(t.db.day().pnl, 15);
  assert.equal(t.db.positions().length, 0);
  t.close();
});

test('cancels a stale unfilled entry', async () => {
  const t = await broker();
  t.db.claim({ clientId: 'a', cid: 'c', symbol: 'SPY', side: 'buy', qty: 10, limitPx: 100 });
  t.state.orders = [{ id: 'o', client_order_id: 'a', symbol: 'SPY', status: 'new', filled_qty: '0' }];
  await t.monitor.tick(NOON);
  assert.equal(t.db.working().length, 1);
  await t.monitor.tick(NOON + 61_000);
  assert.equal(t.db.working().length, 0);
  assert.ok(t.state.calls.includes('DELETE /v2/orders/o'));
  t.close();
});
