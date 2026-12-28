import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Db } from '../core/db.js';
import { createLog } from '../core/log.js';
import { Alpaca } from './alpaca.js';
import { cancelEntries } from './entries.js';

async function run(filled: string) {
  const calls: string[] = [];
  let status = filled === '0' ? 'new' : 'partially_filled';
  const srv = createServer((req, res) => {
    calls.push(`${req.method} ${req.url?.split('?')[0]}`);
    if (req.url?.includes('unknown')) return void res.writeHead(404).end();
    if (req.method === 'DELETE') {
      status = 'canceled';
      return void res.writeHead(204).end();
    }
    res.end(JSON.stringify({ id: 'o1', client_order_id: 'a', symbol: 'SPY', status, filled_qty: filled }));
  });
  await new Promise<void>((ok) => srv.listen(0, ok));

  const db = new Db(':memory:');
  const t = { cid: 'c', symbol: 'SPY', side: 'buy', qty: 5, limitPx: 500 } as const;
  db.claim({ ...t, clientId: 'a' });
  db.claim({ ...t, clientId: 'unknown' });
  const api = new Alpaca(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`, 'k', 's');
  await cancelEntries(db, api, createLog('error'), { markUnsent: true, pollMs: 1 });

  assert.equal(db.working().length, 0);
  db.close();
  srv.close();
  return calls;
}

test('cancels an unfilled entry without touching positions', async () => {
  const calls = await run('0');
  assert.ok(calls.includes('DELETE /v2/orders/o1'));
  assert.ok(!calls.includes('DELETE /v2/positions/SPY'));
});

test('closes a partial fill left without legs', async () => {
  assert.ok((await run('2')).includes('DELETE /v2/positions/SPY'));
});
