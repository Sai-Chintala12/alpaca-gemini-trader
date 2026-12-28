import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';
import type { Bus } from '../core/bus.js';
import { newCid } from '../core/log.js';
import { etDate } from '../core/time.js';
import type { Bar, Quote, Snapshot } from '../core/types.js';
import type { Alpaca } from '../execution/alpaca.js';
import { MIN, to5m, upsert, type SBar } from './bars.js';
import { Calendar, type Session } from './calendar.js';
import { compute } from './indicators.js';
import { Stream } from './stream.js';

const DAY = 86_400_000;
// ~13 sessions: enough for 10-day relative volume across holiday weeks
const LOOKBACK = 20 * DAY;
const QUOTE_TTL = 10_000;

export interface FeedOpts {
  key: string;
  secret: string;
  symbols: string[];
  feed: 'iex' | 'sip';
  staleMs: number;
  url?: string;
  onFatal: (err: Error) => void;
}

export class Feed {
  private cal = new Calendar();
  private calDay = '';
  private bars = new Map<string, SBar[]>();
  private quotes = new Map<string, Quote & { at: number }>();
  private seen = new Map<string, number>();
  private last5m = new Map<string, number>();
  private staleSet = new Set<string>();
  private stream: Stream;
  private timer: NodeJS.Timeout | undefined;
  private ready = false;
  private stopped = false;
  // history is complete up to here; unset until the first disconnect after a backfill
  private from: number | undefined;
  // bumps on every (re)connect so an older backfill gives up
  private gen = 0;

  constructor(
    private api: Alpaca,
    private bus: Bus,
    private log: Logger,
    private opts: FeedOpts,
  ) {
    this.stream = new Stream({
      url: opts.url ?? `wss://stream.data.alpaca.markets/v2/${opts.feed}`,
      key: opts.key,
      secret: opts.secret,
      symbols: opts.symbols,
      log,
      onBar: (bar, revised) => this.onBar(bar, revised),
      onQuote: (q) => this.quotes.set(q.symbol, { ...q, at: Date.now() }),
      onUp: () => void this.backfill(++this.gen),
      onDown: () => {
        // capture before live bars resume and move the tail past the gap
        if (this.ready) this.from = this.tail();
        this.gen++;
        this.ready = false;
      },
      onFatal: opts.onFatal,
    });
  }

  async start(): Promise<void> {
    await this.loadCalendar();
    if (this.stopped) return;
    this.stream.start();
    this.timer = setInterval(() => this.watch(), 5_000);
  }

  stop(): void {
    this.stopped = true;
    this.gen++;
    clearInterval(this.timer);
    this.stream.stop();
  }

  session(ts = Date.now()): Session | undefined {
    return this.cal.at(ts);
  }

  stale(symbol: string): boolean {
    return this.staleSet.has(symbol);
  }

  watch(now = Date.now()): void {
    if (etDate(now) !== this.calDay) {
      this.loadCalendar(now).catch((err: unknown) => this.log.error({ err }, 'calendar refresh failed'));
    }
    const s = this.cal.at(now);
    for (const symbol of this.opts.symbols) {
      const since = Math.max(this.seen.get(symbol) ?? 0, s?.open ?? 0);
      const stale = s !== undefined && (!this.ready || now - since > this.opts.staleMs);
      if (stale === this.staleSet.has(symbol)) continue;
      if (stale) this.staleSet.add(symbol);
      else this.staleSet.delete(symbol);
      const cid = newCid();
      this.log[stale ? 'warn' : 'info']({ cid, symbol }, stale ? 'data stale, pausing' : 'data fresh, resuming');
      this.bus.emit('feed:state', { cid, symbol, stale });
    }
  }

  private async loadCalendar(now = Date.now()): Promise<void> {
    this.cal.load(await this.api.calendar(etDate(now - LOOKBACK), etDate(now + 7 * DAY)));
    this.calDay = etDate(now);
  }

  private async backfill(gen: number): Promise<void> {
    const { symbols, feed } = this.opts;
    const start = this.from ?? Date.now() - LOOKBACK;
    for (let wait = 1_000; gen === this.gen; wait = Math.min(wait * 2, 30_000)) {
      try {
        const now = Date.now();
        // end excludes the minute still forming
        const rows = await this.api.bars(symbols, start, now - (now % MIN) - 1, feed);
        if (gen !== this.gen) return;
        for (const row of rows) this.store(row);
        this.ready = true;
        this.warmed();
        this.watch();
        return;
      } catch (err) {
        this.log.error({ err }, 'backfill failed');
        await sleep(wait, undefined, { ref: false });
      }
    }
  }

  private tail(): number {
    const floor = Date.now() - LOOKBACK;
    return Math.min(...this.opts.symbols.map((s) => this.bars.get(s)?.at(-1)?.ts ?? floor));
  }

  private warmed(): void {
    for (const symbol of this.opts.symbols) {
      const bars = this.bars.get(symbol) ?? [];
      const five = to5m(bars);
      this.last5m.set(symbol, five.at(-1)?.ts ?? 0);
      this.log.info({ symbol, bars: bars.length, m1: compute(bars), m5: compute(five) }, 'warmed up');
    }
  }

  private store(row: Omit<Bar, 'tf'>): SBar[] | null {
    const s = this.cal.at(row.ts);
    if (!s) return null;
    const bars = this.bars.get(row.symbol) ?? [];
    this.bars.set(row.symbol, bars);
    upsert(bars, { ...row, tf: '1m', open: s.open });
    return bars;
  }

  // revised bars (late trades) replace history but never re-trigger a signal
  private onBar(row: Omit<Bar, 'tf'>, revised: boolean): void {
    const bars = this.store(row);
    if (!bars || revised) return;
    this.seen.set(row.symbol, Date.now());
    // a late bar behind the tail only patches history
    if (!this.ready || bars.at(-1)?.ts !== row.ts) return;

    this.publish(bars);
    const five = to5m(bars);
    const ts = five.at(-1)?.ts ?? 0;
    if (ts <= (this.last5m.get(row.symbol) ?? 0)) return;
    this.last5m.set(row.symbol, ts);
    this.publish(five);
  }

  private publish(bars: SBar[]): void {
    const last = bars.at(-1);
    if (!last) return;
    const { open: _, ...bar } = last;
    const cid = newCid();
    this.bus.emit('bar:close', { cid, bar });
    const ind = compute(bars);
    if (ind) this.bus.emit('ind:snapshot', { cid, snap: { ...ind, quote: this.quote(bar.symbol) } });
  }

  quote(symbol: string): Snapshot['quote'] {
    const q = this.quotes.get(symbol);
    // IEX sends 0 for an empty side
    if (!q || Date.now() - q.at > QUOTE_TTL || q.bid <= 0 || q.ask < q.bid) return null;
    const spreadBps = ((q.ask - q.bid) / ((q.ask + q.bid) / 2)) * 10_000;
    return { symbol, bid: q.bid, ask: q.ask, spreadBps };
  }
}
