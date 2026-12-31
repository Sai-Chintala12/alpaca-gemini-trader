import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { z } from 'zod';
import { Bus } from '../core/bus.js';
import { Db } from '../core/db.js';
import { createLog } from '../core/log.js';
import type { Decision, Snapshot } from '../core/types.js';
import { Alpaca } from '../execution/alpaca.js';
import { Desk } from './desk.js';
import { Llm } from './llm.js';

const log = createLog('silent');
const BUY = { action: 'BUY', confidence: 0.8, why: 'trend' };
const OK = { veto: false, why: 'routine' };

// a number is an HTTP error, 'hang' never answers, a string is raw model text
type Reply = object | number | string;

async function run(replies: Reply[], { tf = '5m', newsStatus = 200, age = 0, dailyCalls = 100, held = false } = {}) {
  const sent: string[] = [];
  const srv = createServer((req, res) => {
    const url = req.url ?? '';
    if (url.startsWith('/v1beta1/news')) {
      const news = [{ headline: 'h', summary: 's', created_at: '2026-12-28T14:00:00Z' }];
      return void res.writeHead(newsStatus).end(JSON.stringify({ news }));
    }
    if (url === '/v2/account') {
      const acct = { status: 'ACTIVE', equity: '100', last_equity: '100', buying_power: '200' };
      return void res.end(JSON.stringify({ ...acct, trading_blocked: false, account_blocked: false }));
    }
    if (url === '/v2/positions') return void res.end('[]');

    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      sent.push(body);
      const r = replies.shift() ?? 500;
      if (r === 'hang') return;
      if (typeof r === 'number') return void res.writeHead(r).end('{"error":{"message":"x"}}');
      const text = typeof r === 'string' ? r : JSON.stringify(r);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }));
    });
  });
  srv.listen(0);
  await once(srv, 'listening');
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  const llm = new Llm(log, { apiKey: 'k', model: 'gemini-3.5-flash-lite', timeoutMs: 400, dailyCalls, baseUrl: base });
  const bus = new Bus(log);
  const db = new Db(':memory:');
  if (held) db.putPos({ symbol: 'SPY', qty: 1, avgPx: 500, cid: 'c', openedAt: 1 });
  const now = Date.now();
  const feed = { session: () => ({ open: now - 3_600_000, close: now + 3_600_000 }), stale: () => false };
  const desk = new Desk(new Alpaca(base, 'k', 's', base), bus, db, feed, llm, log);
  const out: Decision[] = [];
  bus.on('agent:decision', ({ decision }) => void out.push(decision));

  const snap: Snapshot = {
    ...{ symbol: 'SPY', tf: tf as Snapshot['tf'], ts: now - age, px: 500, vwap: 499, ema9: 500, ema21: 499 },
    ...{ cross: 0, rsi: 60, atr: 1, rvol: 1.5, spike: false, quote: null },
  };
  await desk.onSnapshot('c', snap, now);
  await bus.drain();
  db.close();
  srv.closeAllConnections();
  srv.close();
  return { out: out[0], sent };
}

test('all three agree', async () => {
  const { out, sent } = await run([BUY, OK, { ...BUY, confidence: 0.6 }]);
  assert.deepEqual([out?.action, out?.confidence], ['BUY', 0.6]);
  assert.equal(sent.length, 3);
  const { generationConfig } = JSON.parse(sent[0] as string);
  assert.equal(generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL');
  assert.equal(generationConfig.responseJsonSchema.type, 'object');
});

test('hold from momentum costs one call', async () => {
  const { out, sent } = await run([{ ...BUY, action: 'HOLD' }]);
  assert.equal(out?.action, 'HOLD');
  assert.equal(sent.length, 1);
});

test('vetoes', async () => {
  assert.match((await run([BUY, { veto: true, why: 'earnings' }])).out?.rationale ?? '', /news veto/);
  assert.match((await run([BUY, OK, { ...BUY, action: 'SELL' }])).out?.rationale ?? '', /risk veto/);
});

test('failures give HOLD', async () => {
  for (const bad of [429, 'hang', 'not json', { action: 'MAYBE' }, { ...BUY, confidence: 7 }]) {
    const { out, sent } = await run([bad]);
    assert.equal(out?.action, 'HOLD', String(bad));
    assert.equal(sent.length, 1, String(bad));
  }
  assert.equal((await run([BUY, OK, 429])).out?.action, 'HOLD');
  assert.equal((await run([BUY], { newsStatus: 500 })).out?.action, 'HOLD');
});

test('one retry on 5xx', async () => {
  const { out, sent } = await run([503, BUY, OK, BUY]);
  assert.equal(out?.action, 'BUY');
  assert.equal(sent.length, 4);
});

test('call cap', async () => {
  const { out, sent } = await run([BUY, OK, BUY], { dailyCalls: 2 });
  assert.equal(out?.action, 'HOLD');
  assert.equal(sent.length, 2);
});

test('long only', async () => {
  const sell = { ...BUY, action: 'SELL' };
  assert.equal((await run([sell])).out?.action, 'HOLD');
  const exit = await run([sell], { held: true });
  assert.deepEqual([exit.out?.action, exit.sent.length], ['SELL', 1]);
  assert.equal((await run([BUY], { held: true })).out?.rationale, 'already long');
});

test('caps concurrency and starts the timeout after queueing', async () => {
  let live = 0;
  let peak = 0;
  const srv = createServer((req, res) => {
    peak = Math.max(peak, ++live);
    req.resume();
    setTimeout(() => {
      live--;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }));
    }, 150);
  });
  srv.listen(0);
  await once(srv, 'listening');
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  // 8 calls, 3 at a time, take ~450ms: longer than one call's timeout
  const llm = new Llm(log, { apiKey: 'k', model: 'm', timeoutMs: 400, dailyCalls: 20, baseUrl });
  const out = await Promise.all(Array.from({ length: 8 }, () => llm.ask('c', 's', {}, z.object({ ok: z.boolean() }))));
  assert.deepEqual(out, Array(8).fill({ ok: true }));
  assert.equal(peak, 3);
  srv.closeAllConnections();
  srv.close();
});

test('ignores 1m and old bars', async () => {
  assert.equal((await run([BUY], { tf: '1m' })).sent.length, 0);
  assert.equal((await run([BUY], { age: 600_000 })).sent.length, 0);
});
