import { etDate } from '../core/time.js';
import type { CalendarDay } from '../execution/alpaca.js';

export interface Session {
  open: number;
  close: number;
}

const offset = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'longOffset' });

// DST flips at 02:00 on a Sunday, so one offset holds for the whole session
export function etEpoch(date: string, hhmm: string): number {
  const noon = Date.parse(`${date}T12:00:00Z`);
  const tz = offset.formatToParts(noon).find((p) => p.type === 'timeZoneName');
  return Date.parse(`${date}T${hhmm}:00${tz?.value.slice(3)}`);
}

export class Calendar {
  private days = new Map<string, Session>();

  load(rows: CalendarDay[]): void {
    this.days = new Map(rows.map((r) => [r.date, { open: etEpoch(r.date, r.open), close: etEpoch(r.date, r.close) }]));
  }

  on(date: string): Session | undefined {
    return this.days.get(date);
  }

  // regular hours only; undefined for pre/post market, weekends, holidays
  at(ts: number): Session | undefined {
    const s = this.days.get(etDate(ts));
    return s && ts >= s.open && ts < s.close ? s : undefined;
  }
}
