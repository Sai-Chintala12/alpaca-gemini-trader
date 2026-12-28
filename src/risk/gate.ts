import type { Logger } from 'pino';
import type { Bus } from '../core/bus.js';
import type { Db } from '../core/db.js';
import type { Decision, Snapshot, Ticket } from '../core/types.js';
import type { Alpaca } from '../execution/alpaca.js';
import type { Feed } from '../market/feed.js';
import { MAX_POSITIONS, size } from './size.js';

const MAX_SPREAD_BPS = 15;
export const MAX_DRAWDOWN = 0.02;
export const ENTRY_CUTOFF = 15 * 60_000;

export interface GateOpts {
  slippageBps: number;
  maxDailyTrades: number;
  minConfidence: number;
  stopAtr: number;
  targetAtr: number;
}

export class Gate {
  private snaps = new Map<string, { cid: string; snap: Snapshot }>();
  private lock: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private api: Alpaca,
    private db: Db,
    private bus: Bus,
    private feed: Pick<Feed, 'session' | 'stale' | 'quote'>,
    private log: Logger,
    private opts: GateOpts,
  ) {}

  onSnapshot(cid: string, snap: Snapshot): void {
    if (snap.tf === '5m') this.snaps.set(snap.symbol, { cid, snap });
  }

  close(): void {
    this.closed = true;
  }

  // one at a time, so two signals can't both take the last position slot
  onBuy(cid: string, d: Decision, now = Date.now()): Promise<void> {
    const run = this.lock.then(() => this.evaluate(cid, d, now));
    this.lock = run.catch((err: unknown) => this.log.error({ cid, err }, 'gate failed'));
    return this.lock;
  }

  private async evaluate(cid: string, d: Decision, now: number): Promise<void> {
    const { symbol } = d;
    const reject = (reason: string) => this.bus.emit('risk:rejected', { cid, symbol, reason });

    if (this.closed) return reject('shutting down');
    if (this.db.day().halted) return reject('halted for the day');
    const s = this.feed.session(now);
    if (!s || now >= s.close - ENTRY_CUTOFF) return reject('outside entry window');
    if (this.feed.stale(symbol)) return reject('stale data');
    if (d.confidence < this.opts.minConfidence) return reject('low confidence');
    if (this.db.entriesOn() >= this.opts.maxDailyTrades) return reject('daily trade cap');
    const sig = this.snaps.get(symbol);
    if (!sig || sig.cid !== cid) return reject('signal superseded');

    const [acct, held] = await Promise.all([this.api.account(), this.api.positions()]);
    if (acct.trading_blocked || acct.account_blocked || acct.status !== 'ACTIVE') return reject('account blocked');
    if (acct.equity <= acct.last_equity * (1 - MAX_DRAWDOWN)) {
      this.db.halt();
      return reject('daily drawdown limit');
    }
    const open = new Set([
      ...held.map((p) => p.symbol),
      ...this.db.positions().map((p) => p.symbol),
      ...this.db.working().map((o) => o.symbol),
    ]);
    if (open.has(symbol)) return reject('already exposed');
    if (open.size >= MAX_POSITIONS) return reject('max positions');

    const q = this.feed.quote(symbol);
    if (!q) return reject('no fresh quote');
    if (q.spreadBps >= MAX_SPREAD_BPS) return reject(`spread ${q.spreadBps.toFixed(1)}bps`);
    if (q.ask - sig.snap.px > sig.snap.atr) return reject('price ran away from signal');

    const plan = size({
      ask: q.ask,
      atr: sig.snap.atr,
      equity: acct.equity,
      buyingPower: acct.buying_power,
      ...this.opts,
    });
    if (!plan) return reject('size below one share or stop too tight');

    const { stopPx, targetPx, qty, limitPx } = plan;
    const ticket: Ticket = { clientId: `${symbol}-${sig.snap.ts}-buy`, cid, symbol, side: 'buy', qty, limitPx };
    if (this.closed || !this.db.claim(ticket)) return reject('duplicate or shutting down');
    this.bus.emit('risk:approved', { cid, ticket, stopPx, targetPx });
  }
}
