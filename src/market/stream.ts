import type { Logger } from 'pino';
import WebSocket from 'ws';
import { z } from 'zod';
import type { Bar, Quote } from '../core/types.js';

const time = z.iso.datetime().transform((t) => Date.parse(t));

const msg = z.discriminatedUnion('T', [
  z.object({ T: z.literal('success'), msg: z.string() }),
  z.object({ T: z.literal('error'), code: z.number(), msg: z.string() }),
  z.object({ T: z.literal('subscription') }),
  z.object({
    T: z.enum(['b', 'u']),
    S: z.string(),
    o: z.number(),
    h: z.number(),
    l: z.number(),
    c: z.number(),
    v: z.number(),
    vw: z.number(),
    t: time,
  }),
  z.object({ T: z.literal('q'), S: z.string(), bp: z.number(), ap: z.number() }),
]);

// auth failed, symbol limit, feed not in plan: retrying cannot fix these
const FATAL = [402, 405, 409];

export interface StreamOpts {
  url: string;
  key: string;
  secret: string;
  symbols: string[];
  log: Logger;
  onBar: (bar: Omit<Bar, 'tf'>, revised: boolean) => void;
  onQuote: (q: Quote) => void;
  onUp: () => void;
  onDown: () => void;
  onFatal: (err: Error) => void;
  backoffMs?: number;
  pingMs?: number;
}

export class Stream {
  private ws: WebSocket | undefined;
  private retry: NodeJS.Timeout | undefined;
  private attempt = 0;
  private stopped = false;

  constructor(private opts: StreamOpts) {}

  start(): void {
    const { url, log, pingMs = 10_000 } = this.opts;
    const ws = new WebSocket(url, { handshakeTimeout: 10_000 });
    this.ws = ws;
    let alive = true;
    // half-open TCP never fires 'close' on its own
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, pingMs);

    ws.on('pong', () => (alive = true));
    ws.on('message', (data) => this.onFrame(ws, data.toString()));
    ws.on('error', (err) => log.warn({ err: err.message }, 'stream error'));
    ws.on('close', (code) => {
      clearInterval(ping);
      this.opts.onDown();
      if (this.stopped) return;
      const base = this.opts.backoffMs ?? 1_000;
      // jitter keeps restarts from hammering in lockstep
      const delay = Math.min(30 * base, base * 2 ** this.attempt++) * (0.5 + Math.random() / 2);
      log.warn({ code, delay: Math.round(delay) }, 'stream closed, reconnecting');
      this.retry = setTimeout(() => this.start(), delay);
    });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.ws?.terminate();
  }

  private onFrame(ws: WebSocket, raw: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(raw);
    } catch {
      this.opts.log.warn('non-JSON frame');
      return;
    }
    for (const item of Array.isArray(frame) ? frame : [frame]) {
      const res = msg.safeParse(item);
      if (res.success) this.onMsg(ws, res.data);
      else this.opts.log.warn({ item, err: z.prettifyError(res.error) }, 'bad stream message');
    }
  }

  private onMsg(ws: WebSocket, m: z.infer<typeof msg>): void {
    const { key, secret, symbols, log } = this.opts;
    switch (m.T) {
      case 'success':
        if (m.msg === 'connected') ws.send(JSON.stringify({ action: 'auth', key, secret }));
        if (m.msg === 'authenticated') {
          ws.send(JSON.stringify({ action: 'subscribe', bars: symbols, updatedBars: symbols, quotes: symbols }));
        }
        return;
      case 'subscription':
        this.attempt = 0;
        log.info({ symbols }, 'subscribed');
        this.opts.onUp();
        return;
      case 'error':
        log.error({ code: m.code }, m.msg);
        if (FATAL.includes(m.code)) {
          this.stop();
          this.opts.onFatal(new Error(`stream: ${m.code} ${m.msg}`));
        } else ws.terminate();
        return;
      case 'q':
        if (symbols.includes(m.S)) this.opts.onQuote({ symbol: m.S, bid: m.bp, ask: m.ap });
        return;
      default: {
        if (!symbols.includes(m.S)) return;
        const { T, S, t, ...px } = m;
        this.opts.onBar({ symbol: S, ts: t, ...px }, T === 'u');
      }
    }
  }
}
