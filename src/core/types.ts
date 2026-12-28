export type Side = 'buy' | 'sell';

export interface Bar {
  symbol: string;
  tf: '1m' | '5m';
  ts: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  vw: number;
}

export interface Quote {
  symbol: string;
  bid: number;
  ask: number;
}

export interface Indicators {
  symbol: string;
  tf: Bar['tf'];
  ts: number;
  px: number;
  vwap: number;
  ema9: number;
  ema21: number;
  cross: -1 | 0 | 1;
  rsi: number;
  atr: number;
  rvol: number | null;
  spike: boolean;
}

export interface Snapshot extends Indicators {
  quote: (Quote & { spreadBps: number }) | null;
}

export interface Decision {
  symbol: string;
  action: 'BUY' | 'SELL' | 'HOLD';
  confidence: number;
  rationale: string;
}

export interface Ticket {
  clientId: string;
  cid: string;
  symbol: string;
  side: Side;
  qty: number;
  limitPx: number;
}

export interface Position {
  symbol: string;
  qty: number;
  avgPx: number;
  cid: string;
  openedAt: number;
}

export interface Events {
  'bar:close': { cid: string; bar: Bar };
  'ind:snapshot': { cid: string; snap: Snapshot };
  'agent:decision': { cid: string; decision: Decision };
  'risk:approved': { cid: string; ticket: Ticket; stopPx: number; targetPx: number };
  'risk:rejected': { cid: string; symbol: string; reason: string };
  'feed:state': { cid: string; symbol: string; stale: boolean };
  'order:update': { cid: string; clientId: string; status: string; filledQty: number; avgPx: number | null };
}
