import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';
import type { Bus } from '../core/bus.js';
import { DONE, type Db } from '../core/db.js';
import type { Events } from '../core/types.js';
import { ApiError, type Alpaca } from './alpaca.js';

export class Router {
  private exiting = new Set<string>();

  constructor(
    private api: Alpaca,
    private db: Db,
    private bus: Bus,
    private log: Logger,
    private pollMs = 250,
  ) {}

  async enter({ cid, ticket, stopPx, targetPx }: Events['risk:approved']): Promise<void> {
    const { clientId, symbol, qty, limitPx } = ticket;
    try {
      const o = await this.api.submitBracket({ clientId, symbol, qty, limitPx, stopPx, targetPx });
      this.db.setStatus(clientId, o.status);
      this.bus.emit('order:update', { cid, clientId, status: o.status, filledQty: o.filled_qty, avgPx: null });
    } catch (err) {
      // a 4xx was refused; anything else may have landed, so the monitor looks it up. never resend
      if (err instanceof ApiError && err.status < 500) this.db.setStatus(clientId, 'rejected');
      this.log.error({ cid, symbol, clientId, err }, 'submit failed');
    }
  }

  async exit(symbol: string, cid: string, reason: string): Promise<void> {
    if (this.exiting.has(symbol)) return;
    this.exiting.add(symbol);
    try {
      let live = await this.live(symbol);
      if (live.some((o) => o.side === 'sell' && o.type === 'market')) return;
      this.log.info({ cid, symbol, reason }, 'closing position');
      // shares stay reserved until the bracket legs are gone
      for (let i = 0; live.length && i < 20; i++) {
        for (const o of live) await this.api.cancel(o.id);
        await sleep(this.pollMs);
        live = await this.live(symbol);
      }
      await this.api.closePos(symbol);
    } finally {
      this.exiting.delete(symbol);
    }
  }

  private async live(symbol: string) {
    return (await this.api.orders(symbol)).filter((o) => !DONE.includes(o.status));
  }
}
