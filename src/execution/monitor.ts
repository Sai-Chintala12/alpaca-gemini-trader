import type { Logger } from 'pino';
import type { Bus } from '../core/bus.js';
import { DONE, type Db, type OrderRow } from '../core/db.js';
import type { Position } from '../core/types.js';
import type { Feed } from '../market/feed.js';
import { MAX_DRAWDOWN } from '../risk/gate.js';
import type { Alpaca, Holding } from './alpaca.js';
import { settleEntry } from './entries.js';
import type { Router } from './router.js';

const FLATTEN_BEFORE = 10 * 60_000;
const EVERY = 5_000;
const PNL_TRIES = 12;

export class Monitor {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private since = new Map<string, number>();
  private status = new Map<string, string>();
  private naked = new Set<string>();
  private misses = new Map<string, number>();

  constructor(
    private api: Alpaca,
    private db: Db,
    private bus: Bus,
    private feed: Pick<Feed, 'session'>,
    private router: Router,
    private log: Logger,
    private ttlMs: number,
  ) {}

  start(): void {
    this.timer = setInterval(() => {
      // skip the beat if the last pass is still going
      this.running ??= this.tick()
        .catch((err: unknown) => this.log.error({ err }, 'monitor pass failed'))
        .finally(() => (this.running = undefined));
    }, EVERY);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
    const left = this.db.positions().map((p) => p.symbol);
    if (left.length) this.log.warn({ left }, 'stopping with open positions; their legs expire at the close');
  }

  async tick(now = Date.now()): Promise<void> {
    // one stuck order must not block the kill switch or liquidation
    for (const row of this.db.working()) {
      await this.entry(row, now).catch((err: unknown) => this.log.error({ cid: row.cid, err }, 'entry check failed'));
    }

    const acct = await this.api.account();
    if (!this.db.day().halted && acct.equity <= acct.last_equity * (1 - MAX_DRAWDOWN)) {
      this.db.halt();
      this.log.error({ equity: acct.equity, lastEquity: acct.last_equity }, 'kill switch: halted for the day');
    }

    const held = new Map((await this.api.positions()).map((p) => [p.symbol, p]));
    const s = this.feed.session(now);
    const flatten = this.db.day().halted || (s !== undefined && now >= s.close - FLATTEN_BEFORE);
    const pending = new Set(this.db.working().map((o) => o.symbol));

    for (const pos of this.db.positions()) {
      if (pending.has(pos.symbol)) continue;
      const h = held.get(pos.symbol);
      const run = h ? this.guard(pos, h, flatten) : this.book(pos);
      await run.catch((err: unknown) => this.log.error({ cid: pos.cid, err }, 'position check failed'));
    }
  }

  private async entry(row: OrderRow, now: number): Promise<void> {
    const { clientId, cid } = row;
    const born = this.since.get(clientId) ?? now;
    this.since.set(clientId, born);
    const expired = now - born >= this.ttlMs || this.db.day().halted;
    const s = this.feed.session(now);
    const late = s !== undefined && now >= s.close - FLATTEN_BEFORE;

    const o = await this.api.order(clientId);
    if (o && o.status !== this.status.get(clientId)) {
      this.status.set(clientId, o.status);
      const avgPx = o.filled_avg_price ?? null;
      this.bus.emit('order:update', { cid, clientId, status: o.status, filledQty: o.filled_qty, avgPx });
    }
    const working = o && !DONE.includes(o.status);
    if ((working || !o) && !expired && !late) return;
    await settleEntry(this.db, this.api, this.log, row, { markUnsent: expired });
  }

  private async guard(pos: Position, h: Holding, flatten: boolean): Promise<void> {
    if (flatten) return this.router.exit(pos.symbol, pos.cid, 'flatten');
    // nothing reserving the shares means no stop is working
    if (h.qty_available < h.qty) {
      this.naked.delete(pos.symbol);
      return;
    }
    // two passes in a row: legs can lag the entry fill
    if (!this.naked.has(pos.symbol)) {
      this.naked.add(pos.symbol);
      return;
    }
    this.log.warn({ cid: pos.cid, symbol: pos.symbol }, 'position has no working exit');
    await this.router.exit(pos.symbol, pos.cid, 'unprotected');
  }

  private async book(pos: Position): Promise<void> {
    const fills = (await this.api.fills(pos.openedAt)).filter((f) => f.symbol === pos.symbol);
    let qty = 0;
    let pnl = 0;
    for (const f of fills) {
      const sign = f.side === 'buy' ? 1 : -1;
      qty += sign * f.qty;
      pnl -= sign * f.qty * f.price;
    }
    // activity feed can trail the position list
    if (!fills.length || Math.abs(qty) > 1e-6) {
      const n = (this.misses.get(pos.symbol) ?? 0) + 1;
      this.misses.set(pos.symbol, n);
      if (n < PNL_TRIES) return;
      this.log.warn({ cid: pos.cid, symbol: pos.symbol }, 'fills do not balance, P&L not recorded');
    } else {
      this.db.addPnl(pnl);
      this.log.info({ cid: pos.cid, symbol: pos.symbol, pnl: Number(pnl.toFixed(2)) }, 'position closed');
    }
    this.misses.delete(pos.symbol);
    this.naked.delete(pos.symbol);
    this.db.dropPos(pos.symbol);
  }
}
