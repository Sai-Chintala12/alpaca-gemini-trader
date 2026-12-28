import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { Bus } from '../core/bus.js';
import { createLog } from '../core/log.js';
import { etDate } from '../core/time.js';
import type { Snapshot } from '../core/types.js';
import { Alpaca } from '../execution/alpaca.js';
import { MIN } from './bars.js';
import { etEpoch } from './calendar.js';
import { Feed } from './feed.js';

const log = createLog('silent');
const port = (s: { address(): unknown }) => (s.address() as AddressInfo).port;

async function until(ok: () => boolean) {
  for (let i = 0; i < 600 && !ok(); i++) await sleep(10);
  assert.ok(ok(), 'timed out');
}

// calendar + bars over http, stream over ws
async function fake(rows: unknown[], reply: unknown = { T: 'success', msg: 'authenticated' }) {
  const today = etDate();
  const starts: number[] = [];
  const http = createServer((req, res) => {
    const url = new URL(req.url ?? '', 'http://x');
    if (url.pathname === '/v2/calendar') return void res.end(JSON.stringify([{ date: today, open: '00:00', close: '24:00' }]));
    const first = !url.searchParams.has('page_token');
    if (first) starts.push(Date.parse(url.searchParams.get('start') ?? ''));
    res.end(JSON.stringify({ bars: first ? { SPY: rows } : null, next_page_token: first ? 'p2' : null }));
  });
  const wss = new WebSocketServer({ port: 0 });
  const socks: WebSocket[] = [];
  wss.on('connection', (ws) => {
    socks.push(ws);
    const send = (m: unknown) => ws.send(JSON.stringify([m]));
    ws.on('message', (raw) => {
      const { action } = JSON.parse(raw.toString()) as { action: string };
      send(action === 'auth' ? reply : { T: 'subscription' });
    });
    send({ T: 'success', msg: 'connected' });
  });
  http.listen(0);
  await once(http, 'listening');
  const base = `http://127.0.0.1:${port(http)}`;
  const close = () => {
    wss.close();
    http.close();
  };
  return { api: new Alpaca(base, 'k', 's', base), url: `ws://127.0.0.1:${port(wss)}`, socks, starts, close };
}

const opts = { key: 'k', secret: 's', symbols: ['SPY'], feed: 'iex', staleMs: 150_000 } as const;
const px = { o: 10, h: 11, l: 9, c: 10, v: 100, vw: 10 };

test('backfills, publishes live bars, pauses and reconnects', async () => {
  const start = etEpoch(etDate(), '00:00');
  const iso = (i: number) => new Date(start + i * MIN).toISOString();
  const srv = await fake(Array.from({ length: 29 }, (_, i) => ({ t: iso(i), ...px })));
  const bus = new Bus(log);
  const snaps: Snapshot[] = [];
  const states: boolean[] = [];
  bus.on('ind:snapshot', ({ snap }) => void snaps.push(snap));
  bus.on('feed:state', ({ stale }) => void states.push(stale));
  const feed = new Feed(srv.api, bus, log, { ...opts, symbols: ['SPY'], staleMs: 2_000, url: srv.url, onFatal: assert.fail });
  await feed.start();
  await sleep(300);

  const ws = srv.socks[0] as WebSocket;
  ws.send(JSON.stringify([{ T: 'q', S: 'SPY', bp: 9.99, ap: 10.01 }]));
  ws.send(JSON.stringify([{ T: 'b', S: 'SPY', t: iso(29), ...px }]));
  ws.send(JSON.stringify([{ T: 'u', S: 'SPY', t: iso(29), ...px, c: 10.5 }]));
  ws.send(JSON.stringify([{ T: 'b', S: 'TSLA', t: iso(29), ...px }]));
  ws.send(JSON.stringify([{ T: 'b', S: 'SPY' }]));
  await sleep(100);
  // minute 29 closes a 5m bucket, but only 6 of those exist: not enough to compute
  assert.deepEqual(snaps.map((s) => s.tf), ['1m']);
  assert.ok(Math.abs((snaps[0]?.quote?.spreadBps ?? 0) - 20) < 0.01);

  await sleep(2_100);
  feed.watch();
  assert.ok(feed.stale('SPY'));
  ws.send(JSON.stringify([{ T: 'b', S: 'SPY', t: iso(30), ...px }]));
  await sleep(100);
  feed.watch();
  assert.ok(!feed.stale('SPY'));

  ws.terminate();
  await until(() => srv.starts.length === 2);
  // resumes from the last bar held, not the full window
  assert.equal(srv.starts[1], start + 30 * MIN);
  assert.ok(states.includes(true));
  feed.stop();
  srv.close();
});

test('auth failure is fatal and not retried', async () => {
  const srv = await fake([], { T: 'error', code: 402, msg: 'auth failed' });
  let err: Error | undefined;
  const feed = new Feed(srv.api, new Bus(log), log, {
    ...opts,
    symbols: ['SPY'],
    url: srv.url,
    onFatal: (e) => (err = e),
  });
  await feed.start();
  await until(() => err !== undefined);
  await sleep(1_200);
  assert.equal(srv.socks.length, 1);
  feed.stop();
  srv.close();
});
