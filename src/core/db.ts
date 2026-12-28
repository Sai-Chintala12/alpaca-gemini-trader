import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { etDate } from './time.js';
import type { Position, Ticket } from './types.js';

export const DONE = ['filled', 'canceled', 'expired', 'rejected', 'replaced', 'done_for_day', 'unsent'];

const orderRow = z.object({ clientId: z.string(), cid: z.string(), symbol: z.string(), status: z.string() });
const posRow = z.object({
  symbol: z.string(),
  qty: z.number(),
  avgPx: z.number(),
  cid: z.string(),
  openedAt: z.number(),
});

export type OrderRow = z.infer<typeof orderRow>;

export class Db {
  private sql: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    // FULL: a claimed order id must survive power loss
    this.sql.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 2000;
      CREATE TABLE IF NOT EXISTS orders (
        client_id TEXT PRIMARY KEY,
        cid TEXT NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        qty REAL NOT NULL,
        limit_px REAL NOT NULL,
        status TEXT NOT NULL,
        day TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS orders_day ON orders (day);
      CREATE TABLE IF NOT EXISTS positions (
        symbol TEXT PRIMARY KEY,
        qty REAL NOT NULL,
        avg_px REAL NOT NULL,
        cid TEXT NOT NULL,
        opened_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS daily (
        day TEXT PRIMARY KEY,
        pnl REAL NOT NULL DEFAULT 0,
        halted INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  // false means this id was already used, so the order must not be sent
  claim(t: Ticket, day = etDate()): boolean {
    const res = this.sql
      .prepare(
        `INSERT INTO orders (client_id, cid, symbol, side, qty, limit_px, status, day)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?) ON CONFLICT (client_id) DO NOTHING`,
      )
      .run(t.clientId, t.cid, t.symbol, t.side, t.qty, t.limitPx, day);
    return res.changes === 1;
  }

  setStatus(clientId: string, status: string): void {
    this.sql.prepare('UPDATE orders SET status = ? WHERE client_id = ?').run(status, clientId);
  }

  working(): OrderRow[] {
    const marks = DONE.map(() => '?').join();
    const rows = this.sql
      .prepare(`SELECT client_id AS clientId, cid, symbol, status FROM orders WHERE status NOT IN (${marks})`)
      .all(...DONE);
    return z.array(orderRow).parse(rows);
  }

  entriesOn(day = etDate()): number {
    const row = this.sql.prepare('SELECT COUNT(*) AS n FROM orders WHERE day = ?').get(day);
    return z.object({ n: z.number() }).parse(row).n;
  }

  putPos(p: Position): void {
    this.sql
      .prepare('INSERT OR REPLACE INTO positions (symbol, qty, avg_px, cid, opened_at) VALUES (?, ?, ?, ?, ?)')
      .run(p.symbol, p.qty, p.avgPx, p.cid, p.openedAt);
  }

  dropPos(symbol: string): void {
    this.sql.prepare('DELETE FROM positions WHERE symbol = ?').run(symbol);
  }

  positions(): Position[] {
    const rows = this.sql
      .prepare('SELECT symbol, qty, avg_px AS avgPx, cid, opened_at AS openedAt FROM positions')
      .all();
    return z.array(posRow).parse(rows);
  }

  addPnl(amt: number, day = etDate()): void {
    this.sql
      .prepare('INSERT INTO daily (day, pnl) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET pnl = pnl + excluded.pnl')
      .run(day, amt);
  }

  halt(day = etDate()): void {
    this.sql
      .prepare('INSERT INTO daily (day, halted) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET halted = 1')
      .run(day);
  }

  day(day = etDate()): { pnl: number; halted: boolean } {
    const row = this.sql.prepare('SELECT pnl, halted FROM daily WHERE day = ?').get(day);
    if (!row) return { pnl: 0, halted: false };
    const { pnl, halted } = z.object({ pnl: z.number(), halted: z.number() }).parse(row);
    return { pnl, halted: halted === 1 };
  }

  close(): void {
    this.sql.close();
  }
}
