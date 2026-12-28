// en-CA formats as YYYY-MM-DD
const fmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export const etDate = (ts: number = Date.now()): string => fmt.format(ts);
