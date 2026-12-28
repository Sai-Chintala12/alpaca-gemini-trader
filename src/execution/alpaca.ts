import { z } from 'zod';
import type { Bar } from '../core/types.js';

const num = z.string().transform(Number).pipe(z.number());

const account = z.object({
  status: z.string(),
  equity: num,
  last_equity: num,
  buying_power: num,
  trading_blocked: z.boolean(),
  account_blocked: z.boolean(),
});

const order = z.object({
  id: z.string(),
  client_order_id: z.string(),
  symbol: z.string(),
  status: z.string(),
  filled_qty: num,
  filled_avg_price: num.nullish(),
  submitted_at: z.string().nullish(),
  side: z.string().optional(),
  type: z.string().optional(),
});

const fill = z.object({ id: z.string().optional(), symbol: z.string(), side: z.string(), qty: num, price: num });

const holding = z.object({
  symbol: z.string(),
  qty: num,
  qty_available: num,
  market_value: num,
  unrealized_plpc: num,
});

const newsPage = z.object({
  news: z.array(z.object({ headline: z.string(), summary: z.string(), created_at: z.string() })),
});

const calendarDay = z.object({ date: z.string(), open: z.string(), close: z.string() });

const barPage = z.object({
  bars: z
    .record(
      z.string(),
      z.array(
        z.object({
          t: z.iso.datetime(),
          o: z.number(),
          h: z.number(),
          l: z.number(),
          c: z.number(),
          v: z.number(),
          vw: z.number(),
        }),
      ),
    )
    .nullable(),
  next_page_token: z.string().nullable(),
});

export interface Bracket {
  clientId: string;
  symbol: string;
  qty: number;
  limitPx: number;
  stopPx: number;
  targetPx: number;
}

export type Fill = z.infer<typeof fill>;
export type Holding = z.infer<typeof holding>;
export type Headline = z.infer<typeof newsPage>['news'][number];
export type CalendarDay = z.infer<typeof calendarDay>;

type Account = z.infer<typeof account>;
export type Order = z.infer<typeof order>;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    path: string,
    body: string,
  ) {
    super(`alpaca ${status} ${path}: ${body.slice(0, 200)}`);
  }
}

export class Alpaca {
  constructor(
    private base: string,
    private key: string,
    private secret: string,
    private dataBase = 'https://data.alpaca.markets',
  ) {}

  async calendar(start: string, end: string): Promise<CalendarDay[]> {
    const res = await this.req('GET', `/v2/calendar?${new URLSearchParams({ start, end })}`);
    return z.array(calendarDay).parse(await res.json());
  }

  async bars(symbols: string[], start: number, end: number, feed: 'iex' | 'sip'): Promise<Omit<Bar, 'tf'>[]> {
    const q = new URLSearchParams({
      symbols: symbols.join(),
      timeframe: '1Min',
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      adjustment: 'split',
      limit: '10000',
      feed,
    });
    const out: Omit<Bar, 'tf'>[] = [];
    // limit spans all symbols, so one page can hold just the first ticker
    for (let token: string | null = ''; token !== null; ) {
      if (token) q.set('page_token', token);
      const res = await this.req('GET', `/v2/stocks/bars?${q}`, [], this.dataBase);
      const page: z.infer<typeof barPage> = barPage.parse(await res.json());
      for (const [symbol, rows] of Object.entries(page.bars ?? {})) {
        for (const { t, ...r } of rows) out.push({ symbol, ts: Date.parse(t), ...r });
      }
      token = page.next_page_token;
    }
    return out;
  }

  async account(): Promise<Account> {
    const res = await this.req('GET', '/v2/account');
    return account.parse(await res.json());
  }

  async positions(): Promise<Holding[]> {
    const res = await this.req('GET', '/v2/positions');
    return z.array(holding).parse(await res.json());
  }

  async news(symbol: string, since: number, limit = 6): Promise<Headline[]> {
    const q = new URLSearchParams({ symbols: symbol, start: new Date(since).toISOString(), limit: String(limit) });
    const res = await this.req('GET', `/v1beta1/news?${q}`, [], this.dataBase);
    return newsPage.parse(await res.json()).news;
  }

  async order(clientId: string): Promise<Order | null> {
    const q = new URLSearchParams({ client_order_id: clientId });
    const res = await this.req('GET', `/v2/orders:by_client_order_id?${q}`, [404]);
    return res.ok ? order.parse(await res.json()) : null;
  }

  async submitBracket(b: Bracket): Promise<Order> {
    const res = await this.req('POST', '/v2/orders', [], this.base, {
      symbol: b.symbol,
      qty: String(b.qty),
      side: 'buy',
      type: 'limit',
      time_in_force: 'day',
      limit_price: b.limitPx.toFixed(2),
      order_class: 'bracket',
      client_order_id: b.clientId,
      take_profit: { limit_price: b.targetPx.toFixed(2) },
      stop_loss: { stop_price: b.stopPx.toFixed(2) },
    });
    return order.parse(await res.json());
  }

  // status=all: status=open leaves out the held stop leg of a filled bracket
  async orders(symbol: string): Promise<Order[]> {
    const q = new URLSearchParams({ status: 'all', symbols: symbol, limit: '100' });
    const res = await this.req('GET', `/v2/orders?${q}`);
    return z.array(order).parse(await res.json());
  }

  async fills(since: number): Promise<Fill[]> {
    const q = new URLSearchParams({ after: new Date(since).toISOString(), direction: 'asc', page_size: '100' });
    const out: Fill[] = [];
    for (;;) {
      const res = await this.req('GET', `/v2/account/activities/FILL?${q}`);
      const page = z.array(fill).parse(await res.json());
      out.push(...page);
      const last = page.at(-1)?.id;
      if (page.length < 100 || !last) return out;
      q.set('page_token', last);
    }
  }

  // 422: no longer cancelable (usually filled in the meantime)
  async cancel(id: string): Promise<void> {
    await this.req('DELETE', `/v2/orders/${encodeURIComponent(id)}`, [404, 422]);
  }

  async closePos(symbol: string): Promise<void> {
    await this.req('DELETE', `/v2/positions/${encodeURIComponent(symbol)}`, [404]);
  }

  private async req(
    method: string,
    path: string,
    allow: number[] = [],
    base = this.base,
    body?: object,
  ): Promise<Response> {
    const res = await fetch(base + path, {
      method,
      headers: { 'APCA-API-KEY-ID': this.key, 'APCA-API-SECRET-KEY': this.secret },
      signal: AbortSignal.timeout(5_000),
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!res.ok && !allow.includes(res.status)) throw new ApiError(res.status, path, await res.text());
    return res;
  }
}
