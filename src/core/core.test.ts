import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Bus } from './bus.js';
import { Db } from './db.js';
import { createLog } from './log.js';
import { etDate } from './time.js';

const ticket = { clientId: 'SPY-1-buy', cid: 'c1', symbol: 'SPY', side: 'buy', qty: 2, limitPx: 500 } as const;

test('order ids stay claimed across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trader-'));
  const path = join(dir, 'x.db');
  const a = new Db(path);
  assert.equal(a.claim(ticket, '2026-12-28'), true);
  a.close();

  const b = new Db(path);
  assert.equal(b.claim(ticket, '2026-12-28'), false);
  assert.equal(b.entriesOn('2026-12-28'), 1);
  assert.equal(b.working().length, 1);
  b.setStatus(ticket.clientId, 'filled');
  assert.equal(b.working().length, 0);
  b.close();
  rmSync(dir, { recursive: true });
});

test('positions, pnl, halt', () => {
  const db = new Db(':memory:');
  const pos = { symbol: 'QQQ', qty: 3, avgPx: 400, cid: 'c', openedAt: 1 };
  db.putPos(pos);
  assert.deepEqual(db.positions(), [pos]);
  db.dropPos('QQQ');
  assert.deepEqual(db.positions(), []);

  db.addPnl(10, 'd');
  db.addPnl(-25, 'd');
  db.halt('d');
  assert.deepEqual(db.day('d'), { pnl: -15, halted: true });
  assert.deepEqual(db.day('other'), { pnl: 0, halted: false });
  db.close();
});

test('bus isolates failing handlers', async () => {
  const bus = new Bus(createLog('error'));
  const seen: string[] = [];
  bus.on('risk:rejected', () => {
    throw new Error('expected in test');
  });
  const off = bus.on('risk:rejected', async (ev) => {
    seen.push(ev.reason);
  });
  bus.emit('risk:rejected', { cid: 'c', symbol: 'SPY', reason: 'spread' });
  await bus.drain();
  off();
  bus.emit('risk:rejected', { cid: 'c', symbol: 'SPY', reason: 'again' });
  await bus.drain();
  assert.deepEqual(seen, ['spread']);
});

test('trading day follows New York', () => {
  assert.equal(etDate(Date.parse('2026-12-29T03:00:00Z')), '2026-12-28');
  assert.equal(etDate(Date.parse('2026-07-01T04:30:00Z')), '2026-07-01');
});
