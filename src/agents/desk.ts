import type { Logger } from 'pino';
import type { Bus } from '../core/bus.js';
import type { Db } from '../core/db.js';
import type { Decision, Snapshot } from '../core/types.js';
import type { Alpaca } from '../execution/alpaca.js';
import type { Feed } from '../market/feed.js';
import { ENTRY_CUTOFF } from '../risk/gate.js';
import { compact, momentum, news, review, type Context } from './agents.js';
import type { Llm } from './llm.js';

const MIN = 60_000;
// bar start + 5m, plus slack for a thin final minute
const MAX_AGE = 7 * MIN;
const NEWS_WINDOW = 24 * 60 * MIN;
const INDEXES = ['SPY', 'QQQ'];

export class Desk {
  private regime = new Map<string, Snapshot>();
  private busy = new Set<string>();

  constructor(
    private api: Alpaca,
    private bus: Bus,
    private db: Db,
    private feed: Pick<Feed, 'session' | 'stale'>,
    private llm: Llm,
    private log: Logger,
  ) {}

  async onSnapshot(cid: string, snap: Snapshot, now = Date.now()): Promise<void> {
    if (snap.tf !== '5m') return;
    const { symbol } = snap;
    if (INDEXES.includes(symbol)) this.regime.set(symbol, snap);

    const s = this.feed.session(now);
    if (!s || now >= s.close - ENTRY_CUTOFF || now - snap.ts > MAX_AGE) return;
    if (this.feed.stale(symbol) || this.db.day().halted || this.busy.has(symbol)) return;

    this.busy.add(symbol);
    try {
      const decision = await this.decide(cid, snap);
      this.bus.emit('agent:decision', { cid, decision });
    } finally {
      this.busy.delete(symbol);
    }
  }

  private async decide(cid: string, snap: Snapshot): Promise<Decision> {
    const { symbol } = snap;
    const hold = (rationale: string): Decision => ({ symbol, action: 'HOLD', confidence: 0, rationale });

    const call = await momentum(this.llm, cid, snap);
    if (!call) return hold('momentum unavailable');
    if (call.action === 'HOLD') return hold(call.why);

    const held = this.db.positions().some((p) => p.symbol === symbol);
    // exits skip the vetoes: nothing should block getting flat
    if (call.action === 'SELL') {
      if (!held) return hold('long only, nothing to close');
      return { symbol, action: 'SELL', confidence: call.confidence, rationale: call.why };
    }
    if (held) return hold('already long');

    try {
      const items = await this.api.news(symbol, Date.now() - NEWS_WINDOW);
      if (items.length) {
        const screen = await news(this.llm, cid, symbol, items);
        if (!screen) return hold('news screen unavailable');
        if (screen.veto) return hold(`news veto: ${screen.why}`);
      }

      const verdict = await review(this.llm, cid, snap, call, await this.context());
      if (!verdict) return hold('risk review unavailable');
      if (verdict.action !== call.action) return hold(`risk veto: ${verdict.why}`);
      return {
        symbol,
        action: call.action,
        confidence: Math.min(call.confidence, verdict.confidence),
        rationale: verdict.why,
      };
    } catch (err) {
      this.log.warn({ cid, symbol, err }, 'context lookup failed');
      return hold('context unavailable');
    }
  }

  private async context(): Promise<Context> {
    const [acct, held] = await Promise.all([this.api.account(), this.api.positions()]);
    return {
      positions: held.map((p) => ({
        sym: p.symbol,
        pctEquity: Math.round((p.market_value / acct.equity) * 100),
        plPct: Number((p.unrealized_plpc * 100).toFixed(2)),
      })),
      dayPlPct: Number(((acct.equity / acct.last_equity - 1) * 100).toFixed(2)),
      regime: [...this.regime.values()].map(compact),
    };
  }
}
