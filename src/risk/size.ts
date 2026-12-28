const RISK_PCT = 0.01;
export const MAX_POSITIONS = 3;

export interface SizeInput {
  ask: number;
  atr: number;
  equity: number;
  buyingPower: number;
  slippageBps: number;
  stopAtr: number;
  targetAtr: number;
}

const cents = (x: number) => Math.round(x * 100) / 100;

export function size(i: SizeInput) {
  const limitPx = cents(i.ask * (1 + i.slippageBps / 10_000));
  const stopPx = cents(limitPx - i.stopAtr * i.atr);
  const targetPx = cents(limitPx + i.targetAtr * i.atr);
  const risk = cents(limitPx - stopPx);
  // Alpaca wants each leg at least a cent away from the entry
  if (risk < 0.01 || targetPx - limitPx < 0.01 || stopPx <= 0) return null;
  // a tight stop would otherwise lever the account many times over
  const notional = Math.min(i.equity / MAX_POSITIONS, i.buyingPower);
  const qty = Math.floor(Math.min((i.equity * RISK_PCT) / risk, notional / limitPx));
  return qty >= 1 ? { qty, limitPx, stopPx, targetPx } : null;
}
