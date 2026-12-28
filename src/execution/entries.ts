import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';
import { DONE, type Db, type OrderRow } from '../core/db.js';
import type { Alpaca, Order } from './alpaca.js';

interface Opts {
  // only safe at boot: during shutdown a submit may still be on the wire
  markUnsent?: boolean;
  pollMs?: number;
}

export async function cancelEntries(db: Db, api: Alpaca, log: Logger, opts: Opts = {}): Promise<void> {
  const res = await Promise.allSettled(db.working().map((row) => settleEntry(db, api, log, row, opts)));
  const failed = res.filter((r) => r.status === 'rejected');
  if (failed.length) throw new AggregateError(failed.map((r) => r.reason), 'entry cancel failed');
}

export async function settleEntry(db: Db, api: Alpaca, log: Logger, row: OrderRow, { markUnsent, pollMs = 250 }: Opts) {
  const l = log.child({ cid: row.cid, symbol: row.symbol, clientId: row.clientId });
  let o: Order | null = await api.order(row.clientId);
  if (!o) {
    if (markUnsent) db.setStatus(row.clientId, 'unsent');
    return;
  }

  if (!DONE.includes(o.status)) {
    await api.cancel(o.id);
    // cancel is async on Alpaca's side (pending_cancel)
    for (let i = 0; o && !DONE.includes(o.status) && i < 20; i++) {
      await sleep(pollMs);
      o = await api.order(row.clientId);
    }
  }
  if (!o || !DONE.includes(o.status)) throw new Error(`${row.symbol} ${row.clientId} still working after cancel`);

  // track any fill so the monitor can protect it and book its P&L
  if (o.filled_qty > 0) {
    db.putPos({
      symbol: o.symbol,
      qty: o.filled_qty,
      avgPx: o.filled_avg_price ?? 0,
      cid: row.cid,
      openedAt: o.submitted_at ? Date.parse(o.submitted_at) - 1_000 : Date.now(),
    });
  }
  // bracket legs only activate on a complete fill, so a canceled partial has no stop
  if (o.status !== 'filled' && o.filled_qty > 0) {
    l.warn({ qty: o.filled_qty }, 'closing unprotected partial fill');
    await api.closePos(o.symbol);
  }
  db.setStatus(row.clientId, o.status);
  l.info({ status: o.status }, 'entry settled');
}
